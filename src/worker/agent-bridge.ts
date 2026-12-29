import crypto from 'node:crypto'
import type {
  ToTarget,
  TuituiAgentContextTarget,
  TuituiAgentEventContext,
  TuituiBotClient
} from '@qihoo/tuitui-bot-sdk'
import type { Disposable, OrcaWorkerApi, PluginEvents, PluginHooks } from 'orca/worker'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type ActiveRunContext,
  type ConversationBinding,
  type FocusedWorkspaceSnapshot,
  type PluginSettings,
  type TeamsThreadBinding
} from '../shared/types.js'
import { buildAgentDoneCard, buildBlockedAgentCard } from './cards.js'
import type { ConfigStore } from './config-store.js'
import { conversationToImTarget, formatDuration, resolveOutcomeStyle } from './helpers.js'
import { redactObject, redactSecrets, stripAnsi, truncateText } from './redact.js'
import { LONG_MESSAGE_THRESHOLD, type TuituiManager } from './tuitui-manager.js'

export const DEFAULT_STALE_RUN_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours
export const DEFAULT_TRANSITION_DEDUPE_MS = 8 * 1000 // 8 seconds
export const DEFAULT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes

const MAX_TOOL_CALL_MAP_SIZE = 200
const MAX_PENDING_TOOL_QUEUE_PER_NAME = 50
const MAX_DEDUPE_ENTRIES = 400
const MAX_REPORT_PROMPT_CHARS = 4000
const MAX_REPORT_RESULT_CHARS = 4000
const MAX_REPORT_PARAM_STRING_CHARS = 2000
const WORKSPACE_CACHE_TTL_MS = 60 * 1000

type AgentStatusState = PluginEvents['agent.status.changed']['state']
type WorkspaceContextPayload = NonNullable<PluginEvents['workspace.changed']['context']>

interface TrackedRun {
  run: ActiveRunContext
  agentCtx: TuituiAgentEventContext | null
  toolCallByCallId: Map<string, string>
  pendingToolCallsByName: Map<string, string[]>
  registeredAt: number
  lastActivityAt: number
}

export interface AgentBridgeOptions {
  orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  configStore: ConfigStore
  tuituiManager: TuituiManager
  onFocusedWorkspaceChanged?: (snapshot: FocusedWorkspaceSnapshot | null) => void
  staleRunTtlMs?: number
  dedupeWindowMs?: number
  cleanupIntervalMs?: number
  now?: () => number
}

export interface PushSummaryResult {
  ok: boolean
  sentTo: number
  error?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeFilenameSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || fallback
}

function fallbackToTarget(settings: PluginSettings): ToTarget | null {
  const id = settings.defaultTargetId.trim()
  if (!id) return null
  if (settings.defaultTargetType === 'account') {
    return { accounts: [id] }
  }
  if (settings.defaultTargetType === 'group') {
    return { groupId: id }
  }
  return null
}

function buildAgentContextTarget(run: ActiveRunContext): TuituiAgentContextTarget | null {
  const targetId = run.targetId.trim()
  if (!targetId) return null
  if (run.conversationKind === 'direct') {
    return { type: 'direct', account: targetId }
  }
  if (run.conversationKind === 'group') {
    return { type: 'group', groupId: targetId }
  }
  if (run.conversationKind === 'channel') {
    const postId = run.sourceMessageId.trim()
    if (!postId) return null
    const parentPostId = run.parentPostId?.trim()
    return {
      type: 'channel',
      channelId: targetId,
      postId,
      ...(parentPostId && parentPostId !== postId ? { parentPostId } : {})
    }
  }
  return null
}

export class AgentBridge {
  private readonly orca: Pick<OrcaWorkerApi, 'host' | 'log'>
  private readonly configStore: ConfigStore
  private readonly tuituiManager: TuituiManager
  private readonly onFocusedWorkspaceChanged?: (snapshot: FocusedWorkspaceSnapshot | null) => void
  private readonly staleRunTtlMs: number
  private readonly dedupeWindowMs: number
  private readonly now: () => number

  private readonly activeRuns = new Map<string, TrackedRun>()
  private readonly paneStates = new Map<string, AgentStatusState>()
  private readonly recentTransitions = new Map<string, number>()
  private readonly workspaceNameCache = new Map<string, { name: string; fetchedAt: number }>()

  private focusedWorkspaceContext: WorkspaceContextPayload | null = null
  private focusedWorkspaceSnapshot: FocusedWorkspaceSnapshot | null = null
  private enableAgentReport = DEFAULT_PLUGIN_SETTINGS.enableAgentReport
  private settingsLoaded = false
  private settingsInitPromise: Promise<void>
  private settingsDisposable: Disposable | null = null
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private toolCallSeq = 0
  private disposed = false

