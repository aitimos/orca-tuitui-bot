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
  type ConversationContextState,
  type ConversationKind,
  type DiagnosticsBundle,
  type DiscoveredTarget,
  type GroupReplyMode,
  type McpServerStatus,
  type OrcaBotRouteMeta,
  type PluginSettings,
  type ReplyHandleBinding,
  type RouteVerification,
  type ShortcutSyncStatus,
  type WsTransitionEntry
} from '../shared/types.js'
import {
  effectiveGroupMemberAllowlist,
  effectiveGroupMemberChatIds,
  parseAccessList,
  parseGroupMemberAllowlist
} from './access-control.js'
import { canonicalChannelTargetKey } from './helpers.js'
import { maskAppId, REDACTED, redactSecrets, truncateText } from './redact.js'

export const STORAGE_KEY_BINDINGS = 'tuitui.bindings.v1'
export const STORAGE_KEY_BOT_ROUTES = 'tuitui.botRoutes.v1'
export const STORAGE_KEY_AUDIT_LOGS = 'tuitui.auditLogs.v1'
export const STORAGE_KEY_CONVERSATIONS = 'tuitui.conversations.v1'
export const STORAGE_KEY_REPLY_HANDLES = 'tuitui.replyHandles.v1'
export const STORAGE_KEY_CONTEXT_STATES = 'tuitui.contextStates.v1'
export const STORAGE_KEY_ROUTE_VERIFIED = 'tuitui.routeVerified.v1'
export const STORAGE_KEY_DISCOVERED_TARGETS = 'tuitui.discoveredTargets.v1'
export const STORAGE_KEY_SETUP = 'tuitui.setup.v1'
export const STORAGE_KEY_DIRECTORY_CACHE = 'tuitui.directoryCache.v1'

export const MAX_DIRECTORY_CACHE_PER_BUCKET = 200

export const SECRET_KEY_APP_SECRET = 'app_secret'
export const SECRET_KEY_BOT_WEBHOOK_PREFIX = 'bot_webhook:'

export const MAX_AUDIT_LOGS = 100
export const MAX_WS_TRANSITIONS = 20
export const MAX_API_ERRORS = 20
export const MAX_PERSISTED_CONVERSATIONS = 500
export const MAX_PERSISTED_REPLY_HANDLES = 500
export const MAX_CONTEXT_STATES = 500
export const MAX_ROUTE_VERIFICATIONS = 64
export const MAX_DISCOVERED_TARGETS = 30
export const DISCOVERY_MIN_INTERVAL_MS = 60_000

const VALID_ACCESS_MODES = new Set<AccessMode>(['allowlist', 'open'])
const VALID_GROUP_REPLY_MODES = new Set<GroupReplyMode>(['in-place', 'owner-dm'])
const VALID_CONVERSATION_KINDS = new Set<ConversationKind>(['direct', 'group', 'channel'])

export type ConfigStoreOrcaDeps = Pick<
  OrcaWorkerApi,
  'settings' | 'secrets' | 'storage' | 'host' | 'log'
>

export type AuditLogInput = Omit<AuditLogEntry, 'id' | 'timestamp'> & {
  id?: string
  timestamp?: number
}

export interface PersistedConversationRef {
  conversationKey: string
  kind: ConversationKind
  targetId: string
  teamId?: string
  parentPostId?: string
  chatName: string
  botName: string
  appScope: string
  updatedAt: number
}

export interface SetupMetaState {
  mcpLastSeenAt?: number
}

