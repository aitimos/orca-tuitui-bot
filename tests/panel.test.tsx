import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel.js'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type DiagnosticsBundle,
  type PluginStateSnapshot
} from '../src/shared/types.js'

function makeSnapshot(overrides?: Partial<PluginStateSnapshot>): PluginStateSnapshot {
  return {
    connectionStatus: 'connected',
    hasAppSecret: true,
    botProfile: {
      appId: 'app_demo_001',
      name: 'OrcaTuituiBot',
      fetchedAt: 1_700_000_000_000
    },
    settings: {
      ...DEFAULT_PLUGIN_SETTINGS,
      appId: 'app_demo_001',
      defaultBotName: 'MyBot',
      adminAccounts: 'alice',
      allowedGroups: 'grp_1'
    },
    adminAccountsResolved: ['alice'],
    adminUsersResolved: [{ account: 'alice', name: '张三' }],
    allowedAccountsResolved: [{ account: 'bob', name: '李四' }],
    pairing: { active: false },
    bindings: [
      {
        id: 'direct:alice',
        kind: 'direct',
        targetId: 'alice',
        label: 'Alice DM',
        botName: 'MyBot',
        updatedAt: 1_700_000_000_000
      }
    ],
    botRoutes: [
      {
        name: 'MyBot',
        description: 'Default assistant',
        enabled: true,
        isDefault: true,
        webhookConfigured: true,
        webhookInvalid: false,
        verifiedAt: '2026-12-29T08:00:00.000Z',
        webhookPreview: 'https://orca.local/****1234',
        updatedAt: 1_700_000_000_000
      }
    ],
    pendingBridgeCount: 0,
    discoveredTargets: [
      {
        id: 'group:grp_new',
        kind: 'group',
        targetId: 'grp_new',
        name: 'Design Review',
        firstSeenAt: 1_700_000_000_000,
        lastSeenAt: 1_700_000_000_000,
        mentions: 2,
        adminMentioned: true
      }
    ],
    allowedTargets: [
      {
        id: 'grp_1',
        kind: 'group',
        targetId: 'grp_1',
        name: '核心研发群',
        allowAllMembers: false,
        allowedMemberCount: 0,
        allowedMembers: []
      }
    ],
    groupMemberChatIdsResolved: [],
    groupMemberAllowlistResolved: {},
    mcpServer: {
      enabled: true,
      running: true,
      url: 'http://127.0.0.1:19471/mcp',
      port: 19471,
      allowAnyTarget: false,
      toolCount: 13
    },
    shortcutSync: {
      synced: true,
      count: 6
    },
    checklist: [],
    auditLogs: [
      {
        id: 'log_1',
        timestamp: 1_700_000_000_000,
        level: 'info',
        category: 'mcp',
        message: 'MCP server started'
      }
    ],
    ...overrides
  }
}

