import type { TuituiBotClient, TuituiEventBody } from '@qihoo/tuitui-bot-sdk'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { assert, describe, test } from 'orca/testing'
import { AccessControl, PairingManager } from '../src/worker/access-control.js'
import { OrcaBotBridge } from '../src/worker/bot-bridge.js'
import { encodeCardAction } from '../src/worker/cards.js'
import { CommandRouter } from '../src/worker/command-router.js'
import { ConfigStore } from '../src/worker/config-store.js'
import { TeamsPostHandler } from '../src/worker/teams-handler.js'
import { TuituiManager, type TuituiClientFactory } from '../src/worker/tuitui-manager.js'

interface RecordedHostCall {
  method: string
  params: unknown
}

function createFakeEnvironment(opts?: {
  settings?: Record<string, JsonValue>
  secrets?: Record<string, string>
  hostResults?: Record<string, unknown | ((params: unknown) => unknown)>
}) {
  const settingsData: Record<string, JsonValue> = {
    appId: 'app_test_1234',
    accessMode: 'allowlist',
    adminAccounts: 'alice',
    allowedAccounts: 'operator_u',
    allowedGroups: 'grp_1',
    allowedTeamsChannels: 'team_1:ch_1',
    defaultAgent: 'claude',
    recentGroupContextLimit: 5,
    ...opts?.settings
  }
  const storageData = new Map<string, JsonValue>()
  const secretsData = new Map<string, string>(
    Object.entries({ app_secret: 'secret_value_abc123', ...opts?.secrets })
  )
  const hostCalls: RecordedHostCall[] = []
  const logs: string[] = []
  const settingsListeners = new Set<(c: { key: string }) => void>()

  const hostResults: Record<string, unknown> = {
    'workspace.list': {
      workspaces: [
        {
          id: 'ws_1',
          kind: 'worktree',
          name: 'api-service',
          project: 'my-repo',
          projectId: 'proj_1',
          path: '/repo/api-service',
          branch: 'feat/auth',
          hostId: 'local',
          status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: 1000 }
        },
        {
          id: 'ws_2',
          kind: 'folder',
          name: 'web-ui',
          project: null,
          projectId: null,
          path: '/repo/web-ui',
          branch: 'main',
          hostId: 'local',
          status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
        }
      ],
      truncated: false
    },
    'project.list': {
      projects: [
        { id: 'proj_1', name: 'my-repo', kind: 'git', hostId: 'local', path: '/repo' }
      ],
      truncated: false
    },
    'agents.list': { agents: [] },
    'terminal.list': { terminals: [{ id: 'term_1', title: 'claude' }], truncated: false },
    'terminal.read': {
      lines: ['\x1b[32mOK\x1b[0m', 'secret_value_abc123 should be redacted'],
      truncated: false
    },
    'terminal.sendText': { accepted: true },
    'terminal.close': { closed: true },
    'agent.launch': { terminalId: 'term_launched_1' },
    'agent.resume': { terminalId: 'term_resumed_1', started: true },
    'agent.listSessions': {
      sessions: [
        {
          sessionId: 'sess_1',
          agent: 'claude',
          title: 'Fix login redirect',
          workspaceId: 'ws_1',
          hostId: 'local',
          branch: 'feat/auth',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 12,
          totalTokens: 5000,
          running: false
        }
      ],
      truncated: false
    },
    'automation.list': {
      automations: [
        {
          id: 'auto_1',
          name: 'Daily Audit',
          agent: 'claude',
          prompt: 'Check PRs',
          promptTruncated: false,
          projectId: 'proj_1',
          hostId: 'local',
          workspaceId: 'ws_1',
          workspaceMode: 'existing',
          schedule: '0 9 * * *',
          timezone: 'UTC',
          enabled: true,
          nextRunAt: null,
          lastRunAt: null,
          createdByThisPlugin: true
        }
      ],
      truncated: false
    },
    'automation.update': { updated: true },
    'automation.create': { automationId: 'auto_new_1' },
    'workspace.create': { workspaceId: 'ws_new_1', terminalId: 'term_wt_1' },
    'statusBar.update': { ok: true },
    ...opts?.hostResults
  }

  const orca = {
    api: { major: 1, minor: 10 },
    host: {
      has: () => true,
      call: async (method: string, params?: unknown) => {
        hostCalls.push({ method, params })
        const configured = hostResults[method]
        if (typeof configured === 'function') {
          return (configured as (p: unknown) => unknown)(params)
        }
        return configured
      }
    },
    settings: {
      get: async () => ({ ...settingsData }),
      set: async (key: string, value: JsonValue) => {
        settingsData[key] = value
        for (const fn of settingsListeners) fn({ key })
      },
      onDidChange: (fn: (c: { key: string }) => void) => {
        settingsListeners.add(fn)
        return { dispose: () => settingsListeners.delete(fn) }
      }
    },
    storage: {
      get: async (key: string) => storageData.get(key) ?? null,
      set: async (key: string, value: JsonValue) => {
        storageData.set(key, value)
      },
      delete: async (key: string) => {
        storageData.delete(key)
      },
      keys: async () => Array.from(storageData.keys())
    },
    secrets: {
      get: async (key: string) => secretsData.get(key) ?? null,
      set: async (key: string, value: string) => {
        secretsData.set(key, value)
      },
      delete: async (key: string) => {
        secretsData.delete(key)
      }
    },
    log: (m: string) => logs.push(m)
  } as unknown as OrcaWorkerApi

  const sdkCalls = {
    sendText: [] as unknown[],
    sendInteractive: [] as unknown[],
    modifyInteractive: [] as unknown[],
    sendFile: [] as unknown[],
    emojiReaction: [] as unknown[],
    teamsSendPost: [] as unknown[],
    teamsEditPost: [] as unknown[],
    teamsEmojiReaction: [] as unknown[]
  }

  let postCounter = 0
  let onConnectedCb: (() => void) | undefined

  const mockClient = {
    im: {
      sendText: async (p: unknown) => {
        sdkCalls.sendText.push(p)
        return { errcode: 0, msgid: `msg_${sdkCalls.sendText.length}` }
      },
      sendInteractive: async (p: unknown) => {
        sdkCalls.sendInteractive.push(p)
        return { errcode: 0, msgid: `card_${sdkCalls.sendInteractive.length}` }
      },
      modifyInteractive: async (p: unknown) => {
        sdkCalls.modifyInteractive.push(p)
        return { errcode: 0 }
      },
      sendFile: async (p: unknown) => {
        sdkCalls.sendFile.push(p)
        return { errcode: 0 }
      },
      emojiReaction: async (p: unknown) => {
        sdkCalls.emojiReaction.push(p)
        return { errcode: 0 }
      },
      getHistory: async () => ({ msgs: [] })
    },
    teams: {
      sendPost: async (p: unknown) => {
        postCounter += 1
        sdkCalls.teamsSendPost.push(p)
        return { errcode: 0, post_id: `reply_post_${postCounter}` }
      },
      editPost: async (p: unknown) => {
        sdkCalls.teamsEditPost.push(p)
        return { errcode: 0 }
      },
      sendFile: async () => ({ errcode: 0 }),
      emojiReaction: async (p: unknown) => {
        sdkCalls.teamsEmojiReaction.push(p)
        return { errcode: 0 }
      },
      getPostChainForAgent: async () => []
    },
    property: {
      info: async () => ({ uid: 'bot_uid', name: 'OrcaBot', account: 'orca_bot' }),
      setShortcutCommands: async () => ({ errcode: 0 })
    },
    event: {
      subscribe: (handlers: { onConnected?: () => void }) => {
        onConnectedCb = handlers.onConnected
        return { unsubscribe: () => {} }
      },
      renderMessageBody: (data: { text?: string }) => data?.text ?? '',
      getDetailedMessageMedia: () => []
    }
  } as unknown as TuituiBotClient

  const clientFactory: TuituiClientFactory = () => mockClient

  const webhookRequests: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    webhookRequests.push({ url, body })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  const configStore = new ConfigStore(orca)
  const accessControl = new AccessControl({
    accessMode: String(settingsData.accessMode) as 'allowlist' | 'open',
    adminAccounts: String(settingsData.adminAccounts),
    allowedAccounts: String(settingsData.allowedAccounts),
    allowedGroups: String(settingsData.allowedGroups),
    allowedTeamsChannels: String(settingsData.allowedTeamsChannels)
  })
  const pairingManager = new PairingManager()
  const tuituiManager = new TuituiManager({ orca, configStore, clientFactory })
  const botBridge = new OrcaBotBridge({
    configStore,
    tuituiManager,
    orca,
    fetchImpl,
    retryDelaysMs: [0]
  })
  const startedRuns: unknown[] = []
  const router = new CommandRouter({
    orca,
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    onRunStarted: (ctx) => {
      startedRuns.push(ctx)
    }
  })
  const teamsHandler = new TeamsPostHandler({
    orca,
    configStore,
    accessControl,
    tuituiManager,
    botBridge,
    onRunStarted: (ctx) => {
      startedRuns.push(ctx)
    }
  })

  return {
    orca,
    settingsData,
    hostResults,
    hostCalls,
    sdkCalls,
    webhookRequests,
    startedRuns,
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge,
    router,
    teamsHandler,
    connectMock: async () => {
      await tuituiManager.connect()
      onConnectedCb?.()
      await Promise.resolve()
    }
  }
}

