import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  KeyValue,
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
  buildAutomationCommand,
  buildMcpToolCommand,
  getRouteVerificationDisplay
} from './shared/setup-guide'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AuditLogEntry,
  type ConnectionStatus,
  type ConversationBinding,
  type ConversationKind,
  type DirectoryUserItem,
  type GroupMemberItem,
  type GroupReplyMode,
  type OrcaBotRouteMeta,
  type PluginStateSnapshot,
  type RobotGroupItem
} from './shared/types'

type FeedbackBanner = {
  tab: 'overview' | 'access' | 'bindings' | 'diagnostics'
  tone: Tone
  title: string
  message: string
}

const DEFAULT_API_BASE_URL = DEFAULT_PLUGIN_SETTINGS.apiBaseUrl
const DEFAULT_WS_BASE_URL = DEFAULT_PLUGIN_SETTINGS.wsBaseUrl
const DEFAULT_MCP_URL = `http://127.0.0.1:${DEFAULT_PLUGIN_SETTINGS.mcpPort}/mcp`
const MAX_AUDIT_LOGS = 200

const KIND_OPTIONS: readonly { value: ConversationKind; label: string }[] = [
  { value: 'direct', label: '私聊 (direct)' },
  { value: 'group', label: '群聊 (group)' },
  { value: 'channel', label: 'Teams 频道 (channel)' }
]

const GROUP_REPLY_MODE_OPTIONS: readonly { value: GroupReplyMode; label: string }[] = [
  { value: 'in-place', label: '群内 / 频道内原地回复 (in-place)' },
  { value: 'owner-dm', label: '私信回复给管理员 (owner-dm)' }
]

const TEST_TARGET_OPTIONS: readonly { value: 'account' | 'group'; label: string }[] = [
  { value: 'account', label: '私聊账号 (account)' },
  { value: 'group', label: '群聊 (group)' }
]

const ROUTE_COLUMNS: readonly TableColumn[] = [
  { key: 'name', label: 'Bot 名称', minWidth: 'sm' },
  { key: 'status', label: '状态', width: 'sm' },
  { key: 'enabled', label: '启用', width: 'xs' },
  { key: 'webhook', label: 'Webhook', minWidth: 'sm', hideBelow: 'sm' }
]

const BINDING_COLUMNS: readonly TableColumn[] = [
  { key: 'kind', label: '类型', width: 'xs' },
  { key: 'labelTarget', label: '会话', minWidth: 'sm' },
  { key: 'botName', label: 'Bot', minWidth: 'sm' }
]

const AUDIT_LOG_COLUMNS: readonly TableColumn[] = [
  { key: 'time', label: '时间', width: 'sm' },
  { key: 'level', label: '级别', width: 'xs' },
  { key: 'category', label: '分类', width: 'sm', hideBelow: 'sm' },
  { key: 'summary', label: '摘要', minWidth: 'md' }
]

// Core state atoms
const stateAtom = atom<PluginStateSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const errorBannerAtom = atom<string | null>(null)
const feedbackAtom = atom<FeedbackBanner | null>(null)
const activeTabAtom = atom<string>('overview')

// Step 1 credentials form atoms
const credAppIdAtom = atom<string>('')
const credAppSecretAtom = atom<string>('')
const credApiBaseUrlAtom = atom<string>(DEFAULT_API_BASE_URL)
const credWsBaseUrlAtom = atom<string>(DEFAULT_WS_BASE_URL)
const credHydratedAtom = atom<boolean>(false)

// Step 3 quick Bot route atoms
const quickBotNameAtom = atom<string>('Leader')
const quickBotWebhookAtom = atom<string>('')

// Tab 2: People & Group directory search atoms
const userSearchKeywordAtom = atom<string>('')
const userSearchResultsAtom = atom<DirectoryUserItem[]>([])
const userSearchEmptyAtom = atom<boolean>(false)

const robotGroupsAtom = atom<RobotGroupItem[]>([])
const robotGroupsLoadedAtom = atom<boolean>(false)

const memberPickerGroupIdAtom = atom<string>('')
const memberPickerListAtom = atom<GroupMemberItem[]>([])
const memberManualInputAtom = atom<string>('')

// Tab 3: Bot Routes & Bindings form atoms
const routeNameAtom = atom<string>('')
const routeWebhookAtom = atom<string>('')
const routeDescAtom = atom<string>('')
const routeEnabledAtom = atom<boolean>(true)
const routeSetDefaultAtom = atom<boolean>(true)
const selectedRouteNameAtom = atom<string>('')

const bindingEditIdAtom = atom<string>('')
const bindingKindAtom = atom<ConversationKind>('direct')
const bindingTargetIdAtom = atom<string>('')
const bindingTeamIdAtom = atom<string>('')
const bindingLabelAtom = atom<string>('')
const bindingBotNameAtom = atom<string>('')
const bindingAutoReplyTeamsAtom = atom<boolean>(true)
const selectedBindingIdAtom = atom<string>('')

// Tab 4: Diagnostics & Test Message
const testTargetTypeAtom = atom<'account' | 'group'>('account')
const testTargetIdAtom = atom<string>('')
const testMessageTextAtom = atom<string>('')
const diagnosticsJsonAtom = atom<string>('')

