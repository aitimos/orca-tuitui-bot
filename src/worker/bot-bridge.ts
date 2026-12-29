import crypto from 'node:crypto'
import type { ToTarget, TuituiAgentEventContext } from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccessRole,
  ConversationKind,
  InteractiveCardActionPayload,
  PluginSettings,
  ReplyHandleBinding,
  SelfCheckSnapshot
} from '../shared/types.js'
import {
  isGroupMemberOptedIn,
  parseAccessList,
  type AccessControl
} from './access-control.js'
import { buildBotDecisionCard, buildLockedCard, buildSelfCheckCard } from './cards.js'
import type { ConfigStore, PersistedConversationRef } from './config-store.js'
import { formatUserRequestBlock, wrapReferenceContext } from './context-builder.js'
import { conversationToImTarget, readSafeLocalFile } from './helpers.js'
import { redactSecrets, truncateText } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

export const DEFAULT_WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [0, 600, 1800]
export const PRIVATE_REPLY_PREFIX = 'priv_'
export const GROUP_MEMBER_KEY_PREFIX = 'mem_'
export const UNLISTED_GROUP_KEY_PREFIX = 'unl_'

const WEBHOOK_ATTEMPT_TIMEOUT_MS = 15_000
const MAX_STORED_CONVERSATIONS = 500
const MAX_STORED_REPLY_HANDLES = 500
const MAX_STORED_QUESTIONS = 300
const MAX_FINISHED_REQUESTS = 300

const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)\]]+/gi

export interface BotConversationRef extends PersistedConversationRef {}

export interface OwnerDmDelivery {
  account: string
  pairingRevision: string
}

export interface PendingBotRequest {
  requestId: string
  conversationKey: string
  botName: string
  appScope: string
  routeRevision: string
  kind: ConversationKind
  targetId: string
  teamId?: string
  parentPostId?: string
  chatName: string
  sourceMessageId?: string
  senderAccount: string
  senderName: string
  senderRole: AccessRole
  ownerDm?: OwnerDmDelivery
  unlistedGroup?: boolean
  memberRevoked?: boolean
  unlistedRevoked?: boolean
  createdAt: number
  timedOut: boolean
  completed: boolean
  settling?: boolean
  timer: ReturnType<typeof setTimeout> | null
  agentContext?: TuituiAgentEventContext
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

interface SelfCheckInternalState {
  probeId: string
  targetAccount: string
  pairingRevision: string
  messageId?: string
  state: 'sent' | 'confirmed' | 'failed'
  sentAt: number
  confirmedAt?: number
  latencyMs?: number
  error?: string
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
  unlistedGroup?: boolean
  /** Pre-selected conversation key (e.g. from a card callback on a `priv_` handle). */
  conversationKeyOverride?: string
  /** Force owner-dm delivery (e.g. card callback on an existing `priv_` handle even after switching back to in-place). */
  ownerDmOverride?: OwnerDmDelivery
  /** Message prompt already wrapped with `[REFERENCE_CONTEXT]` / `[USER_REQUEST]` or read-only framing. */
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
  ownerDm?: boolean
  error?: string
}

export interface BridgeProgressParams {
  request_id: string
  text: string
  stage?: string
  /** When true, only reports progress to Tuitui's native Agent activity timeline without sending a chat message. */
  silent?: boolean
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
  accessControl?: AccessControl
  tuituiManager: TuituiManager
  orca?: Pick<OrcaWorkerApi, 'log'>
  fetchImpl?: typeof fetch
  retryDelaysMs?: readonly number[]
  onPendingCountChange?: (count: number) => void
  onStateChanged?: () => void
}

/**
 * Normalizes `(apiBaseUrl, appId)` into a stable scope string so changing credentials
 * automatically invalidates old route verifications and private reply handles.
 */
export function buildAppScope(apiBaseUrl: string, appId: string): string {
  const cleanUrl = apiBaseUrl.trim().replace(/\/+$/, '').toLowerCase()
  const cleanApp = appId.trim()
  return `${cleanUrl}|${cleanApp}`
}

/**
 * Derives a deterministic pairing revision tied to `(appScope, ownerAccount)`.
 */
export function ownerPairingRevision(appScope: string, ownerAccount: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([appScope, ownerAccount.trim().toLowerCase()]))
    .digest('hex')
    .slice(0, 16)
}

/**
 * Fingerprints `(botName, webhookUrl)` without storing the raw URL.
 */
export function routeFingerprint(botName: string, webhookUrl: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([botName.trim().toLowerCase(), webhookUrl.trim()]))
    .digest('hex')
    .slice(0, 20)
}

/**
 * Builds the verification lookup key for a route under a specific Tuitui app scope.
 */
export function scopedRouteKey(appScope: string, routeRevision: string): string {
  return `${appScope}::${routeRevision}`
}

/**
 * Generates a deterministic, opaque public `conversation_key` (`tt_direct_*`, `tt_group_*`,
 * `tt_channel_*`) so Orca Bots never see raw Tuitui IDs or credentials.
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
 * Generates a deterministic opaque private reply handle (`priv_*`) for `owner-dm` mode.
 */
export function makePrivateReplyKey(
  pairingRevision: string,
  botName: string,
  kind: 'group' | 'channel',
  targetId: string,
  teamId?: string,
  parentPostId?: string
): string {
  const raw = JSON.stringify([
    pairingRevision,
    botName.trim().toLowerCase(),
    kind,
    (teamId ?? '').trim(),
    targetId.trim(),
    (parentPostId ?? '').trim()
  ])
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
  return `${PRIVATE_REPLY_PREFIX}${hash}`
}

/**
 * Generates a single-message scoped conversation key (`mem_*` or `unl_*`).
 * These keys are NEVER persisted in `conversations` or `replyHandles`.
 */
export function makeScopedRequestKey(
  scope: 'group_member' | 'unlisted_group',
  appScope: string,
  kind: 'group' | 'channel',
  targetId: string,
  messageId: string,
  teamId?: string
): string {
  const prefix = scope === 'group_member' ? GROUP_MEMBER_KEY_PREFIX : UNLISTED_GROUP_KEY_PREFIX
  const raw = JSON.stringify([
    scope,
    appScope,
    kind,
    (teamId ?? '').trim(),
    targetId.trim(),
    messageId.trim() || crypto.randomUUID()
  ])
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
  return `${prefix}${hash}`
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

function extractMessageId(resp: unknown): string | undefined {
  if (!resp || typeof resp !== 'object') return undefined
  const rec = resp as Record<string, unknown>
  if (typeof rec.msgid === 'string' && rec.msgid.trim()) return rec.msgid.trim()
  if (rec.data && typeof rec.data === 'object') {
    const data = rec.data as Record<string, unknown>
    if (typeof data.msgid === 'string' && data.msgid.trim()) return data.msgid.trim()
  }
  return undefined
}

class NonRetryableWebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NonRetryableWebhookError'
  }
}

