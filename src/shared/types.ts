export const PLUGIN_VERSION = '0.2.9'

export type AccessMode = 'allowlist' | 'open'

export type GroupReplyMode = 'in-place' | 'owner-dm'

export interface PluginSettings {
  appId: string
  apiBaseUrl: string
  wsBaseUrl: string
  autoConnect: boolean
  defaultBotName: string
  accessMode: AccessMode
  adminAccounts: string
  allowedAccounts: string
  allowedGroups: string
  allowedTeamsChannels: string
  groupReplyMode: GroupReplyMode
  groupMemberChatIds: string
  groupMemberAllowlist: string
  allowOwnerInUnlistedGroups: boolean
  allowGroupManagement: boolean
  recentGroupContextLimit: number
  botRequestTimeoutSec: number
  enableAgentReport: boolean
  enableMcpServer: boolean
  mcpPort: number
  mcpAllowAnyTarget: boolean
}

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  appId: '',
  apiBaseUrl: 'https://app.tuitui.cn/robot',
  wsBaseUrl: 'wss://app.tuitui.cn/robot',
  autoConnect: true,
  defaultBotName: '',
  accessMode: 'allowlist',
  adminAccounts: '',
  allowedAccounts: '',
  allowedGroups: '',
  allowedTeamsChannels: '',
  groupReplyMode: 'in-place',
  groupMemberChatIds: '',
  groupMemberAllowlist: '',
  allowOwnerInUnlistedGroups: false,
  allowGroupManagement: false,
  recentGroupContextLimit: 10,
  botRequestTimeoutSec: 600,
  enableAgentReport: true,
  enableMcpServer: true,
  mcpPort: 19471,
  mcpAllowAnyTarget: false
}

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'

export interface BotProfile {
  appId: string
  botId?: string
  name?: string
  nickname?: string
  account?: string
  avatarUrl?: string
  description?: string
  fetchedAt: number
}

export type ConversationKind = 'direct' | 'group' | 'channel'

export interface ConversationBinding {
  /** Unique binding ID: `${kind}:${targetId}` (or `channel:${teamId}:${channelId}` for Teams channels). */
  id: string
  kind: ConversationKind
  /** Account ID for direct chats, group ID for groups, or channel ID for Teams channels. */
  targetId: string
  /** Teams team ID when kind === 'channel'. */
  teamId?: string
  /** Human-readable display label. */
  label: string
  /** Configured Orca Bot route name that handles this conversation. */
  botName: string
  /** Whether Teams channel posts automatically trigger the bound Orca Bot. */
  autoReplyTeamsPost?: boolean
  /** Last updated epoch milliseconds. */
  updatedAt: number
}

/**
 * Redacted metadata for an Orca Bot webhook route.
 * Never includes the raw webhook URL (stored encrypted in `orca.secrets` under `bot_webhook:<name>`).
 */
export interface OrcaBotRouteMeta {
  name: string
  description?: string
  enabled: boolean
  webhookPreview: string
  updatedAt: number
  /** Snapshot-computed: whether this route is currently the defaultBotName. */
  isDefault?: boolean
  /** Snapshot-computed: whether a non-empty webhook URL exists in secrets. */
  webhookConfigured?: boolean
  /** Snapshot-computed: whether the configured webhook URL failed HTTP(S) URL validation. */
  webhookInvalid?: boolean
  /** Snapshot-computed: ISO timestamp of the latest verified round-trip delivery for this app + route URL. */
  verifiedAt?: string
}

export interface RouteVerification {
  key: string
  verifiedAt: string
  botName?: string
}

export interface SelfCheckSnapshot {
  state: 'sent' | 'confirmed' | 'failed'
  targetAccount: string
  sentAt: number
  confirmedAt?: number
  latencyMs?: number
  error?: string
}

export interface DiscoveredTarget {
  /** Canonical ID: `group:<groupId>` or `channel:<teamId>:<channelId>`. */
  id: string
  kind: 'group' | 'channel'
  targetId: string
  teamId?: string
  name?: string
  firstSeenAt: number
  lastSeenAt: number
  mentions: number
  adminMentioned?: boolean
}

export interface DirectoryUserItem {
  account: string
  name?: string
  dept?: string
}

export interface RobotGroupItem {
  groupId: string
  name: string
  inAllowlist: boolean
}

export interface GroupMemberItem {
  account: string
  name: string
  role: string
  dept: string[]
  isBot: boolean
}

export interface AllowedTargetSummary {
  /** Canonical target identifier used in groupMemberChatIds / groupMemberAllowlist (groupId or teamId:channelId / channelId). */
  id: string
  kind: 'group' | 'channel'
  targetId: string
  teamId?: string
  name?: string
  allowAllMembers: boolean
  allowedMemberCount: number
  allowedMembers: string[]
}

