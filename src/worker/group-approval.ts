import crypto from 'node:crypto'
import type { ToTarget } from '@qihoo/tuitui-bot-sdk'
import type {
  AccessRole,
  InteractiveCardActionPayload,
  PluginSettings
} from '../shared/types.js'
import { effectiveGroupMemberChatIds, parseAccessList } from './access-control.js'
import {
  buildGroupApprovalCard,
  buildLockedCard,
  type GroupApprovalMemberDisplay
} from './cards.js'
import type { ConfigStore } from './config-store.js'
import { extractMessageId, normalizeUserSearchItem } from './helpers.js'
import { redactSecrets } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

export const DEFAULT_GROUP_APPROVAL_TTL_MS = 5 * 60 * 1000
export const MAX_GROUP_MANAGE_MEMBERS = 20
export const MAX_GROUP_CREATES_PER_HOUR = 5
export const MAX_GROUP_CREATES_PER_DAY = 80
export const MAX_PENDING_GROUP_APPROVALS = 20
export const MAX_APPROVAL_ADMIN_RECIPIENTS = 5
export const MAX_DIRECTORY_LOOKUPS_PER_APPROVAL = 10

const ONE_HOUR_MS = 60 * 60 * 1000
const ONE_DAY_MS = 24 * ONE_HOUR_MS

export interface GroupApprovalForbiddenError extends Error {
  code: 'forbidden'
}

export interface GroupApprovalInvalidError extends Error {
  code: 'invalid_params'
}

function createForbiddenError(message: string): GroupApprovalForbiddenError {
  const err = new Error(message) as GroupApprovalForbiddenError
  err.code = 'forbidden'
  return err
}

function createInvalidError(message: string): GroupApprovalInvalidError {
  const err = new Error(message) as GroupApprovalInvalidError
  err.code = 'invalid_params'
  return err
}

export interface RequestCreateGroupParams {
  name: string
  owner?: string
  members: readonly string[]
  reason?: string
}

export interface RequestAddGroupMembersParams {
  groupId: string
  members: readonly string[]
  reason?: string
}

export interface GroupApprovalRequestResult {
  ok: true
  status: 'pending_approval'
  approval_id: string
  action: 'create' | 'add_members'
  expires_in_sec: number
  sent_to_admins: string[]
  group_name: string
  group_id?: string
  owner?: GroupApprovalMemberDisplay
  members: GroupApprovalMemberDisplay[]
  external_member_count: number
  whole_group_read_only_warning?: boolean
  message: string
}

export interface GroupApprovalDecisionResult {
  ok: boolean
  status?: 'approved' | 'rejected' | 'expired' | 'failed'
  group_id?: string
  error?: string
}

interface SentApprovalCardRef {
  account: string
  messageId?: string
}

interface PendingGroupApproval {
  id: string
  action: 'create' | 'add_members'
  groupName: string
  groupId?: string
  owner?: GroupApprovalMemberDisplay
  members: GroupApprovalMemberDisplay[]
  reason?: string
  wholeGroupReadOnlyWarning: boolean
  createdAt: number
  expiresAt: number
  sentCards: SentApprovalCardRef[]
  timer: ReturnType<typeof setTimeout>
}

export interface GroupApprovalManagerOptions {
  configStore: ConfigStore
  tuituiManager: Pick<
    TuituiManager,
    'getClient' | 'sendInteractive' | 'modifyInteractive' | 'sendMarkdownOrAttachment'
  >
  ttlMs?: number
  maxMembers?: number
  maxCreatesPerHour?: number
  maxCreatesPerDay?: number
  now?: () => number
  onStateChanged?: () => void | Promise<void>
}

function deduplicateAccounts(rawAccounts: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of rawAccounts) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    result.push(trimmed)
  }
  return result
}

export class GroupApprovalManager {
  private readonly configStore: ConfigStore
  private readonly tuituiManager: GroupApprovalManagerOptions['tuituiManager']
  private readonly ttlMs: number
  private readonly maxMembers: number
  private readonly maxCreatesPerHour: number
  private readonly maxCreatesPerDay: number
  private readonly now: () => number
  private readonly onStateChanged?: () => void | Promise<void>

  private readonly pending = new Map<string, PendingGroupApproval>()
  private readonly createTimestamps: number[] = []

