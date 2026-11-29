/**
 * 「等待界面」检测：把 DSH 客户端会话状态折算成桌面通知 + 桌宠动作。
 *
 * 数据源是 `dsh-client-ui-session` 暴露的 `SessionStatus` 快照
 * （`useSessionStatus()`，root scope 的 standard props，`shell.overlay` 直接拿得到）：
 *
 *   SessionStatus = { running, pendingInteraction, completionUnread }
 *
 * `pendingInteraction` 正是 DSH 渲染审批卡片 / 提问卡片 / 计划审阅卡片的那份状态，
 * 因此它比在 host 侧猜 `session/event` 事件名更靠近真相。本模块只做纯计算，
 * 不碰 DOM、不碰网络，方便用 `node --test` 直接覆盖。
 */

/** 同一会话两次通知之间的最小间隔（毫秒）。壳侧不会替我们节流。 */
export const WAIT_NOTIFY_THROTTLE_MS = 30_000

/** 系统通知放得下的上限（壳侧文档建议 title ≤ 40、body ≤ 120）。 */
const MAX_TITLE = 40
const MAX_BODY = 120

/** ServerChan 的标题上限是 32 字。 */
const MAX_SC_TITLE = 32

/**
 * 按显示宽度截断，不切碎代理对 / 组合字符。
 * @param {unknown} value - 任意值，非字符串会被转成字符串
 * @param {number} limit - 最大字符数
 * @returns {string}
 */
function clamp(value, limit) {
  const text = String(value ?? '')
  const chars = Array.from(text)
  return chars.length <= limit ? text : chars.slice(0, Math.max(0, limit - 1)).join('') + '…'
}

/**
 * 统一的 Map / 普通对象遍历。
 * @param {unknown} collection - Map 或普通对象
 * @param {(key: string, value: unknown) => void} visit
 */
function forEachEntry(collection, visit) {
  if (!collection || typeof collection !== 'object') return
  if (typeof collection.forEach === 'function' && typeof collection.get === 'function') {
    collection.forEach((value, key) => visit(String(key), value))
    return
  }
  for (const [key, value] of Object.entries(collection)) visit(key, value)
}

/**
 * 取会话的人类可读名字：优先 displayTitle，其次 title，最后用短 id 兜底。
 * @param {unknown} sessions - SessionListState 形状，只用到 byId
 * @param {string} sessionId
 * @returns {string}
 */
function sessionLabel(sessions, sessionId) {
  const row = sessions?.byId?.[sessionId]
  const name = row?.displayTitle || row?.title
  if (name) return String(name)
  // 会话 id 往往很长，取前 8 位足够辨认，也不占正文空间
  return String(sessionId).slice(0, 8)
}

/**
 * 从会话状态快照里挑出所有正卡在等待界面的会话。
 *
 * 只看 `pendingInteraction`：`running` 是"还在干活"，`completionUnread` 是"跑完了没人看"，
 * 都不是"等你点一下才能继续"，不该驱动等待动作。
 *
 * @param {unknown} statuses - ReadonlyMap<SessionId, SessionStatus> 或同形状对象
 * @param {unknown} sessions - SessionListState 形状（用于取会话名）
 * @returns {Array<{sessionId: string, key: string, kind: string, title: string}>} 按 sessionId 稳定排序
 */
export function collectWaiting(statuses, sessions) {
  /** @type {Array<{sessionId: string, key: string, kind: string, title: string}>} */
  const waiting = []
  forEachEntry(statuses, (id, status) => {
    const interaction = status?.pendingInteraction
    if (!interaction) return
    const sessionId = String(interaction.sessionId ?? id)
    waiting.push({
      sessionId,
      key: String(interaction.key ?? `${interaction.kind ?? 'wait'}:${sessionId}`),
      kind: String(interaction.kind ?? 'approval'),
      title: sessionLabel(sessions, sessionId),
    })
  })
  waiting.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
  return waiting
}

/**
 * 比较前后两次快照，只产出边沿事件，避免同一等待被反复播报。
 *
 * 以 `key` 判等（而非 sessionId）：同一会话里出现第二个请求是**新**的等待，
 * 结算掉旧请求则是一次 `cleared`。
 *
 * @param {Array<{sessionId: string, key: string}>} previous - 上一轮 collectWaiting 结果
 * @param {Array<{sessionId: string, key: string}>} next - 本轮 collectWaiting 结果
 * @returns {{appeared: Array<any>, cleared: Array<any>}}
 */
export function diffWaiting(previous, next) {
  const prevList = Array.isArray(previous) ? previous : []
  const nextList = Array.isArray(next) ? next : []
  const prevKeys = new Set(prevList.map((item) => item.key))
  const nextKeys = new Set(nextList.map((item) => item.key))
  return {
    appeared: nextList.filter((item) => !prevKeys.has(item.key)),
    cleared: prevList.filter((item) => !nextKeys.has(item.key)),
  }
}

