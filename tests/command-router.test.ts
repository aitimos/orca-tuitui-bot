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

function createFakeEnvironment(opts?: {
  settings?: Record<string, JsonValue>
  secrets?: Record<string, string>
}) {
  const settingsData: Record<string, JsonValue> = {
    appId: 'app_test_1234',
    apiBaseUrl: 'https://app.tuitui.cn/robot',
    wsBaseUrl: 'wss://app.tuitui.cn/robot',
    defaultBotName: 'ReleaseBot',
    accessMode: 'allowlist',
    adminAccounts: 'alice',
    allowedAccounts: 'operator_u',
    allowedGroups: 'grp_1',
    allowedTeamsChannels: 'team_1:ch_1',
    groupReplyMode: 'in-place',
    groupMemberChatIds: '',
    groupMemberAllowlist: '',
    allowOwnerInUnlistedGroups: false,
    recentGroupContextLimit: 5,
    enableAgentReport: true,
    ...opts?.settings
  }
  const storageData = new Map<string, JsonValue>()
  const secretsData = new Map<string, string>(
    Object.entries({ app_secret: 'secret_value_abc123', ...opts?.secrets })
  )
  const logs: string[] = []
  const settingsListeners = new Set<(c: { key: string }) => void>()

  const orca = {
    api: { major: 1, minor: 10 },
    host: {
      has: () => true,
      call: async () => ({ ok: true })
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
    teamsEmojiReaction: [] as unknown[],
    agentReports: [] as Array<{ event: string; ctx: unknown }>
  }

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
      getHistory: async () => ({ messages: [] })
    },
    teams: {
      sendPost: async (p: unknown) => {
        sdkCalls.teamsSendPost.push(p)
        return { errcode: 0, post_id: `reply_post_${sdkCalls.teamsSendPost.length}` }
      },
      sendFile: async () => ({ errcode: 0 }),
      emojiReaction: async (p: unknown) => {
        sdkCalls.teamsEmojiReaction.push(p)
        return { errcode: 0 }
      },
      getPostChainForAgent: async () => []
    },
    agent: {
      buildContext: (opts: { target: unknown; messageId: string }) =>
        Object.freeze({
          sessionKey: `agent:app_test_1234:tuitui:direct:${opts.messageId}`,
          messageId: opts.messageId,
          runId: `run_${opts.messageId}`
        }),
      report: {
        message_received: (ctx: unknown) => {
          sdkCalls.agentReports.push({ event: 'message_received', ctx })
        },
        llm_input: (ctx: unknown, data: unknown) => {
          sdkCalls.agentReports.push({ event: 'llm_input', ctx: { ctx, data } })
        },
        llm_output: (ctx: unknown, data: unknown) => {
          sdkCalls.agentReports.push({ event: 'llm_output', ctx: { ctx, data } })
        },
        before_tool_call: (ctx: unknown, data: unknown) => {
          sdkCalls.agentReports.push({ event: 'before_tool_call', ctx: { ctx, data } })
        },
        after_tool_call: (ctx: unknown, data: unknown) => {
          sdkCalls.agentReports.push({ event: 'after_tool_call', ctx: { ctx, data } })
        },
        agent_end: (ctx: unknown) => {
          sdkCalls.agentReports.push({ event: 'agent_end', ctx })
        }
      }
    },
    property: {
      info: async () => ({ uid: 'bot_uid', name: 'OrcaBot', account: 'orca_bot' }),
      setShortcutCommands: async () => ({ errcode: 0 })
    },
    event: {
      subscribe: (handlers: { onConnected?: () => void }) => {
        onConnectedCb = handlers.onConnected
        return { unsubscribe: () => {} }
      }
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
    allowedTeamsChannels: String(settingsData.allowedTeamsChannels),
    groupReplyMode: String(settingsData.groupReplyMode) as 'in-place' | 'owner-dm',
    groupMemberChatIds: String(settingsData.groupMemberChatIds),
    groupMemberAllowlist: String(settingsData.groupMemberAllowlist),
    allowOwnerInUnlistedGroups: Boolean(settingsData.allowOwnerInUnlistedGroups)
  })
  const pairingManager = new PairingManager()
  const tuituiManager = new TuituiManager({ orca, configStore, clientFactory })
  const botBridge = new OrcaBotBridge({
    configStore,
    accessControl,
    tuituiManager,
    orca,
    fetchImpl,
    retryDelaysMs: [0]
  })
  const router = new CommandRouter({
    orca,
    configStore,
    accessControl,
    pairingManager,
    tuituiManager,
    botBridge
  })
  const teamsHandler = new TeamsPostHandler({
    orca,
    configStore,
    accessControl,
    tuituiManager,
    botBridge
  })

  return {
    orca,
    settingsData,
    sdkCalls,
    webhookRequests,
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
    },
    seedBotRoute: async (name: string, url: string) => {
      await configStore.setBotWebhookUrl(name, url)
      await configStore.upsertBotRouteMeta({
        name,
        description: `${name} helper`,
        enabled: true,
        webhookPreview: 'https://orca.local/****'
      })
    }
  }
}

