import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import {
  PLUGIN_VERSION,
  type ConversationBinding,
  type McpServerStatus,
  type PluginSettings
} from '../shared/types.js'
import { MAX_GROUP_MANAGE_MEMBERS } from './group-approval.js'

export const DEFAULT_MCP_PORT = 19471
export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_NAME = 'orca-tuitui-bot'
export const MCP_SERVER_VERSION = PLUGIN_VERSION

const LOOPBACK_HOST = '127.0.0.1'
const MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB
const STOP_TIMEOUT_MS = 1200

const ALLOWED_HOST_PATTERN = /^(127\.0\.0\.1|localhost)(:\d+)?$/i
const ALLOWED_ORIGIN_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i

const JSON_RPC_PARSE_ERROR = -32700
const JSON_RPC_INVALID_REQUEST = -32600
const JSON_RPC_METHOD_NOT_FOUND = -32601
const JSON_RPC_INVALID_PARAMS = -32602
const JSON_RPC_INTERNAL_ERROR = -32603

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface McpServerRuntimeStatus extends McpServerStatus {
  toolCount: number
  error?: string
}

export interface McpServerDeps {
  isConnected(): boolean
  getSettings(): Promise<PluginSettings>
  listBindings(): Promise<ConversationBinding[]>
  listAllowlistedTargets?: () => Promise<{
    accounts: Array<{ account: string; name?: string; role: 'admin' | 'operator' }>
    groups: Array<{ groupId: string; name?: string }>
    channels: Array<{ targetId: string; teamId?: string; name?: string }>
  }>
  searchUsers?: (params: {
    keyword: string
    allowDirectorySearch: boolean
  }) => Promise<Array<{ account: string; name?: string; dept?: string; inAllowlist: boolean }>>
  isTargetAllowed(
    kind: 'account' | 'group' | 'channel' | 'team',
    targetId: string,
    teamId?: string
  ): Promise<boolean>
  isSensitivePath(filePath: string): boolean
  onActivity?: () => void
  onToolStart?: (toolName: string, args: Record<string, unknown>) => unknown
  onToolFinish?: (
    trace: unknown,
    toolName: string,
    outcome: { ok: boolean; result?: unknown; error?: string }
  ) => void
  onAudit(
    summary: string,
    detail?: string,
    level?: 'info' | 'warn' | 'error'
  ): Promise<void>

  // General Tuitui operations
  sendMessage(params: {
    targetType: 'account' | 'group'
    targetId: string
    text: string
    title?: string
  }): Promise<unknown>
  getChatHistory(params: {
    targetType: 'account' | 'group'
    targetId: string
    limit?: number
    startTime?: string
    endTime?: string
    relativeTime?: string
    cursor?: string
    orderAsc?: boolean
  }): Promise<unknown>
  searchChatHistory?: (params: {
    targetType: 'account' | 'group'
    targetId: string
    query?: string
    sender?: string
    startTime?: string
    endTime?: string
    relativeTime?: string
    cursor?: string
    maxPages?: number
    limit?: number
  }) => Promise<unknown>
  resolveConversationTarget?: (
    conversationKey: string
  ) => Promise<{ targetType: 'account' | 'group'; targetId: string }>
  getFileUrls?: (fids: readonly string[]) => Promise<Record<string, string>>
  sendTeamsPost(params: {
    teamId: string
    channelId: string
    text: string
    parentId?: string
    tag?: string
  }): Promise<unknown>
  requestCreateGroup?: (params: {
    name: string
    owner?: string
    members: string[]
    reason?: string
  }) => Promise<unknown>
  requestAddGroupMembers?: (params: {
    groupId: string
    members: string[]
    reason?: string
  }) => Promise<unknown>
  getTeamsPostChain(params: {
    teamId: string
    channelId: string
    postId: string
  }): Promise<unknown>
  listFileSpace(params: {
    spaceType: 'group' | 'team' | 'channel'
    spaceId: string
  }): Promise<unknown>
  uploadFileSpace(params: {
    spaceType: 'group' | 'team' | 'channel'
    spaceId: string
    cloudPath: string
    localPath: string
  }): Promise<unknown>

