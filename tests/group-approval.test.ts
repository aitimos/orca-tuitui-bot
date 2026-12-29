import type {
  ToTarget,
  TuituiApiResponse,
  TuituiBotClient,
  TuituiOutboundInteractiveMessage
} from '@qihoo/tuitui-bot-sdk'
import { assert, describe, test } from 'orca/testing'
import {
  DEFAULT_PLUGIN_SETTINGS,
  type PluginSettings
} from '../src/shared/types.js'
import { AccessControl, PairingManager } from '../src/worker/access-control.js'
import type { OrcaBotBridge } from '../src/worker/bot-bridge.js'
import { CommandRouter } from '../src/worker/command-router.js'
import { ConfigStore, type ConfigStoreOrcaDeps } from '../src/worker/config-store.js'
import { GroupApprovalManager } from '../src/worker/group-approval.js'
import type { TuituiManager } from '../src/worker/tuitui-manager.js'

function createFakeConfigStore(initialSettings?: Partial<PluginSettings>): {
  store: ConfigStore
  settingsMap: Map<string, unknown>
} {
  const settingsMap = new Map<string, unknown>(
    Object.entries({ ...DEFAULT_PLUGIN_SETTINGS, ...initialSettings })
  )
  const storageMap = new Map<string, unknown>()
  const secretsMap = new Map<string, string>()

  const deps: ConfigStoreOrcaDeps = {
    settings: {
      get: async () => Object.fromEntries(settingsMap.entries()) as never,
      set: async (key: string, value: unknown) => {
        settingsMap.set(key, value)
      },
      onDidChange: () => ({ dispose() {} })
    } as never,
    secrets: {
      get: async (key: string) => secretsMap.get(key) ?? null,
      set: async (key: string, value: string) => {
        secretsMap.set(key, value)
      },
      delete: async (key: string) => {
        secretsMap.delete(key)
      }
    } as never,
    storage: {
      get: async (key: string) => storageMap.get(key),
      set: async (key: string, value: unknown) => {
        storageMap.set(key, value)
      },
      delete: async (key: string) => {
        storageMap.delete(key)
      }
    } as never,
    host: {
      has: () => false,
      call: async () => undefined
    } as never,
    log: () => {}
  }

  return { store: new ConfigStore(deps), settingsMap }
}

interface MockManagerHarness {
  manager: Pick<
    TuituiManager,
    'getClient' | 'sendInteractive' | 'modifyInteractive' | 'sendMarkdownOrAttachment'
  >
  sentCards: Array<{ target: ToTarget; card: TuituiOutboundInteractiveMessage; msgid: string }>
  modifiedCards: Array<{
    target: ToTarget
    messageId: string
    card: TuituiOutboundInteractiveMessage
  }>
  sentTexts: Array<{ target: ToTarget | null; text: string }>
  groupCreates: Array<{ name: string; owner: string; members: readonly string[] }>
  memberAdds: Array<{ groupId: string; members: readonly string[] }>
}

function createMockTuituiManager(opts?: {
  directoryUsers?: Array<Record<string, unknown>>
  createGroupId?: string
  useMsgIdsArrayResponse?: boolean
  failCreateWith?: string
}): MockManagerHarness {
  let msgSeq = 0
  const sentCards: MockManagerHarness['sentCards'] = []
  const modifiedCards: MockManagerHarness['modifiedCards'] = []
  const sentTexts: MockManagerHarness['sentTexts'] = []
  const groupCreates: MockManagerHarness['groupCreates'] = []
  const memberAdds: MockManagerHarness['memberAdds'] = []

  const directory = opts?.directoryUsers ?? [
    { account: 'alice', name: '张管理员', dept: ['研发中心'] },
    { account: 'bob', name: '李运营', dept: ['产品部'] },
    { account: 'charlie', name: '王临时', dept: ['安全部', '攻防组'] }
  ]

  const fakeClient = {
    group: {
      create: async (payload: { name: string; owner: string; members: readonly string[] }) => {
        if (opts?.failCreateWith) {
          throw new Error(opts.failCreateWith)
        }
        groupCreates.push(payload)
        return { group_id: opts?.createGroupId ?? 'grp_created_999' }
      },
      memberAdd: async (groupId: string, members: readonly string[]) => {
        memberAdds.push({ groupId, members })
        return { errcode: 0, errmsg: 'ok' } as TuituiApiResponse
      }
    },
    user: {
      search: async (keyword: string) =>
        directory.filter(
          (u) =>
            String(u.account).toLowerCase().includes(keyword.toLowerCase()) ||
            String(u.name ?? '').includes(keyword)
        )
    }
  } as unknown as TuituiBotClient

  const manager: MockManagerHarness['manager'] = {
    getClient: () => fakeClient,
    sendInteractive: async (target, card) => {
      const msgid = `card_msg_${++msgSeq}`
      sentCards.push({ target, card, msgid })
      if (opts?.useMsgIdsArrayResponse) {
        return {
          errcode: 0,
          errmsg: 'ok',
          msgids: [{ msgid }]
        } as unknown as TuituiApiResponse & { msgid?: string }
      }
      return { errcode: 0, errmsg: 'ok', msgid } as TuituiApiResponse & { msgid: string }
    },
    modifyInteractive: async (target, messageId, card) => {
      modifiedCards.push({ target, messageId, card })
      return { errcode: 0, errmsg: 'ok' } as TuituiApiResponse
    },
    sendMarkdownOrAttachment: async (target, text) => {
      sentTexts.push({ target, text })
      return { errcode: 0, errmsg: 'ok' } as TuituiApiResponse
    }
  }

  return {
    manager,
    sentCards,
    modifiedCards,
    sentTexts,
    groupCreates,
    memberAdds
  }
}

