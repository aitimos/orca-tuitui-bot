import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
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
  type GroupReplyMode,
  type OrcaBotRouteMeta,
  type PluginStateSnapshot,
  type SetupChecklistStatus
} from './shared/types'

type FeedbackBanner = {
  tab: 'overview' | 'credentials' | 'bindings' | 'diagnostics'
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
  { key: 'status', label: '验证状态', width: 'sm' },
  { key: 'enabled', label: '启用', width: 'xs' },
  { key: 'webhook', label: 'Webhook (脱敏)', minWidth: 'sm', hideBelow: 'sm' }
]

const BINDING_COLUMNS: readonly TableColumn[] = [
  { key: 'kind', label: '类型', width: 'xs' },
  { key: 'labelTarget', label: '标签 / 目标 ID', minWidth: 'sm' },
  { key: 'botName', label: '目标 Orca Bot', minWidth: 'sm' }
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

// Tab 2: Credentials & Access form atoms
const credAppIdAtom = atom<string>('')
const credAppSecretAtom = atom<string>('')
const credApiBaseUrlAtom = atom<string>(DEFAULT_API_BASE_URL)
const credWsBaseUrlAtom = atom<string>(DEFAULT_WS_BASE_URL)
const credHydratedAtom = atom<boolean>(false)

const memberEditTargetAtom = atom<string>('')
const memberEditAccountsAtom = atom<string>('')

const testTargetTypeAtom = atom<'account' | 'group'>('account')
const testTargetIdAtom = atom<string>('')
const testMessageTextAtom = atom<string>('')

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

// Tab 4: Diagnostics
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

function checklistTone(status: SetupChecklistStatus): Tone {
  switch (status) {
    case 'done':
      return 'success'
    case 'warning':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function checklistLabel(status: SetupChecklistStatus): string {
  switch (status) {
    case 'done':
      return '已完成'
    case 'warning':
      return '待确认'
    case 'error':
      return '异常'
    default:
      return '待配置'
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
  if (!read(bindingBotNameAtom)) {
    const fallback =
      snapshot.settings.defaultBotName ||
      snapshot.botRoutes.find((r) => r.enabled)?.name ||
      ''
    if (fallback) set(bindingBotNameAtom, fallback)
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
// Tab 1: Overview & Setup Wizard
// -----------------------------------------------------------------------------

function renderOverviewTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const mcpUrl = snapshot.mcpServer.url || DEFAULT_MCP_URL
  const wizardBotName =
    snapshot.settings.defaultBotName ||
    snapshot.botRoutes.find((r) => r.enabled)?.name ||
    'MyBot'

  const defaultRoute = snapshot.botRoutes.find((r) => r.isDefault)
  const routeBadge = defaultRoute
    ? getRouteVerificationDisplay(defaultRoute)
    : { label: '— 未配置', tone: 'warning' as Tone }

  const selfCheck = snapshot.selfCheck
  const selfCheckLabel = !selfCheck
    ? '未自检'
    : selfCheck.state === 'confirmed'
      ? `已通过 (${((selfCheck.latencyMs ?? 0) / 1000).toFixed(1)}s)`
      : selfCheck.state === 'sent'
        ? `等待 ${selfCheck.targetAccount} 点击...`
        : `失败：${selfCheck.error ?? '未知错误'}`
  const selfCheckTone: Tone = !selfCheck
    ? 'neutral'
    : selfCheck.state === 'confirmed'
      ? 'success'
      : selfCheck.state === 'sent'
        ? 'warning'
        : 'danger'

  const statusItems: KeyValueItem[] = [
    {
      label: '机器人名称',
      value: snapshot.botProfile?.name || snapshot.settings.appId || '未配置'
    },
    {
      label: '默认 Orca Bot',
      value: snapshot.settings.defaultBotName || '未设置'
    },
    {
      label: '默认路由验证',
      value: routeBadge.label,
      tone: routeBadge.tone
    },
    {
      label: '群聊回复模式',
      value:
        snapshot.settings.groupReplyMode === 'owner-dm'
          ? '私信回管理员 (owner-dm)'
          : '群内原地回复 (in-place)'
    },
    {
      label: '进行中请求',
      value: `${snapshot.pendingBridgeCount} 个`
    },
    {
      label: '内置 MCP 服务',
      value: snapshot.mcpServer.running
        ? `运行中 (${mcpUrl})`
        : snapshot.mcpServer.enabled
          ? '未运行'
          : '已禁用'
    },
    {
      label: '最近 MCP 调用',
      value: snapshot.mcpLastSeenAt ? formatTime(snapshot.mcpLastSeenAt) : '尚未收到 Bot 调用'
    },
    {
      label: '管理员数量',
      value: `${snapshot.adminAccountsResolved.length} 人`
    }
  ]

  const mcpCmd = buildMcpToolCommand(mcpUrl, wizardBotName)
  const autoCmd = buildAutomationCommand(wizardBotName)

  return (
    <Stack gap="md">
      {renderFeedback('overview')}

      <Card
        title="桥接运行概览"
        description="纯消息桥接 + 内置本地 MCP 服务（无需访问工作区或终端）"
      >
        <Stack gap="sm">
          <KeyValue label="运行状态" items={statusItems} />
          <Row gap="sm" wrap>
            <Button
              variant="outline"
              disabled={busy !== null}
              onPress={() =>
                void runAction(
                  'testConnection',
                  'overview',
                  () => plugin.request('tuitui.testConnection'),
                  (res) => ({
                    tab: 'overview',
                    tone: res.ok ? 'success' : 'danger',
                    title: res.ok ? '凭据验证成功' : '凭据验证失败',
                    message: res.ok
                      ? `已连通机器人 ${res.bot?.name || res.bot?.appId || ''}`
                      : res.error || '请检查 AppID、AppSecret 与网络配置。'
                  })
                )
              }
            >
              测试连接
            </Button>
            <Button
              variant="outline"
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
                    title: res.ok ? '自检卡已发送' : '发送自检卡失败',
                    message: res.ok
                      ? `已发送到 ${res.selfCheck.targetAccount} 私聊，点击「我收到了」即可验证卡片回调往返（不唤醒 Bot）。`
                      : res.error
                  })
                )
              }
            >
              发送私聊自检卡
            </Button>
            <Button
              variant="ghost"
              disabled={busy !== null || snapshot.connectionStatus !== 'connected'}
              onPress={() =>
                void runAction(
                  'syncShortcuts',
                  'overview',
                  () => plugin.request('tuitui.syncShortcuts'),
                  (res) => ({
                    tab: 'overview',
                    tone: res.ok ? 'success' : 'warning',
                    title: res.ok ? '快捷指令已同步' : '同步快捷指令失败',
                    message: res.ok
                      ? `已同步 ${res.count} 条推推快捷指令。`
                      : res.error || '同步失败'
                  })
                )
              }
            >
              同步快捷指令
            </Button>
          </Row>
          <Row gap="sm" align="center" wrap>
            <Text muted size="sm">
              私聊自检状态：
            </Text>
            <Badge tone={selfCheckTone}>{selfCheckLabel}</Badge>
          </Row>
        </Stack>
      </Card>

      <Card title="5 步接入检查清单" description="完成以下 5 步即可在推推中使用本机 Orca Bot">
        <Stack gap="sm">
          {snapshot.checklist.map((item) => (
            <Row key={item.id} justify="between" align="start" gap="sm">
              <Stack gap="xs">
                <Text weight="medium">{item.title}</Text>
                <Text size="sm" muted>
                  {item.detail}
                </Text>
              </Stack>
              <Badge tone={checklistTone(item.status)}>{checklistLabel(item.status)}</Badge>
            </Row>
          ))}
        </Stack>
      </Card>

      <Card
        title="Orca Bot 接入向导（一次性终端命令）"
        description={`已按当前 Bot 名称「${wizardBotName}」与本地 MCP 地址预填；复制执行后把自动化卡片上的 Webhook URL 粘贴到“Bot 路由与绑定”页。`}
      >
        <Stack gap="sm">
          <Text weight="medium" size="sm">
            Step A：为 Orca Bot 挂载本地 HTTP MCP 回传工具（升级插件无感，无需磁盘路径）
          </Text>
          <CodeView label="挂载 MCP 工具命令" language="bash" code={mcpCmd} />

          <Separator />

          <Text weight="medium" size="sm">
            Step B：创建 webhook.call 自动化（严格对齐 12 个 pick= 字段）并点击卡片上的 Copy URL
          </Text>
          <CodeView label="创建 Webhook 自动化命令" language="bash" code={autoCmd} />
        </Stack>
      </Card>
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Tab 2: Credentials, Access & Discovered Targets
// -----------------------------------------------------------------------------

function renderCredentialsTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const appId = read(credAppIdAtom)
  const appSecret = read(credAppSecretAtom)
  const apiBaseUrl = read(credApiBaseUrlAtom)
  const wsBaseUrl = read(credWsBaseUrlAtom)
  const editTarget = read(memberEditTargetAtom)
  const editAccounts = read(memberEditAccountsAtom)

  return (
    <Stack gap="md">
      {renderFeedback('credentials')}

      <Card
        title="推推机器人凭据"
        description="AppSecret 通过 Orca secrets:own 加密存储，永不明文回显。"
      >
        <Stack gap="sm">
          <Input
            label="AppID"
            value={appId}
            placeholder="例如 tt_bot_xxxxxxxx"
            onChange={(val) => set(credAppIdAtom, val)}
          />
          <Input
            label={snapshot.hasAppSecret ? 'AppSecret（已加密保存，留空保持不变）' : 'AppSecret'}
            type="password"
            value={appSecret}
            placeholder="输入新的 AppSecret"
            onChange={(val) => set(credAppSecretAtom, val)}
          />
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
          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              disabled={busy !== null || !appId.trim()}
              onPress={() =>
                void runAction(
                  'saveCredentials',
                  'credentials',
                  () =>
                    plugin.request('tuitui.saveCredentials', {
                      appId: appId.trim(),
                      ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
                      apiBaseUrl: apiBaseUrl.trim() || DEFAULT_API_BASE_URL,
                      wsBaseUrl: wsBaseUrl.trim() || DEFAULT_WS_BASE_URL
                    }),
                  (next) => {
                    applySnapshot(next)
                    set(credAppSecretAtom, '')
                    return {
                      tab: 'credentials',
                      tone: 'success',
                      title: '凭据已保存',
                      message: 'AppID 与加密 AppSecret 已更新。'
                    }
                  }
                )
              }
            >
              保存凭据
            </Button>
            <Button
              variant="ghost"
              disabled={busy !== null}
              onPress={() => {
                hydrateCredentialFields(snapshot, true)
                set(credAppSecretAtom, '')
              }}
            >
              重置为当前已保存值
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card
        title="管理员认主 (/pair)"
        description="生成 6 位一次性配对码（10 分钟有效，输错 5 次作废），在推推私聊机器人发送 /pair <码> 认领管理员。"
      >
        <Stack gap="sm">
          <Row gap="sm" align="center" wrap>
            <Text size="sm" muted>
              当前管理员：
            </Text>
            {snapshot.adminAccountsResolved.length > 0 ? (
              snapshot.adminAccountsResolved.map((acct) => (
                <Badge key={acct} tone="accent">
                  {acct}
                </Badge>
              ))
            ) : (
              <Badge tone="warning">尚未配置</Badge>
            )}
          </Row>

          {snapshot.pairing.active && snapshot.pairing.code ? (
            <Stack gap="xs">
              <Callout tone="accent" title="一次性认主配对码已生成">
                <Text size="sm">
                  有效期至 {formatTime(snapshot.pairing.expiresAt)}，仅限单聊私信发送。
                </Text>
              </Callout>
              <CodeView label="认主指令" language="text" code={`/pair ${snapshot.pairing.code}`} />
            </Stack>
          ) : null}

          <Row gap="sm" wrap>
            <Button
              variant="solid"
              tone="accent"
              disabled={busy !== null}
              onPress={() =>
                void runAction(
                  'generatePairCode',
                  'credentials',
                  () => plugin.request('tuitui.generatePairCode'),
                  (pairing) => ({
                    tab: 'credentials',
                    tone: 'accent',
                    title: '已生成配对码',
                    message: pairing.code ? `请在推推私聊发送 /pair ${pairing.code}` : '生成失败'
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
                  void runAction('clearPairCode', 'credentials', () =>
                    plugin.request('tuitui.clearPairCode')
                  )
                }
              >
                立即作废
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>

      <Card
        title="群聊隐私与访问策略"
        description="控制群聊 / Teams 频道回复去向，以及非白名单群和群成员只读提问开关。"
      >
        <Stack gap="sm">
          <Select
            label="群聊 / 频道回复模式"
            value={snapshot.settings.groupReplyMode}
            options={GROUP_REPLY_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(val) =>
              void runAction(
                'setGroupReplyMode',
                'credentials',
                () =>
                  plugin.request('tuitui.setGroupReplyMode', {
                    mode: val === 'owner-dm' ? 'owner-dm' : 'in-place'
                  }),
                (next) => {
                  applySnapshot(next)
                  return {
                    tab: 'credentials',
                    tone: 'success',
                    title: '回复模式已更新',
                    message:
                      val === 'owner-dm'
                        ? '已切换为私密模式：管理员在群/频道 @ 机器人时零公开痕迹，结果通过 priv_ 句柄私信回传。'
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
                'credentials',
                () =>
                  plugin.request('tuitui.setOwnerUnlistedGroupAccess', {
                    enabled: checked
                  }),
                (next) => {
                  applySnapshot(next)
                  return {
                    tab: 'credentials',
                    tone: 'success',
                    title: checked ? '已开启非白名单群单次 @' : '已关闭非白名单群单次 @',
                    message: checked
                      ? '管理员可在任意群/频道 @ 机器人获得单次答复，不会自动加入白名单，且禁止主动推送/决策卡。'
                      : '已立即撤销所有在途的非白名单群请求。'
                  }
                }
              )
            }
          />

          <Separator />

          <Heading level={3}>白名单群 / Teams 频道的群成员只读提问（NON-OWNER, READ-ONLY）</Heading>
          {snapshot.settings.groupReplyMode === 'owner-dm' ? (
            <Callout tone="warning" title="owner-dm 模式下已暂停群成员只读提问">
              <Text size="sm">
                仅当群聊回复模式为「群内原地回复 (in-place)」且已配置管理员时，群成员只读提问才会生效。
              </Text>
            </Callout>
          ) : null}

          {snapshot.allowedTargets.length === 0 ? (
            <Text size="sm" muted>
              当前白名单中没有群聊或 Teams 频道。你可以直接在群/频道里 @ 机器人一次，然后在下方「发现的群 / 频道」一键加入白名单。
            </Text>
          ) : (
            <Stack gap="sm">
              {snapshot.allowedTargets.map((target) => (
                <Card
                  key={`${target.kind}:${target.id}`}
                  title={`${target.kind === 'group' ? '群聊' : 'Teams 频道'} · ${target.name || target.id}`}
                  description={`ID: ${target.id}`}
                >
                  <Stack gap="xs">
                    <Row justify="between" align="center" wrap>
                      <Switch
                        label="对整群 / 全频道成员开放只读 @ 提问"
                        checked={target.allowAllMembers}
                        disabled={busy !== null}
                        onChange={(checked) =>
                          void runAction(
                            `member-all-${target.id}`,
                            'credentials',
                            () =>
                              plugin.request('tuitui.setGroupMemberAccess', {
                                targetId: target.id,
                                enabled: checked
                              }),
                            (next) => {
                              applySnapshot(next)
                              return {
                                tab: 'credentials',
                                tone: 'success',
                                title: '成员只读权限已更新',
                                message: `${target.name || target.id} ${checked ? '已对全员开放只读提问' : '已关闭全员只读提问'}。`
                              }
                            }
                          )
                        }
                      />
                      <Button
                        variant="ghost"
                        disabled={busy !== null}
                        onPress={() => {
                          set(memberEditTargetAtom, target.id)
                          set(memberEditAccountsAtom, target.allowedMembers.join(', '))
                        }}
                      >
                        {target.allowedMemberCount > 0
                          ? `按人白名单 (${target.allowedMemberCount})`
                          : '设置按人白名单'}
                      </Button>
                    </Row>

                    {editTarget === target.id ? (
                      <Stack gap="xs">
                        <Input
                          label="允许只读提问的成员账号（逗号或换行分隔，留空清空；保存时自动关闭整群全员开关）"
                          value={editAccounts}
                          placeholder="alice, bob"
                          onChange={(val) => set(memberEditAccountsAtom, val)}
                        />
                        <Row gap="sm">
                          <Button
                            variant="solid"
                            tone="accent"
                            disabled={busy !== null}
                            onPress={() =>
                              void runAction(
                                `member-list-${target.id}`,
                                'credentials',
                                () =>
                                  plugin.request('tuitui.setGroupMemberAllowlist', {
                                    targetId: target.id,
                                    accounts: editAccounts
                                      .split(/[,;\r\n]+/)
                                      .map((s) => s.trim())
                                      .filter(Boolean)
                                  }),
                                (next) => {
                                  applySnapshot(next)
                                  set(memberEditTargetAtom, '')
                                  set(memberEditAccountsAtom, '')
                                  return {
                                    tab: 'credentials',
                                    tone: 'success',
                                    title: '按人白名单已保存',
                                    message: '已收窄成员只读权限并撤销不在名单内的在途请求。'
                                  }
                                }
                              )
                            }
                          >
                            保存按人白名单
                          </Button>
                          <Button
                            variant="ghost"
                            onPress={() => {
                              set(memberEditTargetAtom, '')
                              set(memberEditAccountsAtom, '')
                            }}
                          >
                            取消
                          </Button>
                        </Row>
                      </Stack>
                    ) : null}
                  </Stack>
                </Card>
              ))}
            </Stack>
          )}
        </Stack>
      </Card>

      <Card
        title={`发现的群 / Teams 频道 (${snapshot.discoveredTargets.length})`}
        description="把机器人拉进群或 Teams 频道并 @ 机器人一次，此处会自动列出（仅记 ID、名称与次数，不存消息正文与发言人），一键加入白名单。"
      >
        {snapshot.discoveredTargets.length === 0 ? (
          <EmptyState
            title="暂无新发现的群或频道"
            description="在未加白名单的群聊或 Teams 频道中 @ 机器人一次后，会出现在这里。"
          />
        ) : (
          <Stack gap="sm">
            {snapshot.discoveredTargets.map((item) => (
              <Row key={item.id} justify="between" align="center" gap="sm" wrap>
                <Stack gap="xs">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone="neutral">
                      {item.kind === 'group' ? '群聊' : 'Teams 频道'}
                    </Badge>
                    <Text weight="medium">{item.name || item.targetId}</Text>
                    {item.adminMentioned ? <Badge tone="accent">管理员 @过</Badge> : null}
                  </Row>
                  <Text size="sm" muted>
                    ID: {item.teamId ? `${item.teamId}:${item.targetId}` : item.targetId} · 提及{' '}
                    {item.mentions} 次 · 最近 {formatTime(item.lastSeenAt)}
                  </Text>
                </Stack>
                <Row gap="xs">
                  <Button
                    variant="solid"
                    tone="accent"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `allow-${item.id}`,
                        'credentials',
                        () => plugin.request('tuitui.allowDiscoveredTarget', { id: item.id }),
                        (next) => {
                          applySnapshot(next)
                          return {
                            tab: 'credentials',
                            tone: 'success',
                            title: '已加入白名单',
                            message: `${item.name || item.targetId} 已加入白名单。`
                          }
                        }
                      )
                    }
                  >
                    加入白名单
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy !== null}
                    onPress={() =>
                      void runAction(
                        `dismiss-${item.id}`,
                        'credentials',
                        () => plugin.request('tuitui.dismissDiscoveredTarget', { id: item.id }),
                        (next) => {
                          applySnapshot(next)
                        }
                      )
                    }
                  >
                    忽略
                  </Button>
                </Row>
              </Row>
            ))}
          </Stack>
        )}
      </Card>

      <Card title="发送测试消息" description="快速验证推推下行通道是否畅通">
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
                'credentials',
                () =>
                  plugin.request('tuitui.sendTestMessage', {
                    targetType: read(testTargetTypeAtom),
                    targetId: read(testTargetIdAtom).trim(),
                    text: read(testMessageTextAtom).trim() || undefined
                  }),
                (res) => ({
                  tab: 'credentials',
                  tone: res.ok ? 'success' : 'danger',
                  title: res.ok ? '测试消息已发送' : '发送失败',
                  message: res.ok ? '推推下行发送正常。' : res.error || '发送失败'
                })
              )
            }
          >
            发送测试消息
          </Button>
        </Stack>
      </Card>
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
    const displayName = route.isDefault ? `★ ${route.name}` : route.name
    return {
      key: route.name,
      cells: {
        name: displayName,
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
        title={`Orca Bot Webhook 路由 (${snapshot.botRoutes.length})`}
        description="Webhook URL 加密存入 Orca secrets:own。支持 /<BotName> 显式路由与默认 Bot 路由（带 ★）。"
      >
        <Stack gap="sm">
          {routeRows.length === 0 ? (
            <EmptyState
              title="尚未配置 Orca Bot 路由"
              description="在下方填写 Bot 名称并粘贴 Orca webhook.call 自动化卡片上的 URL。"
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
            label="Bot 路由名称（支持 /<BotName> 触发）"
            value={routeName}
            placeholder="例如 MyBot、Coder、Reviewer"
            onChange={(val) => set(routeNameAtom, val)}
          />
          <Input
            label={selectedRoute ? 'Webhook URL（留空保持当前已保存地址）' : 'Webhook URL'}
            value={routeWebhook}
            placeholder="粘贴 Orca 自动化卡片 Copy URL 的地址 (https://...)"
            onChange={(val) => set(routeWebhookAtom, val)}
          />
          <Input
            label="备注说明（可选）"
            value={routeDesc}
            placeholder="例如：代码评审与日常问答"
            onChange={(val) => set(routeDescAtom, val)}
          />
          <Row gap="md" wrap>
            <Switch
              label="启用该路由"
              checked={routeEnabled}
              onChange={(val) => set(routeEnabledAtom, val)}
            />
            <Switch
              label="设为默认 Bot"
              checked={routeSetDefault}
              onChange={(val) => set(routeSetDefaultAtom, val)}
            />
          </Row>
          <Row gap="sm" wrap>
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
                      message: `路由 ${savedName} 已保存（Webhook URL 已加密存储）。`
                    }
                  }
                )
              }
            >
              {selectedRoute ? '更新 Bot 路由' : '添加 Bot 路由'}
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
                      const removed = selectedRoute
                      resetRouteForm()
                      return {
                        tab: 'bindings',
                        tone: 'warning',
                        title: '路由已删除',
                        message: `已移除 Bot 路由 ${removed}。`
                      }
                    }
                  )
                }
              >
                删除路由
              </Button>
            ) : null}
            {selectedRoute ? (
              <Button variant="ghost" onPress={() => resetRouteForm()}>
                取消编辑
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>

      <Card
        title={`会话与频道绑定 (${snapshot.bindings.length})`}
        description="可选：为特定私聊、群聊或 Teams 频道固定一个专属 Orca Bot（未绑定时自动走默认 Bot）。"
      >
        <Stack gap="sm">
          {bindingRows.length === 0 ? (
            <Text size="sm" muted>
              当前暂无专属会话绑定；消息将自动路由到默认 Bot 或 /{'<BotName>'} 指定的 Bot。
            </Text>
          ) : (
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
          )}

          <Separator />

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
              placeholder="例如 team_xxxx"
              onChange={(val) => set(bindingTeamIdAtom, val)}
            />
          ) : null}
          <Input
            label={
              bindingKind === 'direct'
                ? '用户账号 (Account)'
                : bindingKind === 'group'
                  ? '群 ID (groupId)'
                  : 'Teams Channel ID'
            }
            value={bindingTargetId}
            placeholder="输入目标 ID"
            onChange={(val) => set(bindingTargetIdAtom, val)}
          />
          <Input
            label="显示名称（可选）"
            value={bindingLabel}
            placeholder="便于识别的备注名"
            onChange={(val) => set(bindingLabelAtom, val)}
          />
          {botSelectOptions.length > 0 ? (
            <Select
              label="目标 Orca Bot"
              value={bindingBotName || botSelectOptions[0].value}
              options={botSelectOptions}
              onChange={(val) => set(bindingBotNameAtom, val)}
            />
          ) : (
            <Input
              label="目标 Orca Bot 名称"
              value={bindingBotName}
              placeholder="请先在上方添加 Bot 路由"
              onChange={(val) => set(bindingBotNameAtom, val)}
            />
          )}
          {bindingKind === 'channel' ? (
            <Switch
              label="Teams 频道 @ 提及自动转发给该 Bot"
              checked={bindingAutoReplyTeams}
              onChange={(val) => set(bindingAutoReplyTeamsAtom, val)}
            />
          ) : null}

          <Row gap="sm" wrap>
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
                      message: `已绑定到 Bot ${chosenBot}。`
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
                      return {
                        tab: 'bindings',
                        tone: 'warning',
                        title: '绑定已删除',
                        message: '已解除该会话绑定。'
                      }
                    }
                  )
                }
              >
                删除绑定
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

