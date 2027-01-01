/**
 * Field-level encryption and masking for sensitive HaloConfig values.
 *
 * Two independent responsibilities:
 *   1. At-rest encryption — new writes are encrypted when `credentialAtRestSafe`
 *      is on. Reads accept both plaintext and supported encrypted formats.
 *   2. Output masking — always active regardless of that flag. Replaces
 *      sensitive values with a sentinel according to the IPC or HTTP contract.
 *
 * The sensitive-field roster is explicit rather than heuristic so that
 * every masked/encrypted field is auditable at code-review time.
 */

import { validImageSettings, type ImageSettings } from '../../shared/image-sources'
import {
  encodeForStorage,
  tryDecodeFromStorage,
  needsKeyMigration,
  type DecodeFailureReason,
} from './crypto-envelope'

// ============================================================================
// Mask sentinel — the value returned to clients in place of real secrets.
// On the write path, if the client sends MASK_SENTINEL back unchanged,
// the original value is preserved (see `unmaskSentinels`).
// ============================================================================

export const MASK_SENTINEL = '***'

// All written ciphertext carries this prefix (gmcred:v1: / gmcred:v2:). Used to
// skip re-encrypting an already-encoded value on the write path.
const CIPHERTEXT_PREFIX = 'gmcred:'

// Walks a config object, calling `fn(parent, key, path, label)` for every leaf
// considered sensitive. Fields are listed explicitly; dynamic maps fall back to
// a name-pattern gate. `path` is the failed-decode map key and MUST key array
// items by stable `id`, not index: the decrypt pass reads on-disk order while
// the write guard reads the client-submitted array (reorderable), so an
// index-based key could restore one source's ciphertext into another's slot.

const SENSITIVE_KEY_PATTERN = /key|token|secret|password|credential/i
const LEGACY_EMAIL_PASSWORD_PATH = 'notificationChannels.email.password'
const SMTP_PASSWORD_PATH = 'notificationChannels.email.smtp.password'

type Visitor = (parent: Record<string, unknown>, key: string, path: string, label: string) => void

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// Stable path segment for an array item: its `id` when present (order-
// independent), else the index as a last resort for id-less legacy entries.
function idSegment(item: Record<string, unknown>, index: number): string {
  const id = asStr(item.id)
  return id ? `id=${id}` : `${index}`
}

