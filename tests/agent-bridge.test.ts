import type { TuituiBotClient } from '@qihoo/tuitui-bot-sdk'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  STORAGE_KEY_BINDINGS,
  STORAGE_KEY_TEAMS_THREADS
} from '../src/worker/config-store.js'
import * as workerModule from '../src/worker/index.js'
import {
  getActiveWorkerRuntime,
  setWorkerTestOverrides
} from '../src/worker/index.js'
import type { TuituiClientFactory } from '../src/worker/tuitui-manager.js'

interface MockSdkLog {
  reports: Array<{ kind: string; ctx: unknown; data?: unknown }>
  sendInteractive: Array<{ to: unknown; interactive: { head?: { text?: string }; body?: { content?: string } } }>
  sendFile: Array<{ to: unknown; filename?: string }>
  emojiReaction: Array<{ to: unknown; messageId: string; emoji: string; cancel?: boolean }>
  teamsSendPost: Array<{ teamId: string; channelId: string; parentId?: string; text: string }>
  teamsEditPost: Array<{ teamId: string; channelId: string; postId: string; text: string }>
  teamsSendFile: Array<{ teamId: string; channelId: string; filename?: string }>
  teamsEmojiReaction: Array<{ postId: string; emoji: string; cancel?: boolean }>
}

function createMockTuituiFactory(): {
  factory: TuituiClientFactory
  calls: MockSdkLog
} {
  const calls: MockSdkLog = {
    reports: [],
    sendInteractive: [],
    sendFile: [],
    emojiReaction: [],
    teamsSendPost: [],
    teamsEditPost: [],
    teamsSendFile: [],
    teamsEmojiReaction: []
  }

  const factory: TuituiClientFactory = () => {
    const mockClient = {
      im: {
        sendText: async () => ({ errcode: 0, msgid: 'im_txt_1' }),
        sendInteractive: async (p: MockSdkLog['sendInteractive'][number]) => {
          calls.sendInteractive.push(p)
          return { errcode: 0, msgid: `card_${calls.sendInteractive.length}` }
        },
        modifyInteractive: async () => ({ errcode: 0 }),
        sendFile: async (p: MockSdkLog['sendFile'][number]) => {
          calls.sendFile.push(p)
          return { errcode: 0 }
        },
        emojiReaction: async (p: MockSdkLog['emojiReaction'][number]) => {
          calls.emojiReaction.push(p)
          return { errcode: 0 }
        },
        getHistory: async () => ({ msgs: [] })
      },
      teams: {
        sendPost: async (p: MockSdkLog['teamsSendPost'][number]) => {
          calls.teamsSendPost.push(p)
          return { errcode: 0, post_id: `tp_${calls.teamsSendPost.length}` }
        },
        editPost: async (p: MockSdkLog['teamsEditPost'][number]) => {
          calls.teamsEditPost.push(p)
          return { errcode: 0 }
        },
        sendFile: async (p: MockSdkLog['teamsSendFile'][number]) => {
          calls.teamsSendFile.push(p)
          return { errcode: 0 }
        },
        emojiReaction: async (p: MockSdkLog['teamsEmojiReaction'][number]) => {
          calls.teamsEmojiReaction.push(p)
          return { errcode: 0 }
        },
        getPostChainForAgent: async () => []
      },
      property: {
        info: async () => ({ uid: 'bot_1', name: 'OrcaTestBot', account: 'orca_test_bot' }),
        setShortcutCommands: async () => ({ errcode: 0 })
      },
      event: {
        subscribe: (handlers: { onConnected?: () => void }) => {
          // Immediately notify connected in microtask so autoConnect transitions cleanly
          queueMicrotask(() => handlers.onConnected?.())
          return { unsubscribe: () => {} }
        }
      },
      agent: {
        buildContext: ({ target, messageId }: { target: unknown; messageId: string }) => ({
          sessionKey: `sess:${JSON.stringify(target)}`,
          runId: 'run_sdk_1',
          messageId
        }),
        report: {
          message_received: (ctx: unknown) => {
            calls.reports.push({ kind: 'message_received', ctx })
          },
          llm_input: (ctx: unknown, data: unknown) => {
            calls.reports.push({ kind: 'llm_input', ctx, data })
          },
          before_tool_call: (ctx: unknown, data: unknown) => {
            calls.reports.push({ kind: 'before_tool_call', ctx, data })
          },
          after_tool_call: (ctx: unknown, data: unknown) => {
            calls.reports.push({ kind: 'after_tool_call', ctx, data })
          },
          agent_end: (ctx: unknown) => {
            calls.reports.push({ kind: 'agent_end', ctx })
          }
        }
      }
    } as unknown as TuituiBotClient
    return mockClient
  }

  return { factory, calls }
}