  constructor(options: AgentBridgeOptions) {
    this.orca = options.orca
    this.configStore = options.configStore
    this.tuituiManager = options.tuituiManager
    this.onFocusedWorkspaceChanged = options.onFocusedWorkspaceChanged
    this.staleRunTtlMs = Math.max(60_000, options.staleRunTtlMs ?? DEFAULT_STALE_RUN_TTL_MS)
    this.dedupeWindowMs = Math.max(0, options.dedupeWindowMs ?? DEFAULT_TRANSITION_DEDUPE_MS)
    this.now = options.now ?? Date.now

    this.settingsInitPromise = this.refreshSettings()

    try {
      if (typeof this.configStore.onSettingsChanged === 'function') {
        this.settingsDisposable = this.configStore.onSettingsChanged((change) => {
          if (!change?.key || change.key === 'enableAgentReport') {
            void this.refreshSettings()
          }
        })
      }
    } catch {
      // Ignore if settings change subscription is unavailable in test mocks
    }

    const cleanupIntervalMs = Math.max(
      10_000,
      options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS
    )
    this.cleanupTimer = setInterval(() => {
      this.sweepStaleRuns()
    }, cleanupIntervalMs)
    if (typeof this.cleanupTimer === 'object' && typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref()
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & State Accessors
  // ---------------------------------------------------------------------------

  async refreshSettings(): Promise<void> {
    try {
      const settings = await this.configStore.getSettings()
      this.enableAgentReport = settings.enableAgentReport
    } catch {
      // Keep previous cached value on transient errors
    } finally {
      this.settingsLoaded = true
    }
  }

  getFocusedWorkspace(): FocusedWorkspaceSnapshot | null {
    return this.focusedWorkspaceSnapshot ? { ...this.focusedWorkspaceSnapshot } : null
  }

  getBlockedCount(): number {
    let count = 0
    for (const state of this.paneStates.values()) {
      if (state === 'blocked' || state === 'waiting') {
        count += 1
      }
    }
    return count
  }

  getActiveRun(terminalId: string): ActiveRunContext | undefined {
    const tracked = this.activeRuns.get(terminalId)
    return tracked ? { ...tracked.run } : undefined
  }

  listActiveRuns(): ActiveRunContext[] {
    return Array.from(this.activeRuns.values(), (entry) => ({ ...entry.run }))
  }

  sweepStaleRuns(currentTime = this.now()): number {
    let removed = 0
    for (const [terminalId, tracked] of this.activeRuns.entries()) {
      const lastTouch = Math.max(tracked.lastActivityAt, tracked.run.startedAt)
      if (currentTime - lastTouch > this.staleRunTtlMs) {
        this.activeRuns.delete(terminalId)
        removed += 1
      }
    }
    return removed
  }

  dispose(): void {
    this.disposed = true
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
    if (this.settingsDisposable) {
      try {
        this.settingsDisposable.dispose()
      } catch {
        // Ignore dispose errors
      }
      this.settingsDisposable = null
    }
    this.activeRuns.clear()
    this.paneStates.clear()
    this.recentTransitions.clear()
    this.workspaceNameCache.clear()
  }

  // ---------------------------------------------------------------------------
  // 1. Active Run Tracking (for Tuitui-triggered /openclaw/report)
  // ---------------------------------------------------------------------------

  registerRun(run: ActiveRunContext): void {
    const terminalId = run.terminalId.trim()
    if (!terminalId) return

    const ts = this.now()
    this.sweepStaleRuns(ts)

    const clonedRun: ActiveRunContext = {
      ...run,
      terminalId,
      startedAt: run.startedAt || ts,
      stepCount: run.stepCount ?? 0
    }

    const tracked: TrackedRun = {
      run: clonedRun,
      agentCtx: null,
      toolCallByCallId: new Map(),
      pendingToolCallsByName: new Map(),
      registeredAt: ts,
      lastActivityAt: ts
    }

    this.activeRuns.set(terminalId, tracked)

    if (this.settingsLoaded) {
      this.tryBuildContextAndReportReceived(tracked)
      return
    }

    void this.settingsInitPromise
      .then(() => {
        if (this.disposed) return
        // Only report if this tracked instance is still the active run for the terminal
        if (this.activeRuns.get(terminalId) !== tracked) return
        this.tryBuildContextAndReportReceived(tracked)
      })
      .catch(() => {})
  }

  clearRun(terminalId: string): void {
    if (!terminalId) return
    this.activeRuns.delete(terminalId)
  }

  private tryBuildContextAndReportReceived(tracked: TrackedRun): void {
    if (!this.enableAgentReport) return
    const client = this.getConnectedReportClient()
    if (!client) return

    const agentCtx = this.ensureAgentContext(client, tracked)
    if (!agentCtx) return

    try {
      client.agent.report.message_received(agentCtx)
      tracked.run.lastReportedAt = this.now()
      tracked.lastActivityAt = tracked.run.lastReportedAt
    } catch (err) {
      this.logError('agent.report.message_received', err)
    }
  }

  private getConnectedReportClient(): TuituiBotClient | null {
    const client = this.tuituiManager.getClient()
    if (!client) return null
    if (this.tuituiManager.getStatus() !== 'connected') return null
    return client
  }

  private ensureAgentContext(
    client: TuituiBotClient,
    tracked: TrackedRun
  ): TuituiAgentEventContext | null {
    if (tracked.agentCtx) return tracked.agentCtx
    const target = buildAgentContextTarget(tracked.run)
    const messageId = tracked.run.sourceMessageId.trim()
    if (!target || !messageId) return null

    try {
      const ctx = client.agent.buildContext({ target, messageId })
      tracked.agentCtx = ctx
      tracked.run.sessionKey = ctx.sessionKey
      if (ctx.runId) {
        tracked.run.runId = ctx.runId
      }
      return ctx
    } catch (err) {
      this.logError('agent.buildContext', err)
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Non-Blocking Hook Handlers (MUST return immediately in < 10ms)
  // ---------------------------------------------------------------------------

  onAgentPromptBefore(event: PluginHooks['agent.prompt.before']['event']): void {
    const terminalId = event?.terminalId
    if (!terminalId) return
    const tracked = this.activeRuns.get(terminalId)
    if (!tracked) return
    if (this.settingsLoaded && !this.enableAgentReport) return

    tracked.lastActivityAt = this.now()
    void this.dispatchPromptBefore(tracked, event).catch((err) => {
      this.logError('hook.agent.prompt.before', err)
    })
  }

  onAgentToolBefore(event: PluginHooks['agent.tool.before']['event']): void {
    const terminalId = event?.terminalId
    if (!terminalId) return
    const tracked = this.activeRuns.get(terminalId)
    if (!tracked) return
    if (this.settingsLoaded && !this.enableAgentReport) return

    tracked.lastActivityAt = this.now()
    const toolName = (event.tool || 'unknown_tool').trim() || 'unknown_tool'
    const toolCallId = this.allocateToolCallId(tracked, toolName, event.callId)

    void this.dispatchToolBefore(tracked, toolCallId, toolName, event).catch((err) => {
      this.logError('hook.agent.tool.before', err)
    })
  }

  onAgentToolAfter(event: PluginHooks['agent.tool.after']['event']): void {
    const terminalId = event?.terminalId
    if (!terminalId) return
    const tracked = this.activeRuns.get(terminalId)
    if (!tracked) return
    if (this.settingsLoaded && !this.enableAgentReport) return

    tracked.lastActivityAt = this.now()
    const toolName = (event.tool || 'unknown_tool').trim() || 'unknown_tool'
    const toolCallId = this.resolveToolCallId(tracked, toolName, event.callId)

    void this.dispatchToolAfter(tracked, toolCallId, toolName, event).catch((err) => {
      this.logError('hook.agent.tool.after', err)
    })
  }

  private allocateToolCallId(tracked: TrackedRun, toolName: string, callId?: string): string {
    const trimmedCallId = typeof callId === 'string' ? callId.trim() : ''
    if (trimmedCallId) {
      if (tracked.toolCallByCallId.size >= MAX_TOOL_CALL_MAP_SIZE) {
        const oldestKey = tracked.toolCallByCallId.keys().next().value
        if (oldestKey !== undefined) {
          tracked.toolCallByCallId.delete(oldestKey)
        }
      }
      tracked.toolCallByCallId.set(trimmedCallId, trimmedCallId)
      return trimmedCallId
    }

    const generatedId = this.nextToolCallId()
    let queue = tracked.pendingToolCallsByName.get(toolName)
    if (!queue) {
      queue = []
      tracked.pendingToolCallsByName.set(toolName, queue)
    }
    queue.push(generatedId)
    if (queue.length > MAX_PENDING_TOOL_QUEUE_PER_NAME) {
      queue.shift()
    }
    return generatedId
  }

  private resolveToolCallId(tracked: TrackedRun, toolName: string, callId?: string): string {
    const trimmedCallId = typeof callId === 'string' ? callId.trim() : ''
    if (trimmedCallId) {
      const existing = tracked.toolCallByCallId.get(trimmedCallId)
      tracked.toolCallByCallId.delete(trimmedCallId)
      return existing || trimmedCallId
    }

    const queue = tracked.pendingToolCallsByName.get(toolName)
    if (queue && queue.length > 0) {
      const reused = queue.shift()!
      if (queue.length === 0) {
        tracked.pendingToolCallsByName.delete(toolName)
      }
      return reused
    }

    return this.nextToolCallId()
  }

  private nextToolCallId(): string {
    this.toolCallSeq += 1
    return `tc_${this.toolCallSeq.toString(36)}_${crypto.randomBytes(4).toString('hex')}`
  }

  private async dispatchPromptBefore(
    tracked: TrackedRun,
    event: PluginHooks['agent.prompt.before']['event']
  ): Promise<void> {
    // Yield off the synchronous hook stack before any work
    await Promise.resolve()
    if (!this.settingsLoaded) {
      await this.settingsInitPromise
    }
    if (this.disposed || !this.enableAgentReport) return

    const client = this.getConnectedReportClient()
    if (!client) return
    const ctx = this.ensureAgentContext(client, tracked)
    if (!ctx) return

    const secrets = this.configStore.getCachedDynamicSecrets()
    const model = (event.agent || tracked.run.agent || 'orca-agent').trim() || 'orca-agent'
    const cleanedPrompt = truncateText(
      redactSecrets(stripAnsi(event.prompt ?? ''), secrets).trim(),
      MAX_REPORT_PROMPT_CHARS,
      'head'
    ).text
    const prompt = cleanedPrompt || '(empty prompt)'

    try {
      client.agent.report.llm_input(ctx, { model, prompt })
      const ts = this.now()
      tracked.run.lastReportedAt = ts
      tracked.run.stepCount += 1
      tracked.lastActivityAt = ts
    } catch (err) {
      this.logError('agent.report.llm_input', err)
    }
  }

  private async dispatchToolBefore(
    tracked: TrackedRun,
    toolCallId: string,
    toolName: string,
    event: PluginHooks['agent.tool.before']['event']
  ): Promise<void> {
    await Promise.resolve()
    if (!this.settingsLoaded) {
      await this.settingsInitPromise
    }
    if (this.disposed || !this.enableAgentReport) return

    const client = this.getConnectedReportClient()
    if (!client) return
    const ctx = this.ensureAgentContext(client, tracked)
    if (!ctx) return

    const secrets = this.configStore.getCachedDynamicSecrets()
    const redactedInput =
      event.input !== undefined
        ? redactObject(event.input, secrets, MAX_REPORT_PARAM_STRING_CHARS)
        : undefined
    const params: Record<string, unknown> | undefined = isPlainRecord(redactedInput)
      ? redactedInput
      : redactedInput !== undefined && redactedInput !== null
        ? { value: redactedInput }
        : undefined

    try {
      client.agent.report.before_tool_call(ctx, {
        toolCallId,
        toolName,
        ...(params ? { params } : {})
      })
      const ts = this.now()
      tracked.run.lastReportedAt = ts
      tracked.run.stepCount += 1
      tracked.lastActivityAt = ts
    } catch (err) {
      this.logError('agent.report.before_tool_call', err)
    }
  }

  private async dispatchToolAfter(
    tracked: TrackedRun,
    toolCallId: string,
    toolName: string,
    event: PluginHooks['agent.tool.after']['event']
  ): Promise<void> {
    await Promise.resolve()
    if (!this.settingsLoaded) {
      await this.settingsInitPromise
    }
    if (this.disposed || !this.enableAgentReport) return

    const client = this.getConnectedReportClient()
    if (!client) return
    const ctx = this.ensureAgentContext(client, tracked)
    if (!ctx) return

    const secrets = this.configStore.getCachedDynamicSecrets()
    const result = this.prepareToolResult(event.output, secrets)

    try {
      client.agent.report.after_tool_call(ctx, {
        toolCallId,
        toolName,
        result
      })
      const ts = this.now()
      tracked.run.lastReportedAt = ts
      tracked.run.stepCount += 1
      tracked.lastActivityAt = ts
    } catch (err) {
      this.logError('agent.report.after_tool_call', err)
    }
  }

  private prepareToolResult(output: unknown, secrets: readonly string[]): unknown {
    if (output === undefined) {
      return ''
    }
    if (typeof output === 'string') {
      return truncateText(
        redactSecrets(stripAnsi(output), secrets),
        MAX_REPORT_RESULT_CHARS,
        'tail'
      ).text
    }
    const redacted = redactObject(output, secrets, MAX_REPORT_PARAM_STRING_CHARS)
    try {
      const serialized = JSON.stringify(redacted)
      if (serialized && serialized.length > MAX_REPORT_RESULT_CHARS) {
        return truncateText(serialized, MAX_REPORT_RESULT_CHARS, 'tail').text
      }
    } catch {
      return truncateText(
        redactSecrets(String(output), secrets),
        MAX_REPORT_RESULT_CHARS,
        'tail'
      ).text
    }
    return redacted
  }

  // ---------------------------------------------------------------------------
  // 3. Orca Event Handlers
  // ---------------------------------------------------------------------------

  async onAgentStatusChanged(event: PluginEvents['agent.status.changed']): Promise<void> {
    const ts = this.now()
    const paneKey = event.paneKey || event.terminalId || event.workspaceId || 'unknown-pane'

    // 1. Track blocked/waiting count across panes and update Orca statusBar
    if (event.state === 'done') {
      this.paneStates.delete(paneKey)
    } else {
      this.paneStates.set(paneKey, event.state)
    }
    this.tuituiManager.setBlockedCount(this.getBlockedCount())

    // Only blocked, waiting, and done produce outbound actions/notifications
    if (event.state === 'working') {
      return
    }

    // 2. Deduplicate rapid identical (paneKey, state) transitions within 8 seconds
    if (this.isDuplicateTransition(paneKey, event.state, ts)) {
      return
    }

    this.sweepStaleRuns(ts)

    const workspaceId = event.workspaceListId ?? event.workspaceId ?? undefined
    const settings = await this.configStore.getSettings()
    this.enableAgentReport = settings.enableAgentReport
    this.settingsLoaded = true

    if (event.state === 'done') {
      await this.handleAgentDone(event, workspaceId, settings, ts)
      return
    }

    if (event.state === 'blocked' || event.state === 'waiting') {
      await this.handleAgentBlockedOrWaiting(event, workspaceId, settings)
    }
  }

  private isDuplicateTransition(paneKey: string, state: AgentStatusState, now: number): boolean {
    const key = `${paneKey}::${state}`
    const prev = this.recentTransitions.get(key)
    if (prev !== undefined && now - prev < this.dedupeWindowMs) {
      return true
    }
    this.recentTransitions.set(key, now)

    if (this.recentTransitions.size > MAX_DEDUPE_ENTRIES) {
      const cutoff = now - this.dedupeWindowMs * 2
      for (const [entryKey, entryTs] of this.recentTransitions.entries()) {
        if (entryTs < cutoff) {
          this.recentTransitions.delete(entryKey)
        }
      }
    }
    return false
  }

  private async handleAgentDone(
    event: PluginEvents['agent.status.changed'],
    workspaceId: string | undefined,
    settings: PluginSettings,
    now: number
  ): Promise<void> {
    const terminalId = event.terminalId
    const tracked = terminalId ? this.activeRuns.get(terminalId) : undefined

    // Always remove completed run from activeRuns and report agent_end if enabled
    if (tracked && terminalId) {
      this.activeRuns.delete(terminalId)
      if (settings.enableAgentReport) {
        const client = this.tuituiManager.getClient()
        if (client) {
          const ctx = this.ensureAgentContext(client, tracked)
          if (ctx) {
            try {
              client.agent.report.agent_end(ctx)
            } catch (err) {
              this.logError('agent.report.agent_end', err)
            }
          }
        }
      }
    }

    const client = this.tuituiManager.getClient()
    if (!client) return

    const [secrets, bindings, teamsThread] = await Promise.all([
      this.configStore.getAllDynamicSecrets(),
      workspaceId ? this.configStore.findBindingsByWorkspace(workspaceId) : Promise.resolve([]),
      terminalId ? this.configStore.findTeamsThreadByTerminal(terminalId) : Promise.resolve(undefined)
    ])

    const [workspaceName, agentName, tailOutput] = await Promise.all([
      this.resolveWorkspaceName(workspaceId, bindings, event.title),
      this.resolveAgentName(workspaceId, terminalId, tracked?.run.agent ?? teamsThread?.agent, event.title),
      this.readTerminalTail(terminalId, 120, secrets)
    ])

    const outcome = event.mainAgent?.outcome
    const durationMs = tracked?.run.startedAt ? Math.max(0, now - tracked.run.startedAt) : undefined
    const effectiveTerminalId = terminalId ?? event.paneKey
    const filename = `agent-${sanitizeFilenameSlug(workspaceName, 'workspace')}-${sanitizeFilenameSlug(effectiveTerminalId, 'term')}.log`
    const isLongOutput = tailOutput.length > LONG_MESSAGE_THRESHOLD

    // Flip original IM message emoji 👀 -> ✅ if tracked from direct/group chat
    if (tracked && tracked.run.conversationKind !== 'channel' && tracked.run.sourceMessageId) {
      const originTarget = conversationToImTarget(tracked.run.conversationKind, tracked.run.targetId)
      if (originTarget) {
        await this.tuituiManager.markImMessageDone(originTarget, tracked.run.sourceMessageId)
      }
    }

    // 1. Update Teams thread placeholder post if this terminal belongs to a TeamsThreadBinding
    if (teamsThread) {
      const emojiPostId =
        tracked?.run.conversationKind === 'channel' && tracked.run.sourceMessageId
          ? tracked.run.sourceMessageId
          : teamsThread.postId
      await this.finalizeTeamsThreadOnDone(client, teamsThread, {
        workspaceName,
        agentName,
        outcome,
        durationMs,
        tailOutput,
        filename,
        isLongOutput,
        emojiPostId
      })
    }

    // 2. Notify bound conversations (or global fallback target) if notifyOnDone is enabled
    if (!settings.notifyOnDone) return

    const doneCard = buildAgentDoneCard({
      workspaceName,
      terminalId: effectiveTerminalId,
      agent: agentName,
      outcome,
      durationMs,
      summary: tailOutput,
      attachedLogFilename: isLongOutput ? filename : undefined,
      dynamicSecrets: secrets
    })
    const doneMarkdown = this.formatDoneMarkdown({
      workspaceName,
      agentName,
      outcome,
      durationMs,
      tailOutput,
      filename,
      isLongOutput
    })

    const eligibleBindings = bindings.filter(
      (b) =>
        b.notifyStates.includes('done') &&
        !(teamsThread && b.kind === 'channel' && b.id === teamsThread.bindingId)
    )

    let deliveredCount = 0

    if (eligibleBindings.length > 0) {
      for (const binding of eligibleBindings) {
        try {
          if (binding.kind === 'channel') {
            if (!binding.teamId) continue
            await this.tuituiManager.sendMarkdownOrAttachment(null, doneMarkdown, {
              filename,
              teamsTarget: {
                teamId: binding.teamId,
                channelId: binding.targetId
              }
            })
            deliveredCount += 1
          } else {
            const target = conversationToImTarget(binding.kind, binding.targetId)
            if (!target) continue
            await this.sendDoneCardWithOptionalLog(
              client,
              target,
              doneCard,
              isLongOutput ? tailOutput : null,
              filename
            )
            deliveredCount += 1
          }
        } catch (err) {
          this.logError(`notifyDone(${binding.id})`, err)
        }
      }
    } else if (bindings.length === 0 && !teamsThread) {
      const fallback = fallbackToTarget(settings)
      if (fallback) {
        try {
          await this.sendDoneCardWithOptionalLog(
            client,
            fallback,
            doneCard,
            isLongOutput ? tailOutput : null,
            filename
          )
          deliveredCount += 1
        } catch (err) {
          this.logError('notifyDone(fallback)', err)
        }
      }
    }

    if (deliveredCount > 0 || teamsThread) {
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'agent',
          message: `Agent finished in ${workspaceName}${agentName ? ` (${agentName})` : ''}`,
          ...(workspaceId ? { workspaceId } : {}),
          ...(terminalId ? { terminalId } : {}),
          detail: `outcome=${outcome ?? 'success'}, notified=${deliveredCount}${teamsThread ? ', teamsThread=updated' : ''}`
        })
        .catch(() => {})
    }
  }

  private async finalizeTeamsThreadOnDone(
    client: TuituiBotClient,
    thread: TeamsThreadBinding,
    info: {
      workspaceName: string
      agentName?: string
      outcome?: string
      durationMs?: number
      tailOutput: string
      filename: string
      isLongOutput: boolean
      emojiPostId: string
    }
  ): Promise<void> {
    const postText = this.formatDoneMarkdown({
      workspaceName: info.workspaceName,
      agentName: info.agentName,
      outcome: info.outcome,
      durationMs: info.durationMs,
      tailOutput: info.isLongOutput
        ? truncateText(info.tailOutput, 1500, 'tail').text
        : info.tailOutput,
      filename: info.filename,
      isLongOutput: info.isLongOutput
    })

    try {
      if (thread.replyPostId) {
        try {
          await client.teams.editPost({
            teamId: thread.teamId,
            channelId: thread.channelId,
            postId: thread.replyPostId,
            text: postText
          })
        } catch (editErr) {
          this.logError('teams.editPost(done)', editErr)
          await client.teams.sendPost({
            teamId: thread.teamId,
            channelId: thread.channelId,
            parentId: thread.postId,
            text: postText
          })
        }
      } else {
        await client.teams.sendPost({
          teamId: thread.teamId,
          channelId: thread.channelId,
          parentId: thread.postId,
          text: postText
        })
      }

      if (info.isLongOutput) {
        const data = new Uint8Array(Buffer.from(info.tailOutput, 'utf8'))
        await client.teams.sendFile({
          teamId: thread.teamId,
          channelId: thread.channelId,
          parentId: thread.postId,
          text: `📎 完整输出日志 (\`${info.filename}\`, ${info.tailOutput.length} 字符)`,
          source: {
            data,
            filename: info.filename,
            contentType: 'text/plain; charset=utf-8'
          },
          filename: info.filename,
          contentType: 'text/plain; charset=utf-8'
        })
      }
    } catch (err) {
      this.logError('finalizeTeamsThreadOnDone', err)
    }

    // Flip the exact triggering Teams post emoji 👀 -> ✅
    await this.tuituiManager.markTeamsPostDone(thread.teamId, thread.channelId, info.emojiPostId)
  }

  private async sendDoneCardWithOptionalLog(
    client: TuituiBotClient,
    target: ToTarget,
    card: ReturnType<typeof buildAgentDoneCard>,
    fullLogText: string | null,
    filename: string
  ): Promise<void> {
    await this.tuituiManager.sendInteractive(target, card)
    if (fullLogText) {
      const data = new Uint8Array(Buffer.from(fullLogText, 'utf8'))
      await client.im.sendFile({
        to: target,
        source: {
          data,
          filename,
          contentType: 'text/plain; charset=utf-8'
        },
        filename,
        contentType: 'text/plain; charset=utf-8'
      })
    }
  }

  private async handleAgentBlockedOrWaiting(
    event: PluginEvents['agent.status.changed'],
    workspaceId: string | undefined,
    settings: PluginSettings
  ): Promise<void> {
    if (!settings.notifyOnBlocked) return
    const client = this.tuituiManager.getClient()
    if (!client) return

    const state = event.state === 'waiting' ? 'waiting' : 'blocked'
    const terminalId = event.terminalId
    const tracked = terminalId ? this.activeRuns.get(terminalId) : undefined

    const [secrets, bindings, teamsThread] = await Promise.all([
      this.configStore.getAllDynamicSecrets(),
      workspaceId ? this.configStore.findBindingsByWorkspace(workspaceId) : Promise.resolve([]),
      terminalId ? this.configStore.findTeamsThreadByTerminal(terminalId) : Promise.resolve(undefined)
    ])

    const [workspaceName, agentName, tailOutput] = await Promise.all([
      this.resolveWorkspaceName(workspaceId, bindings, event.title),
      this.resolveAgentName(workspaceId, terminalId, tracked?.run.agent ?? teamsThread?.agent, event.title),
      this.readTerminalTail(terminalId, 80, secrets)
    ])

    const effectiveTerminalId = terminalId ?? event.paneKey
    const card = buildBlockedAgentCard({
      workspaceName,
      workspaceId,
      terminalId: effectiveTerminalId,
      agent: agentName,
      state,
      tailOutput,
      dynamicSecrets: secrets
    })
    const blockedMarkdown = this.formatBlockedMarkdown({
      workspaceName,
      agentName,
      state,
      terminalId: effectiveTerminalId,
      tailOutput
    })

    let deliveredCount = 0

    // 1. Reply in bound Teams thread asking for human input
    if (teamsThread) {
      try {
        await client.teams.sendPost({
          teamId: teamsThread.teamId,
          channelId: teamsThread.channelId,
          parentId: teamsThread.postId,
          text: blockedMarkdown
        })
        deliveredCount += 1
      } catch (err) {
        this.logError('teams.sendPost(blocked)', err)
      }
    }

    // 2. Send interactive card to bound conversations whose notifyStates includes state
    const eligibleBindings = bindings.filter(
      (b) =>
        b.notifyStates.includes(state) &&
        !(teamsThread && b.kind === 'channel' && b.id === teamsThread.bindingId)
    )

    if (eligibleBindings.length > 0) {
      for (const binding of eligibleBindings) {
        try {
          if (binding.kind === 'channel') {
            if (!binding.teamId) continue
            await client.teams.sendPost({
              teamId: binding.teamId,
              channelId: binding.targetId,
              text: blockedMarkdown
            })
            deliveredCount += 1
          } else {
            const target = conversationToImTarget(binding.kind, binding.targetId)
            if (!target) continue
            await this.tuituiManager.sendInteractive(target, card)
            deliveredCount += 1
          }
        } catch (err) {
          this.logError(`notifyBlocked(${binding.id})`, err)
        }
      }
    } else if (bindings.length === 0 && !teamsThread) {
      const fallback = fallbackToTarget(settings)
      if (fallback) {
        try {
          await this.tuituiManager.sendInteractive(fallback, card)
          deliveredCount += 1
        } catch (err) {
          this.logError('notifyBlocked(fallback)', err)
        }
      }
    }

    if (deliveredCount > 0) {
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'agent',
          message: `Agent ${state} in ${workspaceName}${agentName ? ` (${agentName})` : ''}`,
          ...(workspaceId ? { workspaceId } : {}),
          ...(terminalId ? { terminalId } : {}),
          detail: `notified=${deliveredCount}`
        })
        .catch(() => {})
    }
  }