function visitSensitiveFields(config: Record<string, unknown>, fn: Visitor): void {
  // Legacy api.apiKey
  const api = config.api as Record<string, unknown> | undefined
  if (api && typeof api.apiKey === 'string') fn(api, 'apiKey', 'api.apiKey', 'API key')

  // AI Sources v2
  const aiSources = config.aiSources as Record<string, unknown> | undefined
  if (aiSources && Array.isArray(aiSources.sources)) {
    const sources = aiSources.sources as Record<string, unknown>[]
    sources.forEach((source, i) => {
      const name = asStr(source.name) || asStr(source.id) || `#${i}`
      const base = `aiSources.sources[${idSegment(source, i)}]`
      if (typeof source.apiKey === 'string') fn(source, 'apiKey', `${base}.apiKey`, `AI source "${name}" API key`)
      if (typeof source.accessToken === 'string') fn(source, 'accessToken', `${base}.accessToken`, `AI source "${name}" access token`)
      if (typeof source.refreshToken === 'string') fn(source, 'refreshToken', `${base}.refreshToken`, `AI source "${name}" refresh token`)
      const oauth = source.oauth as Record<string, unknown> | undefined
      if (oauth) {
        if (typeof oauth.accessToken === 'string') fn(oauth, 'accessToken', `${base}.oauth.accessToken`, `AI source "${name}" access token`)
        if (typeof oauth.refreshToken === 'string') fn(oauth, 'refreshToken', `${base}.oauth.refreshToken`, `AI source "${name}" refresh token`)
      }
    })
  }

  const images = aiSources?.images as Record<string, unknown> | undefined
  if (Array.isArray(images?.endpoints)) {
    images.endpoints.forEach((endpoint, i) => {
      if (typeof endpoint?.apiKey === 'string') {
        fn(endpoint, 'apiKey', `aiSources.images.endpoints[${idSegment(endpoint, i)}].apiKey`, `Image source "${asStr(endpoint.name)}" API key`)
      }
    })
  }

  // remoteAccess.password — already envelope-encrypted via remote.service,
  // but included in the MASKING roster so GET /api/config never leaks the
  // plaintext PIN. Encryption is skipped (see encryptConfigFields).

  // remoteAccess.namedTunnel.tunnelSecret — named-tunnel credential
  const remoteAccess = config.remoteAccess as Record<string, unknown> | undefined
  const namedTunnel = remoteAccess?.namedTunnel as Record<string, unknown> | undefined
  if (namedTunnel && typeof namedTunnel.tunnelSecret === 'string') fn(namedTunnel, 'tunnelSecret', 'remoteAccess.namedTunnel.tunnelSecret', 'Named tunnel secret')

  // deviceIdentity.deviceSecret — proves device ownership toward the tunnel issuer
  const deviceIdentity = config.deviceIdentity as Record<string, unknown> | undefined
  if (deviceIdentity && typeof deviceIdentity.deviceSecret === 'string') fn(deviceIdentity, 'deviceSecret', 'deviceIdentity.deviceSecret', 'Device secret')

  // MCP servers: env values matching the pattern + auth-like headers
  const mcpServers = config.mcpServers as Record<string, Record<string, unknown>> | undefined
  if (mcpServers) {
    for (const [serverName, server] of Object.entries(mcpServers)) {
      const env = server.env as Record<string, string> | undefined
      if (env) {
        for (const k of Object.keys(env)) {
          if (SENSITIVE_KEY_PATTERN.test(k)) fn(env, k, `mcpServers.${serverName}.env.${k}`, `MCP server "${serverName}" ${k}`)
        }
      }
      const headers = server.headers as Record<string, string> | undefined
      if (headers) {
        for (const k of Object.keys(headers)) {
          if (/^(authorization|x-api-key|x-auth-token)$/i.test(k)) fn(headers, k, `mcpServers.${serverName}.headers.${k}`, `MCP server "${serverName}" ${k}`)
        }
      }
    }
  }

  const orgMailbox = config.organizationMailbox as Record<string, unknown> | undefined
  if (orgMailbox && typeof orgMailbox.password === 'string') fn(orgMailbox, 'password', 'organizationMailbox.password', 'Work mailbox client password')

  // Notification channels
  const nc = config.notificationChannels as Record<string, Record<string, unknown>> | undefined
  if (nc) {
    const smtp = nc.email?.smtp as Record<string, unknown> | undefined
    if (typeof smtp?.password === 'string') fn(smtp, 'password', SMTP_PASSWORD_PATH, 'Email password')
    if (typeof nc.email?.password === 'string') fn(nc.email, 'password', LEGACY_EMAIL_PASSWORD_PATH, 'Email password')
    if (nc.wecom && typeof (nc.wecom as Record<string, unknown>).secret === 'string') fn(nc.wecom as Record<string, unknown>, 'secret', 'notificationChannels.wecom.secret', 'WeCom secret')
    if (nc.dingtalk) {
      const dt = nc.dingtalk as Record<string, unknown>
      if (typeof dt.appKey === 'string') fn(dt, 'appKey', 'notificationChannels.dingtalk.appKey', 'DingTalk app key')
      if (typeof dt.appSecret === 'string') fn(dt, 'appSecret', 'notificationChannels.dingtalk.appSecret', 'DingTalk app secret')
    }
    if (nc.feishu && typeof (nc.feishu as Record<string, unknown>).appSecret === 'string') fn(nc.feishu as Record<string, unknown>, 'appSecret', 'notificationChannels.feishu.appSecret', 'Feishu app secret')
    if (nc.webhook && typeof (nc.webhook as Record<string, unknown>).secret === 'string') fn(nc.webhook as Record<string, unknown>, 'secret', 'notificationChannels.webhook.secret', 'Webhook secret')
  }

  // Legacy wecomBot
  const wecomBot = config.wecomBot as Record<string, unknown> | undefined
  if (wecomBot && typeof wecomBot.secret === 'string') fn(wecomBot, 'secret', 'wecomBot.secret', 'WeCom Bot secret')

  // Observability (Langfuse / OTLP). The field name itself ('secretKey') also
  // matches SENSITIVE_KEY_PATTERN; listed explicitly so the encrypted/masked
  // roster stays auditable at review time.
  const observability = config.observability as Record<string, unknown> | undefined
  const langfuse = observability?.langfuse as Record<string, unknown> | undefined
  if (langfuse && typeof langfuse.secretKey === 'string') fn(langfuse, 'secretKey', 'observability.langfuse.secretKey', 'Observability secret key')

  // IM channels instances — each instance config may carry brand-specific secrets
  const imChannels = config.imChannels as Record<string, unknown> | undefined
  if (imChannels && Array.isArray((imChannels as Record<string, unknown>).instances)) {
    const instances = (imChannels as Record<string, unknown>).instances as Record<string, unknown>[]
    instances.forEach((inst, i) => {
      const cfg = inst.config as Record<string, unknown> | undefined
      if (!cfg) return
      const label = asStr(inst.type) || asStr(inst.id) || `#${i}`
      const base = `imChannels.instances[${idSegment(inst, i)}]`
      for (const k of Object.keys(cfg)) {
        if (SENSITIVE_KEY_PATTERN.test(k)) fn(cfg, k, `${base}.config.${k}`, `IM channel "${label}" ${k}`)
      }
    })
  }
}

