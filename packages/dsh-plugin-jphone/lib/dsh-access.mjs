/**
 * Host-side access to DeepSeek Harness workspaces and sessions.
 *
 * The plugin runs inside the DSH host, so it can read every registered
 * workspace and every session log without the cwd gate that applies to the
 * model-facing `session_*` tools. This module is deliberately dependency-free
 * (plain service objects in, plain JSON out) so it can be unit tested with
 * fakes.
 */

const INTERNAL_PREFIXES = [
  '<system-reminder>',
  'Time sampled while preparing',
  '[鲸Phone 独立工作区上下文]',
  '（你是小鲸同学',
]

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('').trim()
}

function isInternalText(text) {
  const clean = String(text || '').trim()
  if (!clean) return false
  return INTERNAL_PREFIXES.some(prefix => clean.startsWith(prefix))
}

function clampText(text, max = 4000) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function safeJsonParse(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

function eventSeq(event) {
  const seq = Number(event?.seq)
  return Number.isFinite(seq) ? seq : 0
}

function assistantPartsFromMessage(event) {
  const content = event?.data?.message?.content ?? event?.data?.content ?? event?.data?.stream?.chunks ?? []
  if (!Array.isArray(content)) {
    return { text: textOfContent(content), reasoning: '' }
  }
  const text = []
  const reasoning = []
  for (const part of content) {
    if (typeof part === 'string') {
      text.push(part)
      continue
    }
    if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text)
    else if ((part?.type === 'reasoning' || part?.type === 'thinking') && typeof part.text === 'string') {
      reasoning.push(part.text)
    }
  }
  return { text: text.join('').trim(), reasoning: reasoning.join('').trim() }
}

function contextLabelOf(text) {
  const value = String(text || '').trim()
  if (value.startsWith('Time sampled')) return 'time-context'
  if (value.startsWith('<system-reminder>')) return 'system-reminder'
  if (value.startsWith('[鲸Phone')) return 'jphone-context'
  if (value.startsWith('（你是小鲸同学')) return 'persona'
  return 'context'
}

/**
 * Fold raw Session events into the compact message rows the App renders.
 * Pure function: same input always yields the same page.
 *
 * @param {readonly object[]} events raw session events in seq order
 * @param {{ limit?: number, beforeSeq?: number }} [opts]
 * @returns {{ messages: object[], hasMore: boolean, nextBefore: number | null }}
 */
