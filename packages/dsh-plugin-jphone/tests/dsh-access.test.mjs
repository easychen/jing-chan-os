import test from 'node:test'
import assert from 'node:assert/strict'
import { DshAccess, projectSessionEvents } from '../lib/dsh-access.mjs'

function makeEvent(seq, type, data, time = 1000 + seq) {
  return { seq, type, time, data }
}

function sampleLog() {
  return [
    makeEvent(1, 'user/message', {
      role: 'user',
      id: 'u1',
      content: [{ type: 'text', text: '帮我把 RSS 分页修一下' }],
      source: { kind: 'user' },
    }),
    makeEvent(2, 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '先看代码' },
          { type: 'text', text: '我先读一下现有实现。' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"src/rss.ts"}' },
        ],
      },
    }),
    makeEvent(3, 'tool/call', {
      turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"src/rss.ts"}',
    }),
    makeEvent(5, 'tool/result', {
      turn: 1,
      step: 1,
      toolCallId: 'c1',
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'export function paginate() {}' }],
      },
    }),
    makeEvent(6, 'assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '找到了，分页是写死的。' }] },
    }),
    makeEvent(7, 'approval/asked', { id: 'ap1', toolName: 'bash', callId: 'c2', reason: '需要越权执行' }),
    makeEvent(8, 'approval/decided', { id: 'ap1', outcome: 'allowed-once' }),
    makeEvent(9, 'assistant/message', {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: '修好了，测试通过。' }] },
    }),
  ]
}

function makeFakeDsh() {
  // 故意按旧 -> 新排列，验证 listWorkspaces 会按 updatedAt 倒序。
  const workspaces = [
    {
      id: 'ws-b',
      title: 'Beta',
      path: '/tmp/beta',
      sessionIds: ['s3'],
      updatedAt: '2026-12-06T00:00:00.000Z',
      status: async () => 'missing-dir',
    },
    {
      id: 'ws-a',
      title: 'Alpha',
      path: '/tmp/alpha',
      sessionIds: ['s1', 's2'],
      updatedAt: '2026-12-07T00:00:00.000Z',
      status: async () => 'ok',
    },
  ]
  const summaries = [
    { sessionId: 's1', updatedAt: 3000, running: true, blank: false, cwd: '/tmp/alpha', agentAvailable: true },
    { sessionId: 's2', updatedAt: 2000, running: false, blank: false, cwd: '/tmp/alpha', agentAvailable: true },
    { sessionId: 's3', updatedAt: 1000, running: false, blank: true, cwd: '/tmp/beta', agentAvailable: false },
  ]
  const titles = {
    s1: { sessionId: 's1', title: { title: '修复 RSS 分页', source: { kind: 'user' } } },
    s2: { sessionId: 's2', title: { title: '迁移到 Astro', source: { kind: 'user' } } },
  }
  const logs = {
    s1: {
      session: { id: 's1', cwd: '/tmp/alpha', createdAt: 1, isSeeded: false, version: 4, agentPreset: 'standard' },
      events: sampleLog(),
    },
  }
  const calls = { create: [], prompt: [], rename: [], set: [], cancel: [] }
  const permissionError = { value: null }
  const access = new DshAccess({
    workspaceRegistry: {
      list: () => workspaces,
      get: (id) => workspaces.find(w => w.id === id),
      resolveByPath: async (p) => workspaces.find(w => w.path === p),
    },
    sessionController: {
      async list() { return { items: summaries } },
      async create(req) {
        calls.create.push(req)
        return { sessionId: 's-new', agentPreset: 'standard' }
      },
      async prompt(req) { calls.prompt.push(req); return { accepted: true } },
      async rename(req) { calls.rename.push(req); return { title: req.title } },
      async cancel(req) { calls.cancel.push(req); return { ok: true } },
    },
    sessions: {
      get: (id) => {
        if (id !== 's-new' && id !== 's1') return undefined
        return { id, events: logs.s1?.events ?? [] }
      },
    },
    sessionQuery: {
      async readSession(id) {
        if (!logs[id]) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return logs[id]
      },
      async readTitleSnapshot(id) {
        return { sessionId: id, title: titles[id]?.title }
      },
      async readTitleSnapshots(ids) {
        return ids.map(id => ({ sessionId: id, title: titles[id]?.title }))
      },
    },
    permissionPresets: {
      catalog: () => ({
        options: [
          { value: 'workspace-write', name: '工作目录' },
          { value: 'danger-full-access', name: '完全权限' },
          { value: 'auto', name: '自动审核' },
        ],
        defaultOptions: [],
        defaultPreset: 'workspace-write',
      }),
      set(session, name) {
        if (permissionError.value && name === permissionError.value) throw new Error('auto unavailable')
        calls.set.push({ sessionId: session.id, preset: name })
      },
    },
  })
  return { access, calls, workspaces, summaries, titles, logs, permissionError }
}