function formatTime(ts?: number): string {
  if (!ts) return '—'
  try {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return '—'
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string') return err
  return '操作失败，请检查日志。'
}

function formatUserLabel(user: DirectoryUserItem): string {
  if (user.name && user.name !== user.account) {
    return `${user.name} (${user.account})`
  }
  return user.account
}

function connectionTone(status: ConnectionStatus): Tone {
  switch (status) {
    case 'connected':
      return 'success'
    case 'connecting':
    case 'reconnecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function connectionLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return '在线'
    case 'connecting':
      return '连接中...'
    case 'reconnecting':
      return '重连中...'
    case 'error':
      return '连接异常'
    default:
      return '离线'
  }
}

function kindLabel(kind: ConversationKind): string {
  switch (kind) {
    case 'direct':
      return '私聊'
    case 'group':
      return '群聊'
    case 'channel':
      return 'Teams 频道'
  }
}

function hydrateCredentialFields(snapshot: PluginStateSnapshot, force = false): void {
  if (!force && read(credHydratedAtom)) return
  set(credAppIdAtom, snapshot.settings.appId ?? '')
  set(credApiBaseUrlAtom, snapshot.settings.apiBaseUrl || DEFAULT_API_BASE_URL)
  set(credWsBaseUrlAtom, snapshot.settings.wsBaseUrl || DEFAULT_WS_BASE_URL)
  set(credHydratedAtom, true)
}

function applySnapshot(snapshot: PluginStateSnapshot): void {
  set(stateAtom, snapshot)
  hydrateCredentialFields(snapshot, false)
  if (snapshot.settings.defaultBotName) {
    set(quickBotNameAtom, snapshot.settings.defaultBotName)
  }
  if (!read(bindingBotNameAtom)) {
    const fallback =
      snapshot.settings.defaultBotName ||
      snapshot.botRoutes.find((r) => r.enabled)?.name ||
      ''
    if (fallback) set(bindingBotNameAtom, fallback)
  }
  // Keep loaded robotGroups' inAllowlist badge synchronized with settings
  const loadedGroups = read(robotGroupsAtom)
  if (loadedGroups.length > 0) {
    const allowedSet = new Set(
      snapshot.allowedTargets.filter((t) => t.kind === 'group').map((t) => t.targetId)
    )
    set(
      robotGroupsAtom,
      loadedGroups.map((g) => ({ ...g, inAllowlist: allowedSet.has(g.groupId) }))
    )
  }
}

async function runAction<T>(
  actionKey: string,
  tab: FeedbackBanner['tab'],
  fn: () => Promise<T>,
  onSuccess?: (result: T) => FeedbackBanner | null | void
): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, actionKey)
  set(errorBannerAtom, null)
  try {
    const res = await fn()
    const banner = onSuccess?.(res)
    if (banner) set(feedbackAtom, banner)
  } catch (err) {
    set(feedbackAtom, {
      tab,
      tone: 'danger',
      title: '操作失败',
      message: formatError(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function refreshState(): Promise<void> {
  set(loadingAtom, true)
  set(errorBannerAtom, null)
  try {
    const snapshot = await plugin.request('tuitui.getState')
    applySnapshot(snapshot)
  } catch (err) {
    set(errorBannerAtom, `无法加载 Tuitui Bot 状态：${formatError(err)}`)
  } finally {
    set(loadingAtom, false)
  }
}

function selectRouteForEdit(route: OrcaBotRouteMeta): void {
  set(selectedRouteNameAtom, route.name)
  set(routeNameAtom, route.name)
  set(routeWebhookAtom, '')
  set(routeDescAtom, route.description ?? '')
  set(routeEnabledAtom, route.enabled)
  set(routeSetDefaultAtom, Boolean(route.isDefault))
}

function resetRouteForm(): void {
  set(selectedRouteNameAtom, '')
  set(routeNameAtom, '')
  set(routeWebhookAtom, '')
  set(routeDescAtom, '')
  set(routeEnabledAtom, true)
  set(routeSetDefaultAtom, false)
}

function selectBindingForEdit(binding: ConversationBinding): void {
  set(selectedBindingIdAtom, binding.id)
  set(bindingEditIdAtom, binding.id)
  set(bindingKindAtom, binding.kind)
  set(bindingTargetIdAtom, binding.targetId)
  set(bindingTeamIdAtom, binding.teamId ?? '')
  set(bindingLabelAtom, binding.label)
  set(bindingBotNameAtom, binding.botName)
  set(bindingAutoReplyTeamsAtom, binding.autoReplyTeamsPost !== false)
}

function resetBindingForm(defaultBotName: string): void {
  set(selectedBindingIdAtom, '')
  set(bindingEditIdAtom, '')
  set(bindingKindAtom, 'direct')
  set(bindingTargetIdAtom, '')
  set(bindingTeamIdAtom, '')
  set(bindingLabelAtom, '')
  set(bindingBotNameAtom, defaultBotName)
  set(bindingAutoReplyTeamsAtom, true)
}

function renderFeedback(tab: FeedbackBanner['tab']) {
  const fb = read(feedbackAtom)
  if (!fb || fb.tab !== tab) return null
  return (
    <Callout tone={fb.tone} title={fb.title}>
      <Text size="sm">{fb.message}</Text>
    </Callout>
  )
}

// -----------------------------------------------------------------------------
// Tab 1: Streamlined 3-Step Setup Wizard & Compact Overview
// -----------------------------------------------------------------------------

function renderOverviewTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const appId = read(credAppIdAtom)
  const appSecret = read(credAppSecretAtom)
  const apiBaseUrl = read(credApiBaseUrlAtom)
  const wsBaseUrl = read(credWsBaseUrlAtom)
  const quickBotName = read(quickBotNameAtom)
  const quickBotWebhook = read(quickBotWebhookAtom)

  const mcpUrl = snapshot.mcpServer.url || DEFAULT_MCP_URL
  const defaultRoute = snapshot.botRoutes.find((r) => r.isDefault) ?? snapshot.botRoutes[0]
  const routeBadge = defaultRoute
    ? getRouteVerificationDisplay(defaultRoute)
    : { label: '— 未配置', tone: 'warning' as Tone }

  const step1Done =
    snapshot.settings.appId.trim().length > 0 &&
    snapshot.hasAppSecret &&
    snapshot.connectionStatus === 'connected'
  const step2Done = snapshot.adminAccountsResolved.length > 0
  const step3Done = snapshot.botRoutes.some((r) => r.enabled)
  const allReady = step1Done && step2Done && step3Done

  const wizardBotName =
    quickBotName.trim() ||
    snapshot.settings.defaultBotName ||
    snapshot.botRoutes.find((r) => r.enabled)?.name ||
    'MyBot'

  const selfCheck = snapshot.selfCheck
  const selfCheckLabel = !selfCheck
    ? '未自检'
    : selfCheck.state === 'confirmed'
      ? `通过 (${((selfCheck.latencyMs ?? 0) / 1000).toFixed(1)}s)`
      : selfCheck.state === 'sent'
        ? `等待 ${selfCheck.targetAccount} 点击`
        : '失败'
  const selfCheckTone: Tone = !selfCheck
    ? 'neutral'
    : selfCheck.state === 'confirmed'
      ? 'success'
      : selfCheck.state === 'sent'
        ? 'warning'
        : 'danger'

  const compactStatus: KeyValueItem[] = [
    {
      label: '推推机器人',
      value: snapshot.botProfile?.name || snapshot.settings.appId || '未配置'
    },
    {
      label: '默认 Orca Bot',
      value: snapshot.settings.defaultBotName
        ? `${snapshot.settings.defaultBotName} (${routeBadge.label})`
        : '未设置',
      tone: routeBadge.tone
    },
    {
      label: '管理员 / 白名单群',
      value: `${snapshot.adminAccountsResolved.length} 人 / ${snapshot.allowedTargets.length} 个`
    },
    {
      label: '群回复模式',
      value: snapshot.settings.groupReplyMode === 'owner-dm' ? '私信管理员 (owner-dm)' : '群内原地 (in-place)'
    }
  ]

  return (
    <Stack gap="md">
      {renderFeedback('overview')}

      <Card title="当前状态">
        <Stack gap="sm">
          <KeyValue label="运行状态" items={compactStatus} />
          <Row gap="xs" wrap align="center">
            <Button
              variant="outline"
              size="sm"
              disabled={
                busy !== null ||
                snapshot.connectionStatus !== 'connected' ||
                snapshot.adminAccountsResolved.length === 0
              }
              onPress={() =>
                void runAction(
                  'probeDm',
                  'overview',
                  () => plugin.request('tuitui.probeDm', {}),
                  (res) => ({
                    tab: 'overview',
                    tone: res.ok ? 'success' : 'danger',
                    title: res.ok ? '自检卡已发送' : '发送失败',
                    message: res.ok
                      ? `已私聊发送给 ${res.selfCheck.targetAccount}，点击按钮即可验证往返。`
                      : res.error
                  })
                )
              }
            >
              私聊自检
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null || snapshot.connectionStatus !== 'connected'}
              onPress={() =>
                void runAction(
                  'syncShortcuts',
                  'overview',
                  () => plugin.request('tuitui.syncShortcuts'),
                  (res) => ({
                    tab: 'overview',
                    tone: res.ok ? 'success' : 'warning',
                    title: res.ok ? '快捷指令已同步' : '同步失败',
                    message: res.ok ? `已同步 ${res.count} 条推推快捷指令。` : res.error || '同步失败'
                  })
                )
              }
            >
              同步指令
            </Button>
            {selfCheck ? <Badge tone={selfCheckTone}>{selfCheckLabel}</Badge> : null}
          </Row>
        </Stack>
      </Card>

      <Card
        title={allReady ? '快速配置向导（已就绪）' : '3 步快速配置向导'}
        description={
          allReady ? '基础接入已完成，点击各步骤可随时修改配置。' : '按顺序完成下面 3 步即可开始在推推对话。'
        }
      >
        <Stack gap="sm">
          {/* Step 1: Credentials & Connect (inline!) */}
          <Collapsible
            title={`${step1Done ? '✅' : '1️⃣'} 第 1 步：配置推推机器人凭据并连接`}
            description={
              step1Done
                ? `已在线 · AppID ${snapshot.settings.appId}`
                : '填写推推机器人 AppID 与 AppSecret，保存并建立长连接'
            }
            defaultOpen={!step1Done}
          >
            <Stack gap="sm">
              <Input
                label="AppID"
                value={appId}
                placeholder="例如 867603246"
                onChange={(val) => set(credAppIdAtom, val)}
              />
              <Input
                label={snapshot.hasAppSecret ? 'AppSecret（已加密保存，留空不变）' : 'AppSecret'}
                type="password"
                value={appSecret}
                placeholder="输入机器人 AppSecret"
                onChange={(val) => set(credAppSecretAtom, val)}
              />
              <Collapsible title="高级：自定义 API / WebSocket 地址" defaultOpen={false}>
                <Stack gap="xs">
                  <Input
                    label="API Base URL"
                    value={apiBaseUrl}
                    placeholder={DEFAULT_API_BASE_URL}
                    onChange={(val) => set(credApiBaseUrlAtom, val)}
                  />
                  <Input
                    label="WebSocket Base URL"
                    value={wsBaseUrl}
                    placeholder={DEFAULT_WS_BASE_URL}
                    onChange={(val) => set(credWsBaseUrlAtom, val)}
                  />
                </Stack>
              </Collapsible>
              <Row gap="xs" wrap>
                <Button
                  variant="solid"
                  tone="accent"
                  disabled={busy !== null || !appId.trim()}
                  onPress={() =>
                    void runAction(
                      'saveAndConnect',
                      'overview',
                      async () => {
                        await plugin.request('tuitui.saveCredentials', {
                          appId: appId.trim(),
                          ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
                          apiBaseUrl: apiBaseUrl.trim() || DEFAULT_API_BASE_URL,
                          wsBaseUrl: wsBaseUrl.trim() || DEFAULT_WS_BASE_URL
                        })
                        return plugin.request('tuitui.connect')
                      },
                      (next) => {
                        applySnapshot(next)
                        set(credAppSecretAtom, '')
                        return {
                          tab: 'overview',
                          tone: next.connectionStatus === 'connected' ? 'success' : 'accent',
                          title: '凭据已保存',
                          message:
                            next.connectionStatus === 'connected'
                              ? '已成功连接到推推长连接！'
                              : '凭据已加密保存，正在连接推推...'
                        }
                      }
                    )
                  }
                >
                  保存并连接
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy !== null}
                  onPress={() =>
                    void runAction(
                      'testConnection',
                      'overview',
                      () => plugin.request('tuitui.testConnection'),
                      (res) => ({
                        tab: 'overview',
                        tone: res.ok ? 'success' : 'danger',
                        title: res.ok ? '凭据有效' : '验证失败',
                        message: res.ok
                          ? `机器人：${res.bot?.name || res.bot?.appId || '已连通'}`
                          : res.error || '请检查凭据'
                      })
                    )
                  }
                >
                  仅测试凭据
                </Button>
              </Row>
            </Stack>
          </Collapsible>

          <Separator />

          {/* Step 2: Claim Admin (/pair) */}
          <Collapsible
            title={`${step2Done ? '✅' : '2️⃣'} 第 2 步：管理员认主 (/pair)`}
            description={
              step2Done
                ? `已认主：${snapshot.adminUsersResolved.map(formatUserLabel).join('、')}`
                : '生成 6 位配对码，在推推私聊机器人发送即可成为管理员'
            }
            defaultOpen={step1Done && !step2Done}
          >
            <Stack gap="sm">
              {snapshot.pairing.active && snapshot.pairing.code ? (
                <Stack gap="xs">
                  <CodeView label="认主指令" language="text" code={`/pair ${snapshot.pairing.code}`} />
                  <Text size="sm" muted>
                    私聊推推机器人发送上方指令（有效期至 {formatTime(snapshot.pairing.expiresAt)}）。
                  </Text>
                </Stack>
              ) : null}
              <Row gap="xs" wrap>
                <Button
                  variant="solid"
                  tone="accent"
                  disabled={busy !== null}
                  onPress={() =>
                    void runAction(
                      'generatePairCode',
                      'overview',
                      () => plugin.request('tuitui.generatePairCode'),
                      (pairing) => ({
                        tab: 'overview',
                        tone: 'accent',
                        title: '配对码已生成',
                        message: pairing.code
                          ? `请在推推私聊机器人发送 /pair ${pairing.code}`
                          : '生成失败'
                      })
                    )
                  }
                >
                  生成 6 位配对码
                </Button>
                {snapshot.pairing.active ? (
                  <Button
                    variant="outline"
                    tone="danger"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction('clearPairCode', 'overview', () =>
                        plugin.request('tuitui.clearPairCode')
                      )
                    }
                  >
                    作废
                  </Button>
                ) : null}
              </Row>
            </Stack>
          </Collapsible>

          <Separator />

          {/* Step 3: Bind Orca Bot (compact quick form + collapsible CLI commands) */}
          <Collapsible
            title={`${step3Done ? '✅' : '3️⃣'} 第 3 步：接入 Orca Bot`}
            description={
              step3Done
                ? `默认 Bot：${snapshot.settings.defaultBotName || defaultRoute?.name || '已配置'}（${routeBadge.label}）`
                : '挂载 MCP 工具、创建 Webhook 自动化，并把 URL 贴到下面'
            }
            defaultOpen={step1Done && step2Done && !step3Done}
          >
            <Stack gap="sm">
              <Input
                label="目标 Orca Bot 名称"
                value={quickBotName}
                placeholder="例如 Leader 或 MyBot"
                onChange={(val) => set(quickBotNameAtom, val)}
              />
              <Input
                label="Orca 自动化 Webhook URL"
                value={quickBotWebhook}
                placeholder="粘贴自动化卡片 Copy URL 的地址 (https://...)"
                onChange={(val) => set(quickBotWebhookAtom, val)}
              />
              <Button
                variant="solid"
                tone="accent"
                disabled={busy !== null || !quickBotName.trim() || !quickBotWebhook.trim()}
                onPress={() =>
                  void runAction(
                    'quickSaveRoute',
                    'overview',
                    () =>
                      plugin.request('tuitui.upsertBotRoute', {
                        name: quickBotName.trim(),
                        webhookUrl: quickBotWebhook.trim(),
                        enabled: true,
                        setDefault: true
                      }),
                    () => {
                      set(quickBotWebhookAtom, '')
                      return {
                        tab: 'overview',
                        tone: 'success',
                        title: '默认 Bot 已保存',
                        message: `已保存并设「${quickBotName.trim()}」为默认 Bot，现在可在推推发一句“测试”完成验证。`
                      }
                    }
                  )
                }
              >
                保存并设为默认 Bot
              </Button>

              <Collapsible
                title="查看一次性终端命令（挂载 MCP & 创建自动化）"
                defaultOpen={false}
              >
                <Stack gap="sm">
                  <Text size="sm" muted>
                    1) 挂载本地 HTTP MCP 工具（升级插件无感）：
                  </Text>
                  <CodeView
                    label="挂载 MCP 工具命令"
                    language="bash"
                    code={buildMcpToolCommand(mcpUrl, wizardBotName)}
                  />
                  <Text size="sm" muted>
                    2) 创建 webhook.call 自动化后点卡片「复制 URL」贴回上方：
                  </Text>
                  <CodeView
                    label="创建 Webhook 自动化命令"
                    language="bash"
                    code={buildAutomationCommand(wizardBotName)}
                  />
                </Stack>
              </Collapsible>
            </Stack>
          </Collapsible>
        </Stack>
      </Card>
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Tab 2: People & Group Allowlist (Real Name / Group Name Search & Selection)
// -----------------------------------------------------------------------------

function renderAccessTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const keyword = read(userSearchKeywordAtom)
  const searchResults = read(userSearchResultsAtom)
  const searchEmpty = read(userSearchEmptyAtom)
  const robotGroups = read(robotGroupsAtom)
  const robotGroupsLoaded = read(robotGroupsLoadedAtom)
  const pickerGroupId = read(memberPickerGroupIdAtom)
  const pickerMembers = read(memberPickerListAtom)
  const manualAccounts = read(memberManualInputAtom)
  const isOnline = snapshot.connectionStatus === 'connected'

  const doSearchUsers = () => {
    const q = read(userSearchKeywordAtom).trim()
    if (!q) return
    void runAction(
      'searchUsers',
      'access',
      () => plugin.request('tuitui.searchUsers', { keyword: q }),
      (res) => {
        if (!res.ok) {
          set(userSearchResultsAtom, [])
          set(userSearchEmptyAtom, false)
          return {
            tab: 'access',
            tone: 'danger',
            title: '搜索同事失败',
            message: res.error || '请确认机器人在线'
          }
        }
        set(userSearchResultsAtom, res.users)
        set(userSearchEmptyAtom, res.users.length === 0)
        return null
      }
    )
  }

  return (
    <Stack gap="md">
      {renderFeedback('access')}

      {/* People allowlist with real user search */}
      <Card
        title="人员权限（按姓名搜索）"
        description="底层保存唯一账号 ID，界面展示真实姓名；支持搜同事一键设为管理员或白名单操作员。"
      >
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Input
              label="搜索推推同事（姓名或账号）"
              value={keyword}
              placeholder="输入同事姓名或账号后回车"
              onChange={(val) => set(userSearchKeywordAtom, val)}
              onSubmit={() => doSearchUsers()}
            />
            <Button
              variant="outline"
              disabled={busy !== null || !isOnline || !keyword.trim()}
              onPress={() => doSearchUsers()}
            >
              搜索
            </Button>
          </Row>

          {searchEmpty ? (
            <Text size="sm" muted>
              未搜到匹配的推推同事，请换个关键词试试。
            </Text>
          ) : null}

          {searchResults.length > 0 ? (
            <Stack gap="xs">
              {searchResults.slice(0, 10).map((u) => (
                <Row key={u.account} justify="between" align="center" gap="xs" wrap>
                  <Stack gap="none">
                    <Text weight="medium" size="sm">
                      {formatUserLabel(u)}
                    </Text>
                    {u.dept ? (
                      <Text size="xs" muted>
                        {u.dept}
                      </Text>
                    ) : null}
                  </Stack>
                  <Row gap="xs">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== null}
                      onPress={() =>
                        void runAction(
                          `add-admin-${u.account}`,
                          'access',
                          () =>
                            plugin.request('tuitui.addAccountAccess', {
                              account: u.account,
                              role: 'admin',
                              name: u.name
                            }),
                          (next) => {
                            applySnapshot(next)
                            return {
                              tab: 'access',
                              tone: 'success',
                              title: '已添加管理员',
                              message: `${formatUserLabel(u)} 已加入管理员列表。`
                            }
                          }
                        )
                      }
                    >
                      设为管理员
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null}
                      onPress={() =>
                        void runAction(
                          `add-op-${u.account}`,
                          'access',
                          () =>
                            plugin.request('tuitui.addAccountAccess', {
                              account: u.account,
                              role: 'operator',
                              name: u.name
                            }),
                          (next) => {
                            applySnapshot(next)
                            return {
                              tab: 'access',
                              tone: 'success',
                              title: '已加入白名单',
                              message: `${formatUserLabel(u)} 已加入白名单账号。`
                            }
                          }
                        )
                      }
                    >
                      加白名单
                    </Button>
                  </Row>
                </Row>
              ))}
            </Stack>
          ) : null}

          <Separator />

          <Text weight="medium" size="sm">
            管理员 ({snapshot.adminUsersResolved.length})
          </Text>
          {snapshot.adminUsersResolved.length === 0 ? (
            <Text size="sm" muted>
              尚未配置管理员（可在上方搜索添加，或在向导页用 /pair 认主）。
            </Text>
          ) : (
            <Stack gap="xs">
              {snapshot.adminUsersResolved.map((u) => (
                <Row key={`admin-${u.account}`} justify="between" align="center" gap="xs">
                  <Badge tone="accent">{formatUserLabel(u)}</Badge>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `rm-admin-${u.account}`,
                        'access',
                        () =>
                          plugin.request('tuitui.removeAccountAccess', {
                            account: u.account,
                            role: 'admin'
                          }),
                        (next) => applySnapshot(next)
                      )
                    }
                  >
                    移出
                  </Button>
                </Row>
              ))}
            </Stack>
          )}

          <Text weight="medium" size="sm">
            白名单账号 ({snapshot.allowedAccountsResolved.length})
          </Text>
          {snapshot.allowedAccountsResolved.length === 0 ? (
            <Text size="sm" muted>
              暂无额外白名单账号（管理员默认拥有全部权限）。
            </Text>
          ) : (
            <Stack gap="xs">
              {snapshot.allowedAccountsResolved.map((u) => (
                <Row key={`op-${u.account}`} justify="between" align="center" gap="xs">
                  <Badge tone="neutral">{formatUserLabel(u)}</Badge>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `rm-op-${u.account}`,
                        'access',
                        () =>
                          plugin.request('tuitui.removeAccountAccess', {
                            account: u.account,
                            role: 'operator'
                          }),
                        (next) => applySnapshot(next)
                      )
                    }
                  >
                    移出
                  </Button>
                </Row>
              ))}
            </Stack>
          )}
        </Stack>
      </Card>

      {/* Robot groups live lookup + one-click allowlist */}
      <Card
        title="机器人所在的群聊（按群名勾选加白）"
        description="无需手抄 groupId：拉取机器人已加入的全部群聊，直接按群名一键加入或移出白名单。"
      >
        <Stack gap="sm">
          <Button
            variant="outline"
            disabled={busy !== null || !isOnline}
            onPress={() =>
              void runAction(
                'listRobotGroups',
                'access',
                () => plugin.request('tuitui.listRobotGroups'),
                (res) => {
                  if (!res.ok) {
                    return {
                      tab: 'access',
                      tone: 'danger',
                      title: '拉取群聊失败',
                      message: res.error || '请确认机器人在线'
                    }
                  }
                  set(robotGroupsAtom, res.groups)
                  set(robotGroupsLoadedAtom, true)
                  return null
                }
              )
            }
          >
            {robotGroupsLoaded ? `刷新机器人所在群 (${robotGroups.length})` : '拉取机器人所在群聊'}
          </Button>

          {robotGroupsLoaded && robotGroups.length === 0 ? (
            <Text size="sm" muted>
              机器人当前还没有加入任何推推群聊。
            </Text>
          ) : null}

          {robotGroups.length > 0 ? (
            <Stack gap="xs">
              {robotGroups.map((g) => (
                <Row key={g.groupId} justify="between" align="center" gap="xs" wrap>
                  <Stack gap="none">
                    <Text weight="medium" size="sm">
                      {g.name}
                    </Text>
                    <Text size="xs" muted>
                      ID: {g.groupId}
                    </Text>
                  </Stack>
                  <Button
                    variant={g.inAllowlist ? 'ghost' : 'solid'}
                    tone={g.inAllowlist ? 'danger' : 'accent'}
                    size="sm"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `toggle-grp-${g.groupId}`,
                        'access',
                        () =>
                          plugin.request('tuitui.setGroupAllowlist', {
                            groupId: g.groupId,
                            name: g.name,
                            enabled: !g.inAllowlist
                          }),
                        (next) => {
                          applySnapshot(next)
                          return {
                            tab: 'access',
                            tone: 'success',
                            title: g.inAllowlist ? '已移出群白名单' : '已加入群白名单',
                            message: `群「${g.name}」白名单状态已更新。`
                          }
                        }
                      )
                    }
                  >
                    {g.inAllowlist ? '移出白名单' : '加入白名单'}
                  </Button>
                </Row>
              ))}
            </Stack>
          ) : null}
        </Stack>
      </Card>

      {/* Group reply mode & per-target member read-only controls */}
      <Card
        title="群聊隐私策略与只读成员权限"
        description="控制群/频道回复去向，并可按真实群成员列表点选开放只读提问。"
      >
        <Stack gap="sm">
          <Select
            label="群聊 / 频道回复模式"
            value={snapshot.settings.groupReplyMode}
            options={GROUP_REPLY_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(val) =>
              void runAction(
                'setGroupReplyMode',
                'access',
                () =>
                  plugin.request('tuitui.setGroupReplyMode', {
                    mode: val === 'owner-dm' ? 'owner-dm' : 'in-place'
                  }),
                (next) => {
                  applySnapshot(next)
                  return {
                    tab: 'access',
                    tone: 'success',
                    title: '回复模式已更新',
                    message:
                      val === 'owner-dm'
                        ? '已切换为私密模式：群内零公开痕迹，结果私信回传给管理员。'
                        : '已切换为原地回复模式 (in-place)。'
                  }
                }
              )
            }
          />

          <Switch
            label="允许管理员在非白名单群 / 频道单次 @ 机器人（unl_）"
            checked={snapshot.settings.allowOwnerInUnlistedGroups}
            onChange={(checked) =>
              void runAction(
                'setOwnerUnlistedGroupAccess',
                'access',
                () =>
                  plugin.request('tuitui.setOwnerUnlistedGroupAccess', {
                    enabled: checked
                  }),
                (next) => applySnapshot(next)
              )
            }
          />

          <Separator />

          <Text weight="medium" size="sm">
            已加白名单的群 / Teams 频道 ({snapshot.allowedTargets.length})
          </Text>

          {snapshot.allowedTargets.length === 0 ? (
            <Text size="sm" muted>
              暂无白名单群或频道。请点击上方「拉取机器人所在群聊」一键添加，或在 Teams 频道 @ 机器人后从下方加入。
            </Text>
          ) : (
            <Stack gap="sm">
              {snapshot.allowedTargets.map((target) => {
                const isPicking = pickerGroupId === target.id
                const allowedMemberSet = new Set(target.allowedMembers.map((a) => a.toLowerCase()))
                return (
                  <Card
                    key={`${target.kind}:${target.id}`}
                    title={target.name || target.id}
                    description={`${target.kind === 'group' ? '群聊' : 'Teams 频道'} · ID: ${target.id}`}
                  >
                    <Stack gap="xs">
                      <Switch
                        label="允许本群/频道全员只读 @ 提问"
                        checked={target.allowAllMembers}
                        disabled={busy !== null}
                        onChange={(checked) =>
                          void runAction(
                            `member-all-${target.id}`,
                            'access',
                            () =>
                              plugin.request('tuitui.setGroupMemberAccess', {
                                targetId: target.id,
                                enabled: checked
                              }),
                            (next) => applySnapshot(next)
                          )
                        }
                      />

                      <Row gap="xs" wrap>
                        {target.kind === 'group' ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy !== null || !isOnline}
                            onPress={() => {
                              set(memberPickerGroupIdAtom, target.id)
                              set(memberManualInputAtom, target.allowedMembers.join(', '))
                              void runAction(
                                `load-members-${target.id}`,
                                'access',
                                () =>
                                  plugin.request('tuitui.listGroupMembers', {
                                    groupId: target.targetId
                                  }),
                                (res) => {
                                  if (!res.ok) {
                                    set(memberPickerListAtom, [])
                                    return {
                                      tab: 'access',
                                      tone: 'warning',
                                      title: '拉取群成员失败',
                                      message: res.error || '可改用下方手动输入账号'
                                    }
                                  }
                                  set(memberPickerListAtom, res.members)
                                  return null
                                }
                              )
                            }}
                          >
                            {target.allowedMemberCount > 0
                              ? `选群成员 (${target.allowedMemberCount})`
                              : '选群成员开放只读'}
                          </Button>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy !== null}
                            onPress={() => {
                              set(memberPickerGroupIdAtom, target.id)
                              set(memberPickerListAtom, [])
                              set(memberManualInputAtom, target.allowedMembers.join(', '))
                            }}
                          >
                            按人白名单 ({target.allowedMemberCount})
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          tone="danger"
                          size="sm"
                          disabled={busy !== null}
                          onPress={() =>
                            void runAction(
                              `rm-target-${target.id}`,
                              'access',
                              () =>
                                plugin.request('tuitui.removeAllowedTarget', {
                                  kind: target.kind,
                                  id: target.id
                                }),
                              (next) => applySnapshot(next)
                            )
                          }
                        >
                          移出白名单
                        </Button>
                      </Row>

                      {isPicking ? (
                        <Stack gap="xs">
                          {pickerMembers.length > 0 ? (
                            <Stack gap="xs">
                              <Text size="xs" muted>
                                点击同事切换该群的「按人只读白名单」（保存时自动收窄关闭全员开关）：
                              </Text>
                              {pickerMembers
                                .filter((m) => !m.isBot)
                                .slice(0, 25)
                                .map((m) => {
                                  const selected = allowedMemberSet.has(m.account.toLowerCase())
                                  return (
                                    <Row key={m.account} justify="between" align="center" gap="xs">
                                      <Stack gap="none">
                                        <Text size="sm">
                                          {m.name} ({m.account})
                                        </Text>
                                        {m.dept.length > 0 ? (
                                          <Text size="xs" muted>
                                            {m.dept.join(' / ')}
                                          </Text>
                                        ) : null}
                                      </Stack>
                                      <Button
                                        variant={selected ? 'ghost' : 'outline'}
                                        tone={selected ? 'danger' : 'accent'}
                                        size="sm"
                                        disabled={busy !== null}
                                        onPress={() => {
                                          const nextAccounts = selected
                                            ? target.allowedMembers.filter(
                                                (a) => a.toLowerCase() !== m.account.toLowerCase()
                                              )
                                            : [...target.allowedMembers, m.account]
                                          void runAction(
                                            `toggle-mem-${target.id}-${m.account}`,
                                            'access',
                                            () =>
                                              plugin.request('tuitui.setGroupMemberAllowlist', {
                                                targetId: target.id,
                                                accounts: nextAccounts
                                              }),
                                            (next) => {
                                              applySnapshot(next)
                                              set(memberManualInputAtom, nextAccounts.join(', '))
                                            }
                                          )
                                        }}
                                      >
                                        {selected ? '移出' : '允许'}
                                      </Button>
                                    </Row>
                                  )
                                })}
                            </Stack>
                          ) : null}

                          <Input
                            label="手动编辑账号（逗号分隔）"
                            value={manualAccounts}
                            placeholder="alice, bob"
                            onChange={(val) => set(memberManualInputAtom, val)}
                          />
                          <Row gap="xs">
                            <Button
                              variant="solid"
                              tone="accent"
                              size="sm"
                              disabled={busy !== null}
                              onPress={() =>
                                void runAction(
                                  `save-mem-${target.id}`,
                                  'access',
                                  () =>
                                    plugin.request('tuitui.setGroupMemberAllowlist', {
                                      targetId: target.id,
                                      accounts: manualAccounts
                                        .split(/[,;\r\n]+/)
                                        .map((s) => s.trim())
                                        .filter(Boolean)
                                    }),
                                  (next) => {
                                    applySnapshot(next)
                                    set(memberPickerGroupIdAtom, '')
                                    set(memberPickerListAtom, [])
                                  }
                                )
                              }
                            >
                              保存
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onPress={() => {
                                set(memberPickerGroupIdAtom, '')
                                set(memberPickerListAtom, [])
                              }}
                            >
                              收起
                            </Button>
                          </Row>
                        </Stack>
                      ) : null}
                    </Stack>
                  </Card>
                )
              })}
            </Stack>
          )}
        </Stack>
      </Card>

      {/* Discovered groups / Teams channels */}
      {snapshot.discoveredTargets.length > 0 ? (
        <Card
          title={`新发现的群 / Teams 频道 (${snapshot.discoveredTargets.length})`}
          description="有人在未加白名单的群或 Teams 频道 @ 机器人时自动记录（不存正文），点击一键加入白名单。"
        >
          <Stack gap="sm">
            {snapshot.discoveredTargets.map((item) => (
              <Row key={item.id} justify="between" align="center" gap="sm" wrap>
                <Stack gap="none">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone="neutral">
                      {item.kind === 'group' ? '群聊' : 'Teams 频道'}
                    </Badge>
                    <Text weight="medium" size="sm">
                      {item.name || item.targetId}
                    </Text>
                    {item.adminMentioned ? <Badge tone="accent">管理员 @过</Badge> : null}
                  </Row>
                  <Text size="xs" muted>
                    提及 {item.mentions} 次 · {formatTime(item.lastSeenAt)}
                  </Text>
                </Stack>
                <Row gap="xs">
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `allow-${item.id}`,
                        'access',
                        () => plugin.request('tuitui.allowDiscoveredTarget', { id: item.id }),
                        (next) => applySnapshot(next)
                      )
                    }
                  >
                    加入白名单
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `dismiss-${item.id}`,
                        'access',
                        () => plugin.request('tuitui.dismissDiscoveredTarget', { id: item.id }),
                        (next) => applySnapshot(next)
                      )
                    }
                  >
                    忽略
                  </Button>
                </Row>
              </Row>
            ))}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Tab 3: Bot Routes & Conversation Bindings
