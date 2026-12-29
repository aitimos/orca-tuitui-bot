import crypto from 'node:crypto'
import type {
  ToTarget,
  TuituiEventBody,
  TuituiInteractiveCallbackMessage,
  TuituiMessageData
} from '@qihoo/tuitui-bot-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccessRole,
  ActiveRunContext,
  ConversationBinding,
  ConversationKind,
  PluginSettings,
  WorkspaceSummary
} from '../shared/types.js'
import {
  makeDeclineRateLimitKey,
  parseAccessList,
  type AccessControl,
  type PairingManager
} from './access-control.js'
import type { OrcaBotBridge } from './bot-bridge.js'
import {
  buildAutomationListCard,
  buildLockedCard,
  buildMultiTerminalPickerCard,
  buildSessionListCard,
  buildWorkspaceListCard,
  extractCallbackAction
} from './cards.js'
import { makeBindingId, type ConfigStore } from './config-store.js'
import {
  buildMessagePrompt,
  type MessageExtractor,
  type RecentHistoryItem
} from './context-builder.js'
import { isSelfTuituiEvent, stripLeadingBotMention } from './helpers.js'
import { redactSecrets, stripAnsi, truncateText } from './redact.js'
import type { TuituiManager } from './tuitui-manager.js'

const PENDING_ROUTE_TTL_MS = 10 * 60 * 1000
const DEFAULT_READ_LINES = 60
const MAX_READ_LINES = 500
const MAX_PENDING_ROUTE_MESSAGES = 200

const RESUMABLE_AGENTS = [
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
] as const

type ResumableAgent = (typeof RESUMABLE_AGENTS)[number]

const KNOWN_AGENT_SET = new Set<string>(RESUMABLE_AGENTS)

function isResumableAgent(agent: string): agent is ResumableAgent {
  return KNOWN_AGENT_SET.has(agent)
}

interface PendingRouteMessage {
  id: string
  bindingId: string
  workspaceId: string
  workspaceName: string
  kind: ConversationKind
  targetId: string
  sourceMessageId?: string
  senderAccount: string
  senderName: string
  role: AccessRole
  textToSend: string
  preview: string
  createdAt: number
  expiresAt: number
}

interface MessageContext {
  kind: 'direct' | 'group'
  targetId: string
  toTarget: ToTarget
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
  orca: Pick<OrcaWorkerApi, 'host' | 'settings' | 'log'>
  configStore: ConfigStore
  accessControl: AccessControl
  pairingManager: PairingManager
  tuituiManager: TuituiManager
  botBridge: OrcaBotBridge
  onRunStarted?: (ctx: ActiveRunContext) => void | Promise<void>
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
  private readonly orca: Pick<OrcaWorkerApi, 'host' | 'settings' | 'log'>
  private readonly configStore: ConfigStore
  private readonly accessControl: AccessControl
  private readonly pairingManager: PairingManager
  private readonly tuituiManager: TuituiManager
  private readonly botBridge: OrcaBotBridge
  private readonly onRunStarted?: (ctx: ActiveRunContext) => void | Promise<void>
  private readonly onStateChanged?: () => void | Promise<void>

  private readonly pendingRouteMessages = new Map<string, PendingRouteMessage>()

  constructor(options: CommandRouterOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.accessControl = options.accessControl
    this.pairingManager = options.pairingManager
    this.tuituiManager = options.tuituiManager
    this.botBridge = options.botBridge
    this.onRunStarted = options.onRunStarted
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
    this.pendingRouteMessages.clear()
  }

  // ---------------------------------------------------------------------------
  // Inbound Chat Handling (`single_chat` / `group_chat`)
  // ---------------------------------------------------------------------------

  async handleChatMessage(kind: 'direct' | 'group', body: TuituiEventBody): Promise<void> {
    const rawData = isRecord(body.data) ? (body.data as TuituiMessageData) : ({ msg_type: 'text' } as TuituiMessageData)
    const senderAccount = (body.user_account ?? '').trim()
    const senderName = (body.user_name ?? '').trim() || senderAccount
    const groupId = (body.group_id ?? rawData.group_id ?? '').trim()
    const messageId = typeof rawData.msgid === 'string' && rawData.msgid.trim() ? rawData.msgid.trim() : undefined

    if (this.isSelfMessage(body)) {
      return
    }

    if (kind === 'group') {
      if (!groupId) return
      // In group chats, only respond when explicitly @mentioned
      if (rawData.at_me !== true) {
        return
      }
    } else if (!senderAccount) {
      return
    }

    const targetId = kind === 'direct' ? senderAccount : groupId
    const toTarget: ToTarget = kind === 'direct' ? { accounts: [senderAccount] } : { groupId }
    const conversationKey = makeBindingId(kind, targetId)
    const conversationLabel =
      kind === 'group'
        ? (body.group_name ?? rawData.group_name ?? groupId).trim() || groupId
        : senderName || senderAccount

    const botProfile = this.tuituiManager.getBotProfile()
    const rawText = typeof rawData.text === 'string' ? rawData.text : ''
    const cleanedText = stripLeadingBotMention(
      rawText,
      [body.bot_name, botProfile?.name, botProfile?.nickname],
      Boolean(rawData.at_me),
      rawData.at
    )

    // 1. Special `/pair <code>` flow (DM only, executes BEFORE normal RBAC deny!)
    if (kind === 'direct') {
      const pairMatch = cleanedText.match(/^\/pair(?:\s+(\S+))?\s*$/i)
      if (pairMatch) {
        await this.handlePairCommand({
          codeArg: pairMatch[1],
          senderAccount,
          toTarget,
          messageId,
          conversationKey
        })
        return
      }
    }

    // 2. RBAC + Bot-loop circuit breaker + Hourly unauthorized decline
    const settings = await this.configStore.getSettings()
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

      if (!decision.rateLimited) {
        const declineKey = makeDeclineRateLimitKey(conversationKey, senderAccount || body.uid || 'unknown')
        if (this.accessControl.shouldSendUnauthorizedDecline(declineKey)) {
          await this.sendPlainText(
            toTarget,
            '您好，当前账号或群聊暂无权限操作 Orca Bot。请联系管理员添加白名单，或由管理员在 Orca 面板生成配对码后私聊发送 /pair <6位配对码>。',
            messageId
          )
        }
      }
      return
    }

