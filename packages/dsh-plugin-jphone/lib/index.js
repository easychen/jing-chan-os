import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JPhoneStore } from './store.mjs'
import { JPhoneWsHub } from './ws.mjs'
import { JPhoneOrchestrator } from './orchestrator.mjs'
import { createJPhoneHttpHandler } from './http.mjs'
import { createTunnelManager } from './tunnel.mjs'
import { createSessionWatcher } from './session-watch.mjs'
import { DshPendingHub } from './dsh-pending.mjs'
import { notifyIfEnabled } from './notify.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..', '..')

export const name = 'dsh-plugin-jphone'
export const inject = ['webServer']

function getDataRoot() {
  if (process.env.JPHONE_DATA_DIR) return resolve(process.env.JPHONE_DATA_DIR)
  const dshHome = process.env.DSH_HOME || join(process.env.HOME || '/tmp', '.dsh')
  return join(dshHome, 'jphone')
}

export function apply(ctx, config = {}) {
  const dataRoot = config.dataDir ? resolve(config.dataDir) : getDataRoot()
  const workspaceDir = config.workspaceDir ? resolve(config.workspaceDir) : join(dataRoot, 'workspace')
  const skillsDir = config.skillsDir
    ? resolve(config.skillsDir)
    : (existsSync(join(PLUGIN_ROOT, 'skills')) ? join(PLUGIN_ROOT, 'skills') : join(REPO_ROOT, 'skills'))
  const characterAssetsDir = config.characterAssetsDir
    ? resolve(config.characterAssetsDir)
    : (existsSync(join(PLUGIN_ROOT, 'assets', 'character'))
      ? join(PLUGIN_ROOT, 'assets', 'character')
      : join(REPO_ROOT, 'assets', 'character'))
  const webDistDir = config.webDistDir ? resolve(config.webDistDir) : join(PLUGIN_ROOT, 'web-dist')
  const bridgePort = Number(config.bridgePort ?? process.env.JPHONE_BRIDGE_PORT ?? 3189)
  const explicitBridgeHost = config.bridgeHost ?? null

  const wsHub = new JPhoneWsHub()
  const svcRefs = {
    sessionController: null,
    agents: null,
    sessions: null,
    workspaceRegistry: null,
    sessionQuery: null,
    permissionPresets: null,
    userQuestions: null,
    approval: null,
    sessionTitle: null,
  }

  let bridgeServer = null
  let activeBridgeHost = null
  let bridgeBindChain = Promise.resolve()

  const bridgeHttpHandler = async (req, res) => {
    const rt = await readyPromise
    return rt.bridgeRawHttpHandler(req, res)
  }

  const bindBridgeServer = (host) => {
    const run = async () => {
      if (bridgePort <= 0) return null
      if (bridgeServer && activeBridgeHost === host) return activeBridgeHost
      if (bridgeServer) {
        const prev = bridgeServer
        bridgeServer = null
        activeBridgeHost = null
        await new Promise((resolveClose) => {
          try { prev.closeAllConnections?.() } catch {}
          try { prev.close(() => resolveClose()) } catch { resolveClose() }
        })
      }
      const nextServer = createServer((req, res) => {
        void bridgeHttpHandler(req, res)
      })
      nextServer.on('upgrade', (req, socket, head) => {
        const pathname = (req.url || '/').split('?')[0]
        if (pathname === '/jphone/ws') {
          wsHub.handleUpgrade(req, socket, head)
        } else {
          socket.destroy()
        }
      })
      await new Promise((resolveListen, rejectListen) => {
        const onErr = (err) => {
          console.warn(`[dsh-plugin-jphone] bridge listener on ${host}:${bridgePort} error:`, err.message)
          rejectListen(err)
        }
        nextServer.once('error', onErr)
        nextServer.listen(bridgePort, host, () => {
          nextServer.off('error', onErr)
          nextServer.on('error', (err) => {
            console.warn(`[dsh-plugin-jphone] bridge listener on ${host}:${bridgePort} error:`, err.message)
          })
          console.log(`[dsh-plugin-jphone] mobile bridge listening at http://${host}:${bridgePort}/jphone/`)
          resolveListen()
        })
      })
      bridgeServer = nextServer
      activeBridgeHost = host
      return host
    }
    bridgeBindChain = bridgeBindChain.then(run, run)
    return bridgeBindChain
  }

  const rebindBridge = async (enableLan) => {
    const targetHost = enableLan ? '0.0.0.0' : '127.0.0.1'
    return bindBridgeServer(targetHost)
  }

  let runtime = null
  const readyPromise = (async () => {
    const store = await JPhoneStore.open(dataRoot)
    const orchestrator = new JPhoneOrchestrator({
      store,
      workspaceDir,
      skillsDir,
      sessionController: svcRefs.sessionController,
      agents: svcRefs.agents,
      sessions: svcRefs.sessions,
      workspaceRegistry: svcRefs.workspaceRegistry,
      sessionQuery: svcRefs.sessionQuery,
      permissionPresets: svcRefs.permissionPresets,
      onBroadcast: (msg) => wsHub.broadcast(msg),
    })
    await orchestrator.ensureWorkspace()
    const pendingHub = new DshPendingHub({
      store,
      dsh: orchestrator.dshAccess,
      hasPhone: () => wsHub.clients.size > 0 || (store.getNotificationConfig().enabled === true && Boolean(store.getNotificationConfig().sendKey)),
      onBroadcast: (msg) => wsHub.broadcast(msg),
      notify: (payload) => notifyIfEnabled(store, 'pending', {
        title: payload.title,
        desp: payload.desp,
        short: payload.short,
        fetchImpl: globalThis.fetch,
      }),
      userQuestions: svcRefs.userQuestions,
      getAppBaseUrl: () => {
        try {
          const info = store.getPairingInfo(bridgePort)
          return info.publicUrl || (info.lanAvailable ? info.lanUrl : '') || ''
        } catch {
          return ''
        }
      },
    })
    pendingHub.startReminders()
    const tunnelManager = createTunnelManager({ bridgePort, store })
    const rawHttpHandler = createJPhoneHttpHandler({
      store,
      orchestrator,
      wsHub,
      webDistDir,
      characterAssetsDir,
      bridgePort,
      tunnelManager,
      rebindBridge,
      requireToken: false,
      dsh: orchestrator.dshAccess,
      dshPending: pendingHub,
    })
    const bridgeRawHttpHandler = createJPhoneHttpHandler({
      store,
      orchestrator,
      wsHub,
      webDistDir,
      characterAssetsDir,
      bridgePort,
      tunnelManager,
      rebindBridge,
      requireToken: true,
      dsh: orchestrator.dshAccess,
      dshPending: pendingHub,
    })
    runtime = { store, orchestrator, tunnelManager, rawHttpHandler, bridgeRawHttpHandler, createSessionWatcher, dshPending: pendingHub }
    if (bridgePort > 0) {
      const initialHost = explicitBridgeHost || (store.isLanBridgeEnabled() ? '0.0.0.0' : '127.0.0.1')
      void bindBridgeServer(initialHost).catch(() => {})
    }
    return runtime
  })().catch((err) => {
    console.error('[dsh-plugin-jphone] init error:', err)
    throw err
  })

  // Inject optional DSH services strictly via Cordis sub-scopes
  for (const svc of ['sessionController', 'agents', 'sessions', 'workspaceRegistry', 'sessionQuery', 'permissionPresets', 'userQuestions', 'approval', 'sessionTitle']) {
    if (typeof ctx.inject === 'function') {
      ctx.inject([svc], (sub) => {
        svcRefs[svc] = sub[svc]
        if (runtime) {
          runtime.orchestrator[svc] = sub[svc]
          runtime.orchestrator.setDshService?.(svc, sub[svc])
          if (svc === 'userQuestions' && runtime.dshPending) runtime.dshPending.userQuestions = sub[svc]
          if (svc === 'workspaceRegistry') void runtime.orchestrator.ensureWorkspace().catch(() => {})
        }
        sub.effect(() => () => {
          if (svcRefs[svc] === sub[svc]) svcRefs[svc] = null
          if (runtime && runtime.orchestrator[svc] === sub[svc]) runtime.orchestrator[svc] = null
        })
      })
    }
  }

  const httpHandler = async (req, res) => {
    const rt = await readyPromise
    return rt.rawHttpHandler(req, res)
  }

  // 1. Register routes on DSH WebServer (Desktop/Web embedded JPhone + Mini-pet)
  // Note: dsh-host-webserver matches prefix as pathname === prefix || pathname.startsWith(prefix + "/")
  const disposeExact = () => {}
  const disposePrefix = ctx.webServer.register({
    kind: 'prefix',
    path: '/jphone',
    handler: httpHandler,
  })
  const disposeUpgrade = ctx.webServer.registerUpgrade({
    path: '/jphone/ws',
    handler: (req, socket, head) => {
      wsHub.handleUpgrade(req, socket, head)
    },
  })

  // 2. Local/LAN bridge HTTP/WS server is started by readyPromise based on persisted store.isLanBridgeEnabled()

  // 3. Register JPhone built-in Skills provider into DSH SkillRegistry
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (skillCtx) => {
      if (!skillCtx.skills?.registerProvider) return
      const provider = {
        name: 'jphone-workshop',
        async list() {
          const rt = await readyPromise
          const items = await rt.orchestrator.listSkills()
          return items.map((s) => ({
            name: s.name,
            description: s.description,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: 'jphone-workshop',
            source: 'bundled',
            resourceBase: { kind: 'directory', path: join(skillsDir, s.name) },
            rank: 600,
            locator: s.path,
          }))
        },
        async get(candidate) {
          const content = await readFile(candidate.locator, 'utf8')
          return {
            name: candidate.name,
            description: candidate.description,
            invocation: candidate.invocation,
            provider: 'jphone-workshop',
            source: 'bundled',
            resourceBase: candidate.resourceBase,
            content,
          }
        },
      }
      skillCtx.skills.registerProvider(() => provider)
    })

    // 4. Register 小鲸同学 fast companion orchestration & presentation tools
    ctx.inject(['tools'], (toolCtx) => {
      if (!toolCtx.tools?.register) return
      const registerJsonTool = ({ toolName, description, parameters, execute }) => {
        toolCtx.tools.register({
          name: toolName,
          description,
          parameters,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args) => {
            const rt = await readyPromise
            return execute(rt, args)
          },
        })
      }

      registerJsonTool({
        toolName: 'jphone_dispatch_task',
        description: '为小鲸同学在 DeepSeek Harness 工作区派发一个异步后台子任务（原生 DSH Session），不阻塞主聊天窗口。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '简短任务标题' },
            prompt: { type: 'string', description: '交给后台子 Agent 执行的完整指令' },
            preset: { type: 'string', description: '可选 DSH preset，默认 standard' },
          },
          required: ['title', 'prompt'],
        },
        execute: async (rt, args) => rt.orchestrator.dispatchTask({
          title: String(args.title || '后台任务'),
          prompt: String(args.prompt || ''),
          preset: args.preset ? String(args.preset) : 'standard',
        }),
      })

      registerJsonTool({
        toolName: 'jphone_set_mood',
        description: '更新小鲸同学在鲸Phone虚拟桌面和桌面Q版小人上的当前表情状态（idle / happy / thinking / sleepy）。',
        parameters: {
          type: 'object',
          properties: {
            mood: { type: 'string', enum: ['idle', 'happy', 'thinking', 'sleepy'] },
          },
          required: ['mood'],
        },
        execute: async (rt, args) => {
          const character = await rt.store.setMood(String(args.mood || 'idle'))
          wsHub.broadcast({ type: 'character:mood', mood: character.mood })
          return { ok: true, character }
        },
      })

      registerJsonTool({
        toolName: 'jphone_install_miniapp',
        description: '将一个 HTML Mini-App 安装到鲸Phone桌面（支持 window.jing 桥接 API）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '英文短 ID，如 pomotimer' },
            name: { type: 'string', description: '应用显示名称' },
            icon: { type: 'string', description: 'Lucide 图标名称，如 notebook-pen / timer / sparkles' },
            description: { type: 'string', description: '一句话介绍' },
            html: { type: 'string', description: '完整的 HTML5 单页源码' },
          },
          required: ['id', 'name', 'html'],
        },
        execute: async (rt, args) => {
          const app = await rt.store.installMiniApp({
            id: String(args.id),
            name: String(args.name),
            icon: args.icon ? String(args.icon) : 'sparkles',
            description: args.description ? String(args.description) : '',
            html: String(args.html),
          })
          wsHub.broadcast({ type: 'miniapp:installed', app: { id: app.id, name: app.name, icon: app.icon, description: app.description } })
          return { ok: true, app: { id: app.id, name: app.name, icon: app.icon } }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_list',
        description: '列出 DeepSeek Harness 的工作区；传入 workspaceId 时列出该工作区的会话（标题、时间、运行状态）。用于用户提到某个项目/工作区但没给引用标记时先定位。',
        parameters: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', description: '可选；不传则列出全部工作区' },
          },
        },
        execute: async (rt, args) => {
          const dsh = rt.orchestrator.dshAccess
          if (!args.workspaceId) {
            return { ok: true, workspaces: await dsh.listWorkspaces() }
          }
          return { ok: true, ...(await dsh.listSessions({ workspaceId: String(args.workspaceId) })) }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_read',
        description: '读取一个 DSH 会话的最近消息（用户/助手/工具调用），用于判断该会话在做什么、是否值得续写。只读，不激活会话。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '会话 ID' },
            limit: { type: 'number', description: '最多返回多少条消息，默认 40' },
          },
          required: ['sessionId'],
        },
        execute: async (rt, args) => {
          const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 120) : 40
          return { ok: true, session: await rt.orchestrator.dshAccess.readSession({ sessionId: String(args.sessionId), limit }) }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_dispatch',
        description: '在指定工作区新建会话（传 workspaceId）或续写已有会话（传 sessionId），把任务派给那边执行。prompt 必须自包含（不能引用主对话里的“刚才”）；默认权限取鲸Phone 设置（工作目录/完全权限/自动审核），用户明确要求时可传 permission。派发后你会在它完成或卡住时收到后台回报，不需要反复轮询。',
        parameters: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', description: '目标工作区；新建会话时必填' },
            sessionId: { type: 'string', description: '要续写的已有会话；与 workspaceId 二选一（同时传时优先续写）' },
            title: { type: 'string', description: '新会话标题，如“修复 RSS 分页”' },
            prompt: { type: 'string', description: '给执行分身的完整任务说明' },
            permission: { type: 'string', description: '可选权限预设：read-only / workspace-write / danger-full-access / auto' },
          },
          required: ['prompt'],
        },
        execute: async (rt, args) => {
          const worker = await rt.orchestrator.dshWorkers.dispatch({
            workspaceId: args.workspaceId ? String(args.workspaceId) : '',
            sessionId: args.sessionId ? String(args.sessionId) : '',
            title: args.title ? String(args.title) : '',
            prompt: String(args.prompt),
            permission: args.permission ? String(args.permission) : '',
          })
          return { ok: true, worker }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_send',
        description: '给正在执行的工作会话追加指令或纠偏。mode=queue 排队到下一轮，mode=steer 尝试插进当前轮。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '工作会话 ID' },
            text: { type: 'string', description: '补充指令' },
            mode: { type: 'string', enum: ['queue', 'steer'], description: '默认 queue' },
          },
          required: ['sessionId', 'text'],
        },
        execute: async (rt, args) => {
          const res = await rt.orchestrator.dshAccess.promptSession({
            sessionId: String(args.sessionId),
            text: String(args.text),
            mode: args.mode === 'steer' ? 'steer' : 'queue',
          })
          return { ok: res.ok }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_status',
        description: '查看已托管工作会话的状态（运行中/空闲/等确认、最后一条消息）。不传 sessionId 时列出全部托管会话。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '可选；不传则列出全部' },
          },
        },
        execute: async (rt, args) => {
          if (args.sessionId) {
            return { ok: true, worker: rt.orchestrator.dshWorkers.status(String(args.sessionId)) }
          }
          return { ok: true, workers: rt.orchestrator.dshWorkers.list() }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_adopt',
        description: '把一个已有 DSH 会话托管给鲸Phone：之后它的完成/卡住会回报，手机上也能处理审批与提问。只应在用户明确要求“接手/托管这个会话”时调用。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '会话 ID' },
            workspaceId: { type: 'string', description: '可选工作区 ID' },
            title: { type: 'string', description: '可选标题' },
          },
          required: ['sessionId'],
        },
        execute: async (rt, args) => {
          const worker = await rt.orchestrator.dshWorkers.adopt({
            sessionId: String(args.sessionId),
            workspaceId: args.workspaceId ? String(args.workspaceId) : null,
            title: args.title ? String(args.title) : '',
          })
          return { ok: true, worker }
        },
      })

      registerJsonTool({
        toolName: 'jphone_dsh_pending',
        description: '列出手机端待处理的事项（审批 / 提问 / 计划审阅）。用户问“有什么要处理的”或需要代答时用。',
        parameters: { type: 'object', properties: {} },
        execute: async (rt) => ({ ok: true, pending: rt.dshPending?.list?.().pending ?? [] }),
      })

      registerJsonTool({
        toolName: 'jphone_dsh_resolve_pending',
        description: '代用户处理一个待办：审批传 decision=allow/reject；提问传 answers 数组。必须先把命令/问题原文复述给用户并得到明确确认。',
        parameters: {
          type: 'object',
          properties: {
            requestId: { type: 'string', description: '待办 ID' },
            decision: { type: 'string', enum: ['allow', 'reject'], description: '审批决定' },
            answers: { type: 'array', description: '提问回答： [{id, selected:[], custom?}]' },
            note: { type: 'string', description: '可选备注' },
          },
          required: ['requestId'],
        },
        execute: async (rt, args) => {
          if (!rt.dshPending) return { ok: false, error: 'pending_unavailable' }
          return rt.dshPending.answer(String(args.requestId), {
            ...(args.decision ? { decision: String(args.decision) } : {}),
            ...(Array.isArray(args.answers) ? { answers: args.answers } : {}),
            ...(args.note ? { note: String(args.note) } : {}),
          })
        },
      })

      registerJsonTool({
        toolName: 'jphone_bind_endpoint',
        description: '绑定鲸Phone 的公网穿透地址（Cloudflare Tunnel / Tailscale / frp），以便手机端远程连接本地 DSH。',
        parameters: {
          type: 'object',
          properties: {
            publicUrl: { type: 'string', description: '公网可访问 HTTPS 地址，如 https://xxx.trycloudflare.com' },
            provider: { type: 'string', description: '穿透方式，如 cloudflared / tailscale / frp / custom' },
          },
          required: ['publicUrl'],
        },
        execute: async (rt, args) => {
          const urlStr = String(args.publicUrl || '').trim()
          const provider = String(args.provider || 'custom').trim()
          await rt.store.bindRemoteEndpoint(urlStr, provider)
          wsHub.broadcast({ type: 'endpoint:updated', publicUrl: urlStr, provider })
          return { ok: true, remoteEndpoint: rt.store.data.remoteEndpoint }
        },
      })
    })
  }

  // 4.5 Relay DSH approvals/questions to the phone.
  const onApprovalRequest = (request, next) => {
    if (!runtime?.dshPending) return next()
    return runtime.dshPending.handleApproval(request, next)
  }
  const onUserQuestionRequest = (request, next) => {
    if (!runtime?.dshPending) return next()
    return runtime.dshPending.handleQuestion(request, next)
  }
  const disposeApproval = typeof ctx.on === 'function'
    ? ctx.on('approval/request', onApprovalRequest, { prepend: true })
    : () => {}
  const disposeQuestions = typeof ctx.on === 'function'
    ? ctx.on('user-questions/request', onUserQuestionRequest, { prepend: true })
    : () => {}

  // 5. Subscribe to DSH native session/agent events (inspired by PC2005-cloud/dsh-pet)
  let sessionWatcher = null
  const onSessionEvent = (sessionOrEv, maybeEvent) => {
    if (!runtime) return
    try { runtime.orchestrator?.dshWorkers?.handleSessionEvent(sessionOrEv, maybeEvent) } catch {}
    if (!sessionWatcher && runtime.createSessionWatcher) {
      sessionWatcher = runtime.createSessionWatcher({ store: runtime.store, wsHub, workspaceMemory: runtime.orchestrator?.workspaceMemory })
    }
    if (sessionWatcher) {
      sessionWatcher.handleSessionEvent(sessionOrEv, maybeEvent)
      return
    }
    const sid = sessionOrEv?.header?.id || sessionOrEv?.id || sessionOrEv?.sessionId
    if (sid && sid === runtime.store.data.mainSessionId) {
      wsHub.broadcast({ type: 'chat:update', sessionId: sid })
    }
  }
  const disposeEv1 = typeof ctx.on === 'function' ? ctx.on('session/event', onSessionEvent) : () => {}
  const disposeEv2 = typeof ctx.on === 'function' ? ctx.on('agent/assistant-stream', onSessionEvent) : () => {}

  ctx.effect(() => () => {
    try { disposeExact?.() } catch {}
    try { disposePrefix?.() } catch {}
    try { disposeUpgrade?.() } catch {}
    try { disposeEv1?.() } catch {}
    try { disposeEv2?.() } catch {}
    try { disposeApproval?.() } catch {}
    try { disposeQuestions?.() } catch {}
    try { runtime?.dshPending?.dispose?.() } catch {}
    try { sessionWatcher?.dispose() } catch {}
    try { runtime?.tunnelManager?.dispose() } catch {}
    wsHub.closeAll()
    if (bridgeServer) {
      try { bridgeServer.close() } catch {}
    }
  })
}