// -----------------------------------------------------------------------------

function renderBindingsTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const routeName = read(routeNameAtom)
  const routeWebhook = read(routeWebhookAtom)
  const routeDesc = read(routeDescAtom)
  const routeEnabled = read(routeEnabledAtom)
  const routeSetDefault = read(routeSetDefaultAtom)
  const selectedRoute = read(selectedRouteNameAtom)

  const routeRows: TableRow[] = snapshot.botRoutes.map((route) => {
    const badge = getRouteVerificationDisplay(route)
    return {
      key: route.name,
      cells: {
        name: route.isDefault ? `★ ${route.name}` : route.name,
        status: badge.label,
        enabled: route.enabled ? '启用' : '禁用',
        webhook: route.webhookPreview || '****'
      }
    }
  })

  const bindingRows: TableRow[] = snapshot.bindings.map((b) => ({
    key: b.id,
    cells: {
      kind: kindLabel(b.kind),
      labelTarget: b.label !== b.targetId ? `${b.label} (${b.targetId})` : b.targetId,
      botName: b.botName
    }
  }))

  const botSelectOptions = snapshot.botRoutes.map((r) => ({
    value: r.name,
    label: `${r.name}${r.isDefault ? ' ★' : ''}${r.enabled ? '' : ' (已禁用)'}`
  }))

  const bindingKind = read(bindingKindAtom)
  const bindingTargetId = read(bindingTargetIdAtom)
  const bindingTeamId = read(bindingTeamIdAtom)
  const bindingLabel = read(bindingLabelAtom)
  const bindingBotName = read(bindingBotNameAtom)
  const bindingAutoReplyTeams = read(bindingAutoReplyTeamsAtom)
  const selectedBindingId = read(selectedBindingIdAtom)

  return (
    <Stack gap="md">
      {renderFeedback('bindings')}

      <Card
        title={`Orca Bot 路由 (${snapshot.botRoutes.length})`}
        description="支持多 Bot：消息默认发往带 ★ 的默认 Bot，也可用 /<BotName> 指定。"
      >
        <Stack gap="sm">
          {routeRows.length === 0 ? (
            <EmptyState
              title="尚未配置 Orca Bot 路由"
              description="在下方填写 Bot 名称并粘贴自动化卡片的 Webhook URL。"
            />
          ) : (
            <Table
              label="Orca Bot 路由列表"
              columns={[...ROUTE_COLUMNS]}
              rows={routeRows}
              selectionMode="single"
              selected={selectedRoute ? [selectedRoute] : []}
              onSelectionChange={({ keys }) => {
                const picked = keys[0]
                if (!picked) {
                  resetRouteForm()
                  return
                }
                const found = snapshot.botRoutes.find((r) => r.name === picked)
                if (found) selectRouteForEdit(found)
              }}
            />
          )}

          <Separator />

          <Input
            label="Bot 名称"
            value={routeName}
            placeholder="例如 Leader、Coder"
            onChange={(val) => set(routeNameAtom, val)}
          />
          <Input
            label={selectedRoute ? 'Webhook URL（留空不变）' : 'Webhook URL'}
            value={routeWebhook}
            placeholder="粘贴自动化卡片 Copy URL 的地址"
            onChange={(val) => set(routeWebhookAtom, val)}
          />
          <Input
            label="备注（可选）"
            value={routeDesc}
            placeholder="简短说明用途"
            onChange={(val) => set(routeDescAtom, val)}
          />
          <Row gap="md" wrap>
            <Switch
              label="启用"
              checked={routeEnabled}
              onChange={(val) => set(routeEnabledAtom, val)}
            />
            <Switch
              label="设为默认 Bot"
              checked={routeSetDefault}
              onChange={(val) => set(routeSetDefaultAtom, val)}
            />
          </Row>
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone="accent"
              disabled={busy !== null || !routeName.trim() || (!selectedRoute && !routeWebhook.trim())}
              onPress={() =>
                void runAction(
                  'upsertBotRoute',
                  'bindings',
                  () =>
                    plugin.request('tuitui.upsertBotRoute', {
                      name: routeName.trim(),
                      webhookUrl: routeWebhook.trim() || undefined,
                      description: routeDesc.trim() || undefined,
                      enabled: routeEnabled,
                      setDefault: routeSetDefault
                    }),
                  () => {
                    const savedName = routeName.trim()
                    resetRouteForm()
                    return {
                      tab: 'bindings',
                      tone: 'success',
                      title: 'Bot 路由已保存',
                      message: `路由 ${savedName} 已保存。`
                    }
                  }
                )
              }
            >
              {selectedRoute ? '更新路由' : '添加路由'}
            </Button>
            {selectedRoute ? (
              <Button
                variant="outline"
                tone="danger"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'removeBotRoute',
                    'bindings',
                    () => plugin.request('tuitui.removeBotRoute', { name: selectedRoute }),
                    () => {
                      resetRouteForm()
                      return {
                        tab: 'bindings',
                        tone: 'warning',
                        title: '已删除路由',
                        message: '路由已移除。'
                      }
                    }
                  )
                }
              >
                删除
              </Button>
            ) : null}
            {selectedRoute ? (
              <Button variant="ghost" onPress={() => resetRouteForm()}>
                取消
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>

      <Collapsible
        title={`专属会话绑定 (${snapshot.bindings.length})`}
        description="可选：为某个私聊、群聊或 Teams 频道固定特定 Bot"
        defaultOpen={snapshot.bindings.length > 0}
      >
        <Stack gap="sm">
          {bindingRows.length > 0 ? (
            <Table
              label="活跃绑定列表"
              columns={[...BINDING_COLUMNS]}
              rows={bindingRows}
              selectionMode="single"
              selected={selectedBindingId ? [selectedBindingId] : []}
              onSelectionChange={({ keys }) => {
                const picked = keys[0]
                if (!picked) {
                  resetBindingForm(snapshot.settings.defaultBotName)
                  return
                }
                const found = snapshot.bindings.find((b) => b.id === picked)
                if (found) selectBindingForEdit(found)
              }}
            />
          ) : null}

          <Select
            label="会话类型"
            value={bindingKind}
            options={KIND_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(val) => set(bindingKindAtom, val as ConversationKind)}
          />
          {bindingKind === 'channel' ? (
            <Input
              label="Teams Team ID"
              value={bindingTeamId}
              placeholder="team_xxxx"
              onChange={(val) => set(bindingTeamIdAtom, val)}
            />
          ) : null}
          <Input
            label={
              bindingKind === 'direct'
                ? '用户账号'
                : bindingKind === 'group'
                  ? '群 ID'
                  : 'Teams Channel ID'
            }
            value={bindingTargetId}
            placeholder="输入目标 ID"
            onChange={(val) => set(bindingTargetIdAtom, val)}
          />
          <Input
            label="显示名称（可选）"
            value={bindingLabel}
            placeholder="备注名"
            onChange={(val) => set(bindingLabelAtom, val)}
          />
          {botSelectOptions.length > 0 ? (
            <Select
              label="目标 Bot"
              value={bindingBotName || botSelectOptions[0].value}
              options={botSelectOptions}
              onChange={(val) => set(bindingBotNameAtom, val)}
            />
          ) : (
            <Input
              label="目标 Bot"
              value={bindingBotName}
              placeholder="请先添加 Bot 路由"
              onChange={(val) => set(bindingBotNameAtom, val)}
            />
          )}
          {bindingKind === 'channel' ? (
            <Switch
              label="Teams 频道 @ 提及自动转发"
              checked={bindingAutoReplyTeams}
              onChange={(val) => set(bindingAutoReplyTeamsAtom, val)}
            />
          ) : null}
          <Row gap="xs">
            <Button
              variant="solid"
              tone="accent"
              disabled={
                busy !== null ||
                !bindingTargetId.trim() ||
                !(bindingBotName.trim() || botSelectOptions[0]?.value)
              }
              onPress={() => {
                const chosenBot = bindingBotName.trim() || botSelectOptions[0]?.value || ''
                void runAction(
                  'upsertBinding',
                  'bindings',
                  () =>
                    plugin.request('tuitui.upsertBinding', {
                      ...(read(bindingEditIdAtom) ? { id: read(bindingEditIdAtom) } : {}),
                      kind: bindingKind,
                      targetId: bindingTargetId.trim(),
                      ...(bindingKind === 'channel' && bindingTeamId.trim()
                        ? { teamId: bindingTeamId.trim() }
                        : {}),
                      label: bindingLabel.trim() || bindingTargetId.trim(),
                      botName: chosenBot,
                      ...(bindingKind === 'channel'
                        ? { autoReplyTeamsPost: bindingAutoReplyTeams }
                        : {})
                    }),
                  () => {
                    resetBindingForm(snapshot.settings.defaultBotName)
                    return {
                      tab: 'bindings',
                      tone: 'success',
                      title: '绑定已保存',
                      message: `已绑定到 ${chosenBot}。`
                    }
                  }
                )
              }}
            >
              {selectedBindingId ? '更新绑定' : '保存绑定'}
            </Button>
            {selectedBindingId ? (
              <Button
                variant="outline"
                tone="danger"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'removeBinding',
                    'bindings',
                    () => plugin.request('tuitui.removeBinding', { id: selectedBindingId }),
                    () => {
                      resetBindingForm(snapshot.settings.defaultBotName)
                    }
                  )
                }
              >
                删除
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Tab 4: Diagnostics, Test Message & Audit Logs
// -----------------------------------------------------------------------------

function renderDiagnosticsTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const diagJson = read(diagnosticsJsonAtom)
  const mcpItems: KeyValueItem[] = [
    { label: 'MCP 地址', value: snapshot.mcpServer.url || DEFAULT_MCP_URL, code: true },
    { label: '状态', value: snapshot.mcpServer.running ? '运行中 (13 工具)' : '未运行' },
    {
      label: '最近调用',
      value: snapshot.mcpLastSeenAt ? formatTime(snapshot.mcpLastSeenAt) : '无'
    }
  ]

  const logRows: TableRow[] = snapshot.auditLogs.slice(0, 60).map((entry) => ({
    key: entry.id,
    cells: {
      time: formatTime(entry.timestamp),
      level: entry.level.toUpperCase(),
      category: entry.category,
      summary: entry.message
    }
  }))

  return (
    <Stack gap="md">
      {renderFeedback('diagnostics')}

      <Card title="本地 MCP 与脱敏诊断">
        <Stack gap="sm">
          <KeyValue label="MCP 状态" items={mcpItems} />
          <Row gap="xs" wrap>
            <Button
              variant="outline"
              disabled={busy !== null}
              onPress={() =>
                void runAction(
                  'exportDiagnostics',
                  'diagnostics',
                  () => plugin.request('tuitui.exportDiagnostics'),
                  (bundle) => {
                    set(diagnosticsJsonAtom, JSON.stringify(bundle, null, 2))
                    return {
                      tab: 'diagnostics',
                      tone: 'success',
                      title: '诊断包已生成',
                      message: '已剥离密钥、账号、群名与消息正文。'
                    }
                  }
                )
              }
            >
              导出脱敏诊断 JSON
            </Button>
            <Button
              variant="ghost"
              disabled={busy !== null || snapshot.auditLogs.length === 0}
              onPress={() =>
                void runAction('clearAuditLogs', 'diagnostics', () =>
                  plugin.request('tuitui.clearAuditLogs')
                )
              }
            >
              清空日志
            </Button>
          </Row>
          {diagJson ? <CodeView label="脱敏诊断 JSON" language="json" code={diagJson} /> : null}
        </Stack>
      </Card>

      <Collapsible title="发送测试消息" defaultOpen={false}>
        <Stack gap="sm">
          <Select
            label="目标类型"
            value={read(testTargetTypeAtom)}
            options={TEST_TARGET_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(val) => set(testTargetTypeAtom, val === 'group' ? 'group' : 'account')}
          />
          <Input
            label="目标账号或群 ID"
            value={read(testTargetIdAtom)}
            placeholder="例如 alice 或 group_123"
            onChange={(val) => set(testTargetIdAtom, val)}
          />
          <Input
            label="测试文本（可选）"
            value={read(testMessageTextAtom)}
            placeholder="留空发送默认连通性测试文本"
            onChange={(val) => set(testMessageTextAtom, val)}
          />
          <Button
            variant="outline"
            disabled={
              busy !== null ||
              snapshot.connectionStatus !== 'connected' ||
              !read(testTargetIdAtom).trim()
            }
            onPress={() =>
              void runAction(
                'sendTestMessage',
                'diagnostics',
                () =>
                  plugin.request('tuitui.sendTestMessage', {
                    targetType: read(testTargetTypeAtom),
                    targetId: read(testTargetIdAtom).trim(),
                    text: read(testMessageTextAtom).trim() || undefined
                  }),
                (res) => ({
                  tab: 'diagnostics',
                  tone: res.ok ? 'success' : 'danger',
                  title: res.ok ? '已发送' : '发送失败',
                  message: res.ok ? '推推下行发送正常。' : res.error || '发送失败'
                })
              )
            }
          >
            发送测试消息
          </Button>
        </Stack>
      </Collapsible>

      <Card title={`审计日志 (${snapshot.auditLogs.length})`}>
        {logRows.length === 0 ? (
          <EmptyState title="暂无审计日志" description="连接、配对、派发与 MCP 事件会记录于此。" />
        ) : (
          <Table label="审计日志列表" columns={[...AUDIT_LOG_COLUMNS]} rows={logRows} />
        )}
      </Card>
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Panel Root Component
// -----------------------------------------------------------------------------

export function setup(ctx: PanelContext) {
  void refreshState()
  const offState = plugin.on('tuitui.stateChanged', (next: PluginStateSnapshot) => {
    applySnapshot(next)
    set(loadingAtom, false)
  })
  const offLog = plugin.on('tuitui.logAppended', (entry: AuditLogEntry) => {
    update(stateAtom, (prev) => {
      if (!prev) return prev
      const nextLogs = [entry, ...prev.auditLogs.filter((l) => l.id !== entry.id)].slice(
        0,
        MAX_AUDIT_LOGS
      )
      return { ...prev, auditLogs: nextLogs }
    })
  })
  ctx.subscriptions.push(offState, offLog)
}

export default function TuituiBotPanel() {
  const snapshot = read(stateAtom)
  const loading = read(loadingAtom)
  const busy = read(busyActionAtom)
  const errorBanner = read(errorBannerAtom)
  const activeTab = read(activeTabAtom)

  return (
    <Box padding="md">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            <Heading level={2}>Tuitui Bot</Heading>
            {snapshot ? (
              <Badge tone={connectionTone(snapshot.connectionStatus)}>
                {connectionLabel(snapshot.connectionStatus)}
              </Badge>
            ) : null}
          </Row>
          <Row gap="xs">
            {snapshot?.connectionStatus === 'connected' ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'disconnect',
                    'overview',
                    () => plugin.request('tuitui.disconnect'),
                    (next) => applySnapshot(next)
                  )
                }
              >
                断开
              </Button>
            ) : (
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'connect',
                    'overview',
                    () => plugin.request('tuitui.connect'),
                    (next) => applySnapshot(next)
                  )
                }
              >
                连接
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onPress={() => void refreshState()}
            >
              刷新
            </Button>
          </Row>
        </Row>

        {errorBanner ? (
          <Callout tone="danger" title="加载错误">
            <Text size="sm">{errorBanner}</Text>
          </Callout>
        ) : null}
        {snapshot?.lastError ? (
          <Callout tone="warning" title="连接提示">
            <Text size="sm">{snapshot.lastError}</Text>
          </Callout>
        ) : null}

        {loading && !snapshot ? (
          <Row gap="sm" align="center">
            <Spinner label="正在加载 Tuitui Bot 状态" />
            <Text muted>正在加载...</Text>
          </Row>
        ) : snapshot ? (
          <Tabs label="Tuitui Bot 控制台" value={activeTab} onChange={(val) => set(activeTabAtom, val)}>
            <Tab value="overview" label="向导与概览">
              {renderOverviewTab(snapshot, busy)}
            </Tab>
            <Tab value="access" label="人员与群白名单">
              {renderAccessTab(snapshot, busy)}
            </Tab>
            <Tab value="bindings" label="Bot 路由">
              {renderBindingsTab(snapshot, busy)}
            </Tab>
            <Tab value="diagnostics" label="日志与诊断">
              {renderDiagnosticsTab(snapshot, busy)}
            </Tab>
          </Tabs>
        ) : (
          <EmptyState title="尚未获取到插件状态" description="点击右上角刷新重试。" />
        )}
      </Stack>
    </Box>
  )
}