  constructor(options: GroupApprovalManagerOptions) {
    this.configStore = options.configStore
    this.tuituiManager = options.tuituiManager
    this.ttlMs = Math.max(100, options.ttlMs ?? DEFAULT_GROUP_APPROVAL_TTL_MS)
    this.maxMembers = Math.max(1, Math.min(100, options.maxMembers ?? MAX_GROUP_MANAGE_MEMBERS))
    this.maxCreatesPerHour = Math.max(1, options.maxCreatesPerHour ?? MAX_GROUP_CREATES_PER_HOUR)
    this.maxCreatesPerDay = Math.max(1, options.maxCreatesPerDay ?? MAX_GROUP_CREATES_PER_DAY)
    this.now = options.now ?? (() => Date.now())
    this.onStateChanged = options.onStateChanged
  }

  getPendingCount(): number {
    return this.pending.size
  }

  dispose(): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
    }
    this.pending.clear()
  }

  /**
   * Cancels and locks any pending approval cards that are no longer permitted
   * after a settings or allowlist change (mirroring `closeRevokedScopedRequests`).
   */
  async reconcileWithSettings(settings?: PluginSettings): Promise<number> {
    if (this.pending.size === 0) return 0
    const effective = settings ?? (await this.configStore.getSettings())
    const admins = parseAccessList(effective.adminAccounts)
    const allowlistedMap = this.getAllowlistedAccountMap(effective)
    const allowedGroups = new Set(parseAccessList(effective.allowedGroups))

    const toCancel: Array<{ entry: PendingGroupApproval; reason: string }> = []
    for (const entry of this.pending.values()) {
      const revocationReason = this.getRevocationReason(entry, effective, admins, allowlistedMap, allowedGroups)
      if (revocationReason) {
        toCancel.push({ entry, reason: revocationReason })
      }
    }

    if (toCancel.length === 0) return 0

    for (const { entry, reason } of toCancel) {
      if (!this.pending.delete(entry.id)) continue
      clearTimeout(entry.timer)
      const headTitle = entry.action === 'create' ? '👥 建群审批' : '➕ 群聊拉人审批'
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'auth',
          message: `Revoked pending group ${entry.action} approval "${entry.groupName}" (${entry.id}): ${reason}`
        })
        .catch(() => {})
      await this.lockAllCards(
        entry,
        undefined,
        buildLockedCard(headTitle, '🚫 审批已随策略变更自动撤销', `原因：${reason}`)
      )
    }

    await this.onStateChanged?.()
    return toCancel.length
  }

  async requestCreateGroup(
    params: RequestCreateGroupParams
  ): Promise<GroupApprovalRequestResult> {
    const settings = await this.configStore.getSettings()
    this.assertGroupManagementEnabled(settings)
    this.assertNotOwnerDmBlocked(settings)

    const admins = parseAccessList(settings.adminAccounts)
    if (admins.length === 0) {
      throw createForbiddenError(
        'No adminAccounts configured: at least one Admin is required to approve group creation'
      )
    }

    const name = params.name.trim()
    if (!name) {
      throw createInvalidError('Group name must be a non-empty string')
    }
    if (name.length > 100) {
      throw createInvalidError('Group name must be 100 characters or fewer')
    }

    const members = deduplicateAccounts(params.members)
    if (members.length === 0) {
      throw createInvalidError('At least one member account is required')
    }
    if (members.length > this.maxMembers) {
      throw createInvalidError(
        `Too many members (${members.length}); local safety limit is ${this.maxMembers} members per request`
      )
    }

    const allowlistedMap = this.getAllowlistedAccountMap(settings)
    const rawOwner = params.owner?.trim() || admins[0]
    const canonicalOwner = allowlistedMap.get(rawOwner.toLowerCase())
    if (!canonicalOwner) {
      throw createForbiddenError(
        `Group owner "${rawOwner}" must be an allowlisted account (adminAccounts or allowedAccounts)`
      )
    }

    this.assertCreateRateLimit()
    this.assertPendingCapacity()

    const client = this.tuituiManager.getClient()
    if (!client?.group?.create) {
      throw new Error('Tuitui client is not connected or group.create is unavailable')
    }

    const profiles = await this.resolveMemberProfiles(
      [canonicalOwner, ...members],
      allowlistedMap
    )
    const ownerDisplay = profiles.get(canonicalOwner.toLowerCase()) ?? {
      account: canonicalOwner,
      inAllowlist: true
    }
    const memberDisplays = members.map(
      (acct) =>
        profiles.get(acct.toLowerCase()) ?? {
          account: allowlistedMap.get(acct.toLowerCase()) ?? acct,
          inAllowlist: allowlistedMap.has(acct.toLowerCase())
        }
    )

    return this.createAndDispatchApproval({
      action: 'create',
      groupName: name,
      owner: ownerDisplay,
      members: memberDisplays,
      reason: params.reason?.trim() || undefined,
      wholeGroupReadOnlyWarning: false,
      admins
    })
  }

  async requestAddGroupMembers(
    params: RequestAddGroupMembersParams
  ): Promise<GroupApprovalRequestResult> {
    const settings = await this.configStore.getSettings()
    this.assertGroupManagementEnabled(settings)
    this.assertNotOwnerDmBlocked(settings)

    const admins = parseAccessList(settings.adminAccounts)
    if (admins.length === 0) {
      throw createForbiddenError(
        'No adminAccounts configured: at least one Admin is required to approve group member invites'
      )
    }

    const groupId = params.groupId.trim()
    if (!groupId) {
      throw createInvalidError('groupId must be a non-empty string')
    }

    if (!settings.mcpAllowAnyTarget && !parseAccessList(settings.allowedGroups).includes(groupId)) {
      throw createForbiddenError(
        `Group "${groupId}" is not in allowedGroups (add it to the allowlist before inviting members)`
      )
    }

    const members = deduplicateAccounts(params.members)
    if (members.length === 0) {
      throw createInvalidError('At least one member account is required')
    }
    if (members.length > this.maxMembers) {
      throw createInvalidError(
        `Too many members (${members.length}); local safety limit is ${this.maxMembers} members per request`
      )
    }

    this.assertPendingCapacity()

    const client = this.tuituiManager.getClient()
    if (!client?.group?.memberAdd) {
      throw new Error('Tuitui client is not connected or group.memberAdd is unavailable')
    }

    const [cache, bindings] = await Promise.all([
      this.configStore.getDirectoryCache(),
      this.configStore.listBindings()
    ])
    const boundLabel = bindings.find((b) => b.kind === 'group' && b.targetId === groupId)?.label
    const groupName = cache.groups[groupId] || boundLabel || groupId

    const allowlistedMap = this.getAllowlistedAccountMap(settings)
    const profiles = await this.resolveMemberProfiles(members, allowlistedMap)
    const memberDisplays = members.map(
      (acct) =>
        profiles.get(acct.toLowerCase()) ?? {
          account: allowlistedMap.get(acct.toLowerCase()) ?? acct,
          inAllowlist: allowlistedMap.has(acct.toLowerCase())
        }
    )

    const wholeGroupReadOnlyWarning =
      settings.groupReplyMode === 'in-place' &&
      effectiveGroupMemberChatIds(settings).includes(groupId)

    return this.createAndDispatchApproval({
      action: 'add_members',
      groupName,
      groupId,
      members: memberDisplays,
      reason: params.reason?.trim() || undefined,
      wholeGroupReadOnlyWarning,
      admins
    })
  }

  async handleApprovalAction(
    payload: InteractiveCardActionPayload,
    actor: { account: string; name?: string; role: AccessRole },
    callbackContext?: { toTarget?: ToTarget; messageId?: string }
  ): Promise<GroupApprovalDecisionResult> {
    if (actor.role !== 'admin') {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'auth',
          actor: actor.account,
          message: `Denied group_approve card click from non-admin role "${actor.role}"`
        })
        .catch(() => {})
      return { ok: false, error: 'Only Admins may approve or reject group management requests' }
    }

    const approvalId = payload.rid?.trim() ?? ''
    if (!approvalId) {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'card',
          actor: actor.account,
          message: 'Ignored group_approve card click with missing approval ID'
        })
        .catch(() => {})
      return { ok: false, error: 'Missing approval ID' }
    }

    // Validate option BEFORE claiming the pending entry so malformed callbacks cannot destroy it.
    if (payload.opt !== 'approve' && payload.opt !== 'reject') {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'card',
          actor: actor.account,
          message: `Ignored group_approve card click with unknown option "${payload.opt ?? ''}" (${approvalId})`
        })
        .catch(() => {})
      return { ok: false, error: `Unknown approval option "${payload.opt ?? ''}"` }
    }

    const entry = this.pending.get(approvalId)
    if (!entry) {
      // Stale / already handled / expired card — lock it cleanly if possible
      if (callbackContext?.toTarget && callbackContext.messageId) {
        await this.tuituiManager
          .modifyInteractive(
            callbackContext.toTarget,
            callbackContext.messageId,
            buildLockedCard('👥 群管理审批已失效', '该审批已处理或已过期')
          )
          .catch(() => {})
      }
      return { ok: false, status: 'expired', error: 'Approval request not found or already handled' }
    }

    // Atomically claim and remove the pending entry to prevent double-execution
    this.pending.delete(approvalId)
    clearTimeout(entry.timer)

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safeGroupName = redactSecrets(entry.groupName, secrets)
    const actorDisplay = redactSecrets(
      actor.name && actor.name !== actor.account
        ? `${actor.name} (${actor.account})`
        : actor.account,
      secrets
    )
    const headTitle = entry.action === 'create' ? '👥 建群审批' : '➕ 群聊拉人审批'

    if (payload.opt === 'reject') {
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'card',
          actor: actor.account,
          message: `Rejected group ${entry.action} request "${safeGroupName}" (${approvalId})`,
          detail: `members=${entry.members.map((m) => m.account).join(', ')}`
        })
        .catch(() => {})

      await this.lockAllCards(
        entry,
        callbackContext,
        buildLockedCard(
          headTitle,
          `🚫 已由 ${actorDisplay} 拒绝`,
          `${entry.action === 'create' ? '建群' : '拉人'}请求已取消：${safeGroupName}`
        )
      )
      await this.onStateChanged?.()
      return { ok: true, status: 'rejected' }
    }

    // Re-validate policies at execution time in case settings changed while waiting
    try {
      const settings = await this.configStore.getSettings()
      this.assertGroupManagementEnabled(settings)
      this.assertNotOwnerDmBlocked(settings)

      if (entry.action === 'create') {
        this.assertCreateRateLimit()
        const allowlistedMap = this.getAllowlistedAccountMap(settings)
        const ownerAcct = entry.owner?.account ?? ''
        if (!ownerAcct || !allowlistedMap.has(ownerAcct.toLowerCase())) {
          throw createForbiddenError(
            `Group owner "${ownerAcct}" is no longer in the account allowlist`
          )
        }
      } else if (
        entry.groupId &&
        !settings.mcpAllowAnyTarget &&
        !parseAccessList(settings.allowedGroups).includes(entry.groupId)
      ) {
        throw createForbiddenError(
          `Group "${entry.groupId}" is no longer in allowedGroups`
        )
      }

      const client = this.tuituiManager.getClient()
      if (!client?.group) {
        throw new Error('Tuitui client is not connected')
      }

      if (entry.action === 'create') {
        const memberAccounts = entry.members.map((m) => m.account)
        const created = await client.group.create({
          name: entry.groupName,
          owner: entry.owner!.account,
          members: memberAccounts
        })
        const createdGroupId = String(created.group_id).trim()
        this.recordCreateTimestamp()

        if (createdGroupId) {
          await this.configStore
            .rememberDirectoryNames({ groups: { [createdGroupId]: entry.groupName } })
            .catch(() => {})
        }

        await this.configStore
          .appendAuditLog({
            level: 'info',
            category: 'card',
            actor: actor.account,
            conversationId: createdGroupId ? `group:${createdGroupId}` : undefined,
            message: `Approved and created group "${safeGroupName}" (${createdGroupId})`,
            detail: `owner=${entry.owner!.account} members=${memberAccounts.join(', ')}`
          })
          .catch(() => {})

        const detailText = [
          `**群名称**：${safeGroupName}`,
          `**群 ID**：\`${createdGroupId}\``,
          `**群主**：${entry.owner!.account}`,
          `**成员**（${memberAccounts.length}人）：${memberAccounts.join(', ')}`,
          '',
          'ℹ️ 该群未自动加入白名单，如需机器人服务请在面板手动添加。'
        ].join('\n')

        const lockedAny = await this.lockAllCards(
          entry,
          callbackContext,
          buildLockedCard(headTitle, `✅ 已由 ${actorDisplay} 批准并建群成功`, detailText)
        )
        if (!lockedAny && actor.account) {
          await this.tuituiManager
            .sendMarkdownOrAttachment(
              { accounts: [actor.account] },
              `✅ 建群成功：**${safeGroupName}**（群 ID: \`${createdGroupId}\`）`
            )
            .catch(() => {})
        }

        await this.onStateChanged?.()
        return { ok: true, status: 'approved', group_id: createdGroupId }
      }

      // action === 'add_members'
      const memberAccounts = entry.members.map((m) => m.account)
      await client.group.memberAdd(entry.groupId!, memberAccounts)

      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'card',
          actor: actor.account,
          conversationId: `group:${entry.groupId}`,
          message: `Approved and added ${memberAccounts.length} member(s) to group "${safeGroupName}"`,
          detail: `groupId=${entry.groupId} members=${memberAccounts.join(', ')}`
        })
        .catch(() => {})

      const detailText = [
        `**目标群**：${safeGroupName} (\`${entry.groupId}\`)`,
        `**已拉入**（${memberAccounts.length}人）：${memberAccounts.join(', ')}`
      ].join('\n')

      const lockedAny = await this.lockAllCards(
        entry,
        callbackContext,
        buildLockedCard(headTitle, `✅ 已由 ${actorDisplay} 批准并完成拉人`, detailText)
      )
      if (!lockedAny && actor.account) {
        await this.tuituiManager
          .sendMarkdownOrAttachment(
            { accounts: [actor.account] },
            `✅ 已向群 **${safeGroupName}**（\`${entry.groupId}\`）拉入 ${memberAccounts.length} 名成员：${memberAccounts.join(', ')}`
          )
          .catch(() => {})
      }

      await this.onStateChanged?.()
      return { ok: true, status: 'approved', group_id: entry.groupId }
    } catch (err) {
      const safeErr = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secrets
      )
      await this.configStore
        .appendAuditLog({
          level: 'error',
          category: 'card',
          actor: actor.account,
          message: `Group ${entry.action} execution failed after approval (${approvalId}): ${safeErr}`
        })
        .catch(() => {})

      await this.lockAllCards(
        entry,
        callbackContext,
        buildLockedCard(headTitle, '❌ 批准后执行失败', `原因：${safeErr}`)
      )
      await this.onStateChanged?.()
      return { ok: false, status: 'failed', error: safeErr }
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private getRevocationReason(
    entry: PendingGroupApproval,
    settings: PluginSettings,
    admins: readonly string[],
    allowlistedMap: ReadonlyMap<string, string>,
    allowedGroups: ReadonlySet<string>
  ): string | null {
    if (!settings.allowGroupManagement) {
      return '群管理审批开关已关闭'
    }
    if (settings.groupReplyMode === 'owner-dm' && !settings.mcpAllowAnyTarget) {
      return '已切换至 owner-dm 私信回复模式'
    }
    if (admins.length === 0) {
      return '已无可用的 Admin 账号'
    }
    if (entry.action === 'create') {
      const ownerAcct = entry.owner?.account ?? ''
      if (!ownerAcct || !allowlistedMap.has(ownerAcct.toLowerCase())) {
        return `群主 ${ownerAcct} 已不在账号白名单内`
      }
    } else if (entry.groupId && !settings.mcpAllowAnyTarget && !allowedGroups.has(entry.groupId)) {
      return `目标群 ${entry.groupId} 已移出群白名单`
    }
    return null
  }

  private assertGroupManagementEnabled(settings: PluginSettings): void {
    if (!settings.allowGroupManagement) {
      throw createForbiddenError(
        'Group management is disabled (enable "Allow Group Creation & Member Invites" in Tuitui Bot settings first)'
      )
    }
  }

  private assertNotOwnerDmBlocked(settings: PluginSettings): void {
    if (settings.groupReplyMode === 'owner-dm' && !settings.mcpAllowAnyTarget) {
      throw createForbiddenError(
        'Group creation and member invites are forbidden while groupReplyMode is owner-dm (enable mcpAllowAnyTarget to override)'
      )
    }
  }

  /**
   * Maps lowercased allowlisted account -> canonical configured casing (adminAccounts take precedence).
   */
  private getAllowlistedAccountMap(settings: PluginSettings): Map<string, string> {
    const map = new Map<string, string>()
    for (const acct of [
      ...parseAccessList(settings.adminAccounts),
      ...parseAccessList(settings.allowedAccounts)
    ]) {
      const lower = acct.toLowerCase()
      if (!map.has(lower)) {
        map.set(lower, acct)
      }
    }
    return map
  }

  private pruneCreateTimestamps(nowMs: number): void {
    while (this.createTimestamps.length > 0 && nowMs - this.createTimestamps[0] >= ONE_DAY_MS) {
      this.createTimestamps.shift()
    }
  }

  private assertCreateRateLimit(): void {
    const nowMs = this.now()
    this.pruneCreateTimestamps(nowMs)

    if (this.createTimestamps.length >= this.maxCreatesPerDay) {
      throw createForbiddenError(
        `Daily group creation limit reached (${this.maxCreatesPerDay}/day)`
      )
    }

    const lastHourCount = this.createTimestamps.filter((ts) => nowMs - ts < ONE_HOUR_MS).length
    if (lastHourCount >= this.maxCreatesPerHour) {
      throw createForbiddenError(
        `Hourly group creation limit reached (${this.maxCreatesPerHour}/hour)`
      )
    }
  }

  private recordCreateTimestamp(): void {
    const nowMs = this.now()
    this.pruneCreateTimestamps(nowMs)
    this.createTimestamps.push(nowMs)
  }

  private assertPendingCapacity(): void {
    if (this.pending.size >= MAX_PENDING_GROUP_APPROVALS) {
      throw createForbiddenError(
        `Too many pending group approval requests (${MAX_PENDING_GROUP_APPROVALS}); please approve or reject existing cards first`
      )
    }
  }

  private async resolveMemberProfiles(
    accounts: readonly string[],
    allowlistedMap: ReadonlyMap<string, string>
  ): Promise<Map<string, GroupApprovalMemberDisplay>> {
    const unique = deduplicateAccounts(accounts)
    const cache = await this.configStore.getDirectoryCache()
    const profiles = new Map<string, GroupApprovalMemberDisplay>()
    const needLookup: string[] = []

    for (const acct of unique) {
      const lower = acct.toLowerCase()
      const cachedName = cache.users[lower]
      const canonicalAccount = allowlistedMap.get(lower) ?? acct
      profiles.set(lower, {
        account: canonicalAccount,
        ...(cachedName ? { name: cachedName } : {}),
        inAllowlist: allowlistedMap.has(lower)
      })
      if (!cachedName) {
        needLookup.push(canonicalAccount)
      }
    }

    const client = this.tuituiManager.getClient()
    if (client?.user?.search && needLookup.length > 0) {
      const targets = needLookup.slice(0, MAX_DIRECTORY_LOOKUPS_PER_APPROVAL)
      await Promise.all(
        targets.map(async (acct) => {
          try {
            const rawList = await client.user.search(acct)
            const lower = acct.toLowerCase()
            for (const item of rawList) {
              const info = normalizeUserSearchItem(item)
              if (!info) continue
              if (info.account.toLowerCase() === lower) {
                profiles.set(lower, {
                  account: info.account,
                  ...(info.name ? { name: info.name } : {}),
                  ...(info.dept ? { dept: info.dept } : {}),
                  inAllowlist: allowlistedMap.has(lower)
                })
                break
              }
            }
          } catch {
            // Non-fatal: fall back to raw account on the approval card
          }
        })
      )
    }

    return profiles
  }

  private async createAndDispatchApproval(input: {
    action: 'create' | 'add_members'
    groupName: string
    groupId?: string
    owner?: GroupApprovalMemberDisplay
    members: GroupApprovalMemberDisplay[]
    reason?: string
    wholeGroupReadOnlyWarning: boolean
    admins: readonly string[]
  }): Promise<GroupApprovalRequestResult> {
    const approvalId = `grp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const expiresInSec = Math.max(1, Math.round(this.ttlMs / 1000))
    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()

    const card = buildGroupApprovalCard({
      approvalId,
      action: input.action,
      groupName: input.groupName,
      groupId: input.groupId,
      owner: input.owner,
      members: input.members,
      reason: input.reason,
      expiresInSec,
      wholeGroupReadOnlyWarning: input.wholeGroupReadOnlyWarning,
      dynamicSecrets
    })

    const recipients = input.admins.slice(0, MAX_APPROVAL_ADMIN_RECIPIENTS)
    const sentCards: SentApprovalCardRef[] = []
    let lastSendError: unknown

    for (const adminAccount of recipients) {
      try {
        const res = await this.tuituiManager.sendInteractive({ accounts: [adminAccount] }, card)
        const msgId = extractMessageId(res)
        sentCards.push({ account: adminAccount, ...(msgId ? { messageId: msgId } : {}) })
      } catch (err) {
        lastSendError = err
      }
    }

    if (sentCards.length === 0) {
      const errMsg = redactSecrets(
        lastSendError instanceof Error ? lastSendError.message : String(lastSendError ?? 'unknown error'),
        dynamicSecrets
      )
      throw new Error(`Failed to deliver group approval card to any Admin: ${errMsg}`)
    }

    const nowMs = this.now()
    const timer = setTimeout(() => {
      void this.handleExpired(approvalId)
    }, this.ttlMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }

    this.pending.set(approvalId, {
      id: approvalId,
      action: input.action,
      groupName: input.groupName,
      groupId: input.groupId,
      owner: input.owner,
      members: input.members,
      reason: input.reason,
      wholeGroupReadOnlyWarning: input.wholeGroupReadOnlyWarning,
      createdAt: nowMs,
      expiresAt: nowMs + this.ttlMs,
      sentCards,
      timer
    })

    const externalCount = input.members.filter((m) => !m.inAllowlist).length
    const safeGroupName = redactSecrets(input.groupName, dynamicSecrets)
    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'mcp',
        message: `Requested Admin approval to ${input.action === 'create' ? 'create group' : 'add members to'} "${safeGroupName}" (${approvalId})`,
        detail: `admins=${sentCards.map((c) => c.account).join(',')} members=${input.members.map((m) => m.account).join(',')} external=${externalCount}`
      })
      .catch(() => {})

    return {
      ok: true,
      status: 'pending_approval',
      approval_id: approvalId,
      action: input.action,
      expires_in_sec: expiresInSec,
      sent_to_admins: sentCards.map((c) => c.account),
      group_name: input.groupName,
      ...(input.groupId ? { group_id: input.groupId } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      members: input.members,
      external_member_count: externalCount,
      ...(input.wholeGroupReadOnlyWarning ? { whole_group_read_only_warning: true } : {}),
      message:
        input.action === 'create'
          ? `已向管理员（${sentCards.map((c) => c.account).join(', ')}）发送建群确认卡片，管理员点击「确认建群」后将自动执行并在卡片中展示群 ID（${expiresInSec} 秒内有效）。`
          : `已向管理员（${sentCards.map((c) => c.account).join(', ')}）发送拉人确认卡片，管理员点击「确认拉人」后将自动执行（${expiresInSec} 秒内有效）。`
    }
  }

  private async handleExpired(approvalId: string): Promise<void> {
    const entry = this.pending.get(approvalId)
    if (!entry) return
    this.pending.delete(approvalId)

    const secrets = this.configStore.getCachedDynamicSecrets()
    const safeGroupName = redactSecrets(entry.groupName, secrets)
    await this.configStore
      .appendAuditLog({
        level: 'warn',
        category: 'card',
        message: `Group ${entry.action} approval expired without response: "${safeGroupName}" (${approvalId})`
      })
      .catch(() => {})

    const headTitle = entry.action === 'create' ? '👥 建群审批' : '➕ 群聊拉人审批'
    await this.lockAllCards(
      entry,
      undefined,
      buildLockedCard(headTitle, '⏱️ 审批已超时取消', `操作未执行：${safeGroupName}`)
    )
    await this.onStateChanged?.()
  }

  private async lockAllCards(
    entry: PendingGroupApproval,
    callbackContext: { toTarget?: ToTarget; messageId?: string } | undefined,
    lockedCard: ReturnType<typeof buildLockedCard>
  ): Promise<boolean> {
    const lockedMsgIds = new Set<string>()
    let anyLocked = false

    for (const ref of entry.sentCards) {
      if (!ref.messageId) continue
      lockedMsgIds.add(ref.messageId)
      try {
        await this.tuituiManager.modifyInteractive(
          { accounts: [ref.account] },
          ref.messageId,
          lockedCard
        )
        anyLocked = true
      } catch {
        // Non-fatal: continue locking remaining admin cards
      }
    }

    if (
      callbackContext?.toTarget &&
      callbackContext.messageId &&
      !lockedMsgIds.has(callbackContext.messageId)
    ) {
      try {
        await this.tuituiManager.modifyInteractive(
          callbackContext.toTarget,
          callbackContext.messageId,
          lockedCard
        )
        anyLocked = true
      } catch {
        // Non-fatal
      }
    }

    return anyLocked
  }
}