describe('CommandRouter (v0.2.0 Pure Bot Bridge)', () => {
  test('/pair claims admin in DM, /bots lists card, /bind-bot & /unbind require Admin', async () => {
    const env = createFakeEnvironment({ settings: { adminAccounts: '' } })
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')

    const { code } = env.pairingManager.generateCode()
    assert.ok(code)

    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      user_name: 'Alice',
      data: { msg_type: 'text', msgid: 'm_pair', text: `/pair ${code}` }
    } as TuituiEventBody)
    assert.equal(env.settingsData.adminAccounts, 'alice')

    // /bots sends interactive picker card
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm_bots', text: '/bots' }
    } as TuituiEventBody)
    assert.equal(env.sdkCalls.sendInteractive.length, 1)

    // Operator cannot /bind-bot
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'operator_u',
      data: { msg_type: 'text', msgid: 'm_op_bind', text: '/bind-bot ReleaseBot' }
    } as TuituiEventBody)
    assert.equal(await env.configStore.findBindingByTarget('direct', 'operator_u'), undefined)

    // Admin can /bind-bot and /unbind
    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm_admin_bind', text: '/bind-bot ReleaseBot' }
    } as TuituiEventBody)
    assert.equal((await env.configStore.findBindingByTarget('direct', 'alice'))?.botName, 'ReleaseBot')

    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      data: { msg_type: 'text', msgid: 'm_admin_unbind', text: '/unbind' }
    } as TuituiEventBody)
    assert.equal(await env.configStore.findBindingByTarget('direct', 'alice'), undefined)

    env.botBridge.dispose()
  })

  test('auto-discovers unlisted IM groups and Teams channels on @bot without storing message text', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()

    // Unlisted IM group @bot -> silently denied, recorded in discoveredTargets
    await env.router.handleEvent({
      event: 'group_chat',
      group_id: 'grp_new_99',
      group_name: 'Frontend Crew',
      user_account: 'alice',
      user_name: 'Alice',
      data: { msg_type: 'text', msgid: 'g1', at_me: true, text: '@OrcaBot top secret message text' }
    } as TuituiEventBody)

    // Unlisted Teams channel @bot -> silently denied, recorded in discoveredTargets
    await env.teamsHandler.handleEvent({
      event: 'teams_post_create',
      user_account: 'stranger',
      user_name: 'Stranger',
      data: {
        team_id: 'team_9',
        team_name: 'Core Platform',
        channel_id: 'ch_99',
        channel_name: 'OnCall',
        post_id: 'post_99',
        is_reply: false,
        at_me: true,
        content: '@OrcaBot private incident details'
      }
    } as TuituiEventBody)

    // Zero public spam replies
    assert.equal(env.sdkCalls.sendText.length, 0)
    assert.equal(env.sdkCalls.teamsSendPost.length, 0)

    const discovered = await env.configStore.listDiscoveredTargets()
    assert.equal(discovered.length, 2)
    const serialized = JSON.stringify(discovered)
    assert.equal(serialized.includes('top secret message text'), false)
    assert.equal(serialized.includes('private incident details'), false)
    assert.equal(serialized.includes('Stranger'), false)

    const grp = discovered.find((d) => d.kind === 'group')
    assert.equal(grp?.targetId, 'grp_new_99')
    assert.equal(grp?.name, 'Frontend Crew')
    assert.equal(grp?.adminMentioned, true)

    const ch = discovered.find((d) => d.kind === 'channel')
    assert.equal(ch?.targetId, 'ch_99')
    assert.equal(ch?.teamId, 'team_9')
    assert.equal(ch?.name, 'Core Platform / OnCall')

    env.botBridge.dispose()
  })

  test('group_member read-only requests ignore /<BotName> switching, use mem_ key, and block card clicks', async () => {
    const env = createFakeEnvironment({
      settings: {
        groupMemberChatIds: 'grp_1'
      }
    })
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')
    await env.seedBotRoute('AdminBot', 'https://orca.local/hooks/admin')

    // Non-owner group member tries to switch to /AdminBot -> routed to default ReleaseBot with literal text
    await env.router.handleEvent({
      event: 'group_chat',
      group_id: 'grp_1',
      group_name: 'Eng',
      user_account: 'guest_member',
      user_name: 'Guest',
      data: {
        msg_type: 'text',
        msgid: 'gm_1',
        at_me: true,
        text: '@OrcaBot /AdminBot what is the deploy window?'
      }
    } as TuituiEventBody)

    assert.equal(env.webhookRequests.length, 1)
    assert.equal(env.webhookRequests[0].body.target_bot, 'ReleaseBot')
    assert.equal(env.webhookRequests[0].body.sender_role, 'group_member')
    assert.equal(env.webhookRequests[0].body.is_owner, false)
    assert.match(String(env.webhookRequests[0].body.conversation_key), /^mem_/)
    assert.ok(
      String(env.webhookRequests[0].body.text).startsWith(
        '[Group member request (NON-OWNER, READ-ONLY): Guest]'
      )
    )

    // Non-owner clicking a card is rejected and never wakes a Bot
    await env.router.handleEvent({
      event: 'interactive_action',
      group_id: 'grp_1',
      user_account: 'guest_member',
      user_name: 'Guest',
      data: {
        msgid: 'card_click_1',
        action: [
          {
            value: encodeCardAction({
              a: 'bot_choice',
              rid: 'ask_1',
              ck: 'tt_group_abc',
              opt: 'Approve'
            })
          }
        ]
      }
    } as unknown as TuituiEventBody)
    assert.equal(env.webhookRequests.length, 1)

    env.botBridge.dispose()
  })

  test('owner-dm mode leaves zero public footprint in IM groups and Teams channels and delivers privately', async () => {
    const env = createFakeEnvironment({
      settings: {
        groupReplyMode: 'owner-dm'
      }
    })
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')

    // 1. Admin @bot in IM group
    await env.router.handleEvent({
      event: 'group_chat',
      group_id: 'grp_1',
      group_name: 'Public Eng',
      user_account: 'alice',
      user_name: 'Alice',
      data: { msg_type: 'text', msgid: 'odm_1', at_me: true, text: '@OrcaBot check status' }
    } as TuituiEventBody)

    // Zero 👀 reaction in public group!
    assert.equal(env.sdkCalls.emojiReaction.length, 0)
    assert.equal(env.webhookRequests.length, 1)
    const reqId = String(env.webhookRequests[0].body.request_id)
    const convKey = String(env.webhookRequests[0].body.conversation_key)
    assert.match(convKey, /^priv_/)

    // Completing request delivers privately to alice DM (NOT grp_1)
    await env.botBridge.handleComplete({ request_id: reqId, answer: 'All green' })
    assert.equal(env.sdkCalls.sendText.length, 1)
    const sent = env.sdkCalls.sendText[0] as { to: { accounts?: string[]; groupId?: string }; text: string }
    assert.deepEqual(sent.to, { accounts: ['alice'] })
    assert.ok(sent.text.includes('私密回复'))
    assert.ok(sent.text.includes('All green'))

    // 2. Admin @bot in Teams channel -> zero public emoji, priv_ ask sends real IM interactive card to DM!
    await env.teamsHandler.handleEvent({
      event: 'teams_post_create',
      user_account: 'alice',
      user_name: 'Alice',
      data: {
        team_id: 'team_1',
        team_name: 'Platform',
        channel_id: 'ch_1',
        channel_name: 'Deploy',
        post_id: 'tp_1',
        is_reply: false,
        at_me: true,
        content: '@OrcaBot review rollout'
      }
    } as TuituiEventBody)

    assert.equal(env.sdkCalls.teamsEmojiReaction.length, 0)
    assert.equal(env.webhookRequests.length, 2)
    const teamsPrivKey = String(env.webhookRequests[1].body.conversation_key)
    assert.match(teamsPrivKey, /^priv_/)

    await env.botBridge.handleAsk({
      conversation_key: teamsPrivKey,
      question: 'Proceed with canary?',
      options: ['Yes', 'No']
    })
    assert.equal(env.sdkCalls.sendInteractive.length, 1)
    const askCall = env.sdkCalls.sendInteractive[0] as { to: { accounts?: string[] } }
    assert.deepEqual(askCall.to, { accounts: ['alice'] })

    env.botBridge.dispose()
  })

  test('Self-Check Card verifies round-trip without waking any Bot and rejects non-admin clicks', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')

    const sent = await env.botBridge.sendSelfCheck()
    assert.equal(sent.ok, true)
    assert.equal(env.sdkCalls.sendInteractive.length, 1)
    const cardReq = env.sdkCalls.sendInteractive[0] as {
      interactive: { action: Array<{ value: string }> }
    }
    const actionVal = cardReq.interactive.action[0].value

    // Non-admin click is rejected
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'operator_u',
      data: { msgid: 'card_1', action: [{ value: actionVal }] }
    } as unknown as TuituiEventBody)
    assert.equal(env.botBridge.getSelfCheckSnapshot()?.state, 'sent')

    // Admin click confirms self-check, updates card, and NEVER calls Bot webhook
    await env.router.handleEvent({
      event: 'interactive_action',
      user_account: 'alice',
      data: { msgid: 'card_1', action: [{ value: actionVal }] }
    } as unknown as TuituiEventBody)
    assert.equal(env.botBridge.getSelfCheckSnapshot()?.state, 'confirmed')
    assert.equal(env.sdkCalls.modifyInteractive.length, 1)
    assert.equal(env.webhookRequests.length, 0)

    env.botBridge.dispose()
  })

  test('reports frozen Tuitui agent context lifecycle (message_received -> llm_input -> llm_output -> agent_end) with same runId', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')

    await env.router.handleEvent({
      event: 'single_chat',
      user_account: 'alice',
      user_name: 'Alice',
      data: { msg_type: 'text', msgid: 'm_agent_1', text: '你能做什么' }
    } as TuituiEventBody)

    assert.equal(env.webhookRequests.length, 1)
    const reqId = String(env.webhookRequests[0].body.request_id)

    await env.botBridge.handleProgress({
      request_id: reqId,
      text: '正在分析你的问题',
      stage: 'planning',
      silent: true
    })
    // silent progress does NOT post a chat message
    assert.equal(env.sdkCalls.sendText.length, 0)

    // MCP tool call tracing reports before_tool_call -> after_tool_call on the same frozen context
    const trace = env.botBridge.reportMcpToolStart('tuitui_search_users', { keyword: '刘浩' })
    assert.ok(trace)
    env.botBridge.reportMcpToolEnd(trace, 'tuitui_search_users', {
      ok: true,
      result: { count: 1 }
    })

    await env.botBridge.handleComplete({ request_id: reqId, answer: '我可以协助研发全流程' })

    const events = env.sdkCalls.agentReports.map((r) => r.event)
    assert.deepEqual(events, [
      'message_received',
      'llm_input',
      'llm_output',
      'before_tool_call',
      'after_tool_call',
      'llm_output',
      'agent_end'
    ])

    // Same frozen context reused across start and end
    assert.equal(env.sdkCalls.agentReports[0].ctx, env.sdkCalls.agentReports[6].ctx)

    env.botBridge.dispose()
  })

  test('handleComplete keeps pending request retryable when Tuitui delivery fails transiently', async () => {
    const env = createFakeEnvironment()
    await env.connectMock()
    await env.seedBotRoute('ReleaseBot', 'https://orca.local/hooks/release')

    const client = env.tuituiManager.getClient()!
    const origSendText = client.im.sendText
    let failOnce = true
    client.im.sendText = async (p: Parameters<typeof origSendText>[0]) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient 502 bad gateway')
      }
      return origSendText(p)
    }

    const dispatched = await env.botBridge.dispatchToBot({
      botName: 'ReleaseBot',
      kind: 'direct',
      targetId: 'alice',
      senderAccount: 'alice',
      senderRole: 'admin',
      text: 'retry test'
    })
    assert.equal(dispatched.ok, true)

    await assert.rejects(
      () =>
        env.botBridge.handleComplete({
          request_id: dispatched.requestId!,
          answer: 'final answer'
        }),
      /502/
    )
    // Pending request must still exist so Bot can retry cleanly
    assert.equal(env.botBridge.getPendingCount(), 1)

    const retryOk = await env.botBridge.handleComplete({
      request_id: dispatched.requestId!,
      answer: 'final answer'
    })
    assert.equal(retryOk.ok, true)
    assert.equal(env.botBridge.getPendingCount(), 0)

    env.botBridge.dispose()
  })
})
