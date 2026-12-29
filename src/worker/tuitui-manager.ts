import type {
  ToTarget,
  TuituiApiResponse,
  TuituiBotClient,
  TuituiBotInfo,
  TuituiClientOptions,
  TuituiEventBody,
  TuituiLogger,
  TuituiOutboundInteractiveMessage,
  TuituiShortcutCommand,
  TuituiSubscription
} from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BotProfile, ConnectionStatus, ShortcutSyncStatus } from '../shared/types.js'
import type { ConfigStore } from './config-store.js'
import { maskAppId, redactSecrets, truncateText } from './redact.js'

export const STATUS_BAR_ITEM_ID = 'tuitui-status'
export const LONG_MESSAGE_THRESHOLD = 3000

export const DEFAULT_SHORTCUT_COMMANDS: readonly TuituiShortcutCommand[] = [
  {
    name: '帮助',
    content: '/help',
    description: '查看可用命令和当前会话绑定信息',
    tag: 'Orca'
  },
  {
    name: '状态',
    content: '/status',
    description: '查看绑定工作区、活跃 Agent 和终端状态',
    tag: 'Orca'
  },
  {
    name: '项目列表',
    content: '/projects',
    description: '列出 Orca 主机上的项目',
    tag: 'Orca'
  },
  {
    name: '工作区列表',
    content: '/workspaces',
    description: '列出 Orca 工作区并发送绑定卡片',
    tag: 'Orca'
  },
  {
    name: '绑定工作区',
    content: '/bind ',
    description: '将当前会话绑定到指定 Orca 工作区 (Admin)',
    tag: 'Orca'
  },
  {
    name: '解除绑定',
    content: '/unbind',
    description: '解除当前会话的工作区或 Bot 绑定 (Admin)',
    tag: 'Orca'
  },
  {
    name: '启动 Agent',
    content: '/launch ',
    description: '在绑定工作区中启动 CLI Agent',
    tag: 'Orca'
  },
  {
    name: '新建 Worktree',
    content: '/new-wt ',
    description: '在指定项目中创建新的 Git worktree (Admin)',
    tag: 'Orca'
  },
  {
    name: '回复终端',
    content: '/reply ',
    description: '向等待中或活跃终端发送文本输入',
    tag: 'Orca'
  },
  {
    name: '查看输出',
    content: '/read',
    description: '读取绑定终端的最近输出',
    tag: 'Orca'
  },
  {
    name: '历史会话',
    content: '/sessions',
    description: '列出最近 Agent 会话并支持一键恢复',
    tag: 'Orca'
  },
  {
    name: '定时任务',
    content: '/automations',
    description: '查看和启停 Orca 定时任务 (Admin)',
    tag: 'Orca'
  },
  {
    name: '停止终端',
    content: '/stop',
    description: '关闭插件托管或聚焦的终端 (Admin)',
    tag: 'Orca'
  },
  {
    name: '管理员配对',
    content: '/pair ',
    description: '使用 6 位配对码通过私聊认领 Admin 权限',
    tag: 'Orca'
  }
]

export type TuituiClientFactory = (
  appId: string,
  appSecret: string,
  options?: TuituiClientOptions
) => TuituiBotClient | Promise<TuituiBotClient>

export const defaultTuituiClientFactory: TuituiClientFactory = async (
  appId,
  appSecret,
  options
) => {
  const { TuituiBotClient: ClientCtor } = await import('@qihoo/tuitui-bot-sdk')
  return new ClientCtor(appId, appSecret, options)
}

export interface SendMarkdownOrAttachmentOptions {
  filename?: string
  referenceMessageId?: string
  at?: string[]
  teamsTarget?: {
    teamId: string
    channelId: string
    parentId?: string
    refPostId?: string
  }
}

export interface TuituiManagerOptions {
  orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  configStore: ConfigStore
  clientFactory?: TuituiClientFactory
  onEvent?: (body: TuituiEventBody) => void | Promise<void>
  onStatusChange?: (status: ConnectionStatus, error?: string) => void
  shortcutCommands?: readonly TuituiShortcutCommand[]
}

export class TuituiManager {
  private readonly orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  private readonly configStore: ConfigStore
  private readonly clientFactory: TuituiClientFactory
  private readonly shortcutCommands: readonly TuituiShortcutCommand[]
  private readonly statusListeners = new Set<(status: ConnectionStatus, error?: string) => void>()

