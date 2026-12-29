import type {
  TuituiEventBody,
  TuituiPostChainItem,
  TuituiTeamsPostData
} from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type { PluginSettings } from '../shared/types.js'
import { parseAccessList, type AccessControl } from './access-control.js'
import type { OrcaBotBridge } from './bot-bridge.js'
import { makeBindingId, type ConfigStore } from './config-store.js'
import { buildTeamsPostPrompt } from './context-builder.js'
import { isSelfTuituiEvent, stripLeadingBotMention } from './helpers.js'
import { redactSecrets } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

const MAX_RECENT_HANDLED_POSTS = 500

export interface TeamsPostHandlerOptions {
  orca: Pick<OrcaWorkerApi, 'log'>
  configStore: ConfigStore
  accessControl: AccessControl
  tuituiManager: TuituiManager
  botBridge: OrcaBotBridge
  onStateChanged?: () => void | Promise<void>
}

function isTeamsPostData(data: unknown): data is TuituiTeamsPostData {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const rec = data as Record<string, unknown>
  return (
    typeof rec.team_id === 'string' &&
    typeof rec.channel_id === 'string' &&
    typeof rec.post_id === 'string'
  )
}

export class TeamsPostHandler {
  private readonly orca: Pick<OrcaWorkerApi, 'log'>
  private readonly configStore: ConfigStore
  private readonly accessControl: AccessControl
  private readonly tuituiManager: TuituiManager
  private readonly botBridge: OrcaBotBridge
  private readonly onStateChanged?: () => void | Promise<void>

  /** Tracks handled post IDs to avoid duplicate triggers on `teams_post_modify`. */
  private readonly handledPostIds = new Set<string>()

  constructor(options: TeamsPostHandlerOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.accessControl = options.accessControl
    this.tuituiManager = options.tuituiManager
    this.botBridge = options.botBridge
    this.onStateChanged = options.onStateChanged
  }

