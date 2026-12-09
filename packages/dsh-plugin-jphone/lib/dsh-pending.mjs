/**
 * Human-in-the-loop relay for DSH approvals and questions.
 *
 * DSH dispatches `approval/request` and `user-questions/request` as *ordered
 * waterfalls*: a listener that waits blocks every listener after it.  This hub
 * prepends itself, starts the desktop answerer via `next()`, and races the
 * mobile answer against it.  The session service still records exactly one
 * decision; the losing surface's late answer is discarded.
 */

const DEFAULT_REMINDER_MINUTES = 5
const DEFAULT_REPEAT_MINUTES = 30
const DEFAULT_REMINDER_MAX = 3
const SUMMARY_MAX = 600

function truncate(value, max = SUMMARY_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function isNoProvider(value) {
  if (value === 'unavailable') return true
  if (value && typeof value === 'object' && 'error' in value) {
    const message = String(value.error?.message || value.error || '')
    return /NO_PROVIDER|no user-questions answerer/i.test(message)
  }
  return false
}

export class DshPendingHub {
  constructor({ store, dsh, hasPhone, onBroadcast, notify, userQuestions, sessionQuery, getMainSessionId, getAppBaseUrl } = {}) {
    this.store = store
    this.dsh = dsh
    this.hasPhone = hasPhone ?? (() => true)
    this.onBroadcast = onBroadcast ?? (() => {})
    this.notify = notify ?? (() => Promise.resolve({ ok: false, skipped: true }))
    this.userQuestions = userQuestions ?? null
    this.sessionQuery = sessionQuery ?? null
    this.getAppBaseUrl = getAppBaseUrl ?? null
    this.items = new Map()
    this._timer = null
  }

  _settings() {
    return this.store?.getDshSettings?.() ?? {}
  }

  _eligible(request) {
    const settings = this._settings()
    if (settings.approvalsOnPhone === false) return false
    const session = request?.agent?.session
    const sessionId = String(session?.id || session?.header?.id || '')
    if (!sessionId) return false
    if (!this.store?.isDshSessionBound?.(sessionId)) return false
    if (session?.header?.origin === 'subagent') return false
    return Boolean(this.hasPhone())
  }

  _publicItem(item) {
    return {
      id: item.id,
      kind: item.kind,
      sessionId: item.sessionId,
      workspaceId: item.workspaceId ?? null,
      workspaceTitle: item.workspaceTitle ?? '',
      sessionTitle: item.sessionTitle ?? '',
      toolName: item.toolName ?? '',
      reason: item.reason ?? '',
      callId: item.callId ?? '',
      summary: item.summary ?? '',
      detail: item.detail ?? '',
      createdAt: item.createdAt,
      state: item.state,
      questions: item.questions ?? [],
      ...(item.intent ? { intent: item.intent } : {}),
    }
  }

  list() {
    const pending = [...this.items.values()]
      .filter(item => !item.settled)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(item => this._publicItem(item))
    return { pending, count: pending.length }
  }

  _broadcast() {
    this.onBroadcast({ type: 'dsh:pending', ...this.list() })
  }

  async _toolSummary(request) {
    const sessionId = String(request?.agent?.session?.id || '')
    if (!sessionId || !request?.callId) return { summary: request?.reason || '', meta: null }
    try {
      let meta = await this.dsh.readSession({ sessionId, limit: 40 })
      let tool = (meta.messages ?? []).find(m => m.role === 'tool' && String(m.callId) === String(request.callId))
      if (!tool) {
        meta = await this.dsh.readSession({ sessionId, limit: 200 })
        tool = (meta.messages ?? []).find(m => m.role === 'tool' && String(m.callId) === String(request.callId))
      }
      const args = tool?.toolArgs
      let argsText = ''
      if (typeof args === 'string') argsText = args
      else if (args && typeof args === 'object') argsText = args.command || args.path || JSON.stringify(args)
      const full = String(argsText || request.reason || tool?.toolName || '')
      const summary = truncate(full)
      return { summary, detail: full.length > summary.length ? full : '', meta }
    } catch {
      return { summary: truncate(request?.reason || ''), meta: null }
    }
  }

  async _createItem({ kind, request, next }) {
    const sessionId = String(request?.agent?.session?.id || '')
    const worker = this.store.getDshWorker(sessionId) ?? {}
    let meta = null
    let summary = ''
    let detail = ''
    let questions = []
    let intent = ''
    let workspaceId = worker.workspaceId ?? null
    let workspaceTitle = worker.workspaceTitle ?? ''
    let sessionTitle = worker.title ?? ''

    if (kind === 'approval') {
      const info = await this._toolSummary(request)
      summary = info.summary
      detail = info.detail || ''
      meta = info.meta
    } else {
      const first = Array.isArray(request?.questions) ? request.questions[0] : null
      questions = (request?.questions ?? []).map(q => ({
        id: q.id,
        question: q.question,
        header: q.header ?? '',
        detail: q.detail ?? '',
        options: q.options ?? [],
        multiSelect: q.multiSelect === true,
        intent: q.intent?.kind ?? null,
      }))
      summary = truncate(first?.question || '')
      detail = String(first?.detail || '')
      intent = first?.intent?.kind || ''
      if (intent === 'plan-review') kind = 'plan'
    }

    if (meta) {
      workspaceId = workspaceId ?? meta.workspaceId ?? null
      workspaceTitle = workspaceTitle || ''
      sessionTitle = sessionTitle || meta.title || ''
    }
    if (!workspaceTitle && workspaceId) {
      try {
        const workspaces = await this.dsh.listWorkspaces()
        workspaceTitle = workspaces.find(w => String(w.id) === String(workspaceId))?.title ?? ''
      } catch {}
    }

    const item = {
      id: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      kind,
      sessionId,
      workspaceId,
      workspaceTitle,
      sessionTitle,
      toolName: String(request?.toolName || ''),
      reason: String(request?.reason || request?.displayReason || ''),
      callId: String(request?.callId || ''),
      summary,
      detail,
      questions,
      intent,
      createdAt: Date.now(),
      state: 'open',
      remindersSent: 0,
      nextReminderAt: Date.now() + this._reminderMinutes() * 60_000,
      settled: false,
      answerMode: 'waterfall',
      agent: request?.agent,
      request,
      _resolvePhone: null,
      phoneOutcome: undefined,
      desktop: null,
    }
    this.items.set(item.id, item)
    this._broadcast()
    this._push(item)
    return item
  }

  _reminderMinutes() {
    const value = Number(this._settings().pendingReminderMinutes)
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_REMINDER_MINUTES
  }

  _repeatMinutes() {
    const value = Number(this._settings().pendingReminderRepeatMinutes)
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_REPEAT_MINUTES
  }

  _reminderMax() {
    const value = Number(this._settings().pendingReminderMax)
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_REMINDER_MAX
  }

  _push(item) {
    const label = item.kind === 'approval' ? '审批' : item.kind === 'plan' ? '计划审阅' : '提问'
    const where = item.workspaceTitle ? `${item.workspaceTitle} · ` : ''
    const detail = item.kind === 'approval'
      ? `${where}${item.toolName} 需要你决定`
      : `${where}${item.summary || '需要你回答'}`
    const base = String(this.getAppBaseUrl?.() || '').replace(/\/+$/, '')
    const webLink = base ? `${base}/jphone/?dsh_pending=${encodeURIComponent(item.id)}` : ''
    const appLink = `jphone://dsh_pending/${encodeURIComponent(item.id)}`
    const links = [
      `[在 App 中打开](${appLink})`,
      webLink ? `[浏览器打开](${webLink})` : '',
    ].filter(Boolean).join(' · ')
    Promise.resolve(this.notify({
      title: `小鲸同学 · ${label}待处理`,
      desp: `会话：${item.sessionTitle || item.sessionId}\n${detail}\n\n${links || '打开鲸Phone处理。'}`,
      short: `${label}待处理`,
      link: appLink,
      ...(webLink ? { webLink } : {}),
    })).catch(() => {})
  }

  async _settle(item, source, value, error) {
    if (item.settled) return
    item.settled = true
    item.state = 'settled'
    item.settledBy = source
    item.settledAt = Date.now()
    this.items.delete(item.id)
    this._broadcast()
    try {
      await this.store.appendDshAudit({
        kind: item.kind,
        requestId: item.id,
        sessionId: item.sessionId,
        sessionTitle: item.sessionTitle,
        toolName: item.toolName,
        decision: this._decisionOf(item, value, error),
        source,
      })
    } catch {}
  }

  _decisionOf(item, value, error) {
    if (error) return 'error'
    if (item.kind === 'approval') return value === 'allowed-once' ? 'allow' : String(value)
    if (value && Array.isArray(value.answers)) {
      return value.answers.map(a => (a.selected ?? []).join('|') || a.custom || '').filter(Boolean).join('; ')
    }
    return 'answered'
  }

  _race(item, desktopPromise) {
    const request = item.request
    const signal = request?.signal
    const desktop = Promise.resolve(desktopPromise).then(
      value => ({ source: 'desktop', value }),
      error => ({ source: 'desktop', error }),
    )
    item.desktop = desktop

    const phone = new Promise((resolve) => {
      item._resolvePhone = value => resolve({ source: 'phone', value })
    })
    if (item.phoneOutcome !== undefined) item._resolvePhone?.(item.phoneOutcome)

    const abort = new Promise((resolve) => {
      if (!signal) return
      if (signal.aborted) { resolve({ source: 'abort' }); return }
      signal.addEventListener('abort', () => resolve({ source: 'abort' }), { once: true })
    })

    return (async () => {
      let winner = await Promise.race([desktop, phone, abort])
      // No desktop answerer: don't let "nobody" settle the request while the
      // phone can still answer.  Keep waiting for the phone or an abort.
      if (winner.source === 'desktop' && (isNoProvider(winner.value) || isNoProvider(winner))) {
        winner = await Promise.race([phone, abort])
      }
      if (winner.source === 'abort') {
        // Timed questions outlive their foreground wait: keep them answerable
        // through ctx.userQuestions.answer() instead of deleting the card.
        if (item.kind !== 'approval' && request?.wait?.timed) {
          item.state = 'continued'
          item.answerMode = 'continued'
          item.callId = String(request.wait.callId || '')
          this._broadcast()
          throw signal?.reason instanceof Error ? signal.reason : new Error('user question timed out')
        }
        await this._settle(item, 'abort', item.kind === 'approval' ? 'cancelled' : 'error', null)
        if (item.kind === 'approval') return 'cancelled'
        throw signal?.reason instanceof Error ? signal.reason : new Error('user question was aborted')
      }
      if (winner.source === 'desktop' && winner.error) {
        await this._settle(item, 'desktop', null, winner.error)
        throw winner.error
      }
      const value = winner.value
      await this._settle(item, winner.source, value, null)
      return value
    })()
  }

  async handleApproval(request, next) {
    if (!this._eligible(request)) return next()
    // Show the desktop card immediately; metadata lookup must not delay it.
    const desktop = Promise.resolve().then(() => next())
    let item
    try {
      item = await this._createItem({ kind: 'approval', request, next })
    } catch {
      return desktop
    }
    return this._race(item, desktop)
  }

  async handleQuestion(request, next) {
    if (!this._eligible(request)) return next()
    const desktop = Promise.resolve().then(() => next())
    let item
    try {
      item = await this._createItem({ kind: 'question', request, next })
    } catch {
      return desktop
    }
    // A timed question's foreground wait can end before the phone answers; the
    // question then becomes `continued` and must be answered through
    // ctx.userQuestions.answer(), not through this orphaned waterfall promise.
    if (request?.wait?.timed) {
      item.answerMode = 'timed'
      item.callId = String(request.wait.callId || '')
      const signal = request.signal
      const markContinued = () => {
        if (item.settled) return
        item.state = 'continued'
        item.answerMode = 'continued'
        this._broadcast()
      }
      if (signal) {
        if (signal.aborted) markContinued()
        else signal.addEventListener('abort', markContinued, { once: true })
      }
    }
    return this._race(item, desktop)
  }

  async answer(requestId, payload = {}) {
    const item = this.items.get(String(requestId))
    if (!item || item.settled) return { ok: false, error: 'not_found' }
    if (item.answerMode === 'continued') {
      if (!this.userQuestions || typeof this.userQuestions.answer !== 'function') {
        return { ok: false, error: 'continued_unavailable' }
      }
      try {
        const accepted = this.userQuestions.answer(item.agent, item.callId, { answers: payload.answers ?? [] })
        if (!accepted) return { ok: false, error: 'question_not_open' }
        item.state = 'answered'
        await this._settle(item, 'phone', { answers: payload.answers ?? [] }, null)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: String(error?.message || error) }
      }
    }
    if (item.kind === 'approval') {
      const decision = payload.decision === 'allow' ? 'allowed-once' : 'rejected'
      item.phoneOutcome = decision
      item._resolvePhone?.(decision)
      await this._settle(item, 'phone', decision, null)
      return { ok: true }
    }
    const answers = Array.isArray(payload.answers) ? payload.answers : []
    const value = { answers }
    item.phoneOutcome = value
    item._resolvePhone?.(value)
    await this._settle(item, 'phone', value, null)
    return { ok: true }
  }

  tickReminders(now = Date.now()) {
    for (const item of this.items.values()) {
      if (item.settled) continue
      if (item.remindersSent >= this._reminderMax()) continue
      if (now < (item.nextReminderAt || 0)) continue
      item.remindersSent += 1
      item.nextReminderAt = now + this._repeatMinutes() * 60_000
      this._push(item)
    }
  }

  startReminders() {
    if (this._timer) return
    this._timer = setInterval(() => this.tickReminders(), 60_000)
    this._timer.unref?.()
  }

  dispose() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    this.items.clear()
  }
}
