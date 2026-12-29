import crypto from 'node:crypto'
import type { ToTarget } from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccessRole,
  ConversationKind,
  InteractiveCardActionPayload
} from '../shared/types.js'
import { buildBotDecisionCard, buildLockedCard } from './cards.js'
import type { ConfigStore } from './config-store.js'
import { formatUserRequestBlock, wrapReferenceContext } from './context-builder.js'
import { conversationToImTarget, readSafeLocalFile } from './helpers.js'
import { redactSecrets, truncateText } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

export const DEFAULT_WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [0, 600, 1800]
const WEBHOOK_ATTEMPT_TIMEOUT_MS = 15_000
const MAX_STORED_CONVERSATIONS = 500
const MAX_STORED_QUESTIONS = 300
const MAX_TIMED_OUT_REQUESTS = 300

const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)\]]+/gi

export interface BotConversationRef {
  conversationKey: string
  kind: ConversationKind
  targetId: string
  teamId?: string
  parentPostId?: string
  chatName: string
  botName: string
  updatedAt: number
}

export interface PendingBotRequest {
  requestId: string
  conversationKey: string
  botName: string
  kind: ConversationKind
  targetId: string
  teamId?: string
  parentPostId?: string
  sourceMessageId?: string
  senderAccount: string
  senderName: string
  senderRole: AccessRole
  createdAt: number
  timedOut: boolean
  completed: boolean
  timer: ReturnType<typeof setTimeout> | null
}

export interface PendingBotQuestion {
  questionId: string
  conversationKey: string
  botName: string
  question: string
  options: Array<{ label: string; detail?: string }>
  messageId?: string
  createdAt: number
  answered: boolean
}

export interface BotDispatchPayload {
  request_id: string
  conversation_key: string
  chat_type: ConversationKind
  chat_name: string
  message_id: string
  sender_name: string
  sender_role: AccessRole
  is_owner: boolean
  target_bot: string
  text: string
  received_at: number
  source?: 'tuitui_message' | 'card_action'
  action?: string
  option_labels?: string[]
  question_id?: string
}

export interface DispatchToBotOptions {
  botName: string
  kind: ConversationKind
  targetId: string
  teamId?: string
  parentPostId?: string
  chatName?: string
  messageId?: string
  senderAccount: string
  senderName?: string
  senderRole: AccessRole
  /** Message prompt already wrapped with `[REFERENCE_CONTEXT]` / `[USER_REQUEST]`. */
  text: string
  source?: 'tuitui_message' | 'card_action'
  action?: string
  optionLabels?: string[]
  questionId?: string
}

export interface DispatchToBotResult {
  ok: boolean
  requestId?: string
  conversationKey?: string
  error?: string
}

export interface BridgeProgressParams {
  request_id: string
  text: string
  stage?: string
}

export interface BridgeCompleteParams {
  request_id: string
  answer: string
}

export interface BridgeFailParams {
  request_id: string
  error: string
}

export interface BridgeAskParams {
  conversation_key: string
  question: string
  options: Array<string | { label: string; detail?: string }>
}

export interface BridgeNotifyParams {
  conversation_key: string
  text: string
}

export interface BridgeSendFileParams {
  conversation_key: string
  file_path: string
  caption?: string
}

export interface BotCardActionSender {
  account: string
  name?: string
  role: AccessRole
}

export interface BotCardActionContext {
  toTarget?: ToTarget
  messageId?: string
}

export interface OrcaBotBridgeOptions {
  configStore: ConfigStore
  tuituiManager: TuituiManager
  orca?: Pick<OrcaWorkerApi, 'log'>
  fetchImpl?: typeof fetch
  retryDelaysMs?: readonly number[]
}

/**
 * Generates a deterministic, opaque `conversation_key` (e.g. `tt_direct_<hash>`,
 * `tt_group_<hash>`, `tt_channel_<hash>`) so Orca Bots never see raw Tuitui IDs or credentials.
 */
export function makeOpaqueConversationKey(
  kind: ConversationKind,
  targetId: string,
  teamId?: string,
  parentPostId?: string
): string {
  const raw = `${kind}:${(teamId ?? '').trim()}:${targetId.trim()}:${(parentPostId ?? '').trim()}`
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
  return `tt_${kind}_${hash}`
}

/**
 * Strips all HTTP(S) URLs and redacts dynamic secrets so webhook URLs never leak
 * into logs, audit records, or Tuitui messages.
 */
