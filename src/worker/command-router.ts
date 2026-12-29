import type {
  ToTarget,
  TuituiEventBody,
  TuituiInteractiveCallbackMessage,
  TuituiMessageData
} from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AccessRole, PluginSettings } from '../shared/types.js'
import {
  makeDeclineRateLimitKey,
  parseAccessList,
  type AccessControl,
  type PairingManager
} from './access-control.js'
import type { OrcaBotBridge } from './bot-bridge.js'
import { buildBotListCard, buildLockedCard, extractCallbackAction } from './cards.js'
import { makeBindingId, type ConfigStore } from './config-store.js'
import { buildMessagePrompt, type RecentHistoryItem } from './context-builder.js'
import { isSelfTuituiEvent, stripLeadingBotMention } from './helpers.js'
import { redactSecrets, truncateText } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

interface MessageContext {
  kind: 'direct' | 'group'
  targetId: string
  toTarget: ToTarget
  /** Where replies/errors go: Owner DM when `ownerDmSilent` is true, else `toTarget`. */
  replyTarget: ToTarget
  ownerDmSilent: boolean
  unlistedGroup: boolean
  conversationKey: string
  conversationLabel: string
  messageId?: string
  senderAccount: string
  senderName: string
  role: AccessRole
  data: TuituiMessageData
  cleanedText: string
  settings: PluginSettings
  dynamicSecrets: string[]
}

export interface CommandRouterOptions {
  orca: Pick<OrcaWorkerApi, 'settings' | 'log'>
  configStore: ConfigStore
  accessControl: AccessControl
  pairingManager: PairingManager
  tuituiManager: TuituiManager
  botBridge: OrcaBotBridge
  onStateChanged?: () => void | Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseFirstToken(text: string): { token: string; rest: string } {
  const trimmed = text.trim()
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/)
  if (!match) return { token: '', rest: '' }
  return {
    token: match[1] ?? '',
    rest: (match[2] ?? '').trim()
  }
}

function formatError(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message || err.name : String(err)
  return truncateText(redactSecrets(raw, secrets), 300, 'head').text
}

export class CommandRouter {
  private readonly orca: Pick<OrcaWorkerApi, 'settings' | 'log'>
  private readonly configStore: ConfigStore
  private readonly accessControl: AccessControl
  private readonly pairingManager: PairingManager
  private readonly tuituiManager: TuituiManager
  private readonly botBridge: OrcaBotBridge
  private readonly onStateChanged?: () => void | Promise<void>

  constructor(options: CommandRouterOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.accessControl = options.accessControl
    this.pairingManager = options.pairingManager
    this.tuituiManager = options.tuituiManager
    this.botBridge = options.botBridge
    this.onStateChanged = options.onStateChanged
  }

  async handleEvent(body: TuituiEventBody): Promise<void> {
    if (body.event === 'single_chat') {
      await this.handleChatMessage('direct', body)
      return
    }
    if (body.event === 'group_chat') {
      await this.handleChatMessage('group', body)
      return
    }
    if (body.event === 'interactive_action') {
      await this.handleInteractiveAction(body)
    }
  }

  dispose(): void {
    // Stateless router; no in-memory timers to clear
  }

  // ---------------------------------------------------------------------------
  // Inbound Chat Handling (`single_chat` / `group_chat`)
  // ---------------------------------------------------------------------------