  // Orca Bot Bridge operations (opaque request_id / conversation_key)
  bridgeReportProgress(params: {
    request_id: string
    text: string
    stage?: string
    silent?: boolean
  }): Promise<unknown>
  bridgeComplete(params: {
    request_id: string
    answer: string
  }): Promise<unknown>
  bridgeFail(params: {
    request_id: string
    error: string
  }): Promise<unknown>
  bridgeAsk(params: {
    conversation_key: string
    question: string
    options: Array<{ label: string; detail?: string }>
  }): Promise<unknown>
  bridgeNotify(params: {
    conversation_key: string
    text: string
  }): Promise<unknown>
  bridgeSendFile(params: {
    conversation_key: string
    file_path: string
    caption?: string
  }): Promise<unknown>
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  // General Tuitui Tools (8)
  {
    name: 'tuitui_list_bindings',
    description:
      'List all configured Tuitui conversation bindings as well as allowlisted accounts (with real names), allowlisted groups, and allowlisted Teams channels that this bot is permitted to message proactively.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_search_users',
    description:
      'Look up Tuitui user accounts by name or account keyword. When both mcpAllowAnyTarget and allowGroupManagement are disabled (default), results are restricted to allowlisted accounts. When allowGroupManagement is enabled, non-allowlisted directory colleagues are also returned (marked inAllowlist=false) so they can be selected for Admin-approved group creation or invites; proactive messaging remains strictly restricted to allowlisted accounts.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          minLength: 1,
          description: 'Name or account keyword to search for.'
        }
      },
      required: ['keyword'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_send_message',
    description:
      'Send a text or Markdown message to a Tuitui direct account or group chat. Strictly restricted to allowlisted targets unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        targetType: {
          type: 'string',
          enum: ['account', 'group'],
          description: 'Recipient type: direct account or group.'
        },
        targetId: {
          type: 'string',
          minLength: 1,
          description: 'Target Tuitui account ID or group ID.'
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Message content (supports Markdown).'
        },
        title: {
          type: 'string',
          description: 'Optional message or card title.'
        }
      },
      required: ['targetType', 'targetId', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_get_chat_history',
    description:
      'Fetch on-demand chat history for a Tuitui direct account or group chat (by targetType+targetId or conversation_key) with optional time range and cursor pagination. Strictly restricted to allowlisted targets unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        targetType: {
          type: 'string',
          enum: ['account', 'group'],
          description: 'Conversation type: direct account or group (optional when conversation_key is provided).'
        },
        targetId: {
          type: 'string',
          minLength: 1,
          description: 'Target Tuitui account ID or group ID (optional when conversation_key is provided).'
        },
        conversation_key: {
          type: 'string',
          minLength: 1,
          description: 'Optional opaque conversation_key from the inbound webhook payload (resolves to the mapped IM chat).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of messages to fetch in this page (default 20).'
        },
        relativeTime: {
          type: 'string',
          description: 'Optional relative time window supported by Tuitui (e.g. "2h", "1d", "7d").'
        },
        startTime: {
          type: 'string',
          description: 'Optional start time boundary (ISO or YYYY-MM-DD HH:mm:ss).'
        },
        endTime: {
          type: 'string',
          description: 'Optional end time boundary (ISO or YYYY-MM-DD HH:mm:ss).'
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor returned by a previous call.'
        },
        orderAsc: {
          type: 'boolean',
          description: 'Return messages in ascending chronological order when true.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_search_chat_history',
    description:
      'Search Tuitui direct or group chat history on demand by keyword, sender, and/or time window (paginates server-side and returns only matching redacted messages). Strictly restricted to allowlisted targets unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        targetType: {
          type: 'string',
          enum: ['account', 'group'],
          description: 'Conversation type: direct account or group (optional when conversation_key is provided).'
        },
        targetId: {
          type: 'string',
          minLength: 1,
          description: 'Target Tuitui account ID or group ID (optional when conversation_key is provided).'
        },
        conversation_key: {
          type: 'string',
          minLength: 1,
          description: 'Optional opaque conversation_key from the inbound webhook payload.'
        },
        query: {
          type: 'string',
          description: 'Case-insensitive keyword or phrase to match in message text, quotes, links, or file names.'
        },
        sender: {
          type: 'string',
          description: 'Optional sender name or account filter.'
        },
        relativeTime: {
          type: 'string',
          description: 'Optional relative time window (e.g. "1d", "7d", "30d").'
        },
        startTime: {
          type: 'string',
          description: 'Optional start time boundary.'
        },
        endTime: {
          type: 'string',
          description: 'Optional end time boundary.'
        },
        cursor: {
          type: 'string',
          description: 'Optional cursor to continue searching older pages.'
        },
        maxPages: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum pages (50 msgs/page) to scan in one call (default 5).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum matched messages to return (default 20).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_get_file_url',
    description:
      'Resolve fresh temporary download URLs on demand for one or more Tuitui attachment file IDs (fid) seen in inbound messages or chat history.',
    inputSchema: {
      type: 'object',
      properties: {
        fid: {
          type: 'string',
          minLength: 1,
          description: 'Single Tuitui file ID (fid).'
        },
        fids: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'string', minLength: 1 },
          description: 'Batch of 1-20 Tuitui file IDs (fids).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_send_teams_post',
    description:
      'Create a new post or reply to an existing post thread in a Tuitui Teams channel. Strictly restricted to allowlisted channels unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: {
          type: 'string',
          minLength: 1,
          description: 'Tuitui Teams team ID.'
        },
        channelId: {
          type: 'string',
          minLength: 1,
          description: 'Tuitui Teams channel ID.'
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Post or reply body text.'
        },
        parentId: {
          type: 'string',
          description: 'Optional parent post ID when replying to an existing thread.'
        },
        tag: {
          type: 'string',
          description: 'Optional tag for the Teams post.'
        }
      },
      required: ['teamId', 'channelId', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_get_teams_post_chain',
    description:
      'Fetch a Tuitui Teams post and its reply thread chain. Strictly restricted to allowlisted channels unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: {
          type: 'string',
          minLength: 1,
          description: 'Tuitui Teams team ID.'
        },
        channelId: {
          type: 'string',
          minLength: 1,
          description: 'Tuitui Teams channel ID.'
        },
        postId: {
          type: 'string',
          minLength: 1,
          description: 'Root post ID of the thread to fetch.'
        }
      },
      required: ['teamId', 'channelId', 'postId'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_filespace_list',
    description: 'List files in a Tuitui group, team, or channel file space.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceType: {
          type: 'string',
          enum: ['group', 'team', 'channel'],
          description: 'File space owner type.'
        },
        spaceId: {
          type: 'string',
          minLength: 1,
          description: 'Group, team, or channel ID.'
        }
      },
      required: ['spaceType', 'spaceId'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_filespace_upload',
    description:
      'Upload a local file to a Tuitui group, team, or channel file space. Sensitive paths are always blocked, and target access is checked unless mcpAllowAnyTarget is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceType: {
          type: 'string',
          enum: ['group', 'team', 'channel'],
          description: 'File space owner type.'
        },
        spaceId: {
          type: 'string',
          minLength: 1,
          description: 'Group, team, or channel ID.'
        },
        cloudPath: {
          type: 'string',
          minLength: 1,
          description: 'Destination path inside the Tuitui file space.'
        },
        localPath: {
          type: 'string',
          minLength: 1,
          description: 'Local file path on disk to upload.'
        }
      },
      required: ['spaceType', 'spaceId', 'cloudPath', 'localPath'],
      additionalProperties: false
    }
  },

  // Orca Bot Bridge Tools (6)
  {
    name: 'tuitui_bridge_report_progress',
    description:
      'Push an intermediate status or progress update to Tuitui for an active Orca Bot bridge request.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          minLength: 1,
          description: 'Opaque request_id from the inbound Orca Bot webhook payload.'
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Human-readable progress message.'
        },
        stage: {
          type: 'string',
          description: 'Optional short stage label (e.g. planning, running, verifying).'
        },
        silent: {
          type: 'boolean',
          description:
            'When true, only updates Tuitui native Agent execution timeline without posting an extra chat message.'
        }
      },
      required: ['request_id', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_bridge_complete',
    description:
      'Complete an active Orca Bot bridge request by delivering the final Markdown answer to Tuitui and marking the request done.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          minLength: 1,
          description: 'Opaque request_id from the inbound Orca Bot webhook payload.'
        },
        answer: {
          type: 'string',
          minLength: 1,
          description: 'Final response text to deliver to the Tuitui conversation.'
        }
      },
      required: ['request_id', 'answer'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_bridge_fail',
    description:
      'Report a failure for an active Orca Bot bridge request and clear its pending state.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          minLength: 1,
          description: 'Opaque request_id from the inbound Orca Bot webhook payload.'
        },
        error: {
          type: 'string',
          minLength: 1,
          description: 'Clean, redacted error summary to deliver to the user.'
        }
      },
      required: ['request_id', 'error'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_bridge_ask',
    description:
      'Send an interactive decision card to the mapped Tuitui conversation using its opaque conversation_key.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          minLength: 1,
          description: 'Opaque conversation_key from the inbound Orca Bot webhook payload.'
        },
        question: {
          type: 'string',
          minLength: 1,
          description: 'Question prompt displayed on the interactive decision card.'
        },
        options: {
          type: 'array',
          minItems: 1,
          description: 'Selectable choices shown on the decision card.',
          items: {
            oneOf: [
              {
                type: 'object',
                properties: {
                  label: { type: 'string', minLength: 1 },
                  detail: { type: 'string' }
                },
                required: ['label'],
                additionalProperties: false
              },
              {
                type: 'string',
                minLength: 1
              }
            ]
          }
        }
      },
      required: ['conversation_key', 'question', 'options'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_bridge_notify',
    description:
      'Send an asynchronous follow-up notification to the mapped Tuitui conversation using its opaque conversation_key.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          minLength: 1,
          description: 'Opaque conversation_key from the inbound Orca Bot webhook payload.'
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Notification text to send.'
        }
      },
      required: ['conversation_key', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_bridge_send_file',
    description:
      'Upload and send a local file to the mapped Tuitui conversation using its opaque conversation_key. Sensitive paths are always blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          minLength: 1,
          description: 'Opaque conversation_key from the inbound Orca Bot webhook payload.'
        },
        file_path: {
          type: 'string',
          minLength: 1,
          description: 'Local file path on disk to upload and send.'
        },
        caption: {
          type: 'string',
          description: 'Optional caption sent alongside the file.'
        }
      },
      required: ['conversation_key', 'file_path'],
      additionalProperties: false
    }
  },

  // Group Management Tools (2) — always require Admin interactive card approval
  {
    name: 'tuitui_create_group',
    description:
      'Request creating a new Tuitui group chat. Requires allowGroupManagement to be enabled. Always sends a private interactive confirmation card to Admins and executes only after an Admin clicks Confirm. The group owner (optional; defaults to the first Admin) must be an allowlisted account, while members may include temporary directory colleagues found via tuitui_search_users. Newly created groups are NOT automatically added to allowedGroups.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          description: 'Group chat name.'
        },
        owner: {
          type: 'string',
          minLength: 1,
          description:
            'Optional Tuitui account of the group owner (must be in adminAccounts or allowedAccounts; defaults to the first configured Admin).'
        },
        members: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_GROUP_MANAGE_MEMBERS,
          items: { type: 'string', minLength: 1 },
          description:
            'List of Tuitui member accounts to include in the new group (use tuitui_search_users to verify exact accounts first).'
        },
        reason: {
          type: 'string',
          maxLength: 300,
          description: 'Optional short note shown on the Admin approval card.'
        }
      },
      required: ['name', 'members'],
      additionalProperties: false
    }
  },
  {
    name: 'tuitui_add_group_members',
    description:
      'Request inviting one or more colleagues into an existing allowlisted Tuitui group chat. Requires allowGroupManagement to be enabled and the target groupId to be in allowedGroups. Always sends a private interactive confirmation card to Admins and executes only after an Admin clicks Confirm.',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: {
          type: 'string',
          minLength: 1,
          description: 'Target Tuitui group ID (must be in allowedGroups).'
        },
        members: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_GROUP_MANAGE_MEMBERS,
          items: { type: 'string', minLength: 1 },
          description:
            'List of Tuitui member accounts to invite (use tuitui_search_users to verify exact accounts first).'
        },
        reason: {
          type: 'string',
          maxLength: 300,
          description: 'Optional short note shown on the Admin approval card.'
        }
      },
      required: ['groupId', 'members'],
      additionalProperties: false
    }
  }
] as const

