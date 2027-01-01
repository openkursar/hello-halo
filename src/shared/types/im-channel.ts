/**
 * IM Channel — Multi-instance channel architecture
 *
 * Defines the contracts for the IM channel system:
 *
 *   ImChannelProvider  — Channel type definition ("driver")
 *   ImChannelInstance   — A running connection instance
 *   ImChannelAdapter    — Channel-agnostic push interface (subset of Instance)
 *   ImChannelInstanceConfig — Persisted configuration for one instance
 *   ImSessionRecord     — Known IM session with instanceId binding
 *
 * Architecture:
 *   Provider (type definition) → creates N Instances (running connections)
 *   Each Instance binds to exactly one digital human (appId)
 *   Multiple Instances can bind to the same appId (N:1 supported)
 *   ImChannelManager manages all instances' lifecycle
 *
 * Design principles:
 * - Platform-agnostic — WeCom/Feishu/DingTalk use the same model
 * - No protocol details in shared types — only text + target identifiers
 * - Markdown as the universal message format (adapters convert internally)
 * - Synchronous success/failure return (no retry logic — caller decides)
 * - Plugin-ready — providers can be registered dynamically
 */

import type { InboundMessage, ReplyHandle } from './inbound-message'
import type { CapabilityPolicy } from '../apps/capability-policy'

// ============================================
// GuestPolicy (IM permission control)
// ============================================

/**
 * Permission policy for non-owner (guest) users in IM channels.
 *
 * Structurally the shared {@link CapabilityPolicy}; the guest scenario reads it
 * in 'strict' mode (nothing granted unless listed), so an unset flag denies.
 * Used by ImChannelInstanceConfig (persisted) and ImPermissionContext (runtime).
 */
export type GuestPolicy = CapabilityPolicy

/** Metadata of the IM chat a turn runs in. */
export interface ImSessionContext {
  /** IM channel type (e.g. 'wecom-bot') */
  channel: string
  /** Chat type */
  chatType: 'direct' | 'group'
  /** Display name for the session (customName > chatName > chatId) */
  displayName: string
  /** Composite session ID: instanceId:chatId (used in notify_bot directory) */
  sessionId: string
  /** Sender identity for direct chats */
  senderIdentity?: { id: string; name: string }
}

/**
 * Per-message permission context of an IM sender.
 *
 * Updated on every inbound dispatch — always reflects the latest sender.
 */
export interface ImPermissionContext {
  /** Platform-side user ID of the message sender */
  senderId: string
  /** Display name of the sender */
  senderName: string
  /** Whether this sender is in the channel instance's owners list */
  isOwner: boolean
  /** Resolved guest policy (from channel instance config). Only meaningful when !isOwner. */
  guestPolicy?: GuestPolicy
  /** Owner user IDs for security prompt injection. Present when owners are configured. */
  ownerIds?: string[]
}

// ============================================
// ImChannelInstanceConfig (Persisted)
// ============================================

/**
 * Supported IM channel provider types. A runtime tuple (not a bare union) so it
 * doubles as the source of truth for channel classification (classifySessionSource).
 */
export const IM_CHANNEL_TYPES = ['wecom-bot', 'feishu-bot', 'dingtalk-bot', 'weixin-ilink-bot'] as const

export type ImChannelType = typeof IM_CHANNEL_TYPES[number]

/**
 * Origin of a digital-human external session.
 *
 *   'im'     — a bidirectional IM channel session (WeCom, Feishu, ...). Has a
 *              live channel instance, so it can be proactively pushed to
 *              (notify_bot / auto-sync).
 *   'http'   — an external session created via the HTTP API. Read/write only
 *              through HTTP; there is no IM adapter, so it is NOT pushable.
 *   'local'  — a native client-side chat session the desktop user created in
 *              the digital human's own chat window (multiple named sessions per
 *              app). Fully interactive, but not pushable and never auto-evicted
 *              (unlike 'http', which a backend can mint unboundedly).
 *   'native' — the app's single default chat session ("app-chat:{appId}"),
 *              registered here purely so the main conversation board can read
 *              its message-activity summary (messageCount/lastMessage/
 *              lastActiveAt) without loading the full JSONL transcript. Not an
 *              external session in any sense — never pushable, never evicted,
 *              and excluded from the global IM-session management UI.
 *
 * Stored explicitly rather than inferred from key shape: HTTP, IM, and local
 * keys share the same 5-segment format, so segment count cannot tell them apart.
 */
