import type { ToTarget, TuituiEventBody } from '@qihoo/tuitui-bot-sdk'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type {} from '../shared/protocol.js'
import {
  PLUGIN_VERSION,
  type AllowedTargetSummary,
  type ConversationBinding,
  type DiagnosticsBundle,
  type DirectoryUserItem,
  type GroupMemberItem,
  type GroupReplyMode,
  type OrcaBotRouteMeta,
  type PluginSettings,
  type PluginStateSnapshot,
  type RobotGroupItem
} from '../shared/types.js'
import {
  AccessControl,
  effectiveGroupMemberAllowlist,
  effectiveGroupMemberChatIds,
  isTargetEntryAllowlisted,
  PairingManager,
  parseAccessList,
  parseGroupMemberAllowlist,
  pruneTargetFromMemberPolicies,
  serializeGroupMemberAllowlist
} from './access-control.js'
import {
  buildAppScope,
  OrcaBotBridge,
  routeFingerprint,
  scopedRouteKey,
  type McpToolTrace
} from './bot-bridge.js'
import { CommandRouter } from './command-router.js'
import { renderMessageText } from './context-builder.js'
import {
  appendAllowlistEntry,
  ConfigStore,
  removeAllowlistEntry,
  type DirectoryNameCache
} from './config-store.js'
import {
  canonicalChannelTargetKey,
  matchesChannelTarget,
  normalizeUserSearchItem,
  readSafeLocalFile
} from './helpers.js'
import { TuituiMcpServer } from './mcp-server.js'
import { isSensitiveLocalPath, maskWebhookUrl, redactSecrets } from './redact.js'
import { TeamsPostHandler } from './teams-handler.js'
import { TuituiManager, type TuituiClientFactory } from './tuitui-manager.js'

export { PLUGIN_VERSION }
const MCP_ACTIVITY_THROTTLE_MS = 60_000

export interface WorkerRuntimeOverrides {
  clientFactory?: TuituiClientFactory
  fetchImpl?: typeof fetch
  /** Override whether to start the built-in MCP HTTP server on activate (defaults to settings.enableMcpServer). */
  startMcpServer?: boolean
  /** Override the MCP server port (e.g. 0 for ephemeral port in tests). */
  mcpPort?: number
  /** Override whether to auto-connect on startup (defaults to settings.autoConnect && credentials present). */
  autoConnect?: boolean
  /** Override webhook retry delays (useful in tests). */
  webhookRetryDelaysMs?: readonly number[]
}

export interface WorkerRuntime {
  readonly configStore: ConfigStore
  readonly accessControl: AccessControl
  readonly pairingManager: PairingManager
  readonly tuituiManager: TuituiManager
  readonly botBridge: OrcaBotBridge
  readonly teamsHandler: TeamsPostHandler
  readonly commandRouter: CommandRouter
  readonly mcpServer: TuituiMcpServer
  buildStateSnapshot(): Promise<PluginStateSnapshot>
  broadcastState(): Promise<PluginStateSnapshot>
  buildDiagnostics(): Promise<DiagnosticsBundle>
  handleTuituiEvent(body: TuituiEventBody): Promise<void>
  dispose(): Promise<void>
}

let activeRuntime: WorkerRuntime | null = null
let testOverrides: WorkerRuntimeOverrides | null = null

/**
 * Sets module-level overrides consumed by the next `activate(orca)` call (for deterministic
 * `mountWorker` tests with mock Tuitui clients and zero real network calls).
 */
export function setWorkerTestOverrides(overrides: WorkerRuntimeOverrides | null): void {
  testOverrides = overrides
}

/**
 * Returns the currently active worker runtime instance, if activated.
 */
export function getActiveWorkerRuntime(): WorkerRuntime | null {
  return activeRuntime
}

function toJsonError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function buildAllowedTargetsSummary(
  settings: PluginSettings,
  bindings: readonly ConversationBinding[],
  directoryCache: DirectoryNameCache
): AllowedTargetSummary[] {
  const allowedGroups = parseAccessList(settings.allowedGroups)
  const allowedChannels = parseAccessList(settings.allowedTeamsChannels)
  const memberAccessActive = settings.groupReplyMode === 'in-place'
  const wholeSet = new Set(memberAccessActive ? effectiveGroupMemberChatIds(settings) : [])
  const memberMap = memberAccessActive ? effectiveGroupMemberAllowlist(settings) : {}

  const nameByGroup = new Map<string, string>(Object.entries(directoryCache.groups))
  const nameByChannel = new Map<string, string>(Object.entries(directoryCache.channels))
  for (const b of bindings) {
    if (b.kind === 'group' && b.label && b.label !== b.targetId) {
      nameByGroup.set(b.targetId, b.label)
    } else if (b.kind === 'channel' && b.label && b.label !== b.targetId) {
      nameByChannel.set(canonicalChannelTargetKey(b.targetId, b.teamId), b.label)
      nameByChannel.set(b.targetId, b.label)
    }
  }

  const summaries: AllowedTargetSummary[] = []

  for (const groupId of allowedGroups) {
    const allowAllMembers = wholeSet.has(groupId)
    const members = memberMap[groupId] ?? []
    summaries.push({
      id: groupId,
      kind: 'group',
      targetId: groupId,
      name: nameByGroup.get(groupId),
      allowAllMembers,
      allowedMemberCount: members.length,
      allowedMembers: members
    })
  }

  for (const entry of allowedChannels) {
    const colonIdx = entry.indexOf(':')
    const teamId = colonIdx > 0 ? entry.slice(0, colonIdx).trim() : undefined
    const channelId = colonIdx > 0 ? entry.slice(colonIdx + 1).trim() : entry.trim()
    const allowAllMembers = Array.from(wholeSet).some((item) =>
      matchesChannelTarget(item, channelId, teamId)
    )
    const matchedMembers = new Set<string>()
    for (const [k, list] of Object.entries(memberMap)) {
      if (matchesChannelTarget(k, channelId, teamId)) {
        for (const a of list) matchedMembers.add(a)
      }
    }
    const members = Array.from(matchedMembers)
    summaries.push({
      id: entry,
      kind: 'channel',
      targetId: channelId,
      ...(teamId ? { teamId } : {}),
      name: nameByChannel.get(entry) ?? nameByChannel.get(channelId),
      allowAllMembers,
      allowedMemberCount: members.length,
      allowedMembers: members
    })
  }

  return summaries
}

