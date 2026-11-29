import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WAIT_NOTIFY_THROTTLE_MS,
  collectWaiting,
  diffWaiting,
  shouldNotify,
  buildDesktopNotification,
  buildServerChanPayload,
  describeWaitingKind,
  isViewingSession,
} from '../lib/wait-watch.mjs'

/**
 * 构造一个 SessionStatus 快照（Map<SessionId, SessionStatus>），只填本模块关心的字段。
 * @param {Record<string, {running?: boolean, pendingInteraction?: object, completionUnread?: boolean}>} rows
 * @returns {Map<string, object>}
 */
function statuses(rows) {
  return new Map(Object.entries(rows))
}

/** 构造 SessionListState 的最小形状，只需要 byId 里用于取显示名的字段。 */
function sessions(rows) {
  const byId = {}
  for (const [id, row] of Object.entries(rows)) byId[id] = { id, ...row }
  return { ids: Object.keys(rows), byId }
}

test('collectWaiting 只收 pendingInteraction 的会话，不把 running 当等待', () => {
  const waiting = collectWaiting(
    statuses({
      s1: { running: true, pendingInteraction: { key: 'approval:1', kind: 'approval', sessionId: 's1' } },
      s2: { running: true, pendingInteraction: undefined },
      s3: { running: false, pendingInteraction: { key: 'question:s3:c9', kind: 'question', sessionId: 's3' } },
      s4: { running: false, pendingInteraction: undefined, completionUnread: true },
    }),
    sessions({ s1: { title: '修构建' }, s3: { displayTitle: '写周报' }, s4: { title: '跑完的' } }),
  )

  assert.deepEqual(waiting.map((w) => w.sessionId), ['s1', 's3'])
  assert.equal(waiting[0].kind, 'approval')
  assert.equal(waiting[0].key, 'approval:1')
  assert.equal(waiting[0].title, '修构建')
  assert.equal(waiting[1].kind, 'question')
  assert.equal(waiting[1].title, '写周报')
})

test('collectWaiting 在缺标题时回落 displayTitle / 短 id，且不受 map 顺序影响', () => {
  const waiting = collectWaiting(
    statuses({
      b: { pendingInteraction: { key: 'k-b', kind: 'plan-review' } },
      a: { pendingInteraction: { key: 'k-a', kind: 'approval' } },
    }),
    sessions({ a: { displayTitle: '会话甲' } }),
  )
  assert.deepEqual(waiting.map((w) => w.sessionId), ['a', 'b'])
  assert.equal(waiting[0].title, '会话甲')
  assert.equal(waiting[1].title, 'b')
})

test('collectWaiting 容忍空快照与缺 sessionId 的 interaction', () => {
  assert.deepEqual(collectWaiting(undefined, undefined), [])
  assert.deepEqual(collectWaiting(statuses({}), sessions({})), [])
  // interaction 没带 sessionId 时用 map 的 key 兜底
  const waiting = collectWaiting(
    statuses({ s9: { pendingInteraction: { key: 'k', kind: 'approval' } } }),
    sessions({}),
  )
  assert.equal(waiting[0].sessionId, 's9')
})

test('diffWaiting 只在「无 → 有」时产出新增，重复快照不重复触发', () => {
  const one = [{ sessionId: 's1', key: 'approval:1', kind: 'approval', title: 'A' }]
  const first = diffWaiting([], one)
  assert.deepEqual(first.appeared.map((w) => w.key), ['approval:1'])
  assert.deepEqual(first.cleared, [])

  // 同一份快照再算一次：没有新增，也没有清除
  const again = diffWaiting(one, one)
  assert.deepEqual(again.appeared, [])
  assert.deepEqual(again.cleared, [])

  // 进程内换了 key（同一会话的第二个请求）：算新的一次等待
  const second = [{ sessionId: 's1', key: 'approval:2', kind: 'approval', title: 'A' }]
  assert.deepEqual(diffWaiting(one, second).appeared.map((w) => w.key), ['approval:2'])
})

test('diffWaiting 识别清除（等待结束），用于撤下气泡与通知', () => {
  const one = [{ sessionId: 's1', key: 'approval:1', kind: 'approval', title: 'A' }]
  const cleared = diffWaiting(one, [])
  assert.deepEqual(cleared.appeared, [])
  assert.deepEqual(cleared.cleared.map((w) => w.sessionId), ['s1'])
})