    // 3. Emoji State Machine: mark inbound message with 👀
    if (messageId) {
      await this.tuituiManager.setEmojiReaction(toTarget, messageId, '👀', false)
    }

    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const ctx: MessageContext = {
      kind,
      targetId,
      toTarget,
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
      if (cleanedText.startsWith('/')) {
        const keepPendingEmoji = await this.dispatchSlashCommand(ctx)
        if (!keepPendingEmoji) {
          await this.tuituiManager.markImMessageDone(toTarget, messageId)
        }
        return
      }

      const keepPendingEmoji = await this.routeNonSlashMessage(ctx)
      if (!keepPendingEmoji) {
        await this.tuituiManager.markImMessageDone(toTarget, messageId)
      }
    } catch (err) {
      await this.tuituiManager.clearImPendingEmoji(toTarget, messageId)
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
      await this.sendReply(toTarget, `❌ 处理请求时出错：${safeErr}`, messageId)
    }
  }

  // ---------------------------------------------------------------------------
  // Special `/pair <code>` Flow
  // ---------------------------------------------------------------------------

  private async handlePairCommand(opts: {
    codeArg?: string
    senderAccount: string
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
  // Slash Commands (returns `true` if async run keeps `👀` pending)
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
      case 'projects':
        await this.cmdProjects(ctx)
        return false
      case 'workspaces':
        await this.cmdWorkspaces(ctx)
        return false
      case 'bind':
        await this.cmdBind(ctx, rest)
        return false
      case 'bind-bot':
        await this.cmdBindBot(ctx, rest)
        return false
      case 'unbind':
        await this.cmdUnbind(ctx)
        return false
      case 'launch':
        return this.cmdLaunch(ctx, rest)
      case 'new-wt':
        await this.cmdNewWorktree(ctx, rest)
        return false
      case 'reply':
        return this.cmdReply(ctx, rest)
      case 'read':
        await this.cmdRead(ctx, rest)
        return false
      case 'sessions':
        await this.cmdSessions(ctx)
        return false
      case 'automations':
        await this.cmdAutomations(ctx)
        return false
      case 'auto-add':
        await this.cmdAutoAdd(ctx, rest)
        return false
      case 'stop':
        await this.cmdStop(ctx, rest)
        return false
      case 'pair':
        await this.sendReply(
          ctx.toTarget,
          '⚠️ `/pair` 仅支持在私聊中使用，请直接私聊机器人发送 `/pair <6位配对码>`。',
          ctx.messageId
        )
        return false
      default: {
        // Check if `/<BotName> <prompt>` matches an enabled Orca Bot route
        const botRoute = await this.configStore.getBotRouteMeta(cmdRaw)
        if (botRoute && botRoute.enabled) {
          return this.cmdDirectBot(ctx, botRoute.name, rest)
        }
        await this.sendReply(
          ctx.toTarget,
          `未识别的命令 \`/${cmdRaw}\`。发送 \`/help\` 查看所有可用命令。`,
          ctx.messageId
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
      ? binding.mode === 'workspace'
        ? `工作区模式 → **${binding.workspaceName || binding.workspaceId}** (\`${binding.workspaceId}\`)`
        : `Orca Bot 模式 → **${binding.botName}**`
      : '未绑定（管理员可使用 `/bind <工作区>` 或 `/bind-bot <Bot名>` 绑定）'

    const lines: string[] = [
      `### 🤖 Orca Tuitui Bot 帮助`,
      `- **当前权限**: \`${ctx.role}\``,
      `- **当前绑定**: ${bindingSummary}`,
      '',
      '**常用命令 (Operator / Admin):**',
      '- `/help` — 查看帮助与绑定状态',
      '- `/status` — 查看工作区、Agent 与终端状态',
      '- `/projects` — 列出 Orca 项目',
      '- `/workspaces` — 列出工作区并发送绑定卡片',
      '- `/launch [agent] <prompt>` — 在绑定工作区启动 Agent',
      '- `/reply [terminalId] <text>` — 向等待中或活跃终端发送回复',
      '- `/read [terminalId] [lines]` — 读取终端最近输出（默认 60 行，最多 500 行）',
      '- `/sessions` — 列出最近 Agent 会话并发送一键恢复卡片',
      '- `/automations` — 查看 Orca 定时任务'
    ]

    if (isAdmin) {
      lines.push(
        '',
        '**管理员命令 (Admin):**',
        '- `/bind <workspaceId|name>` — 将当前会话绑定到 Orca 工作区',
        '- `/bind-bot <botName>` — 将当前会话绑定到 Orca Bot',
        '- `/unbind` — 解除当前会话绑定',
        '- `/new-wt <project> <name> [agent] [prompt]` — 创建新 Git Worktree',
        '- `/auto-add <name> | <schedule> | <prompt>` — 创建定时任务',
        '- `/stop [terminalId]` — 关闭绑定或指定终端'
      )
    }

    const enabledBots = botRoutes.filter((r) => r.enabled)
    if (enabledBots.length > 0) {
      lines.push(
        '',
        '**直连 Orca Bot 路由:**',
        ...enabledBots.map(
          (r) => `- \`/${r.name} <prompt>\`${r.description ? ` — ${r.description}` : ''}`
        )
      )
    }

    await this.sendReply(ctx.toTarget, lines.join('\n'), ctx.messageId)
  }

  private async cmdStatus(ctx: MessageContext): Promise<void> {
    const [binding, wsRes] = await Promise.all([
      this.configStore.findBindingByTarget(ctx.kind, ctx.targetId),
      this.orca.host.call('workspace.list', { includeStatus: true })
    ])

    const lines: string[] = ['### 📊 Orca 运行状态']

    if (binding?.mode === 'workspace' && binding.workspaceId) {
      const ws = wsRes.workspaces.find((w) => w.id === binding.workspaceId)
      const wsTitle = ws?.name || binding.workspaceName || binding.workspaceId
      const branchPart = ws?.branch ? ` (${ws.branch})` : ''
      const statePart = ws?.status?.state ? ` · ${ws.status.state}` : ''
      lines.push(`- **绑定工作区**: ${wsTitle}${branchPart}${statePart}`)
      lines.push(`- **工作区 ID**: \`${binding.workspaceId}\``)
      if (binding.activeTerminalId) {
        lines.push(`- **当前活跃终端**: \`${binding.activeTerminalId}\``)
      }

      try {
        const { agents } = await this.orca.host.call('agents.list', {
          workspaceId: binding.workspaceId
        })
        const terminalAgents = agents.filter((a) => a.terminalId !== null)
        const nativeAgents = agents.filter((a) => a.terminalId === null)

        if (terminalAgents.length > 0) {
          lines.push('', '**终端 Agents:**')
          for (const a of terminalAgents) {
            const title = a.title ? ` — ${a.title}` : ''
            lines.push(
              `- [${a.state}] **${a.agent || 'agent'}** (\`${a.terminalId}\`)${title}`
            )
          }
        } else {
          lines.push('', '_当前工作区暂无运行中的终端 Agent。_')
        }

        if (nativeAgents.length > 0) {
          lines.push(
            '',
            `_注：检测到 ${nativeAgents.length} 个 Orca 原生会话（Native Chat），原生会话在插件侧为只读状态，发送消息将自动路由到 CLI 终端。_`
          )
        }
      } catch (err) {
        lines.push(`- ⚠️ 查询工作区 Agents 失败：${formatError(err, ctx.dynamicSecrets)}`)
      }
    } else {
      if (binding?.mode === 'orca-bot') {
        lines.push(`- **当前绑定**: Orca Bot (\`${binding.botName ?? '未配置'}\`)`)
      } else {
        lines.push('- **当前绑定**: 未绑定')
      }
      lines.push('', `**所有工作区 (${wsRes.workspaces.length}):**`)
      const shown = wsRes.workspaces.slice(0, 15)
      if (shown.length === 0) {
        lines.push('_当前无可用工作区。_')
      } else {
        for (const ws of shown) {
          const branch = ws.branch ? ` (${ws.branch})` : ''
          const status = ws.status?.state ? ` · ${ws.status.state}` : ''
          const terms =
            ws.status?.terminalCount !== undefined ? ` · ${ws.status.terminalCount} 终端` : ''
          lines.push(`- **${ws.name}**${branch}${status}${terms} \`${ws.id}\``)
        }
      }
    }

    await this.sendReply(ctx.toTarget, lines.join('\n'), ctx.messageId)
  }

  private async cmdProjects(ctx: MessageContext): Promise<void> {
    const { projects } = await this.orca.host.call('project.list')
    const visible = projects.filter((p) => !p.hidden)
    if (visible.length === 0) {
      await this.sendReply(ctx.toTarget, '当前 Orca 主机上没有可见项目。', ctx.messageId)
      return
    }
    const lines = [
      `### 📂 Orca 项目列表 (${visible.length})`,
      ...visible.slice(0, 30).map((p) => {
        const host = p.hostId ? ` · ${p.hostId}` : ''
        return `- **${p.name}** (${p.kind}${host}) \`${p.id}\``
      })
    ]
    await this.sendReply(ctx.toTarget, lines.join('\n'), ctx.messageId)
  }

  private async cmdWorkspaces(ctx: MessageContext): Promise<void> {
    const [binding, wsRes] = await Promise.all([
      this.configStore.findBindingByTarget(ctx.kind, ctx.targetId),
      this.orca.host.call('workspace.list', { includeStatus: true })
    ])

    const summaries: WorkspaceSummary[] = wsRes.workspaces.map((ws) => ({
      id: ws.id,
      name: ws.name,
      kind: ws.kind,
      project: ws.project,
      projectId: ws.projectId,
      branch: ws.branch,
      hostId: ws.hostId,
      statusState: ws.status?.state,
      terminalCount: ws.status?.terminalCount,
      unread: ws.status?.unread,
      lastActivityAt: ws.status?.lastActivityAt
    }))

    const card = buildWorkspaceListCard(
      summaries,
      binding?.mode === 'workspace' ? binding.workspaceId : undefined
    )
    await this.tuituiManager.sendInteractive(ctx.toTarget, card)
  }

  private async cmdBind(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(ctx.toTarget, '❌ 仅管理员 (Admin) 可执行 `/bind` 命令。', ctx.messageId)
      return
    }

    const query = arg.trim()
    if (!query) {
      await this.sendReply(
        ctx.toTarget,
        '用法：`/bind <workspaceId|工作区名>`（也可发送 `/workspaces` 通过卡片一键绑定）',
        ctx.messageId
      )
      return
    }

    const { workspaces } = await this.orca.host.call('workspace.list', { includeStatus: true })
    const lower = query.toLowerCase()
    let matched =
      workspaces.find((w) => w.id === query) ??
      workspaces.find((w) => w.name.toLowerCase() === lower)

    if (!matched) {
      const partials = workspaces.filter(
        (w) => w.name.toLowerCase().includes(lower) || w.id.toLowerCase().includes(lower)
      )
      if (partials.length === 1) {
        matched = partials[0]
      } else if (partials.length > 1) {
        const list = partials
          .slice(0, 8)
          .map((w) => `- **${w.name}** (\`${w.id}\`)`)
          .join('\n')
        await this.sendReply(
          ctx.toTarget,
          `匹配到多个工作区，请指定更精确的名称或 ID：\n${list}`,
          ctx.messageId
        )
        return
      }
    }

    if (!matched) {
      await this.sendReply(
        ctx.toTarget,
        `❌ 未找到工作区 "${query}"，请发送 \`/workspaces\` 查看可用列表。`,
        ctx.messageId
      )
      return
    }

    const existing = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    await this.configStore.upsertBinding({
      kind: ctx.kind,
      targetId: ctx.targetId,
      label: ctx.conversationLabel,
      mode: 'workspace',
      workspaceId: matched.id,
      workspaceName: matched.name,
      defaultAgent: existing?.defaultAgent,
      notifyStates: existing?.notifyStates ?? ['blocked', 'waiting', 'done']
    })

    await this.sendReply(
      ctx.toTarget,
      `✅ 已将当前会话绑定到工作区 **${matched.name}** (\`${matched.id}\`)。现在直接发送消息即可与该工作区交互。`,
      ctx.messageId
    )
    await this.onStateChanged?.()
  }

  private async cmdBindBot(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 仅管理员 (Admin) 可执行 `/bind-bot` 命令。',
        ctx.messageId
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
      await this.sendReply(ctx.toTarget, `用法：\`/bind-bot <botName>\`${hint}`, ctx.messageId)
      return
    }

    const route = await this.configStore.getBotRouteMeta(botName)
    if (!route) {
      await this.sendReply(
        ctx.toTarget,
        `❌ 未找到名为 "${botName}" 的 Orca Bot 路由，请先在 Orca 面板中配置。`,
        ctx.messageId
      )
      return
    }

    const existing = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    await this.configStore.upsertBinding({
      kind: ctx.kind,
      targetId: ctx.targetId,
      label: ctx.conversationLabel,
      mode: 'orca-bot',
      botName: route.name,
      notifyStates: existing?.notifyStates ?? ['blocked', 'waiting', 'done']
    })

    const warn = route.enabled ? '' : '\n⚠️ 注意：该 Bot 路由当前处于禁用状态，请在 Orca 面板中启用。'
    await this.sendReply(
      ctx.toTarget,
      `✅ 已将当前会话绑定到 Orca Bot **${route.name}**。${warn}`,
      ctx.messageId
    )
    await this.onStateChanged?.()
  }

  private async cmdUnbind(ctx: MessageContext): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(ctx.toTarget, '❌ 仅管理员 (Admin) 可执行 `/unbind` 命令。', ctx.messageId)
      return
    }

    const existing = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!existing) {
      await this.sendReply(ctx.toTarget, '当前会话尚未绑定任何工作区或 Bot。', ctx.messageId)
      return
    }

    await this.configStore.removeBinding(existing.id)
    await this.sendReply(ctx.toTarget, '✅ 已解除当前会话的绑定。', ctx.messageId)
    await this.onStateChanged?.()
  }

  private async cmdLaunch(ctx: MessageContext, arg: string): Promise<boolean> {
    if (!this.accessControl.canPerform(ctx.role, 'launch')) {
      await this.sendReply(ctx.toTarget, '❌ 您没有启动 Agent 的权限。', ctx.messageId)
      return false
    }

    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!binding || binding.mode !== 'workspace' || !binding.workspaceId) {
      await this.sendReply(
        ctx.toTarget,
        '❌ `/launch` 需要先绑定一个 Orca 工作区，请使用 `/bind <工作区>` 或 `/workspaces`。',
        ctx.messageId
      )
      return false
    }

    const { token: maybeAgent, rest } = parseFirstToken(arg)
    let agent = binding.defaultAgent || ctx.settings.defaultAgent
    let userPrompt = arg.trim()

    if (maybeAgent && KNOWN_AGENT_SET.has(maybeAgent.toLowerCase())) {
      agent = maybeAgent.toLowerCase()
      userPrompt = rest
    }

    if (!userPrompt) {
      await this.sendReply(
        ctx.toTarget,
        '用法：`/launch [agent] <prompt>`\n示例：`/launch claude 检查最近的构建错误`',
        ctx.messageId
      )
      return false
    }

    const built = buildMessagePrompt({
      data: ctx.data,
      userTextOverride: userPrompt,
      senderName: ctx.senderName,
      senderAccount: ctx.senderAccount,
      role: ctx.role,
      conversationKind: ctx.kind,
      conversationLabel: ctx.conversationLabel,
      dynamicSecrets: ctx.dynamicSecrets,
      extractor: this.getSdkExtractor()
    })

    const launched = await this.orca.host.call('agent.launch', {
      workspaceId: binding.workspaceId,
      agent,
      prompt: built.prompt
    })

    await this.configStore.updateBindingActiveTerminal(binding.id, launched.terminalId)

    await this.registerRun({
      terminalId: launched.terminalId,
      workspaceId: binding.workspaceId,
      bindingId: binding.id,
      kind: ctx.kind,
      targetId: ctx.targetId,
      sourceMessageId: ctx.messageId ?? '',
      agent,
      senderAccount: ctx.senderAccount
    })

    await this.sendReply(
      ctx.toTarget,
      `🚀 已在工作区 **${binding.workspaceName || binding.workspaceId}** 启动 \`${agent}\` (terminal: \`${launched.terminalId}\`)。`,
      ctx.messageId
    )
    return true
  }

  private async cmdNewWorktree(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 仅管理员 (Admin) 可执行 `/new-wt` 命令。',
        ctx.messageId
      )
      return
    }

    const { token: projectQuery, rest: afterProject } = parseFirstToken(arg)
    const { token: wtName, rest: afterName } = parseFirstToken(afterProject)
    if (!projectQuery || !wtName) {
      await this.sendReply(
        ctx.toTarget,
        '用法：`/new-wt <project> <name> [agent] [prompt]`\n示例：`/new-wt my-repo feat-login claude 实现登录页面`',
        ctx.messageId
      )
      return
    }

    const { projects } = await this.orca.host.call('project.list')
    const lower = projectQuery.toLowerCase()
    const gitProjects = projects.filter((p) => p.kind === 'git')
    const searchPool = gitProjects.length > 0 ? gitProjects : projects
    const matched =
      searchPool.find((p) => p.id === projectQuery) ??
      searchPool.find((p) => p.name.toLowerCase() === lower) ??
      searchPool.find((p) => p.name.toLowerCase().includes(lower))

    if (!matched) {
      await this.sendReply(
        ctx.toTarget,
        `❌ 未找到项目 "${projectQuery}"，请先发送 \`/projects\` 查看项目列表。`,
        ctx.messageId
      )
      return
    }

    let agent: string | undefined
    let prompt: string | undefined
    if (afterName) {
      const { token: maybeAgent, rest: maybePrompt } = parseFirstToken(afterName)
      if (maybeAgent && KNOWN_AGENT_SET.has(maybeAgent.toLowerCase())) {
        agent = maybeAgent.toLowerCase()
        prompt = maybePrompt || undefined
      } else {
        agent = ctx.settings.defaultAgent
        prompt = afterName
      }
    }

    const created = await this.orca.host.call('workspace.create', {
      projectId: matched.id,
      ...(matched.hostId ? { hostId: matched.hostId } : {}),
      name: wtName,
      ...(agent ? { agent } : {}),
      ...(prompt ? { prompt } : {})
    })

    const extra = created.terminalId
      ? `\n已同时启动 \`${agent}\` (terminal: \`${created.terminalId}\`)。`
      : ''
    await this.sendReply(
      ctx.toTarget,
      `✅ 已在项目 **${matched.name}** 创建 Worktree **${wtName}** (\`${created.workspaceId}\`)。${extra}\n可使用 \`/bind ${created.workspaceId}\` 将当前会话绑定到新工作区。`,
      ctx.messageId
    )
  }

  private async cmdReply(ctx: MessageContext, arg: string): Promise<boolean> {
    if (!this.accessControl.canPerform(ctx.role, 'reply')) {
      await this.sendReply(ctx.toTarget, '❌ 您没有向终端发送回复的权限。', ctx.messageId)
      return false
    }

    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!binding || binding.mode !== 'workspace' || !binding.workspaceId) {
      await this.sendReply(ctx.toTarget, '❌ 当前会话未绑定 Orca 工作区。', ctx.messageId)
      return false
    }

    const trimmed = arg.trim()
    if (!trimmed) {
      await this.sendReply(ctx.toTarget, '用法：`/reply [terminalId] <回复内容>`', ctx.messageId)
      return false
    }

    const { terminals } = await this.orca.host.call('terminal.list', {
      workspaceId: binding.workspaceId
    })
    const { token: firstTok, rest } = parseFirstToken(trimmed)
    const explicitTerminal = terminals.find((t) => t.id === firstTok)

    let targetTerminalId: string | undefined
    let replyText = trimmed

    if (explicitTerminal && rest) {
      targetTerminalId = explicitTerminal.id
      replyText = rest
    } else {
      const { agents } = await this.orca.host.call('agents.list', {
        workspaceId: binding.workspaceId
      })
      const waiting = agents.filter(
        (a): a is typeof a & { terminalId: string } =>
          a.terminalId !== null && (a.state === 'blocked' || a.state === 'waiting')
      )

      if (waiting.length === 1) {
        targetTerminalId = waiting[0].terminalId
      } else if (waiting.length > 1) {
        await this.sendMultiTerminalPicker(ctx, binding, waiting, replyText)
        return false
      } else if (
        binding.activeTerminalId &&
        terminals.some((t) => t.id === binding.activeTerminalId)
      ) {
        targetTerminalId = binding.activeTerminalId
      } else if (terminals.length === 1) {
        targetTerminalId = terminals[0].id
      }
    }

    if (!targetTerminalId) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 未找到可用的目标终端。请使用 `/status` 查看终端列表或使用 `/launch` 启动新 Agent。',
        ctx.messageId
      )
      return false
    }

    await this.orca.host.call('terminal.sendText', {
      terminalId: targetTerminalId,
      text: replyText,
      enter: true
    })

    await this.configStore.updateBindingActiveTerminal(binding.id, targetTerminalId)
    await this.registerRun({
      terminalId: targetTerminalId,
      workspaceId: binding.workspaceId,
      bindingId: binding.id,
      kind: ctx.kind,
      targetId: ctx.targetId,
      sourceMessageId: ctx.messageId ?? '',
      senderAccount: ctx.senderAccount
    })

    await this.sendReply(
      ctx.toTarget,
      `📨 已发送到终端 \`${targetTerminalId}\`。`,
      ctx.messageId
    )
    return true
  }

  private async cmdRead(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'read')) {
      await this.sendReply(ctx.toTarget, '❌ 您没有读取终端输出的权限。', ctx.messageId)
      return
    }

    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!binding || binding.mode !== 'workspace' || !binding.workspaceId) {
      await this.sendReply(ctx.toTarget, '❌ 当前会话未绑定 Orca 工作区。', ctx.messageId)
      return
    }

    const parts = arg.trim().split(/\s+/).filter(Boolean)
    let explicitTerminalId: string | undefined
    let linesCount = DEFAULT_READ_LINES

    if (parts.length === 1) {
      const asNum = Number(parts[0])
      if (Number.isInteger(asNum) && asNum > 0) {
        linesCount = Math.max(1, Math.min(MAX_READ_LINES, asNum))
      } else {
        explicitTerminalId = parts[0]
      }
    } else if (parts.length >= 2) {
      explicitTerminalId = parts[0]
      const asNum = Number(parts[1])
      if (Number.isInteger(asNum) && asNum > 0) {
        linesCount = Math.max(1, Math.min(MAX_READ_LINES, asNum))
      }
    }

    const { terminals } = await this.orca.host.call('terminal.list', {
      workspaceId: binding.workspaceId
    })
    let terminalId =
      explicitTerminalId && terminals.some((t) => t.id === explicitTerminalId)
        ? explicitTerminalId
        : undefined

    if (!terminalId && binding.activeTerminalId && terminals.some((t) => t.id === binding.activeTerminalId)) {
      terminalId = binding.activeTerminalId
    }
    if (!terminalId && terminals.length > 0) {
      terminalId = terminals[0].id
    }

    if (!terminalId) {
      await this.sendReply(ctx.toTarget, '当前绑定工作区没有活跃终端可读。', ctx.messageId)
      return
    }

    const readRes = await this.orca.host.call('terminal.read', {
      terminalId,
      maxLines: linesCount
    })
    const cleaned = redactSecrets(stripAnsi(readRes.lines.join('\n')).trim(), ctx.dynamicSecrets)
    const output = cleaned
      ? `\`\`\`text\n${cleaned}\n\`\`\``
      : '_（终端暂无输出内容）_'

    await this.tuituiManager.sendMarkdownOrAttachment(ctx.toTarget, output, {
      filename: `terminal-${terminalId.slice(0, 8)}.log`,
      referenceMessageId: ctx.messageId
    })
  }

  private async cmdSessions(ctx: MessageContext): Promise<void> {
    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    const { sessions } = await this.orca.host.call('agent.listSessions', {
      ...(binding?.mode === 'workspace' && binding.workspaceId
        ? { workspaceId: binding.workspaceId }
        : {}),
      limit: 10
    })

    const card = buildSessionListCard(
      sessions.map((s) => ({
        sessionId: s.sessionId,
        agent: s.agent,
        title: s.title,
        workspaceId: s.workspaceId,
        branch: s.branch,
        updatedAt: s.updatedAt,
        running: s.running
      }))
    )
    await this.tuituiManager.sendInteractive(ctx.toTarget, card)
  }

  private async cmdAutomations(ctx: MessageContext): Promise<void> {
    const { automations } = await this.orca.host.call('automation.list')
    const card = buildAutomationListCard(
      automations.map((a) => ({
        id: a.id,
        name: a.name,
        agent: a.agent,
        schedule: a.schedule,
        enabled: a.enabled
      }))
    )
    await this.tuituiManager.sendInteractive(ctx.toTarget, card)
  }

  private async cmdAutoAdd(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 仅管理员 (Admin) 可执行 `/auto-add` 创建定时任务。',
        ctx.messageId
      )
      return
    }

    const parts = arg
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean)

    if (parts.length < 3) {
      await this.sendReply(
        ctx.toTarget,
        '用法：`/auto-add <名称> | <Cron 表达式> | <Prompt>`\n示例：`/auto-add 每日巡检 | 0 9 * * 1-5 | 检查仓库未关闭的 PR 并总结`',
        ctx.messageId
      )
      return
    }

    const [name, schedule, ...promptParts] = parts
    const prompt = promptParts.join(' | ').trim()
    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    const agent = binding?.defaultAgent || ctx.settings.defaultAgent

    const created = await this.orca.host.call('automation.create', {
      name,
      schedule,
      prompt,
      agent,
      ...(binding?.mode === 'workspace' && binding.workspaceId
        ? { workspaceId: binding.workspaceId }
        : {}),
      enabled: true
    })

    await this.sendReply(
      ctx.toTarget,
      `✅ 已创建定时任务 **${name}** (\`${created.automationId}\`)，Agent: \`${agent}\`，计划: \`${schedule}\`。`,
      ctx.messageId
    )
  }

  private async cmdStop(ctx: MessageContext, arg: string): Promise<void> {
    if (!this.accessControl.canPerform(ctx.role, 'admin')) {
      await this.sendReply(ctx.toTarget, '❌ 仅管理员 (Admin) 可执行 `/stop` 命令。', ctx.messageId)
      return
    }

    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    const terminalId = arg.trim() || binding?.activeTerminalId || ''
    if (!terminalId) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 未指定终端 ID，且当前绑定没有记录活跃终端。用法：`/stop [terminalId]`',
        ctx.messageId
      )
      return
    }

    await this.orca.host.call('terminal.close', { terminalId })
    if (binding && binding.activeTerminalId === terminalId) {
      await this.configStore.updateBindingActiveTerminal(binding.id, null)
    }

    await this.sendReply(ctx.toTarget, `⏹ 已关闭终端 \`${terminalId}\`。`, ctx.messageId)
  }

  private async cmdDirectBot(
    ctx: MessageContext,
    botName: string,
    promptArg: string
  ): Promise<boolean> {
    if (!this.accessControl.canPerform(ctx.role, 'reply')) {
      await this.sendReply(ctx.toTarget, '❌ 您没有调用 Orca Bot 的权限。', ctx.messageId)
      return false
    }
    const recentHistory = await this.fetchRecentGroupHistorySafe(ctx)
    const built = buildMessagePrompt({
      data: ctx.data,
      userTextOverride: promptArg || undefined,
      senderName: ctx.senderName,
      senderAccount: ctx.senderAccount,
      role: ctx.role,
      conversationKind: ctx.kind,
      conversationLabel: ctx.conversationLabel,
      recentGroupMessages: recentHistory,
      dynamicSecrets: ctx.dynamicSecrets,
      extractor: this.getSdkExtractor()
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
      text: built.prompt
    })

    if (!res.ok) {
      await this.tuituiManager.clearImPendingEmoji(ctx.toTarget, ctx.messageId)
      await this.sendReply(ctx.toTarget, `❌ ${res.error ?? '调用 Orca Bot 失败。'}`, ctx.messageId)
      return false
    }

    return true
  }

  // ---------------------------------------------------------------------------
  // Smart Priority Routing for Non-Slash Messages
  // ---------------------------------------------------------------------------

  private async routeNonSlashMessage(ctx: MessageContext): Promise<boolean> {
    if (!this.accessControl.canPerform(ctx.role, 'reply')) {
      await this.sendReply(ctx.toTarget, '❌ 您没有向工作区或 Bot 发送消息的权限。', ctx.messageId)
      return false
    }
    const binding = await this.configStore.findBindingByTarget(ctx.kind, ctx.targetId)
    if (!binding) {
      await this.sendReply(
        ctx.toTarget,
        '当前会话尚未绑定 Orca 工作区或 Bot。请发送 `/workspaces` 查看可用工作区，或由管理员发送 `/bind <工作区>` / `/bind-bot <Bot名>` 进行绑定。',
        ctx.messageId
      )
      return false
    }

    // Mode A: Orca Bot Bridge
    if (binding.mode === 'orca-bot') {
      if (!binding.botName) {
        await this.sendReply(
          ctx.toTarget,
          '❌ 当前会话绑定为 `orca-bot` 模式，但未指定 Bot 名称，请使用 `/bind-bot <Bot名>` 重新绑定。',
          ctx.messageId
        )
        return false
      }
      return this.cmdDirectBot(ctx, binding.botName, ctx.cleanedText)
    }

    // Mode B: Direct Orca Workspace Control
    const workspaceId = binding.workspaceId
    if (!workspaceId) {
      await this.sendReply(
        ctx.toTarget,
        '❌ 当前绑定缺少有效的工作区 ID，请由管理员重新执行 `/bind <工作区>`。',
        ctx.messageId
      )
      return false
    }

    const builtDirect = buildMessagePrompt({
      data: ctx.data,
      userTextOverride: ctx.cleanedText,
      senderName: ctx.senderName,
      senderAccount: ctx.senderAccount,
      role: ctx.role,
      conversationKind: ctx.kind,
      conversationLabel: ctx.conversationLabel,
      dynamicSecrets: ctx.dynamicSecrets,
      extractor: this.getSdkExtractor()
    })
    // If the message contains untrusted quotes/forwards/media, send the full isolated prompt;
    // otherwise send the clean user text directly so interactive CLI prompts (`y`/`n`/short replies) work naturally.
    const terminalReplyText = builtDirect.referenceContext
      ? builtDirect.prompt
      : builtDirect.userText

    // Step 1: Query agents in bound workspace (only terminal agents where terminalId !== null)
    const { agents } = await this.orca.host.call('agents.list', { workspaceId })
    const terminalAgents = agents.filter(
      (a): a is typeof a & { terminalId: string } => a.terminalId !== null
    )
    const nativeOnlyAgents = agents.filter((a) => a.terminalId === null)

    // Step 2: Check blocked or waiting terminals
    const waitingTerminals = terminalAgents.filter(
      (a) => a.state === 'blocked' || a.state === 'waiting'
    )

    if (waitingTerminals.length === 1) {
      const target = waitingTerminals[0]
      await this.orca.host.call('terminal.sendText', {
        terminalId: target.terminalId,
        text: terminalReplyText,
        enter: true
      })
      await this.configStore.updateBindingActiveTerminal(binding.id, target.terminalId)
      await this.registerRun({
        terminalId: target.terminalId,
        workspaceId,
        bindingId: binding.id,
        kind: ctx.kind,
        targetId: ctx.targetId,
        sourceMessageId: ctx.messageId ?? '',
        agent: target.agent ?? undefined,
        senderAccount: ctx.senderAccount
      })
      return true
    }

    if (waitingTerminals.length > 1) {
      await this.sendMultiTerminalPicker(ctx, binding, waitingTerminals, terminalReplyText)
      return false
    }

    // Step 3: Check if binding.activeTerminalId is still alive in terminal.list
    if (binding.activeTerminalId) {
      const { terminals } = await this.orca.host.call('terminal.list', { workspaceId })
      if (terminals.some((t) => t.id === binding.activeTerminalId)) {
        await this.orca.host.call('terminal.sendText', {
          terminalId: binding.activeTerminalId,
          text: terminalReplyText,
          enter: true
        })
        await this.registerRun({
          terminalId: binding.activeTerminalId,
          workspaceId,
          bindingId: binding.id,
          kind: ctx.kind,
          targetId: ctx.targetId,
          sourceMessageId: ctx.messageId ?? '',
          senderAccount: ctx.senderAccount
        })
        return true
      }
    }

    // Step 4: Idle workspace -> auto-launch default CLI agent with safe [REFERENCE_CONTEXT] prompt
    const recentHistory = await this.fetchRecentGroupHistorySafe(ctx)
    const builtLaunch = buildMessagePrompt({
      data: ctx.data,
      userTextOverride: ctx.cleanedText,
      senderName: ctx.senderName,
      senderAccount: ctx.senderAccount,
      role: ctx.role,
      conversationKind: ctx.kind,
      conversationLabel: ctx.conversationLabel,
      recentGroupMessages: recentHistory,
      dynamicSecrets: ctx.dynamicSecrets,
      extractor: this.getSdkExtractor()
    })

    const agent = binding.defaultAgent || ctx.settings.defaultAgent
    const launched = await this.orca.host.call('agent.launch', {
      workspaceId,
      agent,
      prompt: builtLaunch.prompt
    })

    await this.configStore.updateBindingActiveTerminal(binding.id, launched.terminalId)
    await this.registerRun({
      terminalId: launched.terminalId,
      workspaceId,
      bindingId: binding.id,
      kind: ctx.kind,
      targetId: ctx.targetId,
      sourceMessageId: ctx.messageId ?? '',
      agent,
      senderAccount: ctx.senderAccount
    })

    const nativeNote =
      nativeOnlyAgents.length > 0
        ? `\n_注：当前工作区中的 ${nativeOnlyAgents.length} 个原生对话 (Native Chat) 在插件侧为只读状态，因此已为您启动新的 CLI 终端 Agent。_`
        : ''
    await this.sendReply(
      ctx.toTarget,
      `🚀 已在工作区 **${binding.workspaceName || workspaceId}** 自动启动 \`${agent}\` (terminal: \`${launched.terminalId}\`)。${nativeNote}`,
      ctx.messageId
    )
    return true
  }

  private async sendMultiTerminalPicker(
    ctx: MessageContext,
    binding: ConversationBinding,
    waitingTerminals: ReadonlyArray<{
      terminalId: string
      title: string | null
      agent: string | null
      state: string
    }>,
    textToSend: string
  ): Promise<void> {
    this.pruneExpiredPendingMessages()
    const pendingId = `pm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const now = Date.now()
    const preview = truncateText(ctx.cleanedText || textToSend, 160, 'head').text

    this.pendingRouteMessages.set(pendingId, {
      id: pendingId,
      bindingId: binding.id,
      workspaceId: binding.workspaceId!,
      workspaceName: binding.workspaceName || binding.workspaceId!,
      kind: ctx.kind,
      targetId: ctx.targetId,
      sourceMessageId: ctx.messageId,
      senderAccount: ctx.senderAccount,
      senderName: ctx.senderName,
      role: ctx.role,
      textToSend,
      preview,
      createdAt: now,
      expiresAt: now + PENDING_ROUTE_TTL_MS
    })

    const card = buildMultiTerminalPickerCard({
      workspaceName: binding.workspaceName || binding.workspaceId!,
      pendingMessageId: pendingId,
      messagePreview: preview,
      terminals: waitingTerminals.map((t) => ({
        terminalId: t.terminalId,
        title: t.title,
        agent: t.agent,
        state: t.state
      }))
    })
    await this.tuituiManager.sendInteractive(ctx.toTarget, card)
  }

  // ---------------------------------------------------------------------------
  // Interactive Card Callbacks (`interactive_action`)
  // ---------------------------------------------------------------------------

  async handleInteractiveAction(body: TuituiEventBody): Promise<void> {
    const callback: TuituiInteractiveCallbackMessage = isRecord(body.data)
      ? (body.data as TuituiInteractiveCallbackMessage)
      : (body as unknown as TuituiInteractiveCallbackMessage)

    const userAccount = (
      callback.user?.account ||
      callback.sender?.account ||
      body.user_account ||
      ''
    ).trim()
    const userName =
      (callback.user?.name || callback.sender?.name || body.user_name || '').trim() || userAccount

    const convType = (callback.conversation?.type ?? '').toLowerCase()
    const isGroup = convType === 'group' || Boolean(body.group_id)
    const kind: 'direct' | 'group' = isGroup ? 'group' : 'direct'
    const targetId = isGroup
      ? (callback.conversation?.targeted || body.group_id || '').trim()
      : (callback.conversation?.targeted || userAccount).trim()

    if (!targetId) return
    const toTarget: ToTarget = kind === 'group' ? { groupId: targetId } : { accounts: [targetId] }
    const conversationKey = makeBindingId(kind, targetId)
    const cardMsgId =
      typeof callback.msgid === 'string' && callback.msgid.trim()
        ? callback.msgid.trim()
        : undefined

    const { payload, inputValues } = extractCallbackAction(callback)
    if (!payload) {
      return
    }

    // Verify RBAC for the clicking user before doing anything!
    const settings = await this.configStore.getSettings()
    const decision = this.accessControl.evaluate(
      {
        kind,
        userAccount,
        groupId: kind === 'group' ? targetId : undefined,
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
          message: `Denied unauthorized interactive card action "${payload.a}"`
        })
        .catch(() => {})
      if (!decision.rateLimited) {
        const declineKey = makeDeclineRateLimitKey(conversationKey, userAccount || body.uid || 'unknown')
        if (this.accessControl.shouldSendUnauthorizedDecline(declineKey)) {
          await this.sendPlainText(toTarget, '您好，您当前暂无权限操作此交互卡片。')
        }
      }
      return
    }

    const dynamicSecrets = await this.configStore.getAllDynamicSecrets()
    const actorLabel = userName && userName !== userAccount ? `${userName} (${userAccount})` : userAccount
    const binding = await this.configStore.findBindingByTarget(kind, targetId)

    await this.configStore
      .appendAuditLog({
        level: 'info',
        category: 'card',
        actor: userAccount,
        conversationId: conversationKey,
        terminalId: payload.t,
        workspaceId: payload.ws ?? binding?.workspaceId,
        message: `Interactive card action: ${payload.a}`
      })
      .catch(() => {})

    try {
      switch (payload.a) {
        case 'reply': {
          if (!this.accessControl.canPerform(decision.role, 'reply')) {
            await this.sendReply(toTarget, '❌ 您没有向终端回复的权限。')
            return
          }
          if (!payload.t || payload.txt === undefined) {
            await this.sendReply(toTarget, '❌ 卡片动作缺少终端或回复文本参数。')
            return
          }
          await this.orca.host.call('terminal.sendText', {
            terminalId: payload.t,
            text: payload.txt,
            enter: true
          })
          if (binding) {
            await this.configStore.updateBindingActiveTerminal(binding.id, payload.t)
            if (binding.workspaceId) {
              await this.registerRun({
                terminalId: payload.t,
                workspaceId: binding.workspaceId,
                bindingId: binding.id,
                kind,
                targetId,
                sourceMessageId: cardMsgId ?? '',
                senderAccount: userAccount
              })
            }
          }
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ Agent 确认已处理',
            `已由 ${actorLabel} 发送 "${payload.txt}"`,
            `Terminal: ${payload.t}`
          )
          return
        }

        case 'reply_input': {
          if (!this.accessControl.canPerform(decision.role, 'reply')) {
            await this.sendReply(toTarget, '❌ 您没有向终端回复的权限。')
            return
          }
          const customReply = (
            inputValues['custom_reply'] ??
            Object.values(inputValues)[0] ??
            ''
          ).trim()
          if (!customReply) {
            await this.sendReply(toTarget, '⚠️ 请先在卡片输入框中填写回复内容再点击发送。')
            return
          }
          if (!payload.t) {
            await this.sendReply(toTarget, '❌ 卡片动作缺少目标终端 ID。')
            return
          }
          await this.orca.host.call('terminal.sendText', {
            terminalId: payload.t,
            text: customReply,
            enter: true
          })
          if (binding) {
            await this.configStore.updateBindingActiveTerminal(binding.id, payload.t)
            if (binding.workspaceId) {
              await this.registerRun({
                terminalId: payload.t,
                workspaceId: binding.workspaceId,
                bindingId: binding.id,
                kind,
                targetId,
                sourceMessageId: cardMsgId ?? '',
                senderAccount: userAccount
              })
            }
          }
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ 自定义回复已发送',
            `已由 ${actorLabel} 发送自定义回复`,
            truncateText(redactSecrets(customReply, dynamicSecrets), 200, 'head').text
          )
          return
        }

        case 'read': {
          if (!this.accessControl.canPerform(decision.role, 'read')) {
            await this.sendReply(toTarget, '❌ 您没有读取终端输出的权限。')
            return
          }
          if (!payload.t) {
            await this.sendReply(toTarget, '❌ 卡片动作缺少目标终端 ID。')
            return
          }
          const readRes = await this.orca.host.call('terminal.read', {
            terminalId: payload.t,
            maxLines: 80
          })
          const cleaned = redactSecrets(stripAnsi(readRes.lines.join('\n')).trim(), dynamicSecrets)
          const output = cleaned ? `\`\`\`text\n${cleaned}\n\`\`\`` : '_（终端暂无输出内容）_'
          await this.tuituiManager.sendMarkdownOrAttachment(toTarget, output, {
            filename: `terminal-${payload.t.slice(0, 8)}.log`
          })
          return
        }

        case 'select_term': {
          if (!this.accessControl.canPerform(decision.role, 'reply')) {
            await this.sendReply(toTarget, '❌ 您没有向终端发送消息的权限。')
            return
          }
          this.pruneExpiredPendingMessages()
          const pending = payload.mid ? this.pendingRouteMessages.get(payload.mid) : undefined
          if (!pending || !payload.t) {
            await this.lockCardSafe(
              toTarget,
              cardMsgId,
              '⏱ 终端选择已过期',
              '待发送消息已过期或已处理，请重新发送消息。'
            )
            return
          }
          this.pendingRouteMessages.delete(pending.id)

          await this.orca.host.call('terminal.sendText', {
            terminalId: payload.t,
            text: pending.textToSend,
            enter: true
          })
          await this.configStore.updateBindingActiveTerminal(pending.bindingId, payload.t)
          await this.registerRun({
            terminalId: payload.t,
            workspaceId: pending.workspaceId,
            bindingId: pending.bindingId,
            kind,
            targetId,
            sourceMessageId: pending.sourceMessageId ?? cardMsgId ?? '',
            senderAccount: userAccount
          })
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ 消息已路由',
            `已由 ${actorLabel} 发送到终端 ${payload.t}`,
            pending.preview
          )
          return
        }

        case 'bind_ws': {
          if (!this.accessControl.canPerform(decision.role, 'admin')) {
            await this.sendReply(toTarget, '❌ 仅管理员 (Admin) 可点击按钮绑定工作区。')
            return
          }
          if (!payload.ws) {
            await this.sendReply(toTarget, '❌ 卡片动作缺少工作区 ID。')
            return
          }
          const { workspaces } = await this.orca.host.call('workspace.list', { includeStatus: true })
          const ws = workspaces.find((w) => w.id === payload.ws)
          if (!ws) {
            await this.sendReply(toTarget, `❌ 工作区 \`${payload.ws}\` 已不存在。`)
            return
          }
          const label =
            kind === 'group'
              ? (body.group_name ?? binding?.label ?? targetId).trim() || targetId
              : userName || targetId
          await this.configStore.upsertBinding({
            kind,
            targetId,
            label,
            mode: 'workspace',
            workspaceId: ws.id,
            workspaceName: ws.name,
            defaultAgent: binding?.defaultAgent,
            notifyStates: binding?.notifyStates ?? ['blocked', 'waiting', 'done']
          })
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ 工作区已绑定',
            `已由 ${actorLabel} 绑定到 ${ws.name}`,
            `Workspace ID: ${ws.id}`
          )
          await this.onStateChanged?.()
          return
        }

        case 'resume_session': {
          if (!this.accessControl.canPerform(decision.role, 'launch')) {
            await this.sendReply(toTarget, '❌ 您没有恢复会话的权限。')
            return
          }
          const workspaceId = payload.ws || binding?.workspaceId
          const agentName = (payload.ag ?? '').trim()
          const sessionId = (payload.sid ?? '').trim()
          if (!workspaceId || !sessionId || !isResumableAgent(agentName)) {
            await this.sendReply(
              toTarget,
              '❌ 无法恢复该会话：缺少有效工作区、会话 ID 或不支持该 Agent 恢复。'
            )
            return
          }

          const resumed = await this.orca.host.call('agent.resume', {
            workspaceId,
            agent: agentName,
            sessionId
          })

          if (binding && binding.workspaceId === workspaceId) {
            await this.configStore.updateBindingActiveTerminal(binding.id, resumed.terminalId)
          }
          await this.registerRun({
            terminalId: resumed.terminalId,
            workspaceId,
            bindingId: binding?.id ?? conversationKey,
            kind,
            targetId,
            sourceMessageId: cardMsgId ?? '',
            agent: agentName,
            senderAccount: userAccount
          })

          const statusLine = resumed.started
            ? `已由 ${actorLabel} 恢复 ${agentName} 会话`
            : `会话已在运行中 (${agentName})`
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ 会话已恢复',
            statusLine,
            `Terminal: ${resumed.terminalId} · Session: ${sessionId}`
          )
          return
        }

        case 'toggle_auto': {
          if (!this.accessControl.canPerform(decision.role, 'admin')) {
            await this.sendReply(toTarget, '❌ 仅管理员 (Admin) 可启停定时任务。')
            return
          }
          if (!payload.aid || typeof payload.en !== 'boolean') {
            await this.sendReply(toTarget, '❌ 卡片动作缺少定时任务参数。')
            return
          }
          const res = await this.orca.host.call('automation.update', {
            automationId: payload.aid,
            enabled: payload.en
          })
          if (!res.updated) {
            await this.sendReply(
              toTarget,
              `⚠️ 定时任务状态未变更（原因：${res.reason ?? 'unknown'}）。`
            )
            return
          }
          const actionLabel = payload.en ? '启用' : '暂停'
          await this.lockCardSafe(
            toTarget,
            cardMsgId,
            '✅ 定时任务已更新',
            `已由 ${actorLabel} ${actionLabel}定时任务`,
            `Automation ID: ${payload.aid}`
          )
          return
        }

        case 'bot_choice': {
          if (!this.accessControl.canPerform(decision.role, 'reply')) {
            await this.sendReply(toTarget, '❌ 您没有响应 Bot 决策卡片的权限。')
            return
          }
          const res = await this.botBridge.handleBotCardAction(
            payload,
            { account: userAccount, name: userName, role: decision.role },
            { toTarget, messageId: cardMsgId }
          )
          if (!res.ok && res.error) {
            await this.sendReply(toTarget, `⚠️ ${res.error}`)
          }
          return
        }
      }
    } catch (err) {
      const safeErr = formatError(err, dynamicSecrets)
      this.orca.log(`[router] Interactive card action "${payload.a}" failed: ${safeErr}`)
      await this.configStore
        .appendAuditLog({
          level: 'error',
          category: 'card',
          actor: userAccount,
          conversationId: conversationKey,
          message: `Card action "${payload.a}" failed`,
          detail: safeErr
        })
        .catch(() => {})
      await this.sendReply(toTarget, `❌ 执行卡片操作失败：${safeErr}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async registerRun(opts: {
    terminalId: string
    workspaceId: string
    bindingId: string
    kind: ConversationKind
    targetId: string
    sourceMessageId: string
    agent?: string
    senderAccount: string
  }): Promise<void> {
    if (!this.onRunStarted) return
    const runCtx: ActiveRunContext = {
      runId: `run_${crypto.randomUUID().replace(/-/g, '')}`,
      sessionKey: `${opts.kind}:${opts.targetId}:${opts.terminalId}`,
      terminalId: opts.terminalId,
      workspaceId: opts.workspaceId,
      bindingId: opts.bindingId,
      conversationKind: opts.kind,
      targetId: opts.targetId,
      sourceMessageId: opts.sourceMessageId,
      ...(opts.agent ? { agent: opts.agent } : {}),
      senderAccount: opts.senderAccount,
      startedAt: Date.now(),
      stepCount: 0
    }
    await this.onRunStarted(runCtx)
  }

  private async fetchRecentGroupHistorySafe(ctx: MessageContext): Promise<RecentHistoryItem[]> {
    if (ctx.kind !== 'group' || ctx.settings.recentGroupContextLimit <= 0) {
      return []
    }
    const client = this.tuituiManager.getClient()
    if (!client) return []
    try {
      const res = await client.im.getHistory(ctx.toTarget, {
        limit: ctx.settings.recentGroupContextLimit,
        compactForAgent: true
      })
      const msgs = Array.isArray(res.msgs) ? res.msgs : []
      // Exclude the current inbound message if already present in history
      return msgs.filter((m) => {
        if (!ctx.messageId) return true
        const rec = m as unknown as Record<string, unknown>
        return rec.msgid !== ctx.messageId
      })
    } catch (err) {
      this.orca.log(
        `[router] Graceful fallback: failed to fetch recent group history: ${formatError(err, ctx.dynamicSecrets)}`
      )
      return []
    }
  }

  private getSdkExtractor(): MessageExtractor | undefined {
    const client = this.tuituiManager.getClient()
    if (!client) return undefined
    return {
      renderMessageBody: (data) => client.event.renderMessageBody(data),
      getDetailedMessageMedia: (data) => client.event.getDetailedMessageMedia(data)
    }
  }

  private isSelfMessage(body: TuituiEventBody): boolean {
    return isSelfTuituiEvent(body, this.tuituiManager.getBotProfile())
  }

  private async sendReply(
    toTarget: ToTarget,
    text: string,
    referenceMessageId?: string
  ): Promise<void> {
    await this.tuituiManager
      .sendMarkdownOrAttachment(toTarget, text, { referenceMessageId })
      .catch((err) => {
        const msg = formatError(err, this.configStore.getCachedDynamicSecrets())
        this.orca.log(`[router] Failed to send reply: ${msg}`)
      })
  }

  private async sendPlainText(
    toTarget: ToTarget,
    text: string,
    referenceMessageId?: string
  ): Promise<void> {
    const client = this.tuituiManager.getClient()
    if (!client) return
    await client.im
      .sendText({
        to: toTarget,
        text,
        referenceMessageId
      })
      .catch(() => {})
  }

  private async lockCardSafe(
    toTarget: ToTarget,
    messageId: string | undefined,
    title: string,
    statusText: string,
    detail?: string
  ): Promise<void> {
    if (!messageId) return
    await this.tuituiManager
      .modifyInteractive(toTarget, messageId, buildLockedCard(title, statusText, detail))
      .catch((err) => {
        const msg = formatError(err, this.configStore.getCachedDynamicSecrets())
        this.orca.log(`[router] Failed to lock interactive card (${messageId}): ${msg}`)
      })
  }

  private pruneExpiredPendingMessages(now = Date.now()): void {
    for (const [id, msg] of this.pendingRouteMessages.entries()) {
      if (now >= msg.expiresAt) {
        this.pendingRouteMessages.delete(id)
      }
    }
    if (this.pendingRouteMessages.size > MAX_PENDING_ROUTE_MESSAGES) {
      const oldest = Array.from(this.pendingRouteMessages.values())
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, this.pendingRouteMessages.size - MAX_PENDING_ROUTE_MESSAGES)
      for (const item of oldest) {
        this.pendingRouteMessages.delete(item.id)
      }
    }
  }
}
