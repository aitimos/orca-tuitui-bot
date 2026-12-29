import type {
  AuditLogEntry,
  BotProfile,
  ConversationBinding,
  DiagnosticsBundle,
  OrcaBotRouteMeta,
  PairingState,
  PluginStateSnapshot,
  WorkspaceSummary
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
    'tuitui.listWorkspaces': {
      input?: undefined
      output: WorkspaceSummary[]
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
      }
      output: OrcaBotRouteMeta[]
    }
    'tuitui.removeBotRoute': {
      input: { name: string }
      output: OrcaBotRouteMeta[]
    }
    'tuitui.pushCurrentSummary': {
      input?: undefined
      output: {
        ok: boolean
        sentTo: number
        error?: string
      }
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
