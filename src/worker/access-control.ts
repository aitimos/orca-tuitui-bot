import crypto from 'node:crypto'
import type {
  AccessDecision,
  AccessMode,
  AccessRole,
  ConversationKind,
  GroupReplyMode,
  PairingState,
  PluginSettings
} from '../shared/types.js'
import { canonicalChannelTargetKey, matchesChannelTarget } from './helpers.js'

export const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000
export const MAX_PAIRING_ATTEMPTS = 5
export const UNAUTHORIZED_DECLINE_WINDOW_MS = 60 * 60 * 1000
export const MAX_CONSECUTIVE_BOT_TURNS = 6
export const MAX_MEMBERS_PER_TARGET_ALLOWLIST = 500

export type AccessAction = 'read' | 'reply' | 'card_action' | 'admin'

export type AccessSettingsSlice = Pick<
  PluginSettings,
  | 'accessMode'
  | 'adminAccounts'
  | 'allowedAccounts'
  | 'allowedGroups'
  | 'allowedTeamsChannels'
> &
  Partial<
    Pick<
      PluginSettings,
      'groupReplyMode' | 'groupMemberChatIds' | 'groupMemberAllowlist' | 'allowOwnerInUnlistedGroups'
    >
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
 * Parses `<groupId or teamId:channelId> = account1, account2` lines into a normalized map.
 * Accounts are deduplicated case-insensitively and capped at 500 per target.
 */
export function parseGroupMemberAllowlist(raw: string | undefined | null): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  if (!raw) return result
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const targetKey = trimmed.slice(0, eqIdx).trim()
    if (!targetKey) continue
    const accountsPart = trimmed.slice(eqIdx + 1)
    const existing = result[targetKey] ?? []
    const seen = new Set(existing.map((a) => a.toLowerCase()))
    for (const acct of parseAccessList(accountsPart)) {
      const lower = acct.toLowerCase()
      if (!seen.has(lower) && existing.length < MAX_MEMBERS_PER_TARGET_ALLOWLIST) {
        seen.add(lower)
        existing.push(acct)
      }
    }
    if (existing.length > 0) {
      result[targetKey] = existing
    }
  }
  return result
}

/**
 * Serializes a per-target member allowlist map into deterministic `<target> = a, b` lines.
 */
export function serializeGroupMemberAllowlist(map: Record<string, readonly string[]>): string {
  const lines: string[] = []
  for (const key of Object.keys(map).sort()) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const acct of map[key] ?? []) {
      const clean = acct.trim()
      if (!clean) continue
      const lower = clean.toLowerCase()
      if (!seen.has(lower) && deduped.length < MAX_MEMBERS_PER_TARGET_ALLOWLIST) {
        seen.add(lower)
        deduped.push(clean)
      }
    }
    if (deduped.length > 0) {
      lines.push(`${cleanKey} = ${deduped.join(', ')}`)
    }
  }
  return lines.join('\n')
}

function isTargetInAllowedLists(
  targetEntry: string,
  allowedGroups: readonly string[],
  allowedChannels: readonly string[]
): boolean {
  const clean = targetEntry.trim()
  if (!clean) return false
  if (allowedGroups.includes(clean)) return true
  if (allowedChannels.includes(clean)) return true
  const colonIdx = clean.indexOf(':')
  if (colonIdx > 0) {
    const teamId = clean.slice(0, colonIdx).trim()
    const channelId = clean.slice(colonIdx + 1).trim()
    if (allowedChannels.some((entry) => matchesChannelTarget(entry, channelId, teamId))) {
      return true
    }
  }
  return false
}

/**
 * Checks whether a target entry (`groupId`, `channelId`, or `teamId:channelId`)
 * is currently present in `allowedGroups` or `allowedTeamsChannels`.
 */
export function isTargetEntryAllowlisted(
  targetEntry: string,
  settings: Pick<PluginSettings, 'allowedGroups' | 'allowedTeamsChannels'>
): boolean {
  return isTargetInAllowedLists(
    targetEntry,
    parseAccessList(settings.allowedGroups),
    parseAccessList(settings.allowedTeamsChannels)
  )
}

/**
 * Removes a target entry (`groupId`, `channelId`, or `teamId:channelId`) from
 * `groupMemberChatIds` and `groupMemberAllowlist` so removing a target from the
 * allowlist also clears any stale member read-only permissions.
 */