describe('CommandRouter slash commands & /pair', () => {
  test('/pair claims first admin in DM and persists adminAccounts', async () => {
    const env = createFakeEnvironment({ settings: { adminAccounts: '' } })
    await env.connectMock()

    const { code } = env.pairingManager.generateCode()
    assert.ok(code)

    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'new_admin',
      user_name: 'New Admin',
      data: { msg_type: 'text', msgid: 'm_pair', text: `/pair ${code}` }
    } as TuituiEventBody)

    assert.equal(env.settingsData.adminAccounts, 'new_admin')
    const sent = env.sdkCalls.sendText[0] as { text: string }
    assert.ok(sent.text.includes('配对成功'))
    assert.equal(env.pairingManager.getState().active, false)
  })

  test('executes /workspaces, /bind, /status, /launch, /reply, /read, /sessions, /automations, /stop', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    // /workspaces -> interactive workspace card
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm1', text: '/workspaces' }
    } as TuituiEventBody)
    assert.equal(env.sdkCalls.sendInteractive.length, 1)

    // /bind api-service -> creates binding
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm2', text: '/bind api-service' }
    } as TuituiEventBody)
    const binding = await env.configStore.findBindingByTarget('direct', 'alice')
    assert.equal(binding?.workspaceId, 'ws_1')

    // /status -> lists bound workspace & agents
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm3', text: '/status' }
    } as TuituiEventBody)
    assert.ok(env.hostCalls.some((c) => c.method === 'agents.list'))

    // /launch codex fix tests -> launches agent & registers run
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm4', text: '/launch codex fix tests' }
    } as TuituiEventBody)
    const launchCall = env.hostCalls.find((c) => c.method === 'agent.launch')
    assert.ok(launchCall)
    assert.equal((launchCall.params as { agent: string }).agent, 'codex')
    assert.equal(env.startedRuns.length, 1)

    // /reply term_1 continue -> sends text to terminal
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm5', text: '/reply term_1 continue' }
    } as TuituiEventBody)
    const sendCall = env.hostCalls.find((c) => c.method === 'terminal.sendText')
    assert.deepEqual(sendCall?.params, { terminalId: 'term_1', text: 'continue', enter: true })

    // /read -> strips ANSI and redacts app_secret
    const prevTexts = env.sdkCalls.sendText.length
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm6', text: '/read' }
    } as TuituiEventBody)
    const readMsg = env.sdkCalls.sendText[prevTexts] as { text: string }
    assert.ok(readMsg.text.includes('OK'))
    assert.equal(readMsg.text.includes('secret_value_abc123'), false)

    // /sessions -> sends interactive session picker card
    const prevCards = env.sdkCalls.sendInteractive.length
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm7', text: '/sessions' }
    } as TuituiEventBody)
    assert.equal(env.sdkCalls.sendInteractive.length, prevCards + 1)

    // /automations -> sends interactive automation card
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm8', text: '/automations' }
    } as TuituiEventBody)
    assert.equal(env.sdkCalls.sendInteractive.length, prevCards + 2)

    // /stop term_1 -> calls terminal.close
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm9', text: '/stop term_1' }
    } as TuituiEventBody)
    assert.ok(
      env.hostCalls.some(
        (c) =>
          c.method === 'terminal.close' &&
          (c.params as { terminalId: string }).terminalId === 'term_1'
      )
    )
  })

  test('denies Operator on Admin-only commands (/bind, /stop, /new-wt)', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'operator_u',
      data: { msg_type: 'text', msgid: 'op1', text: '/bind api-service' }
    } as TuituiEventBody)
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'operator_u',
      data: { msg_type: 'text', msgid: 'op2', text: '/stop term_1' }
    } as TuituiEventBody)

    assert.equal(env.hostCalls.some((c) => c.method === 'terminal.close'), false)
    assert.equal(await env.configStore.findBindingByTarget('direct', 'operator_u'), undefined)
    assert.equal(env.sdkCalls.sendText.length, 2)
    assert.ok((env.sdkCalls.sendText[0] as { text: string }).text.includes('仅管理员'))
    assert.ok((env.sdkCalls.sendText[1] as { text: string }).text.includes('仅管理员'))
  })
})

