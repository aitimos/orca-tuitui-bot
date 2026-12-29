import type {
  TuituiInteractiveAction,
  TuituiInteractiveCallbackMessage,
  TuituiOutboundInteractiveMessage
} from '@qihoo/tuitui-bot-sdk'
import type {
  InteractiveCardActionPayload,
  InteractiveCardActionType,
  OrcaBotRouteMeta
} from '../shared/types.js'
import { redactSecrets, stripAnsi, truncateText } from './redact.js'

const VALID_ACTION_TYPES = new Set<InteractiveCardActionType>([
  'bot_choice',
  'bind_bot',
  'self_check',
  'group_approve'
])

const ACTION_ALIAS_MAP: Readonly<Record<string, InteractiveCardActionType>> = {
  bot_answer: 'bot_choice',
  bind: 'bind_bot',
  selfcheck: 'self_check'
}

export interface BotDecisionCardOptions {
  askId: string
  conversationKey: string
  botName?: string
  question: string
  options: readonly string[]
  dynamicSecrets?: readonly string[]
}

export interface SelfCheckCardOptions {
  probeId: string
  latencyMs?: number
}

export interface GroupApprovalMemberDisplay {
  account: string
  name?: string
  dept?: string
  inAllowlist: boolean
}

export interface GroupApprovalCardOptions {
  approvalId: string
  action: 'create' | 'add_members'
  groupName: string
  groupId?: string
  owner?: GroupApprovalMemberDisplay
  members: readonly GroupApprovalMemberDisplay[]
  reason?: string
  expiresInSec: number
  wholeGroupReadOnlyWarning?: boolean
  dynamicSecrets?: readonly string[]
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function cleanCardText(
  raw: string | undefined,
  maxChars: number,
  keep: 'head' | 'tail',
  dynamicSecrets?: readonly string[]
): string {
  if (!raw) return ''
  const stripped = stripAnsi(raw).trim()
  const redacted = redactSecrets(stripped, dynamicSecrets)
  return truncateText(redacted, maxChars, keep).text
}

/**
 * Encodes a structured interactive card action payload to compact JSON.
 */
export function encodeCardAction(payload: InteractiveCardActionPayload): string {
  const clean: Record<string, unknown> = { a: payload.a }
  if (payload.rid !== undefined) clean.rid = payload.rid
  if (payload.opt !== undefined) clean.opt = payload.opt
  if (payload.ck !== undefined) clean.ck = payload.ck
  if (payload.bot !== undefined) clean.bot = payload.bot
  if (payload.txt !== undefined) clean.txt = payload.txt
  return JSON.stringify(clean)
}

/**
 * Safely decodes an interactive card action payload from a JSON string or plain object.
 */
export function decodeCardAction(raw: unknown): InteractiveCardActionPayload | null {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return null
    }
  }

  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return null
  }

  const rec = obj as Record<string, unknown>
  if (typeof rec.a !== 'string') {
    return null
  }
  const canonicalAction: InteractiveCardActionType | undefined = VALID_ACTION_TYPES.has(
    rec.a as InteractiveCardActionType
  )
    ? (rec.a as InteractiveCardActionType)
    : ACTION_ALIAS_MAP[rec.a]
  if (!canonicalAction) {
    return null
  }

  const decoded: InteractiveCardActionPayload = {
    a: canonicalAction
  }
  if (typeof rec.rid === 'string') decoded.rid = rec.rid
  if (typeof rec.opt === 'string') decoded.opt = rec.opt
  if (typeof rec.ck === 'string') decoded.ck = rec.ck
  if (typeof rec.bot === 'string') decoded.bot = rec.bot
  if (typeof rec.txt === 'string') decoded.txt = rec.txt

  return decoded
}

/**
 * Extracts the decoded action payload and any submitted text input field values
 * from a Tuitui `interactive_action` callback payload.
 */
