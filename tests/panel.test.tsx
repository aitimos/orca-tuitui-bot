import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel.js'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type DiagnosticsBundle,
  type PluginStateSnapshot,
  type WorkspaceSummary
} from '../src/shared/types.js'

function makeSnapshot(overrides?: Partial<PluginStateSnapshot>): PluginStateSnapshot {
  return {
    connectionStatus: 'disconnected',
    hasAppSecret: false,
    botProfile: null,
    settings: { ...DEFAULT_PLUGIN_SETTINGS },
    adminAccountsResolved: [],
    pairing: { active: false },
    bindings: [
      {
        id: 'direct:alice',
        kind: 'direct',
        targetId: 'alice',
        label: 'Alice DM',
        mode: 'workspace',
        workspaceId: 'ws_1',
        workspaceName: 'api-service',
        defaultAgent: 'claude',
        notifyStates: ['blocked', 'waiting', 'done'],
        updatedAt: 1_700_000_000_000
      }
    ],
    botRoutes: [
      {
        name: 'release-bot',
        description: 'Release helper',
        enabled: true,
        webhookPreview: 'https://orca.local/****1234',
        updatedAt: 1_700_000_000_000
      }
    ],
    mcpServer: {
      enabled: true,
      running: true,
      url: 'http://127.0.0.1:19471/mcp',
      port: 19471,
      allowAnyTarget: false
    },
    shortcutSync: {
      synced: false,
      count: 0
    },
    checklist: [
      {
        id: 'credentials',
        title: '配置机器人 AppID 与加密 AppSecret',
        status: 'pending',
        detail: '尚未配置 AppID 与 AppSecret'
      }
    ],
    auditLogs: [
      {
        id: 'log_1',
        timestamp: 1_700_000_000_000,
        level: 'info',
        category: 'mcp',
        message: 'MCP server started',
        detail: 'http://127.0.0.1:19471/mcp'
      }
    ],
    focusedWorkspace: {
      workspaceId: 'ws_1',
      displayName: 'api-service',
      branch: 'main',
      terminalCount: 1
    },
    ...overrides
  }
}

describe('Tuitui Bot panel (src/panel.tsx)', () => {
  test('renders all 4 tabs cleanly, handles credentials, pairing code, and diagnostics export with zero refusals', async () => {
    let state = makeSnapshot()
    const workspaces: WorkspaceSummary[] = [
      {
        id: 'ws_1',
        name: 'api-service',
        kind: 'worktree',
        branch: 'main',
        hostId: 'local',
        statusState: 'active',
        terminalCount: 1
      }
    ]
    const recordedRequests: Array<{ name: string; input: unknown }> = []

    const diagnosticsBundle: DiagnosticsBundle = {
      exportedAt: 1_700_000_001_000,
      pluginVersion: '0.1.0',
      connectionStatus: 'disconnected',
      hasAppId: true,
      hasAppSecret: true,
      apiBaseUrl: DEFAULT_PLUGIN_SETTINGS.apiBaseUrl,
      wsBaseUrl: DEFAULT_PLUGIN_SETTINGS.wsBaseUrl,
      botProfile: null,
      accessMode: 'allowlist',
      adminCount: 0,
      allowedAccountCount: 0,
      allowedGroupCount: 0,
      allowedTeamsChannelCount: 0,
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
      results: {
        'secrets.protection': { status: 'os-keyring' },
        'files.saveAs': { status: 'saved' }
      },
      requests: {
        'tuitui.getState': () => {
          recordedRequests.push({ name: 'tuitui.getState', input: undefined })
          return state
        },
        'tuitui.listWorkspaces': () => {
          recordedRequests.push({ name: 'tuitui.listWorkspaces', input: undefined })
          return workspaces
        },
        'tuitui.saveCredentials': (input) => {
          recordedRequests.push({ name: 'tuitui.saveCredentials', input })
          state = makeSnapshot({
            hasAppSecret: true,
            settings: {
              ...state.settings,
              appId: input.appId,
              apiBaseUrl: input.apiBaseUrl ?? state.settings.apiBaseUrl,
              wsBaseUrl: input.wsBaseUrl ?? state.settings.wsBaseUrl
            }
          })
          return state
        },
        'tuitui.generatePairCode': () => {
          recordedRequests.push({ name: 'tuitui.generatePairCode', input: undefined })
          const pairing = { active: true, code: '654321', expiresAt: Date.now() + 600_000 }
          state = { ...state, pairing }
          return pairing
        },
        'tuitui.exportDiagnostics': () => {
          recordedRequests.push({ name: 'tuitui.exportDiagnostics', input: undefined })
          return diagnosticsBundle
        }
      }
    })

    const p = await mount(panel, { host })
    try {
      // Tab 1: Overview renders cleanly
      assert.ok(p.find({ type: 'Heading', text: 'Tuitui Bot' }))
      assert.ok(p.find({ type: 'Card', label: '配置检查清单' }))
      assert.ok(p.find({ type: 'Button', text: '连接' }))

      // Tab 2: Switch to Credentials & Security
      await p.select({ type: 'Tabs' }, 'credentials')
      assert.ok(p.find({ type: 'Card', label: '机器人凭据' }))

      await p.type({ type: 'Input', label: 'App ID' }, 'app_panel_001', { replace: true })
      await p.type({ type: 'Input', label: 'App Secret' }, 'secret_panel_xyz', { replace: true })
      await p.press({ type: 'Button', text: '保存凭据' })

      const saveReq = recordedRequests.find((r) => r.name === 'tuitui.saveCredentials')
      assert.ok(saveReq)
      assert.equal((saveReq.input as { appId: string }).appId, 'app_panel_001')
      assert.equal((saveReq.input as { appSecret: string }).appSecret, 'secret_panel_xyz')

      // Generate 6-digit pairing code
      await p.press({ type: 'Button', text: '生成 6 位认主码' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.generatePairCode'))
      assert.ok(p.find({ type: 'CodeView', label: '认主指令' }))

      // Tab 3: Switch to Bindings & Routing
      await p.select({ type: 'Tabs' }, 'bindings')
      assert.ok(p.find({ type: 'Card', label: '活跃会话绑定' }))
      assert.ok(p.find({ type: 'Card', label: 'Orca Bot Webhook 路由' }))
      assert.equal(p.rowsOf({ type: 'Table', label: '活跃绑定列表' }).length, 1)

      // Tab 4: Switch to Diagnostics & Logs
      await p.select({ type: 'Tabs' }, 'diagnostics')
      assert.ok(p.find({ type: 'Card', label: '审计日志' }))
      assert.ok(p.find({ type: 'Card', label: '脱敏诊断导出' }))
      assert.equal(p.rowsOf({ type: 'Table', label: '审计日志列表' }).length, 1)

      // Export redacted diagnostics JSON
      await p.press({ type: 'Button', text: '生成脱敏诊断 JSON' })
      assert.ok(recordedRequests.some((r) => r.name === 'tuitui.exportDiagnostics'))
      assert.ok(p.find({ type: 'CodeView', label: '脱敏诊断 JSON' }))

      // Verify zero errors, zero warnings, zero refusals
      assert.deepEqual(p.errors, [])
      assert.deepEqual(p.warnings, [])
      assert.deepEqual(p.refusals, [])
    } finally {
      await p.unmount()
    }
  })
})