export class BridgeForbiddenError extends Error {
  readonly code = 'forbidden'
  constructor(message: string) {
    super(message)
    this.name = 'BridgeForbiddenError'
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
  private readonly accessControl?: AccessControl
  private readonly tuituiManager: TuituiManager
  private readonly log: (msg: string) => void
  private readonly fetchImpl: typeof fetch
  private readonly retryDelaysMs: readonly number[]
  private readonly onPendingCountChange?: (count: number) => void
  private readonly onStateChanged?: () => void

  private readonly pendingRequests = new Map<string, PendingBotRequest>()
  private readonly conversations = new Map<string, BotConversationRef>()
  private readonly replyHandles = new Map<string, ReplyHandleBinding>()
  private readonly pendingQuestions = new Map<string, PendingBotQuestion>()
  private selfCheck: SelfCheckInternalState | null = null
  private disposed = false

  constructor(options: OrcaBotBridgeOptions) {
    this.configStore = options.configStore
    this.accessControl = options.accessControl
    this.tuituiManager = options.tuituiManager
    this.log = options.orca ? (m) => options.orca!.log(m) : () => {}
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS
    this.onPendingCountChange = options.onPendingCountChange
    this.onStateChanged = options.onStateChanged
  }

  /**
   * Hydrates persisted public conversation keys and `priv_` reply handles from storage so
   * async `notify` / `ask` / `send_file` survive worker restarts.
   */
  async initialize(): Promise<void> {
    const [convs, handles] = await Promise.all([
      this.configStore.listPersistedConversations().catch(() => []),
      this.configStore.listReplyHandles().catch(() => [])
    ])
    for (const c of convs) {
      if (
        !c.conversationKey.startsWith(GROUP_MEMBER_KEY_PREFIX) &&
        !c.conversationKey.startsWith(UNLISTED_GROUP_KEY_PREFIX) &&
        !c.conversationKey.startsWith(PRIVATE_REPLY_PREFIX)
      ) {
        this.conversations.set(c.conversationKey, c)
      }
    }
    for (const h of handles) {
      if (h.conversationKey.startsWith(PRIVATE_REPLY_PREFIX)) {
        this.replyHandles.set(h.conversationKey, h)
      }
    }
  }

  getConversation(conversationKey: string): BotConversationRef | undefined {
    const ref = this.conversations.get(conversationKey)
    return ref ? { ...ref } : undefined
  }

  getReplyHandle(conversationKey: string): ReplyHandleBinding | undefined {
    const handle = this.replyHandles.get(conversationKey)
    return handle ? { ...handle } : undefined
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
      if (!req.completed && !req.timedOut && !req.memberRevoked && !req.unlistedRevoked) {
        count += 1
      }
    }
    return count
  }

  getSelfCheckSnapshot(): SelfCheckSnapshot | undefined {
    if (!this.selfCheck) return undefined
    return {
      state: this.selfCheck.state,
      targetAccount: this.selfCheck.targetAccount,
      sentAt: this.selfCheck.sentAt,
      ...(this.selfCheck.confirmedAt !== undefined
        ? { confirmedAt: this.selfCheck.confirmedAt }
        : {}),
      ...(this.selfCheck.latencyMs !== undefined ? { latencyMs: this.selfCheck.latencyMs } : {}),
      ...(this.selfCheck.error ? { error: this.selfCheck.error } : {})
    }
  }

  /**
   * Re-evaluates all active requests against current settings and permanently revokes
   * any `group_member` (`mem_`), `unlistedGroup` (`unl_`), or `ownerDm` requests whose
   * policy/pairing has been narrowed or revoked.
   */
  async closeRevokedScopedRequests(opts?: { all?: boolean }): Promise<number> {
    const settings = await this.configStore.getSettings()
    let revokedCount = 0
    for (const req of this.pendingRequests.values()) {
      if (req.completed) continue
      const refusal = opts?.all
        ? req.senderRole === 'group_member' || req.unlistedGroup || req.ownerDm
          ? 'forbidden: revoked'
          : null
        : this.scopedAccessRefusal(req, settings)
      if (refusal) {
        if (req.senderRole === 'group_member') req.memberRevoked = true
        if (req.unlistedGroup) req.unlistedRevoked = true
        if (req.ownerDm) req.unlistedRevoked = true
        this.clearRequestTimer(req)
        revokedCount += 1
      }
    }
    if (revokedCount > 0) {
      this.emitPendingCount()
    }
    return revokedCount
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
    const appScope = buildAppScope(settings.apiBaseUrl, settings.appId)
    const routeRev = routeFingerprint(route.name, parsedUrl.toString())
    const requestId = `req_${crypto.randomUUID().replace(/-/g, '')}`
    const now = Date.now()
    const chatName = (opts.chatName ?? '').trim() || opts.kind
    const senderName = (opts.senderName ?? '').trim() || opts.senderAccount

    // Determine key namespace and delivery visibility
    let conversationKey: string
    let ownerDm: OwnerDmDelivery | undefined = opts.ownerDmOverride

    const isGroupOrChannel = opts.kind === 'group' || opts.kind === 'channel'
    if (opts.conversationKeyOverride) {
      conversationKey = opts.conversationKeyOverride
    } else if (opts.senderRole === 'group_member' && isGroupOrChannel) {
      conversationKey = makeScopedRequestKey(
        'group_member',
        appScope,
        opts.kind as 'group' | 'channel',
        opts.targetId,
        opts.messageId ?? requestId,
        opts.teamId
      )
    } else if (opts.unlistedGroup && isGroupOrChannel) {
      conversationKey = makeScopedRequestKey(
        'unlisted_group',
        appScope,
        opts.kind as 'group' | 'channel',
        opts.targetId,
        opts.messageId ?? requestId,
        opts.teamId
      )
      if (settings.groupReplyMode === 'owner-dm' && opts.senderRole === 'admin') {
        ownerDm = {
          account: opts.senderAccount,
          pairingRevision: ownerPairingRevision(appScope, opts.senderAccount)
        }
      }
    } else if (
      isGroupOrChannel &&
      settings.groupReplyMode === 'owner-dm' &&
      opts.senderRole === 'admin'
    ) {
      const pairingRevision = ownerPairingRevision(appScope, opts.senderAccount)
      conversationKey = makePrivateReplyKey(
        pairingRevision,
        route.name,
        opts.kind as 'group' | 'channel',
        opts.targetId,
        opts.teamId,
        opts.parentPostId
      )
      ownerDm = { account: opts.senderAccount, pairingRevision }
      await this.registerReplyHandle({
        conversationKey,
        visibility: 'owner-dm',
        sourceKind: opts.kind as 'group' | 'channel',
        sourceTargetId: opts.targetId,
        ...(opts.teamId ? { sourceTeamId: opts.teamId } : {}),
        ...(opts.parentPostId ? { sourceParentPostId: opts.parentPostId } : {}),
        sourceChatName: chatName,
        ownerAccount: opts.senderAccount,
        pairingRevision,
        targetBot: route.name,
        updatedAt: now
      })
    } else {
      conversationKey = makeOpaqueConversationKey(
        opts.kind,
        opts.targetId,
        opts.teamId,
        opts.parentPostId
      )
      await this.registerConversation({
        conversationKey,
        kind: opts.kind,
        targetId: opts.targetId,
        ...(opts.teamId ? { teamId: opts.teamId } : {}),
        ...(opts.parentPostId ? { parentPostId: opts.parentPostId } : {}),
        chatName,
        botName: route.name,
        appScope,
        updatedAt: now
      })
    }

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
      appScope,
      routeRevision: routeRev,
      kind: opts.kind,
      targetId: opts.targetId,
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
      ...(opts.parentPostId ? { parentPostId: opts.parentPostId } : {}),
      chatName,
      ...(opts.messageId ? { sourceMessageId: opts.messageId } : {}),
      senderAccount: opts.senderAccount,
      senderName,
      senderRole: opts.senderRole,
      ...(ownerDm ? { ownerDm } : {}),
      ...(opts.unlistedGroup ? { unlistedGroup: true } : {}),
      createdAt: now,
      timedOut: false,
      completed: false,
      timer: null
    }

