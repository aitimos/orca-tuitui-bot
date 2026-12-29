import type { ToTarget, TuituiEventBody } from '@qihoo/tuitui-bot-sdk'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type {} from '../shared/protocol.js'
import type {
  ConversationBinding,
  DiagnosticsBundle,
  OrcaBotRouteMeta,
  PluginSettings,
  PluginStateSnapshot,
  SetupChecklistItem,
  WorkspaceSummary
} from '../shared/types.js'
import { AccessControl, PairingManager, parseAccessList } from './access-control.js'
import { AgentBridge } from './agent-bridge.js'
import { OrcaBotBridge } from './bot-bridge.js'
import { CommandRouter } from './command-router.js'
import { ConfigStore } from './config-store.js'
import { readSafeLocalFile } from './helpers.js'
import { TuituiMcpServer } from './mcp-server.js'
import { isSensitiveLocalPath, maskWebhookUrl, redactSecrets } from './redact.js'
import { TeamsPostHandler } from './teams-handler.js'
import { TuituiManager, type TuituiClientFactory } from './tuitui-manager.js'

export const PLUGIN_VERSION = '0.1.0'

export interface WorkerRuntimeOverrides {
  clientFactory?: TuituiClientFactory
  fetchImpl?: typeof fetch
  /** Override whether to start the built-in MCP HTTP server on activate (defaults to settings.enableMcpServer). */
  startMcpServer?: boolean
  /** Override the MCP server port (e.g. 0 for ephemeral port in tests). */
  mcpPort?: number
  /** Override whether to auto-connect on startup (defaults to settings.autoConnect && credentials present). */
  autoConnect?: boolean
  /** Override webhook retry delays (useful in tests). */
  webhookRetryDelaysMs?: readonly number[]
  /** Override AgentBridge dedupe window (useful in tests). */
  dedupeWindowMs?: number
  /** Override clock for deterministic testing. */
  now?: () => number
}

export interface WorkerRuntime {
  readonly configStore: ConfigStore
  readonly accessControl: AccessControl
  readonly pairingManager: PairingManager
  readonly tuituiManager: TuituiManager
  readonly botBridge: OrcaBotBridge
  readonly agentBridge: AgentBridge
  readonly teamsHandler: TeamsPostHandler
  readonly commandRouter: CommandRouter
  readonly mcpServer: TuituiMcpServer
  buildStateSnapshot(): Promise<PluginStateSnapshot>
  broadcastState(): Promise<PluginStateSnapshot>
  buildDiagnostics(): Promise<DiagnosticsBundle>
  handleTuituiEvent(body: TuituiEventBody): Promise<void>
  dispose(): Promise<void>
}

let activeRuntime: WorkerRuntime | null = null
let testOverrides: WorkerRuntimeOverrides | null = null

/**
 * Sets module-level overrides consumed by the next `activate(orca)` call (for deterministic
 * `mountWorker` tests with mock Tuitui clients and zero real network calls).
 */
export function setWorkerTestOverrides(overrides: WorkerRuntimeOverrides | null): void {
  testOverrides = overrides
}

/**
 * Returns the currently active worker runtime instance, if activated.
 */
export function getActiveWorkerRuntime(): WorkerRuntime | null {
  return activeRuntime
}