describe('Smart priority routing & Interactive cards', () => {
  test('routes single blocked terminal -> sendText, multiple -> picker card, idle -> auto agent.launch', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    await env.configStore.upsertBinding({
      kind: 'direct',
      targetId: 'alice',
      label: 'Alice',
      mode: 'workspace',
      workspaceId: 'ws_1',
      workspaceName: 'api-service',
      notifyStates: ['blocked', 'waiting', 'done']
    })

    // Case 1: Single blocked terminal -> terminal.sendText
    env.hostResults['agents.list'] = {
      agents: [{ terminalId: 'term_blocked_1', title: 'claude', agent: 'claude', state: 'blocked', stateStartedAt: 1 }]
    }
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'r1', text: 'yes, proceed' }
    } as TuituiEventBody)
    const send1 = env.hostCalls.find((c) => c.method === 'terminal.sendText')
    assert.deepEqual(send1?.params, { terminalId: 'term_blocked_1', text: 'yes, proceed', enter: true })

    // Case 2: Multiple blocked/waiting terminals -> multi-terminal picker card
    env.hostResults['agents.list'] = {
      agents: [
        { terminalId: 'term_a', title: 'claude', agent: 'claude', state: 'blocked', stateStartedAt: 1 },
        { terminalId: 'term_b', title: 'codex', agent: 'codex', state: 'waiting', stateStartedAt: 2 }
      ]
    }
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'r2', text: 'pick one terminal' }
    } as TuituiEventBody)
    assert.equal(env.sdkCalls.sendInteractive.length, 1)
    const pickerCard = (env.sdkCalls.sendInteractive[0] as { interactive: { action: Array<{ value: string }> } })
      .interactive
    assert.equal(pickerCard.action.length, 2)

    // Click select_term on the picker card -> sends pending message & locks card
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'card_picker_1',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        action: [{ value: pickerCard.action[1].value }]
      }
    } as unknown as TuituiEventBody)
    assert.ok(
      env.hostCalls.some(
        (c) =>
          c.method === 'terminal.sendText' &&
          (c.params as { terminalId: string; text: string }).terminalId === 'term_b' &&
          (c.params as { text: string }).text === 'pick one terminal'
      )
    )
    assert.equal(env.sdkCalls.modifyInteractive.length, 1)

    // Case 3: Idle workspace (no agents, active terminal closed) -> auto agent.launch
    env.hostResults['agents.list'] = { agents: [] }
    env.hostResults['terminal.list'] = { terminals: [], truncated: false }
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'r3', text: 'run unit tests' }
    } as TuituiEventBody)
    const autoLaunch = env.hostCalls.find((c) => c.method === 'agent.launch')
    assert.ok(autoLaunch)
    assert.equal((autoLaunch.params as { workspaceId: string }).workspaceId, 'ws_1')
    assert.ok((autoLaunch.params as { prompt: string }).prompt.includes('run unit tests'))
  })

  test('handles interactive card callbacks (reply, reply_input, bind, resume, auto_toggle) and locks cards', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    // 1. reply
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'c1',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        action: [{ value: encodeCardAction({ a: 'reply', t: 'term_1', txt: 'y' }) }]
      }
    } as unknown as TuituiEventBody)
    assert.ok(
      env.hostCalls.some(
        (c) =>
          c.method === 'terminal.sendText' &&
          (c.params as { terminalId: string; text: string }).text === 'y'
      )
    )

    // 2. reply_input
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'c2',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        fields: [{ name: 'custom_reply', input: { id: 'custom_reply', text: 'use postgres' } }],
        action: [{ value: encodeCardAction({ a: 'reply_input', t: 'term_1' }) }]
      }
    } as unknown as TuituiEventBody)
    assert.ok(
      env.hostCalls.some(
        (c) =>
          c.method === 'terminal.sendText' &&
          (c.params as { text: string }).text === 'use postgres'
      )
    )

    // 3. bind alias (`a: 'bind'`)
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'c3',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        action: [{ value: JSON.stringify({ a: 'bind', ws: 'ws_1' }) }]
      }
    } as unknown as TuituiEventBody)
    assert.equal((await env.configStore.findBindingByTarget('direct', 'alice'))?.workspaceId, 'ws_1')

    // 4. resume alias (`a: 'resume'`)
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'c4',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        action: [{ value: JSON.stringify({ a: 'resume', sid: 'sess_1', ag: 'claude', ws: 'ws_1' }) }]
      }
    } as unknown as TuituiEventBody)
    assert.ok(env.hostCalls.some((c) => c.method === 'agent.resume'))

    // 5. auto_toggle alias (`a: 'auto_toggle'`)
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: {
        msgid: 'c5',
        user: { account: 'alice', name: 'Alice' },
        conversation: { type: 'single', targeted: 'alice' },
        action: [{ value: JSON.stringify({ a: 'auto_toggle', aid: 'auto_1', en: false }) }]
      }
    } as unknown as TuituiEventBody)
    assert.ok(
      env.hostCalls.some(
        (c) =>
          c.method === 'automation.update' &&
          (c.params as { automationId: string; enabled: boolean }).enabled === false
      )
    )

    // Every action locked its card via modifyInteractive
    assert.equal(env.sdkCalls.modifyInteractive.length, 5)
  })
})