  async handleEvent(body: TuituiEventBody): Promise<void> {
    if (body.event !== 'teams_post_create' && body.event !== 'teams_post_modify') {
      return
    }
    if (!isTeamsPostData(body.data)) {
      return
    }

    const data = body.data
    const teamId = data.team_id.trim()
    const channelId = data.channel_id.trim()
    const postId = data.post_id.trim()
    if (!teamId || !channelId || !postId) {
      return
    }

    // Ignore events originating from this bot itself
    if (isSelfTuituiEvent(body, this.tuituiManager.getBotProfile())) {
      return
    }

    // Avoid double-triggering on teams_post_modify for already-handled posts
    if (body.event === 'teams_post_modify' && this.handledPostIds.has(postId)) {
      return
    }

    // Only react to explicit @bot mentions in Teams channels
    if (!data.at_me) {
      return
    }

    const settings = await this.configStore.getSettings()
    const binding = await this.configStore.findBindingByTarget('channel', channelId, teamId)
    if (binding && binding.autoReplyTeamsPost === false) {
      return
    }

    const userAccount = (body.user_account ?? '').trim()
    const userName = (body.user_name ?? '').trim() || userAccount
    const conversationKey = makeBindingId('channel', channelId, teamId)
    const isAllowlisted = this.accessControl.isGroupOrChannelAllowlisted(
      'channel',
      channelId,
      teamId,
      settings
    )
    const isAdmin = parseAccessList(settings.adminAccounts).some(
      (a) => a.toLowerCase() === userAccount.toLowerCase()
    )

    // Record unlisted Teams channels where @bot occurred (metadata only, 60s dedupe)
    if (!isAllowlisted) {
      const channelLabel = [data.team_name?.trim(), data.channel_name?.trim()]
        .filter(Boolean)
        .join(' / ')
      await this.configStore
        .recordDiscoveredTarget({
          kind: 'channel',
          targetId: channelId,
          teamId,
          name: channelLabel || undefined,
          adminMentioned: isAdmin
        })
        .catch(() => {})
      void this.onStateChanged?.()
    }

    const decision = this.accessControl.evaluate(
      {
        kind: 'channel',
        userAccount,
        teamId,
        channelId,
        userIsBot: Boolean(body.user_is_bot),
        conversationKey
      },
      settings
    )

    if (!decision.allowed) {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'auth',
          actor: userAccount || body.uid,
          conversationId: conversationKey,
          message: decision.rateLimited
            ? 'Blocked Teams post due to bot-to-bot loop circuit breaker'
            : `Ignored unauthorized Teams post (${decision.reason ?? 'denied'})`
        })
        .catch(() => {})
      return
    }

    const botProfile = this.tuituiManager.getBotProfile()
    const cleanedText = stripLeadingBotMention(
      data.content || data.rich_text || '',
      [body.bot_name, botProfile?.name, botProfile?.nickname],
      Boolean(data.at_me)
    )

    // For read-only group_member requests, drop empty prompts silently and never allow /<BotName> switching
    let targetBotName = await this.resolveDefaultBotName(binding?.botName, settings)
    let promptBody = cleanedText

    if (decision.role === 'group_member') {
      if (!cleanedText.trim()) return
    } else if (cleanedText.startsWith('/')) {
      const match = cleanedText.match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
      if (match?.[1]) {
        const route = await this.configStore.getBotRouteMeta(match[1])
        if (route && route.enabled) {
          targetBotName = route.name
          promptBody = (match[2] ?? '').trim()
        }
      }
    }

    const ownerDmSilent =
      decision.role === 'admin' && settings.groupReplyMode === 'owner-dm'

    if (!targetBotName) {
      const notice =
        '❌ 尚未配置可用的 Orca Bot 路由（请在 Orca 右侧 Tuitui Bot 面板添加 Bot 路由并设为默认，或绑定本频道）。'
      await this.sendErrorNotice({
        ownerDmSilent,
        senderAccount: userAccount,
        teamId,
        channelId,
        threadRootPostId:
          data.is_reply && typeof data.parent_id === 'string' && data.parent_id.trim()
            ? data.parent_id.trim()
            : postId,
        text: notice
      })
      return
    }

    this.rememberHandledPost(postId)

    const threadRootPostId =
      data.is_reply && typeof data.parent_id === 'string' && data.parent_id.trim()
        ? data.parent_id.trim()
        : postId

    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const postChain = await this.fetchPostChainSafe(teamId, channelId, threadRootPostId)

    const built = buildTeamsPostPrompt({
      post: data,
      postChain,
      userTextOverride: promptBody,
      senderName: userName,
      senderAccount: userAccount || body.uid || 'unknown',
      role: decision.role,
      dynamicSecrets
    })

    // In owner-dm mode, leave ZERO public footprint (no 👀 reaction in the channel)
    if (!ownerDmSilent) {
      await this.tuituiManager.setTeamsEmojiReaction(teamId, channelId, postId, '👀', false)
    }

    const channelLabel =
      [data.team_name?.trim(), data.channel_name?.trim()].filter(Boolean).join(' / ') ||
      binding?.label ||
      channelId

    const result = await this.botBridge.dispatchToBot({
      botName: targetBotName,
      kind: 'channel',
      targetId: channelId,
      teamId,
      parentPostId: threadRootPostId,
      chatName: channelLabel,
      messageId: postId,
      senderAccount: userAccount || body.uid || 'unknown',
      senderName: userName,
      senderRole: decision.role,
      unlistedGroup: decision.unlistedGroup,
      text: built.prompt
    })

    if (!result.ok) {
      if (!ownerDmSilent) {
        await this.tuituiManager.clearTeamsPendingEmoji(teamId, channelId, postId)
      }
      await this.sendErrorNotice({
        ownerDmSilent,
        senderAccount: userAccount,
        teamId,
        channelId,
        threadRootPostId,
        text: `❌ ${result.error ?? '转发到 Orca Bot 失败。'}`
      })
    }
  }

  private async resolveDefaultBotName(
    boundBotName: string | undefined,
    settings: PluginSettings
  ): Promise<string | null> {
    if (boundBotName?.trim()) {
      const route = await this.configStore.getBotRouteMeta(boundBotName)
      if (route?.enabled) return route.name
    }
    if (settings.defaultBotName.trim()) {
      const route = await this.configStore.getBotRouteMeta(settings.defaultBotName)
      if (route?.enabled) return route.name
    }
    const routes = await this.configStore.listBotRoutes()
    const enabled = routes.filter((r) => r.enabled)
    return enabled.length === 1 ? enabled[0].name : null
  }

  private async sendErrorNotice(opts: {
    ownerDmSilent: boolean
    senderAccount: string
    teamId: string
    channelId: string
    threadRootPostId: string
    text: string
  }): Promise<void> {
    if (opts.ownerDmSilent) {
      if (opts.senderAccount) {
        await this.tuituiManager
          .sendMarkdownOrAttachment({ accounts: [opts.senderAccount] }, opts.text)
          .catch(() => {})
      }
      return
    }
    const client = this.tuituiManager.getClient()
    if (client) {
      await client.teams
        .sendPost({
          teamId: opts.teamId,
          channelId: opts.channelId,
          parentId: opts.threadRootPostId,
          text: opts.text
        })
        .catch(() => {})
    }
  }

  private async fetchPostChainSafe(
    teamId: string,
    channelId: string,
    threadRootPostId: string
  ): Promise<TuituiPostChainItem[]> {
    const client = this.tuituiManager.getClient()
    if (!client) return []
    try {
      const chain = await client.teams.getPostChainForAgent(teamId, channelId, threadRootPostId)
      return Array.isArray(chain) ? chain : []
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.configStore.getCachedDynamicSecrets()
      )
      this.orca.log(`[teams] Graceful fallback: getPostChainForAgent failed: ${msg}`)
      return []
    }
  }

  private rememberHandledPost(postId: string): void {
    this.handledPostIds.add(postId)
    if (this.handledPostIds.size > MAX_RECENT_HANDLED_POSTS) {
      const first = this.handledPostIds.values().next().value
      if (first) this.handledPostIds.delete(first)
    }
  }
}
