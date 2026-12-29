import type {
  TuituiInteractiveAction,
  TuituiInteractiveCallbackMessage,
  TuituiOutboundInteractiveMessage
} from '@qihoo/tuitui-bot-sdk'
import type {
  InteractiveCardActionPayload,
  InteractiveCardActionType,
  WorkspaceSummary
} from '../shared/types.js'
import { formatDuration, resolveOutcomeStyle } from './helpers.js'
import { redactSecrets, stripAnsi, truncateText } from './redact.js'

const VALID_ACTION_TYPES = new Set<InteractiveCardActionType>([
  'reply',
  'reply_input',
  'read',
  'select_term',
  'bind_ws',
  'resume_session',
  'toggle_auto',
  'bot_choice'
])

const ACTION_ALIAS_MAP: Readonly<Record<string, InteractiveCardActionType>> = {
  bind: 'bind_ws',
  resume: 'resume_session',
  auto_toggle: 'toggle_auto',
  bot_answer: 'bot_choice'
}

export interface BlockedAgentCardOptions {
  workspaceName: string
  workspaceId?: string
  terminalId: string
  agent?: string | null
  state?: 'blocked' | 'waiting'
  tailOutput?: string
  dynamicSecrets?: readonly string[]
}

export interface AgentDoneCardOptions {
  workspaceName: string
  terminalId: string
  agent?: string | null
  outcome?: string
  durationMs?: number
  summary?: string
  attachedLogFilename?: string
  dynamicSecrets?: readonly string[]
}

export interface PickerTerminalOption {
  terminalId: string
  title?: string | null
  agent?: string | null
  state?: string
}

export interface MultiTerminalPickerCardOptions {
  workspaceName: string
  pendingMessageId: string
  messagePreview?: string
  terminals: readonly PickerTerminalOption[]
}

export interface SessionCardItem {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  branch?: string | null
  updatedAt?: number
  running?: boolean
}

export interface AutomationCardItem {
  id: string
  name: string
  agent: string
  schedule: string | null
  enabled: boolean
}

