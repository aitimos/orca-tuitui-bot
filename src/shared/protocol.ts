import type {
  AuditLogEntry,
  BotProfile,
  ConversationBinding,
  DiagnosticsBundle,
  DirectoryUserItem,
  GroupMemberItem,
  GroupReplyMode,
  OrcaBotRouteMeta,
  PairingState,
  PluginStateSnapshot,
  RobotGroupItem,
  SelfCheckSnapshot
} from './types.js'

declare module 'orca' {
  interface PluginRequests {
    'tuitui.getState': {
      input?: undefined
      output: PluginStateSnapshot
    }
    'tuitui.saveCredentials': {
      input: {
        appId: string
        appSecret?: string
        apiBaseUrl?: string
        wsBaseUrl?: string
      }
      output: PluginStateSnapshot
    }
    'tuitui.connect': {
      input?: undefined
      output: PluginStateSnapshot
    }
    'tuitui.disconnect': {
      input?: undefined
      output: PluginStateSnapshot
    }
    'tuitui.testConnection': {
      input?: undefined
      output: {
        ok: boolean
        bot?: BotProfile
        error?: string
      }
    }
    'tuitui.syncShortcuts': {
      input?: undefined
      output: {
        ok: boolean
        count: number
        error?: string
      }
    }
    'tuitui.generatePairCode': {
      input?: undefined
      output: PairingState
    }
    'tuitui.clearPairCode': {
      input?: undefined
      output: PairingState
    }
    'tuitui.probeDm': {
      input: {
        adminAccount?: string
      }
      output:
        | { ok: true; selfCheck: SelfCheckSnapshot }
        | { ok: false; error: string; selfCheck?: SelfCheckSnapshot }
    }
    'tuitui.allowDiscoveredTarget': {
      input: {
        id: string
      }
      output: PluginStateSnapshot
    }
    'tuitui.dismissDiscoveredTarget': {
      input: {
        id: string
      }
      output: PluginStateSnapshot
    }
    'tuitui.setGroupReplyMode': {
      input: {
        mode: GroupReplyMode
      }
      output: PluginStateSnapshot
    }
    'tuitui.setGroupMemberAccess': {
      input: {
        targetId: string
        enabled: boolean
      }
      output: PluginStateSnapshot
    }
    'tuitui.setGroupMemberAllowlist': {
      input: {
        targetId: string
        accounts: string[]
      }
      output: PluginStateSnapshot
    }
    'tuitui.setOwnerUnlistedGroupAccess': {
      input: {
        enabled: boolean
      }
      output: PluginStateSnapshot
    }
    'tuitui.setGroupManagement': {
      input: {
        enabled: boolean
      }
      output: PluginStateSnapshot
    }
    'tuitui.searchUsers': {
      input: {
        keyword: string
      }
      output: {
        ok: boolean
        users: DirectoryUserItem[]
        error?: string
      }
    }
    'tuitui.listRobotGroups': {
      input?: undefined
      output: {
        ok: boolean
        groups: RobotGroupItem[]
        error?: string
      }
    }
    'tuitui.listGroupMembers': {
      input: {
        groupId: string
      }
      output: {
        ok: boolean
        members: GroupMemberItem[]
        error?: string
      }
    }
    'tuitui.addAccountAccess': {
      input: {
        account: string
        role: 'admin' | 'operator'
        name?: string
      }
      output: PluginStateSnapshot
    }
    'tuitui.removeAccountAccess': {
      input: {
        account: string
        role: 'admin' | 'operator'
      }
      output: PluginStateSnapshot
    }
    'tuitui.setGroupAllowlist': {
      input: {
        groupId: string
        name?: string
        enabled: boolean
      }
      output: PluginStateSnapshot
    }
    'tuitui.removeAllowedTarget': {
      input: {
        kind: 'group' | 'channel'
        id: string
      }
      output: PluginStateSnapshot
    }
    'tuitui.upsertBinding': {
      input: Omit<ConversationBinding, 'id' | 'updatedAt'> & { id?: string }
      output: ConversationBinding[]
    }
    'tuitui.removeBinding': {
      input: { id: string }
      output: ConversationBinding[]
    }
    'tuitui.upsertBotRoute': {
      input: {
        name: string
        webhookUrl?: string
        description?: string
        enabled: boolean
        setDefault?: boolean
      }
      output: OrcaBotRouteMeta[]
    }
    'tuitui.removeBotRoute': {
      input: { name: string }
      output: OrcaBotRouteMeta[]
    }
    'tuitui.sendTestMessage': {
      input: {
        targetType: 'account' | 'group'
        targetId: string
        text?: string
      }
      output: {
        ok: boolean
        error?: string
      }
    }
    'tuitui.clearAuditLogs': {
      input?: undefined
      output: { ok: true }
    }
    'tuitui.exportDiagnostics': {
      input?: undefined
      output: DiagnosticsBundle
    }
  }

  interface PluginPanelEvents {
    'tuitui.stateChanged': PluginStateSnapshot
    'tuitui.logAppended': AuditLogEntry
  }
}

export type {}
