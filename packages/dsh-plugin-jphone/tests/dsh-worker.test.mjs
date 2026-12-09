import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JPhoneStore } from '../lib/store.mjs'
import { DshWorkerService } from '../lib/dsh-worker.mjs'

function fakeDsh() {
  const calls = { create: [], prompt: [], read: [] }
  return {
    calls,
    available: true,
    async listWorkspaces() {
      return [{ id: 'ws-a', title: 'Alpha', path: '/tmp/alpha', status: 'ok', sessionCount: 2 }]
    },
    async listSessions({ workspaceId }) {
      return {
        workspaceId,
        title: 'Alpha',
        path: '/tmp/alpha',
        sessions: [
          { sessionId: 's-old', title: '旧会话', updatedAt: 100, running: false, blank: false, cwd: '/tmp/alpha' },
        ],
      }
    },
    async readSession({ sessionId, limit }) {
      calls.read.push({ sessionId, limit })
      return {
        sessionId,
        title: '旧会话',
        cwd: '/tmp/alpha',
        workspaceId: 'ws-a',
        live: false,
        messages: [
          { id: 'm1', role: 'user', text: '把 RSS 分页修一下', seq: 1, time: 1 },
          { id: 'm2', role: 'assistant', text: '我看下现有实现', seq: 2, time: 2 },
        ],
        hasMore: false,
        nextBefore: 1,
      }
    },
    async readPreview() { return '把 RSS 分页修一下' },
    async createSession(req) {
      calls.create.push(req)
      return { sessionId: 's-new', workspaceId: req.workspaceId, permission: req.permission || 'auto' }
    },
    async promptSession(req) {
      calls.prompt.push(req)
      return { ok: true }
    },
  }
}

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-worker-'))
  const store = await JPhoneStore.open(dir)
  try {
    await fn(store)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

test('buildRefBlock renders a workspace ref with recent sessions and a session ref with recent messages', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const block = await svc.buildRefBlock([
      { kind: 'workspace', id: 'ws-a' },
      { kind: 'session', id: 's-old' },
    ])
    assert.match(block, /\[鲸Phone 引用\]/)
    assert.match(block, /工作区：Alpha/)
    assert.match(block, /\/tmp\/alpha/)
    assert.match(block, /旧会话/)
    assert.match(block, /会话：旧会话/)
    assert.match(block, /把 RSS 分页修一下/)
    assert.match(block, /会话标记默认续写/)
  })
})

test('buildRefBlock marks missing refs as stale instead of throwing', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const block = await svc.buildRefBlock([{ kind: 'workspace', id: 'missing' }])
    assert.match(block, /引用已失效/)
  })
})

test('dispatch creates a session in the target workspace, applies the default auto permission and binds the worker', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const events = []
    const svc = new DshWorkerService({
      store,
      dsh,
      getMainSessionId: () => 'main-1',
      onBroadcast: e => events.push(e),
    })
    const worker = await svc.dispatch({
      workspaceId: 'ws-a',
      title: '修复分页',
      prompt: '把 RSS 分页修一下',
    })
    assert.equal(worker.sessionId, 's-new')
    assert.equal(worker.workspaceId, 'ws-a')
    assert.equal(worker.status, 'running')
    assert.equal(worker.source, 'dispatch')
    assert.equal(dsh.calls.create.length, 1)
    assert.equal(dsh.calls.create[0].permission, 'auto')
    assert.match(dsh.calls.create[0].prompt, /鲸Phone · 小鲸同学派发/)
    assert.match(dsh.calls.create[0].prompt, /把 RSS 分页修一下/)
    assert.match(dsh.calls.create[0].title, /小鲸同学 · 修复分页/)
    assert.equal(store.isDshSessionBound('s-new'), true)
    assert.equal(events.some(e => e.type === 'dsh:worker'), true)
  })
})