// ============================================================================
// At-rest encryption (gated by credentialAtRestSafe via encodeForStorage)
// ============================================================================

/**
 * Encrypt sensitive fields in-place before JSON serialization to disk.
 * Call on a deep clone — the in-memory config must stay plaintext.
 *
 * Skips `remoteAccess.password` because that field is already envelope-
 * encrypted by remote.service.ts before it reaches saveConfig.
 */
export function encryptConfigFields(config: Record<string, unknown>): void {
  visitSensitiveFields(config, (parent, key) => {
    const val = parent[key]
    if (typeof val !== 'string' || !val) return
    // Already encoded (any gmcred:* version) — don't double-encrypt on re-save.
    if (val.startsWith(CIPHERTEXT_PREFIX)) return
    parent[key] = encodeForStorage(val)
  })
}

/**
 * How a failed credential is meant to be recovered:
 *   - 'user': only the user can restore it (re-enter the API key, re-login).
 *             Surfaced in the credential alert and preserved on disk.
 *   - 'auto': the app regenerates it on its own (device re-registration,
 *             named-tunnel re-issue). Logged for diagnostics but never shown
 *             to the user, and not preserved — the empty value flows through so
 *             the consumer mints a fresh secret.
 */
export type CredentialRecoverability = 'user' | 'auto'

/**
 * Internal secrets the app can re-mint without user input, keyed by their
 * stable field path. A decode failure on these heals automatically at the
 * consumer (`getDeviceIdentity`, `enableTunnel`), so nagging the user — who has
 * no way to type these values — would be pure noise.
 */
const AUTO_RECOVERABLE_PATHS = new Set<string>([
  'deviceIdentity.deviceSecret',
  'remoteAccess.namedTunnel.tunnelSecret',
])

/** A sensitive field that could not be decoded from disk. */
export interface CredentialDecodeFailure {
  /** Stable field path (matches the write-time guard). */
  path: string
  /** Human-friendly description for user-facing alerts. */
  label: string
  /** The original on-disk ciphertext, preserved for non-destructive re-save. */
  ciphertext: string
  /** Why the decode failed (storage format / key mismatch), for diagnostics. */
  reason: DecodeFailureReason
  /** Who restores this credential — the user or the app itself. */
  recoverable: CredentialRecoverability
}

/**
 * Decrypt sensitive fields in-place after loading from disk, returning the ones
 * that could not be decoded. A failed field is set to '' in memory (consumers
 * never see raw ciphertext) but its ciphertext is returned, never overwritten,
 * so applyFailedDecodeGuard can keep it on disk for the user to recover.
 */
export function decryptConfigFields(config: Record<string, unknown>): CredentialDecodeFailure[] {
  const failures: CredentialDecodeFailure[] = []
  visitSensitiveFields(config, (parent, key, path, label) => {
    const val = parent[key]
    if (typeof val !== 'string' || !val) return
    const outcome = tryDecodeFromStorage(val)
    if (outcome.ok) {
      parent[key] = outcome.value
    } else {
      parent[key] = ''
      failures.push({
        path,
        label,
        ciphertext: val,
        reason: outcome.reason,
        recoverable: AUTO_RECOVERABLE_PATHS.has(path) ? 'auto' : 'user',
      })
    }
  })
  return failures
}

/**
 * Restore preserved ciphertext for fields that failed to decode this session,
 * so persisting the in-memory '' can never wipe a recoverable credential. Runs
 * on the to-write clone after encryptConfigFields. Skips fields the user
 * re-entered (non-empty), letting the new value replace the orphaned ciphertext.
 */
export function applyFailedDecodeGuard(
  config: Record<string, unknown>,
  failed: Map<string, string>,
  /** Paths the user explicitly cleared or whose destination changed — never resurrect their ciphertext. */
  skipPaths?: ReadonlySet<string>,
): void {
  if (failed.size === 0) return
  visitSensitiveFields(config, (parent, key, path) => {
    if (skipPaths?.has(path)) return
    const ciphertext = failed.get(path)
    if (ciphertext === undefined) return
    const val = parent[key]
    if (typeof val === 'string' && val) return // user re-entered — keep it
    parent[key] = ciphertext
  })
}

