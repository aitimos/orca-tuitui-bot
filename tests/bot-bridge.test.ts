import type { TuituiBotClient } from '@qihoo/tuitui-bot-sdk'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  AUTOMATION_MAX_PICK_PATHS,
  AUTOMATION_PICK_FIELDS,
  buildAutomationCommand,
  buildMcpToolCommand,
  getRouteVerificationDisplay
} from '../src/shared/setup-guide.js'
import { BridgeForbiddenError } from '../src/worker/bot-bridge.js'
import * as workerMod from '../src/worker/index.js'
import { setWorkerTestOverrides } from '../src/worker/index.js'

function createMockTuituiClient() {
  const sentTexts: unknown[] = []
  const sentCards: unknown[] = []
  const modifiedCards: unknown[] = []
  const emojiCalls: unknown[] = []
  const agentReports: Array<{ event: string; ctx: unknown }> = []
  let onConnectedCb: (() => void) | undefined

  const client = {
    im: {
      sendText: async (p: unknown) => {
        sentTexts.push(p)
        return { errcode: 0, msgid: `m_${sentTexts.length}` }
      },
      sendInteractive: async (p: unknown) => {
        sentCards.push(p)
        return { errcode: 0, msgid: `c_${sentCards.length}` }
      },
      modifyInteractive: async (p: unknown) => {
        modifiedCards.push(p)
        return { errcode: 0 }
      },
      sendFile: async () => ({ errcode: 0 }),
      emojiReaction: async (p: unknown) => {
        emojiCalls.push(p)
        return { errcode: 0 }
      },
      getHistory: async (_to: unknown, opts?: { cursor?: string }) =>
        opts?.cursor === 'p2'
          ? {
              errcode: 0,
              cursor: '',
              has_more: false,
              msgs: [
                {
                  msg_time: '2026-12-28 10:00:00',
                  user_account: 'alice_owner',
                  user_name: 'Alice',
                  text: '部署方案在第二个版本里'
                }
              ]
            }
          : {
              errcode: 0,
              cursor: 'p2',
              has_more: true,
              msgs: [
                {
                  msg_time: '2026-12-29 10:00:00',
                  user_account: 'bob',
                  user_name: 'Bob',
                  text: '今天吃什么'
                }
              ]
            }
    },
    file: {
      query: async (fid: string) => `https://cdn.tuitui.test/${fid}`,
      batchQuery: async (fids: string[]) =>
        Object.fromEntries(fids.map((fid) => [fid, `https://cdn.tuitui.test/${fid}`]))
    },
    teams: {
      sendPost: async () => ({ errcode: 0, post_id: 'p_1' }),
      sendFile: async () => ({ errcode: 0 }),
      emojiReaction: async () => ({ errcode: 0 }),
      getPostChainForAgent: async () => []
    },
    property: {
      info: async () => ({ uid: 'bot_1', name: 'TuituiTestBot', account: 'tt_bot' }),
      setShortcutCommands: async () => ({ errcode: 0 })
    },
    user: {
      search: async (keyword: string) => [
        { account: 'wangwu', name: `王五(${keyword})`, dept: ['安全研发部'] }
      ]
    },
    group: {
      robotIn: async () => [{ group_id: 'grp_alpha', name: '核心架构群' }],
      members: async () => [
        { uid: 'u1', account: 'wangwu', name: '王五', role: 'member', is_bot: false, dept: ['安全研发部'] }
      ]
    },
    event: {
      subscribe: (handlers: { onConnected?: () => void }) => {
        onConnectedCb = handlers.onConnected
        return { unsubscribe: () => {} }
      }
    },
    agent: {
      buildContext: (opts: { target: unknown; messageId: string }) =>
        Object.freeze({
          sessionKey: `agent:test:${opts.messageId}`,
          messageId: opts.messageId,
          runId: `run_${opts.messageId}`
        }),
      report: {
        message_received: (ctx: unknown) => {
          agentReports.push({ event: 'message_received', ctx })
        },
        llm_input: (ctx: unknown) => {
          agentReports.push({ event: 'llm_input', ctx })
        },
        llm_output: (ctx: unknown) => {
          agentReports.push({ event: 'llm_output', ctx })
        },
        agent_end: (ctx: unknown) => {
          agentReports.push({ event: 'agent_end', ctx })
        }
      }
    }
  } as unknown as TuituiBotClient

  return {
    client,
    sentTexts,
    sentCards,
    modifiedCards,
    emojiCalls,
    agentReports,
    triggerConnected: () => onConnectedCb?.()
  }
}