function toJsonError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function buildSetupChecklist(opts: {
  settings: PluginSettings
  hasAppSecret: boolean
  connectionStatus: PluginStateSnapshot['connectionStatus']
  lastError?: string
  adminCount: number
  bindingCount: number
  mcpRunning: boolean
  mcpLastError?: string
}): SetupChecklistItem[] {
  const items: SetupChecklistItem[] = []

  const hasAppId = opts.settings.appId.trim().length > 0
  if (hasAppId && opts.hasAppSecret) {
    items.push({
      id: 'credentials',
      title: '配置机器人 AppID 与加密 AppSecret',
      status: 'done',
      detail: 'AppID 与加密存储的 AppSecret 均已就绪。'
    })
  } else {
    items.push({
      id: 'credentials',
      title: '配置机器人 AppID 与加密 AppSecret',
      status: 'pending',
      detail: !hasAppId && !opts.hasAppSecret
        ? '请在“凭据与安全”标签页填写 AppID 和 AppSecret。'
        : !hasAppId
          ? '尚未填写 AppID。'
          : '尚未保存加密 AppSecret。'
    })
  }

  if (opts.connectionStatus === 'connected') {
    items.push({
      id: 'connection',
      title: '连接推推 WebSocket 事件流',
      status: 'done',
      detail: '已在线并监听单聊、群聊、交互卡片和 Teams 帖子事件。'
    })
  } else if (opts.connectionStatus === 'error') {
    items.push({
      id: 'connection',
      title: '连接推推 WebSocket 事件流',
      status: 'error',
      detail: opts.lastError || '连接失败，请检查凭据与网络配置。'
    })
  } else if (opts.connectionStatus === 'connecting' || opts.connectionStatus === 'reconnecting') {
    items.push({
      id: 'connection',
      title: '连接推推 WebSocket 事件流',
      status: 'warning',
      detail: '正在建立与推推的长连接...'
    })
  } else {
    items.push({
      id: 'connection',
      title: '连接推推 WebSocket 事件流',
      status: 'pending',
      detail: '当前未连接，点击“连接”或启用自动连接。'
    })
  }

  if (opts.adminCount > 0) {
    items.push({
      id: 'admin',
      title: '配置管理员权限 (/pair)',
      status: 'done',
      detail: `已配置 ${opts.adminCount} 位管理员账号（访问模式：${opts.settings.accessMode}）。`
    })
  } else if (opts.settings.accessMode === 'open') {
    items.push({
      id: 'admin',
      title: '配置管理员权限 (/pair)',
      status: 'warning',
      detail: '当前处于开放模式 (open) 且尚未设置管理员，建议通过 /pair 认领管理员。'
    })
  } else {
    items.push({
      id: 'admin',
      title: '配置管理员权限 (/pair)',
      status: 'pending',
      detail: '尚未配置管理员账号，请在“凭据与安全”生成 6 位认主码并私聊机器人。'
    })
  }

  const hasFallback =
    opts.settings.defaultTargetType !== 'none' && opts.settings.defaultTargetId.trim().length > 0
  if (opts.bindingCount > 0 || hasFallback) {
    items.push({
      id: 'bindings',
      title: '绑定推推会话与 Orca 工作区 / Bot',
      status: 'done',
      detail:
        opts.bindingCount > 0
          ? `已配置 ${opts.bindingCount} 条会话绑定。`
          : `已配置默认回退通知目标 (${opts.settings.defaultTargetType})。`
    })
  } else {
    items.push({
      id: 'bindings',
      title: '绑定推推会话与 Orca 工作区 / Bot',
      status: 'pending',
      detail: '在“绑定与路由”中添加私聊/群聊/频道绑定，或在推推中发送 /bind。'
    })
  }

  if (!opts.settings.enableMcpServer) {
    items.push({
      id: 'mcp',
      title: '内置本地 MCP 服务',
      status: 'done',
      detail: '已在设置中禁用内置本地 MCP 服务。'
    })
  } else if (opts.mcpRunning) {
    items.push({
      id: 'mcp',
      title: '内置本地 MCP 服务',
      status: 'done',
      detail: `已在 127.0.0.1:${opts.settings.mcpPort} 监听 /mcp 端点。`
    })
  } else if (opts.mcpLastError) {
    items.push({
      id: 'mcp',
      title: '内置本地 MCP 服务',
      status: 'error',
      detail: opts.mcpLastError
    })
  } else {
    items.push({
      id: 'mcp',
      title: '内置本地 MCP 服务',
      status: 'pending',
      detail: '本地 MCP 服务尚未运行。'
    })
  }

  return items
}