  private eventHandler?: (body: TuituiEventBody) => void | Promise<void>
  private client: TuituiBotClient | null = null
  private subscription: TuituiSubscription | null = null
  private status: ConnectionStatus = 'disconnected'
  private lastError?: string
  private connectedAt?: number
  private botProfile: BotProfile | null = null
  private shortcutSync: ShortcutSyncStatus = { synced: false, count: 0 }
  private blockedCount = 0
  private connectionGen = 0
  private activeAppId = ''

  constructor(options: TuituiManagerOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.clientFactory = options.clientFactory ?? defaultTuituiClientFactory
    this.eventHandler = options.onEvent
    this.shortcutCommands = options.shortcutCommands ?? DEFAULT_SHORTCUT_COMMANDS
    if (options.onStatusChange) {
      this.statusListeners.add(options.onStatusChange)
    }
  }

  setEventHandler(handler: (body: TuituiEventBody) => void | Promise<void>): void {
    this.eventHandler = handler
  }

  onStatusChange(listener: (status: ConnectionStatus, error?: string) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  getClient(): TuituiBotClient | null {
    return this.client
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  getLastError(): string | undefined {
    return this.lastError
  }

  getConnectedAt(): number | undefined {
    return this.connectedAt
  }

  getBotProfile(): BotProfile | null {
    return this.botProfile ? { ...this.botProfile } : null
  }

  resetBotProfile(): void {
    this.botProfile = null
  }

  getShortcutSyncStatus(): ShortcutSyncStatus {
    return { ...this.shortcutSync }
  }

  setBlockedCount(count: number): void {
    const normalized = Math.max(0, Math.trunc(count))
    if (normalized === this.blockedCount) return
    this.blockedCount = normalized
    void this.updateStatusBar()
  }

  async connect(): Promise<ConnectionStatus> {
    this.cleanupConnectionOnly()
    const gen = ++this.connectionGen

    const [settings, appSecret] = await Promise.all([
      this.configStore.getSettings(),
      this.configStore.getAppSecret()
    ])

    const appId = settings.appId.trim()
    if (!appId || !appSecret) {
      const msg = 'Missing Tuitui AppID or AppSecret'
      this.lastError = msg
      this.transitionStatus('error', msg)
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'connection',
          message: 'Connection aborted: missing credentials'
        })
        .catch(() => {})
      return this.status
    }

    this.activeAppId = appId
    this.lastError = undefined
    const client = await this.clientFactory(appId, appSecret, {
      apiBaseUrl: settings.apiBaseUrl,
      websocketBaseUrl: settings.wsBaseUrl,
      logger: this.createSdkLogger()
    })
    if (gen !== this.connectionGen) return this.status
    this.client = client
    this.transitionStatus('connecting', 'Initiating Tuitui WebSocket subscription')

    try {
      this.subscription = client.event.subscribe({
        onEvent: async (body: TuituiEventBody) => {
          if (gen !== this.connectionGen) return
          if (this.eventHandler) {
            await this.eventHandler(body)
          }
        },
        onConnected: () => {
          if (gen !== this.connectionGen) return
          this.connectedAt = Date.now()
          this.lastError = undefined
          this.transitionStatus('connected', 'WebSocket connected')
          void this.handlePostConnect(gen, appId, client)
        },
        onDisconnected: (reason: Error) => {
          if (gen !== this.connectionGen) return
          const msg = this.redactMessage(reason?.message || 'WebSocket disconnected')
          this.lastError = msg
          this.transitionStatus('reconnecting', msg)
        },
        onError: (error: Error) => {
          if (gen !== this.connectionGen) return
          const msg = this.redactMessage(error?.message || 'WebSocket error')
          this.lastError = msg
          this.recordError('ws.subscribe', error)
          const nextState: ConnectionStatus =
            this.status === 'connected' || this.status === 'reconnecting'
              ? 'reconnecting'
              : 'error'
          this.transitionStatus(nextState, msg)
        }
      })
    } catch (err) {
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      this.lastError = msg
      this.recordError('ws.subscribe', err)
      this.transitionStatus('error', msg)
    }

    return this.status
  }

  async disconnect(): Promise<ConnectionStatus> {
    this.connectionGen += 1
    this.cleanupConnectionOnly()
    this.lastError = undefined
    this.connectedAt = undefined
    this.transitionStatus('disconnected', 'Disconnected by request')
    return this.status
  }

  async reconnect(): Promise<ConnectionStatus> {
    await this.disconnect()
    return this.connect()
  }