describe('Setup Guide & 12-path webhook.call invariant', () => {
  test('enforces <= 12 pick= paths and builds HTTP MCP + automation commands', () => {
    assert.ok(AUTOMATION_PICK_FIELDS.length <= AUTOMATION_MAX_PICK_PATHS)
    assert.equal(AUTOMATION_PICK_FIELDS.length, 12)

    const mcpCmd = buildMcpToolCommand('http://127.0.0.1:19471/mcp', 'MyBot')
    assert.ok(mcpCmd.includes("orca bot tools add 'http://127.0.0.1:19471/mcp'"))
    assert.ok(mcpCmd.includes("--bot 'MyBot'"))

    const autoCmd = buildAutomationCommand('MyBot')
    assert.ok(autoCmd.includes('webhook.call subject-from=body.request_id pick='))
    assert.ok(autoCmd.includes('body.sender_role'))
    assert.ok(autoCmd.includes('body.is_owner'))

    assert.equal(getRouteVerificationDisplay({ webhookConfigured: false }).label, '— 未配置')
    assert.equal(getRouteVerificationDisplay({ webhookConfigured: true, webhookInvalid: true }).label, '⚠ 地址无效')
    assert.equal(
      getRouteVerificationDisplay({ webhookConfigured: true, verifiedAt: '2026-12-29T00:00:00Z' }).label,
      '✓ 已验证'
    )
    assert.equal(getRouteVerificationDisplay({ webhookConfigured: true }).label, '○ 待验证')
  })
})

