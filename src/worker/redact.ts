export const REDACTED = '[REDACTED]'

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|[PX^_][\s\S]*?\x1B\\|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g

const PRIVATE_KEY_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const PRIVATE_KEY_HEADER_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g

const AUTH_SCHEME_TOKEN_REGEX = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi

const AUTH_HEADER_KV_REGEX = /\b(authorization\s*[:=]\s*)(?:"[^"]+"|'[^']+'|\S+)/gi

const OPENAI_STYLE_SECRET_REGEX = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g

const GITHUB_TOKEN_REGEX = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g

const SLACK_TOKEN_REGEX = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g

const CLI_SECRET_REGEX = /\bcli_[A-Za-z0-9_-]{10,}\b/g

const AWS_KEY_REGEX = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g

const KV_SECRET_REGEX =
  /(["']?(?:app_?secret|api_?key|access_?token|refresh_?token|client_?secret|webhook_?url|password|passwd)["']?\s*[:=]\s*["']?)([^\s"',;}\]]{6,})(["']?)/gi

const SENSITIVE_KEY_REGEX =
  /(?:secret|token|password|passwd|authorization|apikey|api_key|webhook|private_?key|credential)/i

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.git',
  '.kube',
  '.docker',
  'keychains'
])

const SENSITIVE_EXACT_FILENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.yarnrc',
  '.git-credentials',
  '.gitconfig',
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
  'authorized_keys',
  'known_hosts',
  'settings.json',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml'
])

const SENSITIVE_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.keychain', '.keychain-db']

const SENSITIVE_ROOT_PREFIXES = ['/etc', '/private/etc', '/var/run/secrets', '/proc', '/sys']

/**
 * Strips ANSI escape sequences and normalizes CRLF line endings cleanly.
 */
export function stripAnsi(input: string): string {
  if (!input) return ''
  return input
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // Strip stray NUL / BEL / non-printable control chars except \n and \t
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redacts dynamic secrets (appSecret, webhook URLs, tokens >= 6 chars) and common
 * credential/token patterns from free-form text.
 */
export function redactSecrets(text: string, dynamicSecrets?: readonly string[]): string {
  if (!text) return ''
  let out = text

  if (dynamicSecrets && dynamicSecrets.length > 0) {
    const normalized = Array.from(
      new Set(
        dynamicSecrets
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter((s) => s.length >= 6)
      )
    ).sort((a, b) => b.length - a.length)

    for (const secret of normalized) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED)
    }
  }

  out = out
    .replace(PRIVATE_KEY_BLOCK_REGEX, REDACTED)
    .replace(PRIVATE_KEY_HEADER_REGEX, REDACTED)
    .replace(AUTH_SCHEME_TOKEN_REGEX, `$1 ${REDACTED}`)
    .replace(AUTH_HEADER_KV_REGEX, `$1${REDACTED}`)
    .replace(OPENAI_STYLE_SECRET_REGEX, REDACTED)
    .replace(GITHUB_TOKEN_REGEX, REDACTED)
    .replace(SLACK_TOKEN_REGEX, REDACTED)
    .replace(CLI_SECRET_REGEX, REDACTED)
    .replace(AWS_KEY_REGEX, REDACTED)
    .replace(KV_SECRET_REGEX, `$1${REDACTED}$3`)

  return out
}

/**
 * Truncates text to at most `maxChars` characters, keeping either the head or tail.
 */
export function truncateText(
  text: string,
  maxChars: number,
  keep: 'head' | 'tail' = 'head'
): { text: string; truncated: boolean } {
  if (maxChars <= 0) {
    return { text: '', truncated: text.length > 0 }
  }
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  if (maxChars <= 3) {
    return {
      text: keep === 'tail' ? text.slice(text.length - maxChars) : text.slice(0, maxChars),
      truncated: true
    }
  }
  const ellipsis = '...'
  const budget = maxChars - ellipsis.length
  if (keep === 'tail') {
    return {
      text: ellipsis + text.slice(text.length - budget),
      truncated: true
    }
  }
  return {
    text: text.slice(0, budget) + ellipsis,
    truncated: true
  }
}

/**
 * Recursively redacts strings and sensitive keys in arbitrary values, truncating overly
 * long strings and guarding against circular references and deep nesting.
 */