export function projectSessionEvents(events = [], opts = {}) {
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : 80
  const beforeSeq = Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0 ? Number(opts.beforeSeq) : null
  const rows = []
  const toolByCallId = new Map()
  const approvalById = new Map()

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue
    const seq = eventSeq(event)
    const time = Number(event.time) || 0
    const data = event.data || {}

    if (event.type === 'user/message') {
      const text = textOfContent(data.content)
      if (!text) continue
      if (isInternalText(text)) {
        rows.push({
          id: `ctx-${seq}`,
          role: 'system',
          kind: 'context',
          contextLabel: contextLabelOf(text),
          text: clampText(text, 8000),
          seq,
          time,
        })
        continue
      }
      if (text.startsWith('[后台回报 · 不是用户消息]')) {
        const report = text
          .replace(/^\[后台回报 · 不是用户消息\]\n?/, '')
          .replace(/\n*请用 1-3 句向用户汇报[\s\S]*$/, '')
          .trim()
        if (report) {
          rows.push({ id: `report-${seq}`, role: 'system', kind: 'report', text: report, seq, time })
        }
        continue
      }
      rows.push({
        id: data.id || `u-${seq}`,
        role: 'user',
        text,
        seq,
        time,
      })
      continue
    }

    if (event.type === 'assistant/message') {
      const { text, reasoning } = assistantPartsFromMessage(event)
      if (!text && !reasoning) continue
      rows.push({
        id: `a-${seq}`,
        role: 'assistant',
        text,
        reasoning: clampText(reasoning, 12000),
        seq,
        time,
      })
      continue
    }

    if (event.type === 'tool/call') {
      const callId = String(data.callId || data.id || `tool-${seq}`)
      const row = {
        id: `t-${seq}`,
        role: 'tool',
        text: '',
        seq,
        time,
        callId,
        toolName: String(data.name || 'tool'),
        toolArgs: safeJsonParse(data.arguments ?? data.args ?? null),
        status: 'running',
        toolResult: '',
      }
      toolByCallId.set(callId, row)
      rows.push(row)
      continue
    }

    if (event.type === 'tool/result') {
      const callId = String(data.toolCallId || data.callId || data.message?.toolCallId || '')
      const row = toolByCallId.get(callId)
      const resultText = clampText(textOfContent(data.message?.content ?? data.content), 4000)
      const errorText = data.error ? clampText(String(data.error?.message || data.error), 1000) : ''
      if (row) {
        row.toolResult = resultText || errorText
        row.status = errorText && !resultText ? 'error' : 'done'
        row.time = time || row.time
      } else if (resultText || errorText) {
        rows.push({
          id: `tr-${seq}`,
          role: 'tool',
          text: '',
          seq,
          time,
          callId,
          toolName: 'tool',
          toolArgs: null,
          status: errorText && !resultText ? 'error' : 'done',
          toolResult: resultText || errorText,
        })
      }
      continue
    }

    if (event.type === 'approval/asked') {
      const id = String(data.id || `ap-${seq}`)
      const row = {
        id: `ap-${id}`,
        role: 'system',
        kind: 'approval',
        text: `请求审批：${String(data.toolName || '工具')}`,
        reason: data.reason ? String(data.reason) : '',
        callId: data.callId ? String(data.callId) : '',
        seq,
        time,
        outcome: 'pending',
      }
      approvalById.set(id, row)
      rows.push(row)
      continue
    }

    if (event.type === 'approval/decided') {
      const id = String(data.id || '')
      const row = approvalById.get(id)
      if (row) {
        row.outcome = String(data.outcome || 'unknown')
        row.time = time || row.time
      }
      continue
    }
  }

  rows.sort((a, b) => (a.seq || 0) - (b.seq || 0))
  const filtered = beforeSeq === null ? rows : rows.filter(row => (row.seq || 0) < beforeSeq)
  const page = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered
  return {
    messages: page,
    hasMore: filtered.length > page.length,
    nextBefore: page.length > 0 ? page[0].seq : null,
  }
}

function titleOfSnapshot(result) {
  if (!result) return ''
  const value = result.value ?? result
  const raw = value.title
  if (typeof raw === 'string') return raw
  if (raw && typeof raw.title === 'string') return raw.title
  if (value.session?.title) return String(value.session.title)
  return ''
}

function headerOfSnapshot(snapshot) {
  return snapshot?.session ?? snapshot?.header ?? snapshot?.sessionHeader ?? null
}

function eventsOfSnapshot(snapshot, liveSession) {
  if (Array.isArray(snapshot?.events)) return snapshot.events
  if (Array.isArray(liveSession?.events)) return liveSession.events
  if (typeof liveSession?.getEvents === 'function') return liveSession.getEvents()
  return []
}

export class DshAccess {
  constructor(services = {}) {
    this.workspaceRegistry = services.workspaceRegistry ?? null
    this.sessionController = services.sessionController ?? null
    this.sessions = services.sessions ?? null
    this.sessionQuery = services.sessionQuery ?? null
    this.permissionPresets = services.permissionPresets ?? null
    this.agents = services.agents ?? null
    this._workspaceCache = null
  }

  get available() {
    return Boolean(this.workspaceRegistry && (this.sessionController || this.sessionQuery))
  }

  get canWrite() {
    return Boolean(this.sessionController)
  }

  diagnostics() {
    return {
      workspaceRegistry: Boolean(this.workspaceRegistry),
      sessionController: Boolean(this.sessionController),
      sessions: Boolean(this.sessions),
      sessionQuery: Boolean(this.sessionQuery),
      permissionPresets: Boolean(this.permissionPresets),
      agents: Boolean(this.agents),
    }
  }

