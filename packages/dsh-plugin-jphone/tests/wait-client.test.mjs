import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'

/**
 * `lib/client.js` 是给浏览器模块表用的 CJS 工厂，不会在 Node 里自然加载。
 * 这些用例用极小的假 DOM / 假 React 把它跑起来，验证
 * 「pendingInteraction → 桌面通知」这条主链路，而不是只测纯函数。
 *
 * 假 React 只实现本次用到的那几个 hook：useState / useRef / useEffect /
 * useCallback / useMemo。每个组件一份 hook 槽，effect 在渲染后执行（贴近 commit）。
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 装好全局假环境并返回把组件渲染出来的能力。
 * @param {{focus?: boolean}} [options]
 */
async function createHarness({ focus = false } = {}) {
  const notifications = []
  const phonePushes = []
  const openedSessions = []
  const activations = []
  const moodPosts = []

  const src = await readFile(join(ROOT, 'lib/client.js'), 'utf8')

  const storage = new Map()
  const noop = () => {}
  const g = globalThis

  const saved = {
    window: g.window,
    document: g.document,
    localStorage: g.localStorage,
    fetch: g.fetch,
    Image: g.Image,
    WebSocket: g.WebSocket,
    setTimeout: g.setTimeout,
    setInterval: g.setInterval,
    clearTimeout: g.clearTimeout,
    clearInterval: g.clearInterval,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    addEventListener: g.addEventListener,
    removeEventListener: g.removeEventListener,
  }

  const fakeWindow = g
  fakeWindow.__ModuleLoader__ = { load: (def) => { g.__clientDef = def } }
  fakeWindow.location = { protocol: 'http:', host: '127.0.0.1:20711' }
  fakeWindow.addEventListener = noop
  fakeWindow.removeEventListener = noop
  fakeWindow.dshShell = {
    version: 1,
    notify: (opts) => { notifications.push(opts); return Promise.resolve({ ok: true }) },
    onActivate: (cb) => { activations.push(cb); return () => {} },
  }
  g.window = fakeWindow

  g.document = {
    hasFocus: () => focus,
    head: { appendChild: noop },
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    body: { appendChild: noop, removeChild: noop },
  }
  g.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  g.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes('/notify/event')) phonePushes.push(JSON.parse(init.body))
    if (target.includes('/jphone/api/mood')) moodPosts.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({}) }
  }
  // 定时器全部桩掉：组件的精灵动画/气泡计时器会把测试挂住
  g.setTimeout = () => 0
  g.setInterval = () => 0
  g.clearTimeout = noop
  g.clearInterval = noop
  g.requestAnimationFrame = () => 0
  g.cancelAnimationFrame = noop
  g.Image = class { constructor() { this.decode = () => Promise.resolve() } set src(_v) {} }
  g.WebSocket = class { constructor() {} close() {} }

  // 假 React：每个组件一份 hook 槽，effect 在渲染后跑
  const instances = new Map()
  let hookIndex = 0
  let currentComponent = null
  let anon = 0

  const hooksOf = (key) => {
    if (!instances.has(key)) instances.set(key, [])
    return instances.get(key)
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const list = hooksOf(currentComponent)
      const i = hookIndex++
      if (!(i in list)) list[i] = typeof init === 'function' ? init() : init
      return [list[i], (next) => { list[i] = typeof next === 'function' ? next(list[i]) : next }]
    },
    useRef: (init) => {
      const list = hooksOf(currentComponent)
      const i = hookIndex++
      if (!(i in list)) list[i] = { current: init }
      return list[i]
    },
    useEffect: (fn) => {
      const list = hooksOf(currentComponent)
      list.effects = (list.effects || []).concat([fn])
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }

  const mount = (element) => {
    if (element == null || typeof element !== 'object') return
    const { type, props, children } = element
    if (typeof type !== 'function') {
      for (const child of children || []) mount(child)
      return
    }
    const name = type.name || `anon${anon++}`
    const prevComponent = currentComponent
    const prevIndex = hookIndex
    currentComponent = name
    hookIndex = 0

    const list = hooksOf(name)
    const pending = list.effects || []
    list.effects = []
    const output = type(props)
    for (const fn of pending) {
      const dispose = fn()
      if (typeof dispose === 'function') {
        list.disposers = (list.disposers || []).concat([dispose])
      }
    }

    currentComponent = prevComponent
    hookIndex = prevIndex
    mount(output)
  }

  runInThisContext(src, { filename: 'client.js' })
  const def = g.__clientDef
  if (!def) throw new Error('client.js 没有注册模块工厂')
  const mod = def.factory((name) => (name === 'react' ? React : {}))

  let PetComponent = null
  mod.apply({
    inject: (_deps, cb) => cb({
      uiWorkspace: { openSession: (id) => openedSessions.push(id) },
      effect: (fn) => fn(),
    }),
    slots: { inject: (_n, cb) => cb(), register: (_opts, Comp) => { PetComponent = Comp } },
    effect: (fn) => fn(),
    on: () => () => {},
    get: () => null,
  })
  if (!PetComponent) throw new Error('apply 没有注册 shell.overlay 组件')

  const statuses = new Map()
  const sessions = { ids: [], byId: {} }
  const props = {
    openSessionInDsh: (id) => openedSessions.push(id),
    useSessionStatus: (selector) => selector(statuses),
    useSessions: (selector) => selector(sessions),
  }

  return {
    notifications,
    phonePushes,
    moodPosts,
    openedSessions,
    activations,
    storage,
    statuses,
    sessions,
    /** 渲染一轮（组件树会完整重跑一遍） */
    render: () => mount(React.createElement(PetComponent, props)),
    /**
     * 连续渲染到状态稳定。
     * 真实 React 里 setState 会自动触发重渲染，effect 也在 commit 后立即执行；
     * 这里的假渲染器不调度重渲染，所以手动多跑几轮把状态传播完。
     */
    settle(rounds = 6) {
      for (let i = 0; i < rounds; i += 1) mount(React.createElement(PetComponent, props))
    },
    setWaiting(sessionId, { kind = 'approval', title = '修构建', key } = {}) {
      sessions.byId[sessionId] = { id: sessionId, displayTitle: title, retainedBy: { mainView: 1 } }
      statuses.set(sessionId, {
        running: true,
        pendingInteraction: { key: key || `${kind}:${sessionId}`, kind, sessionId },
        completionUnread: false,
      })
    },
    clearWaiting(sessionId) {
      statuses.delete(sessionId)
    },
    restore() {
      g.__clientDef = undefined
      g.window = saved.window
      g.document = saved.document
      g.localStorage = saved.localStorage
      g.fetch = saved.fetch
      g.Image = saved.Image
      g.WebSocket = saved.WebSocket
      g.setTimeout = saved.setTimeout
      g.setInterval = saved.setInterval
      g.clearTimeout = saved.clearTimeout
      g.clearInterval = saved.clearInterval
      g.requestAnimationFrame = saved.requestAnimationFrame
      g.cancelAnimationFrame = saved.cancelAnimationFrame
      g.addEventListener = saved.addEventListener
      g.removeEventListener = saved.removeEventListener
    },
  }
}