export function sanitizeBridgeError(
  err: unknown,
  dynamicSecrets?: readonly string[]
): string {
  const raw = err instanceof Error ? err.message || err.name : String(err)
  const withoutUrls = raw.replace(URL_PATTERN, '[REDACTED_URL]')
  const redacted = redactSecrets(withoutUrls, dynamicSecrets)
  return truncateText(redacted, 400, 'head').text
}

function toImTarget(ref: Pick<BotConversationRef, 'kind' | 'targetId'>): ToTarget | null {
  return conversationToImTarget(ref.kind, ref.targetId)
}

class NonRetryableWebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NonRetryableWebhookError'
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned || 'bot'
}

export class OrcaBotBridge {
  private readonly configStore: ConfigStore
  private readonly tuituiManager: TuituiManager
  private readonly log: (msg: string) => void
  private readonly fetchImpl: typeof fetch
  private readonly retryDelaysMs: readonly number[]

  private readonly pendingRequests = new Map<string, PendingBotRequest>()
  private readonly conversations = new Map<string, BotConversationRef>()
  private readonly pendingQuestions = new Map<string, PendingBotQuestion>()
  private disposed = false

  constructor(options: OrcaBotBridgeOptions) {
    this.configStore = options.configStore
    this.tuituiManager = options.tuituiManager
    this.log = options.orca ? (m) => options.orca!.log(m) : () => {}
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS
  }

  getConversation(conversationKey: string): BotConversationRef | undefined {
    const ref = this.conversations.get(conversationKey)
    return ref ? { ...ref } : undefined
  }

  getPendingRequest(requestId: string): Omit<PendingBotRequest, 'timer'> | undefined {
    const req = this.pendingRequests.get(requestId)
    if (!req) return undefined
    const { timer: _timer, ...rest } = req
    return { ...rest }
  }

  getPendingCount(): number {
    let count = 0
    for (const req of this.pendingRequests.values()) {
      if (!req.completed && !req.timedOut) {
        count += 1
      }
    }
    return count
  }

  /**
   * Dispatches an inbound Tuitui message or card action to an Orca Native Bot webhook
   * with exponential retry (`[0, 600, 1800]` ms) and timeout tracking.
   */
  async dispatchToBot(opts: DispatchToBotOptions): Promise<DispatchToBotResult> {
    if (this.disposed) {
      return { ok: false, error: 'Orca Bot Bridge 已停止。' }
    }

    const route = await this.configStore.getBotRouteMeta(opts.botName)
    if (!route) {
      return { ok: false, error: `未找到名为 "${opts.botName}" 的 Orca Bot 路由。` }
    }
    if (!route.enabled) {
      return { ok: false, error: `Orca Bot "${route.name}" 当前未启用。` }
    }

    const webhookUrl = await this.configStore.getBotWebhookUrl(route.name)
    if (!webhookUrl) {
      return {
        ok: false,
        error: `Orca Bot "${route.name}" 未配置 Webhook URL，请在 Orca 面板中设置。`
      }
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(webhookUrl)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Invalid protocol')
      }
    } catch {
      return {
        ok: false,
        error: `Orca Bot "${route.name}" 的 Webhook URL 格式无效。`
      }
    }

    const settings = await this.configStore.getSettings()
    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const requestId = `req_${crypto.randomUUID().replace(/-/g, '')}`
    const conversationKey = makeOpaqueConversationKey(
      opts.kind,
      opts.targetId,
      opts.teamId,
      opts.parentPostId
    )
    const now = Date.now()
    const chatName = (opts.chatName ?? '').trim() || opts.kind
    const senderName = (opts.senderName ?? '').trim() || opts.senderAccount

    const convRef: BotConversationRef = {
      conversationKey,
      kind: opts.kind,
      targetId: opts.targetId,
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
      ...(opts.parentPostId ? { parentPostId: opts.parentPostId } : {}),
      chatName,
      botName: route.name,
      updatedAt: now
    }
    this.registerConversation(convRef)