/**
 * 用户此刻是否就在盯着这个会话。
 *
 * 两条都要满足：窗口有焦点（`document.hasFocus()`），且当前选中的就是它。
 * 光有焦点不算——他可能在看另一个会话的侧边栏。
 *
 * @param {string} sessionId
 * @param {{focused: boolean, activeSessionId: string|null|undefined}} context
 * @returns {boolean}
 */
export function isViewingSession(sessionId, { focused, activeSessionId } = {}) {
  if (!focused) return false
  if (!activeSessionId) return false
  return String(activeSessionId) === String(sessionId)
}

/**
 * 该不该为这条等待发通知。
 *
 * 只看节流窗口，**不看**用户是否正盯着该会话。
 *
 * 壳侧文档建议"用户正在看那个会话时不用发"，但真机上这条规则的实际效果是：
 * 你正开着窗口等审批时，通知永远不来——而那恰恰是最需要提醒的时刻。
 * 桌宠在等你（视觉）和要不要发系统通知（打断）是两件事，交给用户自己关开关更合理。
 *
 * @param {{sessionId: string}} entry - 一条等待
 * @param {{lastSentAt?: Record<string, number>, now?: number, viewing?: string|null}} context
 *   `lastSentAt` 以 sessionId 为键记录上次发送时间；`viewing` 仅为兼容旧调用方保留，不再参与判断
 * @returns {boolean}
 */
export function shouldNotify(entry, { lastSentAt = {}, now = Date.now() } = {}) {
  const sessionId = String(entry?.sessionId ?? '')
  if (!sessionId) return false
  const previous = Number(lastSentAt?.[sessionId])
  if (Number.isFinite(previous) && now - previous < WAIT_NOTIFY_THROTTLE_MS) return false
  return true
}

/**
 * 把 DSH 的 pendingInteraction.kind 翻成中文标签。
 * 未知 kind 也要有兜底——DSH 以后加新类型时不能显示 undefined。
 *
 * @param {string|undefined} kind
 * @returns {string}
 */
export function describeWaitingKind(kind) {
  switch (String(kind || '')) {
    case 'approval':
      return '等待审批'
    case 'question':
      return '等你回答'
    case 'plan-review':
      return '计划待审'
    default:
      return '等你确认'
  }
}

/** 短版动作词，用于拼通知标题（"有审批等你拍板"）。 */
function shortAction(kind) {
  switch (String(kind || '')) {
    case 'approval':
      return '审批'
    case 'question':
      return '问题'
    case 'plan-review':
      return '计划'
    default:
      return '确认'
  }
}

/**
 * 拼一条可交给 `window.dshShell.notify()` 的载荷。
 *
 * 单会话：`id` 用 `jphone-wait-<sessionId>`，同一会话重复发是替换而不是堆叠。
 * 多会话：合并成一条，`id` 固定 `jphone-wait-multi`，同样只占一个位置。
 *
 * @param {Array<{sessionId: string, kind: string, title: string}>} entries
 * @param {{productName?: string}} [options]
 * @returns {{title: string, body: string, id: string, sessionId?: string, sound: boolean}}
 */
export function buildDesktopNotification(entries, { productName = '小鲸同学' } = {}) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : []
  if (list.length === 0) {
    return { title: productName, body: '', id: 'jphone-wait', sound: true }
  }

  if (list.length === 1) {
    const only = list[0]
    return {
      id: `jphone-wait-${only.sessionId}`,
      sessionId: only.sessionId,
      title: clamp(`${productName}：有${shortAction(only.kind)}等你拍板`, MAX_TITLE),
      body: clamp(`「${only.title}」${describeWaitingKind(only.kind)}，点一下切回去`, MAX_BODY),
      sound: true,
    }
  }

  const names = list.map((item) => `${item.title}（${shortAction(item.kind)}）`).join('、')
  return {
    id: 'jphone-wait-multi',
    title: clamp(`${list.length} 个会话等你处理`, MAX_TITLE),
    body: clamp(names, MAX_BODY),
    sound: true,
  }
}

/**
 * 拼一条 ServerChan（手机 / 微信）推送载荷。
 *
 * @param {Array<{sessionId: string, kind: string, title: string}>} entries
 * @returns {{title: string, desp: string}}
 */
export function buildServerChanPayload(entries) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : []
  if (list.length === 0) {
    return { title: '小鲸同学：有确认待处理', desp: 'DSH 里有一个待确认请求。' }
  }
  const lines = list
    .map((item) => `- **${item.title}**：${describeWaitingKind(item.kind)}`)
    .join('\n')
  const title = list.length === 1
    ? `小鲸同学：${shortAction(list[0].kind)}待处理`
    : `小鲸同学：${list.length} 个确认待处理`
  return {
    title: clamp(title, MAX_SC_TITLE),
    desp: `小鲸同学在等你拍板：\n\n${lines}\n\n打开 DSH 就能继续。`,
  }
}