describe('TeamsPostHandler & Orca Bot Bridge routing', () => {
  test('Teams teams_post_create posts placeholder, launches agent, and routes follow-up replies', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    await env.configStore.upsertBinding({
      kind: 'channel',
      teamId: 'team_1',
      targetId: 'ch_1',
      label: 'Releases',
      mode: 'workspace',
      workspaceId: 'ws_1',
      workspaceName: 'api-service',
      notifyStates: ['blocked', 'waiting', 'done'],
      autoReplyTeamsPost: true
    })

    // Initial @bot Teams post -> placeholder + agent.launch + thread persistence
    await env.teamsHandler.handleEvent({
      event: 'teams_post_create',
      user_account: 'alice',
      user_name: 'Alice',
      data: {
        team_id: 'team_1',
        channel_id: 'ch_1',
        post_id: 'post_root_1',
        at_me: true,
        is_reply: false,
        content: '@OrcaBot investigate login error'
      }
    } as TuituiEventBody)

    assert.equal(env.sdkCalls.teamsSendPost.length, 1)
    assert.ok(env.hostCalls.some((c) => c.method === 'agent.launch'))
    const thread = await env.configStore.findTeamsThread('post_root_1')
    assert.ok(thread)
    assert.equal(thread.terminalId, 'term_launched_1')
    assert.equal(thread.replyPostId, 'reply_post_1')

    // Follow-up reply inside the tracked thread (even without @mention) routes to existing terminal
    env.hostResults['terminal.list'] = {
      terminals: [{ id: 'term_launched_1', title: 'claude' }],
      truncated: false
    }
    await env.teamsHandler.handleEvent({
      event: 'teams_post_create',
      user_account: 'operator_u',
      user_name: 'Op',
      data: {
        team_id: 'team_1',
        channel_id: 'ch_1',
        post_id: 'post_reply_2',
        parent_id: 'post_root_1',
        at_me: false,
        is_reply: true,
        content: 'Please also check staging logs'
      }
    } as TuituiEventBody)

    const sentToTerm = env.hostCalls.find(
      (c) =>
        c.method === 'terminal.sendText' &&
        (c.params as { terminalId: string }).terminalId === 'term_launched_1'
    )
    assert.ok(sentToTerm)
    assert.ok((sentToTerm.params as { text: string }).text.includes('Please also check staging logs'))
  })

  test('dispatches /<BotName> command and orca-bot binding via OrcaBotBridge', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    await env.configStore.setBotWebhookUrl('ReleaseBot', 'https://orca.local/hooks/release-secret-999')
    await env.configStore.upsertBotRouteMeta({
      name: 'ReleaseBot',
      description: 'Release assistant',
      enabled: true,
      webhookPreview: 'https://orca.local/****-999'
    })

    // 1. Direct /<BotName> slash command
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      user_name: 'Alice',
      data: { msg_type: 'text', msgid: 'b1', text: '/ReleaseBot prepare v1.2 notes' }
    } as TuituiEventBody)

    assert.equal(env.webhookRequests.length, 1)
    assert.equal(env.webhookRequests[0].url, 'https://orca.local/hooks/release-secret-999')
    assert.equal(env.webhookRequests[0].body.target_bot, 'ReleaseBot')
    assert.equal(env.webhookRequests[0].body.is_owner, true)
    assert.match(String(env.webhookRequests[0].body.conversation_key), /^tt_direct_/)
    assert.ok(String(env.webhookRequests[0].body.text).includes('prepare v1.2 notes'))

    // 2. Bound orca-bot conversation
    await env.configStore.upsertBinding({
      kind: 'group',
      targetId: 'grp_1',
      label: 'Release Group',
      mode: 'orca-bot',
      botName: 'ReleaseBot',
      notifyStates: ['blocked', 'waiting', 'done']
    })

    await env.router.handleEvent({
      event: 'group_chat',
      group_id: 'grp_1',
      group_name: 'Release Group',
      user_account: 'operator_u',
      user_name: 'Op',
      data: { msg_type: 'text', msgid: 'b2', at_me: true, text: '@OrcaBot ship hotfix' }
    } as TuituiEventBody)

    assert.equal(env.webhookRequests.length, 2)
    assert.equal(env.webhookRequests[1].body.chat_type, 'group')
    assert.equal(env.webhookRequests[1].body.is_owner, false)
    assert.match(String(env.webhookRequests[1].body.conversation_key), /^tt_group_/)

    env.botBridge.dispose()
  })
})