test('shouldNotify 只受节流窗口约束，不看用户是否正盯着该会话', () => {
  const now = 1_000_000
  const entry = { sessionId: 's1', key: 'approval:1', kind: 'approval', title: 'A' }

  // 从未发过 -> 发
  assert.equal(shouldNotify(entry, { lastSentAt: {}, now }), true)

  // 30 秒内同会话刚发过 -> 不发
  assert.equal(shouldNotify(entry, { lastSentAt: { s1: now - 5_000 }, now }), false)

  // 超过窗口 -> 可以再发
  assert.equal(
    shouldNotify(entry, { lastSentAt: { s1: now - WAIT_NOTIFY_THROTTLE_MS - 1 }, now }),
    true,
  )

  // 用户正看着这个会话也要发：桌宠在等你，和"要不要打扰"是两件事。
  // 之前这里按 document.hasFocus() 抑制，导致开着窗口时永远等不到通知。
  assert.equal(shouldNotify(entry, { lastSentAt: {}, now, viewing: 's1' }), true)

  // 传了别的会话也不影响
  assert.equal(shouldNotify(entry, { lastSentAt: {}, now, viewing: 's2' }), true)
})

test('isViewingSession 只在窗口有焦点且选中该会话时为真', () => {
  assert.equal(isViewingSession('s1', { focused: true, activeSessionId: 's1' }), true)
  assert.equal(isViewingSession('s1', { focused: false, activeSessionId: 's1' }), false)
  assert.equal(isViewingSession('s1', { focused: true, activeSessionId: 's2' }), false)
  assert.equal(isViewingSession('s1', { focused: true, activeSessionId: null }), false)
})

test('buildDesktopNotification 单会话：标题点题、正文带上会话名、id 可替换', () => {
  const note = buildDesktopNotification(
    [{ sessionId: 's1', key: 'approval:1', kind: 'approval', title: '修构建' }],
    { productName: '小鲸同学' },
  )
  assert.equal(note.id, 'jphone-wait-s1')
  assert.equal(note.sessionId, 's1')
  assert.equal(note.sound, true)
  assert.match(note.title, /确认|审批/)
  assert.match(note.body, /修构建/)
  assert.ok(note.body.length <= 120, '正文要能塞进系统通知')
})

test('buildDesktopNotification 多会话：合并成一条，固定 id 避免堆叠', () => {
  const note = buildDesktopNotification([
    { sessionId: 's1', key: 'approval:1', kind: 'approval', title: '修构建' },
    { sessionId: 's2', key: 'question:s2:c1', kind: 'question', title: '写周报' },
  ])
  assert.equal(note.id, 'jphone-wait-multi')
  assert.equal(note.sessionId, undefined)
  assert.match(note.title, /2/)
  // 两个会话名都应出现在正文里，方便一眼看出该点哪个
  assert.match(note.body, /修构建/)
  assert.match(note.body, /写周报/)
})

test('buildDesktopNotification 正文永远不会超过 120 字（系统通知放不下更多）', () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    sessionId: `s${i}`,
    key: `approval:${i}`,
    kind: 'approval',
    title: '一个特别特别长的会话标题'.repeat(3),
  }))
  const note = buildDesktopNotification(many)
  assert.ok(note.body.length <= 120, `body 超长：${note.body.length}`)
  assert.ok(note.title.length <= 40, `title 超长：${note.title.length}`)
})

test('describeWaitingKind 把 DSH 的三种 kind 说成人话', () => {
  assert.match(describeWaitingKind('approval'), /审批/)
  assert.match(describeWaitingKind('question'), /提问|回答/)
  assert.match(describeWaitingKind('plan-review'), /计划/)
  // 未知 kind 也要有兜底文案，不能出现 undefined
  assert.match(describeWaitingKind('something-new'), /确认/)
  assert.match(describeWaitingKind(undefined), /确认/)
})

test('buildServerChanPayload 给手机推送一条带会话名的消息', () => {
  const payload = buildServerChanPayload([
    { sessionId: 's1', key: 'approval:1', kind: 'approval', title: '修构建' },
  ])
  assert.match(payload.title, /小鲸同学/)
  assert.match(payload.desp, /修构建/)
  assert.ok(payload.title.length <= 32, 'ServerChan 标题上限 32 字')
})