export type SessionSource = 'im' | 'http' | 'local' | 'native'

/**
 * Channel value used for external sessions created via the HTTP API.
 * The app-chat conversation key for such a session is
 * "app-chat:{appId}:http:{chatType}:{chatId}".
 */
export const HTTP_SESSION_CHANNEL = 'http'

/**
 * Channel value used for native client-side multi-sessions. The app-chat
 * conversation key is "app-chat:{appId}:local:direct:{sessionUuid}". These are
 * the desktop user's own extra chat windows for a digital human, alongside the
 * legacy default session keyed "app-chat:{appId}".
 */
export const LOCAL_SESSION_CHANNEL = 'local'

/**
 * Channel value used for the app's single native default chat session
 * ("app-chat:{appId}", the 2-segment form that {@link parseAppChatKey}
 * deliberately returns null for). Registered under a synthetic
 * {chatId: NATIVE_DEFAULT_CHAT_ID} so it can carry a message-activity summary
 * in the same registry as every other session kind.
 */
export const NATIVE_SESSION_CHANNEL = 'native'

/** Synthetic chatId for the native default session's registry record. */
export const NATIVE_DEFAULT_CHAT_ID = 'default'

/**
 * Classify a session's source from its channel value.
 *
 * Conservative: only channels explicitly registered in {@link IM_CHANNEL_TYPES}
 * are treated as IM (pushable). {@link LOCAL_SESSION_CHANNEL} and
 * {@link NATIVE_SESSION_CHANNEL} are their own sources so they are exempt from
 * HTTP eviction bounds. Everything else — the HTTP channel and any
 * unknown/future channel — is classified as 'http', so a non-IM session can
 * never accidentally leak into IM push paths.
 */
export function classifySessionSource(channel: string): SessionSource {
  if (channel === NATIVE_SESSION_CHANNEL) return 'native'
  if (channel === LOCAL_SESSION_CHANNEL) return 'local'
  return (IM_CHANNEL_TYPES as readonly string[]).includes(channel) ? 'im' : 'http'
}

/**
 * Which config field carries a built-in provider's credential identity.
 * Single source of truth for {@link imCredentialId}; types absent here have no
 * form-entered credential (e.g. weixin-ilink's token comes from a QR flow),
 * so they never participate in duplicate-credential checks.
 */
const IM_CREDENTIAL_FIELDS: Partial<Record<ImChannelType, string>> = {
  'wecom-bot': 'botId',
  'feishu-bot': 'appId',
}

/**
 * Credential identity of an instance config — what makes two instances "the
 * same bot". The one implementation behind ImChannelProvider.credentialId for
 * built-in providers AND the renderer's inline duplicate warning, so the
 * per-brand field knowledge exists exactly once. Returns undefined when the
 * type has no form credential or the field is still empty (half-filled form).
 */
export function imCredentialId(
  type: ImChannelType,
  config: Record<string, unknown> | undefined,
): string | undefined {
  const field = IM_CREDENTIAL_FIELDS[type]
  if (!field) return undefined
  const value = String(config?.[field] ?? '').trim()
  return value || undefined
}

/**
 * Persisted configuration for a single IM channel instance.
 * Stored in config.json under imChannels.instances[].
 */