export interface ReplyHandleBinding {
  conversationKey: string
  visibility: 'owner-dm'
  sourceKind: 'group' | 'channel'
  sourceTargetId: string
  sourceTeamId?: string
  sourceParentPostId?: string
  sourceChatName?: string
  ownerAccount: string
  pairingRevision: string
  targetBot: string
  updatedAt: number
}

export interface ConversationContextState {
  /** Canonical conversation ID: `direct:<account>` or `group:<groupId>`. */
  id: string
  kind: 'direct' | 'group'
  targetId: string
  /** Epoch milliseconds when the user cleared this conversation's context. */
  clearedAt: number
  /** Optional message ID anchor (confirmation reply or /clear command message) for incremental history lower bound. */
  clearMsgId?: string
  /** True until the next eligible admin/operator message successfully dispatches with `[CONTEXT_RESET]`. */
  resetNoticePending: boolean
  updatedAt: number
}

export interface PairingState {
  active: boolean
  code?: string
  expiresAt?: number
}

export type AuditLogLevel = 'info' | 'warn' | 'error'

export type AuditLogCategory =
  | 'connection'
  | 'auth'
  | 'command'
  | 'card'
  | 'teams'
  | 'bot-bridge'
  | 'mcp'
  | 'system'

export interface AuditLogEntry {
  id: string
  timestamp: number
  level: AuditLogLevel
  category: AuditLogCategory
  message: string
  actor?: string
  conversationId?: string
  detail?: string
}

export interface WsTransitionEntry {
  timestamp: number
  from: ConnectionStatus
  to: ConnectionStatus
  reason?: string
}

export interface ApiErrorEntry {
  timestamp: number
  operation: string
  statusCode?: number
  code?: string
  message: string
}

export interface McpServerStatus {
  enabled: boolean
  running: boolean
  url: string
  port: number
  allowAnyTarget: boolean
  toolCount?: number
  startedAt?: number
  lastError?: string
}

export interface ShortcutSyncStatus {
  synced: boolean
  count: number
  lastSyncedAt?: number
  lastError?: string
}

export interface DiagnosticsBundle {
  exportedAt: number
  pluginVersion: string
  connectionStatus: ConnectionStatus
  hasAppId: boolean
  hasAppSecret: boolean
  apiBaseUrl: string
  wsBaseUrl: string
  botProfile: BotProfile | null
  accessMode: AccessMode
  groupReplyMode: GroupReplyMode
  allowOwnerInUnlistedGroups: boolean
  allowGroupManagement: boolean
  adminCount: number
  allowedAccountCount: number
  allowedGroupCount: number
  allowedTeamsChannelCount: number
  groupMemberChatCount: number
  groupMemberAllowlistGroupCount: number
  discoveredTargetCount: number
  verifiedRouteCount: number
  persistedConversationCount: number
  replyHandleCount: number
  bindingCount: number
  bindingsSummary: {
    id: string
    kind: ConversationKind
    botName: string
  }[]
  botRouteCount: number
  botRoutesSummary: {
    name: string
    enabled: boolean
    webhookPreview: string
    verified?: boolean
  }[]
  mcpServer: McpServerStatus
  shortcutSync: ShortcutSyncStatus
  wsTransitions: WsTransitionEntry[]
  recentApiErrors: ApiErrorEntry[]
  recentAuditLogs: AuditLogEntry[]
}

export interface PluginStateSnapshot {
  connectionStatus: ConnectionStatus
  lastError?: string
  connectedAt?: number
  hasAppSecret: boolean
  botProfile: BotProfile | null
  settings: PluginSettings
  adminAccountsResolved: string[]
  adminUsersResolved: DirectoryUserItem[]
  allowedAccountsResolved: DirectoryUserItem[]
  pairing: PairingState
  bindings: ConversationBinding[]
  botRoutes: OrcaBotRouteMeta[]
  pendingBridgeCount: number
  selfCheck?: SelfCheckSnapshot
  mcpLastSeenAt?: number
  discoveredTargets: DiscoveredTarget[]
  allowedTargets: AllowedTargetSummary[]
  mcpServer: McpServerStatus
  shortcutSync: ShortcutSyncStatus
  auditLogs: AuditLogEntry[]
}

export type AccessRole = 'admin' | 'operator' | 'group_member' | 'denied'

export interface AccessDecision {
  allowed: boolean
  role: AccessRole
  reason?: string
  rateLimited?: boolean
  unlistedGroup?: boolean
}

export type InteractiveCardActionType = 'bot_choice' | 'bind_bot' | 'self_check' | 'group_approve'

export interface InteractiveCardActionPayload {
  /** Action discriminator. */
  a: InteractiveCardActionType
  /** Bridge request, question, or self-check probe ID. */
  rid?: string
  /** Selected option value for bot_choice. */
  opt?: string
  /** Opaque conversation key for bot_choice. */
  ck?: string
  /** Target Orca Bot route name for bind_bot. */
  bot?: string
  /** Optional fallback text. */
  txt?: string
}