  async handleChatMessage(kind: 'direct' | 'group', body: TuituiEventBody): Promise<void> {
    const rawData = isRecord(body.data)
      ? (body.data as TuituiMessageData)
      : ({ msg_type: 'text' } as TuituiMessageData)
    const senderAccount = (body.user_account ?? '').trim()
    const senderName = (body.user_name ?? '').trim() || senderAccount
    const groupId = (body.group_id ?? rawData.group_id ?? '').trim()
    const messageId =
      typeof rawData.msgid === 'string' && rawData.msgid.trim() ? rawData.msgid.trim() : undefined

    if (isSelfTuituiEvent(body, this.tuituiManager.getBotProfile())) {
      return
    }

    if (kind === 'group') {
      if (!groupId) return
      if (rawData.at_me !== true) {
        return
      }
    } else if (!senderAccount) {
      return
    }

    const targetId = kind === 'direct' ? senderAccount : groupId
    const toTarget: ToTarget = kind === 'direct' ? { accounts: [senderAccount] } : { groupId }
    const conversationKey = makeBindingId(kind, targetId)
    const groupName = (body.group_name ?? rawData.group_name ?? '').trim()
    const conversationLabel =
      kind === 'group' ? groupName || groupId : senderName || senderAccount

    const botProfile = this.tuituiManager.getBotProfile()
    const rawText = typeof rawData.text === 'string' ? rawData.text : ''
    const cleanedText = stripLeadingBotMention(
      rawText,
      [body.bot_name, botProfile?.name, botProfile?.nickname],
      Boolean(rawData.at_me),
      rawData.at
    )

    // 1. Special `/pair <code>` flow (DM only, executes BEFORE normal RBAC deny)
    if (kind === 'direct') {
      const pairMatch = cleanedText.match(/^\/pair(?:\s+(\S+))?\s*$/i)
      if (pairMatch) {
        await this.handlePairCommand({
          codeArg: pairMatch[1],
          senderAccount,
          senderName,
          toTarget,
          messageId,
          conversationKey
        })
        return
      }
    }

    const settings = await this.configStore.getSettings()

    // 2. Discover non-allowlisted groups on @bot (metadata only, 60s dedupe)
    if (kind === 'group') {
      const isAllowlisted = this.accessControl.isGroupOrChannelAllowlisted(
        'group',
        groupId,
        undefined,
        settings
      )
      if (!isAllowlisted) {
        const isAdmin = parseAccessList(settings.adminAccounts).some(
          (a) => a.toLowerCase() === senderAccount.toLowerCase()
        )
        await this.configStore
          .recordDiscoveredTarget({
            kind: 'group',
            targetId: groupId,
            name: groupName || undefined,
            adminMentioned: isAdmin
          })
          .catch(() => {})
        void this.onStateChanged?.()
      }
    }

    // 3. RBAC + Bot-loop circuit breaker
    const decision = this.accessControl.evaluate(
      {
        kind,
        userAccount: senderAccount,
        groupId: kind === 'group' ? groupId : undefined,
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
          actor: senderAccount || body.uid,
          conversationId: conversationKey,
          message: decision.rateLimited
            ? 'Blocked message due to 6-turn bot-to-bot loop circuit breaker'
            : `Denied unauthorized ${kind} message (${decision.reason ?? 'denied'})`
        })
        .catch(() => {})

      // In DMs, send a rate-limited polite hint; in groups, stay silent to avoid spam
      if (kind === 'direct' && !decision.rateLimited) {
        const declineKey = makeDeclineRateLimitKey(
          conversationKey,
          senderAccount || body.uid || 'unknown'
        )
        if (this.accessControl.shouldSendUnauthorizedDecline(declineKey)) {
          await this.sendPlainText(
            toTarget,
            '您好，当前账号暂无权限操作 Orca Bot。请联系管理员添加白名单，或由管理员在 Orca 面板生成配对码后私聊发送 /pair <6位配对码>。',
            messageId
          )
        }
      }
      return
    }

    // Opportunistically refresh cached user & group display names for authorized senders
    if (
      (senderAccount && senderName && senderName !== senderAccount) ||
      (kind === 'group' && groupId && groupName)
    ) {
      void this.configStore
        .rememberDirectoryNames({
          ...(senderAccount && senderName && senderName !== senderAccount
            ? { users: { [senderAccount]: senderName } }
            : {}),
          ...(kind === 'group' && groupId && groupName ? { groups: { [groupId]: groupName } } : {})
        })
        .catch(() => {})
    }

    const ownerDmSilent =
      kind === 'group' && decision.role === 'admin' && settings.groupReplyMode === 'owner-dm'
    const replyTarget: ToTarget = ownerDmSilent ? { accounts: [senderAccount] } : toTarget

    // 4. Emoji State Machine: mark inbound message with 👀 (skip in public group when owner-dm)
    if (messageId && !ownerDmSilent) {
      await this.tuituiManager.setEmojiReaction(toTarget, messageId, '👀', false)
    }

    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const ctx: MessageContext = {
      kind,
      targetId,
      toTarget,
      replyTarget,
      ownerDmSilent,
      unlistedGroup: Boolean(decision.unlistedGroup),
      conversationKey,
      conversationLabel,
      messageId,
      senderAccount,
      senderName,
      role: decision.role,
      data: rawData,
      cleanedText,
      settings,
      dynamicSecrets
    }

