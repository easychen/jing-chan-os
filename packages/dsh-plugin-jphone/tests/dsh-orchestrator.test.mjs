import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JPhoneStore } from '../lib/store.mjs'
import { JPhoneOrchestrator } from '../lib/orchestrator.mjs'

async function makeOrch() {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-orch-'))
  const store = await JPhoneStore.open(dir)
  const calls = { create: [], prompt: [], rename: [] }
  const mainEvents = []
  const workspace = {
    id: 'ws-a',
    title: 'Alpha',
    path: '/tmp/alpha',
    sessionIds: ['s-old'],
    status: async () => 'ok',
    updatedAt: '2026-12-07T00:00:00.000Z',
  }
  const sessionController = {
    async list() {
      return {
        items: [
          { sessionId: 's-old', updatedAt: 1000, running: false, blank: false, cwd: '/tmp/alpha', agentAvailable: true },
        ],
      }
    },
    async create(req) {
      calls.create.push(req)
      return { sessionId: `main-${calls.create.length}` }
    },
    async prompt(req) {
      calls.prompt.push(req)
      if (req.sessionId.startsWith('main-')) {
        mainEvents.push({
          type: 'user/message',
          seq: mainEvents.length + 1,
          time: Date.now(),
          data: { content: req.content, source: { kind: 'user' } },
        })
      }
      return { accepted: true }
    },
    async rename(req) { calls.rename.push(req); return { title: req.title } },
  }
  const sessions = {
    get(id) {
      if (String(id).startsWith('main-')) return { id, events: mainEvents }
      return undefined
    },
  }
  const sessionQuery = {
    async readSession(id) {
      if (id !== 's-old') throw new Error('not found')
      return {
        session: { id: 's-old', cwd: '/tmp/alpha', createdAt: 1, isSeeded: false, version: 4 },
        events: [
          { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '把 RSS 分页修一下' }] } },
          { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '我看下现有实现' }] } } },
        ],
      }
    },
    async readTitleSnapshot() { return { sessionId: 's-old', title: { title: '旧会话' } } },
    async readTitleSnapshots(ids) {
      return ids.map(id => ({ sessionId: id, title: { title: id === 's-old' ? '旧会话' : '' } }))
    },
    async listSessions() { return [{ header: { id: 's-old', cwd: '/tmp/alpha', createdAt: 1 } }] },
  }
  const orch = new JPhoneOrchestrator({
    store,
    workspaceDir: join(dir, 'workspace'),
    skillsDir: null,
    sessionController,
    sessions,
    sessionQuery,
    workspaceRegistry: {
      list: () => [workspace],
      get: id => (id === 'ws-a' ? workspace : undefined),
      resolveByPath: async p => (p === '/tmp/alpha' ? workspace : undefined),
      archivedSessionIds: [],
    },
  })
  return { dir, store, orch, calls, mainEvents }
}

test('sendChat with refs injects the resolved block and does not auto-dispatch a jphone task', async () => {
  const { dir, store, orch, calls } = await makeOrch()
  try {
    const res = await orch.sendChat('把这个会话里的分页修一下，帮我做', {
      refs: [{ kind: 'session', id: 's-old', title: '旧会话' }],
    })
    assert.equal(res.routedToDsh, true)
    assert.equal(res.dispatchedTask, null)
    assert.equal(calls.create.length, 1, 'only the daily main session is created')
    const prompt = calls.prompt.find(p => p.sessionId.startsWith('main-'))
    assert.ok(prompt)
    assert.match(prompt.message, /\[鲸Phone 引用\]/)
    assert.match(prompt.message, /会话：旧会话/)
    assert.match(prompt.message, /把 RSS 分页修一下/)
    assert.match(prompt.message, /把这个会话里的分页修一下，帮我做/)

    const fallback = store.getFallbackMessages(res.dateKey)
    const userRow = fallback.find(m => m.role === 'user' && m.text.includes('把这个会话里'))
    assert.equal(Array.isArray(userRow.refs), true)
    assert.equal(userRow.refs[0].kind, 'session')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listMessages projects a background report as a system row, not a user bubble', async () => {
  const { dir, store, orch, calls, mainEvents } = await makeOrch()
  try {
    const res = await orch.sendChat('你好')
    assert.ok(res.mainSessionId)
    mainEvents.push({
      type: 'user/message',
      seq: 99,
      time: Date.now(),
      data: {
        content: [{
          type: 'text',
          text: '[后台回报 · 不是用户消息]\n工作区：Alpha\n会话：旧会话（s-old）\n状态：本轮结束\n请向用户汇报。',
        }],
        source: { kind: 'user' },
      },
    })
    const messages = await orch.listMessages({ dateKey: res.dateKey })
    const report = messages.find(m => m.kind === 'report')
    assert.ok(report, 'report row exists')
    assert.equal(report.role, 'system')
    assert.match(report.text, /工作区：Alpha/)
    assert.equal(messages.some(m => m.role === 'user' && m.text.includes('[后台回报')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