  async testConnection(): Promise<{ ok: boolean; bot?: BotProfile; error?: string }> {
    const [settings, appSecret] = await Promise.all([
      this.configStore.getSettings(),
      this.configStore.getAppSecret()
    ])
    const appId = settings.appId.trim()
    if (!appId || !appSecret) {
      return { ok: false, error: 'AppID or AppSecret is not configured.' }
    }

    const client = await this.clientFactory(appId, appSecret, {
      apiBaseUrl: settings.apiBaseUrl,
      websocketBaseUrl: settings.wsBaseUrl,
      logger: this.createSdkLogger()
    })

    try {
      const info = await client.property.info()
      const profile = this.toBotProfile(appId, info)
      this.botProfile = profile
      return { ok: true, bot: profile }
    } catch (err) {
      this.recordError('property.info', err)
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      return { ok: false, error: msg }
    }
  }

  async syncShortcuts(
    commands?: readonly TuituiShortcutCommand[]
  ): Promise<{ ok: boolean; count: number; error?: string }> {
    const client = this.client
    if (!client) {
      const error = 'Tuitui client is not connected'
      this.shortcutSync = { synced: false, count: 0, lastError: error }
      return { ok: false, count: 0, error }
    }

    const list = commands ?? this.shortcutCommands
    try {
      await client.property.setShortcutCommands(list)
      this.shortcutSync = {
        synced: true,
        count: list.length,
        lastSyncedAt: Date.now()
      }
      this.orca.log(`[tuitui] Synced ${list.length} shortcut commands`)
      return { ok: true, count: list.length }
    } catch (err) {
      this.recordError('property.setShortcutCommands', err)
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      this.shortcutSync = {
        synced: false,
        count: 0,
        lastError: msg
      }
      this.orca.log(`[tuitui] Failed to sync shortcut commands: ${msg}`)
      return { ok: false, count: 0, error: msg }
    }
  }

  /**
   * Sends Markdown text, or—when length exceeds 3,000 characters—sends a cleaned tail
   * summary plus uploads the full redacted text as a `.log` file buffer.
   */
  async sendMarkdownOrAttachment(
    target: ToTarget | null,
    text: string,
    opts?: SendMarkdownOrAttachmentOptions
  ): Promise<TuituiApiResponse> {
    const client = this.requireClient()
    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(text, secrets)
    const filename = opts?.filename?.trim() || 'output.log'

    if (opts?.teamsTarget) {
      const { teamId, channelId, parentId, refPostId } = opts.teamsTarget
      if (safeText.length > LONG_MESSAGE_THRESHOLD) {
        const tail = truncateText(safeText, 1200, 'tail').text
        const summaryText = `输出较长 (${safeText.length} 字符)，完整内容见附件 \`${filename}\`：\n\n${tail}`
        const data = new Uint8Array(Buffer.from(safeText, 'utf8'))
        try {
          return await client.teams.sendFile({
            teamId,
            channelId,
            parentId,
            at: opts.at,
            text: summaryText,
            source: {
              data,
              filename,
              contentType: 'text/plain; charset=utf-8'
            },
            filename,
            contentType: 'text/plain; charset=utf-8'
          })
        } catch (err) {
          this.recordError('teams.sendFile', err)
          throw err
        }
      }

      try {
        return await client.teams.sendPost({
          teamId,
          channelId,
          parentId,
          refPostId,
          text: safeText
        })
      } catch (err) {
        this.recordError('teams.sendPost', err)
        throw err
      }
    }

    if (!target) {
      throw new Error('sendMarkdownOrAttachment requires either target or opts.teamsTarget')
    }

    if (safeText.length > LONG_MESSAGE_THRESHOLD) {
      const tail = truncateText(safeText, 1200, 'tail').text
      const summaryText = `输出较长 (${safeText.length} 字符)，完整内容见附件 \`${filename}\`：\n\n${tail}`
      try {
        await client.im.sendText({
          to: target,
          text: summaryText,
          referenceMessageId: opts?.referenceMessageId,
          at: opts?.at
        })
        const data = new Uint8Array(Buffer.from(safeText, 'utf8'))
        return await client.im.sendFile({
          to: target,
          source: {
            data,
            filename,
            contentType: 'text/plain; charset=utf-8'
          },
          filename,
          contentType: 'text/plain; charset=utf-8',
          at: opts?.at
        })
      } catch (err) {
        this.recordError('im.sendMarkdownOrAttachment', err)
        throw err
      }
    }

    try {
      return await client.im.sendText({
        to: target,
        text: safeText,
        referenceMessageId: opts?.referenceMessageId,
        at: opts?.at
      })
    } catch (err) {
      this.recordError('im.sendText', err)
      throw err
    }
  }