export interface DirectoryNameCache {
  /** Lowercased account -> display name */
  users: Record<string, string>
  /** groupId -> group name */
  groups: Record<string, string>
  /** channelId or teamId:channelId -> channel/team display name */
  channels: Record<string, string>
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

export function makeDiscoveredTargetId(
  kind: 'group' | 'channel',
  targetId: string,
  teamId?: string
): string {
  if (kind === 'channel') {
    const cleanTeam = teamId?.trim() ?? ''
    return cleanTeam ? `channel:${cleanTeam}:${targetId.trim()}` : `channel:${targetId.trim()}`
  }
  return `group:${targetId.trim()}`
}

export function botWebhookSecretKey(botName: string): string {
  return `${SECRET_KEY_BOT_WEBHOOK_PREFIX}${botName.trim()}`
}

export function appendAllowlistEntry(raw: string, entry: string): string {
  const cleanEntry = entry.trim()
  if (!cleanEntry) return raw
  const list = parseAccessList(raw)
  if (list.some((item) => item === cleanEntry)) {
    return list.join('\n')
  }
  return [...list, cleanEntry].join('\n')
}

export function removeAllowlistEntry(raw: string, entry: string): string {
  const cleanEntry = entry.trim()
  const list = parseAccessList(raw)
  return list.filter((item) => item !== cleanEntry).join('\n')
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

function sanitizeEndpointForDiagnostics(
  rawUrl: string,
  secrets: readonly string[],
  piiTokens: readonly string[]
): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    // Preserve only protocol + host (with optional port) + path, stripping query tokens,
    // fragments, and embedded basic-auth credentials, then redact any path-embedded secrets.
    return redactDiagnosticsString(
      `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
      secrets,
      piiTokens
    )
  } catch {
    return redactDiagnosticsString(trimmed, secrets, piiTokens)
  }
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
  private readonly lastDiscoveryAt = new Map<string, number>()
  private readonly storageQueues = new Map<string, Promise<void>>()

  constructor(orca: ConfigStoreOrcaDeps) {
    this.orca = orca
  }

  /**
   * Serializes read-modify-write mutations per storage key so concurrent updates
   * never overwrite each other.
   */
  private runSerialized<T>(storageKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.storageQueues.get(storageKey) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined
    )
    this.storageQueues.set(storageKey, settled)
    return next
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

    const groupReplyModeRaw = readString(
      raw,
      'groupReplyMode',
      DEFAULT_PLUGIN_SETTINGS.groupReplyMode
    )
    const groupReplyMode: GroupReplyMode = VALID_GROUP_REPLY_MODES.has(
      groupReplyModeRaw as GroupReplyMode
    )
      ? (groupReplyModeRaw as GroupReplyMode)
      : DEFAULT_PLUGIN_SETTINGS.groupReplyMode

    return {
      appId: readString(raw, 'appId', DEFAULT_PLUGIN_SETTINGS.appId).trim(),
      apiBaseUrl:
        readString(raw, 'apiBaseUrl', DEFAULT_PLUGIN_SETTINGS.apiBaseUrl).trim() ||
        DEFAULT_PLUGIN_SETTINGS.apiBaseUrl,
      wsBaseUrl:
        readString(raw, 'wsBaseUrl', DEFAULT_PLUGIN_SETTINGS.wsBaseUrl).trim() ||
        DEFAULT_PLUGIN_SETTINGS.wsBaseUrl,
      autoConnect: readBoolean(raw, 'autoConnect', DEFAULT_PLUGIN_SETTINGS.autoConnect),
      defaultBotName: readString(raw, 'defaultBotName', DEFAULT_PLUGIN_SETTINGS.defaultBotName).trim(),
      accessMode,
      adminAccounts: readString(raw, 'adminAccounts', DEFAULT_PLUGIN_SETTINGS.adminAccounts),
      allowedAccounts: readString(raw, 'allowedAccounts', DEFAULT_PLUGIN_SETTINGS.allowedAccounts),
      allowedGroups: readString(raw, 'allowedGroups', DEFAULT_PLUGIN_SETTINGS.allowedGroups),
      allowedTeamsChannels: readString(
        raw,
        'allowedTeamsChannels',
        DEFAULT_PLUGIN_SETTINGS.allowedTeamsChannels
      ),
      groupReplyMode,
      groupMemberChatIds: readString(
        raw,
        'groupMemberChatIds',
        DEFAULT_PLUGIN_SETTINGS.groupMemberChatIds
      ),
      groupMemberAllowlist: readString(
        raw,
        'groupMemberAllowlist',
        DEFAULT_PLUGIN_SETTINGS.groupMemberAllowlist
      ),
      allowOwnerInUnlistedGroups: readBoolean(
        raw,
        'allowOwnerInUnlistedGroups',
        DEFAULT_PLUGIN_SETTINGS.allowOwnerInUnlistedGroups
      ),
      allowGroupManagement: readBoolean(
        raw,
        'allowGroupManagement',
        DEFAULT_PLUGIN_SETTINGS.allowGroupManagement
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
      enableAgentReport: readBoolean(
        raw,
        'enableAgentReport',
        DEFAULT_PLUGIN_SETTINGS.enableAgentReport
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
    return this.runSerialized(STORAGE_KEY_BINDINGS, async () => {
      const canonicalId = makeBindingId(input.kind, input.targetId, input.teamId)
      const previousId = input.id?.trim()
      const now = Date.now()
      const record: ConversationBinding = {
        id: canonicalId,
        kind: input.kind,
        targetId: input.targetId.trim(),
        ...(input.teamId ? { teamId: input.teamId.trim() } : {}),
        label: input.label.trim() || input.targetId.trim(),
        botName: input.botName.trim(),
        ...(input.autoReplyTeamsPost !== undefined
          ? { autoReplyTeamsPost: input.autoReplyTeamsPost }
          : {}),
        updatedAt: now
      }

      const list = await this.listBindings()
      // Remove any stale record matched by previousId (when editing target) or canonicalId
      const filtered = list.filter((b) => {
        if (b.id === canonicalId) return false
        if (previousId && previousId !== canonicalId && b.id === previousId) return false
        return true
      })
      filtered.push(record)
      await this.orca.storage.set(STORAGE_KEY_BINDINGS, toJsonValue(filtered))
      return filtered
    })
  }

  async removeBinding(id: string): Promise<ConversationBinding[]> {
    return this.runSerialized(STORAGE_KEY_BINDINGS, async () => {
      const list = await this.listBindings()
      const next = list.filter((b) => b.id !== id)
      await this.orca.storage.set(STORAGE_KEY_BINDINGS, toJsonValue(next))
      return next
    })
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
    const cleanTarget = targetId.trim()
    const cleanTeam = teamId?.trim()
    const list = await this.listBindings()
    const exactId = makeBindingId(kind, cleanTarget, cleanTeam)
    const exact = list.find(
      (b) =>
        b.id === exactId &&
        b.kind === kind &&
        b.targetId === cleanTarget &&
        (!cleanTeam || !b.teamId || b.teamId === cleanTeam)
    )
    if (exact) return exact
    if (kind === 'channel') {
      return list.find(
        (b) =>
          b.kind === 'channel' &&
          b.targetId === cleanTarget &&
          (!cleanTeam || !b.teamId || b.teamId === cleanTeam)
      )
    }
    return list.find((b) => b.kind === kind && b.targetId === cleanTarget)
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
    return this.runSerialized(STORAGE_KEY_BOT_ROUTES, async () => {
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
    })
  }

  async removeBotRouteMeta(name: string): Promise<OrcaBotRouteMeta[]> {
    return this.runSerialized(STORAGE_KEY_BOT_ROUTES, async () => {
      const target = name.trim().toLowerCase()
      const list = await this.listBotRoutes()
      const next = list.filter((r) => r.name.toLowerCase() !== target)
      await this.orca.storage.set(STORAGE_KEY_BOT_ROUTES, toJsonValue(next))
      return next
    })
  }

  /**
   * Resolves the effective Orca Bot route name for a conversation:
   * 1) Enabled explicit conversation binding
   * 2) Enabled `settings.defaultBotName`
   * 3) The sole enabled route when exactly one route is enabled
   */
  async resolveDefaultBotName(
    boundBotName: string | undefined,
    settings: Pick<PluginSettings, 'defaultBotName'>
  ): Promise<string | null> {
    if (boundBotName?.trim()) {
      const route = await this.getBotRouteMeta(boundBotName)
      if (route?.enabled) return route.name
    }
    if (settings.defaultBotName.trim()) {
      const route = await this.getBotRouteMeta(settings.defaultBotName)
      if (route?.enabled) return route.name
    }
    const routes = await this.listBotRoutes()
    const enabled = routes.filter((r) => r.enabled)
    return enabled.length === 1 ? enabled[0].name : null
  }

  // ---------------------------------------------------------------------------
  // Persisted Conversations & Private Reply Handles
  // ---------------------------------------------------------------------------

  async listPersistedConversations(): Promise<PersistedConversationRef[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_CONVERSATIONS)
    if (!Array.isArray(raw)) return []
    const result: PersistedConversationRef[] = []
    for (const item of raw) {
      const parsed = normalizePersistedConversation(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async savePersistedConversations(items: readonly PersistedConversationRef[]): Promise<void> {
    const sorted = [...items]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_CONVERSATIONS)
    await this.orca.storage.set(STORAGE_KEY_CONVERSATIONS, toJsonValue(sorted))
  }

  async listReplyHandles(): Promise<ReplyHandleBinding[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_REPLY_HANDLES)
    if (!Array.isArray(raw)) return []
    const result: ReplyHandleBinding[] = []
    for (const item of raw) {
      const parsed = normalizeReplyHandle(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async saveReplyHandles(items: readonly ReplyHandleBinding[]): Promise<void> {
    const sorted = [...items]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_REPLY_HANDLES)
    await this.orca.storage.set(STORAGE_KEY_REPLY_HANDLES, toJsonValue(sorted))
  }

  // ---------------------------------------------------------------------------
  // Conversation Context Reset Watermarks (tuitui.contextStates.v1)
  // ---------------------------------------------------------------------------

  async listContextStates(): Promise<ConversationContextState[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_CONTEXT_STATES)
    if (!Array.isArray(raw)) return []
    const result: ConversationContextState[] = []
    for (const item of raw) {
      const parsed = normalizeContextState(item)
      if (parsed) result.push(parsed)
    }
    return result
  }

  async getContextState(
    kind: 'direct' | 'group',
    targetId: string
  ): Promise<ConversationContextState | undefined> {
    const cleanTarget = targetId.trim()
    if (!cleanTarget) return undefined
    const id = makeBindingId(kind, cleanTarget)
    const list = await this.listContextStates()
    return list.find((item) => item.id === id)
  }

  async saveContextReset(input: {
    kind: 'direct' | 'group'
    targetId: string
    clearedAt: number
    clearMsgId?: string
  }): Promise<ConversationContextState> {
    return this.runSerialized(STORAGE_KEY_CONTEXT_STATES, async () => {
      const cleanTarget = input.targetId.trim()
      const id = makeBindingId(input.kind, cleanTarget)
      const now = Date.now()
      const clearedAt =
        Number.isFinite(input.clearedAt) && input.clearedAt > 0 ? input.clearedAt : now
      const clearMsgId = input.clearMsgId?.trim() || undefined
      const record: ConversationContextState = {
        id,
        kind: input.kind,
        targetId: cleanTarget,
        clearedAt,
        ...(clearMsgId ? { clearMsgId } : {}),
        resetNoticePending: true,
        updatedAt: now
      }

      const list = await this.listContextStates()
      const next = [record, ...list.filter((item) => item.id !== id)]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_CONTEXT_STATES)
      await this.orca.storage.set(STORAGE_KEY_CONTEXT_STATES, toJsonValue(next))
      return record
    })
  }

  async consumeContextResetNotice(
    kind: 'direct' | 'group',
    targetId: string,
    expectedClearedAt?: number
  ): Promise<boolean> {
    return this.runSerialized(STORAGE_KEY_CONTEXT_STATES, async () => {
      const cleanTarget = targetId.trim()
      if (!cleanTarget) return false
      const id = makeBindingId(kind, cleanTarget)
      const list = await this.listContextStates()
      const existing = list.find((item) => item.id === id)
      if (!existing || !existing.resetNoticePending) {
        return false
      }
      if (expectedClearedAt !== undefined && existing.clearedAt !== expectedClearedAt) {
        return false
      }

      const updated: ConversationContextState = {
        ...existing,
        resetNoticePending: false,
        updatedAt: Date.now()
      }
      const next = [updated, ...list.filter((item) => item.id !== id)]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_CONTEXT_STATES)
      await this.orca.storage.set(STORAGE_KEY_CONTEXT_STATES, toJsonValue(next))
      return true
    })
  }

  // ---------------------------------------------------------------------------
  // Route Verifications (tuitui.routeVerified.v1)
  // ---------------------------------------------------------------------------

  async listRouteVerifications(): Promise<RouteVerification[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_ROUTE_VERIFIED)
    if (!Array.isArray(raw)) return []
    const result: RouteVerification[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      if (typeof rec.key === 'string' && typeof rec.verifiedAt === 'string') {
        result.push({
          key: rec.key,
          verifiedAt: rec.verifiedAt,
          ...(typeof rec.botName === 'string' ? { botName: rec.botName } : {})
        })
      }
    }
    return result
  }

  async recordRouteVerification(key: string, botName?: string): Promise<RouteVerification[]> {
    return this.runSerialized(STORAGE_KEY_ROUTE_VERIFIED, async () => {
      const cleanKey = key.trim()
      if (!cleanKey) return this.listRouteVerifications()
      const list = await this.listRouteVerifications()
      const nowIso = new Date().toISOString()
      const next: RouteVerification[] = [
        { key: cleanKey, verifiedAt: nowIso, ...(botName ? { botName } : {}) },
        ...list.filter((item) => item.key !== cleanKey)
      ].slice(0, MAX_ROUTE_VERIFICATIONS)
      await this.orca.storage.set(STORAGE_KEY_ROUTE_VERIFIED, toJsonValue(next))
      return next
    })
  }

  // ---------------------------------------------------------------------------
  // Discovered Groups & Teams Channels (tuitui.discoveredTargets.v1)
  // ---------------------------------------------------------------------------

  async listDiscoveredTargets(): Promise<DiscoveredTarget[]> {
    const raw = await this.orca.storage.get(STORAGE_KEY_DISCOVERED_TARGETS)
    if (!Array.isArray(raw)) return []
    const result: DiscoveredTarget[] = []
    for (const item of raw) {
      const parsed = normalizeDiscoveredTarget(item)
      if (parsed) result.push(parsed)
    }
    return result.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  }

  /**
   * Records a non-allowlisted group or Teams channel where `@bot` was seen.
   * Stores ONLY metadata (never message content or sender identities) with a 60s dedupe window.
   */
  async recordDiscoveredTarget(input: {
    kind: 'group' | 'channel'
    targetId: string
    teamId?: string
    name?: string
    adminMentioned?: boolean
    now?: number
  }): Promise<DiscoveredTarget[]> {
    return this.runSerialized(STORAGE_KEY_DISCOVERED_TARGETS, async () => {
      const cleanTarget = input.targetId.trim()
      const cleanTeam = input.teamId?.trim() || undefined
      if (!cleanTarget) return this.listDiscoveredTargets()

      const id = makeDiscoveredTargetId(input.kind, cleanTarget, cleanTeam)
      const now = input.now ?? Date.now()
      const prevSeen = this.lastDiscoveryAt.get(id)
      if (prevSeen !== undefined && now - prevSeen < DISCOVERY_MIN_INTERVAL_MS) {
        return this.listDiscoveredTargets()
      }
      this.lastDiscoveryAt.set(id, now)

      const list = await this.listDiscoveredTargets()
      const existing = list.find((item) => item.id === id)
      const safeName = input.name?.trim()
        ? truncateText(input.name.trim(), 120, 'head').text
        : existing?.name

      const updated: DiscoveredTarget = {
        id,
        kind: input.kind,
        targetId: cleanTarget,
        ...(cleanTeam ? { teamId: cleanTeam } : {}),
        ...(safeName ? { name: safeName } : {}),
        firstSeenAt: existing?.firstSeenAt ?? now,
        lastSeenAt: now,
        mentions: (existing?.mentions ?? 0) + 1,
        ...(existing?.adminMentioned || input.adminMentioned ? { adminMentioned: true } : {})
      }

      const next = [updated, ...list.filter((item) => item.id !== id)]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, MAX_DISCOVERED_TARGETS)
      await this.orca.storage.set(STORAGE_KEY_DISCOVERED_TARGETS, toJsonValue(next))
      return next
    })
  }

  async removeDiscoveredTarget(id: string): Promise<DiscoveredTarget[]> {
    return this.runSerialized(STORAGE_KEY_DISCOVERED_TARGETS, async () => {
      const cleanId = id.trim()
      this.lastDiscoveryAt.delete(cleanId)
      const list = await this.listDiscoveredTargets()
      const next = list.filter((item) => item.id !== cleanId)
      await this.orca.storage.set(STORAGE_KEY_DISCOVERED_TARGETS, toJsonValue(next))
      return next
    })
  }

  // ---------------------------------------------------------------------------
  // Setup Meta (tuitui.setup.v1)
  // ---------------------------------------------------------------------------

  async getSetupMeta(): Promise<SetupMetaState> {
    const raw = await this.orca.storage.get(STORAGE_KEY_SETUP)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const rec = raw as Record<string, unknown>
    return {
      ...(typeof rec.mcpLastSeenAt === 'number' && Number.isFinite(rec.mcpLastSeenAt)
        ? { mcpLastSeenAt: rec.mcpLastSeenAt }
        : {})
    }
  }

  async updateSetupMeta(patch: Partial<SetupMetaState>): Promise<SetupMetaState> {
    return this.runSerialized(STORAGE_KEY_SETUP, async () => {
      const current = await this.getSetupMeta()
      const next: SetupMetaState = {
        ...current,
        ...patch
      }
      await this.orca.storage.set(STORAGE_KEY_SETUP, toJsonValue(next))
      return next
    })
  }

  // ---------------------------------------------------------------------------
  // Directory Name Cache (tuitui.directoryCache.v1)
  // ---------------------------------------------------------------------------

  async getDirectoryCache(): Promise<DirectoryNameCache> {
    const raw = await this.orca.storage.get(STORAGE_KEY_DIRECTORY_CACHE)
    if (!isPlainObject(raw)) {
      return { users: {}, groups: {}, channels: {} }
    }
    const readMap = (bucket: unknown): Record<string, string> => {
      if (!isPlainObject(bucket)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(bucket)) {
        if (typeof v === 'string' && k.trim() && v.trim()) {
          out[k.trim()] = v.trim()
        }
      }
      return out
    }
    return {
      users: readMap(raw.users),
      groups: readMap(raw.groups),
      channels: readMap(raw.channels)
    }
  }

  async rememberDirectoryNames(patch: {
    users?: Record<string, string>
    groups?: Record<string, string>
    channels?: Record<string, string>
  }): Promise<DirectoryNameCache> {
    return this.runSerialized(STORAGE_KEY_DIRECTORY_CACHE, async () => {
      const current = await this.getDirectoryCache()
      let changed = false

      const mergeBucket = (
        target: Record<string, string>,
        entries: Record<string, string> | undefined,
        lowercaseKey: boolean
      ): Record<string, string> => {
        if (!entries) return target
        const next = { ...target }
        for (const [rawKey, rawVal] of Object.entries(entries)) {
          const key = lowercaseKey ? rawKey.trim().toLowerCase() : rawKey.trim()
          const val = truncateText(rawVal.trim(), 120, 'head').text
          if (!key || !val) continue
          if (next[key] !== val) {
            next[key] = val
            changed = true
          }
        }
        const keys = Object.keys(next)
        if (keys.length > MAX_DIRECTORY_CACHE_PER_BUCKET) {
          const trimmed: Record<string, string> = {}
          for (const k of keys.slice(keys.length - MAX_DIRECTORY_CACHE_PER_BUCKET)) {
            trimmed[k] = next[k]
          }
          return trimmed
        }
        return next
      }

      const updated: DirectoryNameCache = {
        users: mergeBucket(current.users, patch.users, true),
        groups: mergeBucket(current.groups, patch.groups, false),
        channels: mergeBucket(current.channels, patch.channels, false)
      }

      if (changed) {
        await this.orca.storage.set(STORAGE_KEY_DIRECTORY_CACHE, toJsonValue(updated))
      }
      return updated
    })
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
    await this.runSerialized(STORAGE_KEY_AUDIT_LOGS, async () => {
      await this.orca.storage.set(STORAGE_KEY_AUDIT_LOGS, [])
    })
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
      ...(safeDetail !== undefined ? { detail: safeDetail } : {})
    }

    await this.runSerialized(STORAGE_KEY_AUDIT_LOGS, async () => {
      const logs = await this.listAuditLogs()
      logs.push(entry)
      const trimmed = logs.length > MAX_AUDIT_LOGS ? logs.slice(logs.length - MAX_AUDIT_LOGS) : logs
      await this.orca.storage.set(STORAGE_KEY_AUDIT_LOGS, toJsonValue(trimmed))
    })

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
   * and zero raw group/channel/user identifiers.
   */
  async buildDiagnosticsBundle(meta: DiagnosticsMetadata): Promise<DiagnosticsBundle> {
    const [
      settings,
      hasSecret,
      secrets,
      bindings,
      botRoutes,
      auditLogs,
      discoveredTargets,
      verifications,
      conversations,
      replyHandles,
      directoryCache
    ] = await Promise.all([
      this.getSettings(),
      this.hasAppSecret(),
      this.getAllDynamicSecrets(),
      this.listBindings(),
      this.listBotRoutes(),
      this.listAuditLogs(),
      this.listDiscoveredTargets(),
      this.listRouteVerifications(),
      this.listPersistedConversations(),
      this.listReplyHandles(),
      this.getDirectoryCache()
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
    const memberChats = effectiveGroupMemberChatIds(settings)
    const memberAllowlistRaw = parseGroupMemberAllowlist(settings.groupMemberAllowlist)
    const memberAllowlistEffective = effectiveGroupMemberAllowlist(settings)

    const piiTokens: string[] = [
      settings.appId,
      meta.botProfile?.appId ?? '',
      meta.botProfile?.account ?? '',
      ...adminList,
      ...allowedAccountList,
      ...allowedGroupList,
      ...allowedChannelList,
      ...parseAccessList(settings.groupMemberChatIds),
      ...Object.keys(memberAllowlistRaw),
      ...Object.values(memberAllowlistRaw).flat(),
      ...discoveredTargets.flatMap((d) => [d.targetId, d.teamId ?? '', d.name ?? '']),
      ...Object.keys(directoryCache.users),
      ...Object.values(directoryCache.users),
      ...Object.keys(directoryCache.groups),
      ...Object.values(directoryCache.groups),
      ...Object.keys(directoryCache.channels),
      ...Object.values(directoryCache.channels),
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

    const safeAuditLogs: AuditLogEntry[] = auditLogs.map((log) => ({
      id: log.id,
      timestamp: log.timestamp,
      level: log.level,
      category: log.category,
      message: redactDiagnosticsString(log.message, secrets, piiTokens)
    }))

    const safeWsTransitions: WsTransitionEntry[] = this.wsTransitions.map((entry) => ({
      timestamp: entry.timestamp,
      from: entry.from,
      to: entry.to,
      ...(entry.reason
        ? { reason: redactDiagnosticsString(entry.reason, secrets, piiTokens) }
        : {})
    }))

    const safeApiErrors: ApiErrorEntry[] = this.apiErrors.map((entry) => ({
      timestamp: entry.timestamp,
      operation: entry.operation,
      ...(entry.statusCode !== undefined ? { statusCode: entry.statusCode } : {}),
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      message: redactDiagnosticsString(entry.message, secrets, piiTokens)
    }))

    return {
      exportedAt: Date.now(),
      pluginVersion: meta.pluginVersion,
      connectionStatus: meta.connectionStatus,
      hasAppId: settings.appId.length > 0,
      hasAppSecret: hasSecret,
      apiBaseUrl: sanitizeEndpointForDiagnostics(settings.apiBaseUrl, secrets, piiTokens),
      wsBaseUrl: sanitizeEndpointForDiagnostics(settings.wsBaseUrl, secrets, piiTokens),
      botProfile: redactedBotProfile,
      accessMode: settings.accessMode,
      groupReplyMode: settings.groupReplyMode,
      allowOwnerInUnlistedGroups: settings.allowOwnerInUnlistedGroups,
      allowGroupManagement: settings.allowGroupManagement,
      adminCount: adminList.length,
      allowedAccountCount: allowedAccountList.length,
      allowedGroupCount: allowedGroupList.length,
      allowedTeamsChannelCount: allowedChannelList.length,
      groupMemberChatCount: memberChats.length,
      groupMemberAllowlistGroupCount: Object.keys(memberAllowlistEffective).length,
      discoveredTargetCount: discoveredTargets.length,
      verifiedRouteCount: verifications.length,
      persistedConversationCount: conversations.length,
      replyHandleCount: replyHandles.length,
      bindingCount: bindings.length,
      bindingsSummary: bindings.map((b) => ({
        id: redactBindingIdForDiagnostics(b),
        kind: b.kind,
        botName: b.botName
      })),
      botRouteCount: botRoutes.length,
      botRoutesSummary: botRoutes.map((r) => ({
        name: r.name,
        enabled: r.enabled,
        webhookPreview: r.webhookPreview
      })),
      mcpServer: redactedMcp,
      shortcutSync: redactedShortcuts,
      wsTransitions: safeWsTransitions,
      recentApiErrors: safeApiErrors,
      recentAuditLogs: safeAuditLogs
    }
  }
}

// -----------------------------------------------------------------------------
// Storage Normalizers
// -----------------------------------------------------------------------------

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function normalizeBinding(raw: unknown): ConversationBinding | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || typeof raw.targetId !== 'string') return null
  if (!VALID_CONVERSATION_KINDS.has(raw.kind as ConversationKind)) return null
  const botName = typeof raw.botName === 'string' ? raw.botName.trim() : ''
  if (!botName) return null

  return {
    id: raw.id,
    kind: raw.kind as ConversationKind,
    targetId: raw.targetId,
    ...(typeof raw.teamId === 'string' && raw.teamId ? { teamId: raw.teamId } : {}),
    label: typeof raw.label === 'string' && raw.label ? raw.label : raw.targetId,
    botName,
    ...(typeof raw.autoReplyTeamsPost === 'boolean'
      ? { autoReplyTeamsPost: raw.autoReplyTeamsPost }
      : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

function normalizeBotRoute(raw: unknown): OrcaBotRouteMeta | null {
  if (!isPlainObject(raw)) return null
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

function normalizePersistedConversation(raw: unknown): PersistedConversationRef | null {
  if (!isPlainObject(raw)) return null
  if (
    typeof raw.conversationKey !== 'string' ||
    typeof raw.targetId !== 'string' ||
    typeof raw.botName !== 'string' ||
    typeof raw.appScope !== 'string' ||
    !VALID_CONVERSATION_KINDS.has(raw.kind as ConversationKind)
  ) {
    return null
  }
  return {
    conversationKey: raw.conversationKey,
    kind: raw.kind as ConversationKind,
    targetId: raw.targetId,
    ...(typeof raw.teamId === 'string' && raw.teamId ? { teamId: raw.teamId } : {}),
    ...(typeof raw.parentPostId === 'string' && raw.parentPostId
      ? { parentPostId: raw.parentPostId }
      : {}),
    chatName: typeof raw.chatName === 'string' ? raw.chatName : (raw.kind as ConversationKind),
    botName: raw.botName,
    appScope: raw.appScope,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

function normalizeReplyHandle(raw: unknown): ReplyHandleBinding | null {
  if (!isPlainObject(raw)) return null
  if (
    typeof raw.conversationKey !== 'string' ||
    raw.visibility !== 'owner-dm' ||
    (raw.sourceKind !== 'group' && raw.sourceKind !== 'channel') ||
    typeof raw.sourceTargetId !== 'string' ||
    typeof raw.ownerAccount !== 'string' ||
    typeof raw.pairingRevision !== 'string' ||
    typeof raw.targetBot !== 'string'
  ) {
    return null
  }
  return {
    conversationKey: raw.conversationKey,
    visibility: 'owner-dm',
    sourceKind: raw.sourceKind,
    sourceTargetId: raw.sourceTargetId,
    ...(typeof raw.sourceTeamId === 'string' && raw.sourceTeamId
      ? { sourceTeamId: raw.sourceTeamId }
      : {}),
    ...(typeof raw.sourceParentPostId === 'string' && raw.sourceParentPostId
      ? { sourceParentPostId: raw.sourceParentPostId }
      : {}),
    ...(typeof raw.sourceChatName === 'string' && raw.sourceChatName
      ? { sourceChatName: raw.sourceChatName }
      : {}),
    ownerAccount: raw.ownerAccount,
    pairingRevision: raw.pairingRevision,
    targetBot: raw.targetBot,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }
}

function normalizeContextState(raw: unknown): ConversationContextState | null {
  if (!isPlainObject(raw)) return null
  if (
    typeof raw.id !== 'string' ||
    !raw.id.trim() ||
    (raw.kind !== 'direct' && raw.kind !== 'group') ||
    typeof raw.targetId !== 'string' ||
    !raw.targetId.trim() ||
    typeof raw.clearedAt !== 'number' ||
    !Number.isFinite(raw.clearedAt) ||
    raw.clearedAt <= 0
  ) {
    return null
  }
  return {
    id: raw.id.trim(),
    kind: raw.kind,
    targetId: raw.targetId.trim(),
    clearedAt: raw.clearedAt,
    ...(typeof raw.clearMsgId === 'string' && raw.clearMsgId.trim()
      ? { clearMsgId: raw.clearMsgId.trim() }
      : {}),
    resetNoticePending: Boolean(raw.resetNoticePending),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : raw.clearedAt
  }
}

function normalizeDiscoveredTarget(raw: unknown): DiscoveredTarget | null {
  if (!isPlainObject(raw)) return null
  if (
    typeof raw.id !== 'string' ||
    (raw.kind !== 'group' && raw.kind !== 'channel') ||
    typeof raw.targetId !== 'string'
  ) {
    return null
  }
  return {
    id: raw.id,
    kind: raw.kind,
    targetId: raw.targetId,
    ...(typeof raw.teamId === 'string' && raw.teamId ? { teamId: raw.teamId } : {}),
    ...(typeof raw.name === 'string' && raw.name ? { name: raw.name } : {}),
    firstSeenAt: typeof raw.firstSeenAt === 'number' ? raw.firstSeenAt : Date.now(),
    lastSeenAt: typeof raw.lastSeenAt === 'number' ? raw.lastSeenAt : Date.now(),
    mentions: typeof raw.mentions === 'number' && raw.mentions > 0 ? Math.trunc(raw.mentions) : 1,
    ...(raw.adminMentioned === true ? { adminMentioned: true } : {})
  }
}

function normalizeAuditLog(raw: unknown): AuditLogEntry | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || typeof raw.message !== 'string') return null
  const level: AuditLogLevel =
    raw.level === 'warn' || raw.level === 'error' ? raw.level : 'info'
  const category = (typeof raw.category === 'string'
    ? raw.category
    : 'system') as AuditLogCategory

  return {
    id: raw.id,
    timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
    level,
    category,
    message: raw.message,
    ...(typeof raw.actor === 'string' ? { actor: raw.actor } : {}),
    ...(typeof raw.conversationId === 'string' ? { conversationId: raw.conversationId } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {})
  }
}

export { canonicalChannelTargetKey }