export function pruneTargetFromMemberPolicies(
  targetEntry: string,
  kind: 'group' | 'channel',
  settings: Pick<PluginSettings, 'groupMemberChatIds' | 'groupMemberAllowlist'>
): { groupMemberChatIds: string; groupMemberAllowlist: string } {
  const clean = targetEntry.trim()
  const colonIdx = kind === 'channel' ? clean.indexOf(':') : -1
  const teamId = colonIdx > 0 ? clean.slice(0, colonIdx).trim() : undefined
  const channelId = colonIdx > 0 ? clean.slice(colonIdx + 1).trim() : clean

  const matches = (entry: string): boolean => {
    const trimmed = entry.trim()
    if (!trimmed) return false
    if (trimmed === clean) return true
    if (kind === 'channel') {
      return matchesChannelTarget(trimmed, channelId, teamId)
    }
    return false
  }

  const nextWhole = parseAccessList(settings.groupMemberChatIds)
    .filter((entry) => !matches(entry))
    .join('\n')

  const allowMap = parseGroupMemberAllowlist(settings.groupMemberAllowlist)
  for (const key of Object.keys(allowMap)) {
    if (matches(key)) {
      delete allowMap[key]
    }
  }

  return {
    groupMemberChatIds: nextWhole,
    groupMemberAllowlist: serializeGroupMemberAllowlist(allowMap)
  }
}

/**
 * Returns the effective whole-group/channel read-only opt-in targets, strictly intersected
 * with `allowedGroups` / `allowedTeamsChannels`.
 */
export function effectiveGroupMemberChatIds(settings: AccessSettingsSlice): string[] {
  const allowedGroups = parseAccessList(settings.allowedGroups)
  const allowedChannels = parseAccessList(settings.allowedTeamsChannels)
  const rawTargets = parseAccessList(settings.groupMemberChatIds)
  return rawTargets.filter((target) =>
    isTargetInAllowedLists(target, allowedGroups, allowedChannels)
  )
}

/**
 * Returns the effective per-member allowlist map, strictly intersected with
 * `allowedGroups` / `allowedTeamsChannels`.
 */
export function effectiveGroupMemberAllowlist(
  settings: AccessSettingsSlice
): Record<string, string[]> {
  const allowedGroups = parseAccessList(settings.allowedGroups)
  const allowedChannels = parseAccessList(settings.allowedTeamsChannels)
  const parsed = parseGroupMemberAllowlist(settings.groupMemberAllowlist)
  const filtered: Record<string, string[]> = {}
  for (const [target, accounts] of Object.entries(parsed)) {
    if (isTargetInAllowedLists(target, allowedGroups, allowedChannels) && accounts.length > 0) {
      filtered[target] = accounts
    }
  }
  return filtered
}

/**
 * Checks whether a non-owner member is opted in for read-only `@bot` in an allowlisted group/channel.
 */
