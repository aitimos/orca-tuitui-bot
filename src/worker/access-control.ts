import crypto from 'node:crypto'
import type {
  AccessDecision,
  AccessMode,
  AccessRole,
  ConversationKind,
  PairingState,
  PluginSettings
} from '../shared/types.js'

export const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000
export const MAX_PAIRING_ATTEMPTS = 5
export const UNAUTHORIZED_DECLINE_WINDOW_MS = 60 * 60 * 1000
export const MAX_CONSECUTIVE_BOT_TURNS = 6

export type AccessAction = 'read' | 'reply' | 'launch' | 'admin'

export type AccessSettingsSlice = Pick<
  PluginSettings,
  'accessMode' | 'adminAccounts' | 'allowedAccounts' | 'allowedGroups' | 'allowedTeamsChannels'
>

export interface AccessEvaluateInput {
  kind: ConversationKind
  userAccount: string
  groupId?: string
  teamId?: string
  channelId?: string
  userIsBot?: boolean
  conversationKey: string
}

export interface BotLoopCheckResult {
  allowed: boolean
  consecutiveBotTurns: number
}

/**
 * Parses comma, semicolon, or newline separated allowlist entries into a deduplicated list.
 */
export function parseAccessList(raw: string | undefined | null): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[,;\r\n]+/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(trimmed)
    }
  }
  return result
}

/**
 * Builds a canonical rate-limiter key for unauthorized decline replies.
 */
export function makeDeclineRateLimitKey(conversationKey: string, userAccount: string): string {
  return `${conversationKey.trim()}::${userAccount.trim().toLowerCase()}`
}

/**
 * Constant-time single-use 6-digit numeric pairing code manager for admin claiming.
 */
export class PairingManager {
  private activeCode: string | null = null
  private expiresAt = 0
  private failedAttempts = 0

  generateCode(ttlMs = DEFAULT_PAIRING_TTL_MS, now = Date.now()): PairingState {
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')
    this.activeCode = code
    this.expiresAt = now + Math.max(1000, ttlMs)
    this.failedAttempts = 0
    return {
      active: true,
      code,
      expiresAt: this.expiresAt
    }
  }

  consumeCode(code: string, now = Date.now()): boolean {
    if (!this.activeCode || now >= this.expiresAt) {
      this.clear()
      return false
    }

    const candidate = code.trim()
    const expectedBuf = Buffer.from(this.activeCode, 'utf8')
    const candidateBuf = Buffer.from(candidate, 'utf8')

    let matched = false
    if (candidateBuf.length === expectedBuf.length) {
      matched = crypto.timingSafeEqual(expectedBuf, candidateBuf)
    } else {
      // Perform dummy comparison to avoid leaking length timing
      crypto.timingSafeEqual(expectedBuf, expectedBuf)
      matched = false
    }

    if (matched) {
      this.clear()
      return true
    }

    this.failedAttempts += 1
    if (this.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
      this.clear()
    }
    return false
  }

  clear(): PairingState {
    this.activeCode = null
    this.expiresAt = 0
    this.failedAttempts = 0
    return { active: false }
  }

  getState(now = Date.now()): PairingState {
    if (!this.activeCode || now >= this.expiresAt) {
      this.clear()
      return { active: false }
    }
    return {
      active: true,
      code: this.activeCode,
      expiresAt: this.expiresAt
    }
  }
}

export class AccessControl {
  private settings: AccessSettingsSlice
  private readonly declineTimestamps = new Map<string, number>()
  private readonly consecutiveBotTurns = new Map<string, number>()

  constructor(settings?: AccessSettingsSlice) {
    this.settings = settings ?? {
      accessMode: 'allowlist',
      adminAccounts: '',
      allowedAccounts: '',
      allowedGroups: '',
      allowedTeamsChannels: ''
    }
  }

  updateSettings(settings: AccessSettingsSlice): void {
    this.settings = { ...settings }
  }

  getParsedLists(settingsOverride?: AccessSettingsSlice): {
    accessMode: AccessMode
    adminAccounts: string[]
    allowedAccounts: string[]
    allowedGroups: string[]
    allowedTeamsChannels: string[]
  } {
    const s = settingsOverride ?? this.settings
    return {
      accessMode: s.accessMode,
      adminAccounts: parseAccessList(s.adminAccounts),
      allowedAccounts: parseAccessList(s.allowedAccounts),
      allowedGroups: parseAccessList(s.allowedGroups),
      allowedTeamsChannels: parseAccessList(s.allowedTeamsChannels)
    }
  }

