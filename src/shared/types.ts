export type AccessMode = 'allowlist' | 'open'

export type DefaultAgentKind =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'antigravity'
  | 'opencode'
  | 'cursor'
  | 'kimi'
  | 'qwen-code'

export type DefaultTargetType = 'none' | 'account' | 'group'

export interface PluginSettings {
  appId: string
  apiBaseUrl: string
  wsBaseUrl: string
  autoConnect: boolean
  accessMode: AccessMode
  adminAccounts: string
  allowedAccounts: string
  allowedGroups: string
  allowedTeamsChannels: string
  defaultAgent: DefaultAgentKind
  defaultTargetType: DefaultTargetType
  defaultTargetId: string
  notifyOnBlocked: boolean
  notifyOnDone: boolean
  notifyOnWorkspace: boolean
  enableAgentReport: boolean
  recentGroupContextLimit: number
  botRequestTimeoutSec: number
  enableMcpServer: boolean
  mcpPort: number
  mcpAllowAnyTarget: boolean
}

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  appId: '',
  apiBaseUrl: 'https://app.tuitui.cn/robot',
  wsBaseUrl: 'wss://app.tuitui.cn/robot',
  autoConnect: true,
  accessMode: 'allowlist',
  adminAccounts: '',
  allowedAccounts: '',
  allowedGroups: '',
  allowedTeamsChannels: '',
  defaultAgent: 'claude',
  defaultTargetType: 'none',
  defaultTargetId: '',
  notifyOnBlocked: true,
  notifyOnDone: true,
  notifyOnWorkspace: false,
  enableAgentReport: true,
  recentGroupContextLimit: 10,
  botRequestTimeoutSec: 600,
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

export type RouteMode = 'workspace' | 'orca-bot'

export type NotifyState = 'blocked' | 'waiting' | 'done'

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
  /** Routing mode: direct Orca Workspace control or Orca Bot webhook bridge. */
  mode: RouteMode
  /** Bound Orca workspace ID when mode === 'workspace'. */
  workspaceId?: string
  /** Cached Orca workspace display name when mode === 'workspace'. */
  workspaceName?: string
  /** Per-binding default CLI agent override (falls back to PluginSettings.defaultAgent). */
  defaultAgent?: string
  /** Last active terminal ID associated with this conversation. */
  activeTerminalId?: string | null
  /** Agent states that trigger push notifications to this conversation. */
  notifyStates: NotifyState[]
  /** Configured Orca Bot route name when mode === 'orca-bot'. */
  botName?: string
  /** Whether Teams channel posts automatically create/route agent threads. */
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
  | 'agent'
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
  workspaceId?: string
  terminalId?: string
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

export interface WorkspaceSummary {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  project?: string | null
  projectId?: string | null
  branch: string | null
  hostId: string | null
  statusState?: 'working' | 'permission' | 'done' | 'active' | 'inactive'
  terminalCount?: number
  unread?: boolean
  lastActivityAt?: number | null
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

export type SetupChecklistStatus = 'done' | 'pending' | 'warning' | 'error'

export interface SetupChecklistItem {
  id: string
  title: string
  status: SetupChecklistStatus
  detail: string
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
  adminCount: number
  allowedAccountCount: number
  allowedGroupCount: number
  allowedTeamsChannelCount: number
  bindingCount: number
  bindingsSummary: {
    id: string
    kind: ConversationKind
    mode: RouteMode
    workspaceId?: string
    botName?: string
    notifyStates: NotifyState[]
  }[]
  botRouteCount: number
  botRoutesSummary: {
    name: string
    enabled: boolean
    webhookPreview: string
  }[]
  mcpServer: McpServerStatus
  shortcutSync: ShortcutSyncStatus
  wsTransitions: WsTransitionEntry[]
  recentApiErrors: ApiErrorEntry[]
  recentAuditLogs: AuditLogEntry[]
}

export interface FocusedWorkspaceSnapshot {
  workspaceId?: string
  displayName: string
  branch: string
  terminalCount: number
}

export interface PluginStateSnapshot {
  connectionStatus: ConnectionStatus
  lastError?: string
  connectedAt?: number
  hasAppSecret: boolean
  botProfile: BotProfile | null
  settings: PluginSettings
  adminAccountsResolved: string[]
  pairing: PairingState
  bindings: ConversationBinding[]
  botRoutes: OrcaBotRouteMeta[]
  mcpServer: McpServerStatus
  shortcutSync: ShortcutSyncStatus
  checklist: SetupChecklistItem[]
  auditLogs: AuditLogEntry[]
  focusedWorkspace: FocusedWorkspaceSnapshot | null
}

export type AccessRole = 'admin' | 'operator' | 'denied'

export interface AccessDecision {
  allowed: boolean
  role: AccessRole
  reason?: string
  rateLimited?: boolean
}

export interface ActiveRunContext {
  runId: string
  sessionKey: string
  terminalId: string
  workspaceId: string
  bindingId: string
  conversationKind: ConversationKind
  targetId: string
  teamId?: string
  /** Root post ID when triggered by a reply inside a Teams channel thread. */
  parentPostId?: string
  sourceMessageId: string
  replyPostId?: string
  agent?: string
  senderAccount?: string
  startedAt: number
  lastReportedAt?: number
  stepCount: number
}

export interface TeamsThreadBinding {
  postId: string
  teamId: string
  channelId: string
  bindingId: string
  workspaceId: string
  terminalId: string
  replyPostId?: string
  agent?: string
  createdAt: number
  updatedAt: number
}

export type InteractiveCardActionType =
  | 'reply'
  | 'reply_input'
  | 'read'
  | 'select_term'
  | 'bind_ws'
  | 'resume_session'
  | 'toggle_auto'
  | 'bot_choice'

export interface InteractiveCardActionPayload {
  /** Action discriminator. */
  a: InteractiveCardActionType
  /** Target terminal ID. */
  t?: string
  /** Preset text to send (e.g. 'y' or 'n'). */
  txt?: string
  /** Pending message ID for multi-terminal selection. */
  mid?: string
  /** Target workspace ID. */
  ws?: string
  /** Agent name. */
  ag?: string
  /** Session ID to resume. */
  sid?: string
  /** Automation ID. */
  aid?: string
  /** Desired enabled flag for automation toggle. */
  en?: boolean
  /** Bridge request or question ID. */
  rid?: string
  /** Selected option value for bot_choice. */
  opt?: string
  /** Opaque conversation key for bot_choice. */
  ck?: string
}
