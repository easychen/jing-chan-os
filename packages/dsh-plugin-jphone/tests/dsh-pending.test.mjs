import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JPhoneStore } from '../lib/store.mjs'
import { DshPendingHub } from '../lib/dsh-pending.mjs'

const tick = () => new Promise(r => setTimeout(r, 5))

function fakeDsh() {
  return {
    async listWorkspaces() {
      return [{ id: 'ws-a', title: 'Alpha', path: '/tmp/alpha', status: 'ok', sessionCount: 1 }]
    },
    async readSession({ sessionId }) {
      return {
        sessionId,
        title: '修复分页',
        cwd: '/tmp/alpha',
        workspaceId: 'ws-a',
        live: true,
        messages: [
          { id: 'm1', role: 'user', text: '把分页修一下', seq: 1, time: 1 },
          { id: 't1', role: 'tool', callId: 'c1', toolName: 'bash', toolArgs: { command: 'rm -rf .next' }, toolResult: '', status: 'running', seq: 2, time: 2 },
        ],
        hasMore: false,
        nextBefore: 1,
      }
    },
    async readPreview() { return '把分页修一下' },
  }
}

function approvalRequest(signal) {
  return {
    agent: { session: { id: 's1', header: { id: 's1' } } },
    toolName: 'bash',
    callId: 'c1',
    reason: '工作区外写入',
    signal,
  }
}

async function withHub(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-pending-'))
  const store = await JPhoneStore.open(dir)
  await store.upsertDshWorker({ sessionId: 's1', workspaceId: 'ws-a', workspaceTitle: 'Alpha', title: '修复分页', source: 'dispatch' })
  const events = []
  const pushes = []
  const hub = new DshPendingHub({
    store,
    dsh: fakeDsh(),
    hasPhone: () => true,
    onBroadcast: e => events.push(e),
    notify: p => pushes.push(p),
    getAppBaseUrl: () => 'https://example.com',
  })
  try {
    await fn({ store, hub, events, pushes })
  } finally {
    hub.dispose()
    await rm(dir, { recursive: true, force: true })
  }
}

test('phone approval wins the race and records an audit entry', async () => {
  await withHub(async ({ store, hub, pushes }) => {
    let resolveDesktop
    const desktop = new Promise(resolve => { resolveDesktop = resolve })
    const handler = hub.handleApproval(approvalRequest(), () => desktop)
    await tick()
    const item = hub.list().pending[0]
    assert.equal(item.kind, 'approval')
    assert.equal(item.sessionId, 's1')
    assert.equal(item.toolName, 'bash')
    assert.match(item.summary, /rm -rf \.next/)
    assert.equal(pushes.length, 1)
    assert.match(pushes[0].title, /审批/)
    assert.match(pushes[0].desp, /jphone:\/\/dsh_pending\//)
    assert.match(pushes[0].desp, /https:\/\/example\.com\/jphone\/\?dsh_pending=/)

    const answered = await hub.answer(item.id, { decision: 'allow' })
    assert.equal(answered.ok, true)
    assert.equal(await handler, 'allowed-once')
    await tick()
    assert.equal(hub.list().pending.length, 0)
    assert.equal(store.listDshAudit().length, 1)
    assert.equal(store.listDshAudit()[0].decision, 'allow')
    assert.equal(store.listDshAudit()[0].source, 'phone')
    resolveDesktop('rejected')
  })
})

test('desktop rejection wins and the phone answer becomes already settled', async () => {
  await withHub(async ({ store, hub }) => {
    let resolveDesktop
    const desktop = new Promise(resolve => { resolveDesktop = resolve })
    const handler = hub.handleApproval(approvalRequest(), () => desktop)
    await tick()
    const item = hub.list().pending[0]
    resolveDesktop('rejected')
    assert.equal(await handler, 'rejected')
    await tick()
    assert.equal(hub.list().pending.length, 0)
    const late = await hub.answer(item.id, { decision: 'allow' })
    assert.equal(late.ok, false)
    assert.equal(late.error, 'not_found')
    assert.equal(store.listDshAudit()[0].source, 'desktop')
    assert.equal(store.listDshAudit()[0].decision, 'rejected')
  })
})

test('unbound sessions and disabled phone approvals pass straight through to next()', async () => {
  await withHub(async ({ store, hub }) => {
    const other = { ...approvalRequest(), agent: { session: { id: 'other', header: { id: 'other' } } } }
    assert.equal(await hub.handleApproval(other, () => Promise.resolve('unavailable')), 'unavailable')
    assert.equal(hub.list().pending.length, 0)

    await store.updateDshSettings({ approvalsOnPhone: false })
    assert.equal(await hub.handleApproval(approvalRequest(), () => Promise.resolve('unavailable')), 'unavailable')
    assert.equal(hub.list().pending.length, 0)
  })
})

test('phone answers a blocking question with structured answers', async () => {
  await withHub(async ({ hub }) => {
    let resolveDesktop
    const desktop = new Promise(resolve => { resolveDesktop = resolve })
    const request = {
      agent: { session: { id: 's1', header: { id: 's1' } } },
      questions: [
        {
          id: 'q1',
          question: '先跑测试还是先改代码？',
          header: '选择',
          options: [{ label: '先跑测试' }, { label: '先改代码' }],
        },
      ],
    }
    const handler = hub.handleQuestion(request, () => desktop)
    await tick()
    const item = hub.list().pending[0]
    assert.equal(item.kind, 'question')
    assert.equal(item.questions.length, 1)
    const answer = { answers: [{ id: 'q1', selected: ['先跑测试'] }] }
    assert.equal((await hub.answer(item.id, answer)).ok, true)
    assert.deepEqual(await handler, answer)
    resolveDesktop(undefined)
  })
})

test('no desktop answerer keeps waiting for the phone instead of failing closed', async () => {
  await withHub(async ({ hub }) => {
    const handler = hub.handleApproval(approvalRequest(), () => Promise.resolve('unavailable'))
    await tick()
    const item = hub.list().pending[0]
    await hub.answer(item.id, { decision: 'reject' })
    assert.equal(await handler, 'rejected')
  })
})

test('aborting the request cancels the pending item and cleans the list', async () => {
  await withHub(async ({ hub }) => {
    const ac = new AbortController()
    const handler = hub.handleApproval(approvalRequest(ac.signal), () => new Promise(() => {}))
    await tick()
    assert.equal(hub.list().pending.length, 1)
    ac.abort()
    assert.equal(await handler, 'cancelled')
    await tick()
    assert.equal(hub.list().pending.length, 0)
  })
})

test('reminders fire after the configured delay and stop at the cap', async () => {
  await withHub(async ({ store, hub, pushes }) => {
    const handler = hub.handleApproval(approvalRequest(), () => new Promise(() => {}))
    await tick()
    const item = hub.list().pending[0]
    const base = item.createdAt
    hub.tickReminders(base + 6 * 60 * 1000)
    assert.equal(pushes.length, 2, 'initial push + first reminder')
    hub.tickReminders(base + 40 * 60 * 1000)
    assert.equal(pushes.length, 3)
    hub.tickReminders(base + 80 * 60 * 1000)
    assert.equal(pushes.length, 4)
    hub.tickReminders(base + 120 * 60 * 1000)
    assert.equal(pushes.length, 4, 'cap reached')
    await hub.answer(item.id, { decision: 'allow' })
    await handler
    assert.equal(store.listDshAudit().length, 1)
  })
})