test('DshAccess lists workspaces with session counts and directory status', async () => {
  const { access } = makeFakeDsh()
  assert.equal(access.available, true)
  const list = await access.listWorkspaces()
  assert.equal(list.length, 2)
  assert.deepEqual(list.map(w => w.id), ['ws-a', 'ws-b'])
  assert.deepEqual(list[0], {
    id: 'ws-a',
    title: 'Alpha',
    path: '/tmp/alpha',
    status: 'ok',
    sessionCount: 2,
    updatedAt: '2026-12-07T00:00:00.000Z',
  })
  assert.equal(list[1].status, 'missing-dir')
})

test('DshAccess lists a workspace sessions with titles, order, running and blank flags', async () => {
  const { access } = makeFakeDsh()
  const res = await access.listSessions({ workspaceId: 'ws-a' })
  assert.equal(res.workspaceId, 'ws-a')
  assert.deepEqual(res.sessions.map(s => s.sessionId), ['s1', 's2'])
  assert.equal(res.sessions[0].title, '修复 RSS 分页')
  assert.equal(res.sessions[0].running, true)
  assert.equal(res.sessions[0].updatedAt, 3000)
  assert.equal(res.sessions[1].title, '迁移到 Astro')
  assert.equal(res.sessions[1].running, false)
})

test('DshAccess refuses unknown workspace and exposes no write services gracefully', async () => {
  const { access } = makeFakeDsh()
  await assert.rejects(() => access.listSessions({ workspaceId: 'nope' }), /workspace/i)

  const empty = new DshAccess({})
  assert.equal(empty.available, false)
  assert.deepEqual(await empty.listWorkspaces(), [])
  assert.equal(await empty.createSession({ workspaceId: 'ws-a' }), null)
})

test('projectSessionEvents folds user/assistant text, reasoning, tools and approvals', () => {
  const messages = projectSessionEvents(sampleLog(), { limit: 50 })
  assert.deepEqual(messages.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'system', 'assistant'])
  assert.equal(messages.messages[0].text, '帮我把 RSS 分页修一下')
  assert.equal(messages.messages[1].text, '我先读一下现有实现。')
  assert.equal(messages.messages[1].reasoning, '先看代码')
  assert.equal(messages.messages[2].toolName, 'read')
  assert.equal(messages.messages[2].callId, 'c1')
  assert.match(messages.messages[2].toolResult, /export function paginate/)
  assert.equal(messages.messages[2].status, 'done')
  assert.equal(messages.messages[3].text, '找到了，分页是写死的。')
  assert.equal(messages.messages[4].kind, 'approval')
  assert.equal(messages.messages[4].outcome, 'allowed-once')
  assert.equal(messages.messages[5].text, '修好了，测试通过。')
  assert.equal(messages.hasMore, false)
})

test('projectSessionEvents exposes internal context as a collapsible context row', () => {
  const messages = projectSessionEvents([
    makeEvent(1, 'user/message', {
      content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-07T22:00:00+08:00' }],
    }),
  ])
  assert.equal(messages.messages.length, 1)
  assert.equal(messages.messages[0].role, 'system')
  assert.equal(messages.messages[0].kind, 'context')
  assert.equal(messages.messages[0].contextLabel, 'time-context')
})

test('projectSessionEvents paginates from the tail with beforeSeq', () => {
  const page = projectSessionEvents(sampleLog(), { limit: 2 })
  assert.equal(page.messages.length, 2)
  assert.equal(page.hasMore, true)
  assert.ok(page.nextBefore > 0)
  const older = projectSessionEvents(sampleLog(), { limit: 50, beforeSeq: page.nextBefore })
  assert.equal(older.messages.length, 4)
  assert.equal(older.hasMore, false)
})