export async function createWorkerRuntime(
  orca: OrcaWorkerApi,
  overrides?: WorkerRuntimeOverrides
): Promise<WorkerRuntime> {
  const disposables: Disposable[] = []
  const cleanupCallbacks: Array<() => void> = []
  let disposed = false

  const configStore = new ConfigStore(orca)
  const initialSettings = await configStore.getSettings()
  const accessControl = new AccessControl(initialSettings)
  const pairingManager = new PairingManager()

  let teamsHandler!: TeamsPostHandler
  let commandRouter!: CommandRouter

  const handleTuituiEvent = async (body: TuituiEventBody): Promise<void> => {
    if (disposed) return
    try {
      if (body.event === 'teams_post_create' || body.event === 'teams_post_modify') {
        await teamsHandler.handleEvent(body)
        return
      }
      if (
        body.event === 'single_chat' ||
        body.event === 'group_chat' ||
        body.event === 'interactive_action'
      ) {
        await commandRouter.handleEvent(body)
      }
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        configStore.getCachedDynamicSecrets()
      )
      orca.log(`[worker] Unhandled error in Tuitui event "${body.event}": ${msg}`)
    }
  }

  const tuituiManager = new TuituiManager({
    orca,
    configStore,
    clientFactory: overrides?.clientFactory,
    onEvent: handleTuituiEvent
  })

  const botBridge = new OrcaBotBridge({
    configStore,
    tuituiManager,
    orca,
    fetchImpl: overrides?.fetchImpl,
    retryDelaysMs: overrides?.webhookRetryDelaysMs
  })

  let broadcastStateRef: () => Promise<PluginStateSnapshot> = async () => buildStateSnapshot()

  const agentBridge = new AgentBridge({
    orca,
    configStore,
    tuituiManager,
    dedupeWindowMs: overrides?.dedupeWindowMs,
    now: overrides?.now,
    onFocusedWorkspaceChanged: () => {
      void broadcastStateRef().catch(() => {})
    }
  })

  teamsHandler = new TeamsPostHandler({
    orca,
    configStore,
    accessControl,
    tuituiManager,
    botBridge,
    onRunStarted: (ctx) => {
      agentBridge.registerRun(ctx)
    }
  })

  commandRouter = new CommandRouter({
    orca,
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    onRunStarted: (ctx) => {
      agentBridge.registerRun(ctx)
    },
    onStateChanged: () => {
      void broadcastStateRef().catch(() => {})
    }
  })

  // Built-in Local Streamable HTTP MCP Server
  const isTargetAllowedForMcp = async (
    kind: 'account' | 'group' | 'channel' | 'team',
    targetId: string,
    teamId?: string
  ): Promise<boolean> => {
    const cleanTarget = targetId.trim()
    const cleanTeam = teamId?.trim()
    if (!cleanTarget) return false

    const [settings, bindings] = await Promise.all([
      configStore.getSettings(),
      configStore.listBindings()
    ])

    // 1. Check existing conversation bindings
    for (const b of bindings) {
      if (kind === 'account' && b.kind === 'direct') {
        if (b.targetId.toLowerCase() === cleanTarget.toLowerCase()) return true
      } else if (kind === 'group' && b.kind === 'group') {
        if (b.targetId === cleanTarget) return true
      } else if (kind === 'team' && b.kind === 'channel') {
        if (b.teamId === cleanTarget) return true
      } else if (kind === 'channel' && b.kind === 'channel') {
        if (
          b.targetId === cleanTarget &&
          (!cleanTeam || !b.teamId || b.teamId === cleanTeam)
        ) {
          return true
        }
      }
    }

    // 2. Check configured allowlists and fallback target
    if (kind === 'account') {
      const admins = parseAccessList(settings.adminAccounts).map((a) => a.toLowerCase())
      const allowed = parseAccessList(settings.allowedAccounts).map((a) => a.toLowerCase())
      const lower = cleanTarget.toLowerCase()
      if (admins.includes(lower) || allowed.includes(lower)) return true
      if (
        settings.defaultTargetType === 'account' &&
        settings.defaultTargetId.trim().toLowerCase() === lower
      ) {
        return true
      }
      return false
    }

    if (kind === 'group') {
      const groups = parseAccessList(settings.allowedGroups)
      if (groups.includes(cleanTarget)) return true
      if (
        settings.defaultTargetType === 'group' &&
        settings.defaultTargetId.trim() === cleanTarget
      ) {
        return true
      }
      return false
    }

    const channels = parseAccessList(settings.allowedTeamsChannels)
    if (kind === 'team') {
      return channels.some((entry) => entry.startsWith(`${cleanTarget}:`))
    }

    // kind === 'channel'
    if (channels.includes(cleanTarget)) return true
    if (cleanTeam && channels.includes(`${cleanTeam}:${cleanTarget}`)) return true
    return false
  }

  const requireConnectedClient = () => {
    const client = tuituiManager.getClient()
    if (!client) {
      throw new Error('Tuitui client is not connected')
    }
    return client
  }

  const mcpServer = new TuituiMcpServer({
    isConnected: () =>
      tuituiManager.getStatus() === 'connected' && tuituiManager.getClient() !== null,
    getSettings: () => configStore.getSettings(),
    listBindings: () => configStore.listBindings(),
    isTargetAllowed: isTargetAllowedForMcp,
    isSensitivePath: (filePath) => isSensitiveLocalPath(filePath),
    onAudit: async (summary, detail, level = 'info') => {
      await configStore.appendAuditLog({
        level,
        category: 'mcp',
        message: summary,
        ...(detail ? { detail } : {})
      })
    },
    sendMessage: async ({ targetType, targetId, text, title }) => {
      const target: ToTarget =
        targetType === 'account' ? { accounts: [targetId] } : { groupId: targetId }
      const fullText = title?.trim() ? `**${title.trim()}**\n\n${text}` : text
      return tuituiManager.sendMarkdownOrAttachment(target, fullText)
    },
    getChatHistory: async ({ targetType, targetId, limit }) => {
      const client = requireConnectedClient()
      const target: ToTarget =
        targetType === 'account' ? { accounts: [targetId] } : { groupId: targetId }
      return client.im.getHistory(target, {
        limit: limit ?? 20,
        compactForAgent: true
      })
    },
    sendTeamsPost: async ({ teamId, channelId, text, parentId, tag }) => {
      const client = requireConnectedClient()
      const secrets = await configStore.getAllDynamicSecrets()
      return client.teams.sendPost({
        teamId,
        channelId,
        text: redactSecrets(text, secrets),
        ...(parentId ? { parentId } : {}),
        ...(tag ? { tag } : {})
      })
    },
    getTeamsPostChain: async ({ teamId, channelId, postId }) => {
      const client = requireConnectedClient()
      return client.teams.getPostChainForAgent(teamId, channelId, postId)
    },
    listFileSpace: async ({ spaceType, spaceId }) => {
      const client = requireConnectedClient()
      if (spaceType === 'channel') {
        return client.fileSpace.listTeamFilesByChannel(spaceId)
      }
      const sdkSpaceType: '1' | '2' = spaceType === 'group' ? '1' : '2'
      return client.fileSpace.listFiles({ spaceId, spaceType: sdkSpaceType })
    },
    uploadFileSpace: async ({ spaceType, spaceId, cloudPath, localPath }) => {
      const { filename, bytes } = await readSafeLocalFile(localPath)
      const client = requireConnectedClient()
      const source = { data: bytes, filename }

      if (spaceType === 'channel') {
        return client.fileSpace.addTeamFileByChannel(spaceId, cloudPath, source, { filename })
      }
      const sdkSpaceType: '1' | '2' | '3' =
        spaceType === 'group' ? '1' : spaceType === 'team' ? '2' : '3'
      return client.fileSpace.addFile(
        { spaceId, spaceType: sdkSpaceType },
        cloudPath,
        source,
        { filename }
      )
    },
    bridgeReportProgress: (params) => botBridge.handleProgress(params),
    bridgeComplete: (params) => botBridge.handleComplete(params),
    bridgeFail: (params) => botBridge.handleFail(params),
    bridgeAsk: (params) => botBridge.handleAsk(params),
    bridgeNotify: (params) => botBridge.handleNotify(params),
    bridgeSendFile: (params) => botBridge.handleSendFile(params)
  })

  // ---------------------------------------------------------------------------
  // State Snapshot & Diagnostics Builders
  // ---------------------------------------------------------------------------

  const buildStateSnapshot = async (): Promise<PluginStateSnapshot> => {
    const [settings, hasAppSecret, bindings, botRoutes, auditLogs] = await Promise.all([
      configStore.getSettings(),
      configStore.hasAppSecret(),
      configStore.listBindings(),
      configStore.listBotRoutes(),
      configStore.listAuditLogs()
    ])

    const adminAccountsResolved = parseAccessList(settings.adminAccounts)
    const connectionStatus = tuituiManager.getStatus()
    const lastError = tuituiManager.getLastError()
    const connectedAt = tuituiManager.getConnectedAt()
    const mcpStatus = mcpServer.getStatus()
    const shortcutSync = tuituiManager.getShortcutSyncStatus()

    const checklist = buildSetupChecklist({
      settings,
      hasAppSecret,
      connectionStatus,
      lastError,
      adminCount: adminAccountsResolved.length,
      bindingCount: bindings.length,
      mcpRunning: mcpStatus.running,
      mcpLastError: mcpStatus.lastError
    })

    // Present newest audit logs first for the UI table
    const orderedLogs = [...auditLogs].sort((a, b) => b.timestamp - a.timestamp)

    return {
      connectionStatus,
      ...(lastError ? { lastError } : {}),
      ...(connectedAt !== undefined ? { connectedAt } : {}),
      hasAppSecret,
      botProfile: tuituiManager.getBotProfile(),
      settings,
      adminAccountsResolved,
      pairing: pairingManager.getState(),
      bindings,
      botRoutes,
      mcpServer: mcpStatus,
      shortcutSync,
      checklist,
      auditLogs: orderedLogs,
      focusedWorkspace: agentBridge.getFocusedWorkspace()
    }
  }

  const broadcastState = async (): Promise<PluginStateSnapshot> => {
    const snapshot = await buildStateSnapshot()
    if (!disposed) {
      try {
        orca.panels.post('tuitui.stateChanged', snapshot)
      } catch {
        // Ignore if no panels are open or host rejects broadcast
      }
    }
    return snapshot
  }

  broadcastStateRef = broadcastState

  const buildDiagnostics = async (): Promise<DiagnosticsBundle> => {
    return configStore.buildDiagnosticsBundle({
      pluginVersion: PLUGIN_VERSION,
      connectionStatus: tuituiManager.getStatus(),
      botProfile: tuituiManager.getBotProfile(),
      mcpServer: mcpServer.getStatus(),
      shortcutSync: tuituiManager.getShortcutSyncStatus()
    })
  }

  const listWorkspaces = async (): Promise<WorkspaceSummary[]> => {
    if (!orca.host.has('workspace.list')) {
      return []
    }
    try {
      const res = await orca.host.call('workspace.list', { includeStatus: true })
      return (res?.workspaces ?? []).map((ws) => ({
        id: ws.id,
        name: ws.name,
        kind: ws.kind,
        project: ws.project,
        projectId: ws.projectId,
        branch: ws.branch,
        hostId: ws.hostId,
        statusState: ws.status?.state,
        terminalCount: ws.status?.terminalCount,
        unread: ws.status?.unread,
        lastActivityAt: ws.status?.lastActivityAt
      }))
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        configStore.getCachedDynamicSecrets()
      )
      orca.log(`[worker] workspace.list unavailable: ${msg}`)
      return []
    }
  }

  // Forward audit logs and connection status changes to open panels
  cleanupCallbacks.push(
    configStore.onAuditLog((entry) => {
      if (disposed) return
      try {
        orca.panels.post('tuitui.logAppended', entry)
      } catch {
        // Ignore panel post errors
      }
    })
  )

  cleanupCallbacks.push(
    tuituiManager.onStatusChange(() => {
      if (disposed) return
      void broadcastState().catch(() => {})
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 7 Commands (orca-plugin.json)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.commands.register('tuitui.connect', async () => {
      const status = await tuituiManager.connect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.disconnect', async () => {
      const status = await tuituiManager.disconnect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.reconnect', async () => {
      const status = await tuituiManager.reconnect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.syncShortcuts', async () => {
      const res = await tuituiManager.syncShortcuts()
      await broadcastState()
      return res.ok
        ? `Synced ${res.count} Tuitui shortcut commands.`
        : `Failed to sync shortcut commands: ${res.error ?? 'unknown error'}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.generatePairCode', async () => {
      const pairing = pairingManager.generateCode()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Generated 6-digit admin pairing code'
      })
      await broadcastState()
      if (pairing.code && orca.host.has('notifications.show')) {
        await orca.host
          .call('notifications.show', {
            title: 'Tuitui Bot Admin Pairing Code',
            body: `Send "/pair ${pairing.code}" in a direct message to your Tuitui bot within 10 minutes.`
          })
          .catch(() => {})
      }
      return pairing.code ? `/pair ${pairing.code}` : 'Failed to generate pairing code.'
    })
  )

  disposables.push(
    orca.commands.register('tuitui.pushSummary', async () => {
      const res = await agentBridge.pushFocusedWorkspaceSummary()
      return res.ok
        ? `Pushed workspace summary to ${res.sentTo} target(s).`
        : `Failed to push summary: ${res.error ?? 'unknown error'}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.exportDiagnostics', async () => {
      const bundle = await buildDiagnostics()
      return JSON.stringify(bundle, null, 2)
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 4 Events (orca-plugin.json)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      await agentBridge.onAgentStatusChanged(payload)
    })
  )

  disposables.push(
    orca.events.on('workspace.created', async (payload) => {
      await agentBridge.onWorkspaceCreated(payload)
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', async (payload) => {
      await agentBridge.onWorkspaceRemoved(payload)
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', async (payload) => {
      await agentBridge.onWorkspaceChanged(payload)
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 3 Non-Blocking Hooks (orca-plugin.json)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.hooks.on('agent.prompt.before', (event, next) => {
      agentBridge.onAgentPromptBefore(event)
      return next()
    })
  )

  disposables.push(
    orca.hooks.on('agent.tool.before', (event, next) => {
      agentBridge.onAgentToolBefore(event)
      return next()
    })
  )

  disposables.push(
    orca.hooks.on('agent.tool.after', (event) => {
      agentBridge.onAgentToolAfter(event)
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 17 Panel RPC Handlers (src/shared/protocol.ts)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.panels.handle('tuitui.getState', async () => {
      return buildStateSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.saveCredentials', async (input) => {
      const appId = input?.appId?.trim() ?? ''
      if (!appId) {
        throw toJsonError('invalid_params', 'AppID must not be empty.')
      }

      const prevSettings = await configStore.getSettings()
      const patch: Partial<PluginSettings> = { appId }
      if (input.apiBaseUrl !== undefined && input.apiBaseUrl.trim()) {
        patch.apiBaseUrl = input.apiBaseUrl.trim()
      }
      if (input.wsBaseUrl !== undefined && input.wsBaseUrl.trim()) {
        patch.wsBaseUrl = input.wsBaseUrl.trim()
      }

      await configStore.updateSettings(patch)
      if (prevSettings.appId !== appId) {
        tuituiManager.resetBotProfile()
      }
      if (input.appSecret && input.appSecret.trim()) {
        await configStore.setAppSecret(input.appSecret.trim())
      }

      await configStore.appendAuditLog({
        level: 'info',
        category: 'connection',
        message: input.appSecret?.trim()
          ? 'Updated Tuitui credentials (AppID & encrypted AppSecret)'
          : 'Updated Tuitui credentials (AppID & endpoints)'
      })

      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.connect', async () => {
      await tuituiManager.connect()
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.disconnect', async () => {
      await tuituiManager.disconnect()
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.testConnection', async () => {
      const res = await tuituiManager.testConnection()
      await broadcastState()
      return res
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.syncShortcuts', async () => {
      const res = await tuituiManager.syncShortcuts()
      await broadcastState()
      return res
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.generatePairCode', async () => {
      const pairing = pairingManager.generateCode()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Generated 6-digit admin pairing code from panel'
      })
      await broadcastState()
      return pairing
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.clearPairCode', async () => {
      const pairing = pairingManager.clear()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Revoked active admin pairing code'
      })
      await broadcastState()
      return pairing
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.listWorkspaces', async () => {
      return listWorkspaces()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.upsertBinding', async (input) => {
      if (!input || !input.targetId?.trim()) {
        throw toJsonError('invalid_params', 'targetId is required for a conversation binding.')
      }
      const bindings: ConversationBinding[] = await configStore.upsertBinding(input)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'system',
        conversationId: input.id ?? `${input.kind}:${input.targetId.trim()}`,
        workspaceId: input.workspaceId,
        message: `Saved ${input.kind} binding (${input.mode})`
      })
      await broadcastState()
      return bindings
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeBinding', async (input) => {
      const id = input?.id?.trim() ?? ''
      if (!id) {
        throw toJsonError('invalid_params', 'Binding id is required.')
      }
      const bindings = await configStore.removeBinding(id)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'system',
        conversationId: id,
        message: `Removed conversation binding ${id}`
      })
      await broadcastState()
      return bindings
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.upsertBotRoute', async (input) => {
      const name = input?.name?.trim() ?? ''
      if (!name) {
        throw toJsonError('invalid_params', 'Bot route name is required.')
      }

      const existing = await configStore.getBotRouteMeta(name)
      const rawWebhook = input.webhookUrl?.trim()
      let webhookPreview = existing?.webhookPreview ?? ''

      if (rawWebhook) {
        let parsed: URL
        try {
          parsed = new URL(rawWebhook)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Invalid protocol')
          }
        } catch {
          throw toJsonError('invalid_params', 'Webhook URL must be a valid http(s) URL.')
        }
        await configStore.setBotWebhookUrl(name, parsed.toString())
        webhookPreview = maskWebhookUrl(parsed.toString())
      } else if (!existing) {
        throw toJsonError('invalid_params', 'Webhook URL is required when creating a new Bot route.')
      }

      const routes: OrcaBotRouteMeta[] = await configStore.upsertBotRouteMeta({
        name,
        description: input.description,
        enabled: Boolean(input.enabled),
        webhookPreview: webhookPreview || '****'
      })

      await configStore.appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        message: `${existing ? 'Updated' : 'Created'} Orca Bot route "${name}"`
      })
      await broadcastState()
      return routes
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeBotRoute', async (input) => {
      const name = input?.name?.trim() ?? ''
      if (!name) {
        throw toJsonError('invalid_params', 'Bot route name is required.')
      }
      await configStore.deleteBotWebhookUrl(name).catch(() => {})
      const routes = await configStore.removeBotRouteMeta(name)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        message: `Removed Orca Bot route "${name}"`
      })
      await broadcastState()
      return routes
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.pushCurrentSummary', async () => {
      return agentBridge.pushFocusedWorkspaceSummary()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.sendTestMessage', async (input) => {
      const targetId = input?.targetId?.trim() ?? ''
      if (!targetId) {
        return { ok: false, error: 'Target ID is required.' }
      }
      if (!tuituiManager.getClient()) {
        return { ok: false, error: 'Tuitui client is not connected.' }
      }
      const target: ToTarget =
        input.targetType === 'group' ? { groupId: targetId } : { accounts: [targetId] }
      const text =
        input.text?.trim() || '✅ Orca Tuitui Bot 测试消息：连接与消息发送正常。'
      try {
        await tuituiManager.sendMarkdownOrAttachment(target, text)
        await configStore.appendAuditLog({
          level: 'info',
          category: 'connection',
          message: `Sent test message to ${input.targetType}:${targetId}`
        })
        return { ok: true }
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        return { ok: false, error: msg }
      }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.clearAuditLogs', async () => {
      await configStore.clearAuditLogs()
      await broadcastState()
      return { ok: true as const }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.exportDiagnostics', async () => {
      return buildDiagnostics()
    })
  )

  // ---------------------------------------------------------------------------
  // Subscribe to Settings Changes
  // ---------------------------------------------------------------------------

  let mcpManagedRunning = false
  let mcpManagedPort = initialSettings.mcpPort

  const reconcileMcpServer = async (settings: PluginSettings): Promise<void> => {
    mcpServer.syncSettings(settings)
    if (overrides?.startMcpServer === false) {
      return
    }
    const desiredEnabled = overrides?.startMcpServer ?? settings.enableMcpServer
    const desiredPort = overrides?.mcpPort ?? settings.mcpPort

    if (!desiredEnabled) {
      if (mcpManagedRunning || mcpServer.getStatus().running) {
        await mcpServer.stop()
        mcpManagedRunning = false
      }
      return
    }

    if (!mcpManagedRunning || mcpManagedPort !== desiredPort) {
      const status = await mcpServer.start(desiredPort)
      mcpManagedRunning = status.running
      mcpManagedPort = status.port
    }
  }

  disposables.push(
    orca.settings.onDidChange((change) => {
      if (disposed) return
      void (async () => {
        const nextSettings = await configStore.getSettings()
        accessControl.updateSettings(nextSettings)
        await agentBridge.refreshSettings()
        if (
          !change?.key ||
          change.key === 'enableMcpServer' ||
          change.key === 'mcpPort' ||
          change.key === 'mcpAllowAnyTarget'
        ) {
          await reconcileMcpServer(nextSettings)
        }
        await broadcastState()
      })().catch((err) => {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        orca.log(`[worker] Error handling settings change: ${msg}`)
      })
    })
  )

  // ---------------------------------------------------------------------------
  // Startup Initialization
  // ---------------------------------------------------------------------------

  // Seed focused workspace snapshot if available
  if (orca.host.has('workspace.readContext')) {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (ctx) {
        await agentBridge.onWorkspaceChanged({ context: ctx })
      }
    } catch {
      // Non-fatal on startup
    }
  }

  // Prune stale Teams thread mappings in the background
  void configStore.pruneTeamsThreads().catch(() => {})

  // Start built-in MCP server if enabled (gracefully handles EADDRINUSE without throwing)
  await reconcileMcpServer(initialSettings)

  // Auto-connect ONLY when autoConnect === true AND both appId and appSecret are configured
  const shouldAutoConnect =
    overrides?.autoConnect !== undefined ? overrides.autoConnect : initialSettings.autoConnect
  if (shouldAutoConnect && initialSettings.appId.trim().length > 0) {
    const hasSecret = await configStore.hasAppSecret()
    if (hasSecret) {
      await tuituiManager.connect()
    }
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true

    for (const cb of cleanupCallbacks) {
      try {
        cb()
      } catch {
        // Ignore teardown errors
      }
    }
    cleanupCallbacks.length = 0

    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore dispose errors
      }
    }
    disposables.length = 0

    commandRouter.dispose()
    agentBridge.dispose()
    botBridge.dispose()

    await Promise.allSettled([tuituiManager.disconnect(), mcpServer.stop()])
  }

  return {
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    agentBridge,
    teamsHandler,
    commandRouter,
    mcpServer,
    buildStateSnapshot,
    broadcastState,
    buildDiagnostics,
    handleTuituiEvent,
    dispose
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    await activeRuntime.dispose().catch(() => {})
    activeRuntime = null
  }
  activeRuntime = await createWorkerRuntime(orca, testOverrides ?? undefined)
  orca.log('[tuitui-bot] Worker activated')
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime
  activeRuntime = null
  if (runtime) {
    await runtime.dispose()
  }
}