describe('Worker & AgentBridge integration (mountWorker)', () => {
  test('hooks return immediately and report redacted steps to /openclaw/report; blocked/done/Teams/fallback work with zero refusals', async () => {
    const { factory, calls } = createMockTuituiFactory()
    let currentTime = 1_700_000_000_000
    let terminalOutputLines = ['Running checks...', 'Need approval (y/n)?']

    const host = mockHost({
      settings: {
        appId: 'app_bridge_test',
        autoConnect: true,
        enableMcpServer: false,
        enableAgentReport: true,
        notifyOnBlocked: true,
        notifyOnDone: true,
        defaultTargetType: 'account',
        defaultTargetId: 'fallback_owner'
      },
      secrets: {
        app_secret: 'super_secret_bridge_token_123'
      },
      storage: {
        [STORAGE_KEY_BINDINGS]: [
          {
            id: 'direct:alice',
            kind: 'direct',
            targetId: 'alice',
            label: 'Alice',
            mode: 'workspace',
            workspaceId: 'ws_bound',
            workspaceName: 'BoundRepo',
            notifyStates: ['blocked', 'waiting', 'done'],
            updatedAt: 1000
          }
        ],
        [STORAGE_KEY_TEAMS_THREADS]: [
          {
            postId: 'root_post_99',
            teamId: 'team_9',
            channelId: 'chan_9',
            bindingId: 'channel:team_9:chan_9',
            workspaceId: 'ws_teams',
            terminalId: 'term_teams',
            replyPostId: 'placeholder_99',
            agent: 'claude',
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
        ]
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': {
          workspaces: [
            {
              id: 'ws_bound',
              kind: 'worktree',
              name: 'BoundRepo',
              path: '/repo/bound',
              branch: 'main',
              hostId: 'local'
            },
            {
              id: 'ws_unbound',
              kind: 'worktree',
              name: 'UnboundRepo',
              path: '/repo/unbound',
              branch: 'dev',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term_1',
              title: 'claude',
              agent: 'claude',
              state: 'working',
              stateStartedAt: 1000
            }
          ]
        },
        'terminal.read': () => ({ lines: terminalOutputLines, truncated: false }),
        'statusBar.update': { ok: true }
      }
    })

    setWorkerTestOverrides({
      clientFactory: factory,
      startMcpServer: false,
      dedupeWindowMs: 8000,
      now: () => currentTime
    })

    const w = await mountWorker(workerModule, { host })
    try {
      // Wait a microtask tick for mock onConnected
      await new Promise((r) => setTimeout(r, 20))

      const runtime = getActiveWorkerRuntime()
      assert.ok(runtime)
      assert.equal(runtime.tuituiManager.getStatus(), 'connected')

      // Register an active Tuitui-triggered run on term_1
      runtime.agentBridge.registerRun({
        runId: 'run_local_1',
        sessionKey: 'direct:alice:term_1',
        terminalId: 'term_1',
        workspaceId: 'ws_bound',
        bindingId: 'direct:alice',
        conversationKind: 'direct',
        targetId: 'alice',
        sourceMessageId: 'src_msg_1',
        agent: 'claude',
        senderAccount: 'alice',
        startedAt: currentTime,
        stepCount: 0
      })

      // 1. Fire all 3 hooks: must continue immediately & report redacted steps
      const promptDecision = await w.hooks.fire('agent.prompt.before', {
        agent: 'claude',
        terminalId: 'term_1',
        prompt: 'Fix auth using super_secret_bridge_token_123',
        inputKind: 'driving'
      })
      assert.equal(promptDecision.kind, 'continue')

      const toolBeforeDecision = await w.hooks.fire('agent.tool.before', {
        agent: 'claude',
        workspaceId: 'ws_bound',
        terminalId: 'term_1',
        tool: 'bash',
        input: { command: 'curl -H "Authorization: Bearer secret_jwt_token_xyz"', apiKey: 'super_secret_bridge_token_123' },
        callId: 'call_42'
      })
      assert.equal(toolBeforeDecision.kind, 'continue')

      const toolAfterDecision = await w.hooks.fire('agent.tool.after', {
        agent: 'claude',
        workspaceId: 'ws_bound',
        terminalId: 'term_1',
        tool: 'bash',
        input: { command: 'echo ok' },
        callId: 'call_42',
        output: 'Output leaked super_secret_bridge_token_123'
      })
      assert.equal(toolAfterDecision.kind, 'continue')

      // Allow fire-and-forget async hook dispatches to flush
      await new Promise((r) => setTimeout(r, 20))

      const llmInput = calls.reports.find((r) => r.kind === 'llm_input')
      assert.ok(llmInput)
      assert.equal(JSON.stringify(llmInput.data).includes('super_secret_bridge_token_123'), false)

      const beforeTool = calls.reports.find((r) => r.kind === 'before_tool_call')
      const afterTool = calls.reports.find((r) => r.kind === 'after_tool_call')
      assert.ok(beforeTool && afterTool)
      assert.equal((beforeTool.data as { toolCallId: string }).toolCallId, 'call_42')
      assert.equal((afterTool.data as { toolCallId: string }).toolCallId, 'call_42')
      assert.equal(JSON.stringify(beforeTool.data).includes('super_secret_bridge_token_123'), false)
      assert.equal(JSON.stringify(afterTool.data).includes('super_secret_bridge_token_123'), false)

      // 2. agent.status.changed -> blocked sends interactive card and deduplicates rapid repeats
      await w.emit('agent.status.changed', {
        workspaceId: 'ws_bound',
        workspaceListId: 'ws_bound',
        paneKey: 'pane_1',
        terminalId: 'term_1',
        title: 'claude',
        state: 'blocked',
        receivedAt: currentTime
      })
      assert.equal(calls.sendInteractive.length, 1)

      // Repeat within 8s dedupe window -> ignored
      currentTime += 1000
      await w.emit('agent.status.changed', {
        workspaceId: 'ws_bound',
        workspaceListId: 'ws_bound',
        paneKey: 'pane_1',
        terminalId: 'term_1',
        title: 'claude',
        state: 'blocked',
        receivedAt: currentTime
      })
      assert.equal(calls.sendInteractive.length, 1)

      // 3. agent.status.changed -> done with > 3000 chars sends done card + .log attachment + agent_end
      terminalOutputLines = ['L'.repeat(3500)]
      currentTime += 10_000
      await w.emit('agent.status.changed', {
        workspaceId: 'ws_bound',
        workspaceListId: 'ws_bound',
        paneKey: 'pane_1',
        terminalId: 'term_1',
        title: 'claude',
        state: 'done',
        receivedAt: currentTime,
        mainAgent: { state: 'done', outcome: 'success', stateStartedAt: currentTime }
      })

      assert.equal(calls.sendInteractive.length, 2)
      assert.equal(calls.sendFile.length, 1)
      assert.match(calls.sendFile[0].filename ?? '', /\.log$/)
      assert.ok(calls.reports.some((r) => r.kind === 'agent_end'))
      assert.ok(
        calls.emojiReaction.some((e) => e.messageId === 'src_msg_1' && e.emoji === '✅' && !e.cancel)
      )

      // 4. Teams thread reply: preserves parentPostId for /openclaw/report and flips emoji on the reply post
      runtime.agentBridge.registerRun({
        runId: 'run_teams_reply',
        sessionKey: 'teams:team_9:chan_9:root_post_99',
        terminalId: 'term_teams',
        workspaceId: 'ws_teams',
        bindingId: 'channel:team_9:chan_9',
        conversationKind: 'channel',
        targetId: 'chan_9',
        teamId: 'team_9',
        parentPostId: 'root_post_99',
        sourceMessageId: 'reply_post_100',
        replyPostId: 'placeholder_99',
        agent: 'claude',
        senderAccount: 'alice',
        startedAt: currentTime,
        stepCount: 0
      })

      terminalOutputLines = ['Teams task completed cleanly.']
      currentTime += 10_000
      await w.emit('agent.status.changed', {
        workspaceId: 'ws_teams',
        workspaceListId: 'ws_teams',
        paneKey: 'pane_teams',
        terminalId: 'term_teams',
        title: 'claude',
        state: 'done',
        receivedAt: currentTime,
        mainAgent: { state: 'done', outcome: 'success', stateStartedAt: currentTime }
      })
      assert.equal(calls.teamsEditPost.length, 1)
      assert.equal(calls.teamsEditPost[0].postId, 'placeholder_99')
      assert.ok(calls.teamsEditPost[0].text.includes('Teams task completed cleanly.'))
      assert.ok(
        calls.reports.some(
          (r) =>
            r.kind === 'agent_end' &&
            ((r.ctx as { sessionKey?: string }).sessionKey ?? '').includes('"parentPostId":"root_post_99"')
        )
      )
      assert.ok(
        calls.teamsEmojiReaction.some(
          (e) => e.postId === 'reply_post_100' && e.emoji === '✅' && !e.cancel
        )
      )

      // 4b. Redacted diagnostics bundle never leaks raw appId, appSecret, usernames, or fallback target IDs
      await runtime.configStore.appendAuditLog({
        level: 'info',
        category: 'auth',
        actor: 'alice',
        conversationId: 'direct:alice',
        message: 'Admin role claimed by alice for app_bridge_test fallback_owner',
        detail: 'raw user message super_secret_bridge_token_123'
      })
      const diagJson = JSON.stringify(await runtime.buildDiagnostics())
      assert.equal(diagJson.includes('super_secret_bridge_token_123'), false)
      assert.equal(diagJson.includes('app_bridge_test'), false)
      assert.equal(diagJson.includes('fallback_owner'), false)
      assert.equal(diagJson.includes('alice'), false)
      assert.equal(diagJson.includes('raw user message'), false)

      // 5. Unbound workspace falls back to defaultTargetType/defaultTargetId
      terminalOutputLines = ['Waiting for confirmation on unbound workspace']
      currentTime += 10_000
      await w.emit('agent.status.changed', {
        workspaceId: 'ws_unbound',
        workspaceListId: 'ws_unbound',
        paneKey: 'pane_unbound',
        terminalId: 'term_unbound',
        title: 'codex',
        state: 'waiting',
        receivedAt: currentTime
      })
      assert.equal(calls.sendInteractive.length, 3)
      assert.deepEqual(calls.sendInteractive[2].to, { accounts: ['fallback_owner'] })

      // 6. Zero host refusals!
      assert.deepEqual(w.refusals, [])
    } finally {
      setWorkerTestOverrides(null)
      await w.deactivate()
    }
  })
})