  async _workspaces() {
    if (!this.workspaceRegistry) return []
    if (this._workspaceCache) return this._workspaceCache
    let list = []
    try {
      list = typeof this.workspaceRegistry.list === 'function' ? this.workspaceRegistry.list() : []
    } catch {
      list = []
    }
    this._workspaceCache = Array.isArray(list) ? list : []
    return this._workspaceCache
  }

  _invalidateWorkspaces() {
    this._workspaceCache = null
  }

  async listWorkspaces() {
    const workspaces = await this._workspaces()
    const out = []
    for (const workspace of workspaces) {
      if (!workspace || !workspace.id) continue
      let status = 'ok'
      try {
        if (typeof workspace.status === 'function') status = await workspace.status()
        else if (typeof workspace.path === 'string') status = 'ok'
      } catch {
        status = 'unknown'
      }
      const archived = new Set(this.workspaceRegistry?.archivedSessionIds ?? [])
      const sessions = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.filter(id => !archived.has(id)) : []
      out.push({
        id: String(workspace.id),
        title: String(workspace.title || workspace.path || workspace.id),
        path: String(workspace.path || ''),
        status,
        sessionCount: sessions.length,
        updatedAt: workspace.updatedAt ?? null,
      })
    }
    // 工作区按最近修改时间倒序；没有时间戳的排最后，再按标题稳定排序。
    const timeOf = (value) => {
      if (value instanceof Date) return value.getTime()
      if (typeof value === 'number' && Number.isFinite(value)) return value
      const parsed = Date.parse(String(value || ''))
      return Number.isNaN(parsed) ? 0 : parsed
    }
    out.sort((a, b) => {
      const byTime = timeOf(b.updatedAt) - timeOf(a.updatedAt)
      return byTime !== 0 ? byTime : String(a.title).localeCompare(String(b.title))
    })
    return out
  }

  async _summaries() {
    if (!this.sessionController || typeof this.sessionController.list !== 'function') return null
    try {
      const value = await this.sessionController.list({})
      const items = Array.isArray(value) ? value : value?.items
      if (!Array.isArray(items)) return null
      const map = new Map()
      for (const item of items) {
        if (item?.sessionId) map.set(String(item.sessionId), item)
      }
      return map
    } catch {
      return null
    }
  }

  async _titles(ids) {
    const map = new Map()
    if (!this.sessionQuery || typeof this.sessionQuery.readTitleSnapshots !== 'function' || ids.length === 0) return map
    try {
      const results = await this.sessionQuery.readTitleSnapshots(ids)
      if (Array.isArray(results)) {
        for (const result of results) {
          if (!result || result.error || result.status === 'rejected') continue
          const id = String(result.sessionId || result.id || '')
          const title = titleOfSnapshot(result)
          if (id && title) map.set(id, title)
        }
      }
    } catch {
      // title is optional
    }
    return map
  }

  async _allRecords() {
    if (!this.sessionQuery || typeof this.sessionQuery.listSessions !== 'function') return []
    try {
      const records = await this.sessionQuery.listSessions()
      return Array.isArray(records) ? records : []
    } catch {
      return []
    }
  }

