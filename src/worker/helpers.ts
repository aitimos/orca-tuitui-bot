import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToTarget, TuituiEventBody, TuituiMessageData } from '@qihoo/tuitui-bot-sdk'
import type { BotProfile, ConversationKind } from '../shared/types.js'
import { isSensitiveLocalPath } from './redact.js'

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

/**
 * Formats a millisecond duration into a compact human-readable label (e.g. `45s`, `2m 10s`, `1h 5m`).
 */
export function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
}

/**
 * Maps an Orca agent outcome string to its consistent display badge and card color.
 */
export function resolveOutcomeStyle(outcome?: string): { badge: string; bgcolor: string } {
  const normalized = (outcome ?? 'success').toLowerCase()
  if (normalized === 'failure' || normalized === 'failed' || normalized === 'error') {
    return { badge: '❌ Agent 执行失败', bgcolor: '#EF4444' }
  }
  if (
    normalized === 'cancellation' ||
    normalized === 'interruption' ||
    normalized === 'cancelled'
  ) {
    return { badge: '⏹ Agent 已中止', bgcolor: '#64748B' }
  }
  if (normalized !== 'success' && normalized !== 'done') {
    return { badge: `ℹ️ Agent 已结束 (${outcome})`, bgcolor: '#2563EB' }
  }
  return { badge: '✅ Agent 已完成', bgcolor: '#10B981' }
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