export function extractCallbackAction(callback: TuituiInteractiveCallbackMessage): {
  payload: InteractiveCardActionPayload | null
  inputValues: Record<string, string>
} {
  let payload: InteractiveCardActionPayload | null = null
  const rawAction = callback.action as unknown
  if (Array.isArray(rawAction)) {
    for (const item of rawAction) {
      if (item && typeof item === 'object' && 'value' in item) {
        const decoded = decodeCardAction((item as { value?: unknown }).value)
        if (decoded) {
          payload = decoded
          break
        }
      }
    }
  } else if (rawAction && typeof rawAction === 'object' && 'value' in rawAction) {
    payload = decodeCardAction((rawAction as { value?: unknown }).value)
  }

  if (!payload && callback.value !== undefined) {
    payload = decodeCardAction(callback.value)
  }

  const inputValues: Record<string, string> = {}

  if (Array.isArray(callback.fields)) {
    for (const field of callback.fields) {
      const id = field?.input?.id ?? field?.name
      const text = field?.input?.text ?? field?.input?.combox
      if (typeof id === 'string' && typeof text === 'string') {
        inputValues[id] = text
      }
    }
  }

  return { payload, inputValues }
}

/**
 * Interactive picker card for listing and one-click binding configured Orca Bot routes.
 */
export function buildBotListCard(
  routes: readonly OrcaBotRouteMeta[],
  currentBotName?: string,
  defaultBotName?: string,
  opts?: { allowBindActions?: boolean }
): TuituiOutboundInteractiveMessage {
  const allowBindActions = opts?.allowBindActions !== false
  const visible = routes.slice(0, 10)
  const lines = visible.map((r) => {
    const marks: string[] = []
    if (currentBotName && r.name.toLowerCase() === currentBotName.toLowerCase()) {
      marks.push('✅ 当前绑定')
    }
    if (defaultBotName && r.name.toLowerCase() === defaultBotName.toLowerCase()) {
      marks.push('★ 默认')
    }
    if (!r.enabled) {
      marks.push('已禁用')
    }
    const badge = marks.length > 0 ? ` [${marks.join(' · ')}]` : ''
    const desc = r.description ? ` — ${r.description}` : ''
    return `- **${r.name}**${badge}${desc}`
  })

  const enabledVisible = allowBindActions ? visible.filter((r) => r.enabled) : []
  const actions: TuituiInteractiveAction[] = enabledVisible.map((r, idx) => {
    const isCurrent = Boolean(
      currentBotName && r.name.toLowerCase() === currentBotName.toLowerCase()
    )
    const label = isCurrent ? `✓ ${r.name}` : `绑定 ${r.name}`
    return {
      text: truncateText(label, 40, 'head').text,
      name: `bind_bot_${idx}`,
      value: encodeCardAction({ a: 'bind_bot', bot: r.name }),
      color: isCurrent ? '#FFFFFF' : '#1E293B',
      bgcolor: isCurrent ? '#10B981' : '#F1F5F9',
      bordercolor: isCurrent ? '#10B981' : '#CBD5E1'
    }
  })

  return {
    summary: `[Orca] Bot 路由列表 (${routes.length})`,
    head: {
      text: '🤖 Orca Bot 路由列表',
      bgcolor: '#1E40AF',
      tcolor: '#FFFFFF'
    },
    body: {
      title: `共 ${routes.length} 条 Bot 路由`,
      content:
        lines.length > 0
          ? lines.join('\n')
          : '尚未配置任何 Orca Bot 路由，请在 Orca 右侧 Tuitui Bot 面板中添加。'
    },
    ...(actions.length > 0 ? { action: actions } : {}),
    footer: [
      {
        text: allowBindActions
          ? '点击按钮可将当前会话绑定到对应 Bot（仅 Admin 可操作）'
          : '非白名单群聊仅支持临时提问，请先在 Orca 面板加入白名单后再绑定',
        ts: nowSec()
      }
    ]
  }
}

/**
 * Interactive decision card used by `tuitui_bridge_ask(conversation_key, question, options)`.
 */