  /**
   * Evaluates RBAC access for an inbound message or action.
   * Note: When `input.userIsBot` is explicitly provided (`true` or `false`), this also
   * updates/enforces the 6-turn bot-to-bot loop circuit breaker for `input.conversationKey`.
   */
  evaluate(input: AccessEvaluateInput, settingsOverride?: AccessSettingsSlice): AccessDecision {
    const lists = this.getParsedLists(settingsOverride)
    const account = input.userAccount.trim()
    const accountLower = account.toLowerCase()

    const adminSet = new Set(lists.adminAccounts.map((a) => a.toLowerCase()))
    const allowedAccountSet = new Set(lists.allowedAccounts.map((a) => a.toLowerCase()))
    const allowedGroupSet = new Set(lists.allowedGroups)
    const allowedChannelSet = new Set(lists.allowedTeamsChannels)

    let role: AccessRole = 'denied'
    let reason: string | undefined

    if (accountLower && adminSet.has(accountLower)) {
      role = 'admin'
    } else if (lists.accessMode === 'open') {
      role = 'operator'
    } else {
      const accountAllowed = Boolean(accountLower && allowedAccountSet.has(accountLower))
      const groupAllowed =
        input.kind === 'group' && Boolean(input.groupId && allowedGroupSet.has(input.groupId.trim()))
      const channelId = input.channelId?.trim()
      const teamId = input.teamId?.trim()
      const channelAllowed =
        input.kind === 'channel' &&
        Boolean(
          channelId &&
            (allowedChannelSet.has(channelId) ||
              (teamId && allowedChannelSet.has(`${teamId}:${channelId}`)))
        )

      if (accountAllowed || groupAllowed || channelAllowed) {
        role = 'operator'
      } else {
        role = 'denied'
        reason = 'not_in_allowlist'
      }
    }

    if (role === 'denied') {
      return {
        allowed: false,
        role: 'denied',
        reason
      }
    }

    if (input.userIsBot !== undefined) {
      const loop = this.checkBotLoop(input.conversationKey, input.userIsBot)
      if (!loop.allowed) {
        return {
          allowed: false,
          role: 'denied',
          reason: 'bot_loop_limit_exceeded',
          rateLimited: true
        }
      }
    }

    return {
      allowed: true,
      role
    }
  }

  canPerform(role: AccessRole, action: AccessAction): boolean {
    if (role === 'admin') return true
    if (role === 'operator') {
      return action === 'read' || action === 'reply' || action === 'launch'
    }
    return false
  }

  /**
   * Hourly rate limiter for unauthorized decline messages.
   * Returns `true` at most once per hour per key (e.g. `makeDeclineRateLimitKey(conversationKey, userAccount)`).
   */
  shouldSendUnauthorizedDecline(key: string, now = Date.now()): boolean {
    const normalizedKey = key.trim()
    if (!normalizedKey) return false

    const lastSent = this.declineTimestamps.get(normalizedKey)
    if (lastSent !== undefined && now - lastSent < UNAUTHORIZED_DECLINE_WINDOW_MS) {
      return false
    }

    this.declineTimestamps.set(normalizedKey, now)

    // Prune expired entries occasionally to bound memory
    if (this.declineTimestamps.size > 1000) {
      for (const [k, ts] of this.declineTimestamps.entries()) {
        if (now - ts >= UNAUTHORIZED_DECLINE_WINDOW_MS) {
          this.declineTimestamps.delete(k)
        }
      }
    }

    return true
  }

  /**
   * Bot-to-bot 6-turn circuit breaker.
   * Resets counter to 0 on any human message; increments on bot messages and denies once > 6.
   */
  checkBotLoop(conversationKey: string, userIsBot: boolean): BotLoopCheckResult {
    const key = conversationKey.trim()
    if (!userIsBot) {
      this.consecutiveBotTurns.set(key, 0)
      return {
        allowed: true,
        consecutiveBotTurns: 0
      }
    }

    const nextCount = (this.consecutiveBotTurns.get(key) ?? 0) + 1
    this.consecutiveBotTurns.set(key, nextCount)
    return {
      allowed: nextCount <= MAX_CONSECUTIVE_BOT_TURNS,
      consecutiveBotTurns: nextCount
    }
  }

  resetBotLoop(conversationKey: string): void {
    this.consecutiveBotTurns.delete(conversationKey.trim())
  }
}