describe('Worker v0.2.0 mountWorker integration (4 minimal capabilities)', () => {
  test('route verification, owner-dm priv_ persistence, live revocation, and zero PII diagnostics with zero refusals', async () => {
    const mock = createMockTuituiClient()
    const webhooks: Array<{ url: string; body: Record<string, unknown> }> = []

    setWorkerTestOverrides({
      clientFactory: () => mock.client,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        webhooks.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
      startMcpServer: false,
      autoConnect: false,
      webhookRetryDelaysMs: [0]
    })

    const w = await mountWorker(workerMod, {
      host: mockHost({
        settings: {
          appId: 'app_real_987654321',
          adminAccounts: 'alice_owner',
          allowedGroups: 'grp_alpha',
          defaultBotName: 'MyBot',
          groupReplyMode: 'in-place',
          groupMemberChatIds: 'grp_alpha',
          allowOwnerInUnlistedGroups: true
        },
        secrets: {
          app_secret: 'super_secret_token_999'
        }
      })
    })

    try {
      await w.request('tuitui.connect')
      mock.triggerConnected()
      await Promise.resolve()

      // 1. Add Bot route via Panel RPC
      const routesBefore = (await w.request('tuitui.upsertBotRoute', {
        name: 'MyBot',
        webhookUrl: 'https://orca.local/hooks/mybot-secret-111',
        enabled: true,
        setDefault: true
      })) as Array<{ name: string; verifiedAt?: string; isDefault?: boolean }>
      assert.equal(routesBefore.length, 1)
      assert.equal(routesBefore[0].isDefault, true)
      assert.equal(routesBefore[0].verifiedAt, undefined)

      const rt = workerMod.getActiveWorkerRuntime()!

      // 2. Dispatch DM -> complete -> route becomes verified
      const dmDispatch = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'direct',
        targetId: 'alice_owner',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'hello'
      })
      assert.equal(dmDispatch.ok, true)
      await rt.botBridge.handleComplete({
        request_id: dmDispatch.requestId!,
        answer: 'hi there'
      })

      const snapVerified = (await w.request('tuitui.getState')) as {
        botRoutes: Array<{ name: string; verifiedAt?: string }>
      }
      assert.ok(snapVerified.botRoutes[0].verifiedAt)

      // Updating webhook URL automatically invalidates verification badge!
      const routesAfterChange = (await w.request('tuitui.upsertBotRoute', {
        name: 'MyBot',
        webhookUrl: 'https://orca.local/hooks/mybot-secret-222',
        enabled: true,
        setDefault: true
      })) as Array<{ name: string; verifiedAt?: string }>
      assert.equal(routesAfterChange[0].verifiedAt, undefined)

      // 3. Test mem_ and unl_ forbidden proactive writes + permanent live revocation
      const memDispatch = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        senderAccount: 'guest_u',
        senderRole: 'group_member',
        text: 'readonly question'
      })
      assert.equal(memDispatch.ok, true)
      assert.match(memDispatch.conversationKey!, /^mem_/)

      await assert.rejects(
        () =>
          rt.botBridge.handleNotify({
            conversation_key: memDispatch.conversationKey!,
            text: 'should fail'
          }),
        /forbidden/i
      )
      await assert.rejects(
        () =>
          rt.botBridge.handleProgress({
            request_id: memDispatch.requestId!,
            text: 'progress not allowed'
          }),
        /forbidden/i
      )

      // Narrowing group member access via Panel RPC revokes in-flight mem_ request permanently
      await w.request('tuitui.setGroupMemberAllowlist', {
        targetId: 'grp_alpha',
        accounts: ['someone_else']
      })
      await assert.rejects(
        () =>
          rt.botBridge.handleComplete({
            request_id: memDispatch.requestId!,
            answer: 'too late'
          }),
        /forbidden/i
      )

      // Unlisted group one-off request (`unl_`) revoked when allowOwnerInUnlistedGroups turned off
      const unlDispatch = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_unlisted_xyz',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        unlistedGroup: true,
        text: 'quick check'
      })
      assert.equal(unlDispatch.ok, true)
      assert.match(unlDispatch.conversationKey!, /^unl_/)
      await assert.rejects(
        () =>
          rt.botBridge.handleAsk({
            conversation_key: unlDispatch.conversationKey!,
            question: 'choose?',
            options: ['A', 'B']
          }),
        /forbidden/i
      )
      await w.request('tuitui.setOwnerUnlistedGroupAccess', { enabled: false })
      await assert.rejects(
        () =>
          rt.botBridge.handleComplete({
            request_id: unlDispatch.requestId!,
            answer: 'should be revoked'
          }),
        /forbidden/i
      )

      // 4. Switch to owner-dm -> public group writes are forbidden, priv_ handle persists & works
      await w.request('tuitui.setGroupReplyMode', { mode: 'owner-dm' })
      const dmGroupDispatch = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        chatName: 'Alpha Group',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'private summary'
      })
      assert.equal(dmGroupDispatch.ok, true)
      const privKey = dmGroupDispatch.conversationKey!
      assert.match(privKey, /^priv_/)

      // Public tt_group_ key notify is forbidden while groupReplyMode === 'owner-dm'
      const savedHandles = await rt.configStore.listReplyHandles()
      assert.ok(savedHandles.some((h) => h.conversationKey === privKey))
      await rt.botBridge.handleNotify({
        conversation_key: privKey,
        text: 'Async private update'
      })
      const lastMsg = mock.sentTexts[mock.sentTexts.length - 1] as { to: { accounts?: string[] } }
      assert.deepEqual(lastMsg.to, { accounts: ['alice_owner'] })

      // 5. Directory lookup RPCs (searchUsers, listRobotGroups, listGroupMembers, addAccountAccess)
      const searchRes = await w.request('tuitui.searchUsers', { keyword: '王五' })
      assert.equal(searchRes.ok, true)
      assert.equal(searchRes.users[0]?.account, 'wangwu')

      const groupRes = await w.request('tuitui.listRobotGroups')
      assert.equal(groupRes.ok, true)
      assert.equal(groupRes.groups[0]?.name, '核心架构群')
      assert.equal(groupRes.groups[0]?.inAllowlist, true)

      const memRes = await w.request('tuitui.listGroupMembers', { groupId: 'grp_alpha' })
      assert.equal(memRes.ok, true)
      assert.equal(memRes.members[0]?.name, '王五')

      await w.request('tuitui.addAccountAccess', {
        account: 'wangwu',
        role: 'operator',
        name: '王五'
      })

      // 5b. Removing a group from allowlist also prunes its stale member policies (no silent resurrection)
      await w.request('tuitui.setGroupMemberAccess', { targetId: 'grp_alpha', enabled: true })
      await w.request('tuitui.removeAllowedTarget', { kind: 'group', id: 'grp_alpha' })
      await w.request('tuitui.setGroupAllowlist', {
        groupId: 'grp_alpha',
        name: '核心架构群',
        enabled: true
      })
      const snapReadded = (await w.request('tuitui.getState')) as {
        allowedTargets: Array<{ targetId: string; allowAllMembers: boolean; allowedMemberCount: number }>
      }
      const readdedGrp = snapReadded.allowedTargets.find((t) => t.targetId === 'grp_alpha')
      assert.equal(readdedGrp?.allowAllMembers, false)
      assert.equal(readdedGrp?.allowedMemberCount, 0)

      // 5c. On-demand paginated chat search & file URL resolution via real worker MCP handler
      const searchExec = await (
        rt.mcpServer as unknown as {
          executeTool: (
            name: string,
            args: Record<string, unknown>
          ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
        }
      ).executeTool('tuitui_search_chat_history', {
        targetType: 'group',
        targetId: 'grp_alpha',
        query: '部署方案',
        maxPages: 3
      })
      assert.equal(searchExec.isError, undefined)
      const searchData = JSON.parse(searchExec.content[0].text) as {
        count: number
        pagesScanned: number
        matches: Array<{ text: string }>
      }
      assert.equal(searchData.count, 1)
      assert.equal(searchData.pagesScanned, 2)
      assert.ok(searchData.matches[0].text.includes('部署方案'))

      const fidExec = await (
        rt.mcpServer as unknown as {
          executeTool: (
            name: string,
            args: Record<string, unknown>
          ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
        }
      ).executeTool('tuitui_get_file_url', { fid: 'fid_abc' })
      assert.equal(fidExec.isError, undefined)
      const fidData = JSON.parse(fidExec.content[0].text) as {
        count: number
        urls: Record<string, string>
      }
      assert.equal(fidData.urls['fid_abc'], 'https://cdn.tuitui.test/fid_abc')

      // 6. Export diagnostics: zero secrets, zero raw appId, zero account/group IDs or cached names
      const diag = await w.request('tuitui.exportDiagnostics')
      const diagStr = JSON.stringify(diag)
      assert.equal(diagStr.includes('super_secret_token_999'), false)
      assert.equal(diagStr.includes('mybot-secret-222'), false)
      assert.equal(diagStr.includes('app_real_987654321'), false)
      assert.equal(diagStr.includes('alice_owner'), false)
      assert.equal(diagStr.includes('grp_alpha'), false)
      assert.equal(diagStr.includes('核心架构群'), false)
      assert.equal(diagStr.includes('wangwu'), false)

      // Zero host capability refusals under the 4-capability manifest!
      assert.deepEqual(w.refusals, [])
    } finally {
      setWorkerTestOverrides(null)
      await w.deactivate()
    }
  })

  test('v0.2.7 cancellation: single/multi cancel, cross-conversation isolation, timed-out cancel, emoji + agent_end cleanup, callback rejection, and public + priv_ card cancellation', async () => {
    const mock = createMockTuituiClient()

    setWorkerTestOverrides({
      clientFactory: () => mock.client,
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      startMcpServer: false,
      autoConnect: false,
      webhookRetryDelaysMs: [0]
    })

    const w = await mountWorker(workerMod, {
      host: mockHost({
        settings: {
          appId: 'app_cancel_test',
          adminAccounts: 'alice_owner',
          allowedAccounts: 'bob_op',
          allowedGroups: 'grp_alpha\ngrp_beta',
          defaultBotName: 'MyBot',
          groupReplyMode: 'in-place',
          enableAgentReport: true
        },
        secrets: {
          app_secret: 'secret_cancel_999'
        }
      })
    })

    try {
      await w.request('tuitui.connect')
      mock.triggerConnected()
      await Promise.resolve()

      await w.request('tuitui.upsertBotRoute', {
        name: 'MyBot',
        webhookUrl: 'https://orca.local/hooks/mybot-cancel',
        enabled: true,
        setDefault: true
      })

      const rt = workerMod.getActiveWorkerRuntime()!

      // 1. Dispatch 2 requests in grp_alpha and 1 in grp_beta
      const r1 = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        messageId: 'msg_a1',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'task 1'
      })
      const r2 = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        messageId: 'msg_a2',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'task 2'
      })
      const rBeta = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_beta',
        messageId: 'msg_b1',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'beta task'
      })
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)
      assert.equal(rBeta.ok, true)
      assert.equal(rt.botBridge.getPendingCount(), 3)

      // 2. Cross-conversation cancel by requestId is strictly rejected
      const crossRes = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner',
        requestId: rBeta.requestId!
      })
      assert.equal(crossRes.wrongConversation, true)
      assert.deepEqual(crossRes.cancelledIds, [])
      assert.equal(rt.botBridge.getPendingCount(), 3)

      // 3. Same-conversation cancel by specific requestId cancels only r1
      const singleRes = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner',
        requestId: r1.requestId!
      })
      assert.deepEqual(singleRes.cancelledIds, [r1.requestId!])
      assert.equal(rt.botBridge.getPendingCount(), 2)

      // Re-cancelling same requestId reports alreadyFinished
      const repeatRes = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner',
        requestId: r1.requestId!
      })
      assert.equal(repeatRes.alreadyFinished, true)

      // Unknown requestId reports notFound
      const unknownRes = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner',
        requestId: 'req_does_not_exist'
      })
      assert.equal(unknownRes.notFound, true)

      // Cleared 👀 emoji and reported agent_end exactly once for r1
      assert.ok(
        mock.emojiCalls.some(
          (c) =>
            (c as { messageId: string; emoji: string; cancel: boolean }).messageId === 'msg_a1' &&
            (c as { emoji: string }).emoji === '👀' &&
            (c as { cancel: boolean }).cancel === true
        )
      )
      assert.equal(mock.agentReports.filter((e) => e.event === 'agent_end').length, 1)

      // Subsequent progress / complete / fail for cancelled r1 all throw BridgeForbiddenError with exact message
      for (const op of [
        () => rt.botBridge.handleProgress({ request_id: r1.requestId!, text: 'working' }),
        () => rt.botBridge.handleComplete({ request_id: r1.requestId!, answer: 'done' }),
        () => rt.botBridge.handleFail({ request_id: r1.requestId!, error: 'boom' })
      ]) {
        await assert.rejects(
          op,
          (err: unknown) =>
            err instanceof BridgeForbiddenError &&
            err.message === 'forbidden: request was cancelled by user'
        )
      }

      // 4. Mark r2 timedOut (still awaiting late delivery) and cancel all in grp_alpha
      const internalMap = (
        rt.botBridge as unknown as { pendingRequests: Map<string, { timedOut: boolean }> }
      ).pendingRequests
      internalMap.get(r2.requestId!)!.timedOut = true

      const allAlphaRes = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner'
      })
      assert.deepEqual(allAlphaRes.cancelledIds, [r2.requestId!])
      await assert.rejects(
        () => rt.botBridge.handleComplete({ request_id: r2.requestId!, answer: 'late answer' }),
        /forbidden: request was cancelled by user/
      )
      // grp_beta request remains untouched and completable
      const betaDone = await rt.botBridge.handleComplete({
        request_id: rBeta.requestId!,
        answer: 'beta done'
      })
      assert.equal(betaDone.ok, true)

      // 5. Public decision card cancellation + anti-double-click + durable conversation_key preserved
      const askPub = await rt.botBridge.handleAsk({
        conversation_key: r1.conversationKey!,
        question: 'Deploy now?',
        options: ['Yes', 'No']
      })
      const cancelledPub = await rt.botBridge.cancelPendingQuestionsForConversation({
        kind: 'group',
        targetId: 'grp_alpha',
        reason: '已取消'
      })
      assert.deepEqual(cancelledPub, [askPub.question_id])
      assert.equal(mock.modifiedCards.length, 1)

      // Clicking cancelled card is rejected
      const clickCancelled = await rt.botBridge.handleBotCardAction(
        { a: 'bot_choice', rid: askPub.question_id, ck: r1.conversationKey!, opt: '0' },
        { account: 'alice_owner', name: 'Alice', role: 'admin' }
      )
      assert.equal(clickCancelled.ok, false)
      assert.ok(clickCancelled.error?.includes('已'))

      // Persistent conversation_key still exists and accepts notify
      assert.ok(rt.botBridge.getConversation(r1.conversationKey!))
      await rt.botBridge.handleNotify({
        conversation_key: r1.conversationKey!,
        text: 'conversation still valid'
      })

      // 6. owner-dm priv_ decision card cancellation locks the DM card without leaking publicly
      await w.request('tuitui.setGroupReplyMode', { mode: 'owner-dm' })
      const dmGroup = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        chatName: 'Alpha Group',
        messageId: 'msg_priv_1',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'private ask test'
      })
      assert.match(dmGroup.conversationKey!, /^priv_/)

      const askPriv = await rt.botBridge.handleAsk({
        conversation_key: dmGroup.conversationKey!,
        question: 'Private confirm?',
        options: ['Approve', 'Reject']
      })
      const emojiBefore = mock.emojiCalls.length
      const agentEndBefore = mock.agentReports.filter((e) => e.event === 'agent_end').length

      const cancelPrivReq = await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner'
      })
      assert.deepEqual(cancelPrivReq.cancelledIds, [dmGroup.requestId!])
      // owner-dm cancel does NOT touch public emoji or public agent_end
      assert.equal(mock.emojiCalls.length, emojiBefore)
      assert.equal(mock.agentReports.filter((e) => e.event === 'agent_end').length, agentEndBefore)

      const cancelPrivCards = await rt.botBridge.cancelPendingQuestionsForConversation({
        kind: 'group',
        targetId: 'grp_alpha'
      })
      assert.deepEqual(cancelPrivCards, [askPriv.question_id])
      const lastLocked = mock.modifiedCards[mock.modifiedCards.length - 1] as {
        to: { accounts?: string[] }
      }
      assert.deepEqual(lastLocked.to, { accounts: ['alice_owner'] })

      const clickPrivCancelled = await rt.botBridge.handleBotCardAction(
        { a: 'bot_choice', rid: askPriv.question_id, ck: dmGroup.conversationKey!, opt: '0' },
        { account: 'alice_owner', name: 'Alice', role: 'admin' }
      )
      assert.equal(clickPrivCancelled.ok, false)

      assert.deepEqual(w.refusals, [])
    } finally {
      setWorkerTestOverrides(null)
      await w.deactivate()
    }
  })

  test('R1 B2/B3: concurrent cancel inside handleProgress getAllDynamicSecrets blocks delivery & llm_output, and cancelled handleBotCardAction suppresses retry prompt', async () => {
    const mock = createMockTuituiClient()

    let fetchInterceptor: typeof fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch

    setWorkerTestOverrides({
      clientFactory: () => mock.client,
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) =>
        fetchInterceptor(input, init)) as typeof fetch,
      startMcpServer: false,
      autoConnect: false,
      webhookRetryDelaysMs: [0]
    })

    const w = await mountWorker(workerMod, {
      host: mockHost({
        settings: {
          appId: 'app_r1_race',
          adminAccounts: 'alice_owner',
          allowedGroups: 'grp_alpha',
          defaultBotName: 'MyBot',
          groupReplyMode: 'in-place',
          enableAgentReport: true
        },
        secrets: {
          app_secret: 'secret_r1_race_999'
        }
      })
    })

    try {
      await w.request('tuitui.connect')
      mock.triggerConnected()
      await Promise.resolve()

      await w.request('tuitui.upsertBotRoute', {
        name: 'MyBot',
        webhookUrl: 'https://orca.local/hooks/mybot-r1',
        enabled: true,
        setDefault: true
      })

      const rt = workerMod.getActiveWorkerRuntime()!

      // B3: Concurrent /cancel lands inside handleProgress's getAllDynamicSecrets() async window
      const dispatched = await rt.botBridge.dispatchToBot({
        botName: 'MyBot',
        kind: 'group',
        targetId: 'grp_alpha',
        messageId: 'msg_b3_1',
        senderAccount: 'alice_owner',
        senderRole: 'admin',
        text: 'progress race test'
      })
      assert.equal(dispatched.ok, true)

      const origGetSecrets = rt.configStore.getAllDynamicSecrets.bind(rt.configStore)
      let inSecretsWindowResolve!: () => void
      const inSecretsWindow = new Promise<void>((resolve) => {
        inSecretsWindowResolve = resolve
      })
      let releaseSecrets!: () => void
      const secretsGate = new Promise<void>((resolve) => {
        releaseSecrets = resolve
      })
      let intercepted = false
      rt.configStore.getAllDynamicSecrets = async () => {
        const secrets = await origGetSecrets()
        if (!intercepted) {
          intercepted = true
          inSecretsWindowResolve()
          await secretsGate
        }
        return secrets
      }

      const sentBeforeProgress = mock.sentTexts.length
      const progressPromise = rt.botBridge.handleProgress({
        request_id: dispatched.requestId!,
        text: 'must never be delivered',
        stage: 'step-1'
      })

      await inSecretsWindow
      await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner'
      })
      releaseSecrets()

      await assert.rejects(
        () => progressPromise,
        (err: unknown) =>
          err instanceof BridgeForbiddenError &&
          err.message === 'forbidden: request was cancelled by user'
      )
      rt.configStore.getAllDynamicSecrets = origGetSecrets

      // Zero progress messages delivered, and zero llm_output reported after agent_end
      assert.equal(mock.sentTexts.length, sentBeforeProgress)
      const agentEndIdx = mock.agentReports.findIndex((e) => e.event === 'agent_end')
      assert.ok(agentEndIdx >= 0)
      const afterEndEvents = mock.agentReports.slice(agentEndIdx + 1)
      assert.deepEqual(afterEndEvents, [])

      // B2 card cleanup: cancelling while handleBotCardAction webhook is in-flight suppresses retry prompt
      const ask = await rt.botBridge.handleAsk({
        conversation_key: dispatched.conversationKey!,
        question: 'Confirm release?',
        options: ['Ship', 'Hold']
      })

      let cardFetchStartedResolve!: () => void
      const cardFetchStarted = new Promise<void>((resolve) => {
        cardFetchStartedResolve = resolve
      })
      let releaseCardFetch!: (res: Response) => void
      const cardFetchGate = new Promise<Response>((resolve) => {
        releaseCardFetch = resolve
      })
      fetchInterceptor = (async () => {
        cardFetchStartedResolve()
        return cardFetchGate
      }) as typeof fetch

      const sentBeforeCardClick = mock.sentTexts.length
      const cardActionPromise = rt.botBridge.handleBotCardAction(
        {
          a: 'bot_choice',
          rid: ask.question_id,
          ck: dispatched.conversationKey!,
          opt: '0'
        },
        { account: 'alice_owner', name: 'Alice', role: 'admin' }
      )

      await cardFetchStarted
      await rt.botBridge.cancelConversationRequests({
        kind: 'group',
        targetId: 'grp_alpha',
        actorAccount: 'alice_owner'
      })
      await rt.botBridge.cancelPendingQuestionsForConversation({
        kind: 'group',
        targetId: 'grp_alpha',
        reason: '已取消'
      })
      releaseCardFetch(new Response(JSON.stringify({ ok: true }), { status: 200 }))

      const cardRes = await cardActionPromise
      assert.equal(cardRes.ok, false)
      assert.equal(cardRes.cancelled, true)
      // Must NOT send "回调 Orca Bot 失败（可重试点击卡片）"
      assert.equal(mock.sentTexts.length, sentBeforeCardClick)

      assert.deepEqual(w.refusals, [])
    } finally {
      setWorkerTestOverrides(null)
      await w.deactivate()
    }
  })
})