describe('Tuitui Bot panel v0.2.1 (src/panel.tsx)', () => {
  test('renders streamlined 3-step wizard, user/group directory lookup, routes, and diagnostics with zero refusals', async () => {
    let state = makeSnapshot()
    const recordedRequests: Array<{ name: string; input: unknown }> = []

    const diagnosticsBundle: DiagnosticsBundle = {
      exportedAt: 1_700_000_001_000,
      pluginVersion: '0.2.1',
      connectionStatus: 'connected',
      hasAppId: true,
      hasAppSecret: true,
      apiBaseUrl: DEFAULT_PLUGIN_SETTINGS.apiBaseUrl,
      wsBaseUrl: DEFAULT_PLUGIN_SETTINGS.wsBaseUrl,
      botProfile: null,
      accessMode: 'allowlist',
      groupReplyMode: 'in-place',
      allowOwnerInUnlistedGroups: false,
      adminCount: 1,
      allowedAccountCount: 1,
      allowedGroupCount: 1,
      allowedTeamsChannelCount: 0,
      groupMemberChatCount: 0,
      groupMemberAllowlistGroupCount: 0,
      discoveredTargetCount: 1,
      verifiedRouteCount: 1,
      persistedConversationCount: 1,
      replyHandleCount: 0,
      bindingCount: 1,
      bindingsSummary: [],
      botRouteCount: 1,
      botRoutesSummary: [],
      mcpServer: state.mcpServer,
      shortcutSync: state.shortcutSync,
      wsTransitions: [],
      recentApiErrors: [],
      recentAuditLogs: []
    }

    const host = mockHost({
      requests: {
        'tuitui.getState': () => {
          recordedRequests.push({ name: 'tuitui.getState', input: undefined })
          return state
        },
        'tuitui.probeDm': (input) => {
          recordedRequests.push({ name: 'tuitui.probeDm', input })
          const selfCheck = {
            state: 'sent' as const,
            targetAccount: 'alice',
            sentAt: Date.now()
          }
          state = { ...state, selfCheck }
          return { ok: true, selfCheck }
        },
        'tuitui.searchUsers': (input) => {
          recordedRequests.push({ name: 'tuitui.searchUsers', input })
          return {
            ok: true,
            users: [{ account: 'wangwu', name: '王五', dept: '基础架构部' }]
          }
        },
        'tuitui.addAccountAccess': (input) => {
          recordedRequests.push({ name: 'tuitui.addAccountAccess', input })
          return state
        },
        'tuitui.listRobotGroups': () => {
          recordedRequests.push({ name: 'tuitui.listRobotGroups', input: undefined })
          return {
            ok: true,
            groups: [{ groupId: 'grp_2', name: '产品评审群', inAllowlist: false }]
          }
        },
        'tuitui.setGroupAllowlist': (input) => {
          recordedRequests.push({ name: 'tuitui.setGroupAllowlist', input })
          return state
        },
        'tuitui.allowDiscoveredTarget': (input) => {
          recordedRequests.push({ name: 'tuitui.allowDiscoveredTarget', input })
          state = { ...state, discoveredTargets: [] }
          return state
        },
        'tuitui.exportDiagnostics': () => {
          recordedRequests.push({ name: 'tuitui.exportDiagnostics', input: undefined })
          return diagnosticsBundle
        }
      }
    })

    const p = await mount(panel, { host })
    try {
      // Tab 1: Streamlined Wizard & Overview
      assert.ok(p.find({ type: 'Heading', text: 'Tuitui Bot' }))
      await p.press({ type: 'Button', text: '私聊自检' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.probeDm'))

      // Tab 2: People & Group Allowlist with real name/group search
      await p.select({ type: 'Tabs' }, 'access')
      await p.type({ type: 'Input', label: '搜索推推同事（姓名或账号）' }, '王五', { replace: true })
      await p.press({ type: 'Button', text: '搜索' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.searchUsers'))
      assert.ok(p.find({ type: 'Text', text: '王五 (wangwu)' }))

      await p.press({ type: 'Button', text: '加白名单' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.addAccountAccess'))

      await p.press({ type: 'Button', text: '拉取机器人所在群聊' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.listRobotGroups'))
      assert.ok(p.find({ type: 'Text', text: '产品评审群' }))

      // Tab 3: Bot Routes
      await p.select({ type: 'Tabs' }, 'bindings')
      assert.equal(p.rowsOf({ type: 'Table', label: 'Orca Bot 路由列表' }).length, 1)

      // Tab 4: Diagnostics & Logs
      await p.select({ type: 'Tabs' }, 'diagnostics')
      assert.equal(p.rowsOf({ type: 'Table', label: '审计日志列表' }).length, 1)
      await p.press({ type: 'Button', text: '导出脱敏诊断 JSON' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.exportDiagnostics'))

      assert.deepEqual(p.errors, [])
      assert.deepEqual(p.warnings, [])
      assert.deepEqual(p.refusals, [])
    } finally {
      await p.unmount()
    }
  })
})