export interface ImChannelInstanceConfig {
  /** Auto-generated UUID for this instance */
  id: string
  /** Provider type — see ImChannelType for the full union */
  type: ImChannelType
  /** Whether this instance is enabled */
  enabled: boolean
  /**
   * The digital human (App) that serves this channel — required for routing.
   * Without `teamId` it is a standalone digital human; with `teamId` it is the
   * bound member of that team (its lead, or any other member).
   */
  appId: string
  /**
   * Optional team binding. Together with `appId` it names ONE member of that
   * team as this chat's front desk: inbound messages run as that member, with
   * team coordination tools and a long-lived 'conversation' epoch, so it can
   * pull in teammates and answer the person itself.
   *
   * The member must run on this machine — a federated member's app is not
   * installed here, so it cannot be driven locally (enforced at dispatch).
   * The binding names a member, not a role: promoting a different lead does not
   * re-point an existing channel.
   */
  teamId?: string
  /** Provider-specific configuration (e.g., botId, secret, wsUrl for WeCom) */
  config: Record<string, unknown>
  /**
   * Whether to enable streaming (thinking process + tool calls) for this instance.
   * When enabled, intermediate progress events are pushed; otherwise only the final
   * reply is sent.
   * Default: false (streaming disabled — current streaming pipeline is unstable;
   * users can opt in per-instance via the UI toggle).
   */
  streaming?: boolean
  /**
   * Whether a reply sent as one message (streaming off) is preceded by a
   * "received, working on it" notice when it has not come within a few
   * seconds. Undefined = on; only an explicit false turns it off. A stream
   * shows the same status in the reply itself, so this does not apply to it.
   */
  processingNotice?: boolean
  /**
   * Reply scope — controls which chat types this instance responds to.
   *   'all'    — respond to both group and direct messages
   *   'group'  — only respond in group chats (secure)
   *   'direct' — only respond to direct messages
   *
   * Runtime default (when undefined): 'all' for backward compatibility.
   * New instances created via UI default to 'group' for security.
   */
  replyScope?: 'all' | 'group' | 'direct'

  /**
   * Master switch for permission control on this channel instance.
   *
   * false/undefined = no restrictions, everyone has full access (personal use default).
   * true            = owners/guestPolicy are enforced.
   *
   * When false, the `owners` and `guestPolicy` fields are stored but ignored at runtime,
   * so toggling the switch off doesn't lose user configuration.
   */
  permissionEnabled?: boolean

  /**
   * Owner user IDs for this channel instance (platform-side user IDs).
   * Owners have unrestricted access to all tools and paths.
   * Only effective when `permissionEnabled` is true.
   *
   * undefined or [] = everyone is a deny-all guest. In this state the
   *                   runtime auto-claims: the first direct-message sender
   *                   is bound as the sole owner (see owner-claim.ts).
   * Non-empty array  = only listed IDs are owners; others are guests.
   *
   * IDs are platform-specific: WeCom userid, Feishu open_id, DingTalk staffId, etc.
   */
  owners?: string[]

  /**
   * Permission policy applied to non-owner (guest) users.
   * Only effective when `permissionEnabled` is true and `owners` is a non-empty array.
   * When undefined, guests have no tool or path access (deny-all default).
   */
  guestPolicy?: GuestPolicy

  /**
   * The guest policy as it was when guest access was last turned off, so
   * turning it back on restores the owner's choices. Never enforced.
   */
  savedGuestPolicy?: GuestPolicy
}

type ImChannelInstanceFields = Omit<ImChannelInstanceConfig, 'id' | 'type' | 'config'>

/**
 * What a person changed on one instance in settings, applied by main onto the
 * stored instance. Main writes fields of its own (the owner a first direct
 * message claims, a WeChat token), so a client never writes back its whole copy.
 *
 * Only the fields present change; `null` removes an optional field. `config`
 * changes key by key, `null` removing a key. `id` and `type` never change.
 */
export type ImChannelInstancePatch = {
  [K in keyof ImChannelInstanceFields]?: undefined extends ImChannelInstanceFields[K]
    ? Exclude<ImChannelInstanceFields[K], undefined> | null
    : ImChannelInstanceFields[K]
} & {
  config?: Record<string, unknown>
}