    const payload: BotDispatchPayload = {
      request_id: requestId,
      conversation_key: conversationKey,
      chat_type: opts.kind,
      chat_name: chatName,
      message_id: opts.messageId ?? '',
      sender_name: senderName,
      sender_role: opts.senderRole,
      is_owner: opts.senderRole === 'admin',
      target_bot: route.name,
      text: redactSecrets(opts.text, dynamicSecrets),
      received_at: now,
      source: opts.source ?? 'tuitui_message',
      ...(opts.action ? { action: opts.action } : {}),
      ...(opts.optionLabels && opts.optionLabels.length > 0
        ? { option_labels: opts.optionLabels }
        : {}),
      ...(opts.questionId ? { question_id: opts.questionId } : {})
    }

    const timeoutMs = Math.max(15, settings.botRequestTimeoutSec) * 1000
    const pending: PendingBotRequest = {
      requestId,
      conversationKey,
      botName: route.name,
      kind: opts.kind,
      targetId: opts.targetId,
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
      ...(opts.parentPostId ? { parentPostId: opts.parentPostId } : {}),
      ...(opts.messageId ? { sourceMessageId: opts.messageId } : {}),
      senderAccount: opts.senderAccount,
      senderName,
      senderRole: opts.senderRole,
      createdAt: now,
      timedOut: false,
      completed: false,
      timer: null
    }

    // Register BEFORE posting so fast synchronous MCP callbacks find the request immediately.
    pending.timer = setTimeout(() => {
      void this.handleRequestTimeout(requestId, settings.botRequestTimeoutSec)
    }, timeoutMs)
    pending.timer.unref?.()
    this.pendingRequests.set(requestId, pending)
    this.pruneTimedOutRequests()