const TOOL_NAMES = new Set<string>(MCP_TOOLS.map((tool) => tool.name))

type JsonRpcId = string | number | null

interface JsonRpcSuccessResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: unknown
}

interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  error: {
    code: number
    message: string
    data?: unknown
  }
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes`)
    this.name = 'PayloadTooLargeError'
  }
}

class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolArgumentError'
  }
}

class ToolAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolAccessError'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return JSON.stringify({ ok: true, value: String(value) })
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

function makeRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data }
  }
}

function makeRpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result
  }
}

function requireNonEmptyString(args: Record<string, unknown>, field: string): string {
  const value = args[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ToolArgumentError(`Parameter "${field}" must be a non-empty string`)
  }
  return value.trim()
}

function requireNonEmptyStringArray(
  args: Record<string, unknown>,
  field: string,
  maxItems = MAX_GROUP_MANAGE_MEMBERS
): string[] {
  const value = args[field]
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolArgumentError(`Parameter "${field}" must be a non-empty array of strings`)
  }
  if (value.length > maxItems) {
    throw new ToolArgumentError(`Parameter "${field}" must contain at most ${maxItems} items`)
  }
  const result: string[] = []
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new ToolArgumentError(`${field}[${i}] must be a non-empty string`)
    }
    result.push(item.trim())
  }
  return result
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new ToolArgumentError(`Parameter "${field}" must be a string`)
  }
  return value
}

function requireEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T {
  const value = args[field]
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ToolArgumentError(
      `Parameter "${field}" must be one of: ${allowed.join(', ')}`
    )
  }
  return value as T
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new ToolArgumentError(`Parameter "${field}" must be a boolean`)
  }
  return value
}

function optionalPositiveInt(
  args: Record<string, unknown>,
  field: string,
  min = 1,
  max = 100
): number | undefined {
  const value = args[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolArgumentError(
      `Parameter "${field}" must be an integer between ${min} and ${max}`
    )
  }
  return value
}

function parseBridgeAskOptions(
  args: Record<string, unknown>
): Array<{ label: string; detail?: string }> {
  const raw = args['options']
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolArgumentError('Parameter "options" must be a non-empty array')
  }

  const parsed: Array<{ label: string; detail?: string }> = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (typeof item === 'string') {
      const label = item.trim()
      if (label.length === 0) {
        throw new ToolArgumentError(`options[${i}] must be a non-empty string`)
      }
      parsed.push({ label })
      continue
    }
    if (isPlainObject(item)) {
      const labelRaw = item['label']
      if (typeof labelRaw !== 'string' || labelRaw.trim().length === 0) {
        throw new ToolArgumentError(`options[${i}].label must be a non-empty string`)
      }
      const detailRaw = item['detail']
      if (detailRaw !== undefined && detailRaw !== null && typeof detailRaw !== 'string') {
        throw new ToolArgumentError(`options[${i}].detail must be a string`)
      }
      parsed.push(
        typeof detailRaw === 'string' && detailRaw.length > 0
          ? { label: labelRaw.trim(), detail: detailRaw }
          : { label: labelRaw.trim() }
      )
      continue
    }
    throw new ToolArgumentError(
      `options[${i}] must be a string or an object with a "label" string`
    )
  }
  return parsed
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        req.pause()
        fail(new PayloadTooLargeError())
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'))
    })

    req.on('error', (err: Error) => {
      fail(err)
    })

    req.on('aborted', () => {
      fail(new Error('Request aborted by client'))
    })
  })
}

export class TuituiMcpServer {
  private readonly deps: McpServerDeps
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()

  private enabled = true
  private running = false
  private port = DEFAULT_MCP_PORT
  private url = `http://${LOOPBACK_HOST}:${DEFAULT_MCP_PORT}/mcp`
  private allowAnyTarget = false
  private startedAt: number | undefined
  private lastError: string | undefined

  constructor(deps: McpServerDeps) {
    this.deps = deps
  }

  public getStatus(): McpServerRuntimeStatus {
    return {
      enabled: this.enabled,
      running: this.running,
      url: this.url,
      port: this.port,
      allowAnyTarget: this.allowAnyTarget,
      toolCount: MCP_TOOLS.length,
      ...(this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
      ...(this.lastError !== undefined
        ? { lastError: this.lastError, error: this.lastError }
        : {})
    }
  }

  public syncSettings(settings: Pick<PluginSettings, 'enableMcpServer' | 'mcpAllowAnyTarget'>): void {
    this.enabled = settings.enableMcpServer
    this.allowAnyTarget = settings.mcpAllowAnyTarget
  }

  public async start(port: number = DEFAULT_MCP_PORT): Promise<McpServerRuntimeStatus> {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      this.running = false
      this.lastError = `Invalid MCP server port: ${String(port)}`
      await this.safeAudit('MCP server start failed', this.lastError, 'error')
      return this.getStatus()
    }

    await this.refreshSettingsCache()

    if (this.server && this.running) {
      if (port !== 0 && port === this.port) {
        return this.getStatus()
      }
      await this.stop()
    }

    this.port = port
    this.url = `http://${LOOPBACK_HOST}:${port}/mcp`
    this.lastError = undefined

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    server.on('connection', (socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => {
        this.sockets.delete(socket)
      })
    })

    return new Promise<McpServerRuntimeStatus>((resolve) => {
      let settled = false

      const onStartupError = (err: NodeJS.ErrnoException): void => {
        if (settled) return
        settled = true
        server.removeListener('listening', onListening)
        this.server = null
        this.running = false
        this.startedAt = undefined
        this.lastError =
          err.code === 'EADDRINUSE'
            ? `Port ${port} is already in use on ${LOOPBACK_HOST} (EADDRINUSE)`
            : `Failed to start MCP server on ${LOOPBACK_HOST}:${port}: ${formatErrorMessage(err)}`

        void this.safeAudit('MCP server failed to start', this.lastError, 'error')
        try {
          server.close()
        } catch {
          // Ignore close errors on an unstarted server
        }
        resolve(this.getStatus())
      }

      const onListening = (): void => {
        if (settled) return
        settled = true
        server.removeListener('error', onStartupError)

        const addr = server.address() as AddressInfo | string | null
        const boundPort =
          addr && typeof addr === 'object' && typeof addr.port === 'number'
            ? addr.port
            : port

        this.server = server
        this.port = boundPort
        this.url = `http://${LOOPBACK_HOST}:${boundPort}/mcp`
        this.running = true
        this.startedAt = Date.now()
        this.lastError = undefined

        server.on('error', (err: Error) => {
          this.lastError = formatErrorMessage(err)
          void this.safeAudit('MCP server runtime error', this.lastError, 'error')
        })

        server.on('close', () => {
          if (this.server === server) {
            this.server = null
            this.running = false
            this.startedAt = undefined
          }
        })

        void this.safeAudit('MCP server started', this.url, 'info')
        resolve(this.getStatus())
      }

      server.once('error', onStartupError)
      server.once('listening', onListening)
      server.listen(port, LOOPBACK_HOST)
    })
  }

  public async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.running = false
    this.startedAt = undefined

    if (!server) {
      return
    }

    await new Promise<void>((resolve) => {
      let finished = false
      const done = (): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve()
      }

      const timer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
        for (const socket of this.sockets) {
          socket.destroy()
        }
        this.sockets.clear()
        done()
      }, STOP_TIMEOUT_MS)
      timer.unref()

      server.close(() => {
        done()
      })

      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections()
      }
      for (const socket of this.sockets) {
        socket.end()
      }
    })

    await this.safeAudit('MCP server stopped', this.url, 'info')
  }

  private async refreshSettingsCache(): Promise<PluginSettings | null> {
    try {
      const settings = await this.deps.getSettings()
      this.enabled = settings.enableMcpServer
      this.allowAnyTarget = settings.mcpAllowAnyTarget
      return settings
    } catch {
      return null
    }
  }

  private async safeAudit(
    summary: string,
    detail?: string,
    level: 'info' | 'warn' | 'error' = 'info'
  ): Promise<void> {
    try {
      await this.deps.onAudit(summary, detail, level)
    } catch {
      // Audit logging must never disrupt MCP transport or lifecycle
    }
  }

  private writeJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    const body = safeJsonStringify(payload)
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
    res.writeHead(statusCode, headers)
    res.end(body)
  }

  private writeEmpty(
    res: ServerResponse,
    statusCode: number,
    extraHeaders?: Record<string, string>
  ): void {
    const headers: Record<string, string | number> = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
    res.writeHead(statusCode, headers)
    res.end()
  }

  private validateSecurityHeaders(req: IncomingMessage): string | null {
    const host = req.headers.host
    if (typeof host !== 'string' || !ALLOWED_HOST_PATTERN.test(host.trim())) {
      return `Forbidden: invalid Host header (${String(host ?? 'missing')})`
    }

    const origin = req.headers.origin
    if (origin !== undefined) {
      if (typeof origin !== 'string' || !ALLOWED_ORIGIN_PATTERN.test(origin.trim())) {
        return `Forbidden: invalid Origin header (${String(origin)})`
      }
    }

    return null
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      const securityError = this.validateSecurityHeaders(req)
      if (securityError) {
        await this.safeAudit('MCP request blocked by security guard', securityError, 'warn')
        this.writeJson(res, 403, { error: securityError })
        return
      }

      let pathname = '/'
      try {
        pathname = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`).pathname
      } catch {
        this.writeJson(res, 400, { error: 'Bad Request: malformed URL' })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()

      if (pathname === '/health') {
        if (method !== 'GET') {
          this.writeJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' })
          return
        }
        this.writeJson(res, 200, {
          ok: true,
          connected: this.deps.isConnected(),
          port: this.port,
          url: this.url,
          toolCount: MCP_TOOLS.length,
          tools: MCP_TOOLS.map((t) => t.name)
        })
        return
      }

      if (pathname !== '/mcp') {
        this.writeJson(res, 404, { error: 'Not Found' })
        return
      }

      if (method !== 'POST') {
        this.writeJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' })
        return
      }

      let rawBody: string
      try {
        rawBody = await readRequestBody(req, MAX_BODY_BYTES)
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          this.writeJson(res, 413, { error: err.message }, { Connection: 'close' })
          return
        }
        this.writeJson(res, 400, { error: `Failed to read request body: ${formatErrorMessage(err)}` })
        return
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        this.writeJson(
          res,
          400,
          makeRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error: invalid JSON')
        )
        return
      }

      const incomingSessionId =
        typeof req.headers['mcp-session-id'] === 'string' &&
        req.headers['mcp-session-id'].trim().length > 0
          ? req.headers['mcp-session-id'].trim()
          : undefined

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          this.writeJson(
            res,
            400,
            makeRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: empty batch')
          )
          return
        }

        const responses: JsonRpcResponse[] = []
        let assignedSessionId: string | undefined = incomingSessionId

        for (const entry of parsed) {
          const outcome = await this.dispatchJsonRpcEntry(entry)
          if (outcome.sessionId) {
            assignedSessionId = outcome.sessionId
          }
          if (outcome.response !== null) {
            responses.push(outcome.response)
          }
        }

        const headers = assignedSessionId
          ? { 'Mcp-Session-Id': assignedSessionId }
          : undefined

        if (responses.length === 0) {
          this.writeEmpty(res, 202, headers)
          return
        }
        this.writeJson(res, 200, responses, headers)
        return
      }

      const outcome = await this.dispatchJsonRpcEntry(parsed)
      const sessionId = outcome.sessionId ?? incomingSessionId
      const headers = sessionId ? { 'Mcp-Session-Id': sessionId } : undefined

      if (outcome.response === null) {
        this.writeEmpty(res, 202, headers)
        return
      }

      this.writeJson(res, 200, outcome.response, headers)
    } catch (err) {
      const msg = formatErrorMessage(err)
      await this.safeAudit('MCP internal HTTP error', msg, 'error')
      if (!res.headersSent) {
        this.writeJson(
          res,
          500,
          makeRpcError(null, JSON_RPC_INTERNAL_ERROR, `Internal error: ${msg}`)
        )
      }
    }
  }

  private async dispatchJsonRpcEntry(
    entry: unknown
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    if (!isPlainObject(entry)) {
      return {
        response: makeRpcError(
          null,
          JSON_RPC_INVALID_REQUEST,
          'Invalid Request: expected JSON-RPC 2.0 object'
        )
      }
    }

    const hasId = Object.prototype.hasOwnProperty.call(entry, 'id')
    const rawId = entry['id']
    const id: JsonRpcId =
      typeof rawId === 'string' || typeof rawId === 'number' || rawId === null
        ? rawId
        : null

    if (hasId && typeof rawId !== 'string' && typeof rawId !== 'number' && rawId !== null) {
      return {
        response: makeRpcError(
          null,
          JSON_RPC_INVALID_REQUEST,
          'Invalid Request: "id" must be a string, number, or null'
        )
      }
    }

    if (entry['jsonrpc'] !== '2.0' || typeof entry['method'] !== 'string') {
      return {
        response: makeRpcError(
          id,
          JSON_RPC_INVALID_REQUEST,
          'Invalid Request: "jsonrpc" must be "2.0" and "method" must be a string'
        )
      }
    }

    const method = entry['method']
    const params = entry['params']

    // Notifications (no response expected -> 202 Accepted)
    if (method === 'notifications/initialized') {
      return { response: null }
    }
    if (!hasId && method.startsWith('notifications/')) {
      return { response: null }
    }

    try {
      switch (method) {
        case 'initialize': {
          this.deps.onActivity?.()
          const sessionId = randomUUID()
          return {
            sessionId,
            response: makeRpcResult(id, {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: {
                name: MCP_SERVER_NAME,
                version: MCP_SERVER_VERSION
              }
            })
          }
        }

        case 'ping': {
          return { response: makeRpcResult(id, {}) }
        }

        case 'tools/list': {
          this.deps.onActivity?.()
          return { response: makeRpcResult(id, { tools: MCP_TOOLS }) }
        }

        case 'tools/call': {
          this.deps.onActivity?.()
          if (!isPlainObject(params)) {
            return {
              response: makeRpcError(
                id,
                JSON_RPC_INVALID_PARAMS,
                'Invalid params: expected an object for tools/call'
              )
            }
          }

          const toolName = params['name']
          if (typeof toolName !== 'string' || toolName.trim().length === 0) {
            return {
              response: makeRpcError(
                id,
                JSON_RPC_INVALID_PARAMS,
                'Invalid params: "name" must be a non-empty string'
              )
            }
          }

          if (!TOOL_NAMES.has(toolName)) {
            return {
              response: makeRpcError(
                id,
                JSON_RPC_INVALID_PARAMS,
                `Unknown tool: ${toolName}`
              )
            }
          }

          const rawArgs = params['arguments']
          if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
            return {
              response: makeRpcError(
                id,
                JSON_RPC_INVALID_PARAMS,
                'Invalid params: "arguments" must be an object'
              )
            }
          }

          const callResult = await this.executeTool(
            toolName,
            (rawArgs ?? {}) as Record<string, unknown>
          )
          return { response: makeRpcResult(id, callResult) }
        }

        default: {
          if (!hasId) {
            return { response: null }
          }
          return {
            response: makeRpcError(
              id,
              JSON_RPC_METHOD_NOT_FOUND,
              `Method not found: ${method}`
            )
          }
        }
      }
    } catch (err) {
      return {
        response: makeRpcError(
          id,
          JSON_RPC_INTERNAL_ERROR,
          `Internal error: ${formatErrorMessage(err)}`
        )
      }
    }
  }

  private async ensureTargetAllowed(
    kind: 'account' | 'group' | 'channel' | 'team',
    targetId: string,
    teamId?: string,
    isPublicWrite = false
  ): Promise<void> {
    const settings = await this.deps.getSettings()
    this.enabled = settings.enableMcpServer
    this.allowAnyTarget = settings.mcpAllowAnyTarget

    if (settings.mcpAllowAnyTarget === true) {
      return
    }

    if (
      isPublicWrite &&
      settings.groupReplyMode === 'owner-dm' &&
      (kind === 'group' || kind === 'channel')
    ) {
      throw new ToolAccessError(
        'Public group/channel sends are forbidden while groupReplyMode is owner-dm (enable mcpAllowAnyTarget to override)'
      )
    }

    const allowed = await this.deps.isTargetAllowed(kind, targetId, teamId)
    if (!allowed) {
      const targetDesc = teamId ? `${kind}:${teamId}:${targetId}` : `${kind}:${targetId}`
      throw new ToolAccessError(
        `Target "${targetDesc}" is not in the allowlist (enable mcpAllowAnyTarget to override)`
      )
    }
  }

  private ensureSafeFilePath(filePath: string): void {
    if (this.deps.isSensitivePath(filePath)) {
      throw new ToolAccessError(
        `Access denied: "${filePath}" is blocked as a sensitive path`
      )
    }
  }

  private ensureConnected(): void {
    if (!this.deps.isConnected()) {
      throw new Error('Tuitui bot is not connected')
    }
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<McpToolCallResult> {
    const trace = this.deps.onToolStart?.(toolName, args)
    try {
      const result = await this.invokeToolHandler(toolName, args)
      this.deps.onToolFinish?.(trace, toolName, { ok: true, result })
      return {
        content: [{ type: 'text', text: safeJsonStringify(result ?? { ok: true }) }]
      }
    } catch (err) {
      const message = formatErrorMessage(err)
      this.deps.onToolFinish?.(trace, toolName, { ok: false, error: message })
      const level =
        err instanceof ToolAccessError ||
        err instanceof ToolArgumentError ||
        (err instanceof Error && (err as { code?: string }).code === 'forbidden')
          ? 'warn'
          : 'error'
      await this.safeAudit(`MCP tool failed: ${toolName}`, message, level)
      return {
        content: [{ type: 'text', text: safeJsonStringify({ ok: false, error: message }) }],
        isError: true
      }
    }
  }

  private async invokeToolHandler(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case 'tuitui_list_bindings': {
        const [rawBindings, settings, allowlisted] = await Promise.all([
          this.deps.listBindings(),
          this.deps.getSettings(),
          this.deps.listAllowlistedTargets?.()
        ])
        let bindings = rawBindings
        if (!settings.mcpAllowAnyTarget) {
          const allowedFlags = await Promise.all(
            rawBindings.map((b) =>
              this.deps.isTargetAllowed(
                b.kind === 'direct' ? 'account' : b.kind,
                b.targetId,
                b.teamId
              )
            )
          )
          bindings = rawBindings.filter((_, idx) => allowedFlags[idx])
        }
        await this.safeAudit(
          'MCP tool: tuitui_list_bindings',
          `count=${bindings.length}`,
          'info'
        )
        return {
          connected: this.deps.isConnected(),
          allowAnyTarget: settings.mcpAllowAnyTarget,
          count: bindings.length,
          bindings,
          ...(allowlisted
            ? {
                allowlistedAccounts: allowlisted.accounts,
                allowlistedGroups: allowlisted.groups,
                allowlistedChannels: allowlisted.channels
              }
            : {})
        }
      }

      case 'tuitui_search_users': {
        const keyword = requireNonEmptyString(args, 'keyword')
        const settings = await this.deps.getSettings()
        this.enabled = settings.enableMcpServer
        this.allowAnyTarget = settings.mcpAllowAnyTarget
        this.ensureConnected()

        const allowDirectorySearch =
          settings.mcpAllowAnyTarget || settings.allowGroupManagement
        const users = this.deps.searchUsers
          ? await this.deps.searchUsers({
              keyword,
              allowDirectorySearch
            })
          : []
        await this.safeAudit(
          'MCP tool: tuitui_search_users',
          `hits=${users.length}`,
          'info'
        )
        return {
          allowAnyTarget: settings.mcpAllowAnyTarget,
          allowDirectorySearch,
          count: users.length,
          users
        }
      }

      case 'tuitui_send_message': {
        const targetType = requireEnum(args, 'targetType', ['account', 'group'] as const)
        const targetId = requireNonEmptyString(args, 'targetId')
        const text = requireNonEmptyString(args, 'text')
        const title = optionalString(args, 'title')

        await this.ensureTargetAllowed(targetType, targetId, undefined, targetType === 'group')
        this.ensureConnected()

        const result = await this.deps.sendMessage({
          targetType,
          targetId,
          text,
          ...(title !== undefined ? { title } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_send_message',
          `${targetType}:${targetId}`,
          'info'
        )
        return result
      }

      case 'tuitui_get_chat_history': {
        const resolvedTarget = await this.resolveImHistoryTarget(args)
        const limit = optionalPositiveInt(args, 'limit', 1, 100)
        const relativeTime = optionalString(args, 'relativeTime')?.trim() || undefined
        const startTime = optionalString(args, 'startTime')?.trim() || undefined
        const endTime = optionalString(args, 'endTime')?.trim() || undefined
        const cursor = optionalString(args, 'cursor')?.trim() || undefined
        const orderAsc = optionalBoolean(args, 'orderAsc')

        await this.ensureTargetAllowed(
          resolvedTarget.targetType,
          resolvedTarget.targetId,
          undefined,
          false
        )
        this.ensureConnected()

        const result = await this.deps.getChatHistory({
          targetType: resolvedTarget.targetType,
          targetId: resolvedTarget.targetId,
          ...(limit !== undefined ? { limit } : {}),
          ...(relativeTime ? { relativeTime } : {}),
          ...(startTime ? { startTime } : {}),
          ...(endTime ? { endTime } : {}),
          ...(cursor ? { cursor } : {}),
          ...(orderAsc !== undefined ? { orderAsc } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_get_chat_history',
          `${resolvedTarget.targetType}:${resolvedTarget.targetId}`,
          'info'
        )
        return result
      }

      case 'tuitui_search_chat_history': {
        const resolvedTarget = await this.resolveImHistoryTarget(args)
        const query = optionalString(args, 'query')?.trim() || undefined
        const sender = optionalString(args, 'sender')?.trim() || undefined
        const relativeTime = optionalString(args, 'relativeTime')?.trim() || undefined
        const startTime = optionalString(args, 'startTime')?.trim() || undefined
        const endTime = optionalString(args, 'endTime')?.trim() || undefined
        const cursor = optionalString(args, 'cursor')?.trim() || undefined
        const maxPages = optionalPositiveInt(args, 'maxPages', 1, 10)
        const limit = optionalPositiveInt(args, 'limit', 1, 50)

        if (!query && !sender && !relativeTime && !startTime && !endTime) {
          throw new ToolArgumentError(
            'Provide at least one filter: "query", "sender", "relativeTime", "startTime", or "endTime"'
          )
        }

        await this.ensureTargetAllowed(
          resolvedTarget.targetType,
          resolvedTarget.targetId,
          undefined,
          false
        )
        this.ensureConnected()

        if (!this.deps.searchChatHistory) {
          throw new Error('Chat history search is not configured')
        }

        const result = await this.deps.searchChatHistory({
          targetType: resolvedTarget.targetType,
          targetId: resolvedTarget.targetId,
          ...(query ? { query } : {}),
          ...(sender ? { sender } : {}),
          ...(relativeTime ? { relativeTime } : {}),
          ...(startTime ? { startTime } : {}),
          ...(endTime ? { endTime } : {}),
          ...(cursor ? { cursor } : {}),
          ...(maxPages !== undefined ? { maxPages } : {}),
          ...(limit !== undefined ? { limit } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_search_chat_history',
          `${resolvedTarget.targetType}:${resolvedTarget.targetId}`,
          'info'
        )
        return result
      }

      case 'tuitui_get_file_url': {
        const singleFid = optionalString(args, 'fid')?.trim()
        const rawFids = args['fids']
        const fidList: string[] = []
        if (singleFid) fidList.push(singleFid)
        if (rawFids !== undefined && rawFids !== null) {
          if (!Array.isArray(rawFids)) {
            throw new ToolArgumentError('Parameter "fids" must be an array of non-empty strings')
          }
          for (let i = 0; i < rawFids.length; i++) {
            const item = rawFids[i]
            if (typeof item !== 'string' || item.trim().length === 0) {
              throw new ToolArgumentError(`fids[${i}] must be a non-empty string`)
            }
            fidList.push(item.trim())
          }
        }
        const uniqueFids = Array.from(new Set(fidList))
        if (uniqueFids.length === 0 || uniqueFids.length > 20) {
          throw new ToolArgumentError('Provide between 1 and 20 file IDs via "fid" or "fids"')
        }

        this.ensureConnected()
        if (!this.deps.getFileUrls) {
          throw new Error('File URL resolution is not configured')
        }

        const urls = await this.deps.getFileUrls(uniqueFids)
        const count = Object.keys(urls).length
        await this.safeAudit('MCP tool: tuitui_get_file_url', `resolved=${count}/${uniqueFids.length}`, 'info')
        return { count, urls }
      }

      case 'tuitui_send_teams_post': {
        const teamId = requireNonEmptyString(args, 'teamId')
        const channelId = requireNonEmptyString(args, 'channelId')
        const text = requireNonEmptyString(args, 'text')
        const parentId = optionalString(args, 'parentId')
        const tag = optionalString(args, 'tag')

        await this.ensureTargetAllowed('channel', channelId, teamId, true)
        this.ensureConnected()

        const result = await this.deps.sendTeamsPost({
          teamId,
          channelId,
          text,
          ...(parentId !== undefined ? { parentId } : {}),
          ...(tag !== undefined ? { tag } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_send_teams_post',
          `channel:${teamId}:${channelId}`,
          'info'
        )
        return result
      }

      case 'tuitui_get_teams_post_chain': {
        const teamId = requireNonEmptyString(args, 'teamId')
        const channelId = requireNonEmptyString(args, 'channelId')
        const postId = requireNonEmptyString(args, 'postId')

        await this.ensureTargetAllowed('channel', channelId, teamId, false)
        this.ensureConnected()

        const result = await this.deps.getTeamsPostChain({
          teamId,
          channelId,
          postId
        })
        await this.safeAudit(
          'MCP tool: tuitui_get_teams_post_chain',
          `channel:${teamId}:${channelId} post=${postId}`,
          'info'
        )
        return result
      }

      case 'tuitui_filespace_list': {
        const spaceType = requireEnum(args, 'spaceType', [
          'group',
          'team',
          'channel'
        ] as const)
        const spaceId = requireNonEmptyString(args, 'spaceId')

        await this.ensureTargetAllowed(spaceType, spaceId)
        this.ensureConnected()

        const result = await this.deps.listFileSpace({ spaceType, spaceId })
        await this.safeAudit(
          'MCP tool: tuitui_filespace_list',
          `${spaceType}:${spaceId}`,
          'info'
        )
        return result
      }

      case 'tuitui_filespace_upload': {
        const spaceType = requireEnum(args, 'spaceType', [
          'group',
          'team',
          'channel'
        ] as const)
        const spaceId = requireNonEmptyString(args, 'spaceId')
        const cloudPath = requireNonEmptyString(args, 'cloudPath')
        const localPath = requireNonEmptyString(args, 'localPath')

        this.ensureSafeFilePath(localPath)
        await this.ensureTargetAllowed(spaceType, spaceId)
        this.ensureConnected()

        const result = await this.deps.uploadFileSpace({
          spaceType,
          spaceId,
          cloudPath,
          localPath
        })
        await this.safeAudit(
          'MCP tool: tuitui_filespace_upload',
          `${spaceType}:${spaceId} -> ${cloudPath}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_report_progress': {
        const request_id = requireNonEmptyString(args, 'request_id')
        const text = requireNonEmptyString(args, 'text')
        const stage = optionalString(args, 'stage')
        const silent = optionalBoolean(args, 'silent')

        this.ensureConnected()

        const result = await this.deps.bridgeReportProgress({
          request_id,
          text,
          ...(stage !== undefined ? { stage } : {}),
          ...(silent !== undefined ? { silent } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_report_progress',
          `request_id=${request_id}${stage ? ` stage=${stage}` : ''}${silent ? ' silent=true' : ''}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_complete': {
        const request_id = requireNonEmptyString(args, 'request_id')
        const answer = requireNonEmptyString(args, 'answer')

        this.ensureConnected()

        const result = await this.deps.bridgeComplete({ request_id, answer })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_complete',
          `request_id=${request_id}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_fail': {
        const request_id = requireNonEmptyString(args, 'request_id')
        const error = requireNonEmptyString(args, 'error')

        this.ensureConnected()

        const result = await this.deps.bridgeFail({ request_id, error })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_fail',
          `request_id=${request_id}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_ask': {
        const conversation_key = requireNonEmptyString(args, 'conversation_key')
        const question = requireNonEmptyString(args, 'question')
        const options = parseBridgeAskOptions(args)

        this.ensureConnected()

        const result = await this.deps.bridgeAsk({
          conversation_key,
          question,
          options
        })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_ask',
          `conversation_key=${conversation_key} options=${options.length}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_notify': {
        const conversation_key = requireNonEmptyString(args, 'conversation_key')
        const text = requireNonEmptyString(args, 'text')

        this.ensureConnected()

        const result = await this.deps.bridgeNotify({ conversation_key, text })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_notify',
          `conversation_key=${conversation_key}`,
          'info'
        )
        return result
      }

      case 'tuitui_bridge_send_file': {
        const conversation_key = requireNonEmptyString(args, 'conversation_key')
        const file_path = requireNonEmptyString(args, 'file_path')
        const caption = optionalString(args, 'caption')

        this.ensureSafeFilePath(file_path)
        this.ensureConnected()

        const result = await this.deps.bridgeSendFile({
          conversation_key,
          file_path,
          ...(caption !== undefined ? { caption } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_bridge_send_file',
          `conversation_key=${conversation_key}`,
          'info'
        )
        return result
      }

      case 'tuitui_create_group': {
        const name = requireNonEmptyString(args, 'name')
        const owner = optionalString(args, 'owner')?.trim() || undefined
        const members = requireNonEmptyStringArray(args, 'members', MAX_GROUP_MANAGE_MEMBERS)
        const reason = optionalString(args, 'reason')?.trim() || undefined

        if (!this.deps.requestCreateGroup) {
          throw new ToolAccessError('Group creation is not supported in this runtime')
        }
        this.ensureConnected()

        const result = await this.deps.requestCreateGroup({
          name,
          ...(owner ? { owner } : {}),
          members,
          ...(reason ? { reason } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_create_group',
          `name=${name} members=${members.length}`,
          'info'
        )
        return result
      }

      case 'tuitui_add_group_members': {
        const groupId = requireNonEmptyString(args, 'groupId')
        const members = requireNonEmptyStringArray(args, 'members', MAX_GROUP_MANAGE_MEMBERS)
        const reason = optionalString(args, 'reason')?.trim() || undefined

        if (!this.deps.requestAddGroupMembers) {
          throw new ToolAccessError('Group member invite is not supported in this runtime')
        }
        this.ensureConnected()

        const result = await this.deps.requestAddGroupMembers({
          groupId,
          members,
          ...(reason ? { reason } : {})
        })
        await this.safeAudit(
          'MCP tool: tuitui_add_group_members',
          `groupId=${groupId} members=${members.length}`,
          'info'
        )
        return result
      }

      default:
        throw new ToolArgumentError(`Unknown tool: ${toolName}`)
    }
  }

  private async resolveImHistoryTarget(
    args: Record<string, unknown>
  ): Promise<{ targetType: 'account' | 'group'; targetId: string }> {
    const convKey = optionalString(args, 'conversation_key')?.trim()
    if (convKey) {
      if (!this.deps.resolveConversationTarget) {
        throw new ToolArgumentError('conversation_key resolution is not supported in this context')
      }
      return this.deps.resolveConversationTarget(convKey)
    }
    const targetType = requireEnum(args, 'targetType', ['account', 'group'] as const)
    const targetId = requireNonEmptyString(args, 'targetId')
    return { targetType, targetId }
  }
}
