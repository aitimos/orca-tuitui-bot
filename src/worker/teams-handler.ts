import crypto from 'node:crypto'
import type {
  TuituiApiResponse,
  TuituiEventBody,
  TuituiPostChainItem,
  TuituiTeamsPostData
} from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ActiveRunContext, ConversationBinding } from '../shared/types.js'
import { makeDeclineRateLimitKey, type AccessControl } from './access-control.js'
import type { OrcaBotBridge } from './bot-bridge.js'
import { makeBindingId, type ConfigStore } from './config-store.js'
import { buildTeamsPostPrompt } from './context-builder.js'
import { isSelfTuituiEvent, stripLeadingBotMention } from './helpers.js'
import { redactSecrets, truncateText } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

const MAX_RECENT_HANDLED_POSTS = 500

export interface TeamsPostHandlerOptions {
  orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  configStore: ConfigStore
  accessControl: AccessControl
  tuituiManager: TuituiManager
  botBridge: OrcaBotBridge
  onRunStarted?: (ctx: ActiveRunContext) => void | Promise<void>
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

function extractPostId(response: TuituiApiResponse | undefined | null): string | undefined {
  if (!response || typeof response !== 'object') return undefined
  const candidates: unknown[] = [
    response.post_id,
    response.id,
    response.msgid,
    typeof response.data === 'object' && response.data !== null
      ? (response.data as Record<string, unknown>).post_id
      : undefined,
    typeof response.data === 'object' && response.data !== null
      ? (response.data as Record<string, unknown>).id
      : undefined
  ]
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val)
    }
  }
  return undefined
}

export class TeamsPostHandler {
  private readonly orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  private readonly configStore: ConfigStore
  private readonly accessControl: AccessControl
  private readonly tuituiManager: TuituiManager
  private readonly botBridge: OrcaBotBridge
  private readonly onRunStarted?: (ctx: ActiveRunContext) => void | Promise<void>

  /** Tracks handled post IDs (and bot-created placeholder post IDs) to avoid duplicate/modify loops. */
  private readonly handledPostIds = new Set<string>()
  private readonly botOwnPostIds = new Set<string>()