    try {
      await this.postWithRetry(parsedUrl.toString(), payload, dynamicSecrets)
    } catch (err) {
      this.clearRequestTimer(pending)
      this.pendingRequests.delete(requestId)
      const safeError = sanitizeBridgeError(err, [...dynamicSecrets, webhookUrl])
      this.log(`[bot-bridge] Webhook dispatch failed for ${route.name} (${requestId}): ${safeError}`)
      await this.configStore
        .appendAuditLog({
          level: 'error',
          category: 'bot-bridge',
          actor: opts.senderAccount,
          conversationId: conversationKey,
          message: `Failed to dispatch to Orca Bot "${route.name}"`,
          detail: safeError
        })
        .catch(() => {})
      return {
        ok: false,
        requestId,
        conversationKey,
        error: `调用 Orca Bot "${route.name}" 失败：${safeError}`
      }
    }

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        actor: opts.senderAccount,
        conversationId: conversationKey,
        message: `Dispatched ${payload.source} to Orca Bot "${route.name}" (${requestId})`
      })
      .catch(() => {})

    return {
      ok: true,
      requestId,
      conversationKey
    }
  }

  // ---------------------------------------------------------------------------
  // 6 MCP Bridge Callbacks
  // ---------------------------------------------------------------------------

  async handleProgress(params: BridgeProgressParams): Promise<{ ok: true; request_id: string }> {
    const pending = this.pendingRequests.get(params.request_id)
    if (!pending) {
      throw new Error(`Unknown or expired request_id: ${params.request_id}`)
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(params.text.trim(), secrets)
    const stagePart = params.stage?.trim() ? ` · ${params.stage.trim()}` : ''
    const formatted = `⏳ [${pending.botName}${stagePart}] ${safeText}`

    await this.sendTextToRef(pending, formatted)

    return { ok: true, request_id: params.request_id }
  }

  async handleComplete(
    params: BridgeCompleteParams
  ): Promise<{ ok: true; request_id: string; late: boolean }> {
    const pending = this.pendingRequests.get(params.request_id)
    if (!pending) {
      throw new Error(`Unknown or expired request_id: ${params.request_id}`)
    }

    const wasTimedOut = pending.timedOut
    this.clearRequestTimer(pending)
    pending.completed = true
    this.pendingRequests.delete(params.request_id)

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeAnswer = redactSecrets(params.answer.trim(), secrets)
    const deliveredText = wasTimedOut
      ? `ℹ️ [${pending.botName} 延迟回复]\n\n${safeAnswer}`
      : safeAnswer
    const filename = `${sanitizeFilenameSegment(pending.botName)}-reply.md`

    await this.sendMarkdownToRef(pending, deliveredText, {
      filename,
      // If late after timeout, deliver as a brand new message rather than referencing the old one
      referenceMessageId: wasTimedOut ? undefined : pending.sourceMessageId
    })

    await this.flipEmojiDone(pending)

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        conversationId: pending.conversationKey,
        message: `Completed Orca Bot "${pending.botName}" request ${params.request_id}${wasTimedOut ? ' (late after timeout)' : ''}`
      })
      .catch(() => {})

    return { ok: true, request_id: params.request_id, late: wasTimedOut }
  }

  async handleFail(
    params: BridgeFailParams
  ): Promise<{ ok: true; request_id: string; late: boolean }> {
    const pending = this.pendingRequests.get(params.request_id)
    if (!pending) {
      throw new Error(`Unknown or expired request_id: ${params.request_id}`)
    }

    const wasTimedOut = pending.timedOut
    this.clearRequestTimer(pending)
    pending.completed = true
    this.pendingRequests.delete(params.request_id)

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeErr = sanitizeBridgeError(params.error, secrets)
    const prefix = wasTimedOut ? `❌ [${pending.botName} 延迟失败通知]` : `❌ [${pending.botName}]`
    const message = `${prefix} 处理失败：${safeErr}`

    await this.sendMarkdownToRef(pending, message, {
      filename: `${sanitizeFilenameSegment(pending.botName)}-error.log`,
      referenceMessageId: wasTimedOut ? undefined : pending.sourceMessageId
    })

    await this.clearPendingEmoji(pending)

    await this.configStore
      .appendAuditLog({
        level: 'warn',
        category: 'bot-bridge',
        conversationId: pending.conversationKey,
        message: `Orca Bot "${pending.botName}" request ${params.request_id} failed`,
        detail: safeErr
      })
      .catch(() => {})

    return { ok: true, request_id: params.request_id, late: wasTimedOut }
  }

  async handleAsk(
    params: BridgeAskParams
  ): Promise<{ ok: true; question_id: string; conversation_key: string }> {
    const conv = this.conversations.get(params.conversation_key)
    if (!conv) {
      throw new Error(`Unknown conversation_key: ${params.conversation_key}`)
    }

    const normalizedOptions: Array<{ label: string; detail?: string }> = params.options
      .map((item) => {
        if (typeof item === 'string') {
          return { label: item.trim() }
        }
        return {
          label: item.label.trim(),
          ...(item.detail?.trim() ? { detail: item.detail.trim() } : {})
        }
      })
      .filter((item) => item.label.length > 0)

    if (normalizedOptions.length === 0) {
      throw new Error('At least one non-empty option is required for bridge ask')
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const questionId = `ask_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`

    const detailLines = normalizedOptions
      .filter((o) => o.detail)
      .map((o) => `- **${o.label}**: ${o.detail}`)
    const fullQuestion =
      detailLines.length > 0
        ? `${params.question.trim()}\n\n${detailLines.join('\n')}`
        : params.question.trim()

    let sentMessageId: string | undefined
    const imTarget = toImTarget(conv)

    if (imTarget) {
      const card = buildBotDecisionCard({
        askId: questionId,
        conversationKey: params.conversation_key,
        botName: conv.botName,
        question: fullQuestion,
        options: normalizedOptions.map((o) => o.label),
        dynamicSecrets: secrets
      })
      const resp = await this.tuituiManager.sendInteractive(imTarget, card)
      sentMessageId = typeof resp.msgid === 'string' ? resp.msgid : undefined
    } else if (conv.kind === 'channel' && conv.teamId) {
      // Teams channels do not support IM interactive cards; render a Markdown prompt instead
      const optionLines = normalizedOptions.map((o, idx) =>
        o.detail ? `${idx + 1}. **${o.label}** — ${o.detail}` : `${idx + 1}. **${o.label}**`
      )
      const text = [
        `🤖 **${conv.botName} 请求确认** (ID: \`${questionId}\`)`,
        '',
        redactSecrets(params.question.trim(), secrets),
        '',
        ...optionLines,
        '',
        '请直接在本帖下回复您的选择。'
      ].join('\n')
      await this.sendMarkdownToRef(conv, text)
    } else {
      throw new Error(`Unsupported conversation target for key: ${params.conversation_key}`)
    }

    this.pendingQuestions.set(questionId, {
      questionId,
      conversationKey: params.conversation_key,
      botName: conv.botName,
      question: params.question.trim(),
      options: normalizedOptions,
      ...(sentMessageId ? { messageId: sentMessageId } : {}),
      createdAt: Date.now(),
      answered: false
    })
    this.prunePendingQuestions()

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        conversationId: params.conversation_key,
        message: `Orca Bot "${conv.botName}" sent decision card (${questionId})`
      })
      .catch(() => {})

    return {
      ok: true,
      question_id: questionId,
      conversation_key: params.conversation_key
    }
  }

  async handleNotify(
    params: BridgeNotifyParams
  ): Promise<{ ok: true; conversation_key: string }> {
    const conv = this.conversations.get(params.conversation_key)
    if (!conv) {
      throw new Error(`Unknown conversation_key: ${params.conversation_key}`)
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(params.text.trim(), secrets)

    await this.sendMarkdownToRef(conv, safeText, {
      filename: `${sanitizeFilenameSegment(conv.botName)}-notify.md`
    })

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        conversationId: params.conversation_key,
        message: `Orca Bot "${conv.botName}" delivered async notification`
      })
      .catch(() => {})

    return { ok: true, conversation_key: params.conversation_key }
  }

  async handleSendFile(
    params: BridgeSendFileParams
  ): Promise<{ ok: true; conversation_key: string; filename: string }> {
    const conv = this.conversations.get(params.conversation_key)
    if (!conv) {
      throw new Error(`Unknown conversation_key: ${params.conversation_key}`)
    }

    let safeFile: Awaited<ReturnType<typeof readSafeLocalFile>>
    try {
      safeFile = await readSafeLocalFile(params.file_path)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.startsWith('Access denied:')) {
        await this.configStore
          .appendAuditLog({
            level: 'warn',
            category: 'bot-bridge',
            conversationId: params.conversation_key,
            message: 'Blocked bridge_send_file for sensitive or disallowed path'
          })
          .catch(() => {})
      }
      throw err
    }

    const client = this.tuituiManager.getClient()
    if (!client) {
      throw new Error('Tuitui client is not connected')
    }

    const { filename, bytes: fileBytes } = safeFile
    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeCaption = params.caption?.trim()
      ? redactSecrets(params.caption.trim(), secrets)
      : undefined

    const imTarget = toImTarget(conv)
    if (imTarget) {
      if (safeCaption) {
        await client.im.sendText({ to: imTarget, text: safeCaption })
      }
      await client.im.sendFile({
        to: imTarget,
        source: { data: fileBytes, filename },
        filename
      })
    } else if (conv.kind === 'channel' && conv.teamId) {
      await client.teams.sendFile({
        teamId: conv.teamId,
        channelId: conv.targetId,
        parentId: conv.parentPostId,
        text: safeCaption,
        source: { data: fileBytes, filename },
        filename
      })
    } else {
      throw new Error(`Unsupported conversation target for key: ${params.conversation_key}`)
    }

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        conversationId: params.conversation_key,
        message: `Orca Bot "${conv.botName}" uploaded file "${filename}"`
      })
      .catch(() => {})

    return {
      ok: true,
      conversation_key: params.conversation_key,
      filename
    }
  }

  // ---------------------------------------------------------------------------
  // Interactive Card Action Callback (`bot_choice` / `bot_answer`)
  // ---------------------------------------------------------------------------

  async handleBotCardAction(
    payload: InteractiveCardActionPayload,
    sender: BotCardActionSender,
    context?: BotCardActionContext
  ): Promise<DispatchToBotResult> {
    const questionId = payload.rid?.trim()
    const selectedOption = payload.opt?.trim() || payload.txt?.trim() || ''
    const question = questionId ? this.pendingQuestions.get(questionId) : undefined
    const conversationKey = payload.ck?.trim() || question?.conversationKey

    if (!selectedOption) {
      return { ok: false, error: '未识别到有效选项。' }
    }

    const conv = conversationKey ? this.conversations.get(conversationKey) : undefined
    if (!conv) {
      return { ok: false, error: '对应的 Orca Bot 会话已过期，请重新发起对话。' }
    }

    const actorLabel = sender.name ? `${sender.name} (${sender.account})` : sender.account
    const imTarget = context?.toTarget ?? toImTarget(conv)
    const cardMsgId = context?.messageId ?? question?.messageId

    if (question?.answered) {
      if (imTarget && cardMsgId) {
        await this.tuituiManager
          .modifyInteractive(
            imTarget,
            cardMsgId,
            buildLockedCard(`🤖 ${conv.botName} 确认已完成`, '该决策卡片已处理')
          )
          .catch(() => {})
      }
      return { ok: false, error: '该决策卡片已被处理，请勿重复提交。' }
    }

    if (question) {
      question.answered = true
    }

    if (imTarget && cardMsgId) {
      await this.tuituiManager
        .modifyInteractive(
          imTarget,
          cardMsgId,
          buildLockedCard(
            `🤖 ${conv.botName} 确认已提交`,
            `✅ ${actorLabel} 选择了：${selectedOption}`,
            question ? truncateText(question.question, 300, 'head').text : undefined
          )
        )
        .catch(() => {})
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const refContext = question
      ? wrapReferenceContext(`Original Bot Question (${question.questionId}):\n${question.question}`, secrets)
      : ''
    const userBlock = formatUserRequestBlock(
      `Selected card option: ${selectedOption}`,
      sender.name,
      sender.account,
      sender.role,
      secrets
    )
    const promptText = refContext ? `${refContext}\n\n${userBlock}` : userBlock

    const dispatchRes = await this.dispatchToBot({
      botName: conv.botName,
      kind: conv.kind,
      targetId: conv.targetId,
      teamId: conv.teamId,
      parentPostId: conv.parentPostId,
      chatName: conv.chatName,
      messageId: cardMsgId,
      senderAccount: sender.account,
      senderName: sender.name,
      senderRole: sender.role,
      text: promptText,
      source: 'card_action',
      action: 'answer',
      optionLabels: [selectedOption],
      questionId
    })

    if (!dispatchRes.ok && imTarget) {
      await this.tuituiManager
        .sendMarkdownOrAttachment(imTarget, `❌ 回调 Orca Bot 失败：${dispatchRes.error ?? '未知错误'}`)
        .catch(() => {})
    }

    return dispatchRes
  }

  /**
   * Clears all active request timeout timers and releases in-memory state.
   */
  dispose(): void {
    this.disposed = true
    for (const pending of this.pendingRequests.values()) {
      this.clearRequestTimer(pending)
    }
    this.pendingRequests.clear()
    this.pendingQuestions.clear()
    this.conversations.clear()
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async postWithRetry(
    url: string,
    payload: BotDispatchPayload,
    dynamicSecrets: readonly string[]
  ): Promise<void> {
    const delays = this.retryDelaysMs.length > 0 ? this.retryDelaysMs : [0]
    let lastError: unknown

    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (this.disposed) {
        throw new Error('Bridge disposed during webhook dispatch')
      }

      const delay = delays[attempt] ?? 0
      if (delay > 0) {
        await sleep(delay)
      }

      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), WEBHOOK_ATTEMPT_TIMEOUT_MS)
        timer.unref?.()

        let response: Response
        try {
          response = await this.fetchImpl(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload),
            signal: controller.signal
          })
        } finally {
          clearTimeout(timer)
        }

        if (response.ok) {
          return
        }

        const bodySnippet = await response
          .text()
          .then((t) => truncateText(t.trim(), 200, 'head').text)
          .catch(() => '')
        const statusMessage = `Webhook responded with HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`
        if (!isRetryableHttpStatus(response.status)) {
          throw new NonRetryableWebhookError(statusMessage)
        }
        const statusErr = new Error(statusMessage)
        lastError = statusErr

        if (attempt === delays.length - 1) {
          throw statusErr
        }
      } catch (err) {
        if (err instanceof NonRetryableWebhookError) {
          throw err
        }
        lastError = err
        if (attempt === delays.length - 1) {
          throw err
        }
        const safeErr = sanitizeBridgeError(err, [...dynamicSecrets, url])
        this.log(
          `[bot-bridge] Webhook attempt ${attempt + 1}/${delays.length} failed, retrying: ${safeErr}`
        )
      }
    }

    throw lastError ?? new Error('Webhook dispatch failed')
  }

  private async handleRequestTimeout(requestId: string, timeoutSec: number): Promise<void> {
    const pending = this.pendingRequests.get(requestId)
    if (!pending || pending.completed || pending.timedOut) return

    pending.timedOut = true
    pending.timer = null

    await this.clearPendingEmoji(pending)

    const notice = `⏱ Orca Bot "${pending.botName}" 在 ${timeoutSec} 秒内未返回结果，已标记为超时。若后续返回结果，仍将作为新消息发送。`
    await this.sendTextToRef(pending, notice).catch((err) => {
      const safeErr = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Failed to send timeout notice for ${requestId}: ${safeErr}`)
    })

    await this.configStore
      .appendAuditLog({
        level: 'warn',
        category: 'bot-bridge',
        conversationId: pending.conversationKey,
        message: `Orca Bot "${pending.botName}" request ${requestId} timed out after ${timeoutSec}s`
      })
      .catch(() => {})
  }

  private async sendTextToRef(
    ref: Pick<BotConversationRef, 'kind' | 'targetId' | 'teamId' | 'parentPostId'>,
    text: string
  ): Promise<void> {
    const client = this.tuituiManager.getClient()
    if (!client) {
      throw new Error('Tuitui client is not connected')
    }
    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(text, secrets)

    const imTarget = toImTarget(ref)
    if (imTarget) {
      await client.im.sendText({ to: imTarget, text: safeText })
      return
    }
    if (ref.kind === 'channel' && ref.teamId) {
      await client.teams.sendPost({
        teamId: ref.teamId,
        channelId: ref.targetId,
        parentId: ref.parentPostId,
        text: safeText
      })
      return
    }
    throw new Error(`Unsupported target kind: ${ref.kind}`)
  }

  private async sendMarkdownToRef(
    ref: Pick<BotConversationRef, 'kind' | 'targetId' | 'teamId' | 'parentPostId'>,
    text: string,
    opts?: { filename?: string; referenceMessageId?: string }
  ): Promise<void> {
    const imTarget = toImTarget(ref)
    if (imTarget) {
      await this.tuituiManager.sendMarkdownOrAttachment(imTarget, text, {
        filename: opts?.filename,
        referenceMessageId: opts?.referenceMessageId
      })
      return
    }
    if (ref.kind === 'channel' && ref.teamId) {
      await this.tuituiManager.sendMarkdownOrAttachment(null, text, {
        filename: opts?.filename,
        teamsTarget: {
          teamId: ref.teamId,
          channelId: ref.targetId,
          parentId: ref.parentPostId
        }
      })
      return
    }
    throw new Error(`Unsupported target kind: ${ref.kind}`)
  }

  private async flipEmojiDone(pending: PendingBotRequest): Promise<void> {
    if (!pending.sourceMessageId) return
    const imTarget = toImTarget(pending)
    if (imTarget) {
      await this.tuituiManager.markImMessageDone(imTarget, pending.sourceMessageId)
      return
    }
    if (pending.kind === 'channel' && pending.teamId) {
      await this.tuituiManager.markTeamsPostDone(
        pending.teamId,
        pending.targetId,
        pending.sourceMessageId
      )
    }
  }

  private async clearPendingEmoji(pending: PendingBotRequest): Promise<void> {
    if (!pending.sourceMessageId) return
    const imTarget = toImTarget(pending)
    if (imTarget) {
      await this.tuituiManager.clearImPendingEmoji(imTarget, pending.sourceMessageId)
      return
    }
    if (pending.kind === 'channel' && pending.teamId) {
      await this.tuituiManager.clearTeamsPendingEmoji(
        pending.teamId,
        pending.targetId,
        pending.sourceMessageId
      )
    }
  }

  private clearRequestTimer(pending: PendingBotRequest): void {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
  }

  private registerConversation(ref: BotConversationRef): void {
    this.conversations.set(ref.conversationKey, ref)
    if (this.conversations.size > MAX_STORED_CONVERSATIONS) {
      const oldest = Array.from(this.conversations.values())
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, this.conversations.size - MAX_STORED_CONVERSATIONS)
      for (const item of oldest) {
        this.conversations.delete(item.conversationKey)
      }
    }
  }

  private prunePendingQuestions(): void {
    if (this.pendingQuestions.size <= MAX_STORED_QUESTIONS) return
    const oldest = Array.from(this.pendingQuestions.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, this.pendingQuestions.size - MAX_STORED_QUESTIONS)
    for (const q of oldest) {
      this.pendingQuestions.delete(q.questionId)
    }
  }

  private pruneTimedOutRequests(): void {
    const timedOut: PendingBotRequest[] = []
    for (const req of this.pendingRequests.values()) {
      if (req.timedOut && !req.completed) {
        timedOut.push(req)
      }
    }
    if (timedOut.length <= MAX_TIMED_OUT_REQUESTS) return
    timedOut.sort((a, b) => a.createdAt - b.createdAt)
    const excess = timedOut.slice(0, timedOut.length - MAX_TIMED_OUT_REQUESTS)
    for (const req of excess) {
      this.clearRequestTimer(req)
      this.pendingRequests.delete(req.requestId)
    }
  }
}