export function redactObject<T>(
  value: T,
  dynamicSecrets?: readonly string[],
  maxStringLen = 4000
): unknown {
  const seen = new WeakSet<object>()
  const maxDepth = 16

  const walk = (current: unknown, depth: number): unknown => {
    if (current === null || current === undefined) {
      return current
    }
    if (typeof current === 'string') {
      const redacted = redactSecrets(current, dynamicSecrets)
      return truncateText(redacted, maxStringLen, 'head').text
    }
    if (typeof current === 'number' || typeof current === 'boolean') {
      return current
    }
    if (typeof current === 'bigint') {
      return current.toString()
    }
    if (typeof current === 'symbol' || typeof current === 'function') {
      return `[${typeof current}]`
    }
    if (depth >= maxDepth) {
      return '[MaxDepth]'
    }
    if (current instanceof Date) {
      return Number.isNaN(current.getTime()) ? 'Invalid Date' : current.toISOString()
    }
    if (current instanceof RegExp) {
      return current.toString()
    }
    if (typeof current === 'object') {
      if (seen.has(current)) {
        return '[Circular]'
      }
      seen.add(current)

      if (current instanceof Error) {
        const errOut: Record<string, unknown> = {
          name: current.name,
          message: truncateText(redactSecrets(current.message, dynamicSecrets), maxStringLen, 'head')
            .text
        }
        if (current.stack) {
          errOut.stack = truncateText(
            redactSecrets(current.stack, dynamicSecrets),
            maxStringLen,
            'head'
          ).text
        }
        return errOut
      }

      if (Array.isArray(current)) {
        return current.map((item) => walk(item, depth + 1))
      }

      if (current instanceof Map) {
        const mapped: Record<string, unknown> = {}
        for (const [k, v] of current.entries()) {
          const key = String(k)
          mapped[key] = SENSITIVE_KEY_REGEX.test(key) && isRedactableSecretValue(v)
            ? REDACTED
            : walk(v, depth + 1)
        }
        return mapped
      }

      if (current instanceof Set) {
        return Array.from(current.values()).map((item) => walk(item, depth + 1))
      }

      const out: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(current as Record<string, unknown>)) {
        if (SENSITIVE_KEY_REGEX.test(key) && isRedactableSecretValue(val)) {
          out[key] = REDACTED
        } else {
          out[key] = walk(val, depth + 1)
        }
      }
      return out
    }
    return String(current)
  }

  return walk(value, 0)
}

function isRedactableSecretValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean' || typeof value === 'number') return false
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

/**
 * Masks an AppID so it can be displayed safely in logs and diagnostics, e.g. `app_****1234`.
 */
export function maskAppId(appId: string): string {
  const trimmed = appId.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 4) return '****'

  const underscoreIdx = trimmed.indexOf('_')
  if (underscoreIdx > 0 && underscoreIdx <= 8 && trimmed.length - underscoreIdx - 1 > 4) {
    const prefix = trimmed.slice(0, underscoreIdx + 1)
    const tail = trimmed.slice(-4)
    return `${prefix}****${tail}`
  }

  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`
}

/**
 * Masks a webhook URL so only the origin and a masked tail are visible.
 * Never reveals path tokens, query parameters, credentials, or hash fragments.
 */
export function maskWebhookUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    const tail = cleanPath.length >= 6 ? cleanPath.slice(-4) : ''
    return `${parsed.origin}/****${tail}`
  } catch {
    if (trimmed.length <= 6) return '****'
    return `****${trimmed.slice(-4)}`
  }
}

/**
 * Returns `true` when `filePath` traverses parent directories (`..`) or points to a
 * sensitive local path (keys, credentials, env files, system config, `.git`, etc.).
 */
export function isSensitiveLocalPath(filePath: string): boolean {
  if (!filePath || !filePath.trim()) return true
  if (filePath.includes('\0')) return true

  const normalized = filePath.trim().replace(/\\/g, '/')

  // Reject any path traversal segment `..`
  if (/(^|\/)\.\.(\/|$)/.test(normalized)) {
    return true
  }

  const lower = normalized.toLowerCase()

  // Reject sensitive system root directories
  for (const prefix of SENSITIVE_ROOT_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true
    }
  }

  // Reject Windows system config paths
  if (/^[a-z]:\/windows\/system32\/config(\/|$)/i.test(lower)) {
    return true
  }

  // Check path segments
  const segments = lower.split('/').filter(Boolean)
  if (segments.length === 0) return true

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true
    }
    if (seg === 'gcloud' && i > 0 && segments[i - 1] === '.config') {
      return true
    }
    if (seg.includes('keychain')) {
      return true
    }
  }

  const basename = segments[segments.length - 1]
  if (SENSITIVE_EXACT_FILENAMES.has(basename)) {
    return true
  }
  if (basename.startsWith('.env.') || basename.startsWith('id_rsa') || basename.startsWith('id_ed25519')) {
    return true
  }
  if (basename.includes('credentials') && (basename.endsWith('.json') || basename.endsWith('.yml') || basename.endsWith('.yaml') || !basename.includes('.'))) {
    return true
  }
  for (const ext of SENSITIVE_FILE_EXTENSIONS) {
    if (basename.endsWith(ext)) {
      return true
    }
  }

  return false
}
