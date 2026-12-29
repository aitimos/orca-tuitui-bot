import http from 'node:http'
import { assert, describe, test } from 'orca/testing'
import { DEFAULT_PLUGIN_SETTINGS, type ConversationBinding, type PluginSettings } from '../src/shared/types.js'
import { MCP_TOOLS, TuituiMcpServer, type McpServerDeps } from '../src/worker/mcp-server.js'
import { isSensitiveLocalPath } from '../src/worker/redact.js'

interface RawHttpResult {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  json: unknown
}

function sendRawHttp(opts: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.body === undefined
        ? ''
        : typeof opts.body === 'string'
          ? opts.body
          : JSON.stringify(opts.body)

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': String(Buffer.byteLength(payload, 'utf8')) } : {}),
          ...opts.headers
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown = null
          try {
            parsed = text ? JSON.parse(text) : null
          } catch {
            parsed = null
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            json: parsed
          })
        })
      }
    )

    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('TuituiMcpServer (Streamable HTTP JSON-RPC 2.0)', () => {
  test('handles initialize, notifications/initialized, tools/list, tools/call, security & anti-DNS-rebinding', async () => {
    const settings: PluginSettings = {
      ...DEFAULT_PLUGIN_SETTINGS,
      mcpAllowAnyTarget: false
    }
    const bindings: ConversationBinding[] = [
      {
        id: 'direct:alice',
        kind: 'direct',
        targetId: 'alice',
        label: 'Alice',
        botName: 'MyBot',
        updatedAt: 1000
      }
    ]
    const calls = {
      sendMessage: [] as unknown[],
      uploadFileSpace: [] as unknown[],
      bridgeComplete: [] as unknown[]
    }
    let activityCount = 0
    const toolTraces: string[] = []

    const deps: McpServerDeps = {
      isConnected: () => true,
      getSettings: async () => ({ ...settings }),
      listBindings: async () => bindings,
      listAllowlistedTargets: async () => ({
        accounts: [{ account: 'alice', name: '张三', role: 'admin' }],
        groups: [{ groupId: 'grp_1', name: '核心群' }],
        channels: []
      }),
      searchUsers: async ({ keyword, allowDirectorySearch }) => {
        const all = [
          { account: 'alice', name: '张三', inAllowlist: true },
          { account: 'stranger', name: '路人', inAllowlist: false }
        ]
        return all.filter(
          (u) =>
            (allowDirectorySearch || u.inAllowlist) &&
            (u.account.includes(keyword) || (u.name?.includes(keyword) ?? false))
        )
      },
      isTargetAllowed: async (kind, targetId) =>
        (kind === 'account' && targetId === 'alice') ||
        (kind === 'group' && targetId === 'grp_1') ||
        (kind === 'team' && targetId === 'team_allowed'),
      isSensitivePath: (filePath) => isSensitiveLocalPath(filePath),
      onActivity: () => {
        activityCount += 1
      },
      onToolStart: (toolName) => {
        toolTraces.push(`start:${toolName}`)
        return toolName
      },
      onToolFinish: (_trace, toolName, outcome) => {
        toolTraces.push(`end:${toolName}:${outcome.ok}`)
      },
      onAudit: async () => {},
      sendMessage: async (p) => {
        calls.sendMessage.push(p)
        return { ok: true, msgid: 'sent_1' }
      },
      getChatHistory: async () => ({ msgs: [] }),
      searchChatHistory: async (p) => ({
        count: 1,
        matches: [{ user_account: 'alice', text: `matched:${p.query ?? ''}` }],
        scannedMessages: 10,
        pagesScanned: 1,
        hasMore: false
      }),
      resolveConversationTarget: async (key) => {
        if (key === 'tt_group_allowed') return { targetType: 'group', targetId: 'grp_1' }
        throw new Error('forbidden: scoped key')
      },
      getFileUrls: async (fids) =>
        Object.fromEntries(fids.map((fid) => [fid, `https://files.tuitui.test/${fid}`])),
      sendTeamsPost: async () => ({ ok: true }),
      getTeamsPostChain: async () => [],
      listFileSpace: async () => [],
      uploadFileSpace: async (p) => {
        calls.uploadFileSpace.push(p)
        return { ok: true }
      },
      bridgeReportProgress: async (p) => ({ ok: true, ...p }),
      bridgeComplete: async (p) => {
        calls.bridgeComplete.push(p)
        return { ok: true, request_id: p.request_id, late: false }
      },
      bridgeFail: async (p) => ({ ok: true, ...p }),
      bridgeAsk: async (p) => ({ ok: true, question_id: 'ask_1', conversation_key: p.conversation_key }),
      bridgeNotify: async (p) => ({ ok: true, ...p }),
      bridgeSendFile: async (p) => ({ ok: true, ...p }),
      requestCreateGroup: async (p) => ({
        ok: true,
        status: 'pending_approval',
        approval_id: 'grp_test_1',
        group_name: p.name,
        owner: p.owner,
        members: p.members
      }),
      requestAddGroupMembers: async (p) => ({
        ok: true,
        status: 'pending_approval',
        approval_id: 'grp_test_2',
        group_id: p.groupId,
        members: p.members
      })
    }

    const server = new TuituiMcpServer(deps)
    const status = await server.start(0)
    assert.equal(status.running, true)
    assert.ok(status.port > 0)

    try {
      // 1. initialize
      const initRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }
      })
      assert.equal(initRes.status, 200)
      assert.ok(initRes.headers['mcp-session-id'])
      const initJson = initRes.json as { result: { protocolVersion: string; serverInfo: { name: string } } }
      assert.equal(initJson.result.serverInfo.name, 'orca-tuitui-bot')

      // 2. notifications/initialized -> 202 Accepted
      const notifRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: { jsonrpc: '2.0', method: 'notifications/initialized' }
      })
      assert.equal(notifRes.status, 202)

      // 3. tools/list -> all 18 tools
      const listRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
      })
      assert.equal(listRes.status, 200)
      const listJson = listRes.json as { result: { tools: Array<{ name: string }> } }
      assert.equal(listJson.result.tools.length, 18)
      assert.equal(listJson.result.tools.length, MCP_TOOLS.length)

      // 4. tuitui_list_bindings returns bindings + allowlisted accounts/groups
      const bindRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'tuitui_list_bindings', arguments: {} }
        }
      })
      assert.equal(bindRes.status, 200)
      const bindJson = bindRes.json as { result: { isError?: boolean; content: Array<{ text: string }> } }
      assert.equal(bindJson.result.isError, undefined)
      const bindPayload = JSON.parse(bindJson.result.content[0].text) as {
        count: number
        allowlistedAccounts?: Array<{ account: string; name?: string }>
        allowlistedGroups?: Array<{ groupId: string; name?: string }>
      }
      assert.equal(bindPayload.count, 1)
      assert.equal(bindPayload.allowlistedAccounts?.[0]?.account, 'alice')
      assert.equal(bindPayload.allowlistedGroups?.[0]?.groupId, 'grp_1')

      // 4b. tuitui_search_users restricts results to allowlist when mcpAllowAnyTarget=false
      const searchOk = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: 'tuitui_search_users', arguments: { keyword: '张' } }
        }
      })
      const searchOkPayload = JSON.parse(
        (searchOk.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      ) as { count: number; users: Array<{ account: string }> }
      assert.equal(searchOkPayload.count, 1)
      assert.equal(searchOkPayload.users[0]?.account, 'alice')

      const searchBlocked = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: { name: 'tuitui_search_users', arguments: { keyword: '路人' } }
        }
      })
      const searchBlockedPayload = JSON.parse(
        (searchBlocked.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      ) as { count: number }
      assert.equal(searchBlockedPayload.count, 0)
      assert.ok(toolTraces.includes('start:tuitui_search_users'))
      assert.ok(toolTraces.includes('end:tuitui_search_users:true'))

      // 5. tuitui_send_message: allowed target succeeds
      const sendOk = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'tuitui_send_message',
            arguments: { targetType: 'account', targetId: 'alice', text: 'Hello Alice' }
          }
        }
      })
      const sendOkJson = sendOk.json as { result: { isError?: boolean } }
      assert.equal(sendOkJson.result.isError, undefined)
      assert.equal(calls.sendMessage.length, 1)

      // 6. tuitui_send_message: denied target fails when mcpAllowAnyTarget=false
      const sendDenied = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'tuitui_send_message',
            arguments: { targetType: 'account', targetId: 'stranger', text: 'Should be blocked' }
          }
        }
      })
      const sendDeniedJson = sendDenied.json as { result: { isError?: boolean; content: Array<{ text: string }> } }
      assert.equal(sendDeniedJson.result.isError, true)
      assert.equal(calls.sendMessage.length, 1)

      // 7. tuitui_filespace_upload: rejects ~/.ssh/id_rsa
      const uploadDenied = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'tuitui_filespace_upload',
            arguments: {
              spaceType: 'group',
              spaceId: 'grp_1',
              cloudPath: '/stolen.key',
              localPath: '~/.ssh/id_rsa'
            }
          }
        }
      })
      const uploadDeniedJson = uploadDenied.json as { result: { isError?: boolean } }
      assert.equal(uploadDeniedJson.result.isError, true)
      assert.equal(calls.uploadFileSpace.length, 0)

      // 7b. tuitui_filespace_list enforces allowlist (denied for unauthorized group, allowed for team_allowed)
      const listDenied = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 61,
          method: 'tools/call',
          params: {
            name: 'tuitui_filespace_list',
            arguments: { spaceType: 'group', spaceId: 'grp_stranger' }
          }
        }
      })
      assert.equal((listDenied.json as { result: { isError?: boolean } }).result.isError, true)

      const listTeamOk = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 62,
          method: 'tools/call',
          params: {
            name: 'tuitui_filespace_list',
            arguments: { spaceType: 'team', spaceId: 'team_allowed' }
          }
        }
      })
      assert.equal((listTeamOk.json as { result: { isError?: boolean } }).result.isError, undefined)

      // 7c. syncSettings updates live status without restarting the server
      assert.equal(server.getStatus().allowAnyTarget, false)
      server.syncSettings({ enableMcpServer: true, mcpAllowAnyTarget: true })
      assert.equal(server.getStatus().allowAnyTarget, true)
      server.syncSettings({ enableMcpServer: true, mcpAllowAnyTarget: false })

      // 7d. owner-dm mode blocks public group sends when mcpAllowAnyTarget=false, while allowing read-only history
      settings.groupReplyMode = 'owner-dm'
      const groupSendBlocked = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 63,
          method: 'tools/call',
          params: {
            name: 'tuitui_send_message',
            arguments: { targetType: 'group', targetId: 'grp_1', text: 'Should be blocked in owner-dm' }
          }
        }
      })
      assert.equal((groupSendBlocked.json as { result: { isError?: boolean } }).result.isError, true)

      const groupHistOk = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 64,
          method: 'tools/call',
          params: {
            name: 'tuitui_get_chat_history',
            arguments: { targetType: 'group', targetId: 'grp_1', limit: 5 }
          }
        }
      })
      assert.equal((groupHistOk.json as { result: { isError?: boolean } }).result.isError, undefined)
      settings.groupReplyMode = 'in-place'
      assert.ok(activityCount > 0)

      // 7e. tuitui_search_chat_history enforces allowlist & supports conversation_key; tuitui_get_file_url resolves fids on demand
      const searchChatOk = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 65,
          method: 'tools/call',
          params: {
            name: 'tuitui_search_chat_history',
            arguments: { conversation_key: 'tt_group_allowed', query: 'deploy', relativeTime: '7d' }
          }
        }
      })
      assert.equal((searchChatOk.json as { result: { isError?: boolean } }).result.isError, undefined)

      const searchChatDenied = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 66,
          method: 'tools/call',
          params: {
            name: 'tuitui_search_chat_history',
            arguments: { targetType: 'group', targetId: 'grp_unlisted', query: 'secret' }
          }
        }
      })
      assert.equal((searchChatDenied.json as { result: { isError?: boolean } }).result.isError, true)

      const fileUrlRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 67,
          method: 'tools/call',
          params: {
            name: 'tuitui_get_file_url',
            arguments: { fids: ['fid_1', 'fid_2'] }
          }
        }
      })
      const fileUrlPayload = JSON.parse(
        (fileUrlRes.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      ) as { count: number; urls: Record<string, string> }
      assert.equal(fileUrlPayload.count, 2)
      assert.equal(fileUrlPayload.urls['fid_1'], 'https://files.tuitui.test/fid_1')

      // 8. tuitui_bridge_complete
      const bridgeRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'tuitui_bridge_complete',
            arguments: { request_id: 'req_123', answer: 'All checks passed!' }
          }
        }
      })
      const bridgeJson = bridgeRes.json as { result: { isError?: boolean } }
      assert.equal(bridgeJson.result.isError, undefined)
      assert.equal(calls.bridgeComplete.length, 1)
      assert.deepEqual(calls.bridgeComplete[0], {
        request_id: 'req_123',
        answer: 'All checks passed!'
      })

      // 8b. allowGroupManagement opens directory search for tuitui_search_users without relaxing send_message
      settings.allowGroupManagement = true
      const dirSearchRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 71,
          method: 'tools/call',
          params: { name: 'tuitui_search_users', arguments: { keyword: 'stranger' } }
        }
      })
      const dirSearchPayload = JSON.parse(
        (dirSearchRes.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      ) as { allowDirectorySearch: boolean; count: number; users: Array<{ account: string; inAllowlist: boolean }> }
      assert.equal(dirSearchPayload.allowDirectorySearch, true)
      assert.equal(dirSearchPayload.count, 1)
      assert.equal(dirSearchPayload.users[0].account, 'stranger')
      assert.equal(dirSearchPayload.users[0].inAllowlist, false)

      // Sending DM to stranger is STILL forbidden even with allowGroupManagement=true
      const stillBlockedDm = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 72,
          method: 'tools/call',
          params: {
            name: 'tuitui_send_message',
            arguments: { targetType: 'account', targetId: 'stranger', text: 'hi' }
          }
        }
      })
      assert.equal((stillBlockedDm.json as { result: { isError?: boolean } }).result.isError, true)

      // 8c. tuitui_create_group & tuitui_add_group_members dispatch cleanly
      const createGrpRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 73,
          method: 'tools/call',
          params: {
            name: 'tuitui_create_group',
            arguments: { name: '临时项目群', owner: 'alice', members: ['alice', 'stranger'] }
          }
        }
      })
      const createGrpJson = createGrpRes.json as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      assert.equal(createGrpJson.result.isError, undefined)
      const createGrpPayload = JSON.parse(createGrpJson.result.content[0].text) as {
        status: string
        approval_id: string
      }
      assert.equal(createGrpPayload.status, 'pending_approval')
      assert.equal(createGrpPayload.approval_id, 'grp_test_1')

      const addMemRes = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        body: {
          jsonrpc: '2.0',
          id: 74,
          method: 'tools/call',
          params: {
            name: 'tuitui_add_group_members',
            arguments: { groupId: 'grp_1', members: ['stranger'] }
          }
        }
      })
      const addMemJson = addMemRes.json as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      assert.equal(addMemJson.result.isError, undefined)
      const addMemPayload = JSON.parse(addMemJson.result.content[0].text) as {
        status: string
        approval_id: string
      }
      assert.equal(addMemPayload.status, 'pending_approval')
      assert.equal(addMemPayload.approval_id, 'grp_test_2')

      // 9. Anti-DNS-rebinding: reject non-localhost Host and Origin headers with 403
      const badHost = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        headers: { Host: 'evil.attacker.com:19471' },
        body: { jsonrpc: '2.0', id: 8, method: 'ping' }
      })
      assert.equal(badHost.status, 403)

      const badOrigin = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        headers: { Origin: 'https://evil.attacker.com' },
        body: { jsonrpc: '2.0', id: 9, method: 'ping' }
      })
      assert.equal(badOrigin.status, 403)

      // Valid localhost Origin succeeds
      const goodOrigin = await sendRawHttp({
        port: status.port,
        path: '/mcp',
        headers: { Origin: 'http://localhost:3000' },
        body: { jsonrpc: '2.0', id: 10, method: 'ping' }
      })
      assert.equal(goodOrigin.status, 200)
    } finally {
      await server.stop()
      assert.equal(server.getStatus().running, false)
    }
  })
})