    pending.timer = setTimeout(() => {
      void this.handleRequestTimeout(requestId, settings.botRequestTimeoutSec)
    }, timeoutMs)
    pending.timer.unref?.()
    this.pendingRequests.set(requestId, pending)
    this.pruneFinishedRequests()
    this.emitPendingCount()

    try {
      await this.postWithRetry(parsedUrl.toString(), payload, dynamicSecrets, () =>
        this.canAttemptPendingRequest(pending)
      )
    } catch (err) {
      this.clearRequestTimer(pending)
      this.pendingRequests.delete(requestId)
      this.emitPendingCount()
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
        ...(ownerDm ? { ownerDm: true } : {}),
        error: `调用 Orca Bot "${route.name}" 失败：${safeError}`
      }
    }

    // Optional native Tuitui Agent activity reporting (/openclaw/report)
    // Never report publicly in owner-dm mode.
    if (settings.enableAgentReport && !ownerDm) {
      pending.agentContext = this.buildAgentContext(pending)
      if (pending.agentContext) {
        this.reportAgentEventSafe(pending, 'message_received')
        this.reportAgentEventSafe(pending, 'llm_input', {
          prompt: truncateText(payload.text, 1000, 'head').text
        })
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
      conversationKey,
      ...(ownerDm ? { ownerDm: true } : {})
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
    if (pending.senderRole === 'group_member') {
      throw new BridgeForbiddenError(
        'forbidden: progress updates are disabled for read-only group member requests'
      )
    }

    const settings = await this.configStore.getSettings()
    const refusal = this.scopedAccessRefusal(pending, settings)
    if (refusal) {
      this.markRevoked(pending)
      throw new BridgeForbiddenError(refusal)
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(params.text.trim(), secrets)
    const stagePart = params.stage?.trim() ? ` · ${params.stage.trim()}` : ''

    if (!params.silent) {
      const header = pending.ownerDm
        ? `⏳ [${pending.botName}${stagePart} · 来自 ${pending.chatName}] `
        : `⏳ [${pending.botName}${stagePart}] `
      const formatted = `${header}${safeText}`
      await this.deliverTextForRequest(pending, formatted)
    }

    if (settings.enableAgentReport && !pending.ownerDm) {
      const thinkingText = params.stage?.trim()
        ? `[${params.stage.trim()}] ${safeText}`
        : safeText
      this.reportAgentEventSafe(pending, 'llm_output', {
        thinking: truncateText(thinkingText, 500, 'head').text
      })
    }

    return { ok: true, request_id: params.request_id }
  }

  async handleComplete(
    params: BridgeCompleteParams
  ): Promise<{ ok: true; request_id: string; late: boolean }> {
    const pending = this.pendingRequests.get(params.request_id)
    if (!pending) {
      throw new Error(`Unknown or expired request_id: ${params.request_id}`)
    }
    if (pending.settling) {
      throw new Error(`Request is already being finalized: ${params.request_id}`)
    }

    const settings = await this.configStore.getSettings()
    const refusal = this.scopedAccessRefusal(pending, settings)
    if (refusal) {
      this.markRevoked(pending)
      throw new BridgeForbiddenError(refusal)
    }

    const wasTimedOut = pending.timedOut
    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeAnswer = redactSecrets(params.answer.trim(), secrets)

    let deliveredText = safeAnswer
    if (pending.ownerDm) {
      const originHeader = `🔒 **[私密回复 · 来自 ${pending.chatName}]**`
      deliveredText = wasTimedOut
        ? `${originHeader}\nℹ️ [${pending.botName} 延迟回复]\n\n${safeAnswer}`
        : `${originHeader}\n\n${safeAnswer}`
    } else if (wasTimedOut) {
      deliveredText = `ℹ️ [${pending.botName} 延迟回复]\n\n${safeAnswer}`
    }

    const filename = `${sanitizeFilenameSegment(pending.botName)}-reply.md`

    pending.settling = true
    try {
      await this.deliverMarkdownForRequest(pending, deliveredText, {
        filename,
        referenceMessageId: wasTimedOut || pending.ownerDm ? undefined : pending.sourceMessageId
      })
    } catch (err) {
      pending.settling = false
      throw err
    }

    this.clearRequestTimer(pending)
    pending.completed = true
    this.pendingRequests.delete(params.request_id)
    this.emitPendingCount()

    if (!pending.ownerDm) {
      await this.flipEmojiDone(pending)
    }

    // Record durable route verification for this (appScope, botName, webhookUrl)
    await this.configStore
      .recordRouteVerification(
        scopedRouteKey(pending.appScope, pending.routeRevision),
        pending.botName
      )
      .catch(() => {})
    this.onStateChanged?.()

    if (settings.enableAgentReport && !pending.ownerDm) {
      this.reportAgentEventSafe(pending, 'llm_output', {
        assistantText: truncateText(safeAnswer, 1000, 'head').text
      })
      this.reportAgentEventSafe(pending, 'agent_end')
    }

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
    if (pending.settling) {
      throw new Error(`Request is already being finalized: ${params.request_id}`)
    }

    const settings = await this.configStore.getSettings()
    const refusal = this.scopedAccessRefusal(pending, settings)
    if (refusal) {
      this.markRevoked(pending)
      throw new BridgeForbiddenError(refusal)
    }

    const wasTimedOut = pending.timedOut
    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeErr = sanitizeBridgeError(params.error, secrets)
    const originTag = pending.ownerDm ? ` · 来自 ${pending.chatName}` : ''
    const prefix = wasTimedOut
      ? `❌ [${pending.botName}${originTag} 延迟失败通知]`
      : `❌ [${pending.botName}${originTag}]`
    const message = `${prefix} 处理失败：${safeErr}`

    pending.settling = true
    try {
      await this.deliverMarkdownForRequest(pending, message, {
        filename: `${sanitizeFilenameSegment(pending.botName)}-error.log`,
        referenceMessageId: wasTimedOut || pending.ownerDm ? undefined : pending.sourceMessageId
      })
    } catch (err) {
      pending.settling = false
      throw err
    }

    this.clearRequestTimer(pending)
    pending.completed = true
    this.pendingRequests.delete(params.request_id)
    this.emitPendingCount()

    if (!pending.ownerDm) {
      await this.clearPendingEmoji(pending)
    }

    if (settings.enableAgentReport && !pending.ownerDm) {
      this.reportAgentEventSafe(pending, 'agent_end')
    }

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
    this.assertNotScopedKey(params.conversation_key)
    const settings = await this.configStore.getSettings()
    const resolved = await this.resolveProactiveTarget(params.conversation_key, settings)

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
    const baseQuestion = resolved.sourceLabel
      ? `[来自 ${resolved.sourceLabel}]\n${params.question.trim()}`
      : params.question.trim()
    const fullQuestion =
      detailLines.length > 0 ? `${baseQuestion}\n\n${detailLines.join('\n')}` : baseQuestion

    let sentMessageId: string | undefined

    if (resolved.imTarget) {
      const card = buildBotDecisionCard({
        askId: questionId,
        conversationKey: params.conversation_key,
        botName: resolved.botName,
        question: fullQuestion,
        options: normalizedOptions.map((o) => o.label),
        dynamicSecrets: secrets
      })
      const resp = await this.tuituiManager.sendInteractive(resolved.imTarget, card)
      sentMessageId = extractMessageId(resp)
    } else if (resolved.teamsTarget) {
      const optionLines = normalizedOptions.map((o, idx) =>
        o.detail ? `${idx + 1}. **${o.label}** — ${o.detail}` : `${idx + 1}. **${o.label}**`
      )
      const text = [
        `🤖 **${resolved.botName} 请求确认** (ID: \`${questionId}\`)`,
        '',
        redactSecrets(params.question.trim(), secrets),
        '',
        ...optionLines,
        '',
        '请直接在本帖下回复您的选择。'
      ].join('\n')
      await this.tuituiManager.sendMarkdownOrAttachment(null, text, {
        teamsTarget: resolved.teamsTarget
      })
    } else {
      throw new Error(`Unsupported conversation target for key: ${params.conversation_key}`)
    }

    this.pendingQuestions.set(questionId, {
      questionId,
      conversationKey: params.conversation_key,
      botName: resolved.botName,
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
        message: `Orca Bot "${resolved.botName}" sent decision card (${questionId})`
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
    this.assertNotScopedKey(params.conversation_key)
    const settings = await this.configStore.getSettings()
    const resolved = await this.resolveProactiveTarget(params.conversation_key, settings)

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeText = redactSecrets(params.text.trim(), secrets)
    const body = resolved.sourceLabel
      ? `🔒 **[私密推送 · 来自 ${resolved.sourceLabel}]**\n\n${safeText}`
      : safeText
    const filename = `${sanitizeFilenameSegment(resolved.botName)}-notify.md`

    if (resolved.imTarget) {
      await this.tuituiManager.sendMarkdownOrAttachment(resolved.imTarget, body, { filename })
    } else if (resolved.teamsTarget) {
      await this.tuituiManager.sendMarkdownOrAttachment(null, body, {
        filename,
        teamsTarget: resolved.teamsTarget
      })
    } else {
      throw new Error(`Unsupported conversation target for key: ${params.conversation_key}`)
    }

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        conversationId: params.conversation_key,
        message: `Orca Bot "${resolved.botName}" delivered async notification`
      })
      .catch(() => {})

    return { ok: true, conversation_key: params.conversation_key }
  }

  async handleSendFile(
    params: BridgeSendFileParams
  ): Promise<{ ok: true; conversation_key: string; filename: string }> {
    this.assertNotScopedKey(params.conversation_key)
    const settings = await this.configStore.getSettings()
    const resolved = await this.resolveProactiveTarget(params.conversation_key, settings)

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
    const rawCaption = params.caption?.trim()
      ? redactSecrets(params.caption.trim(), secrets)
      : undefined
    const safeCaption = resolved.sourceLabel
      ? rawCaption
        ? `🔒 [来自 ${resolved.sourceLabel}] ${rawCaption}`
        : `🔒 [来自 ${resolved.sourceLabel}]`
      : rawCaption

    if (resolved.imTarget) {
      if (safeCaption) {
        await client.im.sendText({ to: resolved.imTarget, text: safeCaption })
      }
      await client.im.sendFile({
        to: resolved.imTarget,
        source: { data: fileBytes, filename },
        filename
      })
    } else if (resolved.teamsTarget) {
      await client.teams.sendFile({
        teamId: resolved.teamsTarget.teamId,
        channelId: resolved.teamsTarget.channelId,
        parentId: resolved.teamsTarget.parentId,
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
        message: `Orca Bot "${resolved.botName}" uploaded file "${filename}"`
      })
      .catch(() => {})

    return {
      ok: true,
      conversation_key: params.conversation_key,
      filename
    }
  }

  // ---------------------------------------------------------------------------
  // Private DM Self-Check Card (Does NOT wake any Bot)
  // ---------------------------------------------------------------------------

  async sendSelfCheck(
    adminAccount?: string
  ): Promise<{ ok: true; selfCheck: SelfCheckSnapshot } | { ok: false; error: string; selfCheck?: SelfCheckSnapshot }> {
    const settings = await this.configStore.getSettings()
    const admins = parseAccessList(settings.adminAccounts)
    const targetAdmin =
      (adminAccount?.trim() &&
      admins.some((a) => a.toLowerCase() === adminAccount.trim().toLowerCase())
        ? adminAccount.trim()
        : admins[0]) ?? ''

    if (!targetAdmin) {
      return { ok: false, error: '尚未配置管理员账号，请先通过 /pair 认领管理员后再自检。' }
    }
    if (!this.tuituiManager.getClient()) {
      return { ok: false, error: '推推长连接尚未在线，请先连接后再发送自检卡。' }
    }

    const appScope = buildAppScope(settings.apiBaseUrl, settings.appId)
    const pairingRevision = ownerPairingRevision(appScope, targetAdmin)
    const probeId = `probe_${crypto.randomBytes(6).toString('hex')}`
    const sentAt = Date.now()

    try {
      const card = buildSelfCheckCard({ probeId })
      const resp = await this.tuituiManager.sendInteractive({ accounts: [targetAdmin] }, card)
      const messageId = extractMessageId(resp)

      this.selfCheck = {
        probeId,
        targetAccount: targetAdmin,
        pairingRevision,
        ...(messageId ? { messageId } : {}),
        state: 'sent',
        sentAt
      }

      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'card',
          message: `Sent DM self-check card (${probeId})`
        })
        .catch(() => {})

      this.onStateChanged?.()
      return { ok: true, selfCheck: this.getSelfCheckSnapshot()! }
    } catch (err) {
      const safeErr = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.selfCheck = {
        probeId,
        targetAccount: targetAdmin,
        pairingRevision,
        state: 'failed',
        sentAt,
        error: safeErr
      }
      this.onStateChanged?.()
      return { ok: false, error: safeErr, selfCheck: this.getSelfCheckSnapshot() }
    }
  }

  async handleSelfCheckAction(
    payload: InteractiveCardActionPayload,
    sender: BotCardActionSender,
    context?: BotCardActionContext
  ): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
    const current = this.selfCheck
    if (!current || current.state !== 'sent') {
      return { ok: false, error: '当前没有等待确认的自检卡。' }
    }
    if (sender.role !== 'admin') {
      return { ok: false, error: '仅管理员可确认私聊自检卡。' }
    }
    const probeId = payload.rid?.trim()
    if (!probeId || probeId !== current.probeId) {
      return { ok: false, error: '自检卡编号不匹配或已过期。' }
    }
    if (sender.account.trim().toLowerCase() !== current.targetAccount.toLowerCase()) {
      return { ok: false, error: '只能由接收该自检卡的管理员本人确认。' }
    }
    if (current.messageId && context?.messageId && current.messageId !== context.messageId) {
      return { ok: false, error: '自检卡消息 ID 不匹配。' }
    }

    const settings = await this.configStore.getSettings()
    const liveRev = ownerPairingRevision(
      buildAppScope(settings.apiBaseUrl, settings.appId),
      current.targetAccount
    )
    if (liveRev !== current.pairingRevision) {
      return { ok: false, error: '应用凭据或管理员配对已变更，请重新发送自检卡。' }
    }

    const confirmedAt = Date.now()
    const latencyMs = Math.max(0, confirmedAt - current.sentAt)
    current.state = 'confirmed'
    current.confirmedAt = confirmedAt
    current.latencyMs = latencyMs
    current.error = undefined

    const imTarget: ToTarget = context?.toTarget ?? { accounts: [current.targetAccount] }
    const cardMsgId = context?.messageId ?? current.messageId
    if (cardMsgId) {
      await this.tuituiManager
        .modifyInteractive(
          imTarget,
          cardMsgId,
          buildSelfCheckCard({ probeId: current.probeId, latencyMs })
        )
        .catch(() => {})
    }

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'card',
        message: `Confirmed DM self-check card (${current.probeId}) in ${latencyMs}ms`
      })
      .catch(() => {})

    this.onStateChanged?.()
    return { ok: true, latencyMs }
  }

  // ---------------------------------------------------------------------------
  // Interactive Card Action Callback (`bot_choice` / `bot_answer`)
  // ---------------------------------------------------------------------------

  async handleBotCardAction(
    payload: InteractiveCardActionPayload,
    sender: BotCardActionSender,
    context?: BotCardActionContext
  ): Promise<DispatchToBotResult> {
    if (sender.role !== 'admin' && sender.role !== 'operator') {
      return { ok: false, error: '仅授权管理员或操作员可提交决策卡片。' }
    }

    const questionId = payload.rid?.trim()
    const selectedOption = payload.opt?.trim() || payload.txt?.trim() || ''
    const question = questionId ? this.pendingQuestions.get(questionId) : undefined
    const conversationKey = payload.ck?.trim() || question?.conversationKey

    if (!selectedOption) {
      return { ok: false, error: '未识别到有效选项。' }
    }
    if (!conversationKey) {
      return { ok: false, error: '对应的 Orca Bot 会话已过期，请重新发起对话。' }
    }

    const settings = await this.configStore.getSettings()
    let resolved: Awaited<ReturnType<OrcaBotBridge['resolveProactiveTarget']>>
    try {
      this.assertNotScopedKey(conversationKey)
      resolved = await this.resolveProactiveTarget(conversationKey, settings)
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '对应的 Orca Bot 会话已失效或无权访问。'
      }
    }

    // For private reply handles, ONLY the paired owner account may click its decision card
    if (
      resolved.replyHandle &&
      sender.account.trim().toLowerCase() !== resolved.replyHandle.ownerAccount.toLowerCase()
    ) {
      return { ok: false, error: '该私密决策卡仅限对应管理员本人操作。' }
    }

    const actorLabel = sender.name ? `${sender.name} (${sender.account})` : sender.account
    const imTarget = context?.toTarget ?? resolved.imTarget
    const cardMsgId = context?.messageId ?? question?.messageId

    if (question?.answered) {
      if (imTarget && cardMsgId) {
        await this.tuituiManager
          .modifyInteractive(
            imTarget,
            cardMsgId,
            buildLockedCard(`🤖 ${resolved.botName} 确认已完成`, '该决策卡片已处理')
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
            `🤖 ${resolved.botName} 确认已提交`,
            `✅ ${actorLabel} 选择了：${selectedOption}`,
            question ? truncateText(question.question, 300, 'head').text : undefined
          )
        )
        .catch(() => {})
    }

    const secrets = await this.configStore.getAllDynamicSecrets()
    const refContext = question
      ? wrapReferenceContext(
          `Original Bot Question (${question.questionId}):\n${question.question}`,
          secrets
        )
      : ''
    const userBlock = formatUserRequestBlock(
      `Selected card option: ${selectedOption}`,
      sender.name,
      sender.account,
      sender.role,
      secrets
    )
    const promptText = refContext ? `${refContext}\n\n${userBlock}` : userBlock

    const targetMeta = resolved.replyHandle
      ? {
          kind: resolved.replyHandle.sourceKind as ConversationKind,
          targetId: resolved.replyHandle.sourceTargetId,
          teamId: resolved.replyHandle.sourceTeamId,
          parentPostId: resolved.replyHandle.sourceParentPostId,
          chatName: resolved.replyHandle.sourceChatName || resolved.replyHandle.sourceKind,
          ownerDmOverride: {
            account: resolved.replyHandle.ownerAccount,
            pairingRevision: resolved.replyHandle.pairingRevision
          }
        }
      : {
          kind: resolved.publicConv!.kind,
          targetId: resolved.publicConv!.targetId,
          teamId: resolved.publicConv!.teamId,
          parentPostId: resolved.publicConv!.parentPostId,
          chatName: resolved.publicConv!.chatName,
          ownerDmOverride: undefined
        }

    const dispatchRes = await this.dispatchToBot({
      botName: resolved.botName,
      kind: targetMeta.kind,
      targetId: targetMeta.targetId,
      teamId: targetMeta.teamId,
      parentPostId: targetMeta.parentPostId,
      chatName: targetMeta.chatName,
      messageId: cardMsgId,
      senderAccount: sender.account,
      senderName: sender.name,
      senderRole: sender.role,
      conversationKeyOverride: conversationKey,
      ownerDmOverride: targetMeta.ownerDmOverride,
      text: promptText,
      source: 'card_action',
      action: 'answer',
      optionLabels: [selectedOption],
      questionId
    })

    if (!dispatchRes.ok && imTarget) {
      await this.tuituiManager
        .sendMarkdownOrAttachment(
          imTarget,
          `❌ 回调 Orca Bot 失败：${dispatchRes.error ?? '未知错误'}`
        )
        .catch(() => {})
    }

    return dispatchRes
  }

  dispose(): void {
    this.disposed = true
    for (const pending of this.pendingRequests.values()) {
      this.clearRequestTimer(pending)
    }
    this.pendingRequests.clear()
    this.conversations.clear()
    this.replyHandles.clear()
    this.pendingQuestions.clear()
    this.selfCheck = null
    this.emitPendingCount()
  }

  // ---------------------------------------------------------------------------
  // Policy & Target Resolution Internals
  // ---------------------------------------------------------------------------

  private assertNotScopedKey(conversationKey: string): void {
    if (
      conversationKey.startsWith(GROUP_MEMBER_KEY_PREFIX) ||
      conversationKey.startsWith(UNLISTED_GROUP_KEY_PREFIX)
    ) {
      throw new BridgeForbiddenError(
        'forbidden: scoped read-only or unlisted conversation key cannot be used for ask/notify/send_file'
      )
    }
  }

  private privatePairingRefusal(
    ownerAccount: string,
    pairingRevision: string,
    settings: PluginSettings
  ): string | null {
    const admins = parseAccessList(settings.adminAccounts).map((a) => a.toLowerCase())
    if (!admins.includes(ownerAccount.trim().toLowerCase())) {
      return 'forbidden: paired admin account was removed'
    }
    const currentRev = ownerPairingRevision(
      buildAppScope(settings.apiBaseUrl, settings.appId),
      ownerAccount
    )
    if (currentRev !== pairingRevision) {
      return 'forbidden: Tuitui app scope or pairing changed'
    }
    return null
  }

  private ownerDmGroupWriteRefusal(kind: ConversationKind, settings: PluginSettings): string | null {
    if ((kind === 'group' || kind === 'channel') && settings.groupReplyMode === 'owner-dm') {
      return 'forbidden: groupReplyMode is owner-dm; proactive public group/channel writes are disabled'
    }
    return null
  }

  private scopedAccessRefusal(req: PendingBotRequest, settings: PluginSettings): string | null {
    if (req.memberRevoked) {
      return 'forbidden: group member request was revoked'
    }
    if (req.unlistedRevoked) {
      return 'forbidden: request access was revoked'
    }

    const currentScope = buildAppScope(settings.apiBaseUrl, settings.appId)
    if (req.appScope !== currentScope) {
      return 'forbidden: Tuitui app scope changed'
    }

    if (req.ownerDm) {
      const dmRefusal = this.privatePairingRefusal(
        req.ownerDm.account,
        req.ownerDm.pairingRevision,
        settings
      )
      if (dmRefusal) return dmRefusal
    }

    if (req.senderRole === 'group_member' && (req.kind === 'group' || req.kind === 'channel')) {
      if (settings.groupReplyMode !== 'in-place') {
        return 'forbidden: groupReplyMode switched away from in-place'
      }
      const allowlisted = this.accessControl
        ? this.accessControl.isGroupOrChannelAllowlisted(req.kind, req.targetId, req.teamId, settings)
        : true
      if (!allowlisted) {
        return 'forbidden: target removed from allowlist'
      }
      if (
        !isGroupMemberOptedIn({
          kind: req.kind,
          targetId: req.targetId,
          teamId: req.teamId,
          userAccount: req.senderAccount,
          settings
        })
      ) {
        return 'forbidden: group member read-only access revoked'
      }
    }

    if (req.unlistedGroup) {
      if (!settings.allowOwnerInUnlistedGroups) {
        return 'forbidden: allowOwnerInUnlistedGroups disabled'
      }
      const admins = parseAccessList(settings.adminAccounts).map((a) => a.toLowerCase())
      if (!admins.includes(req.senderAccount.trim().toLowerCase())) {
        return 'forbidden: sender is no longer an admin'
      }
    }

    return null
  }

  private markRevoked(req: PendingBotRequest): void {
    if (req.senderRole === 'group_member') req.memberRevoked = true
    if (req.unlistedGroup || req.ownerDm) req.unlistedRevoked = true
    this.clearRequestTimer(req)
    this.emitPendingCount()
  }

  private canAttemptPendingRequest(req: PendingBotRequest): boolean {
    if (this.disposed || req.completed || req.memberRevoked || req.unlistedRevoked) {
      return false
    }
    return true
  }

  private async resolveProactiveTarget(
    conversationKey: string,
    settings: PluginSettings
  ): Promise<{
    botName: string
    imTarget: ToTarget | null
    teamsTarget: { teamId: string; channelId: string; parentId?: string } | null
    sourceLabel?: string
    replyHandle?: ReplyHandleBinding
    publicConv?: BotConversationRef
  }> {
    if (conversationKey.startsWith(PRIVATE_REPLY_PREFIX)) {
      const handle = this.replyHandles.get(conversationKey)
      if (!handle) {
        throw new Error(`Unknown private conversation_key: ${conversationKey}`)
      }
      const refusal = this.privatePairingRefusal(
        handle.ownerAccount,
        handle.pairingRevision,
        settings
      )
      if (refusal) {
        throw new BridgeForbiddenError(refusal)
      }
      return {
        botName: handle.targetBot,
        imTarget: { accounts: [handle.ownerAccount] },
        teamsTarget: null,
        sourceLabel: handle.sourceChatName || handle.sourceKind,
        replyHandle: handle
      }
    }

    const conv = this.conversations.get(conversationKey)
    if (!conv) {
      throw new Error(`Unknown conversation_key: ${conversationKey}`)
    }

    const currentScope = buildAppScope(settings.apiBaseUrl, settings.appId)
    if (conv.appScope && conv.appScope !== currentScope) {
      throw new BridgeForbiddenError('forbidden: conversation_key belongs to a different Tuitui app')
    }

    const dmRefusal = this.ownerDmGroupWriteRefusal(conv.kind, settings)
    if (dmRefusal) {
      throw new BridgeForbiddenError(dmRefusal)
    }

    if ((conv.kind === 'group' || conv.kind === 'channel') && settings.accessMode !== 'open') {
      const allowlisted = this.accessControl
        ? this.accessControl.isGroupOrChannelAllowlisted(
            conv.kind,
            conv.targetId,
            conv.teamId,
            settings
          )
        : true
      const binding = await this.configStore.findBindingByTarget(
        conv.kind,
        conv.targetId,
        conv.teamId
      )
      if (!allowlisted && !binding) {
        throw new BridgeForbiddenError(
          'forbidden: target group or channel is no longer allowlisted or bound'
        )
      }
    }

    const imTarget = toImTarget(conv)
    const teamsTarget =
      conv.kind === 'channel' && conv.teamId
        ? {
            teamId: conv.teamId,
            channelId: conv.targetId,
            parentId: conv.parentPostId
          }
        : null

    return {
      botName: conv.botName,
      imTarget,
      teamsTarget,
      publicConv: conv
    }
  }

  private async postWithRetry(
    url: string,
    payload: BotDispatchPayload,
    dynamicSecrets: readonly string[],
    canAttempt: () => boolean
  ): Promise<void> {
    const delays = this.retryDelaysMs.length > 0 ? this.retryDelaysMs : [0]
    let lastError: unknown

    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (!canAttempt()) {
        throw new NonRetryableWebhookError('Request cancelled or revoked before delivery')
      }
      const delayMs = delays[attempt] ?? 0
      if (delayMs > 0) {
        await sleep(delayMs)
        if (!canAttempt()) {
          throw new NonRetryableWebhookError('Request cancelled or revoked during retry backoff')
        }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), WEBHOOK_ATTEMPT_TIMEOUT_MS)
      timer.unref?.()

      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal
        })

        if (res.ok) {
          return
        }

        const bodySnippet = await res.text().catch(() => '')
        const cleanSnippet = sanitizeBridgeError(bodySnippet, [...dynamicSecrets, url]).slice(
          0,
          160
        )
        const errMsg = `Webhook returned HTTP ${res.status}${cleanSnippet ? `: ${cleanSnippet}` : ''}`

        if (!isRetryableHttpStatus(res.status)) {
          throw new NonRetryableWebhookError(errMsg)
        }
        lastError = new Error(errMsg)
      } catch (err) {
        if (err instanceof NonRetryableWebhookError) {
          throw err
        }
        lastError = err
      } finally {
        clearTimeout(timer)
      }
    }

    throw lastError ?? new Error('Webhook dispatch failed after retries')
  }

  private async handleRequestTimeout(requestId: string, timeoutSec: number): Promise<void> {
    const pending = this.pendingRequests.get(requestId)
    if (!pending || pending.completed || pending.timedOut || this.disposed) return

    const settings = await this.configStore.getSettings().catch(() => null)
    if (settings && this.scopedAccessRefusal(pending, settings)) {
      this.markRevoked(pending)
      return
    }

    pending.timedOut = true
    this.clearRequestTimer(pending)
    this.emitPendingCount()

    const originTag = pending.ownerDm ? ` · 来自 ${pending.chatName}` : ''
    const notice = `⏱ [${pending.botName}${originTag}] 处理超过 ${timeoutSec} 秒，已先标记超时；如稍后完成会自动以新消息补发结果。`
    try {
      await this.deliverTextForRequest(pending, notice)
      if (!pending.ownerDm) {
        await this.clearPendingEmoji(pending)
        if (settings?.enableAgentReport) {
          this.reportAgentEventSafe(pending, 'agent_end')
        }
      }
    } catch (err) {
      const safeErr = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Failed sending timeout notice for ${requestId}: ${safeErr}`)
    }

    await this.configStore
      .appendAuditLog({
        level: 'warn',
        category: 'bot-bridge',
        conversationId: pending.conversationKey,
        message: `Orca Bot "${pending.botName}" request ${requestId} timed out after ${timeoutSec}s`
      })
      .catch(() => {})
  }

  private async deliverTextForRequest(pending: PendingBotRequest, text: string): Promise<void> {
    if (pending.ownerDm) {
      await this.tuituiManager.sendMarkdownOrAttachment({ accounts: [pending.ownerDm.account] }, text)
      return
    }
    const imTarget = toImTarget(pending)
    if (imTarget) {
      await this.tuituiManager.sendMarkdownOrAttachment(imTarget, text)
      return
    }
    if (pending.kind === 'channel' && pending.teamId) {
      await this.tuituiManager.sendMarkdownOrAttachment(null, text, {
        teamsTarget: {
          teamId: pending.teamId,
          channelId: pending.targetId,
          parentId: pending.parentPostId
        }
      })
      return
    }
    throw new Error(`Unsupported delivery target (${pending.kind})`)
  }

  private async deliverMarkdownForRequest(
    pending: PendingBotRequest,
    text: string,
    opts?: { filename?: string; referenceMessageId?: string }
  ): Promise<void> {
    if (pending.ownerDm) {
      await this.tuituiManager.sendMarkdownOrAttachment(
        { accounts: [pending.ownerDm.account] },
        text,
        { filename: opts?.filename }
      )
      return
    }
    const imTarget = toImTarget(pending)
    if (imTarget) {
      await this.tuituiManager.sendMarkdownOrAttachment(imTarget, text, {
        filename: opts?.filename,
        referenceMessageId: opts?.referenceMessageId
      })
      return
    }
    if (pending.kind === 'channel' && pending.teamId) {
      await this.tuituiManager.sendMarkdownOrAttachment(null, text, {
        filename: opts?.filename,
        teamsTarget: {
          teamId: pending.teamId,
          channelId: pending.targetId,
          parentId: pending.parentPostId
        }
      })
      return
    }
    throw new Error(`Unsupported delivery target (${pending.kind})`)
  }

  /**
   * Reports an MCP tool invocation (`before_tool_call` / `after_tool_call`) to Tuitui's
   * native Agent execution detail panel when an active non-owner-dm request is in flight.
   */
  reportMcpToolStart(
    toolName: string,
    args: Record<string, unknown>
  ): { requestId: string; toolCallId: string } | null {
    if (
      toolName === 'tuitui_bridge_complete' ||
      toolName === 'tuitui_bridge_fail' ||
      toolName === 'tuitui_bridge_report_progress'
    ) {
      return null
    }
    const pending = this.findActiveReportableRequest(args)
    if (!pending) return null

    const client = this.tuituiManager.getClient()
    if (!client?.agent?.report?.before_tool_call) return null
    const ctx = pending.agentContext ?? this.buildAgentContext(pending)
    if (!ctx) return null
    pending.agentContext = ctx

    const toolCallId = `tc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const safeParams = this.sanitizeToolPayload(args)
    try {
      client.agent.report.before_tool_call(ctx, {
        toolCallId,
        toolName,
        params: safeParams as Record<string, unknown>
      })
      return { requestId: pending.requestId, toolCallId }
    } catch (err) {
      const msg = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Tuitui agent report (before_tool_call) failed: ${msg}`)
      return null
    }
  }

  reportMcpToolEnd(
    trace: { requestId: string; toolCallId: string } | null,
    toolName: string,
    outcome: { ok: boolean; result?: unknown; error?: string }
  ): void {
    if (!trace) return
    const pending = this.pendingRequests.get(trace.requestId)
    if (!pending || pending.ownerDm) return

    const client = this.tuituiManager.getClient()
    if (!client?.agent?.report?.after_tool_call) return
    const ctx = pending.agentContext
    if (!ctx) return

    const resultPayload = outcome.ok
      ? this.sanitizeToolPayload(outcome.result ?? { ok: true })
      : {
          ok: false,
          error: sanitizeBridgeError(
            outcome.error ?? 'Tool execution failed',
            this.configStore.getCachedDynamicSecrets()
          )
        }

    try {
      client.agent.report.after_tool_call(ctx, {
        toolCallId: trace.toolCallId,
        toolName,
        result: resultPayload
      })
    } catch (err) {
      const msg = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Tuitui agent report (after_tool_call) failed: ${msg}`)
    }
  }

  private findActiveReportableRequest(args: Record<string, unknown>): PendingBotRequest | undefined {
    const reqId = typeof args['request_id'] === 'string' ? args['request_id'].trim() : ''
    if (reqId) {
      const direct = this.pendingRequests.get(reqId)
      return direct && !direct.ownerDm && !direct.completed && direct.agentContext
        ? direct
        : undefined
    }

    const convKey =
      typeof args['conversation_key'] === 'string' ? args['conversation_key'].trim() : ''
    let best: PendingBotRequest | undefined
    for (const req of this.pendingRequests.values()) {
      if (
        req.completed ||
        req.ownerDm ||
        req.memberRevoked ||
        req.unlistedRevoked ||
        !req.agentContext
      ) {
        continue
      }
      if (convKey && req.conversationKey !== convKey) continue
      if (!best || req.createdAt > best.createdAt) {
        best = req
      }
    }
    return best
  }

  private sanitizeToolPayload(value: unknown): unknown {
    const secrets = this.configStore.getCachedDynamicSecrets()
    try {
      const json = JSON.stringify(value)
      if (!json) return {}
      const redacted = redactSecrets(json, secrets)
      if (redacted.length <= 1200) {
        return JSON.parse(redacted) as unknown
      }
      return { preview: truncateText(redacted, 1000, 'head').text }
    } catch {
      return { summary: truncateText(redactSecrets(String(value), secrets), 400, 'head').text }
    }
  }

  private buildAgentContext(pending: PendingBotRequest): TuituiAgentEventContext | undefined {
    const client = this.tuituiManager.getClient()
    if (!client?.agent?.buildContext) return undefined
    try {
      const target =
        pending.kind === 'direct'
          ? ({ type: 'direct', account: pending.targetId } as const)
          : pending.kind === 'group'
            ? ({ type: 'group', groupId: pending.targetId } as const)
            : ({
                type: 'channel',
                channelId: pending.targetId,
                postId: pending.sourceMessageId || pending.requestId,
                ...(pending.parentPostId ? { parentPostId: pending.parentPostId } : {})
              } as const)

      return client.agent.buildContext({
        target,
        messageId: pending.sourceMessageId || pending.requestId
      })
    } catch (err) {
      const msg = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Failed to build Tuitui agent context: ${msg}`)
      return undefined
    }
  }

  private reportAgentEventSafe(
    pending: PendingBotRequest,
    event: 'message_received' | 'llm_input' | 'llm_output' | 'agent_end',
    extra?: { prompt?: string; thinking?: string; assistantText?: string }
  ): void {
    const client = this.tuituiManager.getClient()
    if (!client?.agent?.report) return
    const ctx = pending.agentContext ?? this.buildAgentContext(pending)
    if (!ctx) return
    pending.agentContext = ctx

    try {
      if (event === 'message_received') {
        client.agent.report.message_received(ctx)
      } else if (event === 'llm_input') {
        client.agent.report.llm_input(ctx, {
          model: pending.botName || 'orca-bot',
          prompt: extra?.prompt || '(empty)'
        })
      } else if (event === 'llm_output') {
        client.agent.report.llm_output(ctx, {
          assistantTexts: extra?.assistantText ? [extra.assistantText] : [],
          thinking: extra?.thinking ?? '',
          usage: { input: 0, output: 0, cacheRead: 0, total: 0 }
        })
      } else {
        client.agent.report.agent_end(ctx)
      }
    } catch (err) {
      const msg = sanitizeBridgeError(err, this.configStore.getCachedDynamicSecrets())
      this.log(`[bot-bridge] Tuitui agent report (${event}) failed: ${msg}`)
    }
  }

  private async flipEmojiDone(pending: PendingBotRequest): Promise<void> {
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

  private emitPendingCount(): void {
    this.onPendingCountChange?.(this.getPendingCount())
  }

  private async registerConversation(ref: BotConversationRef): Promise<void> {
    this.conversations.set(ref.conversationKey, ref)
    if (this.conversations.size > MAX_STORED_CONVERSATIONS) {
      const oldestKey = this.conversations.keys().next().value
      if (oldestKey) this.conversations.delete(oldestKey)
    }
    await this.configStore
      .savePersistedConversations(Array.from(this.conversations.values()))
      .catch(() => {})
  }

  private async registerReplyHandle(handle: ReplyHandleBinding): Promise<void> {
    this.replyHandles.set(handle.conversationKey, handle)
    if (this.replyHandles.size > MAX_STORED_REPLY_HANDLES) {
      const oldestKey = this.replyHandles.keys().next().value
      if (oldestKey) this.replyHandles.delete(oldestKey)
    }
    await this.configStore
      .saveReplyHandles(Array.from(this.replyHandles.values()))
      .catch(() => {})
  }

  private prunePendingQuestions(): void {
    while (this.pendingQuestions.size > MAX_STORED_QUESTIONS) {
      const oldestKey = this.pendingQuestions.keys().next().value
      if (!oldestKey) break
      this.pendingQuestions.delete(oldestKey)
    }
  }

  private pruneFinishedRequests(): void {
    const finished: PendingBotRequest[] = []
    for (const req of this.pendingRequests.values()) {
      if (req.timedOut || req.memberRevoked || req.unlistedRevoked) {
        finished.push(req)
      }
    }
    if (finished.length <= MAX_FINISHED_REQUESTS) return
    finished.sort((a, b) => a.createdAt - b.createdAt)
    const toRemove = finished.length - MAX_FINISHED_REQUESTS
    for (let i = 0; i < toRemove; i++) {
      this.pendingRequests.delete(finished[i].requestId)
    }
  }
}