export function isGroupMemberOptedIn(opts: {
  kind: 'group' | 'channel'
  targetId: string
  teamId?: string
  userAccount: string
  settings: AccessSettingsSlice
}): boolean {
  const replyMode: GroupReplyMode = opts.settings.groupReplyMode ?? 'in-place'
  if (replyMode !== 'in-place') return false

  const admins = parseAccessList(opts.settings.adminAccounts)
  if (admins.length === 0) return false

  const accountLower = opts.userAccount.trim().toLowerCase()
  if (!accountLower) return false

  const wholeTargets = effectiveGroupMemberChatIds(opts.settings)
  const matchTarget = (entry: string): boolean => {
    if (opts.kind === 'group') {
      return entry.trim() === opts.targetId.trim()
    }
    return matchesChannelTarget(entry, opts.targetId, opts.teamId)
  }

  if (wholeTargets.some(matchTarget)) {
    return true
  }

  const memberMap = effectiveGroupMemberAllowlist(opts.settings)
  for (const [targetKey, accounts] of Object.entries(memberMap)) {
    if (matchTarget(targetKey)) {
      if (accounts.some((a) => a.toLowerCase() === accountLower)) {
        return true
      }
    }
  }

  return false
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
      allowedTeamsChannels: '',
      groupReplyMode: 'in-place',
      groupMemberChatIds: '',
      groupMemberAllowlist: '',
      allowOwnerInUnlistedGroups: false
    }
  }

  updateSettings(settings: AccessSettingsSlice): void {
    this.settings = { ...settings }
  }

  getParsedLists(settingsOverride?: AccessSettingsSlice): {
    accessMode: AccessMode
    groupReplyMode: GroupReplyMode
    allowOwnerInUnlistedGroups: boolean
    adminAccounts: string[]
    allowedAccounts: string[]
    allowedGroups: string[]
    allowedTeamsChannels: string[]
  } {
    const s = settingsOverride ?? this.settings
    return {
      accessMode: s.accessMode,
      groupReplyMode: s.groupReplyMode ?? 'in-place',
      allowOwnerInUnlistedGroups: Boolean(s.allowOwnerInUnlistedGroups),
      adminAccounts: parseAccessList(s.adminAccounts),
      allowedAccounts: parseAccessList(s.allowedAccounts),
      allowedGroups: parseAccessList(s.allowedGroups),
      allowedTeamsChannels: parseAccessList(s.allowedTeamsChannels)
    }
  }

  isGroupOrChannelAllowlisted(
    kind: 'group' | 'channel',
    targetId: string,
    teamId?: string,
    settingsOverride?: AccessSettingsSlice
  ): boolean {
    const lists = this.getParsedLists(settingsOverride)
    const cleanTarget = targetId.trim()
    if (!cleanTarget) return false
    if (kind === 'group') {
      return lists.allowedGroups.includes(cleanTarget)
    }
    return lists.allowedTeamsChannels.some((entry) =>
      matchesChannelTarget(entry, cleanTarget, teamId)
    )
  }

  /**
   * Evaluates RBAC access for an inbound message or action.
   * - Direct chats: admin -> `admin`, open or allowedAccounts -> `operator`, else `denied`.
   * - Groups / Teams channels (in `allowlist` mode):
   *   - Allowlisted target:
   *     - adminAccounts -> `admin`
   *     - allowedAccounts -> `operator`
   *     - opted-in via groupMemberChatIds/groupMemberAllowlist (and `in-place`, `!userIsBot`, has admin) -> `group_member` (READ-ONLY)
   *     - else -> `denied` (`member_not_allowed`)
   *   - Unlisted target:
   *     - adminAccounts + `allowOwnerInUnlistedGroups` + `!userIsBot` -> `admin` (`unlistedGroup: true`)
   *     - else -> `denied` (`group_not_allowed`)
   */
  evaluate(input: AccessEvaluateInput, settingsOverride?: AccessSettingsSlice): AccessDecision {
    const s = settingsOverride ?? this.settings
    const lists = this.getParsedLists(s)
    const account = input.userAccount.trim()
    const accountLower = account.toLowerCase()

    const adminSet = new Set(lists.adminAccounts.map((a) => a.toLowerCase()))
    const allowedAccountSet = new Set(lists.allowedAccounts.map((a) => a.toLowerCase()))
    const isAdmin = Boolean(accountLower && adminSet.has(accountLower))
    const isAllowedAccount = Boolean(accountLower && allowedAccountSet.has(accountLower))

    let role: AccessRole = 'denied'
    let reason: string | undefined
    let unlistedGroup = false

    if (input.kind === 'direct') {
      if (isAdmin) {
        role = 'admin'
      } else if (lists.accessMode === 'open' || isAllowedAccount) {
        role = 'operator'
      } else {
        role = 'denied'
        reason = 'not_in_allowlist'
      }
    } else {
      const targetId = input.kind === 'group' ? (input.groupId ?? '').trim() : (input.channelId ?? '').trim()
      const teamId = input.kind === 'channel' ? (input.teamId ?? '').trim() : undefined
      const targetAllowlisted = this.isGroupOrChannelAllowlisted(input.kind, targetId, teamId, s)

      // In `owner-dm` mode, groups and Teams channels may NEVER produce public replies;
      // only an authorized Admin (who can receive private DM replies) is allowed to trigger.
      if (lists.groupReplyMode === 'owner-dm') {
        if (isAdmin && !input.userIsBot) {
          if (lists.accessMode === 'open' || targetAllowlisted) {
            role = 'admin'
          } else if (lists.allowOwnerInUnlistedGroups) {
            role = 'admin'
            unlistedGroup = true
          } else {
            role = 'denied'
            reason = 'group_not_allowed'
          }
        } else {
          role = 'denied'
          reason = 'owner_dm_admin_only'
        }
      } else if (lists.accessMode === 'open') {
        role = isAdmin ? 'admin' : 'operator'
      } else if (targetAllowlisted) {
        if (isAdmin) {
          role = 'admin'
        } else if (isAllowedAccount) {
          role = 'operator'
        } else if (
          !input.userIsBot &&
          isGroupMemberOptedIn({
            kind: input.kind,
            targetId,
            teamId,
            userAccount: account,
            settings: s
          })
        ) {
          role = 'group_member'
        } else {
          role = 'denied'
          reason = 'member_not_allowed'
        }
      } else if (isAdmin && lists.allowOwnerInUnlistedGroups && !input.userIsBot) {
        role = 'admin'
        unlistedGroup = true
      } else {
        role = 'denied'
        reason = 'group_not_allowed'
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
      role,
      ...(unlistedGroup ? { unlistedGroup: true } : {})
    }
  }

  canPerform(role: AccessRole, action: AccessAction): boolean {
    if (role === 'admin') return true
    if (role === 'operator') {
      return action === 'read' || action === 'reply' || action === 'card_action'
    }
    if (role === 'group_member') {
      return action === 'read'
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

export { canonicalChannelTargetKey, matchesChannelTarget }