export function buildBotDecisionCard(
  opts: BotDecisionCardOptions
): TuituiOutboundInteractiveMessage {
  const safeQuestion = cleanCardText(opts.question, 1500, 'head', opts.dynamicSecrets)
  const headerText = opts.botName ? `🤖 ${opts.botName} 请求确认` : '🤖 Bot 请求确认'

  const actions: TuituiInteractiveAction[] = opts.options.slice(0, 10).map((option, idx) => {
    const safeOption = cleanCardText(option, 40, 'head', opts.dynamicSecrets) || `选项 ${idx + 1}`
    return {
      text: safeOption,
      name: `bot_choice_${idx}`,
      value: encodeCardAction({
        a: 'bot_choice',
        rid: opts.askId,
        ck: opts.conversationKey,
        opt: String(idx)
      }),
      color: '#FFFFFF',
      bgcolor: idx === 0 ? '#2563EB' : '#475569'
    }
  })

  return {
    summary: `[Orca Bot] ${truncateText(safeQuestion, 60, 'head').text}`,
    head: {
      text: headerText,
      bgcolor: '#7C3AED',
      tcolor: '#FFFFFF'
    },
    body: {
      title: '请选择一项以继续',
      content: safeQuestion || '请从下方选项中做出选择。'
    },
    ...(actions.length > 0 ? { action: actions } : {}),
    footer: [
      {
        text: `Ask ID: ${opts.askId}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Private DM self-check card sent from the panel to verify Tuitui card delivery and callback
 * round-trip without waking any Orca Bot.
 */
export function buildSelfCheckCard(
  opts: SelfCheckCardOptions
): TuituiOutboundInteractiveMessage {
  if (opts.latencyMs !== undefined) {
    const secLabel = `${(Math.max(0, opts.latencyMs) / 1000).toFixed(1)}s`
    return {
      summary: `[Orca] 私聊自检通过 (${secLabel})`,
      head: {
        text: '✅ Tuitui 私聊自检通过',
        bgcolor: '#10B981',
        tcolor: '#FFFFFF'
      },
      body: {
        title: `卡片发送与回调往返打通（耗时 ${secLabel}）`,
        content: '推推长连接、私聊消息投递与交互卡片回传均正常工作，未唤醒任何 Orca Bot。'
      },
      footer: [
        {
          text: `Probe: ${opts.probeId}`,
          ts: nowSec()
        }
      ]
    }
  }

  return {
    summary: '[Orca] Tuitui 私聊自检卡',
    head: {
      text: '🧪 Tuitui Bot 私聊自检',
      bgcolor: '#2563EB',
      tcolor: '#FFFFFF'
    },
    body: {
      title: '请点击下方按钮验证卡片回调链路',
      content: '此卡片仅用于验证推推私聊投递与交互卡片回传往返，不会唤醒任何 Orca Bot。'
    },
    action: [
      {
        text: '我收到了',
        name: 'self_check_ack',
        value: encodeCardAction({ a: 'self_check', rid: opts.probeId }),
        color: '#FFFFFF',
        bgcolor: '#2563EB'
      }
    ],
    footer: [
      {
        text: `Probe: ${opts.probeId}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Admin-only interactive approval card for `tuitui_create_group` and `tuitui_add_group_members`.
 */
export function buildGroupApprovalCard(
  opts: GroupApprovalCardOptions
): TuituiOutboundInteractiveMessage {
  const isCreate = opts.action === 'create'
  const safeGroupName =
    cleanCardText(opts.groupName, 100, 'head', opts.dynamicSecrets) || opts.groupId || '未命名群聊'
  const safeReason = cleanCardText(opts.reason, 300, 'head', opts.dynamicSecrets)

  const formatMember = (m: GroupApprovalMemberDisplay): string => {
    const safeAcct = cleanCardText(m.account, 80, 'head', opts.dynamicSecrets)
    const safeName = cleanCardText(m.name, 60, 'head', opts.dynamicSecrets)
    const safeDept = cleanCardText(m.dept, 80, 'head', opts.dynamicSecrets)
    const identity = safeName && safeName !== safeAcct ? `${safeName} (${safeAcct})` : safeAcct
    const deptPart = safeDept ? ` · ${safeDept}` : ''
    const badge = m.inAllowlist ? '[白名单]' : '[白名单外]'
    return `- ${identity}${deptPart} ${badge}`
  }

  const lines: string[] = []
  if (isCreate) {
    lines.push(`**群名称**：${safeGroupName}`)
    if (opts.owner) {
      const ownerLine = formatMember(opts.owner).replace(/^- /, '')
      lines.push(`**群主**：${ownerLine}`)
    }
  } else {
    lines.push(`**目标群**：${safeGroupName}${opts.groupId ? ` (\`${opts.groupId}\`)` : ''}`)
  }

  const externalCount = opts.members.filter((m) => !m.inAllowlist).length
  lines.push(
    `**${isCreate ? '初始成员' : '待拉入成员'}**（共 ${opts.members.length} 人${externalCount > 0 ? `，含 ${externalCount} 名白名单外同事` : '，全部在白名单内'}）：`
  )
  for (const member of opts.members) {
    lines.push(formatMember(member))
  }

  if (safeReason) {
    lines.push('', `**备注**：${safeReason}`)
  }

  if (!isCreate && opts.wholeGroupReadOnlyWarning) {
    lines.push(
      '',
      '⚠️ **安全提醒**：该群已开启「全员只读 `@bot`」，新拉入的成员进群后将自动获得本群只读提问权限。'
    )
  }

  if (isCreate) {
    lines.push('', 'ℹ️ 建群成功后**不会**自动加入白名单，如需机器人服务请后续在面板手动授权。')
  }

  const ttlMin = Math.max(1, Math.round(opts.expiresInSec / 60))
  const headText = isCreate ? '👥 建群审批确认' : '➕ 群聊拉人审批确认'
  const confirmText = isCreate ? '确认建群' : '确认拉人'

  return {
    summary: `[Orca] ${isCreate ? '建群审批' : '拉人审批'}：${safeGroupName} (${opts.members.length}人)`,
    head: {
      text: headText,
      bgcolor: externalCount > 0 ? '#D97706' : '#2563EB',
      tcolor: '#FFFFFF'
    },
    body: {
      title: isCreate
        ? `请求创建群聊「${safeGroupName}」`
        : `请求向「${safeGroupName}」拉入 ${opts.members.length} 名成员`,
      content: lines.join('\n')
    },
    action: [
      {
        text: confirmText,
        name: 'group_approve_confirm',
        value: encodeCardAction({
          a: 'group_approve',
          rid: opts.approvalId,
          opt: 'approve'
        }),
        color: '#FFFFFF',
        bgcolor: '#10B981',
        bordercolor: '#10B981'
      },
      {
        text: '拒绝',
        name: 'group_approve_reject',
        value: encodeCardAction({
          a: 'group_approve',
          rid: opts.approvalId,
          opt: 'reject'
        }),
        color: '#FFFFFF',
        bgcolor: '#EF4444',
        bordercolor: '#EF4444'
      }
    ],
    footer: [
      {
        text: `仅 Admin 可审批 · ${ttlMin} 分钟内有效 · ID: ${opts.approvalId}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Locked card returned for `modifyInteractive` after an action button is clicked,
 * removing interactive controls so buttons cannot be double-clicked.
 */
export function buildLockedCard(
  originalTitle: string,
  statusText: string,
  detail?: string
): TuituiOutboundInteractiveMessage {
  return {
    summary: `[已处理] ${statusText}`,
    head: {
      text: originalTitle || '操作已处理',
      bgcolor: '#64748B',
      tcolor: '#FFFFFF'
    },
    body: {
      title: statusText,
      ...(detail ? { content: detail } : {})
    },
    footer: [
      {
        text: '操作已锁定',
        ts: nowSec()
      }
    ]
  }
}
