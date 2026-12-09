/**
 * 鲸Phone × DSH cross-workspace workers.
 *
 * A worker is a real DSH Session living in some workspace. 小鲸同学 writes a
 * self-contained brief, the worker runs there, and this service folds its
 * events into store state, broadcasts live status and reports checkpoints back
 * into the main chat.  It never maintains a second transcript: the Session log
 * is the only source of truth.
 */

const MAX_REFS = 3
const REF_PREVIEW_MAX = 160
const LAST_MESSAGE_MAX = 240

function truncate(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function relativeTime(ms) {
  const ts = Number(ms)
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

function normalizeRefs(refs) {
  if (!Array.isArray(refs)) return []
  const out = []
  const seen = new Set()
  for (const raw of refs.slice(0, MAX_REFS)) {
    if (!raw || typeof raw !== 'object') continue
    const kind = String(raw.kind || '')
    const id = String(raw.id || raw.workspaceId || raw.sessionId || '').trim()
    if (!id || (kind !== 'workspace' && kind !== 'session')) continue
    const key = `${kind}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, id, title: raw.title ? String(raw.title) : '' })
  }
  return out
}

function textFromEvent(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content ?? event.data?.content ?? []
    if (!Array.isArray(content)) return ''
    return content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
      .trim()
  }
  return ''
}

export class DshWorkerService {
  constructor({ store, dsh, getMainSessionId, onBroadcast, onPending } = {}) {
    this.store = store
    this.dsh = dsh
    this.getMainSessionId = getMainSessionId ?? (() => store?.data?.mainSessionId ?? null)
    this.onBroadcast = onBroadcast ?? (() => {})
    this.onPending = onPending ?? null
    this._reportChain = Promise.resolve()
    this._pendingUpdates = new Set()
  }

  _settings() {
    return this.store?.getDshSettings?.() ?? {
      defaultPermission: 'auto',
      autoReport: true,
      approvalsOnPhone: true,
    }
  }

  _workspaceTitle(workspaceId) {
    return this._workspaces?.find?.(w => String(w.id) === String(workspaceId))?.title ?? ''
  }

  list() {
    return this.store?.listDshWorkers?.() ?? []
  }

  status(sessionId) {
    return this.store?.getDshWorker?.(sessionId) ?? null
  }

  isBound(sessionId) {
    return Boolean(this.store?.isDshSessionBound?.(sessionId))
  }

  async adopt({ sessionId, workspaceId = null, workspaceTitle = '', title = '', source = 'adopt', mode = 'managed' } = {}) {
    if (!sessionId) throw new Error('sessionId is required')
    let meta = null
    try {
      meta = await this.dsh.readSession({ sessionId, limit: 1 })
    } catch {}
    const worker = await this.store.upsertDshWorker({
      sessionId,
      workspaceId: workspaceId ?? meta?.workspaceId ?? null,
      workspaceTitle: workspaceTitle || this._workspaceTitle(workspaceId ?? meta?.workspaceId) || '',
      title: title || meta?.title || '工作会话',
      source,
      mode: mode === 'manual' ? 'manual' : 'managed',
      status: meta?.live ? 'running' : 'idle',
      lastMessage: '',
    })
    this.onBroadcast({ type: 'dsh:worker', worker })
    return worker
  }

  /**
   * Resolve attached refs into the prompt block the main agent acts on.
   * @param {readonly object[]} refs
   * @returns {Promise<string>}
   */
  async buildRefBlock(refs) {
    const normalized = normalizeRefs(refs)
    if (normalized.length === 0) return ''
    let workspaces = []
    try { workspaces = await this.dsh.listWorkspaces() } catch {}
    this._workspaces = workspaces
    const lines = ['[鲸Phone 引用]']
    for (let i = 0; i < normalized.length; i++) {
      const ref = normalized[i]
      const index = String(i + 1)
      if (ref.kind === 'workspace') {
        const ws = workspaces.find(w => String(w.id) === ref.id)
        if (!ws) {
          lines.push(`${index} 工作区引用已失效（id: ${ref.id}）。请让用户重新选择工作区。`)
          continue
        }
        lines.push(`${index} 工作区：${ws.title}`)
        lines.push(`   路径：${ws.path}`)
        lines.push(`   ID：${ws.id}`)
        lines.push(`   状态：${ws.status === 'missing-dir' ? '目录不存在' : '正常'}；会话数：${ws.sessionCount}`)
        try {
          const list = await this.dsh.listSessions({ workspaceId: ws.id })
          const recent = (list.sessions ?? []).slice(0, 5)
          if (recent.length > 0) {
            lines.push('   最近会话：')
            for (const s of recent) {
              const when = relativeTime(s.updatedAt)
              const flags = [when, s.running ? '运行中' : '空闲'].filter(Boolean).join('，')
              const preview = s.sessionId ? await this.dsh.readPreview(s.sessionId, REF_PREVIEW_MAX) : ''
              lines.push(`   - ${s.title}${flags ? `（${flags}）` : ''}${preview ? `：${preview}` : ''}`)
            }
          }
        } catch {}
      } else {
        try {
          const session = await this.dsh.readSession({ sessionId: ref.id, limit: 6 })
          lines.push(`${index} 会话：${session.title}`)
          const ws = workspaces.find(w => String(w.id) === String(session.workspaceId))
          lines.push(`   所属工作区：${ws ? ws.title : (session.workspaceId || '未知')}${session.workspaceId ? `（${session.workspaceId}）` : ''}`)
          lines.push(`   会话 ID：${session.sessionId}`)
          lines.push(`   路径：${session.cwd || '未知'}`)
          const recent = (session.messages ?? []).slice(-6)
          if (recent.length > 0) {
            lines.push('   最近消息：')
            for (const m of recent) {
              if (!m.text) continue
              const who = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : m.role
              lines.push(`   - ${who}：${truncate(m.text, 300)}`)
            }
          }
        } catch {
          lines.push(`${index} 会话引用已失效（id: ${ref.id}）。请让用户重新选择会话。`)
        }
      }
    }
    lines.push('规则：会话标记默认续写；如果用户只是提问/总结，就只读不改；工作区标记先匹配相关会话，拿不准就先问用户。')
    lines.push('[引用结束]')
    return lines.join('\n')
  }

  _dispatchBrief({ workspaceTitle, workspacePath, prompt }) {
    return [
      '[鲸Phone · 小鲸同学派发]',
      '你是小鲸同学派到该工作区的执行分身，用户正在手机上等结果。',
      `工作区：${workspaceTitle || '当前工作区'}${workspacePath ? `（${workspacePath}）` : ''}`,
      '任务：',
      String(prompt || '').trim(),
      '',
      '规则：',
      '- 只在这个工作区里操作，不要动其他项目或目录。',
      '- 需要用户确认/选择时，不要调用阻塞式提问；把问题、选项和你的推荐写进最终回复，然后结束回合。',
      '- 结束时用 3-6 行汇报：做了什么、改了哪些文件、验证结果、还需要用户决定什么。',
      '- 用户之后可能追加指令，按新指令继续。',
    ].join('\n')
  }

  _continueBrief(prompt) {
    return [
      '[来自鲸Phone · 小鲸同学]',
      '用户让你接着这个会话的历史继续：',
      '',
      String(prompt || '').trim(),
      '',
      '（如果需要用户拍板，把问题、选项和推荐写进最终回复并结束回合，不要阻塞等待。）',
    ].join('\n')
  }

  /**
   * Create a worker in a target workspace, or continue an existing Session.
   * @returns {Promise<object|null>}
   */
  async dispatch({ workspaceId = '', sessionId = '', title = '', prompt = '', permission = '', source = '' } = {}) {
    const cleanPrompt = String(prompt || '').trim()
    if (!cleanPrompt) throw new Error('prompt is required')
    if (!workspaceId && !sessionId) throw new Error('workspaceId or sessionId is required')

    if (sessionId) {
      let meta = null
      try { meta = await this.dsh.readSession({ sessionId, limit: 1 }) } catch {}
      if (!meta) throw new Error(`session not found: ${sessionId}`)
      await this.store.upsertDshWorker({
        sessionId,
        workspaceId: meta.workspaceId ?? workspaceId ?? null,
        workspaceTitle: this._workspaceTitle(meta.workspaceId ?? workspaceId),
        title: title || meta.title || '工作会话',
        source: 'continue',
        mode: 'managed',
        status: 'running',
        permission: permission || '',
      })
      const text = this._continueBrief(cleanPrompt)
      const res = await this.dsh.promptSession({ sessionId, text, mode: 'queue' })
      if (!res?.ok) throw new Error('failed to prompt session')
      const worker = this.store.getDshWorker(sessionId)
      this.onBroadcast({ type: 'dsh:worker', worker })
      return worker
    }

    const settings = this._settings()
    let workspaceTitle = title
    let workspacePath = ''
    try {
      const workspaces = await this.dsh.listWorkspaces()
      this._workspaces = workspaces
      const ws = workspaces.find(w => String(w.id) === String(workspaceId))
      if (ws) {
        workspaceTitle = ws.title
        workspacePath = ws.path
      }
    } catch {}
    const shortTitle = truncate(String(title || cleanPrompt).replace(/^小鲸同学\s*[·:：]\s*/, ''), 18)
    const sessionTitle = `小鲸同学 · ${shortTitle || '工作会话'}`
    const permissionToUse = String(permission || settings.defaultPermission || 'auto')
    const brief = this._dispatchBrief({ workspaceTitle, workspacePath, prompt: cleanPrompt })
    const created = await this.dsh.createSession({
      workspaceId,
      title: sessionTitle,
      permission: permissionToUse,
      prompt: brief,
    })
    if (!created?.sessionId) throw new Error('failed to create target session')
    const worker = await this.store.upsertDshWorker({
      sessionId: created.sessionId,
      workspaceId,
      workspaceTitle,
      title: sessionTitle,
      source: source || 'dispatch',
      mode: 'managed',
      status: 'running',
      permission: created.permission || '',
      requestedPermission: created.requestedPermission || '',
      lastMessage: '',
    })
    this.onBroadcast({ type: 'dsh:worker', worker })
    return worker
  }

  /**
   * Fold one Session event for a bound worker. Returns true when it handled it.
   * Accepts either `(session, event)` or a single event with a session field.
   */
  handleSessionEvent(sessionOrEvent, maybeEvent) {
    const session = maybeEvent ? sessionOrEvent : (sessionOrEvent?.session ?? sessionOrEvent?.sessionHeader ?? null)
    const event = maybeEvent || sessionOrEvent
    if (!event || typeof event.type !== 'string') return false
    const sessionId = String(session?.id || session?.header?.id || session?.sessionId || event.data?.sessionId || '')
    if (!sessionId || !this.isBound(sessionId)) return false
    const worker = this.store.getDshWorker(sessionId)
    if (!worker) return false

    if (event.type === 'turn/start') {
      this._update(worker, { status: 'running' })
      return true
    }
    if (event.type === 'assistant/message') {
      const text = textFromEvent(event)
      if (text) this._update(worker, { status: 'running', lastMessage: truncate(text, LAST_MESSAGE_MAX) })
      return true
    }
    if (event.type === 'tool/call') {
      const name = String(event.data?.name || 'tool')
      this._update(worker, { status: 'running', lastMessage: `调用 ${name}` })
      return true
    }
    if (event.type === 'approval/asked') {
      this._update(worker, {
        status: 'needs_input',
        lastMessage: `等待审批：${String(event.data?.toolName || '工具')}`,
      })
      return true
    }
    if (event.type === 'approval/decided') {
      this._update(worker, { status: 'running' })
      return true
    }
    if (event.type === 'turn/end') {
      const seq = Number(event.seq) || 0
      this._update(worker, { status: 'idle' })
      this._scheduleReport(sessionId, seq)
      return true
    }
    return false
  }

  _update(worker, patch) {
    const next = { ...worker, ...patch }
    const pending = this.store.upsertDshWorker(next).then((saved) => {
      this.onBroadcast({ type: 'dsh:worker', worker: saved })
    }).catch(() => {}).finally(() => {
      this._pendingUpdates.delete(pending)
    })
    this._pendingUpdates.add(pending)
  }

  /** Wait for in-flight status writes and reports (tests and graceful shutdown). */
  async flush() {
    await Promise.all([...this._pendingUpdates])
    await this._reportChain
  }

  _scheduleReport(sessionId, seq) {
    this._reportChain = this._reportChain.then(() => this._report(sessionId, seq)).catch(() => {})
  }

  async _report(sessionId, seq) {
    const settings = this._settings()
    if (settings.autoReport === false) return
    const worker = this.store.getDshWorker(sessionId)
    if (!worker) return
    // 手动跟进只负责手机端审批/实时查看，不把回合结束回报到主对话。
    if (worker.mode === 'manual') return
    if (seq && Number(worker.lastReportedSeq || 0) >= seq) return
    const mainSessionId = String(this.getMainSessionId?.() || '')
    if (!mainSessionId || mainSessionId === sessionId) return
    let last = worker.lastMessage || ''
    if (!last) {
      try { last = await this.dsh.readPreview(sessionId, LAST_MESSAGE_MAX) } catch {}
    }
    const status = last.startsWith('等待审批') ? 'needs_input' : 'idle'
    const report = [
      '[后台回报 · 不是用户消息]',
      `工作区：${worker.workspaceTitle || worker.workspaceId || '未知'}`,
      `会话：${worker.title || sessionId}（${sessionId}）`,
      `状态：${status === 'needs_input' ? '在等用户确认' : '本轮结束'}`,
      '对方最后说：',
      '"""',
      last || '（没有可见的文字输出）',
      '"""',
      '请用 1-3 句向用户汇报（保持小鲸同学的口吻）；如果它在等确认，把问题和选项原样列出。不要自行开始新工作。',
    ].join('\n')
    await this.store.upsertDshWorker({
      ...worker,
      lastReportedSeq: seq || Date.now(),
      lastReportedAt: Date.now(),
    })
    try {
      await this.dsh.promptSession({ sessionId: mainSessionId, text: report, mode: 'queue' })
    } catch {}
  }
}
