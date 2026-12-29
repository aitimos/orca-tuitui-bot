import crypto from 'node:crypto'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AccessMode,
  type ApiErrorEntry,
  type AuditLogCategory,
  type AuditLogEntry,
  type AuditLogLevel,
  type BotProfile,
  type ConnectionStatus,
  type ConversationBinding,
  type ConversationKind,
  type DefaultAgentKind,
  type DefaultTargetType,
  type DiagnosticsBundle,
  type McpServerStatus,
  type NotifyState,
  type OrcaBotRouteMeta,
  type PluginSettings,
  type RouteMode,
  type ShortcutSyncStatus,
  type TeamsThreadBinding,
  type WsTransitionEntry
} from '../shared/types.js'
import { parseAccessList } from './access-control.js'
import { maskAppId, maskWebhookUrl, REDACTED, redactSecrets, truncateText } from './redact.js'

export const STORAGE_KEY_BINDINGS = 'tuitui.bindings.v1'
export const STORAGE_KEY_BOT_ROUTES = 'tuitui.botRoutes.v1'
export const STORAGE_KEY_TEAMS_THREADS = 'tuitui.teamsThreads.v1'
export const STORAGE_KEY_AUDIT_LOGS = 'tuitui.auditLogs.v1'

export const SECRET_KEY_APP_SECRET = 'app_secret'
export const SECRET_KEY_BOT_WEBHOOK_PREFIX = 'bot_webhook:'

export const MAX_AUDIT_LOGS = 100
export const MAX_WS_TRANSITIONS = 20
export const MAX_API_ERRORS = 20
export const DEFAULT_MAX_TEAMS_THREADS = 200
export const DEFAULT_TEAMS_THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000

const VALID_ACCESS_MODES = new Set<AccessMode>(['allowlist', 'open'])
const VALID_DEFAULT_AGENTS = new Set<DefaultAgentKind>([
  'claude',
  'codex',
  'gemini',
  'antigravity',
  'opencode',
  'cursor',
  'kimi',
  'qwen-code'
])
const VALID_TARGET_TYPES = new Set<DefaultTargetType>(['none', 'account', 'group'])
const VALID_CONVERSATION_KINDS = new Set<ConversationKind>(['direct', 'group', 'channel'])
const VALID_ROUTE_MODES = new Set<RouteMode>(['workspace', 'orca-bot'])
const VALID_NOTIFY_STATES = new Set<NotifyState>(['blocked', 'waiting', 'done'])

export type ConfigStoreOrcaDeps = Pick<
  OrcaWorkerApi,
  'settings' | 'secrets' | 'storage' | 'host' | 'log'
>

export type AuditLogInput = Omit<AuditLogEntry, 'id' | 'timestamp'> & {
  id?: string
  timestamp?: number
}

export interface DiagnosticsMetadata {
  pluginVersion: string
  connectionStatus: ConnectionStatus
  botProfile: BotProfile | null
  mcpServer: McpServerStatus
  shortcutSync: ShortcutSyncStatus
}

export function makeBindingId(
  kind: ConversationKind,
  targetId: string,
  teamId?: string
): string {
  const cleanTarget = targetId.trim()
  if (kind === 'channel' && teamId && teamId.trim()) {
    return `channel:${teamId.trim()}:${cleanTarget}`
  }
  return `${kind}:${cleanTarget}`
}

export function botWebhookSecretKey(botName: string): string {
  return `${SECRET_KEY_BOT_WEBHOOK_PREFIX}${botName.trim()}`
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  const intVal = Math.trunc(parsed)
  return Math.max(min, Math.min(max, intVal))
}

function readString(raw: Record<string, JsonValue>, key: string, fallback: string): string {
  const val = raw[key]
  return typeof val === 'string' ? val : fallback
}

function readBoolean(raw: Record<string, JsonValue>, key: string, fallback: boolean): boolean {
  const val = raw[key]
  return typeof val === 'boolean' ? val : fallback
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strips secrets and known PII identifiers (usernames, target IDs, raw AppID) from
 * strings included in an exported diagnostics bundle.
 */
function redactDiagnosticsString(
  text: string,
  secrets: readonly string[],
  piiTokens: readonly string[]
): string {
  let out = redactSecrets(text, secrets)
  if (piiTokens.length > 0) {
    const sorted = Array.from(
      new Set(piiTokens.map((t) => t.trim()).filter((t) => t.length >= 2))
    ).sort((a, b) => b.length - a.length)
    for (const token of sorted) {
      out = out.replace(new RegExp(escapeRegExp(token), 'gi'), REDACTED)
    }
  }
  return out
}

function hashOpaqueId(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10)
}