/** One patch holding both changes; where they touch the same field or config key, `later` wins. */
export function mergeImChannelInstancePatches(
  earlier: ImChannelInstancePatch | null,
  later: ImChannelInstancePatch,
): ImChannelInstancePatch {
  if (!earlier) return later
  const merged: ImChannelInstancePatch = { ...earlier, ...later }
  if (earlier.config || later.config) merged.config = { ...earlier.config, ...later.config }
  return merged
}

// ============================================
// ImChannelProvider (Plugin interface)
// ============================================

/**
 * Field definition for data-driven config form rendering.
 * Used by the settings UI to dynamically build the instance form.
 */
export interface ImChannelConfigFieldDef {
  key: string
  label: string
  type: 'text' | 'password' | 'number' | 'toggle'
  placeholder?: string
  required?: boolean
  /** For toggle fields: the default value when creating a new instance. */
  default?: boolean
}

/**
 * Channel type provider — defines what an IM channel IS.
 *
 * Each provider (WeCom Bot, Feishu Bot, etc.) registers a provider
 * instance with the ImChannelManager. The provider knows how to
 * create connection instances and what config fields it needs.
 *
 * Future: providers can be loaded from plugins.
 */
export interface ImChannelProvider {
  /** Unique type identifier: 'wecom-bot' */
  readonly type: ImChannelType
  /** Human-readable display name: 'WeCom Intelligent Bot' */
  readonly displayName: string
  /** Short description of the channel */
  readonly description: string
  /** Communication direction */
  readonly direction: 'bidirectional' | 'inbound-only'
  /** Config field definitions for the settings UI */
  readonly configFields: ImChannelConfigFieldDef[]
  /** Default config values for new instances */
  readonly defaultConfig: Record<string, unknown>

  /**
   * Config keys that can be applied to a live instance via
   * `ImChannelInstance.updateConfig()` instead of a full stop+recreate.
   * ImChannelManager compares configs with these keys stripped first; if
   * that leaves no difference, it calls `updateConfig()` and leaves the
   * connection (and any other in-instance state — caches, reply windows,
   * etc.) undisturbed. Omit entirely for providers where every config field
   * is connection-relevant (the default, safe behavior).
   */
  readonly hotUpdatableConfigKeys?: string[]

  /**
   * Identity of the credential a config points at — what makes two instances
   * "the same bot". Used to refuse binding one bot to two digital humans, which
   * would split or duplicate its inbound traffic.
   *
   * Only the provider knows which of its fields carries that identity (`botId`,
   * `appId`, an account handle, ...), so generic code must ask rather than guess.
   * Return undefined when the config names no credential yet (a half-filled
   * form). Providers that omit this get the legacy `config.botId` comparison.
   *
   * Built-in providers delegate to {@link imCredentialId} so the renderer's
   * inline duplicate warning reads the same knowledge without a provider
   * instance.
   */
  credentialId?(config: Record<string, unknown>): string | undefined

  /**
   * Create a running instance from persisted config.
   * The instance is NOT started automatically — call start() separately.
   */
  createInstance(instanceId: string, config: Record<string, unknown>): ImChannelInstance

  /**
   * Validate a config object. Returns null if valid, or an error message.
   */
  validateConfig(config: Record<string, unknown>): string | null
}

// ============================================
// ImChannelInstance (Running connection)
// ============================================

/**
 * Fine-grained connection state for an IM channel instance.
 *
 * Richer than the `isConnected()` boolean — lets the UI distinguish an ordinary
 * disconnection from a `standby` state, where the instance has intentionally
 * yielded the connection because the same bot credential is active on another
 * device (protocols such as WeCom grant the slot to the newest connection).
 *
 *   'connecting'   — not up yet since the channel started
 *   'online'       — connected and serving messages
 *   'reconnecting' — was up since the channel started, lost the link, retrying
 *   'standby'      — yielded; another device holds the bot slot
 *   'offline'      — disabled, stopped, or given up until the user acts
 */