export async function createWorkerRuntime(
  orca: OrcaWorkerApi,
  overrides?: WorkerRuntimeOverrides
): Promise<WorkerRuntime> {
  const disposables: Disposable[] = []
  const cleanupCallbacks: Array<() => void> = []
  let disposed = false

  const configStore = new ConfigStore(orca)
  const initialSettings = await configStore.getSettings()
  const accessControl = new AccessControl(initialSettings)
  const pairingManager = new PairingManager()

  let teamsHandler!: TeamsPostHandler
  let commandRouter!: CommandRouter

  const handleTuituiEvent = async (body: TuituiEventBody): Promise<void> => {
    if (disposed) return
    try {
      if (body.event === 'teams_post_create' || body.event === 'teams_post_modify') {
        await teamsHandler.handleEvent(body)
        return
      }
      if (
        body.event === 'single_chat' ||
        body.event === 'group_chat' ||
        body.event === 'interactive_action' ||
        body.event === 'interactive'
      ) {
        await commandRouter.handleEvent(body)
        return
      }
      if (body.event && body.event !== 'single_chat_open') {
        orca.log(`[worker] Ignored unhandled Tuitui event "${body.event}"`)
      }
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        configStore.getCachedDynamicSecrets()
      )
      orca.log(`[worker] Unhandled error in Tuitui event "${body.event}": ${msg}`)
    }
  }

  const tuituiManager = new TuituiManager({
    orca,
    configStore,
    clientFactory: overrides?.clientFactory,
    onEvent: handleTuituiEvent
  })

  let broadcastStateRef: () => Promise<PluginStateSnapshot> = async () => buildStateSnapshot()

  const botBridge = new OrcaBotBridge({
    configStore,
    accessControl,
    tuituiManager,
    orca,
    fetchImpl: overrides?.fetchImpl,
    retryDelaysMs: overrides?.webhookRetryDelaysMs,
    onPendingCountChange: (count) => {
      tuituiManager.setPendingCount(count)
    },
    onStateChanged: () => {
      if (!disposed) {
        void broadcastStateRef().catch(() => {})
      }
    }
  })

  teamsHandler = new TeamsPostHandler({
    orca,
    configStore,
    accessControl,
    tuituiManager,
    botBridge,
    onStateChanged: () => {
      if (!disposed) {
        void broadcastStateRef().catch(() => {})
      }
    }
  })

  commandRouter = new CommandRouter({
    orca,
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    onStateChanged: () => {
      if (!disposed) {
        void broadcastStateRef().catch(() => {})
      }
    }
  })

  // Built-in Local Streamable HTTP MCP Server
  // Strictly enforces configured allowlists (routing bindings do NOT bypass allowlist removal).
  const isTargetAllowedForMcp = async (
    kind: 'account' | 'group' | 'channel' | 'team',
    targetId: string,
    teamId?: string
  ): Promise<boolean> => {
    const cleanTarget = targetId.trim()
    const cleanTeam = teamId?.trim()
    if (!cleanTarget) return false

    const settings = await configStore.getSettings()

    if (kind === 'account') {
      const admins = parseAccessList(settings.adminAccounts).map((a) => a.toLowerCase())
      const allowed = parseAccessList(settings.allowedAccounts).map((a) => a.toLowerCase())
      const lower = cleanTarget.toLowerCase()
      return admins.includes(lower) || allowed.includes(lower)
    }

    if (kind === 'group') {
      return parseAccessList(settings.allowedGroups).includes(cleanTarget)
    }

    const channels = parseAccessList(settings.allowedTeamsChannels)
    if (kind === 'team') {
      return channels.some((entry) => entry.startsWith(`${cleanTarget}:`))
    }

    return channels.some((entry) => matchesChannelTarget(entry, cleanTarget, cleanTeam))
  }

  const requireConnectedClient = () => {
    const client = tuituiManager.getClient()
    if (!client) {
      throw new Error('Tuitui client is not connected')
    }
    return client
  }

  let lastMcpActivityRecordedAt = 0
  const recordMcpActivity = () => {
    const now = Date.now()
    if (now - lastMcpActivityRecordedAt < MCP_ACTIVITY_THROTTLE_MS) return
    lastMcpActivityRecordedAt = now
    void configStore
      .updateSetupMeta({ mcpLastSeenAt: now })
      .then(() => {
        if (!disposed) void broadcastStateRef().catch(() => {})
      })
      .catch(() => {})
  }

  const mcpServer = new TuituiMcpServer({
    isConnected: () =>
      tuituiManager.getStatus() === 'connected' && tuituiManager.getClient() !== null,
    getSettings: () => configStore.getSettings(),
    listBindings: () => configStore.listBindings(),
    listAllowlistedTargets: async () => {
      const [settings, bindings, cache] = await Promise.all([
        configStore.getSettings(),
        configStore.listBindings(),
        configStore.getDirectoryCache()
      ])
      const admins = parseAccessList(settings.adminAccounts)
      const adminLower = new Set(admins.map((a) => a.toLowerCase()))
      const operators = parseAccessList(settings.allowedAccounts).filter(
        (a) => !adminLower.has(a.toLowerCase())
      )
      const accounts = [
        ...admins.map((account) => ({
          account,
          ...(cache.users[account.toLowerCase()] ? { name: cache.users[account.toLowerCase()] } : {}),
          role: 'admin' as const
        })),
        ...operators.map((account) => ({
          account,
          ...(cache.users[account.toLowerCase()] ? { name: cache.users[account.toLowerCase()] } : {}),
          role: 'operator' as const
        }))
      ]
      const targets = buildAllowedTargetsSummary(settings, bindings, cache)
      const groups = targets
        .filter((t) => t.kind === 'group')
        .map((t) => ({ groupId: t.targetId, ...(t.name ? { name: t.name } : {}) }))
      const channels = targets
        .filter((t) => t.kind === 'channel')
        .map((t) => ({
          targetId: t.targetId,
          ...(t.teamId ? { teamId: t.teamId } : {}),
          ...(t.name ? { name: t.name } : {})
        }))
      return { accounts, groups, channels }
    },
    searchUsers: async ({ keyword, allowAnyTarget }) => {
      const [settings, cache] = await Promise.all([
        configStore.getSettings(),
        configStore.getDirectoryCache()
      ])
      const allowedSet = new Set(
        [
          ...parseAccessList(settings.adminAccounts),
          ...parseAccessList(settings.allowedAccounts)
        ].map((a) => a.toLowerCase())
      )
      const kwLower = keyword.toLowerCase()
      const results: Array<{
        account: string
        name?: string
        dept?: string
        inAllowlist: boolean
      }> = []
      const seen = new Set<string>()

      // 1. Always match locally cached allowlisted accounts first
      for (const acct of [
        ...parseAccessList(settings.adminAccounts),
        ...parseAccessList(settings.allowedAccounts)
      ]) {
        const lower = acct.toLowerCase()
        if (seen.has(lower)) continue
        const cachedName = cache.users[lower]
        if (
          lower.includes(kwLower) ||
          (cachedName && cachedName.toLowerCase().includes(kwLower))
        ) {
          seen.add(lower)
          results.push({
            account: acct,
            ...(cachedName ? { name: cachedName } : {}),
            inAllowlist: true
          })
        }
      }

      // 2. Query live Tuitui directory; strictly filter to allowlisted accounts unless allowAnyTarget is enabled
      const client = tuituiManager.getClient()
      if (client?.user?.search) {
        const rawList = await client.user.search(keyword)
        const nameUpdates: Record<string, string> = {}
        for (const item of rawList) {
          const parsed = normalizeUserSearchItem(item)
          if (!parsed) continue
          const lower = parsed.account.toLowerCase()
          const inAllowlist = allowedSet.has(lower)
          if (!allowAnyTarget && !inAllowlist) continue
          if (parsed.name && inAllowlist) {
            nameUpdates[lower] = parsed.name
          }
          if (seen.has(lower)) {
            const existing = results.find((r) => r.account.toLowerCase() === lower)
            if (existing) {
              if (parsed.name) existing.name = parsed.name
              if (parsed.dept) existing.dept = parsed.dept
            }
            continue
          }
          seen.add(lower)
          results.push({ ...parsed, inAllowlist })
        }
        if (Object.keys(nameUpdates).length > 0) {
          await configStore.rememberDirectoryNames({ users: nameUpdates }).catch(() => {})
        }
      }

      return results.slice(0, 20)
    },
    isTargetAllowed: isTargetAllowedForMcp,
    isSensitivePath: (filePath) => isSensitiveLocalPath(filePath),
    onActivity: recordMcpActivity,
    onToolStart: (toolName, args) => botBridge.reportMcpToolStart(toolName, args),
    onToolFinish: (trace, toolName, outcome) =>
      botBridge.reportMcpToolEnd(trace as McpToolTrace | null, toolName, outcome),
    onAudit: async (summary, detail, level = 'info') => {
      await configStore.appendAuditLog({
        level,
        category: 'mcp',
        message: summary,
        ...(detail ? { detail } : {})
      })
    },
    sendMessage: async ({ targetType, targetId, text, title }) => {
      const target: ToTarget =
        targetType === 'account' ? { accounts: [targetId] } : { groupId: targetId }
      const fullText = title?.trim() ? `**${title.trim()}**\n\n${text}` : text
      return tuituiManager.sendMarkdownOrAttachment(target, fullText)
    },
    getChatHistory: async ({
      targetType,
      targetId,
      limit,
      startTime,
      endTime,
      relativeTime,
      cursor,
      orderAsc
    }) => {
      const client = requireConnectedClient()
      const target: ToTarget =
        targetType === 'account' ? { accounts: [targetId] } : { groupId: targetId }
      return client.im.getHistory(target, {
        limit: limit ?? 20,
        ...(startTime ? { startTime } : {}),
        ...(endTime ? { endTime } : {}),
        ...(relativeTime ? { relativeTime } : {}),
        ...(cursor ? { cursor } : {}),
        ...(orderAsc !== undefined ? { orderAsc } : {}),
        compactForAgent: true
      })
    },
    resolveConversationTarget: (conversationKey) => botBridge.resolveImReadTarget(conversationKey),
    searchChatHistory: async ({
      targetType,
      targetId,
      query,
      sender,
      startTime,
      endTime,
      relativeTime,
      cursor,
      maxPages,
      limit
    }) => {
      const client = requireConnectedClient()
      const target: ToTarget =
        targetType === 'account' ? { accounts: [targetId] } : { groupId: targetId }
      const pageLimit = Math.max(1, Math.min(10, maxPages ?? 5))
      const matchCap = Math.max(1, Math.min(50, limit ?? 20))
      const queryLower = query?.trim().toLowerCase() ?? ''
      const senderLower = sender?.trim().toLowerCase() ?? ''

      const matches: Array<{
        msg_time?: string
        user_name?: string
        user_account?: string
        text: string
      }> = []
      let currentCursor = cursor?.trim() || undefined
      let pagesScanned = 0
      let scannedMessages = 0
      let hasMore = false
      let nextCursor: string | undefined

      while (pagesScanned < pageLimit && matches.length < matchCap) {
        const res = (await client.im.getHistory(target, {
          limit: 50,
          ...(startTime ? { startTime } : {}),
          ...(endTime ? { endTime } : {}),
          ...(relativeTime ? { relativeTime } : {}),
          ...(currentCursor ? { cursor: currentCursor } : {}),
          compactForAgent: true
        })) as {
          msgs?: Array<Record<string, unknown>>
          messages?: Array<Record<string, unknown>>
          cursor?: string
          has_more?: boolean
        }
        pagesScanned += 1

        const pageMsgs = Array.isArray(res?.msgs)
          ? res.msgs
          : Array.isArray(res?.messages)
            ? res.messages
            : []
        scannedMessages += pageMsgs.length

        for (const msg of pageMsgs) {
          if (matches.length >= matchCap) break
          const uName = typeof msg.user_name === 'string' ? msg.user_name : ''
          const uAcct = typeof msg.user_account === 'string' ? msg.user_account : ''
          if (
            senderLower &&
            !uName.toLowerCase().includes(senderLower) &&
            !uAcct.toLowerCase().includes(senderLower)
          ) {
            continue
          }

          const bodySource =
            msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
              ? msg.data
              : msg
          const rendered = renderMessageText(bodySource).trim()
          if (queryLower && !rendered.toLowerCase().includes(queryLower)) {
            continue
          }

          const msgTime =
            typeof msg.msg_time === 'string'
              ? msg.msg_time
              : typeof msg.timestamp === 'string' || typeof msg.timestamp === 'number'
                ? String(msg.timestamp)
                : undefined

          matches.push({
            ...(msgTime ? { msg_time: msgTime } : {}),
            ...(uName ? { user_name: uName } : {}),
            ...(uAcct ? { user_account: uAcct } : {}),
            text: rendered
          })
        }

        hasMore = Boolean(res?.has_more)
        nextCursor = typeof res?.cursor === 'string' && res.cursor.trim() ? res.cursor.trim() : undefined
        if (!hasMore || !nextCursor || nextCursor === currentCursor || pageMsgs.length === 0) {
          break
        }
        currentCursor = nextCursor
      }

      return {
        count: matches.length,
        matches,
        scannedMessages,
        pagesScanned,
        hasMore,
        ...(nextCursor ? { nextCursor } : {})
      }
    },
    getFileUrls: async (fids) => {
      const client = requireConnectedClient()
      if (!client.file) {
        throw new Error('Tuitui file API is unavailable on current SDK client')
      }
      if (fids.length === 1) {
        const url = await client.file.query(fids[0])
        return url ? { [fids[0]]: url } : {}
      }
      return client.file.batchQuery(fids)
    },
    sendTeamsPost: async ({ teamId, channelId, text, parentId, tag }) => {
      const client = requireConnectedClient()
      const secrets = await configStore.getAllDynamicSecrets()
      return client.teams.sendPost({
        teamId,
        channelId,
        text: redactSecrets(text, secrets),
        ...(parentId ? { parentId } : {}),
        ...(tag ? { tag } : {})
      })
    },
    getTeamsPostChain: async ({ teamId, channelId, postId }) => {
      const client = requireConnectedClient()
      return client.teams.getPostChainForAgent(teamId, channelId, postId)
    },
    listFileSpace: async ({ spaceType, spaceId }) => {
      const client = requireConnectedClient()
      if (spaceType === 'channel') {
        return client.fileSpace.listTeamFilesByChannel(spaceId)
      }
      const sdkSpaceType: '1' | '2' = spaceType === 'group' ? '1' : '2'
      return client.fileSpace.listFiles({ spaceId, spaceType: sdkSpaceType })
    },
    uploadFileSpace: async ({ spaceType, spaceId, cloudPath, localPath }) => {
      const { filename, bytes } = await readSafeLocalFile(localPath)
      const client = requireConnectedClient()
      const source = { data: bytes, filename }

      if (spaceType === 'channel') {
        return client.fileSpace.addTeamFileByChannel(spaceId, cloudPath, source, { filename })
      }
      const sdkSpaceType: '1' | '2' | '3' =
        spaceType === 'group' ? '1' : spaceType === 'team' ? '2' : '3'
      return client.fileSpace.addFile(
        { spaceId, spaceType: sdkSpaceType },
        cloudPath,
        source,
        { filename }
      )
    },
    bridgeReportProgress: (params) => botBridge.handleProgress(params),
    bridgeComplete: (params) => botBridge.handleComplete(params),
    bridgeFail: (params) => botBridge.handleFail(params),
    bridgeAsk: (params) => botBridge.handleAsk(params),
    bridgeNotify: (params) => botBridge.handleNotify(params),
    bridgeSendFile: (params) => botBridge.handleSendFile(params),
    createGroup: async ({ name, owner, members }) => {
      const client = requireConnectedClient()
      if (!client.group?.create) {
        throw new Error('Tuitui client group.create is unavailable')
      }
      const cleanName = name.trim()
      const seen = new Set<string>()
      const cleanMembers: string[] = []
      for (const raw of members) {
        const trimmed = raw.trim()
        if (!trimmed) continue
        const lower = trimmed.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        cleanMembers.push(trimmed)
      }
      const settings = await configStore.getSettings()
      const resolvedOwner =
        owner?.trim() || parseAccessList(settings.adminAccounts)[0] || cleanMembers[0]
      const created = await client.group.create({
        name: cleanName,
        owner: resolvedOwner,
        members: cleanMembers
      })
      const groupId = String(created.group_id).trim()
      if (groupId) {
        await configStore
          .rememberDirectoryNames({ groups: { [groupId]: cleanName } })
          .catch(() => {})
      }
      return {
        ok: true,
        group_id: groupId,
        name: cleanName,
        owner: resolvedOwner,
        members: cleanMembers
      }
    },
    addGroupMembers: async ({ groupId, members }) => {
      const client = requireConnectedClient()
      if (!client.group?.memberAdd) {
        throw new Error('Tuitui client group.memberAdd is unavailable')
      }
      const cleanGroupId = groupId.trim()
      const seen = new Set<string>()
      const cleanMembers: string[] = []
      for (const raw of members) {
        const trimmed = raw.trim()
        if (!trimmed) continue
        const lower = trimmed.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        cleanMembers.push(trimmed)
      }
      const res = await client.group.memberAdd(cleanGroupId, cleanMembers)
      return {
        ok: true,
        group_id: cleanGroupId,
        members: cleanMembers,
        response: res
      }
    }
  })

  // ---------------------------------------------------------------------------
  // State Snapshot & Diagnostics Builders
  // ---------------------------------------------------------------------------

  const enrichBotRoutes = async (
    routes: readonly OrcaBotRouteMeta[],
    settings: PluginSettings
  ): Promise<OrcaBotRouteMeta[]> => {
    const appScope = buildAppScope(settings.apiBaseUrl, settings.appId)
    const verifications = await configStore.listRouteVerifications()
    const verifiedMap = new Map(verifications.map((v) => [v.key, v.verifiedAt]))
    const defaultLower = settings.defaultBotName.trim().toLowerCase()

    return Promise.all(
      routes.map(async (route) => {
        const url = await configStore.getBotWebhookUrl(route.name).catch(() => null)
        const webhookConfigured = Boolean(url && url.trim())
        const webhookInvalid = webhookConfigured ? !isValidHttpUrl(url!) : false
        let verifiedAt: string | undefined
        if (webhookConfigured && !webhookInvalid) {
          const rev = routeFingerprint(route.name, new URL(url!).toString())
          verifiedAt = verifiedMap.get(scopedRouteKey(appScope, rev))
        }
        return {
          ...route,
          isDefault: Boolean(defaultLower && route.name.toLowerCase() === defaultLower),
          webhookConfigured,
          webhookInvalid,
          ...(verifiedAt ? { verifiedAt } : {})
        }
      })
    )
  }

  const buildStateSnapshot = async (): Promise<PluginStateSnapshot> => {
    const [
      settings,
      hasAppSecret,
      bindings,
      rawRoutes,
      auditLogs,
      discoveredTargets,
      setupMeta,
      directoryCache
    ] = await Promise.all([
      configStore.getSettings(),
      configStore.hasAppSecret(),
      configStore.listBindings(),
      configStore.listBotRoutes(),
      configStore.listAuditLogs(),
      configStore.listDiscoveredTargets(),
      configStore.getSetupMeta(),
      configStore.getDirectoryCache()
    ])

    const botRoutes = await enrichBotRoutes(rawRoutes, settings)
    const adminAccountsResolved = parseAccessList(settings.adminAccounts)
    const adminUsersResolved: DirectoryUserItem[] = adminAccountsResolved.map((account) => {
      const cachedName = directoryCache.users[account.toLowerCase()]
      return cachedName ? { account, name: cachedName } : { account }
    })
    const allowedAccountsResolved: DirectoryUserItem[] = parseAccessList(
      settings.allowedAccounts
    ).map((account) => {
      const cachedName = directoryCache.users[account.toLowerCase()]
      return cachedName ? { account, name: cachedName } : { account }
    })
    const connectionStatus = tuituiManager.getStatus()
    const lastError = tuituiManager.getLastError()
    const connectedAt = tuituiManager.getConnectedAt()
    const mcpStatus = mcpServer.getStatus()
    const shortcutSync = tuituiManager.getShortcutSyncStatus()
    const selfCheck = botBridge.getSelfCheckSnapshot()

    const orderedLogs = [...auditLogs].sort((a, b) => b.timestamp - a.timestamp)

    return {
      connectionStatus,
      ...(lastError ? { lastError } : {}),
      ...(connectedAt !== undefined ? { connectedAt } : {}),
      hasAppSecret,
      botProfile: tuituiManager.getBotProfile(),
      settings,
      adminAccountsResolved,
      adminUsersResolved,
      allowedAccountsResolved,
      pairing: pairingManager.getState(),
      bindings,
      botRoutes,
      pendingBridgeCount: botBridge.getPendingCount(),
      ...(selfCheck ? { selfCheck } : {}),
      ...(setupMeta.mcpLastSeenAt !== undefined ? { mcpLastSeenAt: setupMeta.mcpLastSeenAt } : {}),
      discoveredTargets,
      allowedTargets: buildAllowedTargetsSummary(settings, bindings, directoryCache),
      mcpServer: mcpStatus,
      shortcutSync,
      auditLogs: orderedLogs
    }
  }

  const broadcastState = async (): Promise<PluginStateSnapshot> => {
    const snapshot = await buildStateSnapshot()
    if (!disposed) {
      try {
        orca.panels.post('tuitui.stateChanged', snapshot)
      } catch {
        // Ignore if no panels are open
      }
    }
    return snapshot
  }

  broadcastStateRef = broadcastState

  const buildDiagnostics = async (): Promise<DiagnosticsBundle> => {
    const bundle = await configStore.buildDiagnosticsBundle({
      pluginVersion: PLUGIN_VERSION,
      connectionStatus: tuituiManager.getStatus(),
      botProfile: tuituiManager.getBotProfile(),
      mcpServer: mcpServer.getStatus(),
      shortcutSync: tuituiManager.getShortcutSyncStatus()
    })
    const settings = await configStore.getSettings()
    const enrichedRoutes = await enrichBotRoutes(await configStore.listBotRoutes(), settings)
    bundle.botRoutesSummary = enrichedRoutes.map((r) => ({
      name: r.name,
      enabled: r.enabled,
      webhookPreview: r.webhookPreview,
      verified: Boolean(r.verifiedAt)
    }))
    return bundle
  }

  cleanupCallbacks.push(
    configStore.onAuditLog((entry) => {
      if (disposed) return
      try {
        orca.panels.post('tuitui.logAppended', entry)
      } catch {
        // Ignore panel post errors
      }
    })
  )

  cleanupCallbacks.push(
    tuituiManager.onStatusChange((nextStatus) => {
      if (disposed) return
      if (nextStatus === 'connected') {
        const client = tuituiManager.getClient()
        if (client?.group?.robotIn) {
          void client.group
            .robotIn()
            .then(async (groups) => {
              if (!Array.isArray(groups) || groups.length === 0) return
              const map: Record<string, string> = {}
              for (const g of groups) {
                if (g.group_id && g.name) map[g.group_id] = g.name
              }
              await configStore.rememberDirectoryNames({ groups: map })
              if (!disposed) void broadcastState().catch(() => {})
            })
            .catch(() => {})
        }
        if (client?.user?.search) {
          void (async () => {
            const [s, cache] = await Promise.all([
              configStore.getSettings(),
              configStore.getDirectoryCache()
            ])
            const accounts = [
              ...parseAccessList(s.adminAccounts),
              ...parseAccessList(s.allowedAccounts)
            ].filter((a) => !cache.users[a.toLowerCase()])
            if (accounts.length === 0) return
            const userMap: Record<string, string> = {}
            for (const acct of accounts.slice(0, 10)) {
              try {
                const hits = await client.user.search(acct)
                for (const raw of hits) {
                  const parsed = normalizeUserSearchItem(raw)
                  if (parsed && parsed.account.toLowerCase() === acct.toLowerCase() && parsed.name) {
                    userMap[acct.toLowerCase()] = parsed.name
                    break
                  }
                }
              } catch {
                // Best-effort name lookup
              }
            }
            if (Object.keys(userMap).length > 0) {
              await configStore.rememberDirectoryNames({ users: userMap })
              if (!disposed) void broadcastState().catch(() => {})
            }
          })().catch(() => {})
        }
      }
      void broadcastState().catch(() => {})
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 6 Global Commands (orca-plugin.json)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.commands.register('tuitui.connect', async () => {
      const status = await tuituiManager.connect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.disconnect', async () => {
      const status = await tuituiManager.disconnect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.reconnect', async () => {
      const status = await tuituiManager.reconnect()
      await broadcastState()
      return `Tuitui status: ${status}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.syncShortcuts', async () => {
      const res = await tuituiManager.syncShortcuts()
      await broadcastState()
      return res.ok
        ? `Synced ${res.count} Tuitui shortcut commands.`
        : `Failed to sync shortcut commands: ${res.error ?? 'unknown error'}`
    })
  )

  disposables.push(
    orca.commands.register('tuitui.generatePairCode', async () => {
      const pairing = pairingManager.generateCode()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Generated 6-digit admin pairing code'
      })
      await broadcastState()
      if (pairing.code && orca.host.has('notifications.show')) {
        await orca.host
          .call('notifications.show', {
            title: 'Tuitui Bot Admin Pairing Code',
            body: `Send "/pair ${pairing.code}" in a direct message to your Tuitui bot within 10 minutes.`
          })
          .catch(() => {})
      }
      return pairing.code ? `/pair ${pairing.code}` : 'Failed to generate pairing code.'
    })
  )

  disposables.push(
    orca.commands.register('tuitui.exportDiagnostics', async () => {
      const bundle = await buildDiagnostics()
      return JSON.stringify(bundle, null, 2)
    })
  )

  // ---------------------------------------------------------------------------
  // Register All 22 Panel RPC Handlers (src/shared/protocol.ts)
  // ---------------------------------------------------------------------------

  disposables.push(
    orca.panels.handle('tuitui.getState', async () => {
      return buildStateSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.saveCredentials', async (input) => {
      const appId = input?.appId?.trim() ?? ''
      if (!appId) {
        throw toJsonError('invalid_params', 'AppID must not be empty.')
      }

      const prevSettings = await configStore.getSettings()
      const patch: Partial<PluginSettings> = { appId }
      if (input.apiBaseUrl !== undefined && input.apiBaseUrl.trim()) {
        patch.apiBaseUrl = input.apiBaseUrl.trim()
      }
      if (input.wsBaseUrl !== undefined && input.wsBaseUrl.trim()) {
        patch.wsBaseUrl = input.wsBaseUrl.trim()
      }

      const nextSettings = await configStore.updateSettings(patch)
      if (
        buildAppScope(prevSettings.apiBaseUrl, prevSettings.appId) !==
        buildAppScope(nextSettings.apiBaseUrl, nextSettings.appId)
      ) {
        tuituiManager.resetBotProfile()
        await botBridge.closeRevokedScopedRequests()
      }
      if (input.appSecret && input.appSecret.trim()) {
        await configStore.setAppSecret(input.appSecret.trim())
      }

      await configStore.appendAuditLog({
        level: 'info',
        category: 'connection',
        message: input.appSecret?.trim()
          ? 'Updated Tuitui credentials (AppID & encrypted AppSecret)'
          : 'Updated Tuitui credentials (AppID & endpoints)'
      })

      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.connect', async () => {
      await tuituiManager.connect()
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.disconnect', async () => {
      await tuituiManager.disconnect()
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.testConnection', async () => {
      const res = await tuituiManager.testConnection()
      await broadcastState()
      return res
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.syncShortcuts', async () => {
      const res = await tuituiManager.syncShortcuts()
      await broadcastState()
      return res
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.generatePairCode', async () => {
      const pairing = pairingManager.generateCode()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Generated 6-digit admin pairing code from panel'
      })
      await broadcastState()
      return pairing
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.clearPairCode', async () => {
      const pairing = pairingManager.clear()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: 'Revoked active admin pairing code'
      })
      await broadcastState()
      return pairing
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.probeDm', async (input) => {
      const res = await botBridge.sendSelfCheck(input?.adminAccount)
      await broadcastState()
      return res
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.allowDiscoveredTarget', async (input) => {
      const id = input?.id?.trim() ?? ''
      if (!id) {
        throw toJsonError('invalid_params', 'Discovered target id is required.')
      }
      const discovered = await configStore.listDiscoveredTargets()
      const item = discovered.find((d) => d.id === id)
      if (!item) {
        throw toJsonError('not_found', 'Discovered target not found.')
      }

      const settings = await configStore.getSettings()
      if (item.kind === 'group') {
        const nextGroups = appendAllowlistEntry(settings.allowedGroups, item.targetId)
        await configStore.updateSettings({ allowedGroups: nextGroups })
        if (item.name) {
          await configStore.rememberDirectoryNames({ groups: { [item.targetId]: item.name } })
        }
      } else {
        const canonical = canonicalChannelTargetKey(item.targetId, item.teamId)
        const nextChannels = appendAllowlistEntry(settings.allowedTeamsChannels, canonical)
        await configStore.updateSettings({ allowedTeamsChannels: nextChannels })
        if (item.name) {
          await configStore.rememberDirectoryNames({ channels: { [canonical]: item.name } })
        }
      }

      await configStore.removeDiscoveredTarget(item.id)
      const nextSettings = await configStore.getSettings()
      accessControl.updateSettings(nextSettings)

      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Added discovered ${item.kind} to allowlist`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.dismissDiscoveredTarget', async (input) => {
      const id = input?.id?.trim() ?? ''
      if (!id) {
        throw toJsonError('invalid_params', 'Discovered target id is required.')
      }
      await configStore.removeDiscoveredTarget(id)
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.setGroupReplyMode', async (input) => {
      const mode: GroupReplyMode = input?.mode === 'owner-dm' ? 'owner-dm' : 'in-place'
      const nextSettings = await configStore.updateSettings({ groupReplyMode: mode })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Updated groupReplyMode to ${mode}`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.setGroupMemberAccess', async (input) => {
      const targetId = input?.targetId?.trim() ?? ''
      if (!targetId) {
        throw toJsonError('invalid_params', 'targetId is required.')
      }
      const settings = await configStore.getSettings()
      const allowlisted = isTargetEntryAllowlisted(targetId, settings)
      if (!allowlisted && input.enabled) {
        throw toJsonError(
          'forbidden',
          'Only allowlisted groups or Teams channels can enable group member access.'
        )
      }

      const nextWhole = input.enabled
        ? appendAllowlistEntry(settings.groupMemberChatIds, targetId)
        : removeAllowlistEntry(settings.groupMemberChatIds, targetId)
      const nextSettings = await configStore.updateSettings({ groupMemberChatIds: nextWhole })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `${input.enabled ? 'Enabled' : 'Disabled'} whole-target group member read-only access`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.setGroupMemberAllowlist', async (input) => {
      const targetId = input?.targetId?.trim() ?? ''
      if (!targetId) {
        throw toJsonError('invalid_params', 'targetId is required.')
      }
      const settings = await configStore.getSettings()
      const allowlisted = isTargetEntryAllowlisted(targetId, settings)
      if (!allowlisted) {
        throw toJsonError(
          'forbidden',
          'Only allowlisted groups or Teams channels can configure a member allowlist.'
        )
      }

      const cleanedAccounts = Array.isArray(input.accounts)
        ? parseAccessList(input.accounts.join('\n'))
        : []

      // Fail-closed ordering: remove target from whole-group opt-in FIRST before narrowing
      const nextWhole = removeAllowlistEntry(settings.groupMemberChatIds, targetId)
      await configStore.updateSettings({ groupMemberChatIds: nextWhole })

      const map = parseGroupMemberAllowlist(settings.groupMemberAllowlist)
      if (cleanedAccounts.length > 0) {
        map[targetId] = cleanedAccounts
      } else {
        delete map[targetId]
      }
      const nextAllowlist = serializeGroupMemberAllowlist(map)
      const nextSettings = await configStore.updateSettings({
        groupMemberAllowlist: nextAllowlist
      })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Updated per-member read-only allowlist (${cleanedAccounts.length} member(s))`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.setOwnerUnlistedGroupAccess', async (input) => {
      const enabled = Boolean(input?.enabled)
      const nextSettings = await configStore.updateSettings({
        allowOwnerInUnlistedGroups: enabled
      })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `${enabled ? 'Enabled' : 'Disabled'} Owner one-off @bot in unlisted groups/channels`
      })
      return broadcastState()
    })
  )

  // Directory lookup & one-click allowlist management RPCs
  disposables.push(
    orca.panels.handle('tuitui.searchUsers', async (input) => {
      const keyword = input?.keyword?.trim() ?? ''
      if (!keyword) {
        return { ok: true, users: [] }
      }
      const client = tuituiManager.getClient()
      if (!client?.user?.search) {
        return { ok: false, users: [], error: '请先连接推推机器人后再搜索同事。' }
      }
      try {
        const rawList = await client.user.search(keyword)
        const users: DirectoryUserItem[] = []
        const nameCache: Record<string, string> = {}
        const seen = new Set<string>()
        for (const item of rawList) {
          const parsed = normalizeUserSearchItem(item)
          if (!parsed) continue
          const lower = parsed.account.toLowerCase()
          if (seen.has(lower)) continue
          seen.add(lower)
          users.push(parsed)
          if (parsed.name) nameCache[lower] = parsed.name
        }
        if (Object.keys(nameCache).length > 0) {
          await configStore.rememberDirectoryNames({ users: nameCache }).catch(() => {})
        }
        return { ok: true, users: users.slice(0, 30) }
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        return { ok: false, users: [], error: msg }
      }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.listRobotGroups', async () => {
      const client = tuituiManager.getClient()
      if (!client?.group?.robotIn) {
        return { ok: false, groups: [], error: '请先连接推推机器人后再拉取所在群聊。' }
      }
      try {
        const [rawGroups, settings] = await Promise.all([
          client.group.robotIn(),
          configStore.getSettings()
        ])
        const allowedSet = new Set(parseAccessList(settings.allowedGroups))
        const nameCache: Record<string, string> = {}
        const groups: RobotGroupItem[] = []
        for (const g of rawGroups) {
          const groupId = String(g.group_id ?? '').trim()
          if (!groupId) continue
          const name = String(g.name ?? '').trim() || groupId
          nameCache[groupId] = name
          groups.push({
            groupId,
            name,
            inAllowlist: allowedSet.has(groupId)
          })
        }
        if (Object.keys(nameCache).length > 0) {
          await configStore.rememberDirectoryNames({ groups: nameCache }).catch(() => {})
          await broadcastState()
        }
        return { ok: true, groups }
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        return { ok: false, groups: [], error: msg }
      }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.listGroupMembers', async (input) => {
      const groupId = input?.groupId?.trim() ?? ''
      if (!groupId) {
        return { ok: false, members: [], error: 'groupId 不能为空。' }
      }
      const client = tuituiManager.getClient()
      if (!client?.group?.members) {
        return { ok: false, members: [], error: '请先连接推推机器人后再查询群成员。' }
      }
      try {
        const rawMembers = await client.group.members(groupId)
        const nameCache: Record<string, string> = {}
        const members: GroupMemberItem[] = rawMembers
          .filter((m) => Boolean(m.account?.trim()))
          .map((m) => {
            const account = m.account.trim()
            const name = m.name?.trim() || account
            nameCache[account.toLowerCase()] = name
            return {
              account,
              name,
              role: m.role ?? '',
              dept: Array.isArray(m.dept) ? m.dept : [],
              isBot: Boolean(m.is_bot)
            }
          })
        if (Object.keys(nameCache).length > 0) {
          await configStore.rememberDirectoryNames({ users: nameCache }).catch(() => {})
        }
        return { ok: true, members }
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        return { ok: false, members: [], error: msg }
      }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.addAccountAccess', async (input) => {
      const account = input?.account?.trim() ?? ''
      if (!account) {
        throw toJsonError('invalid_params', '账号不能为空。')
      }
      const settings = await configStore.getSettings()
      if (input.name?.trim()) {
        await configStore.rememberDirectoryNames({
          users: { [account.toLowerCase()]: input.name.trim() }
        })
      }
      const field = input.role === 'admin' ? 'adminAccounts' : 'allowedAccounts'
      const currentList = parseAccessList(settings[field])
      const exists = currentList.some((a) => a.toLowerCase() === account.toLowerCase())
      const nextValue = exists ? currentList.join(', ') : [...currentList, account].join(', ')
      const nextSettings = await configStore.updateSettings({ [field]: nextValue })
      accessControl.updateSettings(nextSettings)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Added account to ${input.role === 'admin' ? 'adminAccounts' : 'allowedAccounts'}`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeAccountAccess', async (input) => {
      const account = input?.account?.trim() ?? ''
      if (!account) {
        throw toJsonError('invalid_params', '账号不能为空。')
      }
      const settings = await configStore.getSettings()
      const field = input.role === 'admin' ? 'adminAccounts' : 'allowedAccounts'
      const nextValue = parseAccessList(settings[field])
        .filter((a) => a.toLowerCase() !== account.toLowerCase())
        .join(', ')
      const nextSettings = await configStore.updateSettings({ [field]: nextValue })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Removed account from ${input.role === 'admin' ? 'adminAccounts' : 'allowedAccounts'}`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.setGroupAllowlist', async (input) => {
      const groupId = input?.groupId?.trim() ?? ''
      if (!groupId) {
        throw toJsonError('invalid_params', 'groupId 不能为空。')
      }
      const settings = await configStore.getSettings()
      if (input.name?.trim()) {
        await configStore.rememberDirectoryNames({ groups: { [groupId]: input.name.trim() } })
      }
      const nextGroups = input.enabled
        ? appendAllowlistEntry(settings.allowedGroups, groupId)
        : removeAllowlistEntry(settings.allowedGroups, groupId)
      const patch: Partial<PluginSettings> = { allowedGroups: nextGroups }
      if (!input.enabled) {
        Object.assign(patch, pruneTargetFromMemberPolicies(groupId, 'group', settings))
      }
      const nextSettings = await configStore.updateSettings(patch)
      if (input.enabled) {
        await configStore.removeDiscoveredTarget(`group:${groupId}`).catch(() => {})
      }
      accessControl.updateSettings(nextSettings)
      if (!input.enabled) {
        await botBridge.closeRevokedScopedRequests()
      }
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `${input.enabled ? 'Added' : 'Removed'} group in allowlist`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeAllowedTarget', async (input) => {
      const id = input?.id?.trim() ?? ''
      if (!id) {
        throw toJsonError('invalid_params', 'target id 不能为空。')
      }
      const settings = await configStore.getSettings()
      const field = input.kind === 'channel' ? 'allowedTeamsChannels' : 'allowedGroups'
      const nextVal = removeAllowlistEntry(settings[field], id)
      const pruned = pruneTargetFromMemberPolicies(id, input.kind, settings)
      const nextSettings = await configStore.updateSettings({
        [field]: nextVal,
        ...pruned
      })
      accessControl.updateSettings(nextSettings)
      await botBridge.closeRevokedScopedRequests()
      await configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        message: `Removed ${input.kind} from allowlist`
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.upsertBinding', async (input) => {
      if (!input || !input.targetId?.trim()) {
        throw toJsonError('invalid_params', 'targetId is required for a conversation binding.')
      }
      if (!input.botName?.trim()) {
        throw toJsonError('invalid_params', 'botName is required for a conversation binding.')
      }
      const bindings: ConversationBinding[] = await configStore.upsertBinding(input)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'system',
        conversationId: input.id ?? `${input.kind}:${input.targetId.trim()}`,
        message: `Saved ${input.kind} binding -> Bot "${input.botName.trim()}"`
      })
      await broadcastState()
      return bindings
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeBinding', async (input) => {
      const id = input?.id?.trim() ?? ''
      if (!id) {
        throw toJsonError('invalid_params', 'Binding id is required.')
      }
      const bindings = await configStore.removeBinding(id)
      await configStore.appendAuditLog({
        level: 'info',
        category: 'system',
        conversationId: id,
        message: `Removed conversation binding`
      })
      await broadcastState()
      return bindings
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.upsertBotRoute', async (input) => {
      const name = input?.name?.trim() ?? ''
      if (!name) {
        throw toJsonError('invalid_params', 'Bot route name is required.')
      }

      const existing = await configStore.getBotRouteMeta(name)
      const rawWebhook = input.webhookUrl?.trim()
      let webhookPreview = existing?.webhookPreview ?? ''

      if (rawWebhook) {
        let parsed: URL
        try {
          parsed = new URL(rawWebhook)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Invalid protocol')
          }
        } catch {
          throw toJsonError('invalid_params', 'Webhook URL must be a valid http(s) URL.')
        }
        await configStore.setBotWebhookUrl(name, parsed.toString())
        webhookPreview = maskWebhookUrl(parsed.toString())
      } else if (!existing) {
        throw toJsonError('invalid_params', 'Webhook URL is required when creating a new Bot route.')
      }

      const routes: OrcaBotRouteMeta[] = await configStore.upsertBotRouteMeta({
        name,
        description: input.description,
        enabled: Boolean(input.enabled),
        webhookPreview: webhookPreview || '****'
      })

      const curSettings = await configStore.getSettings()
      if (input.setDefault || (!curSettings.defaultBotName && routes.length === 1)) {
        await configStore.updateSettings({ defaultBotName: name })
      }

      await configStore.appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        message: `${existing ? 'Updated' : 'Created'} Orca Bot route "${name}"`
      })
      const snapshot = await broadcastState()
      return snapshot.botRoutes
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.removeBotRoute', async (input) => {
      const name = input?.name?.trim() ?? ''
      if (!name) {
        throw toJsonError('invalid_params', 'Bot route name is required.')
      }
      await configStore.deleteBotWebhookUrl(name).catch(() => {})
      await configStore.removeBotRouteMeta(name)

      const curSettings = await configStore.getSettings()
      if (curSettings.defaultBotName.toLowerCase() === name.toLowerCase()) {
        await configStore.updateSettings({ defaultBotName: '' })
      }

      await configStore.appendAuditLog({
        level: 'info',
        category: 'bot-bridge',
        message: `Removed Orca Bot route "${name}"`
      })
      const snapshot = await broadcastState()
      return snapshot.botRoutes
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.sendTestMessage', async (input) => {
      const targetId = input?.targetId?.trim() ?? ''
      if (!targetId) {
        return { ok: false, error: 'Target ID is required.' }
      }
      if (!tuituiManager.getClient()) {
        return { ok: false, error: 'Tuitui client is not connected.' }
      }
      const target: ToTarget =
        input.targetType === 'group' ? { groupId: targetId } : { accounts: [targetId] }
      const text =
        input.text?.trim() || '✅ Orca Tuitui Bot 测试消息：连接与消息发送正常。'
      try {
        await tuituiManager.sendMarkdownOrAttachment(target, text)
        await configStore.appendAuditLog({
          level: 'info',
          category: 'connection',
          message: `Sent test message (${input.targetType})`
        })
        return { ok: true }
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        return { ok: false, error: msg }
      }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.clearAuditLogs', async () => {
      await configStore.clearAuditLogs()
      await broadcastState()
      return { ok: true as const }
    })
  )

  disposables.push(
    orca.panels.handle('tuitui.exportDiagnostics', async () => {
      return buildDiagnostics()
    })
  )

  // ---------------------------------------------------------------------------
  // Subscribe to Settings Changes
  // ---------------------------------------------------------------------------

  let mcpManagedRunning = false
  let mcpManagedPort = initialSettings.mcpPort

  const reconcileMcpServer = async (settings: PluginSettings): Promise<void> => {
    mcpServer.syncSettings(settings)
    if (overrides?.startMcpServer === false) {
      return
    }
    const desiredEnabled = overrides?.startMcpServer ?? settings.enableMcpServer
    const desiredPort = overrides?.mcpPort ?? settings.mcpPort

    if (!desiredEnabled) {
      if (mcpManagedRunning || mcpServer.getStatus().running) {
        await mcpServer.stop()
        mcpManagedRunning = false
      }
      return
    }

    if (!mcpManagedRunning || mcpManagedPort !== desiredPort) {
      const status = await mcpServer.start(desiredPort)
      mcpManagedRunning = status.running
      mcpManagedPort = status.port
    }
  }

  disposables.push(
    orca.settings.onDidChange((change) => {
      if (disposed) return
      void (async () => {
        const nextSettings = await configStore.getSettings()
        accessControl.updateSettings(nextSettings)
        await botBridge.closeRevokedScopedRequests()
        if (
          !change?.key ||
          change.key === 'enableMcpServer' ||
          change.key === 'mcpPort' ||
          change.key === 'mcpAllowAnyTarget'
        ) {
          await reconcileMcpServer(nextSettings)
        }
        await broadcastState()
      })().catch((err) => {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          configStore.getCachedDynamicSecrets()
        )
        orca.log(`[worker] Error handling settings change: ${msg}`)
      })
    })
  )

  // ---------------------------------------------------------------------------
  // Startup Initialization
  // ---------------------------------------------------------------------------

  await botBridge.initialize()
  await reconcileMcpServer(initialSettings)

  const shouldAutoConnect =
    overrides?.autoConnect !== undefined ? overrides.autoConnect : initialSettings.autoConnect
  if (shouldAutoConnect && initialSettings.appId.trim().length > 0) {
    const hasSecret = await configStore.hasAppSecret()
    if (hasSecret) {
      await tuituiManager.connect()
    }
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true

    for (const cb of cleanupCallbacks) {
      try {
        cb()
      } catch {
        // Ignore teardown errors
      }
    }
    cleanupCallbacks.length = 0

    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore dispose errors
      }
    }
    disposables.length = 0

    commandRouter.dispose()
    botBridge.dispose()

    await Promise.allSettled([tuituiManager.disconnect(), mcpServer.stop()])
  }

  return {
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    teamsHandler,
    commandRouter,
    mcpServer,
    buildStateSnapshot,
    broadcastState,
    buildDiagnostics,
    handleTuituiEvent,
    dispose
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    await activeRuntime.dispose().catch(() => {})
    activeRuntime = null
  }
  activeRuntime = await createWorkerRuntime(orca, testOverrides ?? undefined)
  orca.log(`[tuitui-bot] Worker activated (v${PLUGIN_VERSION})`)
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime
  activeRuntime = null
  if (runtime) {
    await runtime.dispose()
  }
}
