import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToTarget, TuituiEventBody, TuituiMessageData } from '@qihoo/tuitui-bot-sdk'
import type { BotProfile, ConversationKind, DirectoryUserItem } from '../shared/types.js'
import { isSensitiveLocalPath } from './redact.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractMessageIdFromRecord(rec: Record<string, unknown>): string | undefined {
  if (typeof rec.msgid === 'string' && rec.msgid.trim()) {
    return rec.msgid.trim()
  }
  if (Array.isArray(rec.msgids)) {
    for (const item of rec.msgids) {
      if (isPlainRecord(item) && typeof item.msgid === 'string' && item.msgid.trim()) {
        return item.msgid.trim()
      }
    }
  }
  return undefined
}

/**
 * Extracts a Tuitui message ID from API responses across flat (`msgid`),
 * batched (`msgids: [{ msgid }]`), and nested (`data.msgid` / `data.msgids`) shapes.
 */
export function extractMessageId(resp: unknown): string | undefined {
  if (!isPlainRecord(resp)) return undefined
  const direct = extractMessageIdFromRecord(resp)
  if (direct) return direct
  if (isPlainRecord(resp.data)) {
    return extractMessageIdFromRecord(resp.data)
  }
  return undefined
}

/**
 * Normalizes a raw Tuitui directory search record into a canonical `DirectoryUserItem`.
 */
export function normalizeUserSearchItem(raw: Record<string, unknown>): DirectoryUserItem | null {
  const accountCandidates = [raw.account, raw.user_account, raw.username, raw.login, raw.uid]
  const account = accountCandidates
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim()
  if (!account) return null

  const nameCandidates = [raw.name, raw.real_name, raw.nickname, raw.display_name, raw.user_name]
  const name = nameCandidates
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim()

  let dept: string | undefined
  if (Array.isArray(raw.dept)) {
    const joined = raw.dept
      .map((d) => (typeof d === 'string' ? d.trim() : ''))
      .filter(Boolean)
      .join(' / ')
    if (joined) dept = joined
  } else if (typeof raw.dept === 'string' && raw.dept.trim()) {
    dept = raw.dept.trim()
  } else if (typeof raw.department === 'string' && raw.department.trim()) {
    dept = raw.department.trim()
  }

  return {
    account,
    ...(name ? { name } : {}),
    ...(dept ? { dept } : {})
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Canonical target identifier for a Teams channel entry in settings (`teamId:channelId` when teamId is known).
 */
export function canonicalChannelTargetKey(channelId: string, teamId?: string): string {
  const cleanChannel = channelId.trim()
  const cleanTeam = teamId?.trim() ?? ''
  return cleanTeam ? `${cleanTeam}:${cleanChannel}` : cleanChannel
}

/**
 * Matches a configured Teams channel allowlist/policy entry (`channelId` or `teamId:channelId`)
 * against an inbound or target `(channelId, teamId)` pair.
 */
export function matchesChannelTarget(entry: string, channelId: string, teamId?: string): boolean {
  const cleanEntry = entry.trim()
  const cleanChannel = channelId.trim()
  const cleanTeam = teamId?.trim() ?? ''
  if (!cleanEntry || !cleanChannel) return false
  if (cleanEntry === cleanChannel) return true
  if (cleanTeam && cleanEntry === `${cleanTeam}:${cleanChannel}`) return true
  return false
}

/**
 * Strips a leading `@botName` mention from inbound group/channel text.
 */
export function stripLeadingBotMention(
  rawText: string,
  botNames: readonly (string | undefined)[],
  atMe: boolean,
  atEntries?: TuituiMessageData['at']
): string {
  let out = rawText.trim()
  if (!out) return ''

  const names = new Set<string>()
  for (const name of botNames) {
    if (name && name.trim()) names.add(name.trim())
  }
  if (Array.isArray(atEntries)) {
    for (const entry of atEntries) {
      if (entry?.name && entry.name.trim()) {
        names.add(entry.name.trim())
      }
    }
  }

  const sortedNames = Array.from(names).sort((a, b) => b.length - a.length)
  for (const name of sortedNames) {
    const pattern = new RegExp(`^@${escapeRegExp(name)}(?:[\\s,:：，]+|$)`, 'i')
    if (pattern.test(out)) {
      out = out.replace(pattern, '').trim()
      break
    }
  }

  if (atMe && out.startsWith('@')) {
    const stripped = out.replace(/^@[^\s@]+(?:[\s,:：，]+|$)/, '').trim()
    if (stripped) {
      out = stripped
    }
  }

  return out
}

/**
 * Returns true if an inbound Tuitui event originated from this bot itself.
 */
export function isSelfTuituiEvent(body: TuituiEventBody, profile: BotProfile | null): boolean {
  if (!profile) return false
  if (profile.botId && body.uid && body.uid === profile.botId) {
    return true
  }
  if (
    profile.account &&
    body.user_account &&
    body.user_account.toLowerCase() === profile.account.toLowerCase()
  ) {
    return true
  }
  return false
}

/**
 * Converts a direct/group conversation target into a Tuitui SDK `ToTarget`.
 * Returns `null` for Teams channels or empty IDs.
 */
export function conversationToImTarget(
  kind: ConversationKind,
  targetId: string
): ToTarget | null {
  const id = targetId.trim()
  if (!id) return null
  if (kind === 'direct') return { accounts: [id] }
  if (kind === 'group') return { groupId: id }
  return null
}

export interface SafeLocalFileResult {
  realPath: string
  filename: string
  bytes: Uint8Array
}

/**
 * Validates and reads a local file safely:
 * - Rejects remote URLs (`http:`, `https:`, `data:`) and sensitive paths
 * - Resolves symlinks via `fs.realpath` and re-checks sensitivity
 * - Verifies the target is a regular file before reading bytes
 */
export async function readSafeLocalFile(rawPath: string): Promise<SafeLocalFileResult> {
  const trimmed = rawPath.trim()
  if (
    !trimmed ||
    /^https?:/i.test(trimmed) ||
    /^data:/i.test(trimmed) ||
    isSensitiveLocalPath(trimmed)
  ) {
    throw new Error('Access denied: path is sensitive or not a valid local file path')
  }

  const resolvedPath = path.resolve(trimmed)
  if (isSensitiveLocalPath(resolvedPath)) {
    throw new Error('Access denied: resolved path is sensitive')
  }

  let realPath: string
  try {
    realPath = await fs.realpath(resolvedPath)
  } catch {
    throw new Error(`Local file not found: ${path.basename(trimmed)}`)
  }

  if (isSensitiveLocalPath(realPath)) {
    throw new Error('Access denied: symlink resolves to a sensitive path')
  }

  const stat = await fs.stat(realPath)
  if (!stat.isFile()) {
    throw new Error(`Target path is not a regular file: ${path.basename(realPath)}`)
  }

  const bytes = new Uint8Array(await fs.readFile(realPath))
  return {
    realPath,
    filename: path.basename(realPath),
    bytes
  }
}