export type ImConnectionState = 'connecting' | 'online' | 'reconnecting' | 'standby' | 'offline'

/**
 * How a channel's link is doing, for the settings UI and diagnostics.
 * Reported by instances whose link is kept up by the shared link supervisor.
 */
export interface ImLinkStatus {
  /** Attempts that failed in a row since the link was last up. */
  attempt: number
  /** When the next attempt is due (epoch ms); absent while one is in flight or none is planned. */
  nextRetryAt?: number
  /** What the last failed attempt or dropped link reported, verbatim from the transport. */
  lastError?: string
  /** Whether the link goes through a proxy. */
  viaProxy: boolean
  /** How many times a link that was up dropped since the channel started. */
  drops: number
}

/**
 * A running IM channel connection instance.
 *
 * Each instance owns exactly one connection (e.g., one WebSocket to WeCom).
 * The Manager creates instances from ImChannelInstanceConfig and manages
 * their lifecycle (start/stop/reconnect).
 */
export interface ImChannelInstance {
  /** Unique instance ID (matches ImChannelInstanceConfig.id) */
  readonly instanceId: string
  /** Provider type (e.g., 'wecom-bot') */
  readonly providerType: ImChannelType

  /** Start the connection. */
  start(): void
  /** Stop the connection and clean up resources. Safe to call multiple times. */
  stop(): void
  /** Reconnect with potentially updated config. */
  reconnect(): void
  /** Check if the connection is active and ready. */
  isConnected(): boolean

  /**
   * Apply an updated config in place, without disrupting the live
   * connection. Only ever called by ImChannelManager for keys the provider
   * listed in `ImChannelProvider.hotUpdatableConfigKeys` — providers that
   * declare no such keys never need to implement this.
   */
  updateConfig?(config: Record<string, unknown>): void

  /**
   * Optional fine-grained connection state. Providers that can distinguish a
   * standby (superseded-by-another-device) state implement this; the manager
   * falls back to deriving state from isConnected() when it is absent.
   */
  getConnectionState?(): ImConnectionState

  /** Optional link detail; absent while the instance is not running a link. */
  getLinkStatus?(): ImLinkStatus | undefined

  /**
   * Push a message proactively to a specific chat. `text` may be of any
   * length: a provider whose platform caps one message sends a longer text as
   * ordered parts.
   * @returns true if sent successfully, false otherwise
   */
  pushToChat(chatId: string, text: string, chatType: 'direct' | 'group'): boolean

  /** Safe guidance for the caller immediately after pushToChat returns false. */
  explainPushFailure?(chatId: string, chatType: 'direct' | 'group'): string | undefined

  /**
   * Register a handler for inbound messages.
   * The Manager calls this once after creating the instance.
   */
  onInbound(handler: (msg: InboundMessage, reply: ReplyHandle) => void): void

  /**
   * Optional file-sending capability.
   *
   * Not all channels support file uploads — this is opt-in.
   * Channel adapters implement the platform-specific upload logic internally.
   * Absence means the channel is text-only for outbound.
   */
  fileCapability?: ImFileCapability

  /**
   * Optional identity resolution capability — see {@link ImIdentityCapability}.
   * Opt-in, like fileCapability. Absent when the provider has no such
   * mechanism, or when the current instance config doesn't supply the
   * (separate, member-authorized) credential it requires.
   */
  identityCapability?: ImIdentityCapability
}

// ============================================
// ImFileCapability
// ============================================

/**
 * Branded file reference produced by `FileExportGate.sanction()`.
 *
 * Re-exported here so channel adapters can reference the type without
 * importing from the runtime layer (shared/ must not depend on main/).
 * The runtime's `FileExportGate` is the sole producer of this type.
 */
export interface SanctionedFile {
  /** Brand — prevents ad-hoc construction outside FileExportGate */
  readonly [sanctionedBrand]: true
  /** Absolute real path (symlinks resolved) to the file */
  readonly resolvedPath: string
  /** Display name for the file (basename of resolved path) */
  readonly displayName: string
}