/**
 * True when any sensitive field is not yet stored under the v2 static key
 * (plaintext or legacy ciphertext we can still decode). Operates on the raw,
 * still-encoded config — must run before decryptConfigFields.
 */
export function configHasUnmigratedCredentials(config: Record<string, unknown>): boolean {
  let found = false
  visitSensitiveFields(config, (parent, key) => {
    const val = parent[key]
    if (typeof val === 'string' && needsKeyMigration(val)) found = true
  })
  return found
}

// ============================================================================
// Output masking (always active — not gated by credentialAtRestSafe)
// ============================================================================

/**
 * Return a deep clone of config with every sensitive field replaced by
 * {@link MASK_SENTINEL}. Safe to hand to IPC / HTTP callers.
 */
export function maskConfigFields(config: Record<string, unknown>): Record<string, unknown> {
  const clone = maskSelectedFields(config)

  // Also mask remoteAccess.password (not in visitSensitiveFields encryption
  // roster, but must not leak via API).
  const ra = clone.remoteAccess as Record<string, unknown> | undefined
  if (ra && typeof ra.password === 'string' && ra.password) {
    ra.password = MASK_SENTINEL
  }

  return clone
}

function isPrivateSourceField(path: string, key: string): boolean {
  return path.startsWith('aiSources.images.endpoints[') ||
    (path.startsWith('aiSources.sources[') && (key === 'accessToken' || key === 'refreshToken'))
}

function maskSelectedFields(
  config: Record<string, unknown>,
  shouldMask?: (path: string, key: string) => boolean,
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config)) as Record<string, unknown>
  const sources = clone.aiSources as { images?: ImageSettings } | undefined
  if (sources && !validImageSettings(sources.images)) {
    // Never send malformed credential containers to a client or imply automatic selection.
    sources.images = { revision: -1, endpoints: [] }
  }
  visitSensitiveFields(clone, (parent, key, path) => {
    if (typeof parent[key] === 'string' && parent[key] && (!shouldMask || shouldMask(path, key))) {
      parent[key] = MASK_SENTINEL
    }
  })
  return clone
}

/** Keep managed tokens and image keys private without changing the chat API-key editor. */
export function maskOAuthFields(config: Record<string, unknown>): Record<string, unknown> {
  return maskSelectedFields(config, isPrivateSourceField)
}

/** Desktop settings also conceal SMTP passwords. */
export function maskDesktopConfigFields(config: Record<string, unknown>): Record<string, unknown> {
  return maskSelectedFields(config, (path, key) => (
    path === SMTP_PASSWORD_PATH || path === LEGACY_EMAIL_PASSWORD_PATH || isPrivateSourceField(path, key)
  ))
}

/**
 * Before persisting an update submitted by a client, replace any
 * {@link MASK_SENTINEL} values with the matching value from `existing`.
 *
 * Array-backed sections (aiSources.sources, imChannels.instances) are matched
 * by stable `id`, not array index, so reordering or removing an entry can never
 * cross-wire one source's secret onto another.
 *
 * Operates on `incoming` in-place; `existing` is read-only.
 */