  /**
   * List one workspace's sessions in the workspace's own order.
   * @param {{ workspaceId: string }} opts
   */
  async listSessions({ workspaceId } = {}) {
    if (!this.workspaceRegistry) throw new Error('workspace registry unavailable')
    const workspaces = await this._workspaces()
    const workspace = workspaces.find(w => String(w.id) === String(workspaceId))
    if (!workspace) throw new Error(`workspace not found: ${workspaceId}`)

    const archived = new Set(this.workspaceRegistry?.archivedSessionIds ?? [])
    const ids = (Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [])
      .map(String)
      .filter(id => !archived.has(id))
    const summaries = await this._summaries()
    const titles = await this._titles(ids)
    const records = summaries ? [] : await this._allRecords()
    const recordMap = new Map(records.map(record => [String(record?.header?.id ?? record?.sessionId ?? ''), record]))

    const sessions = []
    for (const id of ids) {
      const summary = summaries?.get(id) ?? null
      const record = recordMap.get(id) ?? null
      const header = record?.header ?? null
      if (!summary && !header) continue
      const origin = summary?.origin ?? header?.origin
      if (origin === 'subagent') continue
      const cwd = summary?.cwd ?? header?.cwd ?? ''
      const title = titles.get(id) || (summary?.blank ? '新会话' : '未命名会话')
      sessions.push({
        sessionId: id,
        title,
        updatedAt: Number(summary?.updatedAt ?? header?.createdAt ?? 0),
        running: Boolean(summary?.running),
        blank: Boolean(summary?.blank),
        cwd: String(cwd || ''),
        agentAvailable: summary?.agentAvailable ?? Boolean(record?.live),
        origin: origin ?? null,
        parentSessionId: summary?.parentSessionId ?? header?.parentSession ?? null,
      })
    }
    return { workspaceId: String(workspace.id), title: String(workspace.title || ''), path: String(workspace.path || ''), sessions }
  }