/** @internal Brand symbol for SanctionedFile — not meant for external use */
declare const sanctionedBrand: unique symbol

/**
 * Channel-agnostic file sending interface.
 *
 * Implemented by channel adapters that support outbound file delivery.
 * The adapter handles all platform-specific upload logic (chunked WebSocket
 * upload for WeCom, HTTP multipart for Feishu, etc.).
 *
 * Security: `sendFile` accepts only a `SanctionedFile` (validated by
 * `FileExportGate`) to prevent path-traversal exfiltration.
 */
export interface ImFileCapability {
  /**
   * Upload a sanctioned file and send it to the specified chat.
   *
   * @param chatId - Target platform-side conversation ID
   * @param file - A SanctionedFile produced by FileExportGate.sanction()
   * @param chatType - Conversation type ('direct' | 'group')
   * @returns true if sent successfully, false on recoverable failure
   * @throws An Error whose message the caller relays to the user as is, when
   *   the adapter knows why the file cannot be sent (e.g. it is over the
   *   platform's size limit, or the platform said why it refused it)
   */
  sendFile(
    chatId: string,
    file: SanctionedFile,
    chatType: 'direct' | 'group',
  ): Promise<boolean>
}

// ============================================
// ImIdentityCapability
// ============================================

/**
 * Thrown by {@link ImIdentityCapability.fetchIdentityDirectory} when the
 * platform-side authorization backing it has expired (e.g. WeCom's
 * "message" capability grants expire 7 days after authorization). Callers
 * catch this specifically to surface a "needs re-authorization" state,
 * distinct from a transient network/server failure.
 */
export class ImIdentityAuthExpiredError extends Error {
  constructor(message = 'Identity resolution authorization has expired') {
    super(message)
    this.name = 'ImIdentityAuthExpiredError'
  }
}

/**
 * Channel-agnostic identity resolution.
 *
 * Implemented by channel adapters that can map opaque platform-side chat
 * IDs to human-readable display names via a separately-authorized identity
 * directory. Motivating case: WeCom anonymizes sender IDs for bots created
 * after its April 2026 change, but a member-authorized "message" capability
 * (distinct from the bot's own connection credential) can recover real
 * names for chats that have recently interacted with the bot. Optional —
 * most providers omit this; absence means chat IDs display as-is.
 *
 * The directory is a point-in-time snapshot, not queryable by ID: callers
 * fetch the whole thing and match against the IDs they care about.
 *
 * IMPORTANT — resolution is at chat/session granularity, not member
 * granularity: a returned name identifies WHO a direct chat is with, or
 * WHAT a group is called — never WHO WITHIN a group sent a given message.
 * A group's own chatId can resolve to the group's real name (safe to use
 * anywhere a session/conversation label is shown), but callers MUST NOT
 * apply a resolved name to an individual sender inside that group.
 */
export interface ImIdentityCapability {
  /**
   * Fetch the current identity directory snapshot.
   *
   * Implementations MUST NOT let a rejected promise's message expose the
   * credential this capability was constructed with — callers log rejection
   * reasons verbatim (there is no generic, channel-agnostic way to redact a
   * provider-specific credential shape downstream).
   *
   * @returns Map of platform-side chatId -> human-readable display name.
   * @throws {@link ImIdentityAuthExpiredError} when the underlying grant has expired.
   */
  fetchIdentityDirectory(): Promise<Map<string, string>>
}

// ============================================
// ImChannelAdapter (Legacy compat + push interface)
// ============================================

/**
 * Channel adapter interface for proactive message pushing.
 *
 * This is the minimal interface for pushing messages to IM channels.
 * Used by notify_bot (via ImChannelInstance) for AI-driven notifications.
 * ImChannelInstance extends this interface.
 */