test('dispatch continues an existing session without creating a new one', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const worker = await svc.dispatch({
      sessionId: 's-old',
      prompt: '继续把测试补上',
      title: '旧会话',
    })
    assert.equal(worker.sessionId, 's-old')
    assert.equal(dsh.calls.create.length, 0)
    assert.equal(dsh.calls.prompt.length, 1)
    assert.equal(dsh.calls.prompt[0].sessionId, 's-old')
    assert.match(dsh.calls.prompt[0].text, /来自鲸Phone/)
    assert.match(dsh.calls.prompt[0].text, /继续把测试补上/)
    assert.equal(worker.source, 'continue')
  })
})

test('turn end updates the worker status and reports once to the main chat', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const worker = await svc.dispatch({ workspaceId: 'ws-a', title: '修复分页', prompt: '修' })
    dsh.calls.prompt.length = 0

    const session = { id: worker.sessionId, events: [] }
    svc.handleSessionEvent(session, {
      type: 'assistant/message',
      seq: 10,
      data: { message: { content: [{ type: 'text', text: '修好了，测试 14/14 通过。' }] } },
    })
    svc.handleSessionEvent(session, { type: 'turn/end', seq: 11, data: { reason: { kind: 'completed' } } })
    await svc.flush()

    assert.equal(store.getDshWorker(worker.sessionId).status, 'idle')
    assert.match(store.getDshWorker(worker.sessionId).lastMessage, /14\/14/)
    assert.equal(dsh.calls.prompt.length, 1)
    assert.equal(dsh.calls.prompt[0].sessionId, 'main-1')
    assert.match(dsh.calls.prompt[0].text, /后台回报/)
    assert.match(dsh.calls.prompt[0].text, /14\/14/)
    assert.match(dsh.calls.prompt[0].text, /不是用户消息/)

    // Same turn ending again must not produce a second report.
    svc.handleSessionEvent(session, { type: 'turn/end', seq: 11, data: { reason: { kind: 'completed' } } })
    await svc.flush()
    assert.equal(dsh.calls.prompt.length, 1)
  })
})

test('autoReport off suppresses the main-chat report but still updates worker status', async () => {
  await withStore(async store => {
    await store.updateDshSettings({ autoReport: false })
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const worker = await svc.dispatch({ workspaceId: 'ws-a', title: '修复分页', prompt: '修' })
    dsh.calls.prompt.length = 0
    svc.handleSessionEvent({ id: worker.sessionId }, {
      type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '完成' }] } },
    })
    svc.handleSessionEvent({ id: worker.sessionId }, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(store.getDshWorker(worker.sessionId).status, 'idle')
    assert.equal(dsh.calls.prompt.length, 0)
    await svc.flush()
  })
})

test('manual mode tracks status but never reports the turn to the main chat', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const worker = await svc.adopt({ sessionId: 's-manual', mode: 'manual' })
    assert.equal(worker.mode, 'manual')

    dsh.calls.prompt.length = 0
    const session = { id: 's-manual', events: [] }
    svc.handleSessionEvent(session, {
      type: 'assistant/message',
      seq: 10,
      data: { message: { content: [{ type: 'text', text: '手动聊完了' }] } },
    })
    svc.handleSessionEvent(session, { type: 'turn/end', seq: 11, data: { reason: { kind: 'completed' } } })
    await svc.flush()

    assert.equal(store.getDshWorker('s-manual').status, 'idle')
    assert.match(store.getDshWorker('s-manual').lastMessage, /手动聊完了/)
    assert.equal(dsh.calls.prompt.length, 0)
  })
})

test('status and list expose bound workers; adoption records an adopted worker', async () => {
  await withStore(async store => {
    const dsh = fakeDsh()
    const svc = new DshWorkerService({ store, dsh, getMainSessionId: () => 'main-1' })
    const adopted = await svc.adopt({ sessionId: 's-old', workspaceId: 'ws-a', title: '旧会话' })
    assert.equal(adopted.source, 'adopt')
    assert.equal(adopted.status, 'idle')
    assert.equal(svc.status('s-old').sessionId, 's-old')
    assert.equal(svc.list().length, 1)
  })
})