// -----------------------------------------------------------------------------
// Tab 4: Diagnostics & Audit Logs
// -----------------------------------------------------------------------------

function renderDiagnosticsTab(snapshot: PluginStateSnapshot, busy: string | null) {
  const diagJson = read(diagnosticsJsonAtom)
  const mcpItems: KeyValueItem[] = [
    { label: '监听地址', value: snapshot.mcpServer.url || DEFAULT_MCP_URL, code: true },
    { label: '运行状态', value: snapshot.mcpServer.running ? '运行中' : '未运行' },
    { label: '工具数量', value: `${snapshot.mcpServer.toolCount ?? 13} 个 (7 通用 + 6 Bridge)` },
    {
      label: '目标限制',
      value: snapshot.mcpServer.allowAnyTarget
        ? '任意目标 (mcpAllowAnyTarget)'
        : '仅白名单与已绑定会话'
    },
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

      <Card title="内置本地 MCP 服务与脱敏诊断">
        <Stack gap="sm">
          <KeyValue label="MCP 状态" items={mcpItems} />
          {snapshot.mcpServer.lastError ? (
            <Callout tone="danger" title="MCP 服务错误">
              <Text size="sm">{snapshot.mcpServer.lastError}</Text>
            </Callout>
          ) : null}
          <Row gap="sm" wrap>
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
                      message: '已移除全部密钥、账号、群 ID 和消息正文，可安全分享排查问题。'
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
                void runAction(
                  'clearAuditLogs',
                  'diagnostics',
                  () => plugin.request('tuitui.clearAuditLogs'),
                  () => ({
                    tab: 'diagnostics',
                    tone: 'neutral',
                    title: '日志已清空',
                    message: '本地审计日志已清除。'
                  })
                )
              }
            >
              清空审计日志
            </Button>
          </Row>
          {diagJson ? <CodeView label="脱敏诊断 JSON" language="json" code={diagJson} /> : null}
        </Stack>
      </Card>

      <Card title={`审计日志 (${snapshot.auditLogs.length})`}>
        {logRows.length === 0 ? (
          <EmptyState title="暂无审计日志" description="连接、配对、派发与 MCP 调用事件会记录于此。" />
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
          <Stack gap="xs">
            <Row gap="sm" align="center">
              <Heading level={2}>Tuitui Bot Bridge</Heading>
              {snapshot ? (
                <Badge tone={connectionTone(snapshot.connectionStatus)}>
                  {connectionLabel(snapshot.connectionStatus)}
                </Badge>
              ) : null}
            </Row>
            <Text size="sm" muted>
              v0.2.0 · 推推 ↔ Orca Bot 桥接与本地 MCP（4 项最小权限）
            </Text>
          </Stack>
          <Row gap="xs">
            {snapshot?.connectionStatus === 'connected' ? (
              <Button
                variant="outline"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'disconnect',
                    'overview',
                    () => plugin.request('tuitui.disconnect'),
                    (next) => {
                      applySnapshot(next)
                    }
                  )
                }
              >
                断开
              </Button>
            ) : (
              <Button
                variant="solid"
                tone="accent"
                disabled={busy !== null}
                onPress={() =>
                  void runAction(
                    'connect',
                    'overview',
                    () => plugin.request('tuitui.connect'),
                    (next) => {
                      applySnapshot(next)
                    }
                  )
                }
              >
                连接
              </Button>
            )}
            <Button variant="ghost" disabled={busy !== null} onPress={() => void refreshState()}>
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
            <Text muted>正在加载 Tuitui Bot 状态...</Text>
          </Row>
        ) : snapshot ? (
          <Tabs label="Tuitui Bot 控制台" value={activeTab} onChange={(val) => set(activeTabAtom, val)}>
            <Tab value="overview" label="概览与向导">
              {renderOverviewTab(snapshot, busy)}
            </Tab>
            <Tab value="credentials" label="凭据与安全">
              {renderCredentialsTab(snapshot, busy)}
            </Tab>
            <Tab value="bindings" label="Bot 路由与绑定">
              {renderBindingsTab(snapshot, busy)}
            </Tab>
            <Tab value="diagnostics" label="诊断与日志">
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