export interface ImChannelAdapter {
  /** Channel identifier matching InboundMessage.channel (e.g., 'wecom-bot') */
  readonly channel: string

  /**
   * Push a message proactively to a specific chat.
   *
   * Unlike replyToChat() (which requires a req_id from an inbound message),
   * this method can send messages at any time without a prior user message
   * in the current request cycle.
   *
   * @param chatId - Platform-side conversation ID
   * @param text - Message content (Markdown format), of any length
   * @param chatType - Conversation type
   * @returns true if sent successfully, false otherwise
   */
  pushToChat(chatId: string, text: string, chatType: 'direct' | 'group'): boolean

  /**
   * Check if the underlying connection is available for sending.
   */
  isConnected(): boolean
}

// ============================================
// ImChannelStatus (Runtime status)
// ============================================

/**
 * Runtime status of a single IM channel instance.
 * Returned by IPC/HTTP status APIs.
 */
export interface ImChannelInstanceStatus {
  /** Instance ID */
  id: string
  /** Provider type */
  type: ImChannelType
  /** One-based position among this provider's configured bots, before any UI filtering. */
  ordinal?: number
  /** Whether enabled in config */
  enabled: boolean
  /** Whether the connection is currently active */
  connected: boolean
  /**
   * Fine-grained connection state. Additive to `connected` (which stays true
   * only for 'online'); consumers unaware of this field keep working off
   * `connected`. Absent only for providers that don't report it — the UI then
   * derives online/offline from `connected`.
   */
  state?: ImConnectionState
  /** Link detail, present for instances that report it. */
  link?: ImLinkStatus
  /** Bound digital human App ID */
  appId: string
  /** Bound digital human App name (resolved at query time) */
  appName?: string
  /**
   * Human-readable reason the instance is not connected, when known
   * (e.g. invalid/undecodable config). Provider-agnostic: set from the
   * manager's validation/creation failure path, never brand-specific.
   * Absent when connected or when no specific reason is available.
   */
  reason?: string

  /**
   * Identity-resolution status. Present only when the running instance
   * exposes {@link ImIdentityCapability} (i.e. its provider supports name
   * resolution AND the member-authorized credential it requires has been
   * supplied) — absent otherwise, including when the capability exists in
   * principle but no credential was configured. Channel-agnostic: the
   * manager populates this purely from the capability's own tracked state,
   * without branching on provider type.
   *
   *   'pending'  — capability configured, no resolution attempt has completed yet
   *   'ok'       — last attempt succeeded
   *   'expired'  — last attempt failed with an auth-expired error (needs re-authorization)
   *   'error'    — last attempt failed for another reason (network, malformed response, ...)
   */
  identityResolution?: {
    status: 'pending' | 'ok' | 'expired' | 'error'
    /** Epoch ms of the last resolution attempt, if any. */
    lastCheckedAt?: number
  }
}

// ============================================
// ImSessionRecord
// ============================================

/**
 * Persistent record of a known IM session.
 *
 * Created automatically when a user first messages the bot in a chat.
 * The `proactive` flag is toggled per contact in the digital human
 * detail page (AppNotifyChannelsSection).
 */