    try {
      // Non-owner read-only group members NEVER run slash commands or switch Bots
      if (ctx.role === 'group_member') {
        if (!ctx.cleanedText.trim()) {
          if (!ownerDmSilent) {
            await this.tuituiManager.clearImPendingEmoji(toTarget, messageId)
          }
          return
        }
        const keepPending = await this.routeGroupMemberMessage(ctx)
        if (!keepPending && !ownerDmSilent) {
          await this.tuituiManager.markImMessageDone(toTarget, messageId)
        }
        return
      }

      if (cleanedText.startsWith('/')) {
        const keepPendingEmoji = await this.dispatchSlashCommand(ctx)
        if (!keepPendingEmoji && !ownerDmSilent) {
          await this.tuituiManager.markImMessageDone(toTarget, messageId)
        }
        return
      }

      const keepPendingEmoji = await this.routeNonSlashMessage(ctx)
      if (!keepPendingEmoji && !ownerDmSilent) {
        await this.tuituiManager.markImMessageDone(toTarget, messageId)
      }
    } catch (err) {
      if (!ownerDmSilent) {
        await this.tuituiManager.clearImPendingEmoji(toTarget, messageId)
      }
      const safeErr = formatError(err, dynamicSecrets)
      this.orca.log(`[router] Unhandled error processing message: ${safeErr}`)
      await this.configStore
        .appendAuditLog({
          level: 'error',
          category: 'command',
          actor: senderAccount,
          conversationId: conversationKey,
          message: 'Error handling inbound message',
          detail: safeErr
        })
        .catch(() => {})
      await this.sendReply(
        replyTarget,
        `❌ 处理请求时出错：${safeErr}`,
        ownerDmSilent ? undefined : messageId
      )
    }
  }

  // ---------------------------------------------------------------------------
  // Special `/pair <code>` Flow
  // ---------------------------------------------------------------------------

  private async handlePairCommand(opts: {
    codeArg?: string
    senderAccount: string
    senderName?: string
    toTarget: ToTarget
    messageId?: string
    conversationKey: string
  }): Promise<void> {
    const code = (opts.codeArg ?? '').trim()
    if (!/^\d{6}$/.test(code)) {
      await this.sendReply(
        opts.toTarget,
        '用法：`/pair <6位数字配对码>`（请在 Orca 侧边栏 Tuitui Bot 面板生成配对码后私聊发送）',
        opts.messageId
      )
      return
    }

    const ok = this.pairingManager.consumeCode(code)
    if (!ok) {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'auth',
          actor: opts.senderAccount,
          conversationId: opts.conversationKey,
          message: 'Failed /pair attempt (invalid, expired, or locked code)'
        })
        .catch(() => {})
      await this.sendReply(
        opts.toTarget,
        '❌ 配对码无效、已过期或尝试次数过多，请在 Orca 面板重新生成 6 位配对码。',
        opts.messageId
      )
      return
    }

    const settings = await this.configStore.getSettings()
    const currentAdmins = parseAccessList(settings.adminAccounts)
    const exists = currentAdmins.some((a) => a.toLowerCase() === opts.senderAccount.toLowerCase())
    const nextAdmins = exists ? currentAdmins : [...currentAdmins, opts.senderAccount]
    const nextValue = nextAdmins.join(', ')

    await this.orca.settings.set('adminAccounts', nextValue)
    if (opts.senderName && opts.senderName !== opts.senderAccount) {
      await this.configStore
        .rememberDirectoryNames({ users: { [opts.senderAccount]: opts.senderName } })
        .catch(() => {})
    }
    this.accessControl.updateSettings({
      ...settings,
      adminAccounts: nextValue
    })

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'auth',
        actor: opts.senderAccount,
        conversationId: opts.conversationKey,
        message: `Admin role claimed via /pair by ${opts.senderAccount}`
      })
      .catch(() => {})

    await this.sendReply(
      opts.toTarget,
      `✅ 配对成功！账号 \`${opts.senderAccount}\` 已加入 Orca Admin 列表。发送 \`/help\` 查看可用命令。`,
      opts.messageId
    )
    if (opts.messageId) {
      await this.tuituiManager.setEmojiReaction(opts.toTarget, opts.messageId, '✅', false)
    }
    await this.onStateChanged?.()
  }

  // ---------------------------------------------------------------------------
  // Slash Commands (returns `true` if async Bot run keeps `👀` pending)
  // ---------------------------------------------------------------------------

  private async dispatchSlashCommand(ctx: MessageContext): Promise<boolean> {
    const { token, rest } = parseFirstToken(ctx.cleanedText)
    const cmdRaw = token.slice(1)
    const cmd = cmdRaw.toLowerCase()

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'command',
        actor: ctx.senderAccount,
        conversationId: ctx.conversationKey,
        message: `Executed /${cmdRaw}`
      })
      .catch(() => {})

    switch (cmd) {
      case 'help':
        await this.cmdHelp(ctx)
        return false
      case 'status':
        await this.cmdStatus(ctx)
        return false
      case 'bots':
        await this.cmdBots(ctx)
        return false
      case 'bind':
      case 'bind-bot':
        await this.cmdBindBot(ctx, rest)
        return false
      case 'unbind':
        await this.cmdUnbind(ctx)
        return false
      case 'pair':
        await this.sendReply(
          ctx.replyTarget,
          '⚠️ `/pair` 仅支持在私聊中使用，请直接私聊机器人发送 `/pair <6位配对码>`。',
          ctx.ownerDmSilent ? undefined : ctx.messageId
        )
        return false
      default: {
        // Check if `/<BotName> <prompt>` matches an enabled Orca Bot route
        const botRoute = await this.configStore.getBotRouteMeta(cmdRaw)
        if (botRoute && botRoute.enabled) {
          return this.dispatchPromptToBot(ctx, botRoute.name, rest)
        }
        await this.sendReply(
          ctx.replyTarget,
          `未识别的命令或 Bot 路由 \`/${cmdRaw}\`。发送 \`/help\` 或 \`/bots\` 查看可用列表。`,
          ctx.ownerDmSilent ? undefined : ctx.messageId
        )
        return false
      }
    }
  }

  private async cmdHelp(ctx: MessageContext): Promise<void> {
    const [binding, botRoutes] = await Promise.all([
      this.configStore.findBindingByTarget(ctx.kind, ctx.targetId),
      this.configStore.listBotRoutes()
    ])
    const isAdmin = this.accessControl.canPerform(ctx.role, 'admin')

    const bindingSummary = binding
      ? `Orca Bot → **${binding.botName}**`
      : ctx.settings.defaultBotName
        ? `未单独绑定（将使用默认 Bot：**${ctx.settings.defaultBotName}**）`
        : '未绑定（管理员可使用 `/bind-bot <Bot名>` 绑定或在面板设置默认 Bot）'

    const lines: string[] = [
      '### 🤖 Orca Tuitui Bot Bridge 帮助',
      `- **当前权限**: \`${ctx.role}\``,
      `- **当前路由**: ${bindingSummary}`,
      `- **群聊回复模式**: \`${ctx.settings.groupReplyMode}\``,
      '',
      '**常用命令:**',
      '- `/help` — 查看帮助与当前路由',
      '- `/status` — 查看桥接状态、活跃请求与路由配置',
      '- `/bots` — 列出已配置的 Orca Bot 路由并发送绑定卡片',
      '- `/<BotName> <消息>` — 临时指定某个 Orca Bot 处理本条消息'
    ]

    if (isAdmin) {
      lines.push(
        '',
        '**管理员命令 (Admin):**',
        '- `/bind-bot <botName>` — 将当前会话绑定到指定 Orca Bot',
        '- `/unbind` — 解除当前会话绑定'
      )
    }

    const enabledBots = botRoutes.filter((r) => r.enabled)
    if (enabledBots.length > 0) {
      lines.push(
        '',
        '**可用 Orca Bot 路由:**',
        ...enabledBots.map(
          (r) => `- \`/${r.name} <消息>\`${r.description ? ` — ${r.description}` : ''}`
        )
      )
    }

    await this.sendReply(ctx.replyTarget, lines.join('\n'), ctx.ownerDmSilent ? undefined : ctx.messageId)
  }

  private async cmdStatus(ctx: MessageContext): Promise<void> {
    const [binding, botRoutes] = await Promise.all([
      this.configStore.findBindingByTarget(ctx.kind, ctx.targetId),
      this.configStore.listBotRoutes()
    ])

    const enabledCount = botRoutes.filter((r) => r.enabled).length
    const lines: string[] = [
      '### 📊 Orca Tuitui Bot Bridge 状态',
      `- **连接状态**: \`${this.tuituiManager.getStatus()}\``,
      `- **默认 Bot**: ${ctx.settings.defaultBotName ? `**${ctx.settings.defaultBotName}**` : '_未设置_'}`,
      `- **当前会话绑定**: ${binding ? `**${binding.botName}**` : '_未单独绑定_'}`,
      `- **群聊回复模式**: \`${ctx.settings.groupReplyMode}\``,
      `- **进行中请求**: ${this.botBridge.getPendingCount()} 个`,
      `- **已启用 Bot 路由**: ${enabledCount} / ${botRoutes.length} 条`
    ]

    await this.sendReply(ctx.replyTarget, lines.join('\n'), ctx.ownerDmSilent ? undefined : ctx.messageId)
  }

  private async cmdBots(ctx: MessageContext): Promise<void> {
    const [binding, routes] = await Promise.all([
      ctx.unlistedGroup
        ? Promise.resolve(undefined)
        : this.configStore.findBindingByTarget(ctx.kind, ctx.targetId),
      this.configStore.listBotRoutes()
    ])
    const card = buildBotListCard(routes, binding?.botName, ctx.settings.defaultBotName, {
      allowBindActions: !ctx.unlistedGroup
    })
    await this.tuituiManager.sendInteractive(ctx.replyTarget, card)
  }

  private async cmdBindBot(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(
        ctx.replyTarget,
        '❌ 仅管理员 (Admin) 可执行 `/bind-bot` 命令。',
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }
    if (ctx.unlistedGroup) {
      await this.sendReply(
        ctx.replyTarget,
        '❌ 非白名单群聊不支持直接绑定，请先在 Orca 面板的「发现的群」里将其加入白名单。',
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }

    const botName = arg.trim()
    if (!botName) {
      const routes = await this.configStore.listBotRoutes()
      const hint =
        routes.length > 0
          ? `\n可用 Bot：${routes.map((r) => `\`${r.name}\`${r.enabled ? '' : '(已禁用)'}`).join('、')}`
          : '\n当前未配置任何 Orca Bot 路由，请先在 Orca 面板中添加。'
      await this.sendReply(
        ctx.replyTarget,
        `用法：\`/bind-bot <botName>\`${hint}`,
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }

    const route = await this.configStore.getBotRouteMeta(botName)
    if (!route) {
      await this.sendReply(
        ctx.replyTarget,
        `❌ 未找到名为 "${botName}" 的 Orca Bot 路由，请先在 Orca 面板中配置。`,
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }

    await this.configStore.upsertBinding({
      kind: ctx.kind,
      targetId: ctx.targetId,
      label: ctx.conversationLabel,
      botName: route.name
    })

    const warn = route.enabled ? '' : '\n⚠️ 注意：该 Bot 路由当前处于禁用状态，请在 Orca 面板中启用。'
    await this.sendReply(
      ctx.replyTarget,
      `✅ 已将当前会话绑定到 Orca Bot **${route.name}**。${warn}`,
      ctx.ownerDmSilent ? undefined : ctx.messageId
    )
    await this.onStateChanged?.()
  }

  private async cmdUnbind(ctx: MessageContext): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(
        ctx.replyTarget,
        '❌ 仅管理员 (Admin) 可执行 `/unbind` 命令。',
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }

    const existing = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!existing) {
      await this.sendReply(
        ctx.replyTarget,
        '当前会话尚未绑定任何 Orca Bot。',
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return
    }

    await this.configStore.removeBinding(existing.id)
    await this.sendReply(
      ctx.replyTarget,
      `✅ 已解除当前会话与 **${existing.botName}** 的绑定。`,
      ctx.ownerDmSilent ? undefined : ctx.messageId
    )
    await this.onStateChanged?.()
  }

  // ---------------------------------------------------------------------------
  // Message Forwarding to Orca Bot Bridge
  // ---------------------------------------------------------------------------

  private async routeGroupMemberMessage(ctx: MessageContext): Promise<boolean> {
    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    const botName = await this.configStore.resolveDefaultBotName(binding?.botName, ctx.settings)
    if (!botName) {
      return false
    }
    return this.dispatchPromptToBot(ctx, botName, ctx.cleanedText)
  }

  private async routeNonSlashMessage(ctx: MessageContext): Promise<boolean> {
    const binding = ctx.unlistedGroup
      ? undefined
      : await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    const botName = await this.configStore.resolveDefaultBotName(binding?.botName, ctx.settings)

    if (!botName) {
      await this.sendReply(
        ctx.replyTarget,
        '尚未配置默认 Orca Bot 或绑定当前会话。请在 Orca 右侧 Tuitui Bot 面板添加 Bot 路由，或使用 `/bots` / `/bind-bot <Bot名>`。',
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return false
    }

    return this.dispatchPromptToBot(ctx, botName, ctx.cleanedText)
  }

  private async dispatchPromptToBot(
    ctx: MessageContext,
    botName: string,
    promptBody: string
  ): Promise<boolean> {
    const recentGroupMessages =
      ctx.kind === 'group' && ctx.settings.recentGroupContextLimit > 0 && !ctx.unlistedGroup
        ? await this.fetchRecentGroupHistorySafe(ctx.toTarget, ctx.settings.recentGroupContextLimit)
        : undefined

    const built = buildMessagePrompt({
      data: ctx.data,
      userTextOverride: promptBody,
      senderName: ctx.senderName,
      senderAccount: ctx.senderAccount,
      role: ctx.role,
      conversationKind: ctx.kind,
      conversationLabel: ctx.conversationLabel,
      recentGroupMessages,
      dynamicSecrets: ctx.dynamicSecrets
    })

    const res = await this.botBridge.dispatchToBot({
      botName,
      kind: ctx.kind,
      targetId: ctx.targetId,
      chatName: ctx.conversationLabel,
      messageId: ctx.messageId,
      senderAccount: ctx.senderAccount,
      senderName: ctx.senderName,
      senderRole: ctx.role,
      unlistedGroup: ctx.unlistedGroup,
      text: built.prompt
    })

    if (!res.ok) {
      await this.sendReply(
        ctx.replyTarget,
        `❌ ${res.error ?? '转发到 Orca Bot 失败。'}`,
        ctx.ownerDmSilent ? undefined : ctx.messageId
      )
      return false
    }

    // Keep 👀 pending until tuitui_bridge_complete / fail / timeout flips it
    return true
  }

  // ---------------------------------------------------------------------------
  // Interactive Card Callback (`interactive_action`)
  // ---------------------------------------------------------------------------

  private async handleInteractiveAction(body: TuituiEventBody): Promise<void> {
    if (!isRecord(body.data)) return
    const callback = body.data as unknown as TuituiInteractiveCallbackMessage
    const { payload } = extractCallbackAction(callback)
    if (!payload) return

    const rawRecord = body.data as Record<string, unknown>
    const senderFromBody = (body.user_account ?? '').trim()
    const senderFromUser = isRecord(rawRecord.user) && typeof rawRecord.user.account === 'string'
      ? rawRecord.user.account.trim()
      : ''
    const senderFromSender =
      isRecord(rawRecord.sender) && typeof rawRecord.sender.account === 'string'
        ? rawRecord.sender.account.trim()
        : ''
    const senderAccount = senderFromBody || senderFromUser || senderFromSender
    const senderName = (body.user_name ?? '').trim() || senderAccount

    const groupId = (body.group_id ?? (typeof rawRecord.group_id === 'string' ? rawRecord.group_id : '')).trim()
    const kind: 'direct' | 'group' = groupId ? 'group' : 'direct'
    const targetId = kind === 'group' ? groupId : senderAccount
    const toTarget: ToTarget | undefined =
      kind === 'group'
        ? groupId
          ? { groupId }
          : undefined
        : senderAccount
          ? { accounts: [senderAccount] }
          : undefined
    const cardMsgId =
      typeof callback.msgid === 'string' && callback.msgid.trim()
        ? callback.msgid.trim()
        : undefined
    const conversationKey = makeBindingId(kind, targetId || 'unknown')

    const settings = await this.configStore.getSettings()
    const decision = this.accessControl.evaluate(
      {
        kind,
        userAccount: senderAccount,
        groupId: kind === 'group' ? groupId : undefined,
        conversationKey
      },
      settings
    )

    // 1. Private DM Self-Check Card (never wakes any Bot, Admin-only)
    if (payload.a === 'self_check') {
      const res = await this.botBridge.handleSelfCheckAction(
        payload,
        {
          account: senderAccount,
          name: senderName,
          role: decision.allowed ? decision.role : 'denied'
        },
        { toTarget, messageId: cardMsgId }
      )
      if (!res.ok) {
        await this.configStore
          .appendAuditLog({
            level: 'warn',
            category: 'card',
            actor: senderAccount,
            message: `Rejected self-check card click: ${res.error ?? 'invalid'}`
          })
          .catch(() => {})
      }
      return
    }

    // Non-owner group members and unauthorized users may NEVER click cards
    if (!decision.allowed || !this.accessControl.canPerform(decision.role, 'card_action')) {
      await this.configStore
        .appendAuditLog({
          level: 'warn',
          category: 'auth',
          actor: senderAccount,
          conversationId: conversationKey,
          message: `Denied card action "${payload.a}" for role ${decision.role}`
        })
        .catch(() => {})
      return
    }

    // 2. Bind Bot Picker Card (`bind_bot`, Admin-only, never persists unlisted groups)
    if (payload.a === 'bind_bot') {
      if (!this.accessControl.canPerform(decision.role, 'admin')) {
        return
      }
      if (
        decision.unlistedGroup ||
        (kind === 'group' &&
          settings.accessMode !== 'open' &&
          !this.accessControl.isGroupOrChannelAllowlisted('group', targetId, undefined, settings))
      ) {
        await this.configStore
          .appendAuditLog({
            level: 'warn',
            category: 'auth',
            actor: senderAccount,
            conversationId: conversationKey,
            message: 'Rejected bind_bot card click for non-allowlisted group'
          })
          .catch(() => {})
        return
      }
      const botName = payload.bot?.trim() ?? ''
      if (!botName || !targetId) return
      const route = await this.configStore.getBotRouteMeta(botName)
      if (!route) return

      await this.configStore.upsertBinding({
        kind,
        targetId,
        label: kind === 'group' ? (body.group_name?.trim() || groupId) : senderName || senderAccount,
        botName: route.name
      })

      if (toTarget && cardMsgId) {
        await this.tuituiManager
          .modifyInteractive(
            toTarget,
            cardMsgId,
            buildLockedCard('🤖 Bot 路由绑定已更新', `✅ 已绑定到 ${route.name}`)
          )
          .catch(() => {})
      }
      await this.onStateChanged?.()
      return
    }

    // 3. Orca Bot Decision Card (`bot_choice`)
    if (payload.a === 'bot_choice') {
      await this.botBridge.handleBotCardAction(
        payload,
        {
          account: senderAccount,
          name: senderName,
          role: decision.role
        },
        { toTarget, messageId: cardMsgId }
      )
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async fetchRecentGroupHistorySafe(
    target: ToTarget,
    limit: number
  ): Promise<RecentHistoryItem[]> {
    const client = this.tuituiManager.getClient()
    if (!client) return []
    try {
      const res = await client.im.getHistory(target, { limit, compactForAgent: true })
      const records = res as {
        msgs?: RecentHistoryItem[]
        messages?: RecentHistoryItem[]
        data?: RecentHistoryItem[]
      }
      if (Array.isArray(records.msgs)) return records.msgs
      if (Array.isArray(records.messages)) return records.messages
      if (Array.isArray(records.data)) return records.data
      if (Array.isArray(res)) return res as RecentHistoryItem[]
      return []
    } catch {
      return []
    }
  }

  private async sendReply(
    target: ToTarget,
    text: string,
    referenceMessageId?: string
  ): Promise<void> {
    await this.tuituiManager.sendMarkdownOrAttachment(target, text, {
      referenceMessageId
    })
  }

  private async sendPlainText(
    target: ToTarget,
    text: string,
    referenceMessageId?: string
  ): Promise<void> {
    const client = this.tuituiManager.getClient()
    if (!client) return
    await client.im.sendText({ to: target, text, referenceMessageId }).catch(() => {})
  }
}