  /**
   * Read one session into a compact, app-safe projection.
   * @param {{ sessionId: string, limit?: number, beforeSeq?: number }} opts
   */
  async readSession({ sessionId, limit = 80, beforeSeq = null } = {}) {
    if (!sessionId) throw new Error('sessionId is required')
    let snapshot = null
    let liveSession = null
    if (this.sessionQuery && typeof this.sessionQuery.readSession === 'function') {
      snapshot = await this.sessionQuery.readSession(sessionId)
    }
    if (!snapshot && this.sessions && typeof this.sessions.get === 'function') {
      liveSession = this.sessions.get(sessionId) ?? null
    }
    if (!snapshot && !liveSession) throw new Error(`session not found: ${sessionId}`)

    const header = headerOfSnapshot(snapshot) ?? { id: sessionId, cwd: liveSession?.meta?.cwd }
    const events = eventsOfSnapshot(snapshot, liveSession)
    const projected = projectSessionEvents(events, { limit, beforeSeq })

    let title = ''
    if (this.sessionQuery && typeof this.sessionQuery.readTitleSnapshot === 'function') {
      try {
        title = titleOfSnapshot(await this.sessionQuery.readTitleSnapshot(sessionId))
      } catch {}
    }
    if (!title) {
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i]?.type === 'session/title' && events[i]?.data?.title) {
          title = String(events[i].data.title)
          break
        }
      }
    }

    const cwd = String(header?.cwd || liveSession?.meta?.cwd || '')
    let workspaceId = null
    if (cwd) {
      const workspaces = await this._workspaces()
      workspaceId = workspaces.find(w => String(w.path) === cwd)?.id ?? null
    }

    return {
      sessionId: String(header?.id || sessionId),
      title: title || '未命名会话',
      cwd,
      workspaceId: workspaceId ? String(workspaceId) : null,
      live: Boolean(liveSession),
      messages: projected.messages,
      hasMore: projected.hasMore,
      nextBefore: projected.nextBefore,
      messageCount: events.filter(e => e?.type === 'user/message' || e?.type === 'assistant/message').length,
    }
  }

  /**
   * Last visible line for a ref card / preview.
   * @param {string} sessionId
   * @param {number} [max]
   */
  async readEvents(sessionId) {
    if (!sessionId) return []
    const live = this.sessions?.get?.(sessionId)
    const liveEvents = live?.events ?? live?.getEvents?.()
    if (Array.isArray(liveEvents) && liveEvents.length > 0) return liveEvents
    if (!this.sessionQuery || typeof this.sessionQuery.readSession !== 'function') return []
    try {
      const snapshot = await this.sessionQuery.readSession(sessionId)
      return Array.isArray(snapshot?.events) ? snapshot.events : []
    } catch {
      return []
    }
  }

  async readPreview(sessionId, max = 120) {
    try {
      const res = await this.readSession({ sessionId, limit: 20 })
      const last = [...res.messages].reverse().find(m => (m.role === 'user' || m.role === 'assistant') && m.text)
      if (!last) return ''
      const clean = String(last.text).replace(/\s+/g, ' ').trim()
      return clean.length > max ? `${clean.slice(0, max)}…` : clean
    } catch {
      return ''
    }
  }

  async listPermissionPresets() {
    if (!this.permissionPresets || typeof this.permissionPresets.catalog !== 'function') return { options: [], defaultOptions: [], defaultPreset: '' }
    try {
      return this.permissionPresets.catalog()
    } catch {
      return { options: [], defaultOptions: [], defaultPreset: '' }
    }
  }

  _liveSession(sessionId) {
    if (!this.sessions || typeof this.sessions.get !== 'function') return null
    try { return this.sessions.get(sessionId) ?? null } catch { return null }
  }

  /**
   * Apply a permission preset to a live session, with a safe fallback.
   * @returns {{ applied: string, requested: string, fallback: boolean }}
   */
  async setPermission(sessionId, preset) {
    const requested = String(preset || '').trim()
    if (!requested || !this.permissionPresets || typeof this.permissionPresets.set !== 'function') {
      return { applied: requested || '', requested, fallback: false }
    }
    let session = this._liveSession(sessionId)
    if (!session && this.agents && typeof this.agents.resolveAgent === 'function') {
      try {
        const agent = await this.agents.resolveAgent(sessionId)
        session = agent?.session ?? null
      } catch {}
    }
    if (!session) return { applied: '', requested, fallback: false }
    try {
      this.permissionPresets.set(session, requested)
      return { applied: requested, requested, fallback: false }
    } catch {
      if (requested !== 'workspace-write') {
        try {
          this.permissionPresets.set(session, 'workspace-write')
          return { applied: 'workspace-write', requested, fallback: true }
        } catch {}
      }
      return { applied: '', requested, fallback: false }
    }
  }

  async _prompt(sessionId, text, mode = 'queue') {
    if (!this.sessionController) return false
    const clean = String(text ?? '').trim()
    if (!clean) return false
    const content = [{ type: 'text', text: clean }]
    if (typeof this.sessionController.prompt === 'function') {
      try {
        await this.sessionController.prompt({
          sessionId,
          requestId: `jphone-dsh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          mode,
          message: clean,
          content,
        }, new AbortController().signal)
        return true
      } catch {}
    }
    if (this.sessionController.resolveAgent) {
      try {
        const agent = await this.sessionController.resolveAgent(sessionId)
        if (agent) {
          if (mode === 'steer' && typeof agent.steer === 'function') {
            await agent.steer(clean)
            return true
          }
          if (typeof agent.followup === 'function') {
            await agent.followup(clean)
            return true
          }
        }
      } catch {}
    }
    return false
  }

  /**
   * Create a session inside a target workspace and optionally dispatch a prompt.
   */
  async createSession({ workspaceId, title = '', permission = '', prompt = '', agentPreset = '' } = {}) {
    if (!this.sessionController || typeof this.sessionController.create !== 'function') return null
    const created = await this.sessionController.create({
      workspaceId,
      ...(agentPreset ? { agentPreset } : {}),
    })
    const sessionId = created?.sessionId
    if (!sessionId) return null
    this._invalidateWorkspaces()
    if (title && typeof this.sessionController.rename === 'function') {
      try { await this.sessionController.rename({ sessionId, title: String(title) }) } catch {}
    }
    const permissionResult = permission ? await this.setPermission(sessionId, permission) : { applied: '', requested: '', fallback: false }
    if (prompt) await this._prompt(sessionId, prompt, 'queue')
    return {
      sessionId,
      workspaceId,
      permission: permissionResult.applied || undefined,
      ...(permissionResult.fallback ? { requestedPermission: permissionResult.requested } : {}),
    }
  }

  async promptSession({ sessionId, text, mode = 'queue' } = {}) {
    const ok = await this._prompt(sessionId, text, mode)
    return { ok }
  }

  async cancelSession(sessionId) {
    if (!this.sessionController || typeof this.sessionController.cancel !== 'function') return { ok: false }
    try {
      await this.sessionController.cancel({ sessionId })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }
}