export interface BotDecisionCardOptions {
  askId: string
  conversationKey: string
  botName?: string
  question: string
  options: readonly string[]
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
  if (payload.t !== undefined) clean.t = payload.t
  if (payload.txt !== undefined) clean.txt = payload.txt
  if (payload.mid !== undefined) clean.mid = payload.mid
  if (payload.ws !== undefined) clean.ws = payload.ws
  if (payload.ag !== undefined) clean.ag = payload.ag
  if (payload.sid !== undefined) clean.sid = payload.sid
  if (payload.aid !== undefined) clean.aid = payload.aid
  if (payload.en !== undefined) clean.en = payload.en
  if (payload.rid !== undefined) clean.rid = payload.rid
  if (payload.opt !== undefined) clean.opt = payload.opt
  if (payload.ck !== undefined) clean.ck = payload.ck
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
  if (typeof rec.t === 'string') decoded.t = rec.t
  if (typeof rec.txt === 'string') decoded.txt = rec.txt
  if (typeof rec.mid === 'string') decoded.mid = rec.mid
  if (typeof rec.ws === 'string') decoded.ws = rec.ws
  if (typeof rec.ag === 'string') decoded.ag = rec.ag
  if (typeof rec.sid === 'string') decoded.sid = rec.sid
  if (typeof rec.aid === 'string') decoded.aid = rec.aid
  if (typeof rec.en === 'boolean') decoded.en = rec.en
  if (typeof rec.rid === 'string') decoded.rid = rec.rid
  if (typeof rec.opt === 'string') decoded.opt = rec.opt
  if (typeof rec.ck === 'string') decoded.ck = rec.ck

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
  const rawActionVal = callback.action?.[0]?.value ?? callback.value
  const payload = decodeCardAction(rawActionVal)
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
 * Interactive approval / custom-reply card sent when an agent enters `blocked` or `waiting`.
 */
export function buildBlockedAgentCard(
  opts: BlockedAgentCardOptions
): TuituiOutboundInteractiveMessage {
  const stateLabel = opts.state === 'waiting' ? '等待输入' : '等待确认'
  const title = opts.agent ? `${opts.workspaceName} · ${opts.agent}` : opts.workspaceName
  const cleanedTail = cleanCardText(opts.tailOutput, 1200, 'tail', opts.dynamicSecrets)

  return {
    summary: `[Orca] ${title} ${stateLabel}`,
    head: {
      text: `⚠️ Agent ${stateLabel}`,
      bgcolor: '#D97706',
      tcolor: '#FFFFFF'
    },
    body: {
      title,
      content: cleanedTail || 'Agent 正在等待您的确认或回复，请点击下方按钮或输入自定义回复。'
    },
    fields: [
      {
        name: '自定义回复',
        input: {
          id: 'custom_reply',
          type: 'text',
          name: 'custom_reply',
          hint: '输入要发送给 Agent 的内容...'
        }
      }
    ],
    action: [
      {
        text: '同意 (y)',
        name: 'approve_y',
        value: encodeCardAction({ a: 'reply', t: opts.terminalId, txt: 'y' }),
        color: '#FFFFFF',
        bgcolor: '#10B981'
      },
      {
        text: '拒绝 (n)',
        name: 'reject_n',
        value: encodeCardAction({ a: 'reply', t: opts.terminalId, txt: 'n' }),
        color: '#FFFFFF',
        bgcolor: '#EF4444'
      },
      {
        text: '发送输入框回复',
        name: 'send_custom_reply',
        value: encodeCardAction({ a: 'reply_input', t: opts.terminalId }),
        color: '#FFFFFF',
        bgcolor: '#2563EB'
      },
      {
        text: '查看最近输出',
        name: 'read_recent_output',
        value: encodeCardAction({ a: 'read', t: opts.terminalId }),
        color: '#334155',
        bgcolor: '#F1F5F9',
        bordercolor: '#CBD5E1'
      }
    ],
    footer: [
      {
        text: `Terminal: ${opts.terminalId}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Completion card sent when an agent finishes a run.
 */
export function buildAgentDoneCard(opts: AgentDoneCardOptions): TuituiOutboundInteractiveMessage {
  const { badge, bgcolor } = resolveOutcomeStyle(opts.outcome)

  const titleParts = [opts.workspaceName]
  if (opts.agent) titleParts.push(opts.agent)
  const duration = formatDuration(opts.durationMs)
  if (duration) titleParts.push(`耗时 ${duration}`)
  const title = titleParts.join(' · ')

  const cleanedSummary = cleanCardText(opts.summary, 1500, 'tail', opts.dynamicSecrets)
  const contentParts: string[] = []
  if (cleanedSummary) {
    contentParts.push(cleanedSummary)
  } else {
    contentParts.push('任务已结束，可点击下方按钮查看最近终端输出。')
  }
  if (opts.attachedLogFilename) {
    contentParts.push(`\n📎 完整输出已作为附件发送: ${opts.attachedLogFilename}`)
  }

  return {
    summary: `[Orca] ${title} ${badge}`,
    head: {
      text: badge,
      bgcolor,
      tcolor: '#FFFFFF'
    },
    body: {
      title,
      content: contentParts.join('\n')
    },
    action: [
      {
        text: '查看最近输出',
        name: 'read_recent_output',
        value: encodeCardAction({ a: 'read', t: opts.terminalId }),
        color: '#334155',
        bgcolor: '#F1F5F9',
        bordercolor: '#CBD5E1'
      }
    ],
    footer: [
      {
        text: `Terminal: ${opts.terminalId}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Interactive picker card when multiple terminals are waiting/blocked and a message needs routing.
 */
export function buildMultiTerminalPickerCard(
  opts: MultiTerminalPickerCardOptions
): TuituiOutboundInteractiveMessage {
  const preview = opts.messagePreview
    ? truncateText(opts.messagePreview.trim(), 160, 'head').text
    : ''

  const actions: TuituiInteractiveAction[] = opts.terminals.slice(0, 8).map((term, idx) => {
    const parts = [term.agent || term.title || `Terminal ${idx + 1}`]
    if (term.state) parts.push(`[${term.state}]`)
    parts.push(`(${term.terminalId.slice(0, 8)})`)
    return {
      text: truncateText(parts.join(' '), 48, 'head').text,
      name: `select_term_${idx}`,
      value: encodeCardAction({
        a: 'select_term',
        t: term.terminalId,
        mid: opts.pendingMessageId
      }),
      color: '#FFFFFF',
      bgcolor: '#2563EB'
    }
  })

  return {
    summary: `[Orca] ${opts.workspaceName} 请选择目标终端`,
    head: {
      text: '🔀 请选择要发送到的终端',
      bgcolor: '#2563EB',
      tcolor: '#FFFFFF'
    },
    body: {
      title: opts.workspaceName,
      content: preview
        ? `当前有多个等待中的终端，请选择将以下消息发送到哪一个：\n> ${preview}`
        : '当前工作区有多个等待中的终端，请选择目标终端：'
    },
    action: actions,
    footer: [
      {
        text: `候选终端: ${opts.terminals.length}`,
        ts: nowSec()
      }
    ]
  }
}

/**
 * Workspace selector card with one-click bind buttons.
 */
export function buildWorkspaceListCard(
  workspaces: readonly WorkspaceSummary[],
  currentBindingWorkspaceId?: string
): TuituiOutboundInteractiveMessage {
  const visible = workspaces.slice(0, 10)
  const lines = visible.map((ws) => {
    const currentMark = ws.id === currentBindingWorkspaceId ? '✅ [当前绑定] ' : ''
    const branchPart = ws.branch ? ` (${ws.branch})` : ''
    const statusPart = ws.statusState ? ` · ${ws.statusState}` : ''
    return `- ${currentMark}${ws.name}${branchPart}${statusPart}`
  })

  const actions: TuituiInteractiveAction[] = visible.map((ws, idx) => {
    const isCurrent = ws.id === currentBindingWorkspaceId
    const label = isCurrent ? `✓ ${ws.name}` : `绑定 ${ws.name}`
    return {
      text: truncateText(label, 40, 'head').text,
      name: `bind_ws_${idx}`,
      value: encodeCardAction({ a: 'bind_ws', ws: ws.id }),
      color: isCurrent ? '#FFFFFF' : '#1E293B',
      bgcolor: isCurrent ? '#10B981' : '#F1F5F9',
      bordercolor: isCurrent ? '#10B981' : '#CBD5E1'
    }
  })

  return {
    summary: `[Orca] 工作区列表 (${workspaces.length})`,
    head: {
      text: '📁 Orca 工作区列表',
      bgcolor: '#1E40AF',
      tcolor: '#FFFFFF'
    },
    body: {
      title: `共 ${workspaces.length} 个工作区${workspaces.length > visible.length ? `（显示前 ${visible.length} 个）` : ''}`,
      content: lines.length > 0 ? lines.join('\n') : '当前没有可用的 Orca 工作区。'
    },
    ...(actions.length > 0 ? { action: actions } : {}),
    footer: [
      {
        text: '点击按钮可将当前会话绑定到对应工作区（需要 Admin 权限）',
        ts: nowSec()
      }
    ]
  }
}

/**
 * Recent agent sessions card with one-click resume buttons.
 */
export function buildSessionListCard(
  sessions: readonly SessionCardItem[]
): TuituiOutboundInteractiveMessage {
  const visible = sessions.slice(0, 8)
  const lines = visible.map((s, idx) => {
    const runBadge = s.running ? ' [运行中]' : ''
    const branchPart = s.branch ? ` (${s.branch})` : ''
    const title = truncateText(s.title || s.sessionId, 60, 'head').text
    return `${idx + 1}. [${s.agent}]${runBadge} ${title}${branchPart}`
  })

  const actions: TuituiInteractiveAction[] = visible.map((s, idx) => ({
    text: truncateText(`恢复 #${idx + 1} (${s.agent})`, 36, 'head').text,
    name: `resume_session_${idx}`,
    value: encodeCardAction({
      a: 'resume_session',
      sid: s.sessionId,
      ag: s.agent,
      ...(s.workspaceId ? { ws: s.workspaceId } : {})
    }),
    color: '#FFFFFF',
    bgcolor: '#2563EB'
  }))

  return {
    summary: `[Orca] 最近会话 (${sessions.length})`,
    head: {
      text: '🕒 最近 Agent 会话',
      bgcolor: '#0F766E',
      tcolor: '#FFFFFF'
    },
    body: {
      title: `共 ${sessions.length} 条记录${sessions.length > visible.length ? `（显示前 ${visible.length} 条）` : ''}`,
      content: lines.length > 0 ? lines.join('\n') : '暂无可恢复的历史会话。'
    },
    ...(actions.length > 0 ? { action: actions } : {}),
    footer: [
      {
        text: '点击下方按钮恢复对应会话',
        ts: nowSec()
      }
    ]
  }
}

/**
 * Scheduled automations card with enable/disable toggle buttons.
 */
export function buildAutomationListCard(
  automations: readonly AutomationCardItem[]
): TuituiOutboundInteractiveMessage {
  const visible = automations.slice(0, 10)
  const lines = visible.map((auto) => {
    const badge = auto.enabled ? '🟢 已启用' : '⚪ 已暂停'
    const sched = auto.schedule ? ` · ${auto.schedule}` : ''
    return `- ${badge} **${auto.name}** (${auto.agent}${sched})`
  })

  const actions: TuituiInteractiveAction[] = visible.map((auto, idx) => ({
    text: truncateText(`${auto.enabled ? '暂停' : '启用'} ${auto.name}`, 40, 'head').text,
    name: `toggle_auto_${idx}`,
    value: encodeCardAction({
      a: 'toggle_auto',
      aid: auto.id,
      en: !auto.enabled
    }),
    color: '#FFFFFF',
    bgcolor: auto.enabled ? '#D97706' : '#10B981'
  }))

  return {
    summary: `[Orca] 定时任务 (${automations.length})`,
    head: {
      text: '⏱ Orca 定时任务 (Automations)',
      bgcolor: '#4338CA',
      tcolor: '#FFFFFF'
    },
    body: {
      title: `共 ${automations.length} 个定时任务`,
      content: lines.length > 0 ? lines.join('\n') : '当前没有配置任何定时任务。'
    },
    ...(actions.length > 0 ? { action: actions } : {}),
    footer: [
      {
        text: '仅 Admin 可启停定时任务',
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

  const actions: TuituiInteractiveAction[] = opts.options.slice(0, 10).map((option, idx) => ({
    text: truncateText(option, 40, 'head').text,
    name: `bot_choice_${idx}`,
    value: encodeCardAction({
      a: 'bot_choice',
      rid: opts.askId,
      ck: opts.conversationKey,
      opt: option
    }),
    color: '#FFFFFF',
    bgcolor: idx === 0 ? '#2563EB' : '#475569'
  }))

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