  async onWorkspaceCreated(event: PluginEvents['workspace.created']): Promise<void> {
    const settings = await this.configStore.getSettings()
    this.enableAgentReport = settings.enableAgentReport
    this.settingsLoaded = true

    if (!settings.notifyOnWorkspace) return
    if (!this.tuituiManager.getClient()) return
    const target = fallbackToTarget(settings)
    if (!target) return

    const secrets = await this.configStore.getAllDynamicSecrets()
    const wsId = event.workspaceListId ?? event.workspaceId
    const safePath = redactSecrets(event.path || '', secrets)
    const lines = [
      `📁 **Orca 工作区已创建** (${event.kind})`,
      `- Workspace: \`${wsId}\``,
      ...(event.branch ? [`- Branch: \`${event.branch}\``] : []),
      ...(safePath ? [`- Path: \`${safePath}\``] : [])
    ]

    try {
      await this.tuituiManager.sendMarkdownOrAttachment(target, lines.join('\n'))
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'system',
          message: `Notified workspace created: ${wsId}`,
          workspaceId: wsId
        })
        .catch(() => {})
    } catch (err) {
      this.logError('onWorkspaceCreated', err)
    }
  }

  async onWorkspaceRemoved(event: PluginEvents['workspace.removed']): Promise<void> {
    const settings = await this.configStore.getSettings()
    this.enableAgentReport = settings.enableAgentReport
    this.settingsLoaded = true

    const wsId = event.workspaceListId ?? event.workspaceId
    this.workspaceNameCache.delete(wsId)

    if (!settings.notifyOnWorkspace) return
    if (!this.tuituiManager.getClient()) return
    const target = fallbackToTarget(settings)
    if (!target) return

    const secrets = await this.configStore.getAllDynamicSecrets()
    const safePath = redactSecrets(event.path || '', secrets)
    const lines = [
      `🗑️ **Orca 工作区已移除** (${event.kind})`,
      `- Workspace: \`${wsId}\``,
      ...(safePath ? [`- Path: \`${safePath}\``] : [])
    ]

    try {
      await this.tuituiManager.sendMarkdownOrAttachment(target, lines.join('\n'))
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'system',
          message: `Notified workspace removed: ${wsId}`,
          workspaceId: wsId
        })
        .catch(() => {})
    } catch (err) {
      this.logError('onWorkspaceRemoved', err)
    }
  }

  async onWorkspaceChanged(event: PluginEvents['workspace.changed']): Promise<void> {
    const context = event?.context ?? null
    this.focusedWorkspaceContext = context
    if (context) {
      this.focusedWorkspaceSnapshot = {
        ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
        displayName: context.displayName,
        branch: context.branch,
        terminalCount: Array.isArray(context.terminals) ? context.terminals.length : 0
      }
      if (context.workspaceId && context.displayName) {
        this.workspaceNameCache.set(context.workspaceId, {
          name: context.displayName,
          fetchedAt: this.now()
        })
      }
    } else {
      this.focusedWorkspaceSnapshot = null
    }

    if (this.onFocusedWorkspaceChanged) {
      try {
        this.onFocusedWorkspaceChanged(this.getFocusedWorkspace())
      } catch {
        // Isolate listener failures
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Push Current Workspace Summary Helper
  // ---------------------------------------------------------------------------

  async pushFocusedWorkspaceSummary(): Promise<PushSummaryResult> {
    const client = this.tuituiManager.getClient()
    if (!client) {
      return { ok: false, sentTo: 0, error: 'Tuitui client is not connected.' }
    }

    let context: WorkspaceContextPayload | null = null
    if (this.orca.host.has('workspace.readContext')) {
      try {
        context = await this.orca.host.call('workspace.readContext')
      } catch (err) {
        this.logError('workspace.readContext', err)
      }
    }
    if (!context) {
      context = this.focusedWorkspaceContext
    }
    if (!context) {
      return { ok: false, sentTo: 0, error: 'No focused Orca workspace found.' }
    }

    // Keep cached focused workspace snapshot fresh
    await this.onWorkspaceChanged({ context })

    const [settings, secrets] = await Promise.all([
      this.configStore.getSettings(),
      this.configStore.getAllDynamicSecrets()
    ])
    this.enableAgentReport = settings.enableAgentReport
    this.settingsLoaded = true

    const workspaceId = context.workspaceId
    const bindings = workspaceId ? await this.configStore.findBindingsByWorkspace(workspaceId) : []

    let agents: {
      terminalId: string | null
      title: string | null
      agent: string | null
      state: AgentStatusState
      stateStartedAt: number
      sessionId?: string | null
      task?: { title: string } | null
    }[] = []

    if (this.orca.host.has('agents.list')) {
      try {
        const res = await this.orca.host.call(
          'agents.list',
          workspaceId ? { workspaceId } : undefined
        )
        agents = res?.agents ?? []
      } catch (err) {
        this.logError('agents.list', err)
      }
    }

    // Pick best active terminal for tail output
    const activeTerminalId =
      agents.find((a) => (a.state === 'blocked' || a.state === 'waiting') && a.terminalId)
        ?.terminalId ??
      agents.find((a) => a.state === 'working' && a.terminalId)?.terminalId ??
      agents.find((a) => a.terminalId)?.terminalId ??
      context.terminals[0]?.id

    const tailOutput = await this.readTerminalTail(activeTerminalId, 60, secrets)

    const summaryLines: string[] = [
      `📊 **Orca 工作区摘要：${context.displayName}**`,
      `- 分支: \`${context.branch || '(none)'}\``,
      ...(workspaceId ? [`- Workspace ID: \`${workspaceId}\``] : []),
      `- 终端数: ${context.terminals.length}`
    ]

    if (agents.length > 0) {
      summaryLines.push('', '**活跃 Agent：**')
      for (const a of agents.slice(0, 10)) {
        const label = a.agent || a.title || 'agent'
        const taskPart = a.task?.title ? ` — ${truncateText(a.task.title, 80, 'head').text}` : ''
        const termPart = a.terminalId ? ` (\`${a.terminalId.slice(0, 8)}\`)` : ''
        summaryLines.push(`- [${a.state}] **${label}**${termPart}${taskPart}`)
      }
    } else {
      summaryLines.push('- Agent: 当前无活跃 Agent')
    }

    if (tailOutput) {
      const preview = truncateText(tailOutput, 1200, 'tail').text
      summaryLines.push('', '**最近终端输出：**', '```', preview, '```')
    }

    const summaryText = summaryLines.join('\n')
    const filename = `summary-${sanitizeFilenameSlug(context.displayName, 'workspace')}.log`

    let sentTo = 0
    let lastError: string | undefined

    if (bindings.length > 0) {
      for (const binding of bindings) {
        try {
          if (binding.kind === 'channel') {
            if (!binding.teamId) continue
            await this.tuituiManager.sendMarkdownOrAttachment(null, summaryText, {
              filename,
              teamsTarget: {
                teamId: binding.teamId,
                channelId: binding.targetId
              }
            })
            sentTo += 1
          } else {
            const target = conversationToImTarget(binding.kind, binding.targetId)
            if (!target) continue
            await this.tuituiManager.sendMarkdownOrAttachment(target, summaryText, { filename })
            sentTo += 1
          }
        } catch (err) {
          lastError = redactSecrets(err instanceof Error ? err.message : String(err), secrets)
          this.logError(`pushSummary(${binding.id})`, err)
        }
      }
    } else {
      const fallback = fallbackToTarget(settings)
      if (!fallback) {
        return {
          ok: false,
          sentTo: 0,
          error: 'No bound conversations for this workspace and no fallback target configured.'
        }
      }
      try {
        await this.tuituiManager.sendMarkdownOrAttachment(fallback, summaryText, { filename })
        sentTo += 1
      } catch (err) {
        lastError = redactSecrets(err instanceof Error ? err.message : String(err), secrets)
        this.logError('pushSummary(fallback)', err)
      }
    }

    if (sentTo > 0) {
      await this.configStore
        .appendAuditLog({
          level: 'info',
          category: 'agent',
          message: `Pushed summary for ${context.displayName} to ${sentTo} target(s)`,
          ...(workspaceId ? { workspaceId } : {})
        })
        .catch(() => {})
      return { ok: true, sentTo }
    }

    return {
      ok: false,
      sentTo: 0,
      error: lastError ?? 'Failed to send workspace summary.'
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Formatting & Host Helpers
  // ---------------------------------------------------------------------------

  private async readTerminalTail(
    terminalId: string | undefined,
    maxLines: number,
    secrets: readonly string[]
  ): Promise<string> {
    if (!terminalId || !this.orca.host.has('terminal.read')) {
      return ''
    }
    try {
      const res = await this.orca.host.call('terminal.read', { terminalId, maxLines })
      const joined = Array.isArray(res?.lines) ? res.lines.join('\n') : ''
      const cleaned = stripAnsi(joined).trim()
      return redactSecrets(cleaned, secrets)
    } catch (err) {
      this.logError('terminal.read', err)
      return ''
    }
  }

  private async resolveWorkspaceName(
    workspaceId: string | undefined,
    bindings: readonly ConversationBinding[],
    fallbackTitle?: string
  ): Promise<string> {
    if (workspaceId) {
      const boundName = bindings.find((b) => b.workspaceName?.trim())?.workspaceName?.trim()
      if (boundName) return boundName

      if (
        this.focusedWorkspaceSnapshot?.workspaceId === workspaceId &&
        this.focusedWorkspaceSnapshot.displayName
      ) {
        return this.focusedWorkspaceSnapshot.displayName
      }

      const cached = this.workspaceNameCache.get(workspaceId)
      if (cached && this.now() - cached.fetchedAt < WORKSPACE_CACHE_TTL_MS) {
        return cached.name
      }

      if (this.orca.host.has('workspace.list')) {
        try {
          const list = await this.orca.host.call('workspace.list', { includeStatus: false })
          const ts = this.now()
          for (const ws of list?.workspaces ?? []) {
            if (ws.id && ws.name) {
              this.workspaceNameCache.set(ws.id, { name: ws.name, fetchedAt: ts })
            }
          }
          const found = this.workspaceNameCache.get(workspaceId)
          if (found) return found.name
        } catch {
          // Non-fatal fallback
        }
      }
    }

    return fallbackTitle?.trim() || workspaceId || 'Orca Workspace'
  }

  private async resolveAgentName(
    workspaceId: string | undefined,
    terminalId: string | undefined,
    knownAgent: string | undefined,
    eventTitle?: string
  ): Promise<string | undefined> {
    if (knownAgent?.trim()) return knownAgent.trim()

    if (terminalId && this.orca.host.has('agents.list')) {
      try {
        const res = await this.orca.host.call(
          'agents.list',
          workspaceId ? { workspaceId } : undefined
        )
        const matched = res?.agents?.find((a) => a.terminalId === terminalId)
        if (matched?.agent?.trim()) {
          return matched.agent.trim()
        }
      } catch {
        // Non-fatal fallback
      }
    }

    const trimmedTitle = eventTitle?.trim()
    return trimmedTitle || undefined
  }

  private formatDoneMarkdown(opts: {
    workspaceName: string
    agentName?: string
    outcome?: string
    durationMs?: number
    tailOutput: string
    filename: string
    isLongOutput: boolean
  }): string {
    const { badge } = resolveOutcomeStyle(opts.outcome)
    const metaParts = [opts.workspaceName]
    if (opts.agentName) metaParts.push(opts.agentName)
    const dur = formatDuration(opts.durationMs)
    if (dur) metaParts.push(`耗时 ${dur}`)

    const lines: string[] = [`**${badge}** · ${metaParts.join(' · ')}`]
    if (opts.tailOutput) {
      lines.push('', '```', opts.tailOutput, '```')
    } else {
      lines.push('', '任务已结束。')
    }
    if (opts.isLongOutput) {
      lines.push('', `📎 完整输出已作为附件发送: \`${opts.filename}\``)
    }
    return lines.join('\n')
  }

  private formatBlockedMarkdown(opts: {
    workspaceName: string
    agentName?: string
    state: 'blocked' | 'waiting'
    terminalId: string
    tailOutput: string
  }): string {
    const stateLabel = opts.state === 'waiting' ? '等待输入' : '等待确认'
    const header = opts.agentName
      ? `${opts.workspaceName} · ${opts.agentName}`
      : opts.workspaceName
    const lines: string[] = [
      `⚠️ **Agent ${stateLabel}** · ${header}`,
      'Agent 需要人工确认或输入，请在此回复内容（如 `y` / `n` 或自定义回复）：'
    ]
    if (opts.tailOutput) {
      const preview = truncateText(opts.tailOutput, 1200, 'tail').text
      lines.push('', '```', preview, '```')
    }
    lines.push('', `_Terminal: ${opts.terminalId}_`)
    return lines.join('\n')
  }

  private logError(context: string, err: unknown): void {
    const raw = err instanceof Error ? err.message : String(err)
    const safe = redactSecrets(raw, this.configStore.getCachedDynamicSecrets())
    this.orca.log(`[agent-bridge][error] ${context}: ${safe}`)
  }
}