  async sendInteractive(
    target: ToTarget,
    card: TuituiOutboundInteractiveMessage
  ): Promise<TuituiApiResponse & { msgid?: string }> {
    const client = this.requireClient()
    try {
      return await client.im.sendInteractive({ to: target, interactive: card })
    } catch (err) {
      this.recordError('im.sendInteractive', err)
      throw err
    }
  }

  async modifyInteractive(
    target: ToTarget,
    messageId: string,
    card: TuituiOutboundInteractiveMessage
  ): Promise<TuituiApiResponse> {
    const client = this.requireClient()
    try {
      return await client.im.modifyInteractive({
        to: target,
        messageId,
        interactive: card
      })
    } catch (err) {
      this.recordError('im.modifyInteractive', err)
      throw err
    }
  }

  async setEmojiReaction(
    target: ToTarget,
    messageId: string,
    emoji: string,
    cancel = false
  ): Promise<boolean> {
    const client = this.client
    if (!client || !messageId) return false
    try {
      await client.im.emojiReaction({ to: target, messageId, emoji, cancel })
      return true
    } catch (err) {
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      this.orca.log(`[tuitui][debug] Ignored IM emoji reaction failure (${emoji}): ${msg}`)
      return false
    }
  }

  async setTeamsEmojiReaction(
    teamId: string,
    channelId: string,
    postId: string,
    emoji: string,
    cancel = false
  ): Promise<boolean> {
    const client = this.client
    if (!client || !postId) return false
    try {
      await client.teams.emojiReaction({ teamId, channelId, postId, emoji, cancel })
      return true
    } catch (err) {
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      this.orca.log(`[tuitui][debug] Ignored Teams emoji reaction failure (${emoji}): ${msg}`)
      return false
    }
  }

  async markImMessageDone(target: ToTarget, messageId?: string): Promise<void> {
    if (!messageId) return
    await this.setEmojiReaction(target, messageId, '👀', true)
    await this.setEmojiReaction(target, messageId, '✅', false)
  }

  async clearImPendingEmoji(target: ToTarget, messageId?: string): Promise<void> {
    if (!messageId) return
    await this.setEmojiReaction(target, messageId, '👀', true)
  }

  async markTeamsPostDone(teamId: string, channelId: string, postId?: string): Promise<void> {
    if (!postId) return
    await this.setTeamsEmojiReaction(teamId, channelId, postId, '👀', true)
    await this.setTeamsEmojiReaction(teamId, channelId, postId, '✅', false)
  }