test('DshAccess reads a session with header, title, messages and workspace', async () => {
  const { access } = makeFakeDsh()
  const res = await access.readSession({ sessionId: 's1', limit: 3 })
  assert.equal(res.sessionId, 's1')
  assert.equal(res.title, '修复 RSS 分页')
  assert.equal(res.cwd, '/tmp/alpha')
  assert.equal(res.workspaceId, 'ws-a')
  assert.equal(res.messages.length, 3)
  assert.equal(res.hasMore, true)
  assert.ok(res.nextBefore > 0)
})

test('DshAccess creates a target-workspace session, renames it, applies auto and prompts', async () => {
  const { access, calls } = makeFakeDsh()
  const created = await access.createSession({
    workspaceId: 'ws-a',
    title: '小鲸同学 · 修复分页',
    permission: 'auto',
    prompt: '请修复分页并跑测试',
  })
  assert.deepEqual(created, { sessionId: 's-new', workspaceId: 'ws-a', permission: 'auto' })
  assert.deepEqual(calls.create, [{ workspaceId: 'ws-a' }])
  assert.deepEqual(calls.rename, [{ sessionId: 's-new', title: '小鲸同学 · 修复分页' }])
  assert.deepEqual(calls.set, [{ sessionId: 's-new', preset: 'auto' }])
  assert.equal(calls.prompt.length, 1)
  assert.equal(calls.prompt[0].sessionId, 's-new')
  assert.equal(calls.prompt[0].message, '请修复分页并跑测试')
})

test('DshAccess falls back to workspace-write when the requested preset is unavailable', async () => {
  const { access, calls, permissionError } = makeFakeDsh()
  permissionError.value = 'auto'
  const created = await access.createSession({
    workspaceId: 'ws-a',
    title: '任务',
    permission: 'auto',
    prompt: '干活',
  })
  assert.equal(created.permission, 'workspace-write')
  assert.equal(created.requestedPermission, 'auto')
  assert.deepEqual(calls.set, [{ sessionId: 's-new', preset: 'workspace-write' }])
})

test('DshAccess resumes an existing session and prompts with the given mode', async () => {
  const { access, calls } = makeFakeDsh()
  const res = await access.promptSession({ sessionId: 's1', text: '继续修', mode: 'steer' })
  assert.equal(res.ok, true)
  assert.equal(calls.prompt[0].mode, 'steer')
  assert.equal(calls.prompt[0].sessionId, 's1')
})

test('DshAccess lists permission presets from the live catalog', async () => {
  const { access } = makeFakeDsh()
  const catalog = await access.listPermissionPresets()
  assert.deepEqual(catalog.options.map(o => o.value), ['workspace-write', 'danger-full-access', 'auto'])
})

test('DshAccess preview returns the last user/assistant line truncated', async () => {
  const { access } = makeFakeDsh()
  const preview = await access.readPreview('s1', 20)
  assert.equal(preview.length <= 21, true)
  assert.match(preview, /修好了|分页|RSS/)
})

test('DshAccess reads titles from the real {status, value:{title}} observation shape', async () => {
  const access = new DshAccess({
    workspaceRegistry: {
      list: () => [{ id: 'ws-a', title: 'Alpha', path: '/tmp/alpha', sessionIds: ['s1'], status: async () => 'ok' }],
    },
    sessionController: {
      async list() {
        return { items: [{ sessionId: 's1', updatedAt: 10, running: false, blank: false, cwd: '/tmp/alpha' }] }
      },
    },
    sessionQuery: {
      async readTitleSnapshots(ids) {
        return ids.map(id => ({
          sessionId: id,
          status: 'fulfilled',
          value: { session: { id, cwd: '/tmp/alpha' }, title: { title: '真实标题', source: { kind: 'user' } } },
        }))
      },
      async readTitleSnapshot(id) {
        return { session: { id, cwd: '/tmp/alpha' }, title: { title: '真实标题' } }
      },
    },
  })
  const res = await access.listSessions({ workspaceId: 'ws-a' })
  assert.equal(res.sessions[0].title, '真实标题')
})