  constructor(options: TeamsPostHandlerOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.accessControl = options.accessControl
    this.tuituiManager = options.tuituiManager
    this.botBridge = options.botBridge
    this.onRunStarted = options.onRunStarted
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

    // Ignore events originating from the bot itself or edits to our own placeholder posts
    if (this.isSelfEvent(body, postId)) {
      return
    }

    // Avoid double-triggering on teams_post_modify for already-handled posts
    if (body.event === 'teams_post_modify' && this.handledPostIds.has(postId)) {
      return
    }

    const binding = await this.configStore.findBindingByTarget('channel', channelId, teamId)
    if (!binding || binding.kind !== 'channel' || binding.autoReplyTeamsPost === false) {
      return
    }

    const threadRootPostId =
      data.is_reply && typeof data.parent_id === 'string' && data.parent_id.trim()
        ? data.parent_id.trim()
        : postId

    const existingThread = await this.configStore.findTeamsThread(threadRootPostId)
    const isTrackedThreadReply = Boolean(
      data.is_reply &&
        existingThread &&
        existingThread.channelId === channelId &&
        existingThread.teamId === teamId
    )

    // Only trigger on @bot mention OR a reply inside an already-tracked bot thread
    if (!data.at_me && !isTrackedThreadReply) {
      return
    }

    const settings = await this.configStore.getSettings()
    const conversationKey = makeBindingId('channel', channelId, teamId)
    const userAccount = (body.user_account ?? '').trim()
    const userName = (body.user_name ?? '').trim() || userAccount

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
            : `Denied unauthorized Teams post (${decision.reason ?? 'denied'})`
        })
        .catch(() => {})

      if (!decision.rateLimited) {
        const rateKey = makeDeclineRateLimitKey(conversationKey, userAccount || body.uid || 'unknown')
        if (this.accessControl.shouldSendUnauthorizedDecline(rateKey)) {
          const client = this.tuituiManager.getClient()
          if (client) {
            await client.teams
              .sendPost({
                teamId,
                channelId,
                parentId: threadRootPostId,
                text: '您好，当前账号或频道暂无权限触发 Orca Bot，请联系管理员将您的账号或该 Teams 频道加入白名单。'
              })
              .catch(() => {})
          }
        }
      }
      return
    }

    this.rememberHandledPost(postId)

    const botProfile = this.tuituiManager.getBotProfile()
    const cleanedText = stripLeadingBotMention(
      data.content || data.rich_text || '',
      [body.bot_name, botProfile?.name, botProfile?.nickname],
      Boolean(data.at_me)
    )

    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const postChain = await this.fetchPostChainSafe(teamId, channelId, threadRootPostId)

    const built = buildTeamsPostPrompt({
      post: data,
      postChain,
      userTextOverride: cleanedText,
      senderName: userName,
      senderAccount: userAccount || body.uid || 'unknown',
      role: decision.role,
      dynamicSecrets
    })

    if (binding.mode === 'orca-bot') {
      await this.handleOrcaBotChannelPost({
        binding,
        teamId,
        channelId,
        postId,
        threadRootPostId,
        channelName: data.channel_name || binding.label,
        senderAccount: userAccount || body.uid || 'unknown',
        senderName: userName,
        senderRole: decision.role,
        prompt: built.prompt
      })
      return
    }

    await this.handleWorkspaceChannelPost({
      binding,
      existingThread,
      teamId,
      channelId,
      postId,
      threadRootPostId,
      senderAccount: userAccount || body.uid || 'unknown',
      defaultAgent: binding.defaultAgent || settings.defaultAgent,
      prompt: built.prompt,
      dynamicSecrets
    })
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async handleOrcaBotChannelPost(opts: {
    binding: ConversationBinding
    teamId: string
    channelId: string
    postId: string
    threadRootPostId: string
    channelName: string
    senderAccount: string
    senderName: string
    senderRole: 'admin' | 'operator' | 'denied'
    prompt: string
  }): Promise<void> {
    const client = this.tuituiManager.getClient()
    if (!opts.binding.botName) {
      if (client) {
        await client.teams
          .sendPost({
            teamId: opts.teamId,
            channelId: opts.channelId,
            parentId: opts.threadRootPostId,
            text: '❌ 当前频道绑定为 `orca-bot` 模式，但尚未指定 Bot 名称，请在 Orca 面板中完善绑定配置。'
          })
          .catch(() => {})
      }
      return
    }

    await this.tuituiManager.setTeamsEmojiReaction(
      opts.teamId,
      opts.channelId,
      opts.postId,
      '👀',
      false
    )

    const result = await this.botBridge.dispatchToBot({
      botName: opts.binding.botName,
      kind: 'channel',
      targetId: opts.channelId,
      teamId: opts.teamId,
      parentPostId: opts.threadRootPostId,
      chatName: opts.channelName,
      messageId: opts.postId,
      senderAccount: opts.senderAccount,
      senderName: opts.senderName,
      senderRole: opts.senderRole,
      text: opts.prompt
    })

    if (!result.ok) {
      await this.tuituiManager.clearTeamsPendingEmoji(opts.teamId, opts.channelId, opts.postId)
      if (client) {
        await client.teams
          .sendPost({
            teamId: opts.teamId,
            channelId: opts.channelId,
            parentId: opts.threadRootPostId,
            text: `❌ ${result.error ?? '转发到 Orca Bot 失败。'}`
          })
          .catch(() => {})
      }
    }
  }

  private async handleWorkspaceChannelPost(opts: {
    binding: ConversationBinding
    existingThread: Awaited<ReturnType<ConfigStore['findTeamsThread']>>
    teamId: string
    channelId: string
    postId: string
    threadRootPostId: string
    senderAccount: string
    defaultAgent: string
    prompt: string
    dynamicSecrets: readonly string[]
  }): Promise<void> {
    const client = this.tuituiManager.getClient()
    const workspaceId = opts.binding.workspaceId
    if (!workspaceId) {
      if (client) {
        await client.teams
          .sendPost({
            teamId: opts.teamId,
            channelId: opts.channelId,
            parentId: opts.threadRootPostId,
            text: '❌ 当前频道绑定未指定有效的 Orca 工作区，请在 Orca 面板中重新配置。'
          })
          .catch(() => {})
      }
      return
    }

    await this.tuituiManager.setTeamsEmojiReaction(
      opts.teamId,
      opts.channelId,
      opts.postId,
      '👀',
      false
    )

    // 1. Check if an existing thread binding still has a live terminal
    if (
      opts.existingThread &&
      opts.existingThread.teamId === opts.teamId &&
      opts.existingThread.channelId === opts.channelId &&
      (await this.isTerminalAlive(opts.existingThread.workspaceId, opts.existingThread.terminalId))
    ) {
      try {
        await this.orca.host.call('terminal.sendText', {
          terminalId: opts.existingThread.terminalId,
          text: opts.prompt,
          enter: true
        })

        let replyPostId = opts.existingThread.replyPostId
        if (client) {
          const placeholderResp = await client.teams
            .sendPost({
              teamId: opts.teamId,
              channelId: opts.channelId,
              parentId: opts.threadRootPostId,
              text: `⏳ 已将回复发送至关联终端 (\`${opts.existingThread.terminalId.slice(0, 8)}\`)，Agent 正在处理...`
            })
            .catch(() => undefined)
          const createdId = extractPostId(placeholderResp)
          if (createdId) {
            replyPostId = createdId
            this.rememberBotOwnPost(createdId)
          }
        }

        await this.configStore.upsertTeamsThread({
          postId: opts.threadRootPostId,
          teamId: opts.teamId,
          channelId: opts.channelId,
          bindingId: opts.binding.id,
          workspaceId: opts.existingThread.workspaceId,
          terminalId: opts.existingThread.terminalId,
          ...(replyPostId ? { replyPostId } : {}),
          ...(opts.existingThread.agent ? { agent: opts.existingThread.agent } : {}),
          updatedAt: Date.now()
        })

        const runCtx: ActiveRunContext = {
          runId: `run_${crypto.randomUUID().replace(/-/g, '')}`,
          sessionKey: `teams:${opts.teamId}:${opts.channelId}:${opts.threadRootPostId}`,
          terminalId: opts.existingThread.terminalId,
          workspaceId: opts.existingThread.workspaceId,
          bindingId: opts.binding.id,
          conversationKind: 'channel',
          targetId: opts.channelId,
          teamId: opts.teamId,
          ...(opts.postId !== opts.threadRootPostId ? { parentPostId: opts.threadRootPostId } : {}),
          sourceMessageId: opts.postId,
          ...(replyPostId ? { replyPostId } : {}),
          ...(opts.existingThread.agent ? { agent: opts.existingThread.agent } : {}),
          senderAccount: opts.senderAccount,
          startedAt: Date.now(),
          stepCount: 0
        }
        await this.onRunStarted?.(runCtx)

        await this.configStore
          .appendAuditLog({
            level: 'info',
            category: 'teams',
            actor: opts.senderAccount,
            conversationId: opts.binding.id,
            workspaceId: opts.existingThread.workspaceId,
            terminalId: opts.existingThread.terminalId,
            message: `Routed Teams thread reply (${opts.postId}) to existing terminal`
          })
          .catch(() => {})
        return
      } catch (err) {
        const safeErr = truncateText(
          redactSecrets(err instanceof Error ? err.message : String(err), opts.dynamicSecrets),
          300,
          'head'
        ).text
        this.orca.log(
          `[teams] Failed sending to existing thread terminal ${opts.existingThread.terminalId}, launching new agent: ${safeErr}`
        )
      }
    }

    // 2. New thread (or previous terminal closed): post placeholder reply and launch a new Agent
    const workspaceLabel = opts.binding.workspaceName || workspaceId
    let placeholderPostId: string | undefined
    if (client) {
      try {
        const placeholderResp = await client.teams.sendPost({
          teamId: opts.teamId,
          channelId: opts.channelId,
          parentId: opts.threadRootPostId,
          text: `🤖 正在工作区 **${workspaceLabel}** 启动 \`${opts.defaultAgent}\` 处理本帖，请稍候...`
        })
        placeholderPostId = extractPostId(placeholderResp)
        if (placeholderPostId) {
          this.rememberBotOwnPost(placeholderPostId)
        }
      } catch (err) {
        const safeErr = redactSecrets(
          err instanceof Error ? err.message : String(err),
          opts.dynamicSecrets
        )
        this.orca.log(`[teams] Failed to post placeholder reply: ${safeErr}`)
      }
    }

    let launchedTerminalId: string
    try {
      const launched = await this.orca.host.call('agent.launch', {
        workspaceId,
        agent: opts.defaultAgent,
        prompt: opts.prompt
      })
      launchedTerminalId = launched.terminalId
    } catch (err) {
      const safeErr = truncateText(
        redactSecrets(err instanceof Error ? err.message : String(err), opts.dynamicSecrets),
        300,
        'head'
      ).text
      await this.tuituiManager.clearTeamsPendingEmoji(opts.teamId, opts.channelId, opts.postId)
      if (client) {
        const failureText = `❌ 在工作区 **${workspaceLabel}** 启动 \`${opts.defaultAgent}\` 失败：${safeErr}`
        if (placeholderPostId) {
          await client.teams
            .editPost({
              teamId: opts.teamId,
              channelId: opts.channelId,
              postId: placeholderPostId,
              text: failureText
            })
            .catch(() => {})
        } else {
          await client.teams
            .sendPost({
              teamId: opts.teamId,
              channelId: opts.channelId,
              parentId: opts.threadRootPostId,
              text: failureText
            })
            .catch(() => {})
        }
      }
      await this.configStore
        .appendAuditLog({
          level: 'error',
          category: 'teams',
          actor: opts.senderAccount,
          conversationId: opts.binding.id,
          workspaceId,
          message: `Failed to launch agent for Teams post ${opts.postId}`,
          detail: safeErr
        })
        .catch(() => {})
      return
    }

    await this.configStore.upsertTeamsThread({
      postId: opts.threadRootPostId,
      teamId: opts.teamId,
      channelId: opts.channelId,
      bindingId: opts.binding.id,
      workspaceId,
      terminalId: launchedTerminalId,
      ...(placeholderPostId ? { replyPostId: placeholderPostId } : {}),
      agent: opts.defaultAgent,
      updatedAt: Date.now()
    })

    await this.configStore.updateBindingActiveTerminal(opts.binding.id, launchedTerminalId)

    const runCtx: ActiveRunContext = {
      runId: `run_${crypto.randomUUID().replace(/-/g, '')}`,
      sessionKey: `teams:${opts.teamId}:${opts.channelId}:${opts.threadRootPostId}`,
      terminalId: launchedTerminalId,
      workspaceId,
      bindingId: opts.binding.id,
      conversationKind: 'channel',
      targetId: opts.channelId,
      teamId: opts.teamId,
      ...(opts.postId !== opts.threadRootPostId ? { parentPostId: opts.threadRootPostId } : {}),
      sourceMessageId: opts.postId,
      ...(placeholderPostId ? { replyPostId: placeholderPostId } : {}),
      agent: opts.defaultAgent,
      senderAccount: opts.senderAccount,
      startedAt: Date.now(),
      stepCount: 0
    }
    await this.onRunStarted?.(runCtx)

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'teams',
        actor: opts.senderAccount,
        conversationId: opts.binding.id,
        workspaceId,
        terminalId: launchedTerminalId,
        message: `Launched ${opts.defaultAgent} for Teams thread ${opts.threadRootPostId}`
      })
      .catch(() => {})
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

  private async isTerminalAlive(workspaceId: string, terminalId: string): Promise<boolean> {
    if (!workspaceId || !terminalId) return false
    try {
      const { terminals } = await this.orca.host.call('terminal.list', { workspaceId })
      return terminals.some((t) => t.id === terminalId)
    } catch {
      return false
    }
  }

  private isSelfEvent(body: TuituiEventBody, postId: string): boolean {
    if (this.botOwnPostIds.has(postId)) {
      return true
    }
    return isSelfTuituiEvent(body, this.tuituiManager.getBotProfile())
  }

  private rememberHandledPost(postId: string): void {
    this.handledPostIds.add(postId)
    if (this.handledPostIds.size > MAX_RECENT_HANDLED_POSTS) {
      const first = this.handledPostIds.values().next().value
      if (first) this.handledPostIds.delete(first)
    }
  }

  private rememberBotOwnPost(postId: string): void {
    this.botOwnPostIds.add(postId)
    this.handledPostIds.add(postId)
    if (this.botOwnPostIds.size > MAX_RECENT_HANDLED_POSTS) {
      const first = this.botOwnPostIds.values().next().value
      if (first) this.botOwnPostIds.delete(first)
    }
  }
}