test('client.js 在假宿主里能注册 shell.overlay 并完成首次渲染', async () => {
  const harness = await createHarness()
  try {
    harness.render()
    assert.equal(harness.notifications.length, 0, '没有等待时不该发通知')
  } finally {
    harness.restore()
  }
})

test('会话出现 pendingInteraction 时发一条桌面通知，并带上会话名与替换用 id', async () => {
  const harness = await createHarness()
  try {
    harness.render()
    harness.setWaiting('sess-abc', { kind: 'approval', title: '修构建' })
    // 第一轮渲染只更新快照，effect 在渲染后跑；再渲染一轮让等待集合进入状态
    harness.render()
    harness.render()

    assert.equal(harness.notifications.length, 1, '只发一条')
    const note = harness.notifications[0]
    assert.equal(note.id, 'jphone-wait-sess-abc')
    assert.equal(note.sessionId, 'sess-abc')
    assert.match(note.title, /审批/)
    assert.match(note.body, /修构建/)
    assert.equal(note.sound, true)
  } finally {
    harness.restore()
  }
})

test('同一等待重复渲染不会重复通知（边沿去重）', async () => {
  const harness = await createHarness()
  try {
    harness.render()
    harness.setWaiting('sess-abc', { title: '修构建' })
    harness.render()
    harness.render()
    assert.equal(harness.notifications.length, 1)

    // 快照没变，再渲染三次都不该新增
    harness.render()
    harness.render()
    harness.render()
    assert.equal(harness.notifications.length, 1, '重复快照不该重复发通知')

    // 等待结束
    harness.clearWaiting('sess-abc')
    harness.render()
    harness.render()
    assert.equal(harness.notifications.length, 1, '等待结束不该再发通知')
  } finally {
    harness.restore()
  }
})

test('窗口有焦点、正看着该会话时也照发通知（不再被 focus 抑制）', async () => {
  // 回归用例：早先按 document.hasFocus() + mainView 抑制，导致开着窗口等审批
  // 的人永远收不到通知。真机复现后移除该规则，这里锁死"看着也发"。
  const harness = await createHarness({ focus: true })
  try {
    harness.render()
    harness.setWaiting('sess-abc', { title: '修构建' })
    harness.render()
    harness.render()
    assert.equal(harness.notifications.length, 1, '有焦点也应发一条')
    assert.equal(harness.notifications[0].sessionId, 'sess-abc')
  } finally {
    harness.restore()
  }
})

test('点通知（onActivate）会打开对应会话', async () => {
  const harness = await createHarness()
  try {
    harness.render()
    // effect 在渲染提交后执行，再渲染一轮让它落地
    harness.render()
    assert.ok(harness.activations.length > 0, '应该订阅了 onActivate')
    harness.activations[0]({ reason: 'notification-click', sessionId: 'sess-xyz' })
    assert.deepEqual(harness.openedSessions, ['sess-xyz'])

    // 没有 sessionId 时什么都不做，不能崩
    harness.activations[0]({ reason: 'app-activated' })
    assert.deepEqual(harness.openedSessions, ['sess-xyz'])
  } finally {
    harness.restore()
  }
})

test('等待期间把 thinking 同步给宿主（手机端能显示「深海思考」），解除后恢复', async () => {
  const harness = await createHarness()
  try {
    harness.render()
    harness.setWaiting('sess-abc', { title: '修构建' })
    // 假 React 不会因 setState 自动重渲染（真实 React 会）。这里手动把
    // 「快照 → WaitDetector state → 父组件 mood effect」这条链跑够轮数。
    harness.settle()

    const moodPosts = harness.moodPosts
    assert.ok(moodPosts.length > 0, '应该把等待状态同步给宿主')
    const waiting = moodPosts.find((body) => body.mood === 'thinking')
    assert.ok(waiting, '等待时 mood 应为 thinking')
    assert.match(waiting.moodText, /等你/)

    // 等待结束后恢复原来的 mood（原来是 idle）
    harness.clearWaiting('sess-abc')
    harness.settle()
    const restored = harness.moodPosts.filter((body) => body.mood === 'idle')
    assert.ok(restored.length > 0, '解除等待后应恢复 idle')
  } finally {
    harness.restore()
  }
})