  async clearTeamsPendingEmoji(teamId: string, channelId: string, postId?: string): Promise<void> {
    if (!postId) return
    await this.setTeamsEmojiReaction(teamId, channelId, postId, '👀', true)
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private requireClient(): TuituiBotClient {
    if (!this.client) {
      throw new Error('Tuitui client is not connected')
    }
    return this.client
  }

  private cleanupConnectionOnly(): void {
    if (this.subscription) {
      try {
        this.subscription.unsubscribe()
      } catch {
        // Ignore unsubscribe errors during teardown
      }
      this.subscription = null
    }
    this.client = null
  }

  private async handlePostConnect(
    gen: number,
    appId: string,
    client: TuituiBotClient
  ): Promise<void> {
    try {
      const info = await client.property.info()
      if (gen !== this.connectionGen) return
      this.botProfile = this.toBotProfile(appId, info)
      await this.configStore.appendAuditLog({
        level: 'info',
        category: 'connection',
        message: `Connected to Tuitui as ${info.name || maskAppId(appId)}`
      })
    } catch (err) {
      if (gen !== this.connectionGen) return
      this.recordError('property.info', err)
      const msg = this.redactMessage(err instanceof Error ? err.message : String(err))
      this.orca.log(`[tuitui] Failed to fetch bot profile on connect: ${msg}`)
    }

    if (gen !== this.connectionGen) return
    const syncResult = await this.syncShortcuts()
    if (gen !== this.connectionGen) return

    await this.configStore
      .appendAuditLog({
        level: syncResult.ok ? 'info' : 'warn',
        category: 'connection',
        message: syncResult.ok
          ? `Synced ${syncResult.count} Tuitui shortcut commands`
          : `Failed to sync Tuitui shortcut commands: ${syncResult.error ?? 'unknown error'}`
      })
      .catch(() => {})

    // Notify listeners so UI snapshots pick up botProfile & shortcutSync
    this.notifyStatusListeners()
  }

  private toBotProfile(appId: string, info: TuituiBotInfo): BotProfile {
    const ext = info as unknown as Record<string, unknown>
    return {
      appId: appId || this.activeAppId,
      botId: info.uid,
      name: info.name,
      account: info.account,
      ...(typeof ext.nickname === 'string' ? { nickname: ext.nickname } : {}),
      ...(typeof ext.avatar === 'string' ? { avatarUrl: ext.avatar } : {}),
      ...(typeof ext.description === 'string' ? { description: ext.description } : {}),
      fetchedAt: Date.now()
    }
  }

  private transitionStatus(next: ConnectionStatus, reason?: string): void {
    const prev = this.status
    this.status = next
    if (prev !== next || reason) {
      this.configStore.recordWsTransition(prev, next, reason)
    }
    void this.updateStatusBar()
    this.notifyStatusListeners()
  }

  private notifyStatusListeners(): void {
    for (const listener of this.statusListeners) {
      try {
        listener(this.status, this.lastError)
      } catch {
        // Isolate listener failures
      }
    }
  }

  private async updateStatusBar(): Promise<void> {
    if (!this.orca.host.has('statusBar.update')) return

    let text: string
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
    let tooltip: string

    switch (this.status) {
      case 'connected':
        if (this.blockedCount > 0) {
          text = `Tuitui: Online (${this.blockedCount} blocked)`
          tone = 'warning'
          tooltip = `Tuitui Bot connected (${this.blockedCount} agent waiting for input)`
        } else {
          text = 'Tuitui: Online'
          tone = 'success'
          tooltip = this.botProfile?.name
            ? `Tuitui Bot connected as ${this.botProfile.name}`
            : 'Tuitui Bot connected'
        }
        break
      case 'connecting':
        text = 'Tuitui: Connecting...'
        tone = 'accent'
        tooltip = 'Connecting to Tuitui Bot event stream'
        break
      case 'reconnecting':
        text = 'Tuitui: Reconnecting...'
        tone = 'warning'
        tooltip = this.lastError
          ? `Reconnecting to Tuitui (${this.lastError})`
          : 'Reconnecting to Tuitui Bot event stream'
        break
      case 'error':
        text = 'Tuitui: Error'
        tone = 'danger'
        tooltip = this.lastError ? `Tuitui error: ${this.lastError}` : 'Tuitui connection error'
        break
      case 'disconnected':
      default:
        text = 'Tuitui: Offline'
        tone = 'neutral'
        tooltip = 'Tuitui Bot disconnected (click to reconnect)'
        break
    }

    try {
      await this.orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: truncateText(text, 64, 'head').text,
        icon: 'bot',
        tone,
        tooltip: truncateText(tooltip, 256, 'head').text
      })
    } catch {
      // Non-fatal in non-desktop or restricted host environments
    }
  }

  private recordError(operation: string, err: unknown): void {
    const rawMsg = err instanceof Error ? err.message : String(err)
    const message = this.redactMessage(rawMsg)
    const apiErr =
      err instanceof Error
        ? (err as Error & { status?: number; errcode?: number | string })
        : null
    if (apiErr && (apiErr.status !== undefined || apiErr.errcode !== undefined)) {
      this.configStore.recordApiError({
        operation,
        ...(apiErr.status !== undefined ? { statusCode: apiErr.status } : {}),
        ...(apiErr.errcode !== undefined ? { code: String(apiErr.errcode) } : {}),
        message
      })
    } else {
      this.configStore.recordApiError({
        operation,
        message
      })
    }
  }

  private redactMessage(message: string): string {
    return redactSecrets(message, this.configStore.getCachedDynamicSecrets())
  }

  private createSdkLogger(): TuituiLogger {
    const format = (level: string, message: string, context?: unknown) => {
      const safeMsg = this.redactMessage(message)
      if (context === undefined) {
        this.orca.log(`[tuitui-sdk][${level}] ${safeMsg}`)
      } else {
        const ctxStr = this.redactMessage(
          typeof context === 'string' ? context : safeStringify(context)
        )
        this.orca.log(`[tuitui-sdk][${level}] ${safeMsg} ${truncateText(ctxStr, 300, 'head').text}`)
      }
    }
    return {
      debug: () => {
        // Keep SDK debug logs quiet by default
      },
      info: (msg, ctx) => format('info', msg, ctx),
      warn: (msg, ctx) => format('warn', msg, ctx),
      error: (msg, ctx) => format('error', msg, ctx)
    }
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