function redactBindingIdForDiagnostics(binding: ConversationBinding): string {
  return `${binding.kind}:${hashOpaqueId(binding.id)}`
}

export class ConfigStore {
  private readonly orca: ConfigStoreOrcaDeps
  private readonly wsTransitions: WsTransitionEntry[] = []
  private readonly apiErrors: ApiErrorEntry[] = []
  private readonly auditListeners = new Set<(entry: AuditLogEntry) => void>()
  private readonly cachedSecrets = new Set<string>()
  private auditWriteChain: Promise<void> = Promise.resolve()

  constructor(orca: ConfigStoreOrcaDeps) {
    this.orca = orca
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  async getSettings(): Promise<PluginSettings> {
    const raw = (await this.orca.settings.get()) ?? {}

    const accessModeRaw = readString(raw, 'accessMode', DEFAULT_PLUGIN_SETTINGS.accessMode)
    const accessMode: AccessMode = VALID_ACCESS_MODES.has(accessModeRaw as AccessMode)
      ? (accessModeRaw as AccessMode)
      : DEFAULT_PLUGIN_SETTINGS.accessMode

    const defaultAgentRaw = readString(raw, 'defaultAgent', DEFAULT_PLUGIN_SETTINGS.defaultAgent)
    const defaultAgent: DefaultAgentKind = VALID_DEFAULT_AGENTS.has(
      defaultAgentRaw as DefaultAgentKind
    )
      ? (defaultAgentRaw as DefaultAgentKind)
      : DEFAULT_PLUGIN_SETTINGS.defaultAgent

    const targetTypeRaw = readString(
      raw,
      'defaultTargetType',
      DEFAULT_PLUGIN_SETTINGS.defaultTargetType
    )
    const defaultTargetType: DefaultTargetType = VALID_TARGET_TYPES.has(
      targetTypeRaw as DefaultTargetType
    )
      ? (targetTypeRaw as DefaultTargetType)
      : DEFAULT_PLUGIN_SETTINGS.defaultTargetType

    return {
      appId: readString(raw, 'appId', DEFAULT_PLUGIN_SETTINGS.appId).trim(),
      apiBaseUrl:
        readString(raw, 'apiBaseUrl', DEFAULT_PLUGIN_SETTINGS.apiBaseUrl).trim() ||
        DEFAULT_PLUGIN_SETTINGS.apiBaseUrl,
      wsBaseUrl:
        readString(raw, 'wsBaseUrl', DEFAULT_PLUGIN_SETTINGS.wsBaseUrl).trim() ||
        DEFAULT_PLUGIN_SETTINGS.wsBaseUrl,
      autoConnect: readBoolean(raw, 'autoConnect', DEFAULT_PLUGIN_SETTINGS.autoConnect),
      accessMode,
      adminAccounts: readString(raw, 'adminAccounts', DEFAULT_PLUGIN_SETTINGS.adminAccounts),
      allowedAccounts: readString(raw, 'allowedAccounts', DEFAULT_PLUGIN_SETTINGS.allowedAccounts),
      allowedGroups: readString(raw, 'allowedGroups', DEFAULT_PLUGIN_SETTINGS.allowedGroups),
      allowedTeamsChannels: readString(
        raw,
        'allowedTeamsChannels',
        DEFAULT_PLUGIN_SETTINGS.allowedTeamsChannels
      ),
      defaultAgent,
      defaultTargetType,
      defaultTargetId: readString(
        raw,
        'defaultTargetId',
        DEFAULT_PLUGIN_SETTINGS.defaultTargetId
      ).trim(),
      notifyOnBlocked: readBoolean(raw, 'notifyOnBlocked', DEFAULT_PLUGIN_SETTINGS.notifyOnBlocked),
      notifyOnDone: readBoolean(raw, 'notifyOnDone', DEFAULT_PLUGIN_SETTINGS.notifyOnDone),
      notifyOnWorkspace: readBoolean(
        raw,
        'notifyOnWorkspace',
        DEFAULT_PLUGIN_SETTINGS.notifyOnWorkspace
      ),
      enableAgentReport: readBoolean(
        raw,
        'enableAgentReport',
        DEFAULT_PLUGIN_SETTINGS.enableAgentReport
      ),
      recentGroupContextLimit: clampInt(
        raw.recentGroupContextLimit,
        DEFAULT_PLUGIN_SETTINGS.recentGroupContextLimit,
        0,
        50
      ),
      botRequestTimeoutSec: clampInt(
        raw.botRequestTimeoutSec,
        DEFAULT_PLUGIN_SETTINGS.botRequestTimeoutSec,
        15,
        3600
      ),
      enableMcpServer: readBoolean(raw, 'enableMcpServer', DEFAULT_PLUGIN_SETTINGS.enableMcpServer),
      mcpPort: clampInt(raw.mcpPort, DEFAULT_PLUGIN_SETTINGS.mcpPort, 1024, 65535),
      mcpAllowAnyTarget: readBoolean(
        raw,
        'mcpAllowAnyTarget',
        DEFAULT_PLUGIN_SETTINGS.mcpAllowAnyTarget
      )
    }
  }

  async updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings> {
    for (const [key, value] of Object.entries(partial)) {
      if (value !== undefined) {
        await this.orca.settings.set(key, value as JsonValue)
      }
    }
    return this.getSettings()
  }

  onSettingsChanged(listener: (change: { key: string }) => void) {
    return this.orca.settings.onDidChange(listener)
  }

  // ---------------------------------------------------------------------------
  // Secrets
  // ---------------------------------------------------------------------------

  async getAppSecret(): Promise<string | null> {
    const val = await this.orca.secrets.get(SECRET_KEY_APP_SECRET)
    if (val && val.trim()) {
      this.rememberSecret(val)
      return val.trim()
    }
    return null
  }

  async setAppSecret(secret: string): Promise<void> {
    const trimmed = secret.trim()
    await this.orca.secrets.set(SECRET_KEY_APP_SECRET, trimmed)
    if (trimmed) {
      this.rememberSecret(trimmed)
    }
  }

  async deleteAppSecret(): Promise<void> {
    const existing = await this.orca.secrets.get(SECRET_KEY_APP_SECRET).catch(() => null)
    await this.orca.secrets.delete(SECRET_KEY_APP_SECRET)
    if (existing) {
      this.cachedSecrets.delete(existing.trim())
    }
  }

  async hasAppSecret(): Promise<boolean> {
    const secret = await this.getAppSecret().catch(() => null)
    return Boolean(secret && secret.length > 0)
  }

  async getSecretsProtection(): Promise<'os-keyring' | 'unavailable'> {
    try {
      if (!this.orca.host.has('secrets.protection')) {
        return 'unavailable'
      }
      const res = await this.orca.host.call('secrets.protection')
      return res?.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
    } catch {
      return 'unavailable'
    }
  }

  async getBotWebhookUrl(botName: string): Promise<string | null> {
    const key = botWebhookSecretKey(botName)
    const val = await this.orca.secrets.get(key)
    if (val && val.trim()) {
      this.rememberSecret(val)
      return val.trim()
    }
    return null
  }

  async setBotWebhookUrl(botName: string, url: string): Promise<void> {
    const key = botWebhookSecretKey(botName)
    const trimmed = url.trim()
    await this.orca.secrets.set(key, trimmed)
    if (trimmed) {
      this.rememberSecret(trimmed)
    }
  }

  async deleteBotWebhookUrl(botName: string): Promise<void> {
    const key = botWebhookSecretKey(botName)
    const existing = await this.orca.secrets.get(key).catch(() => null)
    await this.orca.secrets.delete(key)
    if (existing) {
      this.cachedSecrets.delete(existing.trim())
    }
  }

  async getAllDynamicSecrets(): Promise<string[]> {
    const collected = new Set<string>(this.cachedSecrets)

    try {
      const appSecret = await this.orca.secrets.get(SECRET_KEY_APP_SECRET)
      if (appSecret && appSecret.trim().length >= 6) {
        collected.add(appSecret.trim())
        this.rememberSecret(appSecret)
      }
    } catch {
      // Ignore transient secret store errors during redaction collection
    }

    try {
      const routes = await this.listBotRoutes()
      for (const route of routes) {
        try {
          const url = await this.orca.secrets.get(botWebhookSecretKey(route.name))
          if (url && url.trim().length >= 6) {
            collected.add(url.trim())
            this.rememberSecret(url)
          }
        } catch {
          // Ignore individual route read errors
        }
      }
    } catch {
      // Ignore storage errors
    }

    return Array.from(collected)
  }

  getCachedDynamicSecrets(): string[] {
    return Array.from(this.cachedSecrets)
  }

  private rememberSecret(value: string): void {
    const trimmed = value.trim()
    if (trimmed.length >= 6) {
      this.cachedSecrets.add(trimmed)
    }
  }

  // ---------------------------------------------------------------------------
  // Bindings (tuitui.bindings.v1)
  // ---------------------------------------------------------------------------

  async listBindings(): Promise<ConversationBinding[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_BINDINGS)
    if (!Array.isArray(raw)) return []
    const result: ConversationBinding[] = []
    for (const item of raw) {
      const parsed = normalizeBinding(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async upsertBinding(
    input: Omit<ConversationBinding, 'id' | 'updatedAt'> & { id?: string }
  ): Promise<ConversationBinding[]> {
    const id = input.id?.trim() || makeBindingId(input.kind, input.targetId, input.teamId)
    const now = Date.now()
    const notifyStates = Array.isArray(input.notifyStates)
      ? input.notifyStates.filter((s): s is NotifyState => VALID_NOTIFY_STATES.has(s))
      : (['blocked', 'waiting', 'done'] as NotifyState[])

    const record: ConversationBinding = {
      id,
      kind: input.kind,
      targetId: input.targetId.trim(),
      ...(input.teamId ? { teamId: input.teamId.trim() } : {}),
      label: input.label.trim() || input.targetId.trim(),
      mode: input.mode,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
      ...(input.defaultAgent ? { defaultAgent: input.defaultAgent } : {}),
      ...(input.activeTerminalId !== undefined ? { activeTerminalId: input.activeTerminalId } : {}),
      notifyStates,
      ...(input.botName ? { botName: input.botName.trim() } : {}),
      ...(input.autoReplyTeamsPost !== undefined
        ? { autoReplyTeamsPost: input.autoReplyTeamsPost }
        : {}),
      updatedAt: now
    }

    const list = await this.listBindings()
    const idx = list.findIndex((b) => b.id === id)
    if (idx >= 0) {
      list[idx] = record
    } else {
      list.push(record)
    }
    await this.orca.storage.set(STORAGE_KEY_BINDINGS, toJsonValue(list))
    return list
  }

  async removeBinding(id: string): Promise<ConversationBinding[]> {
    const list = await this.listBindings()
    const next = list.filter((b) => b.id !== id)
    await this.orca.storage.set(STORAGE_KEY_BINDINGS, toJsonValue(next))
    return next
  }

  async findBinding(id: string): Promise<ConversationBinding | undefined> {
    const list = await this.listBindings()
    return list.find((b) => b.id === id)
  }

  async findBindingByTarget(
    kind: ConversationKind,
    targetId: string,
    teamId?: string
  ): Promise<ConversationBinding | undefined> {
    const list = await this.listBindings()
    const exactId = makeBindingId(kind, targetId, teamId)
    const exact = list.find((b) => b.id === exactId)
    if (exact) return exact
    if (kind === 'channel') {
      return list.find(
        (b) => b.kind === 'channel' && b.targetId === targetId.trim() && (!teamId || !b.teamId || b.teamId === teamId.trim())
      )
    }
    return undefined
  }

  async findBindingsByWorkspace(workspaceId: string): Promise<ConversationBinding[]> {
    const list = await this.listBindings()
    return list.filter((b) => b.mode === 'workspace' && b.workspaceId === workspaceId)
  }

  async updateBindingActiveTerminal(
    bindingId: string,
    terminalId: string | null
  ): Promise<ConversationBinding | undefined> {
    const list = await this.listBindings()
    const idx = list.findIndex((b) => b.id === bindingId)
    if (idx < 0) return undefined
    const updated: ConversationBinding = {
      ...list[idx],
      activeTerminalId: terminalId,
      updatedAt: Date.now()
    }
    list[idx] = updated
    await this.orca.storage.set(STORAGE_KEY_BINDINGS, toJsonValue(list))
    return updated
  }

  // ---------------------------------------------------------------------------
  // Bot Routes (tuitui.botRoutes.v1)
  // ---------------------------------------------------------------------------

  async listBotRoutes(): Promise<OrcaBotRouteMeta[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_BOT_ROUTES)
    if (!Array.isArray(raw)) return []
    const result: OrcaBotRouteMeta[] = []
    for (const item of raw) {
      const parsed = normalizeBotRoute(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async getBotRouteMeta(name: string): Promise<OrcaBotRouteMeta | undefined> {
    const target = name.trim().toLowerCase()
    const list = await this.listBotRoutes()
    return list.find((r) => r.name.toLowerCase() === target)
  }

  async upsertBotRouteMeta(
    meta: Omit<OrcaBotRouteMeta, 'updatedAt'> & { updatedAt?: number }
  ): Promise<OrcaBotRouteMeta[]> {
    const name = meta.name.trim()
    const list = await this.listBotRoutes()
    const record: OrcaBotRouteMeta = {
      name,
      ...(meta.description ? { description: meta.description.trim() } : {}),
      enabled: Boolean(meta.enabled),
      webhookPreview: meta.webhookPreview,
      updatedAt: meta.updatedAt ?? Date.now()
    }
    const idx = list.findIndex((r) => r.name.toLowerCase() === name.toLowerCase())
    if (idx >= 0) {
      list[idx] = record
    } else {
      list.push(record)
    }
    await this.orca.storage.set(STORAGE_KEY_BOT_ROUTES, toJsonValue(list))
    return list
  }

  async removeBotRouteMeta(name: string): Promise<OrcaBotRouteMeta[]> {
    const target = name.trim().toLowerCase()
    const list = await this.listBotRoutes()
    const next = list.filter((r) => r.name.toLowerCase() !== target)
    await this.orca.storage.set(STORAGE_KEY_BOT_ROUTES, toJsonValue(next))
    return next
  }

  // ---------------------------------------------------------------------------
  // Teams Threads (tuitui.teamsThreads.v1)
  // ---------------------------------------------------------------------------

  async listTeamsThreads(): Promise<TeamsThreadBinding[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_TEAMS_THREADS)
    if (!Array.isArray(raw)) return []
    const result: TeamsThreadBinding[] = []
    for (const item of raw) {
      const parsed = normalizeTeamsThread(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async upsertTeamsThread(
    input: Omit<TeamsThreadBinding, 'createdAt' | 'updatedAt'> & {
      createdAt?: number
      updatedAt?: number
    }
  ): Promise<TeamsThreadBinding> {
    const list = await this.listTeamsThreads()
    const now = Date.now()
    const idx = list.findIndex((t) => t.postId === input.postId)
    const existing = idx >= 0 ? list[idx] : undefined
    const record: TeamsThreadBinding = {
      postId: input.postId,
      teamId: input.teamId,
      channelId: input.channelId,
      bindingId: input.bindingId,
      workspaceId: input.workspaceId,
      terminalId: input.terminalId,
      ...(input.replyPostId ? { replyPostId: input.replyPostId } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      createdAt: input.createdAt ?? existing?.createdAt ?? now,
      updatedAt: input.updatedAt ?? now
    }

    if (idx >= 0) {
      list[idx] = record
    } else {
      list.push(record)
    }

    // Keep bounded
    if (list.length > DEFAULT_MAX_TEAMS_THREADS) {
      list.sort((a, b) => b.updatedAt - a.updatedAt)
      list.length = DEFAULT_MAX_TEAMS_THREADS
    }

    await this.orca.storage.set(STORAGE_KEY_TEAMS_THREADS, toJsonValue(list))
    return record
  }

  async findTeamsThread(postId: string): Promise<TeamsThreadBinding | undefined> {
    const list = await this.listTeamsThreads()
    return list.find((t) => t.postId === postId)
  }

  async findTeamsThreadByTerminal(terminalId: string): Promise<TeamsThreadBinding | undefined> {
    const list = await this.listTeamsThreads()
    return list.find((t) => t.terminalId === terminalId)
  }

  async pruneTeamsThreads(
    maxAgeMs = DEFAULT_TEAMS_THREAD_TTL_MS,
    maxEntries = DEFAULT_MAX_TEAMS_THREADS
  ): Promise<number> {
    const list = await this.listTeamsThreads()
    const cutoff = Date.now() - maxAgeMs
    const kept = list
      .filter((t) => t.updatedAt >= cutoff)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(0, maxEntries))
    const removed = list.length - kept.length
    if (removed > 0) {
      await this.orca.storage.set(STORAGE_KEY_TEAMS_THREADS, toJsonValue(kept))
    }
    return removed
  }

  // ---------------------------------------------------------------------------
  // Audit Logs (tuitui.auditLogs.v1)
  // ---------------------------------------------------------------------------

  onAuditLog(listener: (entry: AuditLogEntry) => void): () => void {
    this.auditListeners.add(listener)
    return () => {
      this.auditListeners.delete(listener)
    }
  }

  async listAuditLogs(): Promise<AuditLogEntry[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_AUDIT_LOGS)
    if (!Array.isArray(raw)) return []
    const result: AuditLogEntry[] = []
    for (const item of raw) {
      const parsed = normalizeAuditLog(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async clearAuditLogs(): Promise<void> {
    await this.orca.storage.set(STORAGE_KEY_AUDIT_LOGS, [])
  }

  async appendAuditLog(input: AuditLogInput): Promise<AuditLogEntry> {
    const secrets = this.getCachedDynamicSecrets()
    const safeMessage = truncateText(redactSecrets(input.message, secrets), 500, 'head').text
    const safeDetail =
      input.detail !== undefined
        ? truncateText(redactSecrets(input.detail, secrets), 1500, 'head').text
        : undefined

    const entry: AuditLogEntry = {
      id: input.id ?? `log_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: input.timestamp ?? Date.now(),
      level: input.level,
      category: input.category,
      message: safeMessage,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.terminalId ? { terminalId: input.terminalId } : {}),
      ...(safeDetail !== undefined ? { detail: safeDetail } : {})
    }

    const writeTask = this.auditWriteChain.then(async () => {
      const logs = await this.listAuditLogs()
      logs.push(entry)
      const trimmed = logs.length > MAX_AUDIT_LOGS ? logs.slice(logs.length - MAX_AUDIT_LOGS) : logs
      await this.orca.storage.set(STORAGE_KEY_AUDIT_LOGS, toJsonValue(trimmed))
    })
    // Ensure a failed write never permanently poisons the chain
    this.auditWriteChain = writeTask.catch(() => {})
    await writeTask

    for (const listener of this.auditListeners) {
      try {
        listener(entry)
      } catch {
        // Isolate listener failures
      }
    }

    return entry
  }

  // ---------------------------------------------------------------------------
  // In-memory Diagnostics Ring Buffers
  // ---------------------------------------------------------------------------

  recordWsTransition(
    from: ConnectionStatus,
    to: ConnectionStatus,
    reason?: string
  ): WsTransitionEntry {
    const secrets = this.getCachedDynamicSecrets()
    const entry: WsTransitionEntry = {
      timestamp: Date.now(),
      from,
      to,
      ...(reason
        ? { reason: truncateText(redactSecrets(reason, secrets), 300, 'head').text }
        : {})
    }
    this.wsTransitions.push(entry)
    if (this.wsTransitions.length > MAX_WS_TRANSITIONS) {
      this.wsTransitions.splice(0, this.wsTransitions.length - MAX_WS_TRANSITIONS)
    }
    return entry
  }

  getWsTransitions(): WsTransitionEntry[] {
    return this.wsTransitions.map((e) => ({ ...e }))
  }

  recordApiError(
    input: Omit<ApiErrorEntry, 'timestamp'> & { timestamp?: number }
  ): ApiErrorEntry {
    const secrets = this.getCachedDynamicSecrets()
    const entry: ApiErrorEntry = {
      timestamp: input.timestamp ?? Date.now(),
      operation: input.operation,
      ...(input.statusCode !== undefined ? { statusCode: input.statusCode } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
      message: truncateText(redactSecrets(input.message, secrets), 500, 'head').text
    }
    this.apiErrors.push(entry)
    if (this.apiErrors.length > MAX_API_ERRORS) {
      this.apiErrors.splice(0, this.apiErrors.length - MAX_API_ERRORS)
    }
    return entry
  }

  getApiErrors(): ApiErrorEntry[] {
    return this.apiErrors.map((e) => ({ ...e }))
  }

  /**
   * Builds a strictly redacted diagnostics bundle: zero secrets, zero message contents,
   * and zero usernames/accounts.
   */
  async buildDiagnosticsBundle(meta: DiagnosticsMetadata): Promise<DiagnosticsBundle> {
    const [settings, hasSecret, secrets, bindings, botRoutes, auditLogs] = await Promise.all([
      this.getSettings(),
      this.hasAppSecret(),
      this.getAllDynamicSecrets(),
      this.listBindings(),
      this.listBotRoutes(),
      this.listAuditLogs()
    ])

    const redactedBotProfile: BotProfile | null = meta.botProfile
      ? {
          appId: maskAppId(meta.botProfile.appId),
          ...(meta.botProfile.botId ? { botId: meta.botProfile.botId } : {}),
          ...(meta.botProfile.name ? { name: meta.botProfile.name } : {}),
          ...(meta.botProfile.nickname ? { nickname: meta.botProfile.nickname } : {}),
          fetchedAt: meta.botProfile.fetchedAt
        }
      : null

    const adminList = parseAccessList(settings.adminAccounts)
    const allowedAccountList = parseAccessList(settings.allowedAccounts)
    const allowedGroupList = parseAccessList(settings.allowedGroups)
    const allowedChannelList = parseAccessList(settings.allowedTeamsChannels)

    const piiTokens: string[] = [
      settings.appId,
      settings.defaultTargetId,
      meta.botProfile?.appId ?? '',
      meta.botProfile?.account ?? '',
      ...adminList,
      ...allowedAccountList,
      ...allowedGroupList,
      ...allowedChannelList,
      ...bindings.flatMap((b) => [b.targetId, b.teamId ?? '', b.label]),
      ...auditLogs.flatMap((log) => [log.actor ?? '', log.conversationId ?? ''])
    ].filter((t) => t.trim().length >= 2)

    const redactedMcp: McpServerStatus = {
      ...meta.mcpServer,
      ...(meta.mcpServer.lastError
        ? { lastError: redactDiagnosticsString(meta.mcpServer.lastError, secrets, piiTokens) }
        : {})
    }

    const redactedShortcuts: ShortcutSyncStatus = {
      ...meta.shortcutSync,
      ...(meta.shortcutSync.lastError
        ? { lastError: redactDiagnosticsString(meta.shortcutSync.lastError, secrets, piiTokens) }
        : {})
    }

    // Strip actor, conversationId, and free-form detail (may carry user content) and redact all PII/secrets
    const safeAuditLogs: AuditLogEntry[] = auditLogs.map((log) => ({
      id: log.id,
      timestamp: log.timestamp,
      level: log.level,
      category: log.category,
      message: redactDiagnosticsString(log.message, secrets, piiTokens),
      ...(log.workspaceId ? { workspaceId: log.workspaceId } : {}),
      ...(log.terminalId ? { terminalId: log.terminalId } : {})
    }))

    return {
      exportedAt: Date.now(),
      pluginVersion: meta.pluginVersion,
      connectionStatus: meta.connectionStatus,
      hasAppId: settings.appId.length > 0,
      hasAppSecret: hasSecret,
      apiBaseUrl: settings.apiBaseUrl,
      wsBaseUrl: settings.wsBaseUrl,
      botProfile: redactedBotProfile,
      accessMode: settings.accessMode,
      adminCount: adminList.length,
      allowedAccountCount: allowedAccountList.length,
      allowedGroupCount: allowedGroupList.length,
      allowedTeamsChannelCount: allowedChannelList.length,
      bindingCount: bindings.length,
      bindingsSummary: bindings.map((b) => ({
        id: redactBindingIdForDiagnostics(b),
        kind: b.kind,
        mode: b.mode,
        ...(b.workspaceId ? { workspaceId: b.workspaceId } : {}),
        ...(b.botName ? { botName: b.botName } : {}),
        notifyStates: [...b.notifyStates]
      })),
      botRouteCount: botRoutes.length,
      botRoutesSummary: botRoutes.map((r) => ({
        name: r.name,
        enabled: r.enabled,
        webhookPreview: r.webhookPreview.includes('****')
          ? r.webhookPreview
          : maskWebhookUrl(r.webhookPreview)
      })),
      mcpServer: redactedMcp,
      shortcutSync: redactedShortcuts,
      wsTransitions: this.wsTransitions.map((t) => ({
        ...t,
        ...(t.reason ? { reason: redactDiagnosticsString(t.reason, secrets, piiTokens) } : {})
      })),
      recentApiErrors: this.apiErrors.map((e) => ({
        ...e,
        message: redactDiagnosticsString(e.message, secrets, piiTokens)
      })),
      recentAuditLogs: safeAuditLogs
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeBinding(raw: unknown): ConversationBinding | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || typeof raw.targetId !== 'string') return null
  if (!VALID_CONVERSATION_KINDS.has(raw.kind as ConversationKind)) return null
  if (!VALID_ROUTE_MODES.has(raw.mode as RouteMode)) return null
  const notifyStates = Array.isArray(raw.notifyStates)
    ? raw.notifyStates.filter((s): s is NotifyState => VALID_NOTIFY_STATES.has(s as NotifyState))
    : (['blocked', 'waiting', 'done'] as NotifyState[])
  return {
    id: raw.id,
    kind: raw.kind as ConversationKind,
    targetId: raw.targetId,
    ...(typeof raw.teamId === 'string' && raw.teamId ? { teamId: raw.teamId } : {}),
    label: typeof raw.label === 'string' && raw.label ? raw.label : raw.targetId,
    mode: raw.mode as RouteMode,
    ...(typeof raw.workspaceId === 'string' && raw.workspaceId
      ? { workspaceId: raw.workspaceId }
      : {}),
    ...(typeof raw.workspaceName === 'string' && raw.workspaceName
      ? { workspaceName: raw.workspaceName }
      : {}),
    ...(typeof raw.defaultAgent === 'string' && raw.defaultAgent
      ? { defaultAgent: raw.defaultAgent }
      : {}),
    ...(typeof raw.activeTerminalId === 'string' || raw.activeTerminalId === null
      ? { activeTerminalId: raw.activeTerminalId }
      : {}),
    notifyStates,
    ...(typeof raw.botName === 'string' && raw.botName ? { botName: raw.botName } : {}),
    ...(typeof raw.autoReplyTeamsPost === 'boolean'
      ? { autoReplyTeamsPost: raw.autoReplyTeamsPost }
      : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

function normalizeBotRoute(raw: unknown): OrcaBotRouteMeta | null {
  if (!isRecord(raw)) return null
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null
  return {
    name: raw.name.trim(),
    ...(typeof raw.description === 'string' && raw.description
      ? { description: raw.description }
      : {}),
    enabled: Boolean(raw.enabled),
    webhookPreview: typeof raw.webhookPreview === 'string' ? raw.webhookPreview : '****',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

function normalizeTeamsThread(raw: unknown): TeamsThreadBinding | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.postId !== 'string' ||
    typeof raw.teamId !== 'string' ||
    typeof raw.channelId !== 'string' ||
    typeof raw.bindingId !== 'string' ||
    typeof raw.workspaceId !== 'string' ||
    typeof raw.terminalId !== 'string'
  ) {
    return null
  }
  return {
    postId: raw.postId,
    teamId: raw.teamId,
    channelId: raw.channelId,
    bindingId: raw.bindingId,
    workspaceId: raw.workspaceId,
    terminalId: raw.terminalId,
    ...(typeof raw.replyPostId === 'string' && raw.replyPostId
      ? { replyPostId: raw.replyPostId }
      : {}),
    ...(typeof raw.agent === 'string' && raw.agent ? { agent: raw.agent } : {}),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

const VALID_LOG_LEVELS = new Set<AuditLogLevel>(['info', 'warn', 'error'])
const VALID_LOG_CATEGORIES = new Set<AuditLogCategory>([
  'connection',
  'auth',
  'command',
  'card',
  'teams',
  'agent',
  'bot-bridge',
  'mcp',
  'system'
])

function normalizeAuditLog(raw: unknown): AuditLogEntry | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || typeof raw.message !== 'string') return null
  const level: AuditLogLevel = VALID_LOG_LEVELS.has(raw.level as AuditLogLevel)
    ? (raw.level as AuditLogLevel)
    : 'info'
  const category: AuditLogCategory = VALID_LOG_CATEGORIES.has(raw.category as AuditLogCategory)
    ? (raw.category as AuditLogCategory)
    : 'system'
  return {
    id: raw.id,
    timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
    level,
    category,
    message: raw.message,
    ...(typeof raw.actor === 'string' ? { actor: raw.actor } : {}),
    ...(typeof raw.conversationId === 'string' ? { conversationId: raw.conversationId } : {}),
    ...(typeof raw.workspaceId === 'string' ? { workspaceId: raw.workspaceId } : {}),
    ...(typeof raw.terminalId === 'string' ? { terminalId: raw.terminalId } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {})
  }
}