export interface ImSessionRecord {
  /** Persistent context incarnation; reset or recipient changes invalidate delayed work. */
  contextId?: string
  /** Archive address; independent of the external delivery channel. */
  teamContext?: { teamId: string; epochId: string }
  /** Associated digital human (App) ID */
  appId: string
  /** Channel type identifier: 'wecom-bot' | 'feishu-bot' | 'dingtalk-bot' | 'http' | ... */
  channel: string
  /**
   * Session origin. Determines whether the session can be proactively pushed
   * to (only 'im' sessions have a live channel adapter). Set at registration
   * time via {@link classifySessionSource}; legacy records without this field
   * are backfilled to 'im' on load (all pre-existing sessions were IM).
   */
  source: SessionSource
  /** IM channel instance ID that owns this session (for adapter lookup on push) */
  instanceId: string
  /** Platform-side conversation ID */
  chatId: string
  /** Conversation type */
  chatType: 'direct' | 'group'
  /**
   * Direct chats: the person on the other side, by the platform user ID an
   * owner list holds. Some platforms give a direct chat an ID of its own, so
   * `chatId` cannot stand in for it there. Absent until they next write.
   */
  contactId?: string
  /** Human-readable name for UI display (set once on first registration, never overwritten) */
  displayName: string
  /** User-assigned custom name — highest display priority */
  customName?: string
  /**
   * Real name recovered via a channel's optional identity-resolution
   * capability (see {@link ImIdentityCapability}), for channels whose
   * `chatId`/sender IDs are otherwise opaque. Display priority sits between
   * customName and displayName — see the UI's name-resolution chain.
   * Unlike displayName, this IS overwritten as fresher lookups succeed.
   */
  resolvedName?: string
  /**
   * The owner's own Halo chats (`'native'`/`'local'` sources) only: the title
   * the conversation takes once from the owner's first message that names
   * something, by the rule a space conversation uses (`shared/conversation-title`).
   * Messages from other conversations and later messages change only
   * {@link lastMessage}; `customName` still comes first. Empty while untitled;
   * absent until a message is registered after the chat is created or cleared,
   * which is how a chat kept from before titles is told apart and keeps the
   * preview it was listed under.
   */
  title?: string
  /** Most recent message sender name */
  lastSender?: string
  /** Most recent message preview (truncated to 50 chars) */
  lastMessage?: string
  /**
   * Total number of messages exchanged in this session. Incremented on every
   * {@link ImSessionRegistry.register} call (one per inbound turn); absent on
   * records persisted before this field existed (treat as unknown, not zero).
   * Lets conversation-list UIs show an activity count without loading the
   * full JSONL transcript.
   */
  messageCount?: number
  /**
   * When true, the run's final assistant text response is auto-pushed to
   * this contact at run completion (apps/runtime/im-auto-sync.ts). The AI
   * is informed of this state via the auto-sync awareness fragment so it
   * does not duplicate via notify_bot.
   */
  proactive: boolean
  /**
   * Other digital humans the user added this chat to as a push target, from
   * their own settings — so they can push here through this session's bot
   * without the chat ever messaging them. Each carries its own auto-sync
   * choice; replies still go to the digital human the bot answers for. Never
   * lists the session's own app. IM sessions only.
   */
  pushLinks?: ImPushLink[]
  /** Last activity timestamp (epoch ms) */
  lastActiveAt: number

  // ── Native local-session fork metadata (source === 'local' only) ──

  /**
   * When this local session was forked from another session ("continue in
   * client"), the source conversationId it was branched from. Purely
   * informational for the UI; absent for freshly-created local sessions.
   */
  forkOrigin?: string

  /**
   * A source SDK sessionId to resume-and-fork from on this session's FIRST
   * message. Set when the session is forked from an IM/other session so the
   * new client session inherits the full model context without sharing the
   * source's session id (SDK `resume` + `forkSession: true`). Cleared once the
   * first message captures the new forked session id. Absent thereafter.
   */
  pendingResumeSessionId?: string
}

/** A digital human that may push to a chat another digital human's bot knows (see {@link ImSessionRecord.pushLinks}). */
export interface ImPushLink {
  appId: string
  /** Push the digital human's final reply here after each successful run, like {@link ImSessionRecord.proactive} */
  autoSync: boolean
}

/**
 * Session display name priority: user's own rename beats everything;
 * auto-resolved real name (see main/apps/runtime/im-channels/identity-resolve.ts)
 * beats the first-registration snapshot; the raw chatId is the last resort.
 * Single source of truth for this chain — main process (notify_bot contact
 * directory, auto-sync prompt fragment) and renderer (session lists) both
 * import this instead of re-deriving it.
 */
export function getImSessionDisplayName(session: ImSessionRecord): string {
  return session.customName || session.resolvedName || session.displayName || session.chatId
}
