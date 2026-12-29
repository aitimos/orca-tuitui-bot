import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  files,
  Heading,
  host,
  IconButton,
  Input,
  KeyValue,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  update,
  type KeyValueItem,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone
} from 'orca'
import type {} from './shared/protocol'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AuditLogEntry,
  type ConnectionStatus,
  type ConversationBinding,
  type ConversationKind,
  type NotifyState,
  type OrcaBotRouteMeta,
  type PluginStateSnapshot,
  type RouteMode,
  type SetupChecklistStatus,
  type WorkspaceSummary
} from './shared/types'

type FeedbackBanner = {
  tab: 'overview' | 'credentials' | 'bindings' | 'diagnostics'
  tone: Tone
  title: string
  message: string
}

type SecretsProtectionStatus = 'os-keyring' | 'unavailable' | 'unknown'

const MANUAL_OPTION = '__manual__'
const DEFAULT_API_BASE_URL = DEFAULT_PLUGIN_SETTINGS.apiBaseUrl
const DEFAULT_WS_BASE_URL = DEFAULT_PLUGIN_SETTINGS.wsBaseUrl
const DEFAULT_MCP_URL = `http://127.0.0.1:${DEFAULT_PLUGIN_SETTINGS.mcpPort}/mcp`
const MAX_AUDIT_LOGS = 200

const AGENT_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'claude', label: 'Claude Code (claude)' },
  { value: 'codex', label: 'Codex (codex)' },
  { value: 'gemini', label: 'Gemini CLI (gemini)' },
  { value: 'antigravity', label: 'Antigravity (antigravity)' },
  { value: 'opencode', label: 'OpenCode (opencode)' },
  { value: 'cursor', label: 'Cursor Agent (cursor)' },
  { value: 'kimi', label: 'Kimi (kimi)' },
  { value: 'qwen-code', label: 'Qwen Code (qwen-code)' }
]

const KIND_OPTIONS: readonly { value: ConversationKind; label: string }[] = [
  { value: 'direct', label: '私聊 (direct)' },
  { value: 'group', label: '群聊 (group)' },
  { value: 'channel', label: 'Teams 频道 (channel)' }
]

const ROUTE_MODE_OPTIONS: readonly { value: RouteMode; label: string }[] = [
  { value: 'workspace', label: 'Orca 工作区 (workspace)' },
  { value: 'orca-bot', label: 'Orca Bot 桥接 (orca-bot)' }
]

const TEST_TARGET_OPTIONS: readonly { value: 'account' | 'group'; label: string }[] = [
  { value: 'account', label: '私聊账号 (account)' },
  { value: 'group', label: '群聊 (group)' }
]

const BINDING_COLUMNS: readonly TableColumn[] = [
  { key: 'kind', label: '类型', width: 'xs' },
  { key: 'labelTarget', label: '标签 / 目标 ID', minWidth: 'sm' },
  { key: 'mode', label: '模式', width: 'sm' },
  { key: 'target', label: '目标', minWidth: 'sm' },
  { key: 'notifyStates', label: '通知状态', width: 'sm', hideBelow: 'sm' }
]

const AUDIT_LOG_COLUMNS: readonly TableColumn[] = [
  { key: 'time', label: '时间', width: 'sm' },
  { key: 'level', label: '级别', width: 'xs' },
  { key: 'category', label: '分类', width: 'sm', hideBelow: 'sm' },
  { key: 'summary', label: '摘要', minWidth: 'md' }
]

// Core state atoms
const stateAtom = atom<PluginStateSnapshot | null>(null)
const workspacesAtom = atom<WorkspaceSummary[]>([])
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const errorBannerAtom = atom<string | null>(null)
const feedbackAtom = atom<FeedbackBanner | null>(null)
const secretsProtectionAtom = atom<SecretsProtectionStatus>('unknown')
const activeTabAtom = atom<string>('overview')

// Tab 2: Credentials & Test Message form atoms
const credAppIdAtom = atom<string>('')
const credAppSecretAtom = atom<string>('')
const credApiBaseUrlAtom = atom<string>(DEFAULT_API_BASE_URL)
const credWsBaseUrlAtom = atom<string>(DEFAULT_WS_BASE_URL)
const credDirtyAtom = atom<boolean>(false)

const testTargetTypeAtom = atom<'account' | 'group'>('account')
const testTargetIdAtom = atom<string>('')
const testMessageTextAtom = atom<string>('')

// Tab 3: Bindings form atoms
const selectedBindingKeysAtom = atom<string[]>([])
const bindingEditIdAtom = atom<string | null>(null)
const bindingKindAtom = atom<ConversationKind>('direct')
const bindingTargetIdAtom = atom<string>('')
const bindingTeamIdAtom = atom<string>('')
const bindingLabelAtom = atom<string>('')
const bindingModeAtom = atom<RouteMode>('workspace')
const bindingWorkspaceIdAtom = atom<string>('')
const bindingWorkspaceManualAtom = atom<string>('')
const bindingDefaultAgentAtom = atom<string>('claude')
const bindingBotNameAtom = atom<string>('')
const bindingBotNameManualAtom = atom<string>('')
const bindingNotifyBlockedAtom = atom<boolean>(true)
const bindingNotifyDoneAtom = atom<boolean>(true)
const bindingAutoReplyTeamsPostAtom = atom<boolean>(true)

// Tab 3: Orca Bot Webhook Routes form atoms
const botRouteNameAtom = atom<string>('')
const botRouteWebhookUrlAtom = atom<string>('')
const botRouteDescriptionAtom = atom<string>('')
const botRouteEnabledAtom = atom<boolean>(true)
const botRouteEditingAtom = atom<boolean>(false)

// Tab 4: Diagnostics export atoms
const diagnosticsJsonAtom = atom<string>('')
const diagnosticsExportedAtAtom = atom<number | null>(null)

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return '操作失败，请查看审计日志'
}