describe('GroupApprovalManager & Admin interactive card approval', () => {
  test('blocks group management when allowGroupManagement is disabled (fail-closed)', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: false,
      adminAccounts: 'alice',
      allowedAccounts: 'bob',
      allowedGroups: 'grp_1'
    })
    const harness = createMockTuituiManager()
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager
    })

    try {
      await assert.rejects(
        () => approval.requestCreateGroup({ name: '项目群', members: ['alice', 'charlie'] }),
        /Group management is disabled/
      )
      await assert.rejects(
        () => approval.requestAddGroupMembers({ groupId: 'grp_1', members: ['charlie'] }),
        /Group management is disabled/
      )
      assert.equal(harness.sentCards.length, 0)
    } finally {
      approval.dispose()
    }
  })

  test('allows allowlisted operator as group owner, rejects non-allowlisted owner, creates group only after Admin clicks Confirm, and does NOT auto-allowlist new group', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      adminAccounts: 'alice',
      allowedAccounts: 'bob',
      allowedGroups: 'grp_1'
    })
    const harness = createMockTuituiManager({ createGroupId: 'grp_new_888' })
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager
    })

    try {
      // Non-allowlisted owner is rejected
      await assert.rejects(
        () =>
          approval.requestCreateGroup({
            name: '非法群主测试',
            owner: 'charlie',
            members: ['alice', 'charlie']
          }),
        /must be an allowlisted account/
      )

      // Allowlisted operator (`bob`) is permitted as owner; external colleague (`charlie`) is permitted in members
      const req = await approval.requestCreateGroup({
        name: '应急响应群',
        owner: 'bob',
        members: ['alice', 'bob', 'charlie', 'CHARLIE'], // dedupes case-insensitively
        reason: '线上排查协作'
      })

      assert.equal(req.status, 'pending_approval')
      assert.equal(req.sent_to_admins.length, 1)
      assert.equal(req.sent_to_admins[0], 'alice')
      assert.equal(req.members.length, 3)
      assert.equal(req.external_member_count, 1)
      assert.equal(harness.groupCreates.length, 0) // NOT created yet
      assert.equal(harness.sentCards.length, 1)
      assert.ok(harness.sentCards[0].card.body?.content?.includes('王临时 (charlie)'))
      assert.ok(harness.sentCards[0].card.body?.content?.includes('安全部 / 攻防组'))
      assert.ok(harness.sentCards[0].card.body?.content?.includes('[白名单外]'))

      // Non-admin click is rejected and does NOT consume pending approval
      const deniedClick = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'approve' },
        { account: 'bob', name: '李运营', role: 'operator' }
      )
      assert.equal(deniedClick.ok, false)
      assert.equal(harness.groupCreates.length, 0)
      assert.equal(approval.getPendingCount(), 1)

      // Admin approves -> creates group with locked parameters
      const approved = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'approve' },
        { account: 'alice', name: '张管理员', role: 'admin' },
        { toTarget: { accounts: ['alice'] }, messageId: harness.sentCards[0].msgid }
      )
      assert.equal(approved.ok, true)
      assert.equal(approved.status, 'approved')
      assert.equal(approved.group_id, 'grp_new_888')
      assert.equal(harness.groupCreates.length, 1)
      assert.deepEqual(harness.groupCreates[0], {
        name: '应急响应群',
        owner: 'bob',
        members: ['alice', 'bob', 'charlie']
      })

      // Card is locked via modifyInteractive
      assert.equal(harness.modifiedCards.length, 1)
      assert.ok(harness.modifiedCards[0].card.body?.content?.includes('grp_new_888'))

      // Second click is rejected (idempotent / anti-double-click)
      const secondClick = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'approve' },
        { account: 'alice', name: '张管理员', role: 'admin' }
      )
      assert.equal(secondClick.ok, false)
      assert.equal(harness.groupCreates.length, 1)

      // New group is NOT auto-added to allowedGroups, but its name is cached
      const settingsAfter = await store.getSettings()
      assert.equal(settingsAfter.allowedGroups.includes('grp_new_888'), false)
      const cache = await store.getDirectoryCache()
      assert.equal(cache.groups['grp_new_888'], '应急响应群')
    } finally {
      approval.dispose()
    }
  })

  test('enforces target group allowlist on addGroupMembers, shows whole-group read-only warning, and supports reject', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      adminAccounts: 'alice',
      allowedAccounts: 'bob',
      allowedGroups: 'grp_allowed',
      groupMemberChatIds: 'grp_allowed'
    })
    const harness = createMockTuituiManager()
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager
    })

    try {
      // Unlisted group is blocked
      await assert.rejects(
        () => approval.requestAddGroupMembers({ groupId: 'grp_unknown', members: ['charlie'] }),
        /not in allowedGroups/
      )

      // Allowlisted group with whole-group read-only enabled triggers safety warning on card
      const req = await approval.requestAddGroupMembers({
        groupId: 'grp_allowed',
        members: ['charlie']
      })
      assert.equal(req.whole_group_read_only_warning, true)
      assert.ok(harness.sentCards[0].card.body?.content?.includes('全员只读'))

      // Admin rejects -> memberAdd is never called and card is locked
      const rejected = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'reject' },
        { account: 'alice', name: '张管理员', role: 'admin' }
      )
      assert.equal(rejected.ok, true)
      assert.equal(rejected.status, 'rejected')
      assert.equal(harness.memberAdds.length, 0)
      assert.equal(harness.modifiedCards.length, 1)
      assert.ok(harness.modifiedCards[0].card.body?.title?.includes('拒绝'))
    } finally {
      approval.dispose()
    }
  })

  test('enforces member count limit, hourly rate limit, and routes interactive_action via CommandRouter', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      adminAccounts: 'alice',
      allowedGroups: 'grp_1'
    })
    const harness = createMockTuituiManager()
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager,
      maxMembers: 2,
      maxCreatesPerHour: 1
    })

    const accessControl = new AccessControl(await store.getSettings())
    const router = new CommandRouter({
      orca: { settings: {} as never, log: () => {} },
      configStore: store,
      accessControl,
      pairingManager: new PairingManager(),
      tuituiManager: harness.manager as unknown as TuituiManager,
      botBridge: {} as unknown as OrcaBotBridge,
      onGroupApprovalAction: (payload, actor, ctx) =>
        approval.handleApprovalAction(payload, actor, ctx)
    })

    try {
      // Exceeds maxMembers (2)
      await assert.rejects(
        () => approval.requestCreateGroup({ name: '超员群', members: ['a1', 'a2', 'a3'] }),
        /local safety limit is 2/
      )

      // Create request and approve through CommandRouter interactive_action callback
      const req = await approval.requestCreateGroup({
        name: '路由测试群',
        members: ['alice', 'charlie']
      })

      await router.handleEvent({
        event: 'interactive_action',
        user_account: 'alice',
        user_name: '张管理员',
        data: {
          message: {
            msgid: harness.sentCards[0].msgid,
            action: {
              value: JSON.stringify({
                a: 'group_approve',
                rid: req.approval_id,
                opt: 'approve'
              })
            }
          }
        }
      } as never)

      assert.equal(harness.groupCreates.length, 1)
      assert.equal(harness.groupCreates[0].owner, 'alice') // defaulted to first admin

      // Second creation within same hour hits hourly rate limit (1/hour)
      await assert.rejects(
        () => approval.requestCreateGroup({ name: '限流测试群', members: ['alice'] }),
        /Hourly group creation limit reached/
      )
    } finally {
      router.dispose()
      approval.dispose()
    }
  })

  test('blocks group creation & invites while groupReplyMode is owner-dm unless mcpAllowAnyTarget is true', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      groupReplyMode: 'owner-dm',
      mcpAllowAnyTarget: false,
      adminAccounts: 'alice',
      allowedGroups: 'grp_1'
    })
    const harness = createMockTuituiManager()
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager
    })

    try {
      await assert.rejects(
        () => approval.requestCreateGroup({ name: '私信模式测试', members: ['alice'] }),
        /owner-dm/
      )
      await assert.rejects(
        () => approval.requestAddGroupMembers({ groupId: 'grp_1', members: ['charlie'] }),
        /owner-dm/
      )
    } finally {
      approval.dispose()
    }
  })

  test('extracts msgids array responses, locks all multi-admin cards, preserves pending on invalid opt, and supports live revocation & expiration', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      adminAccounts: 'Alice, admin2',
      allowedAccounts: 'Bob',
      allowedGroups: 'grp_1'
    })
    const harness = createMockTuituiManager({
      createGroupId: 'grp_multi_1',
      useMsgIdsArrayResponse: true
    })
    const approval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: harness.manager,
      ttlMs: 120
    })

    try {
      // 1. Multi-admin card delivery with `msgids: [{ msgid }]` response + canonical owner casing
      const req = await approval.requestCreateGroup({
        name: '双管理员测试群',
        owner: 'bob', // normalized to configured `Bob` / directory casing
        members: ['alice', 'charlie']
      })
      assert.deepEqual(req.sent_to_admins, ['Alice', 'admin2'])
      assert.equal(harness.sentCards.length, 2)

      // Malformed opt does NOT destroy pending approval
      const badOpt = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'malformed' },
        { account: 'Alice', role: 'admin' }
      )
      assert.equal(badOpt.ok, false)
      assert.equal(approval.getPendingCount(), 1)

      // Admin 1 approves -> BOTH admin cards are locked via extracted msgids
      const ok = await approval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'approve' },
        { account: 'Alice', role: 'admin' }
      )
      assert.equal(ok.ok, true)
      assert.equal(harness.modifiedCards.length, 2)
      assert.deepEqual(
        harness.modifiedCards.map((m) => m.messageId).sort(),
        ['card_msg_1', 'card_msg_2']
      )

      // 2. Live revocation via reconcileWithSettings when allowGroupManagement is turned off
      const req2 = await approval.requestAddGroupMembers({
        groupId: 'grp_1',
        members: ['charlie']
      })
      assert.equal(approval.getPendingCount(), 1)
      const disabledSettings = await store.updateSettings({ allowGroupManagement: false })
      const revoked = await approval.reconcileWithSettings(disabledSettings)
      assert.equal(revoked, 1)
      assert.equal(approval.getPendingCount(), 0)
      assert.ok(
        harness.modifiedCards.some((m) => m.card.body?.title?.includes('自动撤销'))
      )

      // 3. Automatic expiration locks cards after ttlMs
      await store.updateSettings({ allowGroupManagement: true })
      const req3 = await approval.requestCreateGroup({
        name: '超时测试群',
        members: ['alice']
      })
      assert.equal(approval.getPendingCount(), 1)
      assert.ok(req3.approval_id.startsWith('grp_'))
      await new Promise((resolve) => setTimeout(resolve, 180))
      assert.equal(approval.getPendingCount(), 0)
      assert.ok(
        harness.modifiedCards.some((m) => m.card.body?.title?.includes('超时取消'))
      )
    } finally {
      approval.dispose()
    }
  })

  test('redacts secrets on post-approval SDK execution failure and enforces daily create limit', async () => {
    const { store } = createFakeConfigStore({
      allowGroupManagement: true,
      adminAccounts: 'alice'
    })
    await store.setAppSecret('super_secret_token_999')

    const failHarness = createMockTuituiManager({
      failCreateWith: 'upstream error leaking super_secret_token_999'
    })
    const failApproval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: failHarness.manager
    })

    try {
      const req = await failApproval.requestCreateGroup({
        name: '失败脱敏测试',
        members: ['alice']
      })
      const res = await failApproval.handleApprovalAction(
        { a: 'group_approve', rid: req.approval_id, opt: 'approve' },
        { account: 'alice', role: 'admin' }
      )
      assert.equal(res.ok, false)
      assert.equal(res.status, 'failed')
      assert.equal(res.error?.includes('super_secret_token_999'), false)
      assert.equal(
        failHarness.modifiedCards[0].card.body?.content?.includes('super_secret_token_999'),
        false
      )
    } finally {
      failApproval.dispose()
    }

    // Daily limit (maxCreatesPerDay = 1)
    let fakeNow = 1_700_000_000_000
    const rateHarness = createMockTuituiManager()
    const rateApproval = new GroupApprovalManager({
      configStore: store,
      tuituiManager: rateHarness.manager,
      maxCreatesPerHour: 10,
      maxCreatesPerDay: 1,
      now: () => fakeNow
    })

    try {
      const r1 = await rateApproval.requestCreateGroup({ name: '日限1', members: ['alice'] })
      const a1 = await rateApproval.handleApprovalAction(
        { a: 'group_approve', rid: r1.approval_id, opt: 'approve' },
        { account: 'alice', role: 'admin' }
      )
      assert.equal(a1.ok, true)

      fakeNow += 2 * 60 * 60 * 1000 // +2h (clears hourly, still in same day)
      await assert.rejects(
        () => rateApproval.requestCreateGroup({ name: '日限2', members: ['alice'] }),
        /Daily group creation limit reached/
      )
    } finally {
      rateApproval.dispose()
    }
  })
})