export function unmaskSentinels(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
): void {
  // Legacy api
  restore(incoming.api, existing.api, 'apiKey')

  // AI Sources v2 — matched by id
  const iSrc = (incoming.aiSources as Record<string, unknown>)?.sources as Record<string, unknown>[] | undefined
  const eSrc = (existing.aiSources as Record<string, unknown>)?.sources as Record<string, unknown>[] | undefined
  if (Array.isArray(iSrc) && Array.isArray(eSrc)) {
    const byId = indexById(eSrc)
    for (const inc of iSrc) {
      const ext = matchById(inc, byId)
      if (!ext) continue
      restore(inc, ext, 'apiKey')
      restore(inc, ext, 'accessToken')
      restore(inc, ext, 'refreshToken')
      restore((inc as Record<string, unknown>)?.oauth, (ext as Record<string, unknown>)?.oauth, 'accessToken')
      restore((inc as Record<string, unknown>)?.oauth, (ext as Record<string, unknown>)?.oauth, 'refreshToken')
    }
  }

  // Remote access
  restore(incoming.remoteAccess, existing.remoteAccess, 'password')
  restore(
    (incoming.remoteAccess as Record<string, unknown>)?.namedTunnel,
    (existing.remoteAccess as Record<string, unknown>)?.namedTunnel,
    'tunnelSecret',
  )

  // Device identity
  restore(incoming.deviceIdentity, existing.deviceIdentity, 'deviceSecret')

  // Observability (Langfuse / OTLP) — remote clients read this masked and
  // send the sentinel back on every save; without the restore, the first
  // save after loading persists the literal '***' and every export 401s.
  restore(
    (incoming.observability as Record<string, unknown> | undefined)?.langfuse,
    (existing.observability as Record<string, unknown> | undefined)?.langfuse,
    'secretKey',
  )

  // MCP servers (keyed by name)
  const iMcp = incoming.mcpServers as Record<string, Record<string, unknown>> | undefined
  const eMcp = existing.mcpServers as Record<string, Record<string, unknown>> | undefined
  if (iMcp && eMcp) {
    for (const name of Object.keys(iMcp)) {
      if (!eMcp[name]) continue
      restoreMap(iMcp[name]?.env, eMcp[name]?.env)
      restoreMap(iMcp[name]?.headers, eMcp[name]?.headers)
    }
  }

  restore(incoming.organizationMailbox, existing.organizationMailbox, 'password')

  // Notification channels
  const iNc = incoming.notificationChannels as Record<string, Record<string, unknown>> | undefined
  const eNc = existing.notificationChannels as Record<string, Record<string, unknown>> | undefined
  restore(iNc?.email?.smtp, eNc?.email?.smtp, 'password')
  restore(iNc?.email, eNc?.email, 'password')
  if (iNc && eNc) {
    restore(iNc.wecom, eNc.wecom, 'secret')
    restore(iNc.dingtalk, eNc.dingtalk, 'appKey')
    restore(iNc.dingtalk, eNc.dingtalk, 'appSecret')
    restore(iNc.feishu, eNc.feishu, 'appSecret')
    restore(iNc.webhook, eNc.webhook, 'secret')
  }

  // Legacy wecomBot
  restore(incoming.wecomBot, existing.wecomBot, 'secret')

  // IM channels instances — matched by instance ID. A client saving whole
  // settings sends the full instances array, and unchanged instances carry the
  // '***' mask sentinel from getConfig(). Index-based matching would
  // cross-contaminate or skip secrets whenever the array is reordered,
  // appended, or partially updated.
  const iIm = (incoming.imChannels as Record<string, unknown>)?.instances as Record<string, unknown>[] | undefined
  const eIm = (existing.imChannels as Record<string, unknown>)?.instances as Record<string, unknown>[] | undefined
  if (Array.isArray(iIm) && Array.isArray(eIm)) {
    const byId = indexById(eIm)
    for (const inc of iIm) {
      // Always restore, even with no id match: an unmatched instance carrying
      // '***' has no real secret behind it, so restoreMap self-heals it to ''
      // rather than persisting the literal sentinel (bug #172).
      const ext = matchById(inc, byId)
      restoreMap((inc as Record<string, unknown>)?.config, (ext as Record<string, unknown>)?.config)
    }
  }
}

function indexById(list: Record<string, unknown>[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  for (const item of list) {
    if (item && typeof item.id === 'string') map.set(item.id, item)
  }
  return map
}

function matchById(
  incoming: unknown,
  byId: Map<string, Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const inc = incoming as Record<string, unknown> | undefined
  if (!inc || typeof inc.id !== 'string') return undefined
  return byId.get(inc.id)
}

function restore(incoming: unknown, existing: unknown, key: string): void {
  const inc = incoming as Record<string, unknown> | undefined
  if (!inc || inc[key] !== MASK_SENTINEL) return
  const ext = existing as Record<string, unknown> | undefined
  // Persisting the literal '***' is never correct: it means "unchanged" and
  // the consumer has no real value to use. When the existing value is absent
  // or itself the corrupted sentinel, fall back to '' so the field carries an
  // honest empty state (and a previously-corrupted value self-heals on save).
  if (ext && typeof ext[key] === 'string' && ext[key] !== MASK_SENTINEL) {
    inc[key] = ext[key]
  } else {
    inc[key] = ''
  }
}

function restoreMap(incoming: unknown, existing: unknown): void {
  const inc = incoming as Record<string, unknown> | undefined
  if (!inc) return
  const ext = (existing as Record<string, unknown> | undefined) ?? {}
  for (const k of Object.keys(inc)) {
    if (inc[k] !== MASK_SENTINEL) continue
    if (typeof ext[k] === 'string' && ext[k] !== MASK_SENTINEL) {
      inc[k] = ext[k]
    } else {
      // No real value to restore — do not persist the sentinel (see restore).
      inc[k] = ''
    }
  }
}