function maskAppId(appId?: string): string {
  const trimmed = (appId ?? '').trim()
  if (!trimmed) return '未配置'
  if (trimmed.length <= 4) return '****'
  const underscoreIdx = trimmed.indexOf('_')
  if (underscoreIdx > 0 && underscoreIdx <= 8 && trimmed.length - underscoreIdx - 1 > 4) {
    return `${trimmed.slice(0, underscoreIdx + 1)}****${trimmed.slice(-4)}`
  }
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`
}

function formatClock(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '-'
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatDateTime(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '-'
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function getConnectionBadge(status: ConnectionStatus): { label: string; tone: Tone } {
  switch (status) {
    case 'connected':
      return { label: '已连接', tone: 'success' }
    case 'connecting':
      return { label: '连接中', tone: 'warning' }
    case 'reconnecting':
      return { label: '重连中', tone: 'warning' }
    case 'error':
      return { label: '连接异常', tone: 'danger' }
    case 'disconnected':
    default:
      return { label: '未连接', tone: 'neutral' }
  }
}

function getChecklistBadge(status: SetupChecklistStatus): { label: string; tone: Tone } {
  switch (status) {
    case 'done':
      return { label: '已就绪', tone: 'success' }
    case 'warning':
      return { label: '需注意', tone: 'warning' }
    case 'error':
      return { label: '异常', tone: 'danger' }
    case 'pending':
    default:
      return { label: '待完成', tone: 'neutral' }
  }
}

function getKindLabel(kind: ConversationKind): string {
  switch (kind) {
    case 'direct':
      return '私聊'
    case 'group':
      return '群聊'
    case 'channel':
      return '频道'
  }
}

function formatNotifyStates(states: readonly NotifyState[]): string {
  if (!states.length) return '关闭'
  const labels: string[] = []
  if (states.includes('blocked') || states.includes('waiting')) labels.push('阻塞/等待')
  if (states.includes('done')) labels.push('完成')
  return labels.length ? labels.join(', ') : states.join(', ')
}

function syncCredentialsFromState(snapshot: PluginStateSnapshot, force = false): void {
  if (!force && read(credDirtyAtom)) return
  set(credAppIdAtom, snapshot.settings.appId || '')
  set(credApiBaseUrlAtom, snapshot.settings.apiBaseUrl || DEFAULT_API_BASE_URL)
  set(credWsBaseUrlAtom, snapshot.settings.wsBaseUrl || DEFAULT_WS_BASE_URL)
  if (force) {
    set(credDirtyAtom, false)
  }
}

function applyStateSnapshot(snapshot: PluginStateSnapshot): void {
  set(stateAtom, snapshot)
  syncCredentialsFromState(snapshot, false)

  const existingIds = new Set(snapshot.bindings.map((b) => b.id))
  const currentSelected = read(selectedBindingKeysAtom)
  const pruned = currentSelected.filter((id) => existingIds.has(id))
  if (pruned.length !== currentSelected.length) {
    set(selectedBindingKeysAtom, pruned)
  }
}

function appendAuditLog(entry: AuditLogEntry): void {
  update(stateAtom, (prev) => {
    if (!prev) return prev
    const filtered = prev.auditLogs.filter((item) => item.id !== entry.id)
    const nextLogs = [entry, ...filtered].slice(0, MAX_AUDIT_LOGS)
    return { ...prev, auditLogs: nextLogs }
  })
}

async function fetchWorkspaces(signal?: AbortSignal): Promise<void> {
  const list = await plugin.request('tuitui.listWorkspaces', undefined, signal ? { signal } : undefined)
  if (signal?.aborted) return
  set(workspacesAtom, list)

  const currentWs = read(bindingWorkspaceIdAtom)
  if (!currentWs && list.length > 0) {
    set(bindingWorkspaceIdAtom, list[0].id)
  }
}

async function refreshAll(signal?: AbortSignal): Promise<void> {
  set(loadingAtom, true)
  const errors: string[] = []

  const [stateRes, wsRes, secRes] = await Promise.allSettled([
    plugin.request('tuitui.getState', undefined, signal ? { signal } : undefined),
    plugin.request('tuitui.listWorkspaces', undefined, signal ? { signal } : undefined),
    host.has('secrets.protection')
      ? host.call('secrets.protection', undefined, signal ? { signal } : undefined)
      : Promise.resolve(null)
  ])

  if (signal?.aborted) return

  if (stateRes.status === 'fulfilled') {
    applyStateSnapshot(stateRes.value)
  } else {
    errors.push(`获取插件状态失败：${getErrorMessage(stateRes.reason)}`)
  }

  if (wsRes.status === 'fulfilled') {
    set(workspacesAtom, wsRes.value)
    if (!read(bindingWorkspaceIdAtom) && wsRes.value.length > 0) {
      set(bindingWorkspaceIdAtom, wsRes.value[0].id)
    }
  } else {
    errors.push(`获取工作区列表失败：${getErrorMessage(wsRes.reason)}`)
  }

  if (secRes.status === 'fulfilled' && secRes.value) {
    set(secretsProtectionAtom, secRes.value.status)
  } else if (secRes.status === 'rejected') {
    set(secretsProtectionAtom, 'unknown')
  }

  set(errorBannerAtom, errors.length > 0 ? errors.join('；') : null)
  set(loadingAtom, false)
}

async function runAction(
  actionName: string,
  tab: FeedbackBanner['tab'],
  fn: () => Promise<{ tone: Tone; title: string; message: string } | void>
): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, actionName)
  try {
    const result = await fn()
    if (result) {
      set(feedbackAtom, { tab, ...result })
    }
  } catch (err) {
    set(feedbackAtom, {
      tab,
      tone: 'danger',
      title: '操作失败',
      message: getErrorMessage(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

function resetBindingForm(): void {
  const workspaces = read(workspacesAtom)
  const state = read(stateAtom)
  set(bindingEditIdAtom, null)
  set(bindingKindAtom, 'direct')
  set(bindingTargetIdAtom, '')
  set(bindingTeamIdAtom, '')
  set(bindingLabelAtom, '')
  set(bindingModeAtom, 'workspace')
  set(bindingWorkspaceIdAtom, workspaces[0]?.id ?? MANUAL_OPTION)
  set(bindingWorkspaceManualAtom, '')
  set(bindingDefaultAgentAtom, state?.settings.defaultAgent || 'claude')
  set(bindingBotNameAtom, state?.botRoutes[0]?.name ?? MANUAL_OPTION)
  set(bindingBotNameManualAtom, '')
  set(bindingNotifyBlockedAtom, true)
  set(bindingNotifyDoneAtom, true)
  set(bindingAutoReplyTeamsPostAtom, true)
}

function loadBindingIntoForm(bindingId: string): void {
  const state = read(stateAtom)
  const workspaces = read(workspacesAtom)
  const binding = state?.bindings.find((item) => item.id === bindingId)
  if (!binding) return

  set(bindingEditIdAtom, binding.id)
  set(bindingKindAtom, binding.kind)
  set(bindingTargetIdAtom, binding.targetId)
  set(bindingTeamIdAtom, binding.teamId ?? '')
  set(bindingLabelAtom, binding.label)
  set(bindingModeAtom, binding.mode)

  if (binding.workspaceId) {
    const matched = workspaces.some((ws) => ws.id === binding.workspaceId)
    if (matched) {
      set(bindingWorkspaceIdAtom, binding.workspaceId)
      set(bindingWorkspaceManualAtom, '')
    } else {
      set(bindingWorkspaceIdAtom, MANUAL_OPTION)
      set(bindingWorkspaceManualAtom, binding.workspaceId)
    }
  } else {
    set(bindingWorkspaceIdAtom, workspaces[0]?.id ?? MANUAL_OPTION)
    set(bindingWorkspaceManualAtom, '')
  }

  set(bindingDefaultAgentAtom, binding.defaultAgent || state?.settings.defaultAgent || 'claude')

  if (binding.botName) {
    const matchedBot = state?.botRoutes.some((r) => r.name === binding.botName) ?? false
    if (matchedBot) {
      set(bindingBotNameAtom, binding.botName)
      set(bindingBotNameManualAtom, '')
    } else {
      set(bindingBotNameAtom, MANUAL_OPTION)
      set(bindingBotNameManualAtom, binding.botName)
    }
  } else {
    set(bindingBotNameAtom, state?.botRoutes[0]?.name ?? MANUAL_OPTION)
    set(bindingBotNameManualAtom, '')
  }

  set(
    bindingNotifyBlockedAtom,
    binding.notifyStates.includes('blocked') || binding.notifyStates.includes('waiting')
  )
  set(bindingNotifyDoneAtom, binding.notifyStates.includes('done'))
  set(bindingAutoReplyTeamsPostAtom, binding.autoReplyTeamsPost ?? true)
}

function resetBotRouteForm(): void {
  set(botRouteNameAtom, '')
  set(botRouteWebhookUrlAtom, '')
  set(botRouteDescriptionAtom, '')
  set(botRouteEnabledAtom, true)
  set(botRouteEditingAtom, false)
}

function loadBotRouteIntoForm(route: OrcaBotRouteMeta): void {
  set(botRouteNameAtom, route.name)
  set(botRouteWebhookUrlAtom, '')
  set(botRouteDescriptionAtom, route.description ?? '')
  set(botRouteEnabledAtom, route.enabled)
  set(botRouteEditingAtom, true)
}

// Event handlers
function handleRefresh(): void {
  void refreshAll()
}

function handleConnect(): void {
  void runAction('connect', 'overview', async () => {
    const next = await plugin.request('tuitui.connect')
    applyStateSnapshot(next)
    return {
      tone: next.connectionStatus === 'connected' ? 'success' : 'warning',
      title: next.connectionStatus === 'connected' ? '已连接推推' : '已发起连接',
      message: next.lastError
        ? `当前状态：${getConnectionBadge(next.connectionStatus).label}（${next.lastError}）`
        : `当前状态：${getConnectionBadge(next.connectionStatus).label}`
    }
  })
}

function handleDisconnect(): void {
  void runAction('disconnect', 'overview', async () => {
    const next = await plugin.request('tuitui.disconnect')
    applyStateSnapshot(next)
    return {
      tone: 'neutral',
      title: '已断开连接',
      message: '已主动关闭与推推的长连接。'
    }
  })
}

function handleSyncShortcuts(): void {
  void runAction('syncShortcuts', 'overview', async () => {
    const res = await plugin.request('tuitui.syncShortcuts')
    const latest = await plugin.request('tuitui.getState').catch(() => null)
    if (latest) applyStateSnapshot(latest)
    if (!res.ok) {
      return {
        tone: 'danger',
        title: '快捷指令同步失败',
        message: res.error || '未能同步快捷指令到推推机器人'
      }
    }
    return {
      tone: 'success',
      title: '快捷指令已同步',
      message: `已成功同步 ${res.count} 条快捷指令。`
    }
  })
}

function handlePushCurrentSummary(): void {
  void runAction('pushCurrentSummary', 'overview', async () => {
    const res = await plugin.request('tuitui.pushCurrentSummary')
    if (!res.ok) {
      return {
        tone: 'danger',
        title: '推送工作区摘要失败',
        message: res.error || '当前无可用聚焦工作区或目标绑定'
      }
    }
    return {
      tone: 'success',
      title: '摘要已推送',
      message: `已向 ${res.sentTo} 个推推目标推送当前工作区摘要。`
    }
  })
}

function handleSaveCredentials(): void {
  void runAction('saveCredentials', 'credentials', async () => {
    const appId = read(credAppIdAtom).trim()
    const appSecret = read(credAppSecretAtom).trim()
    const apiBaseUrl = read(credApiBaseUrlAtom).trim() || DEFAULT_API_BASE_URL
    const wsBaseUrl = read(credWsBaseUrlAtom).trim() || DEFAULT_WS_BASE_URL

    if (!appId) {
      return {
        tone: 'warning',
        title: '请填写 App ID',
        message: 'App ID 不能为空。'
      }
    }

    const next = await plugin.request('tuitui.saveCredentials', {
      appId,
      ...(appSecret ? { appSecret } : {}),
      apiBaseUrl,
      wsBaseUrl
    })
    applyStateSnapshot(next)
    syncCredentialsFromState(next, true)
    set(credAppSecretAtom, '')
    return {
      tone: 'success',
      title: '凭据已保存',
      message: appSecret
        ? 'AppID、接口地址及加密 AppSecret 已更新。'
        : 'AppID 与接口地址已更新（保留原有加密 AppSecret）。'
    }
  })
}

function handleTestConnection(): void {
  void runAction('testConnection', 'credentials', async () => {
    const res = await plugin.request('tuitui.testConnection')
    const latest = await plugin.request('tuitui.getState').catch(() => null)
    if (latest) applyStateSnapshot(latest)
    if (!res.ok) {
      return {
        tone: 'danger',
        title: '连接测试失败',
        message: res.error || '无法通过当前凭据访问推推 API'
      }
    }
    const botLabel =
      res.bot?.name || res.bot?.nickname || res.bot?.account || res.bot?.appId || '推推机器人'
    return {
      tone: 'success',
      title: '连接测试通过',
      message: `已成功验证机器人：${botLabel}`
    }
  })
}

function handleGeneratePairCode(): void {
  void runAction('generatePairCode', 'credentials', async () => {
    const pairing = await plugin.request('tuitui.generatePairCode')
    update(stateAtom, (prev) => (prev ? { ...prev, pairing } : prev))
    return {
      tone: 'success',
      title: '已生成 6 位认主码',
      message: pairing.code
        ? `请在推推私聊机器人发送：/pair ${pairing.code}`
        : '认主码已生成。'
    }
  })
}

function handleClearPairCode(): void {
  void runAction('clearPairCode', 'credentials', async () => {
    const pairing = await plugin.request('tuitui.clearPairCode')
    update(stateAtom, (prev) => (prev ? { ...prev, pairing } : prev))
    return {
      tone: 'neutral',
      title: '已撤销认主码',
      message: '当前一次性认主码已失效。'
    }
  })
}

function handleSendTestMessage(): void {
  void runAction('sendTestMessage', 'credentials', async () => {
    const targetType = read(testTargetTypeAtom)
    const targetId = read(testTargetIdAtom).trim()
    const text = read(testMessageTextAtom).trim()
    if (!targetId) {
      return {
        tone: 'warning',
        title: '请填写目标 ID',
        message: '请输入接收测试消息的账号 ID 或群组 ID。'
      }
    }
    const res = await plugin.request('tuitui.sendTestMessage', {
      targetType,
      targetId,
      ...(text ? { text } : {})
    })
    if (!res.ok) {
      return {
        tone: 'danger',
        title: '测试消息发送失败',
        message: res.error || '请检查连接状态与目标 ID 是否正确'
      }
    }
    return {
      tone: 'success',
      title: '测试消息已发送',
      message: `已向 ${targetType === 'group' ? '群聊' : '账号'} ${targetId} 发送测试消息。`
    }
  })
}

function handleSaveBinding(): void {
  void runAction('upsertBinding', 'bindings', async () => {
    const kind = read(bindingKindAtom)
    const targetId = read(bindingTargetIdAtom).trim()
    const teamId = read(bindingTeamIdAtom).trim()
    const label = read(bindingLabelAtom).trim()
    const mode = read(bindingModeAtom)
    const editId = read(bindingEditIdAtom)
    const workspaces = read(workspacesAtom)
    const botRoutes = read(stateAtom)?.botRoutes ?? []

    if (!targetId) {
      return {
        tone: 'warning',
        title: '请填写目标 ID',
        message: '会话目标 ID（account / group_id / channel_id）不能为空。'
      }
    }
    if (kind === 'channel' && !teamId) {
      return {
        tone: 'warning',
        title: '请填写 Team ID',
        message: '绑定 Teams 频道时必须提供 teamId。'
      }
    }

    const notifyStates: NotifyState[] = []
    if (read(bindingNotifyBlockedAtom)) {
      notifyStates.push('blocked', 'waiting')
    }
    if (read(bindingNotifyDoneAtom)) {
      notifyStates.push('done')
    }

    let workspaceId: string | undefined
    let workspaceName: string | undefined
    let defaultAgent: string | undefined
    let botName: string | undefined

    if (mode === 'workspace') {
      const selectedWs = read(bindingWorkspaceIdAtom) || workspaces[0]?.id || MANUAL_OPTION
      const useManual = workspaces.length === 0 || selectedWs === MANUAL_OPTION
      workspaceId = (useManual ? read(bindingWorkspaceManualAtom) : selectedWs).trim()
      if (!workspaceId) {
        return {
          tone: 'warning',
          title: '请选择或输入工作区',
          message: '工作区模式需要绑定一个目标 Orca 工作区。'
        }
      }
      workspaceName = workspaces.find((ws) => ws.id === workspaceId)?.name
      defaultAgent = read(bindingDefaultAgentAtom) || 'claude'
    } else {
      const selectedBot = read(bindingBotNameAtom) || botRoutes[0]?.name || MANUAL_OPTION
      const useManualBot = botRoutes.length === 0 || selectedBot === MANUAL_OPTION
      botName = (useManualBot ? read(bindingBotNameManualAtom) : selectedBot).trim()
      if (!botName) {
        return {
          tone: 'warning',
          title: '请指定 Orca Bot 名称',
          message: 'Orca Bot 桥接模式需要选择或输入一个 Bot 名称。'
        }
      }
    }

    const bindings = await plugin.request('tuitui.upsertBinding', {
      ...(editId ? { id: editId } : {}),
      kind,
      targetId,
      ...(kind === 'channel' ? { teamId } : {}),
      label: label || targetId,
      mode,
      ...(mode === 'workspace' ? { workspaceId, workspaceName, defaultAgent } : { botName }),
      notifyStates,
      ...(kind === 'channel' ? { autoReplyTeamsPost: read(bindingAutoReplyTeamsPostAtom) } : {})
    })

    update(stateAtom, (prev) => (prev ? { ...prev, bindings } : prev))
    resetBindingForm()
    return {
      tone: 'success',
      title: '绑定已保存',
      message: `已保存 ${getKindLabel(kind)}绑定：${label || targetId}`
    }
  })
}

function handleRemoveSelectedBinding(): void {
  const selected = read(selectedBindingKeysAtom)
  const targetId = selected[0]
  if (!targetId) return

  void runAction('removeBinding', 'bindings', async () => {
    const bindings = await plugin.request('tuitui.removeBinding', { id: targetId })
    update(stateAtom, (prev) => (prev ? { ...prev, bindings } : prev))
    set(selectedBindingKeysAtom, [])
    if (read(bindingEditIdAtom) === targetId) {
      resetBindingForm()
    }
    return {
      tone: 'neutral',
      title: '绑定已删除',
      message: `已移除绑定 ${targetId}。`
    }
  })
}

function handleSaveBotRoute(): void {
  void runAction('upsertBotRoute', 'bindings', async () => {
    const name = read(botRouteNameAtom).trim()
    const webhookUrl = read(botRouteWebhookUrlAtom).trim()
    const description = read(botRouteDescriptionAtom).trim()
    const enabled = read(botRouteEnabledAtom)
    const isEditing = read(botRouteEditingAtom)

    if (!name) {
      return {
        tone: 'warning',
        title: '请填写 Bot 名称',
        message: 'Orca Bot 路由名称不能为空。'
      }
    }
    if (!isEditing && !webhookUrl) {
      return {
        tone: 'warning',
        title: '请填写 Webhook URL',
        message: '新建 Orca Bot 路由时必须提供 Webhook URL。'
      }
    }

    const botRoutes = await plugin.request('tuitui.upsertBotRoute', {
      name,
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(description ? { description } : {}),
      enabled
    })
    update(stateAtom, (prev) => (prev ? { ...prev, botRoutes } : prev))
    resetBotRouteForm()
    return {
      tone: 'success',
      title: isEditing ? 'Bot 路由已更新' : 'Bot 路由已保存',
      message: `已配置 Orca Bot 路由：${name}`
    }
  })
}

function handleRemoveBotRoute(name: string): void {
  void runAction(`removeBotRoute:${name}`, 'bindings', async () => {
    const botRoutes = await plugin.request('tuitui.removeBotRoute', { name })
    update(stateAtom, (prev) => (prev ? { ...prev, botRoutes } : prev))
    if (read(botRouteNameAtom).trim() === name) {
      resetBotRouteForm()
    }
    return {
      tone: 'neutral',
      title: 'Bot 路由已删除',
      message: `已移除 Orca Bot 路由：${name}`
    }
  })
}

function handleClearAuditLogs(): void {
  void runAction('clearAuditLogs', 'diagnostics', async () => {
    await plugin.request('tuitui.clearAuditLogs')
    update(stateAtom, (prev) => (prev ? { ...prev, auditLogs: [] } : prev))
    return {
      tone: 'neutral',
      title: '日志已清空',
      message: '所有本地审计日志记录已清除。'
    }
  })
}

function handleExportDiagnostics(): void {
  void runAction('exportDiagnostics', 'diagnostics', async () => {
    const bundle = await plugin.request('tuitui.exportDiagnostics')
    set(diagnosticsJsonAtom, JSON.stringify(bundle, null, 2))
    set(diagnosticsExportedAtAtom, bundle.exportedAt || Date.now())
    return {
      tone: 'success',
      title: '已生成脱敏诊断 JSON',
      message: '已排除所有密钥、账号名和聊天正文，可直接复制或保存用于排查。'
    }
  })
}

function handleSaveDiagnosticsFile(): void {
  const json = read(diagnosticsJsonAtom)
  if (!json) return
  void runAction('saveDiagnosticsFile', 'diagnostics', async () => {
    const res = await files.saveAs({
      suggestedName: 'tuitui-bot-diagnostics.json',
      mimeType: 'application/json',
      data: json
    })
    if (res.status === 'saved') {
      return {
        tone: 'success',
        title: '诊断文件已保存',
        message: '脱敏诊断 JSON 已导出到本地文件。'
      }
    }
    return undefined
  })
}

// Panel setup lifecycle
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('tuitui.stateChanged', (snapshot) => {
      if (ctx.signal.aborted) return
      applyStateSnapshot(snapshot)
      set(errorBannerAtom, null)
    })
  )

  ctx.subscriptions.push(
    plugin.on('tuitui.logAppended', (entry) => {
      if (ctx.signal.aborted) return
      appendAuditLog(entry)
    })
  )

  try {
    ctx.subscriptions.push(
      on('workspace.created', () => {
        if (!ctx.signal.aborted) void fetchWorkspaces(ctx.signal).catch(() => {})
      })
    )
    ctx.subscriptions.push(
      on('workspace.removed', () => {
        if (!ctx.signal.aborted) void fetchWorkspaces(ctx.signal).catch(() => {})
      })
    )
  } catch {
    // Ignore if workspace events are unavailable in this host environment.
  }

  void refreshAll(ctx.signal)
}

function TabFeedback(props: { tab: FeedbackBanner['tab'] }) {
  const feedback = read(feedbackAtom)
  if (!feedback || feedback.tab !== props.tab) return null
  return (
    <Callout tone={feedback.tone} title={feedback.title}>
      {feedback.message}
    </Callout>
  )
}

function OverviewTab(props: { state: PluginStateSnapshot | null; isBusy: boolean }) {
  const { state, isBusy } = props
  const status: ConnectionStatus = state?.connectionStatus ?? 'disconnected'
  const isActiveConnection =
    status === 'connected' || status === 'connecting' || status === 'reconnecting'

  const botNameDisplay = state?.botProfile
    ? [state.botProfile.name || state.botProfile.nickname, state.botProfile.account]
        .filter((part): part is string => Boolean(part))
        .join(' / ') || '已获取机器人信息'
    : '未连接'

  const mcp = state?.mcpServer
  const mcpToolCount = mcp?.toolCount
  const mcpStatusText = !mcp
    ? '未知'
    : !mcp.enabled
      ? '已禁用'
      : mcp.running
        ? typeof mcpToolCount === 'number'
          ? `${mcp.url} · ${mcpToolCount} 个工具`
          : `${mcp.url} · 运行中`
        : `${mcp.url} · 未启动`

  const kvItems: KeyValueItem[] = [
    { label: '机器人名称 / 账号', value: botNameDisplay },
    { label: 'App ID', value: maskAppId(state?.settings.appId), code: true },
    {
      label: '访问控制模式',
      value: state?.settings.accessMode === 'open' ? '开放模式 (open)' : '白名单模式 (allowlist)',
      tone: state?.settings.accessMode === 'open' ? 'warning' : 'success'
    },
    {
      label: 'MCP 服务',
      value: mcpStatusText,
      code: Boolean(mcp?.running),
      tone: mcp?.running ? 'success' : mcp?.lastError ? 'danger' : 'neutral'
    },
    {
      label: '活跃绑定数',
      value: `${state?.bindings.length ?? 0} 条`
    },
    {
      label: '快捷指令状态',
      value: state?.shortcutSync.synced
        ? `已同步 (${state.shortcutSync.count} 条)`
        : state?.shortcutSync.lastError
          ? `同步失败：${state.shortcutSync.lastError}`
          : '未同步',
      tone: state?.shortcutSync.synced
        ? 'success'
        : state?.shortcutSync.lastError
          ? 'danger'
          : 'neutral'
    }
  ]

  if (state?.focusedWorkspace) {
    kvItems.push({
      label: '当前聚焦工作区',
      value: `${state.focusedWorkspace.displayName}${state.focusedWorkspace.branch ? ` (${state.focusedWorkspace.branch})` : ''}`
    })
  }

  const checklist = state?.checklist ?? []

  return (
    <Stack gap="md">
      <TabFeedback tab="overview" />

      <Card title="配置检查清单" description="完成以下项目以启用推推双向控制与通知">
        {checklist.length === 0 ? (
          <EmptyState
            title="暂无检查项"
            description="等待插件初始化或点击右上角刷新按钮"
            icon="info"
          />
        ) : (
          <Stack gap="sm">
            {checklist.map((item, idx) => {
              const badge = getChecklistBadge(item.status)
              return (
                <Stack key={item.id} gap="xs">
                  {idx > 0 ? <Separator /> : null}
                  <Row justify="between" align="center" gap="sm">
                    <Text weight="medium" size="sm">
                      {item.title}
                    </Text>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                  </Row>
                  <Text muted size="xs">
                    {item.detail}
                  </Text>
                </Stack>
              )
            })}
          </Stack>
        )}
      </Card>

      <Card title="机器人与连接信息">
        <KeyValue label="机器人概览" items={kvItems} />
      </Card>

      <Card title="快捷操作">
        <Row gap="sm" wrap>
          {isActiveConnection ? (
            <Button
              variant="outline"
              tone="danger"
              icon="stop"
              disabled={isBusy}
              onPress={handleDisconnect}
            >
              断开
            </Button>
          ) : (
            <Button
              variant="solid"
              tone="accent"
              icon="play"
              disabled={isBusy}
              onPress={handleConnect}
            >
              连接
            </Button>
          )}
          <Button
            variant="outline"
            icon="zap"
            disabled={isBusy}
            onPress={handleSyncShortcuts}
          >
            同步快捷指令
          </Button>
          <Button
            variant="outline"
            icon="upload"
            disabled={isBusy}
            onPress={handlePushCurrentSummary}
          >
            推送当前工作区摘要
          </Button>
        </Row>
      </Card>
    </Stack>
  )
}

function CredentialsTab(props: { state: PluginStateSnapshot | null; isBusy: boolean }) {
  const { state, isBusy } = props
  const secretsProtection = read(secretsProtectionAtom)
  const appId = read(credAppIdAtom)
  const appSecret = read(credAppSecretAtom)
  const apiBaseUrl = read(credApiBaseUrlAtom)
  const wsBaseUrl = read(credWsBaseUrlAtom)
  const testTargetType = read(testTargetTypeAtom)
  const testTargetId = read(testTargetIdAtom)
  const testMessageText = read(testMessageTextAtom)

  const hasAppSecret = state?.hasAppSecret ?? false
  const adminCount = state?.adminAccountsResolved.length ?? 0
  const pairing = state?.pairing ?? { active: false }

  const protectionTone: Tone =
    secretsProtection === 'os-keyring'
      ? 'success'
      : secretsProtection === 'unavailable'
        ? 'danger'
        : 'neutral'

  const protectionLabel =
    secretsProtection === 'os-keyring'
      ? '密钥保护: OS Keyring'
      : secretsProtection === 'unavailable'
        ? '密钥保护: 不可用'
        : '密钥保护: 未知'

  return (
    <Stack gap="md">
      <TabFeedback tab="credentials" />

      <Card title="机器人凭据" description="AppSecret 使用 Orca 加密密钥库保存，不会以明文写入设置">
        <Stack gap="sm">
          <Row gap="xs" wrap align="center">
            <Badge tone={hasAppSecret ? 'success' : 'warning'}>
              {hasAppSecret ? 'AppSecret 已保存' : 'AppSecret 未配置'}
            </Badge>
            <Badge tone={protectionTone}>{protectionLabel}</Badge>
          </Row>

          {secretsProtection === 'unavailable' ? (
            <Callout tone="warning" title="系统密钥保护不可用" icon="warning">
              当前系统缺少可用 OS Keyring，保存加密 AppSecret 可能会失败。
            </Callout>
          ) : null}

          <Input
            label="App ID"
            value={appId}
            placeholder="请输入推推机器人 AppID"
            onChange={(value) => {
              set(credAppIdAtom, value)
              set(credDirtyAtom, true)
            }}
          />
          <Input
            label="App Secret"
            type="password"
            value={appSecret}
            placeholder="留空则保持已加密保存的密钥不变"
            onChange={(value) => set(credAppSecretAtom, value)}
          />
          <Input
            label="API Base URL"
            value={apiBaseUrl}
            placeholder={DEFAULT_API_BASE_URL}
            onChange={(value) => {
              set(credApiBaseUrlAtom, value)
              set(credDirtyAtom, true)
            }}
          />
          <Input
            label="WS Base URL"
            value={wsBaseUrl}
            placeholder={DEFAULT_WS_BASE_URL}
            onChange={(value) => {
              set(credWsBaseUrlAtom, value)
              set(credDirtyAtom, true)
            }}
          />
          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="check"
              disabled={isBusy}
              onPress={handleSaveCredentials}
            >
              保存凭据
            </Button>
            <Button
              variant="outline"
              icon="plug"
              disabled={isBusy}
              onPress={handleTestConnection}
            >
              测试连接
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="管理员认主 (/pair)" description="通过一次性 6 位验证码在推推私聊中完成管理员认领">
        <Stack gap="sm">
          <Row gap="sm" align="center" wrap>
            <Text size="sm">当前已配置管理员：</Text>
            <Badge tone={adminCount > 0 ? 'success' : 'warning'}>{`${adminCount} 位`}</Badge>
          </Row>

          {pairing.active && pairing.code ? (
            <Stack gap="xs">
              <Callout tone="accent" title="认主码有效中" icon="info">
                {`在推推私聊机器人发送: /pair ${pairing.code}${pairing.expiresAt ? `（有效期至 ${formatClock(pairing.expiresAt)}）` : ''}`}
              </Callout>
              <CodeView code={`/pair ${pairing.code}`} language="text" label="认主指令" />
            </Stack>
          ) : (
            <Text muted size="xs">
              暂无有效认主码。点击生成后，在推推私聊机器人发送: /pair &lt;code&gt;
            </Text>
          )}

          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="add"
              disabled={isBusy}
              onPress={handleGeneratePairCode}
            >
              生成 6 位认主码
            </Button>
            <Button
              variant="outline"
              tone="danger"
              icon="close"
              disabled={isBusy || !pairing.active}
              onPress={handleClearPairCode}
            >
              撤销认主码
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="测试消息发送" description="向推推私聊账号或群组发送一条测试消息">
        <Stack gap="sm">
          <Select
            label="目标类型"
            value={testTargetType}
            options={TEST_TARGET_OPTIONS}
            onChange={(value) =>
              set(testTargetTypeAtom, value === 'group' ? 'group' : 'account')
            }
          />
          <Input
            label={testTargetType === 'group' ? '目标群组 ID' : '目标账号 ID'}
            value={testTargetId}
            placeholder={testTargetType === 'group' ? '输入 group_id' : '输入 account'}
            onChange={(value) => set(testTargetIdAtom, value)}
          />
          <Input
            label="消息内容"
            value={testMessageText}
            placeholder="留空发送默认测试文本"
            onChange={(value) => set(testMessageTextAtom, value)}
          />
          <Row gap="sm">
            <Button
              variant="outline"
              icon="upload"
              disabled={isBusy || !testTargetId.trim()}
              onPress={handleSendTestMessage}
            >
              发送测试消息
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function BindingsTab(props: { state: PluginStateSnapshot | null; isBusy: boolean }) {
  const { state, isBusy } = props
  const workspaces = read(workspacesAtom)
  const bindings: readonly ConversationBinding[] = state?.bindings ?? []
  const botRoutes: readonly OrcaBotRouteMeta[] = state?.botRoutes ?? []

  const selectedBindingKeys = read(selectedBindingKeysAtom)
  const bindingEditId = read(bindingEditIdAtom)
  const bindingKind = read(bindingKindAtom)
  const bindingTargetId = read(bindingTargetIdAtom)
  const bindingTeamId = read(bindingTeamIdAtom)
  const bindingLabel = read(bindingLabelAtom)
  const bindingMode = read(bindingModeAtom)
  const bindingWorkspaceId = read(bindingWorkspaceIdAtom)
  const bindingWorkspaceManual = read(bindingWorkspaceManualAtom)
  const bindingDefaultAgent = read(bindingDefaultAgentAtom)
  const bindingBotName = read(bindingBotNameAtom)
  const bindingBotNameManual = read(bindingBotNameManualAtom)
  const bindingNotifyBlocked = read(bindingNotifyBlockedAtom)
  const bindingNotifyDone = read(bindingNotifyDoneAtom)
  const bindingAutoReplyTeamsPost = read(bindingAutoReplyTeamsPostAtom)

  const botRouteName = read(botRouteNameAtom)
  const botRouteWebhookUrl = read(botRouteWebhookUrlAtom)
  const botRouteDescription = read(botRouteDescriptionAtom)
  const botRouteEnabled = read(botRouteEnabledAtom)
  const botRouteEditing = read(botRouteEditingAtom)

  const bindingRows: TableRow[] = bindings.map((b) => ({
    key: b.id,
    cells: {
      kind: getKindLabel(b.kind),
      labelTarget:
        b.label && b.label !== b.targetId
          ? `${b.label} (${b.teamId ? `${b.teamId}:` : ''}${b.targetId})`
          : `${b.teamId ? `${b.teamId}:` : ''}${b.targetId}`,
      mode: b.mode === 'orca-bot' ? 'Orca Bot' : 'Workspace',
      target:
        b.mode === 'orca-bot'
          ? b.botName || '-'
          : `${b.workspaceName || b.workspaceId || '-'}${b.defaultAgent ? ` [${b.defaultAgent}]` : ''}`,
      notifyStates: formatNotifyStates(b.notifyStates)
    }
  }))

  const workspaceSelectOptions = [
    ...workspaces.map((ws) => ({
      value: ws.id,
      label: `${ws.name}${ws.branch ? ` (${ws.branch})` : ''}`
    })),
    { value: MANUAL_OPTION, label: '手动输入工作区 ID...' }
  ]

  const resolvedWorkspaceSelectValue =
    workspaces.length === 0
      ? MANUAL_OPTION
      : bindingWorkspaceId || workspaces[0].id

  const botSelectOptions = [
    ...botRoutes.map((route) => ({
      value: route.name,
      label: `${route.name}${route.enabled ? '' : ' (已禁用)'}`
    })),
    { value: MANUAL_OPTION, label: '手动输入 Bot 名称...' }
  ]

  const resolvedBotSelectValue =
    botRoutes.length === 0
      ? MANUAL_OPTION
      : bindingBotName || botRoutes[0].name

  const mcpUrl = state?.mcpServer.url || DEFAULT_MCP_URL
  const sampleBotName = botRouteName.trim() || botRoutes[0]?.name || '<BotName>'
  const botToolsCmd = `orca bot tools add ${mcpUrl} --name tuitui-bot --bot ${sampleBotName}`

  return (
    <Stack gap="md">
      <TabFeedback tab="bindings" />

      <Card title="活跃会话绑定" description="选中绑定可编辑或删除；双击行可快速载入编辑表单">
        <Stack gap="sm">
          {bindings.length === 0 ? (
            <EmptyState
              title="暂无会话绑定"
              description="在下方新增推推私聊、群聊或 Teams 频道绑定"
              icon="link"
            />
          ) : (
            <Table
              label="活跃绑定列表"
              columns={BINDING_COLUMNS}
              rows={bindingRows}
              selectionMode="single"
              selected={selectedBindingKeys}
              maxHeight="md"
              onSelectionChange={(sel) => set(selectedBindingKeysAtom, sel.keys)}
              onRowAction={(row) => loadBindingIntoForm(row.key)}
            />
          )}

          <Row gap="sm" wrap>
            <Button
              variant="outline"
              size="sm"
              icon="edit"
              disabled={isBusy || selectedBindingKeys.length === 0}
              onPress={() => {
                if (selectedBindingKeys[0]) loadBindingIntoForm(selectedBindingKeys[0])
              }}
            >
              编辑选中
            </Button>
            <Button
              variant="outline"
              tone="danger"
              size="sm"
              icon="delete"
              disabled={isBusy || selectedBindingKeys.length === 0}
              onPress={handleRemoveSelectedBinding}
            >
              删除选中绑定
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card
        title={bindingEditId ? '更新会话绑定' : '新增 / 更新会话绑定'}
        description="将推推会话路由到指定 Orca 工作区或 Orca Bot"
      >
        <Stack gap="sm">
          <Select
            label="会话类型"
            value={bindingKind}
            options={KIND_OPTIONS}
            onChange={(value) => set(bindingKindAtom, value as ConversationKind)}
          />

          <Input
            label={
              bindingKind === 'direct'
                ? '目标账号 ID (account)'
                : bindingKind === 'group'
                  ? '目标群组 ID (group_id)'
                  : '目标频道 ID (channel_id)'
            }
            value={bindingTargetId}
            placeholder={
              bindingKind === 'direct'
                ? '例如 alice'
                : bindingKind === 'group'
                  ? '例如 group_12345'
                  : '例如 channel_67890'
            }
            onChange={(value) => set(bindingTargetIdAtom, value)}
          />

          {bindingKind === 'channel' ? (
            <Input
              label="Teams Team ID (teamId)"
              value={bindingTeamId}
              placeholder="输入 Teams teamId"
              onChange={(value) => set(bindingTeamIdAtom, value)}
            />
          ) : null}

          <Input
            label="显示标签"
            value={bindingLabel}
            placeholder="自定义备注名称（留空默认使用目标 ID）"
            onChange={(value) => set(bindingLabelAtom, value)}
          />

          <Select
            label="路由模式"
            value={bindingMode}
            options={ROUTE_MODE_OPTIONS}
            onChange={(value) => set(bindingModeAtom, value as RouteMode)}
          />

          {bindingMode === 'workspace' ? (
            <Stack gap="sm">
              <Select
                label="目标工作区"
                value={resolvedWorkspaceSelectValue}
                options={workspaceSelectOptions}
                onChange={(value) => set(bindingWorkspaceIdAtom, value)}
              />
              {resolvedWorkspaceSelectValue === MANUAL_OPTION ? (
                <Input
                  label="手动输入工作区 ID"
                  value={bindingWorkspaceManual}
                  placeholder="输入 Orca workspaceId"
                  onChange={(value) => set(bindingWorkspaceManualAtom, value)}
                />
              ) : null}
              <Select
                label="默认 Agent"
                value={bindingDefaultAgent}
                options={AGENT_OPTIONS}
                onChange={(value) => set(bindingDefaultAgentAtom, value)}
              />
            </Stack>
          ) : (
            <Stack gap="sm">
              {botRoutes.length > 0 ? (
                <Select
                  label="选择 Orca Bot"
                  value={resolvedBotSelectValue}
                  options={botSelectOptions}
                  onChange={(value) => set(bindingBotNameAtom, value)}
                />
              ) : null}
              {botRoutes.length === 0 || resolvedBotSelectValue === MANUAL_OPTION ? (
                <Input
                  label="Orca Bot 名称"
                  value={bindingBotNameManual}
                  placeholder="输入 Orca Bot 名称"
                  onChange={(value) => set(bindingBotNameManualAtom, value)}
                />
              ) : null}
            </Stack>
          )}

          <Switch
            label="Agent 阻塞 / 等待输入时推送通知 (notifyBlocked)"
            checked={bindingNotifyBlocked}
            onChange={(checked) => set(bindingNotifyBlockedAtom, checked)}
          />
          <Switch
            label="Agent 完成任务时推送通知 (notifyDone)"
            checked={bindingNotifyDone}
            onChange={(checked) => set(bindingNotifyDoneAtom, checked)}
          />
          {bindingKind === 'channel' ? (
            <Switch
              label="自动回复 Teams 帖子并维护线程 (autoReplyTeamsPost)"
              checked={bindingAutoReplyTeamsPost}
              onChange={(checked) => set(bindingAutoReplyTeamsPostAtom, checked)}
            />
          ) : null}

          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="check"
              disabled={isBusy}
              onPress={handleSaveBinding}
            >
              保存绑定
            </Button>
            {bindingEditId ? (
              <Button variant="ghost" disabled={isBusy} onPress={resetBindingForm}>
                取消编辑
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>

      <Card
        title="Orca Bot Webhook 路由"
        description="管理 Orca Bot 桥接路由，Webhook URL 加密保存在 Orca Secrets 中"
      >
        <Stack gap="sm">
          {botRoutes.length === 0 ? (
            <Text muted size="xs">
              暂未配置 Orca Bot Webhook 路由。
            </Text>
          ) : (
            <Stack gap="xs">
              {botRoutes.map((route, idx) => (
                <Stack key={route.name} gap="xs">
                  {idx > 0 ? <Separator /> : null}
                  <Row justify="between" align="center" gap="sm">
                    <Row gap="xs" align="center" wrap>
                      <Text weight="semibold" size="sm">
                        {route.name}
                      </Text>
                      <Badge tone={route.enabled ? 'success' : 'neutral'}>
                        {route.enabled ? '已启用' : '已禁用'}
                      </Badge>
                    </Row>
                    <Row gap="xs">
                      <IconButton
                        icon="edit"
                        label={`编辑 ${route.name}`}
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        onPress={() => loadBotRouteIntoForm(route)}
                      />
                      <IconButton
                        icon="delete"
                        label={`删除 ${route.name}`}
                        variant="ghost"
                        tone="danger"
                        size="xs"
                        disabled={isBusy}
                        onPress={() => handleRemoveBotRoute(route.name)}
                      />
                    </Row>
                  </Row>
                  <Text muted size="xs">
                    {`Webhook: ${route.webhookPreview}${route.description ? ` · ${route.description}` : ''}`}
                  </Text>
                </Stack>
              ))}
            </Stack>
          )}

          <Separator />

          <Input
            label="Orca Bot 名称"
            value={botRouteName}
            placeholder="例如 release-bot"
            onChange={(value) => set(botRouteNameAtom, value)}
          />
          <Input
            label="Webhook URL"
            type="password"
            value={botRouteWebhookUrl}
            placeholder={
              botRouteEditing
                ? '留空则保持已加密保存的 Webhook URL 不变'
                : '请输入 Orca Bot Webhook URL'
            }
            onChange={(value) => set(botRouteWebhookUrlAtom, value)}
          />
          <Input
            label="路由说明"
            value={botRouteDescription}
            placeholder="可选，备注此 Bot 的用途"
            onChange={(value) => set(botRouteDescriptionAtom, value)}
          />
          <Switch
            label="启用该 Orca Bot 路由"
            checked={botRouteEnabled}
            onChange={(checked) => set(botRouteEnabledAtom, checked)}
          />

          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="add"
              disabled={isBusy || !botRouteName.trim()}
              onPress={handleSaveBotRoute}
            >
              {botRouteEditing ? '更新 Bot 路由' : '保存 Bot 路由'}
            </Button>
            {botRouteEditing ? (
              <Button variant="ghost" disabled={isBusy} onPress={resetBotRouteForm}>
                重置表单
              </Button>
            ) : null}
          </Row>

          <Separator />

          <Text size="xs" muted>
            为 Orca Bot 添加内置 Tuitui MCP 工具的参考命令：
          </Text>
          <CodeView code={botToolsCmd} language="bash" label="Orca Bot MCP 命令" wrap />
        </Stack>
      </Card>
    </Stack>
  )
}

function DiagnosticsTab(props: { state: PluginStateSnapshot | null; isBusy: boolean }) {
  const { state, isBusy } = props
  const auditLogs: readonly AuditLogEntry[] = state?.auditLogs ?? []
  const diagnosticsJson = read(diagnosticsJsonAtom)
  const diagnosticsExportedAt = read(diagnosticsExportedAtAtom)

  const logRows: TableRow[] = auditLogs.map((entry) => ({
    key: entry.id,
    cells: {
      time: formatClock(entry.timestamp),
      level: entry.level.toUpperCase(),
      category: entry.category,
      summary: entry.detail ? `${entry.message} — ${entry.detail}` : entry.message
    }
  }))

  return (
    <Stack gap="md">
      <TabFeedback tab="diagnostics" />

      <Card title="审计日志" description="展示近期连接、鉴权、命令、卡片、Teams、Agent 与 MCP 事件">
        <Stack gap="sm">
          <Row justify="between" align="center" gap="sm">
            <Text muted size="xs">
              {`共 ${auditLogs.length} 条记录`}
            </Text>
            <Button
              variant="outline"
              tone="danger"
              size="xs"
              icon="delete"
              disabled={isBusy || auditLogs.length === 0}
              onPress={handleClearAuditLogs}
            >
              清空日志
            </Button>
          </Row>

          {auditLogs.length === 0 ? (
            <EmptyState
              title="暂无审计日志"
              description="连接机器人或执行操作后将在此记录事件"
              icon="file-text"
            />
          ) : (
            <Table
              label="审计日志列表"
              columns={AUDIT_LOG_COLUMNS}
              rows={logRows}
              maxHeight="lg"
              emptyText="暂无审计日志"
            />
          )}
        </Stack>
      </Card>

      <Card title="脱敏诊断导出" description="生成不包含任何敏感信息的诊断报告用于问题排查">
        <Stack gap="sm">
          <Callout tone="neutral" icon="info">
            导出报告已自动脱敏：不包含 AppSecret、Webhook URL、用户账号名或任何消息内容。
          </Callout>

          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="download"
              disabled={isBusy}
              onPress={handleExportDiagnostics}
            >
              生成脱敏诊断 JSON
            </Button>
            {diagnosticsJson && host.has('files.saveAs') ? (
              <Button
                variant="outline"
                icon="file-text"
                disabled={isBusy}
                onPress={handleSaveDiagnosticsFile}
              >
                保存 JSON 文件
              </Button>
            ) : null}
          </Row>

          {diagnosticsJson ? (
            <Stack gap="xs">
              {diagnosticsExportedAt ? (
                <Text muted size="xs">
                  {`生成时间：${formatDateTime(diagnosticsExportedAt)}`}
                </Text>
              ) : null}
              <CodeView
                code={diagnosticsJson}
                language="json"
                label="脱敏诊断 JSON"
                lineNumbers
                maxHeight="lg"
              />
            </Stack>
          ) : null}
        </Stack>
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const state = read(stateAtom)
  const loading = read(loadingAtom)
  const busyAction = read(busyActionAtom)
  const errorBanner = read(errorBannerAtom)
  const activeTab = read(activeTabAtom)

  const status: ConnectionStatus = state?.connectionStatus ?? 'disconnected'
  const statusBadge = getConnectionBadge(status)
  const isBusy = busyAction !== null

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm">
        <Row align="center" gap="sm">
          <Heading level={2}>Tuitui Bot</Heading>
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
        </Row>
        <Row align="center" gap="xs">
          {loading || isBusy ? <Spinner label="加载中" labelHidden /> : null}
          <IconButton
            icon="refresh"
            label="Refresh"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onPress={handleRefresh}
          />
        </Row>
      </Row>

      {errorBanner ? (
        <Callout tone="danger" title="加载异常" icon="error">
          {errorBanner}
        </Callout>
      ) : null}

      {state?.lastError && status === 'error' ? (
        <Callout tone="danger" title="连接错误" icon="warning">
          {state.lastError}
        </Callout>
      ) : null}

      <Tabs
        label="Tuitui Bot 控制台"
        value={activeTab}
        onChange={(value) => set(activeTabAtom, value)}
      >
        <Tab value="overview" label="总览" icon="activity">
          <OverviewTab state={state} isBusy={isBusy} />
        </Tab>
        <Tab value="credentials" label="凭据与安全" icon="settings">
          <CredentialsTab state={state} isBusy={isBusy} />
        </Tab>
        <Tab value="bindings" label="绑定与路由" icon="link">
          <BindingsTab state={state} isBusy={isBusy} />
        </Tab>
        <Tab value="diagnostics" label="日志与诊断" icon="file-text">
          <DiagnosticsTab state={state} isBusy={isBusy} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
