/**
 * apps/runtime/im-channels -- WeCom Bot Provider (SDK-backed)
 *
 * ImChannelProvider implementation for WeCom Intelligent Bot (企业微信智能机器人).
 *
 * This is a thin adapter on top of `@wecom/aibot-node-sdk`. The SDK owns:
 *   - WebSocket connect / heartbeat / auth (its own reconnect is switched
 *     off: every redial is a new client from the link supervisor, so it takes
 *     the current route and is bounded by an attempt deadline)
 *   - Reply queueing per req_id with ack-waiting
 *   - Non-blocking back-pressure for stream frames
 *   - Chunked media upload (init → chunk → finish)
 *   - Encrypted file download with AES-256-CBC decrypt
 *
 * This file owns:
 *   - InboundMessage construction (translates SDK events to the normalized
 *     contract consumed by dispatch-inbound)
 *   - 24h reply-window tracking (caches the inbound WsFrame per chatId so
 *     we can call replyMedia / replyStream long after the original event)
 *   - Pending-push queue across brief WS bounces
 *   - StreamingTransport implementation backing WecomStreamSession
 *   - Provider/Instance lifecycle that plugs into ImChannelManager
 *
 * Long-task support is delegated to WecomStreamSession: when a stream is
 * about to hit the WeCom 10-minute single-stream cutoff, it proactively
 * finishes and switches to discrete proactive pushes via the queue.
 *
 * Protocol time limits (per official docs):
 *   - Reply window: 24 hours after inbound callback
 *   - Stream message: 10 minutes from first packet to finish=true
 *   - Media URL: 5 minutes (download window for image/file/video)
 *
 * Logging conventions: every event is emitted via the same key=value
 * `event=<name> field=value ...` shape historically used by this module.
 * SDK-internal logs are routed through the SDK's `logger` option and tagged
 * with `event=sdk` so they remain grep-distinguishable from our own events.
 */

import AiBot, {
  type WsFrame,
  type WsFrameHeaders,
  type BaseMessage,
  type TextMessage,
  type ImageMessage,
  type FileMessage,
  type VideoMessage,
  type MixedMessage,
  type Logger as SdkLogger,
} from '@wecom/aibot-node-sdk'
import { readFile, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join, basename, extname } from 'path'
import {
  imCredentialId,
  type ImChannelProvider,
  type ImChannelInstance,
  type ImFileCapability,
  type ImIdentityCapability,
  type ImChannelConfigFieldDef,
  type ImChannelType,
  type ImConnectionState,
  type ImLinkStatus,
} from '../../../../shared/types/im-channel'
import type {
  InboundMessage,
  InboundAttachment,
  ReplyHandle,
  StreamingHandle,
  ProgressEvent,
} from '../../../../shared/types/inbound-message'
import type { ImageAttachment } from '../../../../shared/types/image-attachment'
import { detectImageMediaType } from '../../../../shared/image-media-type'
import { inboundImage } from './inbound-image'
import {
  WECOM_MESSAGE_LIMIT,
  WecomStreamSession,
  type StreamingTransport,
  type StreamLogger,
  type StreamLogLevel,
} from './wecom-stream-session'
import { ensureUtf8 } from './wecom-content-utf8'
import { sendAsMessages } from './message-parts'
import { ConnectionArbiter } from './connection-arbiter'
import { stageMediaFile, pruneMediaTempDir } from './media-temp-files'
import { notifyAppEvent } from '../../../services/notification.service'
import { DIRECT_ROUTE, openLinkRoute, type LinkRoute } from './link-route'
import { CredentialRejectionBudget, LinkSupervisor } from './link-supervisor'
import { fetchWecomIdentityDirectory } from './wecom-identity-resolve'
import { downloadWecomMedia } from './wecom-media-download'

// ============================================
// Constants
// ============================================

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'
/** 24h reply window per official docs ("收到消息回调后，24小时内可以往该会话回复消息"). */
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000
/** Max wait for WS re-auth before dropping a queued push. */
const PUSH_QUEUE_WAIT_MS = 2 * 60 * 1000
/** Interval for periodic health-snapshot log lines. */
const HEALTH_SNAPSHOT_INTERVAL_MS = 5 * 60_000
/** Cleanup cadence for the inbound-frame cache (24h-expired entries). */
const REQ_ID_CLEANUP_INTERVAL_MS = 5 * 60_000
/**
 * A standby probe that stays authenticated for this long is treated as
 * recovered — the competing device has gone and we reclaim the slot for good.
 * Short enough that recovery is quick; long enough to outlast an active
 * device's own reconnect backoff (so a probe against a live competitor is
 * kicked well before this elapses).
 */
const STANDBY_CONFIRM_MS = 60_000
/** Dial to authenticated; a healthy handshake takes about a second. */
const ATTEMPT_TIMEOUT_MS = 25_000
/** How the SDK words the platform refusing the bot's credentials. */
const AUTH_REJECTED_PREFIX = 'Authentication failed'
/** Local temp directory for downloaded WeCom media. */
const TEMP_DIR = join(tmpdir(), 'halo-wecom')
/** Image file extensions that map to WeCom 'image' media type. */
const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp',
])

const MIB = 1024 * 1024

/**
 * WeCom's upload limit for each media type this channel sends.
 *
 * The platform refuses a larger upload only after all of it has been sent.
 * These are read as binary megabytes, the larger reading, so no file the
 * platform accepts is refused here; its own rejection, now passed on, covers
 * any gap.
 */
const UPLOAD_LIMIT_BYTES = {
  image: 10 * MIB,
  file: 20 * MIB,
} as const

/** An image too big to send as one still fits as a file attachment. */
function mediaTypeFor(ext: string, bytes: number): keyof typeof UPLOAD_LIMIT_BYTES {
  return IMAGE_EXTENSIONS.has(ext) && bytes <= UPLOAD_LIMIT_BYTES.image ? 'image' : 'file'
}

/**
 * A readable reason from whatever a send rejected with. A failed ack rejects
 * with the platform's raw frame rather than an Error, which String() turned
 * into "[object Object]" and lost its errcode and errmsg.
 */
function describeSendFailure(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object') {
    const { errcode, errmsg } = err as { errcode?: unknown; errmsg?: unknown }
    if (errcode !== undefined) {
      return errmsg ? `errcode ${String(errcode)}: ${String(errmsg)}` : `errcode ${String(errcode)}`
    }
    try {
      return JSON.stringify(err)
    } catch {
      // Not serializable; fall through.
    }
  }
  return String(err)
}

// ============================================
// Structured Logging
// ============================================

type LogLevel = 'info' | 'warn' | 'error'
type LogFields = Record<string, string | number | boolean | null | undefined>

function formatVal(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') {
    if (/[\s=]/.test(v)) return `"${v.replace(/"/g, '\\"')}"`
    return v
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return String(v)
}

function logEvent(
  instanceId: string,
  level: LogLevel,
  event: string,
  fields: LogFields = {},
): void {
  const parts: string[] = [`[WecomBot:${instanceId}]`, `event=${event}`]
  for (const key of Object.keys(fields)) {
    const val = fields[key]
    if (val === undefined) continue
    parts.push(`${key}=${formatVal(val)}`)
  }
  const line = parts.join(' ')
  // eslint-disable-next-line no-console -- structured logger by design
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

let traceIdCounter = 0
function generateTraceId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(++traceIdCounter).toString(36)}`
}

// ============================================
// Public temp-file cleanup
// ============================================

/**
 * Remove stale WeCom media temp files older than 24 hours.
 *
 * Called once at startup by the im-channels layer. Files are only needed
 * for the duration of a single agent execution, so anything older than 24h
 * is safe to remove.
 */
export function cleanupWecomTempFiles(): void {
  const cleaned = pruneMediaTempDir(TEMP_DIR, 24 * 60 * 60 * 1000)
  if (cleaned > 0) {
    logEvent('_startup', 'info', 'temp_files_cleaned', {
      cleaned,
      dir: TEMP_DIR,
    })
  }
}

// ============================================
// Provider
// ============================================

interface WecomBotProviderConfig {
  botId: string
  secret: string
  wsUrl?: string
  /**
   * Whether GROUP replies should carry WeCom's quote-reply bubble.
   *
   * WeCom renders a quote bubble whenever a reply is sent via aibot_respond_msg
   * (passive reply carrying the inbound req_id) or aibot_reply_stream. Setting
   * this to false routes GROUP replies through aibot_send_msg (proactive push)
   * which carries no req_id and therefore renders as plain text. Direct
   * messages always keep the quote bubble regardless of this setting.
   *
   * Default: true (preserves the legacy quote-bubble behavior).
   */
  quoteReply?: boolean

  /**
   * Optional streamableHTTP URL (including its apikey query parameter) for
   * WeCom's "message" permission capability, copied by the member from the
   * WeCom client (Workspace -> Intelligent Bot -> Permissions -> Message ->
   * Authorize). Separate credential from botId/secret: it grants
   * message_aibot_sessions_list, used here purely to recover real names for
   * bots whose sender IDs WeCom otherwise delivers as opaque encrypted
   * strings (bots created after WeCom's April 2026 anonymization change).
   *
   * The grant expires 7 days after authorization and must be re-pasted;
   * absence simply means chat IDs display as-is (feature is fully optional).
   */
  nameResolveUrl?: string
}

export class WecomBotProvider implements ImChannelProvider {
  readonly type: ImChannelType = 'wecom-bot'
  readonly displayName = 'WeCom Intelligent Bot'
  readonly description = 'Bidirectional messaging via WeCom AI Bot WebSocket'
  readonly direction = 'bidirectional' as const

  readonly configFields: ImChannelConfigFieldDef[] = [
    { key: 'botId', label: 'Bot ID', type: 'text', placeholder: 'aib-xxx', required: true },
    { key: 'secret', label: 'Secret', type: 'password', required: true },
    { key: 'wsUrl', label: 'WebSocket URL', type: 'text', placeholder: 'wss://openws.work.weixin.qq.com' },
    { key: 'quoteReply', label: 'Quote Reply', type: 'toggle', default: true },
    { key: 'nameResolveUrl', label: 'Name Resolution URL', type: 'password', placeholder: 'https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=...' },
  ]

  readonly defaultConfig: Record<string, unknown> = {
    botId: '',
    secret: '',
    wsUrl: '',
    quoteReply: true,
    nameResolveUrl: '',
  }

  /**
   * Purely a credential for a separate, independently-authorized capability
   * (see identityCapability below) — it carries no bearing on the bot's own
   * WebSocket connection. Applying it via updateConfig() instead of a full
   * stop+recreate avoids resetting the frameCache that backs WeCom's 24h
   * reply window (an instance field, wiped by any recreate) every time a
   * 7-day-expiring credential gets re-pasted.
   */
  readonly hotUpdatableConfigKeys = ['nameResolveUrl']

  /** Two enabled instances sharing a Bot ID would duplicate inbound traffic. */
  credentialId(config: Record<string, unknown>): string | undefined {
    return imCredentialId(this.type, config)
  }

  createInstance(instanceId: string, config: Record<string, unknown>): ImChannelInstance {
    return new WecomBotInstance(instanceId, config as unknown as WecomBotProviderConfig)
  }

  validateConfig(config: Record<string, unknown>): string | null {
    if (!config.botId || typeof config.botId !== 'string') return 'Bot ID is required'
    if (!config.secret || typeof config.secret !== 'string') return 'Secret is required'
    return null
  }
}

// ============================================
// Instance
// ============================================

/** Cached inbound frame headers keyed by chatId, with arrival timestamp. */
interface FrameCacheEntry {
  /** Stored frame is enough to satisfy the SDK's WsFrameHeaders requirement. */
  frame: WsFrameHeaders
  ts: number
}

/** A queued push waiting for the WS to re-authenticate. */
interface PendingPush {
  chatId: string
  text: string
  chatType: 'direct' | 'group'
  enqueuedAt: number
  sourceTag: string
  trace: string | undefined
  resolve: (sent: boolean) => void
}

class WecomBotInstance implements ImChannelInstance {
  readonly instanceId: string
  readonly providerType: ImChannelType = 'wecom-bot'

  private config: WecomBotProviderConfig
  private wsClient: InstanceType<typeof AiBot.WSClient> | null = null
  private active = false
  private authenticated = false
  private inboundHandler:
    | ((msg: InboundMessage, reply: ReplyHandle) => void)
    | null = null

  /** Cached inbound frames per chat for 24h reply window. */
  private frameCache = new Map<string, FrameCacheEntry>()
  /** Stream sessions in flight — for cleanup on WS close. */
  private activeStreamSessions = new Set<WecomStreamSession>()
  /** Pushes deferred while WS is unauthenticated; flushed on next auth. */
  private pendingPushes: PendingPush[] = []
  /** Timer handles for cleanup on stop(). */
  private cacheCleanupTimer: ReturnType<typeof setInterval> | null = null
  private healthSnapshotTimer: ReturnType<typeof setInterval> | null = null

  // ── Multi-device slot arbitration ──────────────────────────────
  // WeCom grants the bot slot to the newest connection. When the same
  // credential runs on two machines they repeatedly kick each other; the
  // arbiter decides when to stop defending and yield to a standby state.
  /** Defend-vs-yield decision logic (pure; no timers/IO). */
  private readonly arbiter = new ConnectionArbiter()
  /** 'active' = defend the slot; 'yielding' = conceded, probing periodically. */
  private connMode: 'active' | 'yielding' = 'active'
  /** The SDK client whose events we currently honor (guards stale-client events). */
  private currentClient: InstanceType<typeof AiBot.WSClient> | null = null
  /** Pending probe-confirm timer (probe survived long enough → recovered). */
  private confirmTimer: ReturnType<typeof setTimeout> | null = null
  /** Whether the standby desktop notification has fired for the current episode. */
  private standbyNotified = false

  // ── Link supervision ───────────────────────────────────────────
  /**
   * Owns every redial: network losses on its own backoff, slot arbitration on
   * the arbiter's delays (passed in through redialIn).
   */
  private readonly link: LinkSupervisor
  /** Route of the current client; closed with it. */
  private route: LinkRoute = DIRECT_ROUTE
  /** Bumped by every dial and teardown, so a dial still resolving its route can tell it was replaced. */
  private dialGeneration = 0
  /** What the current client's transport last reported going wrong. */
  private clientError: string | undefined
  /** Whether the platform rejected the current client's credentials. */
  private clientAuthRejected = false
  /**
   * Rejected authentications since the start, the last authenticated session
   * or the user's reconnect, across clients; network failures in between
   * neither count nor reset it. Retrying credentials the platform keeps
   * refusing would only hide the problem.
   */
  private readonly authRejections = new CredentialRejectionBudget()
  /** Counters surfaced in the periodic health snapshot. */
  private counters = {
    totalInbound: 0,
    totalReply: 0,
    totalPush: 0,
    totalStreamPackets: 0,
    totalError: 0,
    totalDispatched: 0,
  }
  /** Timestamp instance was started, for uptime in snapshots. */
  private startedAt = 0

  constructor(instanceId: string, config: WecomBotProviderConfig) {
    this.instanceId = instanceId
    this.config = config
    this.identityCapability = this.buildIdentityCapability(config)
    this.link = new LinkSupervisor({
      log: (level, event, fields) => logEvent(this.instanceId, level, event, fields),
      dial: () => this.openClient(),
      isUp: () => this.wsClient?.isConnected === true,
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
    })
  }

  // ── ImChannelInstance interface ────────────────────────────────

  onInbound(handler: (msg: InboundMessage, reply: ReplyHandle) => void): void {
    this.inboundHandler = handler
  }

  /**
   * Apply a hot-updatable config change (currently: nameResolveUrl only —
   * see WecomBotProvider.hotUpdatableConfigKeys) without touching the WS
   * connection. ImChannelManager only calls this when it has already
   * determined every OTHER field is unchanged.
   */
  updateConfig(config: Record<string, unknown>): void {
    const next = config as unknown as WecomBotProviderConfig
    this.config = next
    this.identityCapability = this.buildIdentityCapability(next)
  }

  private buildIdentityCapability(config: WecomBotProviderConfig): ImIdentityCapability | undefined {
    return config.nameResolveUrl
      ? { fetchIdentityDirectory: () => fetchWecomIdentityDirectory(config.nameResolveUrl!) }
      : undefined
  }

  start(): void {
    this.active = true
    this.startedAt = Date.now()
    this.connMode = 'active'
    this.standbyNotified = false
    this.arbiter.reset()
    this.authRejections.reset()
    if (!this.config.botId || !this.config.secret) {
      logEvent(this.instanceId, 'warn', 'start_skip', {
        reason: 'missing botId or secret',
      })
      return
    }
    this.link.start()
    this.cacheCleanupTimer = setInterval(
      () => this.cleanupExpiredFrames(),
      REQ_ID_CLEANUP_INTERVAL_MS,
    )
    this.healthSnapshotTimer = setInterval(
      () => this.emitHealthSnapshot('periodic'),
      HEALTH_SNAPSHOT_INTERVAL_MS,
    )
    logEvent(this.instanceId, 'info', 'instance_start', {
      botIdPrefix: this.config.botId.slice(0, 8),
      wsUrl: this.config.wsUrl || DEFAULT_WS_URL,
    })
  }

  stop(): void {
    this.active = false
    this.authenticated = false
    this.connMode = 'active'
    this.standbyNotified = false
    this.arbiter.reset()
    this.link.stop()
    this.cancelProbeConfirm()
    this.emitHealthSnapshot('stop')
    if (this.cacheCleanupTimer) {
      clearInterval(this.cacheCleanupTimer)
      this.cacheCleanupTimer = null
    }
    if (this.healthSnapshotTimer) {
      clearInterval(this.healthSnapshotTimer)
      this.healthSnapshotTimer = null
    }
    if (this.pendingPushes.length > 0) {
      logEvent(this.instanceId, 'warn', 'push_queue_drop_on_stop', {
        count: this.pendingPushes.length,
      })
      const drained = this.pendingPushes.splice(0)
      for (const entry of drained) entry.resolve(false)
    }
    this.activeStreamSessions.forEach((s) => s.dispose())
    this.activeStreamSessions.clear()
    this.teardownClient()
    this.inboundHandler = null
    this.frameCache.clear()
    logEvent(this.instanceId, 'info', 'instance_stop', {})
  }

  /**
   * Reconnect with current config. Also serves as the manual "use on this
   * device" takeover: it forcibly exits standby and reclaims the bot slot
   * (WeCom hands the slot to this newest connection, and the other device then
   * detects the supersede storm and yields in turn). Resetting the arbiter here
   * means an explicit user action always wins over the automatic backoff, and
   * it also lifts a halt after rejected credentials.
   */
  reconnect(): void {
    if (!this.active) return
    this.connMode = 'active'
    this.standbyNotified = false
    this.arbiter.reset()
    this.cancelProbeConfirm()
    this.authRejections.reset()
    if (this.config.botId && this.config.secret) {
      this.link.redialNow('manual reconnect')
    } else {
      this.teardownClient()
    }
  }

  isConnected(): boolean {
    return this.wsClient?.isConnected === true && this.authenticated
  }

  /**
   * Fine-grained connection state for the settings UI. 'standby' means we have
   * intentionally yielded the bot slot to another device and are probing to
   * reclaim it when that device goes away.
   */
  getConnectionState(): ImConnectionState {
    if (!this.active || !this.link.isRunning()) return 'offline'
    if (this.authenticated && this.wsClient?.isConnected === true) return 'online'
    if (this.link.isHalted()) return 'offline'
    if (this.connMode === 'yielding') return 'standby'
    return this.link.wasEverOnline() ? 'reconnecting' : 'connecting'
  }

  getLinkStatus(): ImLinkStatus | undefined {
    return this.active && this.link.isRunning() ? this.link.status() : undefined
  }

  /**
   * Synchronous push via SDK aibot_send_msg. The SDK returns a Promise that
   * resolves on ack, but the ImChannelInstance contract is `boolean` — we
   * fire-and-forget and report whether the WS was ready to accept the send.
   * Errors after the synchronous return are logged but do not retroactively
   * change the return value. Text longer than one message goes out as ordered
   * parts, each sent once the previous one is acked.
   */
  pushToChat(
    chatId: string,
    text: string,
    chatType: 'direct' | 'group',
    trace?: string,
  ): boolean {
    if (!this.wsClient || !this.authenticated) {
      logEvent(this.instanceId, 'warn', 'push_unavailable', {
        trace,
        chatId,
        chatType,
        authenticated: this.authenticated,
        cat: 'network',
      })
      return false
    }

    void sendAsMessages(ensureUtf8(text), WECOM_MESSAGE_LIMIT, (part) =>
      this.pushToChatAwaited(chatId, part, chatType, trace),
    { chat: this.chatKey(chatId) })
    return true
  }

  /** A chat as this bot's sends name it, so parts of two replies never interleave. */
  private chatKey(chatId: string): string {
    return `${this.providerType}:${this.instanceId}:${chatId}`
  }

  /**
   * File send capability. The runtime supplies a SanctionedFile produced by
   * FileExportGate, guaranteeing a safe resolved path.
   */
  readonly fileCapability: ImFileCapability = {
    sendFile: (chatId, file, chatType) =>
      this.sendFileToChat(chatId, file.resolvedPath, chatType, file.displayName),
  }

  /**
   * Identity resolution capability — only present when the member has
   * supplied a nameResolveUrl. Conditional (unlike fileCapability, which
   * every instance supports): its absence is how callers know there is
   * nothing to try, with zero cost, rather than attempting a call that
   * would only fail for lack of a credential. Not readonly: updateConfig()
   * rebuilds it when the credential changes. Assigned in the constructor
   * body (not as a field initializer) because field initializers run before
   * the constructor body sets `this.config`.
   */
  identityCapability: ImIdentityCapability | undefined

  // ── SDK client lifecycle ──────────────────────────────────────

  /**
   * Open a fresh client in place of whatever client exists. Only the link
   * supervisor calls this, so every attempt runs under its deadline.
   *
   * Kicked off without awaiting because the caller is synchronous; the route
   * lookup it waits on is a local Chromium call, and the dial generation tells
   * it when a teardown or a newer dial landed in the meantime.
   */
  private openClient(): void {
    this.teardownClient()
    const generation = this.dialGeneration
    if (this.connMode === 'yielding') {
      logEvent(this.instanceId, 'info', 'standby_probe_start', {})
    }
    void this.openClientOnRoute(generation).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      logEvent(this.instanceId, 'error', 'ws_open_threw', { cat: 'internal', err: message })
      if (generation === this.dialGeneration) this.link.lost(`could not open the connection: ${message}`)
    })
  }

  private async openClientOnRoute(generation: number): Promise<void> {
    const wsUrl = this.config.wsUrl || DEFAULT_WS_URL

    // The SDK reads neither Halo's proxy setting nor the system one, so the
    // route is resolved here — per attempt, so a settings change reaches the
    // next one — and handed to it as an agent.
    let route: LinkRoute
    try {
      route = await openLinkRoute(wsUrl.replace(/^ws/, 'http'))
    } catch (err) {
      route = DIRECT_ROUTE
      logEvent(this.instanceId, 'warn', 'proxy_resolve_failed', {
        cat: 'network',
        err: err instanceof Error ? err.message : String(err),
      })
    }
    if (!this.active || generation !== this.dialGeneration) {
      route.close()
      logEvent(this.instanceId, 'info', 'ws_open_abandoned', { reason: this.active ? 'replaced' : 'stopped' })
      return
    }
    this.route = route
    this.link.noteRoute(route.viaProxy)
    if (route.viaProxy) {
      logEvent(this.instanceId, 'info', 'proxy_applied', { wsUrl })
    }

    const sdkLogger = this.makeSdkLogger()
    const client = new AiBot.WSClient({
      botId: this.config.botId,
      secret: this.config.secret,
      wsUrl,
      // Redialling is the link supervisor's: each attempt is a new client on
      // the current route. Zero keeps the SDK from redialling behind its back.
      maxReconnectAttempts: 0,
      maxAuthFailureAttempts: 0,
      heartbeatInterval: 30_000,
      logger: sdkLogger,
      ...(route.agent ? { wsOptions: { agent: route.agent } } : {}),
    })

    // Ignore events from a replaced client object; the old client may still
    // emit late events that must not mutate our state.
    const isCurrent = (): boolean => this.currentClient === client

    client.on('connected', () => {
      if (!isCurrent()) return
      logEvent(this.instanceId, 'info', 'ws_open', { wsUrl })
    })
    client.on('authenticated', () => {
      if (!isCurrent()) return
      this.authenticated = true
      this.authRejections.reset()
      this.arbiter.resetReconnectBackoff()
      this.link.connected()
      logEvent(this.instanceId, 'info', 'subscribe_ok', {})
      if (this.connMode === 'yielding') {
        // This authenticated session is a standby probe. If it survives the
        // confirm window without being superseded, the competing device is
        // gone and we fully recover.
        this.startProbeConfirm()
      } else {
        this.flushPendingPushes()
      }
    })
    client.on('disconnected', (reason: string) => {
      if (!isCurrent()) return
      const wasAuthenticated = this.authenticated
      const detail = this.clientError ?? reason
      const authRejected = this.clientAuthRejected
      logEvent(this.instanceId, 'warn', 'ws_close', {
        reason,
        wasAuthenticated,
        activeStreams: this.activeStreamSessions.size,
        cat: 'network',
      })
      // Mark all in-flight stream sessions broken so finish() falls back to push.
      this.activeStreamSessions.forEach((s) =>
        s.markStreamBroken(`ws disconnected: ${reason}`),
      )
      // Synchronously, inside the SDK's close handling: once the client is
      // torn down the SDK cannot schedule a reconnect of its own after this.
      this.teardownClient()
      if (authRejected) {
        if (this.authRejections.record()) {
          this.link.halt(`WeCom rejected the bot credentials: ${detail}`)
          return
        }
        this.link.lost(detail)
        return
      }
      // A standby probe that drops mid-confirm has NOT survived the window —
      // without this, the confirm timer would still fire and recoverToActive()
      // would flush pending pushes into a dead connection (all dropped).
      if (this.connMode === 'yielding' && this.confirmTimer) {
        this.cancelProbeConfirm()
        this.scheduleProbe('standby probe dropped', false)
        return
      }
      this.link.lost(detail)
    })
    client.on('error', (err: Error) => {
      if (!isCurrent()) return
      this.counters.totalError++
      this.clientError = err.message
      if (err.message.startsWith(AUTH_REJECTED_PREFIX)) this.clientAuthRejected = true
      logEvent(this.instanceId, 'error', 'ws_error', {
        cat: 'network',
        err: err.message,
      })
    })

    // Inbound routing — one handler per message type, each translates to the
    // normalized InboundMessage contract.
    client.on('message.text', (data) => { if (isCurrent()) this.handleInbound(data, 'text') })
    client.on('message.image', (data) => { if (isCurrent()) this.handleInbound(data, 'image') })
    client.on('message.mixed', (data) => { if (isCurrent()) this.handleInbound(data, 'mixed') })
    client.on('message.voice', (data) => { if (isCurrent()) this.handleInbound(data, 'voice') })
    client.on('message.file', (data) => { if (isCurrent()) this.handleInbound(data, 'file') })
    client.on('message.video', (data) => { if (isCurrent()) this.handleInbound(data, 'video') })

    client.on('event.disconnected_event', () => {
      if (!isCurrent()) return
      // Server kicked us off because a newer connection took the bot slot
      // (the same bot credential is live on another device). The SDK marks
      // isManualClose and won't auto-reconnect — we own the recovery policy.
      this.activeStreamSessions.forEach((s) =>
        s.markStreamBroken('disconnected_event: superseded'),
      )
      this.handleSuperseded()
    })

    this.wsClient = client
    this.currentClient = client
    client.connect()
  }

  /**
   * Decide how to react to a supersede ("a newer connection took the slot").
   * The kicked connection is dead either way, so it is torn down at once.
   *
   *   yielding mode  — the superseded connection was a standby probe, so the
   *                    competing device is still present: give up the probe and
   *                    schedule the next one (backoff grows).
   *   active mode    — ask the arbiter: a lone supersede means the competitor
   *                    may already be gone, so reclaim with backoff; repeated
   *                    supersedes within the window mean a live competitor, so
   *                    yield to standby and stop the ping-pong.
   */
  private handleSuperseded(): void {
    if (!this.active) return

    if (this.connMode === 'yielding') {
      logEvent(this.instanceId, 'info', 'standby_probe_superseded', {
        reason: 'competing device still holds the slot',
        cat: 'protocol',
      })
      this.cancelProbeConfirm()
      this.teardownClient()
      this.scheduleProbe('standby probe taken over', false)
      return
    }

    const now = Date.now()
    const decision = this.arbiter.recordSupersede(now)
    logEvent(this.instanceId, 'warn', 'disconnected_event', {
      reason: 'new connection took bot slot',
      decision,
      supersedes: this.arbiter.supersedeCount(now),
      cat: 'protocol',
    })
    this.teardownClient()
    if (decision === 'yield') {
      this.enterStandby()
    } else {
      const delay = this.arbiter.nextReconnectDelay()
      logEvent(this.instanceId, 'info', 'reconnect_backoff', { delayMs: delay })
      this.link.redialIn(delay, 'a newer connection took the bot slot')
    }
  }

  // ── Standby / slot arbitration ─────────────────────────────────

  /** Yield the bot slot to another device and begin periodic probing. */
  private enterStandby(): void {
    this.connMode = 'yielding'
    this.cancelProbeConfirm()
    this.teardownClient()
    this.arbiter.resetProbeBackoff()
    logEvent(this.instanceId, 'warn', 'standby_enter', {
      reason: 'superseded repeatedly by another device',
      cat: 'protocol',
    })
    this.notifyStandbyOnce()
    this.scheduleProbe('standby: another device holds the bot', true)
  }

  /**
   * Schedule the next standby probe (jittered exponential backoff). The
   * supervisor runs it; a probe that is taken over again is expected, not a drop.
   */
  private scheduleProbe(reason: string, interrupted: boolean): void {
    const delay = this.arbiter.nextProbeDelay()
    logEvent(this.instanceId, 'info', 'standby_probe_scheduled', { delayMs: delay })
    this.link.redialIn(delay, reason, interrupted)
  }

  /** A standby probe authenticated — wait to see if it survives (competitor gone). */
  private startProbeConfirm(): void {
    this.cancelProbeConfirm()
    logEvent(this.instanceId, 'info', 'standby_probe_connected', {
      confirmMs: STANDBY_CONFIRM_MS,
    })
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null
      if (!this.active || this.connMode !== 'yielding') return
      this.recoverToActive()
    }, STANDBY_CONFIRM_MS)
  }

  /** Standby probe survived — reclaim the slot and resume normal operation. */
  private recoverToActive(): void {
    this.connMode = 'active'
    this.standbyNotified = false
    this.arbiter.reset()
    logEvent(this.instanceId, 'info', 'standby_recovered', {
      reason: 'no competing device detected',
    })
    this.flushPendingPushes()
  }

  /** Fire a single desktop notification per standby episode (avoids spam). */
  private notifyStandbyOnce(): void {
    if (this.standbyNotified) return
    this.standbyNotified = true
    try {
      notifyAppEvent(
        'WeCom bot on standby',
        'This bot is now active on another device, so Halo put this connection on standby to avoid a conflict. Open Settings → Message Channels and choose "Use on this device" to take over here.',
      )
    } catch (err) {
      logEvent(this.instanceId, 'warn', 'standby_notify_failed', {
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /** Disconnect and forget the current SDK client and its route. */
  private teardownClient(): void {
    this.dialGeneration++
    try {
      this.wsClient?.disconnect()
    } catch (err) {
      logEvent(this.instanceId, 'warn', 'ws_disconnect_error', {
        err: err instanceof Error ? err.message : String(err),
      })
    }
    this.wsClient = null
    this.currentClient = null
    this.authenticated = false
    this.clientError = undefined
    this.clientAuthRejected = false
    this.route.close()
    this.route = DIRECT_ROUTE
  }

  private cancelProbeConfirm(): void {
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer)
      this.confirmTimer = null
    }
  }

  /**
   * Single-line health snapshot — counters + connection state. Fires on a
   * 5-minute timer plus once on stop().
   */
  private emitHealthSnapshot(trigger: 'periodic' | 'stop'): void {
    logEvent(this.instanceId, 'info', 'health_snapshot', {
      trigger,
      uptimeMs: this.startedAt > 0 ? Date.now() - this.startedAt : 0,
      active: this.active,
      authenticated: this.authenticated,
      activeStreams: this.activeStreamSessions.size,
      pendingPushes: this.pendingPushes.length,
      frameCacheSize: this.frameCache.size,
      totalInbound: this.counters.totalInbound,
      totalReply: this.counters.totalReply,
      totalPush: this.counters.totalPush,
      totalStreamPackets: this.counters.totalStreamPackets,
      totalDispatched: this.counters.totalDispatched,
      totalError: this.counters.totalError,
      connMode: this.connMode,
      ...this.link.snapshotFields(),
    })
  }

  /**
   * Wrap our `logEvent` as the SDK Logger interface. SDK-internal lines are
   * tagged `event=sdk` so they remain grep-distinguishable from our own.
   */
  private makeSdkLogger(): SdkLogger {
    const wrap = (level: LogLevel) =>
      (msg: string, ...args: unknown[]): void => {
        logEvent(this.instanceId, level, 'sdk', {
          msg,
          args: args.length > 0 ? args.map((a) => formatVal(a)).join(' ') : undefined,
        })
      }
    return {
      debug: wrap('info'), // SDK debug is too chatty — route to info but keep tagged
      info: wrap('info'),
      warn: wrap('warn'),
      error: wrap('error'),
    }
  }

  // ── Inbound translation ──────────────────────────────────────

  private async handleInbound(
    data: WsFrame<BaseMessage>,
    msgType: 'text' | 'image' | 'mixed' | 'voice' | 'file' | 'video',
  ): Promise<void> {
    if (!this.active || !this.inboundHandler) return
    const body = data.body
    if (!body) return

    const senderId = body.from?.userid
    const senderName = (body.from as unknown as { name?: string })?.name ?? senderId
    const chatId = body.chatid ?? senderId
    const chatType: 'direct' | 'group' = body.chattype === 'group' ? 'group' : 'direct'
    const msgId = body.msgid

    if (!senderId || !chatId) {
      logEvent(this.instanceId, 'warn', 'inbound_drop_missing_fields', {
        hasSender: Boolean(senderId),
        hasChat: Boolean(chatId),
        msgId,
      })
      return
    }

    const trace: string = msgId || generateTraceId('inbound')
    this.counters.totalInbound++

    // Cache the frame (headers) so we can reply within the 24h window.
    this.frameCache.set(chatId, {
      frame: { headers: data.headers },
      ts: Date.now(),
    })

    const inboundReceivedAt = Date.now()
    logEvent(this.instanceId, 'info', 'inbound_received', {
      trace,
      chatId,
      chatType,
      from: senderId,
      fromName: senderName !== senderId ? senderName : undefined,
      msgType,
      reqId: data.headers?.req_id,
      hasQuote: Boolean(body.quote),
    })

    // Download / decode any media in the message. Failures are per-item;
    // we still dispatch with whatever succeeded.
    const attachments: InboundAttachment[] = []
    const images: ImageAttachment[] = []
    await this.collectMedia(body, msgType, attachments, images)

    if (body.quote) {
      const quoteType = body.quote.msgtype as
        | 'text' | 'image' | 'mixed' | 'voice' | 'file' | 'video'
      const before = attachments.length + images.length
      await this.collectMedia(body.quote, quoteType, attachments, images)
      const added = attachments.length + images.length - before
      if (added > 0) {
        logEvent(this.instanceId, 'info', 'inbound_quote_media', {
          trace,
          count: added,
          quoteMsgType: quoteType,
        })
      }
    }

    const text = this.extractText(body)
    const mediaPrepMs = Date.now() - inboundReceivedAt

    logEvent(this.instanceId, 'info', 'inbound_parsed', {
      trace,
      chatId,
      textLen: text.length,
      attachments: attachments.length,
      images: images.length,
      mediaPrepMs,
    })

    const inbound: InboundMessage = {
      body: text,
      from: senderId,
      fromName: senderName,
      channel: 'wecom-bot',
      chatType,
      chatId,
      messageId: msgId,
      timestamp: Date.now(),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(images.length > 0 ? { images } : {}),
    }

    // ReplyHandle wires both passive reply (stream) and push fallback.
    const reply = this.buildReplyHandle(chatId, chatType, trace, data.headers)

    this.counters.totalDispatched++
    logEvent(this.instanceId, 'info', 'inbound_dispatch_begin', {
      trace,
      chatId,
      hasStream: this.authenticated,
    })

    try {
      this.inboundHandler(inbound, reply)
      logEvent(this.instanceId, 'info', 'inbound_dispatch_handed_off', {
        trace,
        chatId,
        elapsedMs: Date.now() - inboundReceivedAt,
      })
    } catch (err) {
      this.counters.totalError++
      logEvent(this.instanceId, 'error', 'inbound_dispatch_threw', {
        trace,
        chatId,
        cat: 'internal',
        err: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }

  /**
   * Build the ReplyHandle exposed to the runtime. Both `send` and the
   * optional `streaming` capability dispatch through SDK-backed transport
   * primitives that own ack/back-pressure.
   */
  private buildReplyHandle(
    chatId: string,
    chatType: 'direct' | 'group',
    trace: string,
    headers: WsFrame['headers'],
  ): ReplyHandle {
    const frame: WsFrameHeaders = { headers }
    // quoteReply only suppresses the quote bubble in GROUP chats. Direct
    // messages always use the passive reply path (aibot_respond_msg, which
    // carries req_id → quote bubble) regardless of the toggle, matching the
    // issue scope ("群回复可关闭引用气泡").
    const useQuoteReply = chatType === 'direct' || this.config.quoteReply !== false
    let streamSession: WecomStreamSession | null = null
    let streamClosed = false
    const ensureStream = (): WecomStreamSession | null => {
      if (streamSession) return streamSession
      if (!this.authenticated) return null
      streamSession = this.createTrackedStreamSession(frame, chatId, chatType, trace)
      return streamSession
    }

    // When quoteReply is disabled for a group chat, replyStream* would still
    // carry the inbound req_id and render a quote bubble. Strip the streaming
    // capability so dispatch-inbound falls back to the one-shot send() path,
    // which routes through pushToChat (no req_id, no quote bubble). Direct
    // chats always keep streaming since they never suppress the quote.
    const streaming: StreamingHandle | undefined = useQuoteReply
      ? {
          update: async (event: ProgressEvent) => {
            if (streamClosed) return
            const s = ensureStream()
            if (s) await s.update(event)
            // No session yet and WS not authenticated: progress events are not
            // critical to deliver. Silent skip is acceptable here — finish()
            // owns the must-deliver guarantee.
          },
          updateWork: async event => {
            if (!streamClosed) await ensureStream()?.updateWork(event)
          },
          stopLongReply: () => {
            const delivery = streamSession?.stopLongReply()
            if (delivery) streamClosed = true
            return delivery
          },
          finish: async (finalText: string) => {
            if (streamClosed) return
            streamClosed = true
            const s = ensureStream()
            if (s) {
              await s.finish(finalText)
              return
            }
            // No session could be acquired (WS unauthenticated at first call to
            // streaming.update AND at finish time, so no session was ever lazily
            // created). The final answer must not be silently dropped — mirror
            // the `send()` fallback path: try the 24h reply window, then push.
            await this.deliverFinalWithoutSession(chatId, chatType, trace, frame, finalText)
          },
          dispose: () => {
            streamClosed = true
            if (streamSession) {
              streamSession.dispose()
              streamSession = null
            }
          },
        }
      : undefined

    return {
      channel: 'wecom-bot',
      chatId,
      replyTtlMs: REPLY_WINDOW_MS,
      send: async (text: string): Promise<void> => {
        // Single-shot reply: prefer aibot_respond_msg when useQuoteReply is on
        // (passive reply carrying req_id → quote bubble). When off (group chat
        // with quoteReply disabled), skip it entirely and go straight to
        // aibot_send_msg (proactive push, no req_id → plain text). Fall back to
        // push in both cases when the preferred path is unavailable.
        const delivered = await this.deliverReply(chatId, chatType, trace, frame, text, {
          quoted: useQuoteReply,
          sourceTag: useQuoteReply ? `reply:${trace}` : `reply-noquote:${trace}`,
        })
        if (!delivered) {
          this.counters.totalError++
          throw new Error(
            `[WecomBot:${this.instanceId}] Reply not fully delivered to chat ${chatId} (trace=${trace})`,
          )
        }
      },
      ...(streaming ? { streaming } : {}),
    }
  }

  /**
   * Deliver a reply of any length. Its first message is the quoted reply when
   * `quoted` (pushed instead once the reply window is gone or the reply
   * fails); a reply longer than one message continues as ordered pushes.
   *
   * @returns whether every message went out
   */
  private async deliverReply(
    chatId: string,
    chatType: 'direct' | 'group',
    trace: string,
    frame: WsFrameHeaders,
    text: string,
    route: { quoted: boolean; sourceTag: string },
  ): Promise<boolean> {
    return sendAsMessages(ensureUtf8(text), WECOM_MESSAGE_LIMIT, async (message, index) => {
      if (index === 0) {
        if (route.quoted && (await this.replyMarkdown(chatId, message, frame, trace))) return true
        logEvent(this.instanceId, 'info', route.quoted ? 'reply_fallback_to_push' : 'reply_skip_quote', {
          trace,
          chatId,
          chatType,
          quoteReply: route.quoted,
        })
      }
      return this.queuePush(chatId, message, chatType, route.sourceTag, trace)
    }, { chat: this.chatKey(chatId) })
  }

  private async replyMarkdown(
    chatId: string,
    text: string,
    frame: WsFrameHeaders,
    trace: string,
  ): Promise<boolean> {
    if (!this.wsClient || !this.authenticated) {
      logEvent(this.instanceId, 'warn', 'reply_skip_ws_not_active', {
        trace, chatId, cat: 'network',
      })
      return false
    }
    const entry = this.frameCache.get(chatId)
    if (!entry || Date.now() - entry.ts > REPLY_WINDOW_MS) {
      logEvent(this.instanceId, 'warn', 'reply_skip_window_expired', {
        trace,
        chatId,
        ageMs: entry ? Date.now() - entry.ts : -1,
        windowMs: REPLY_WINDOW_MS,
      })
      return false
    }
    try {
      // The SDK uses the frame's req_id; we trust the cached frame.
      await this.wsClient.reply(
        frame,
        { msgtype: 'markdown', markdown: { content: text } },
      )
      this.counters.totalReply++
      logEvent(this.instanceId, 'info', 'reply_sent', {
        trace,
        chatId,
        bytes: Buffer.byteLength(text, 'utf8'),
      })
      return true
    } catch (err) {
      this.counters.totalError++
      logEvent(this.instanceId, 'error', 'reply_send_error', {
        trace,
        chatId,
        cat: 'network',
        err: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  // ── Stream session wiring ─────────────────────────────────────

  private createTrackedStreamSession(
    frame: WsFrameHeaders,
    chatId: string,
    chatType: 'direct' | 'group',
    trace: string,
  ): WecomStreamSession {
    const session = new WecomStreamSession({
      frame,
      streamId: `stream_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      chatId,
      chatKey: this.chatKey(chatId),
      chatType,
      trace,
      transport: this.makeStreamingTransport(),
      logger: this.makeStreamLogger(),
      onDispose: () => this.activeStreamSessions.delete(session),
    })
    this.activeStreamSessions.add(session)
    return session
  }

  /** StreamLogger adapter forwarding to our logEvent. */
  private makeStreamLogger(): StreamLogger {
    return (level: StreamLogLevel, event: string, fields) => {
      logEvent(this.instanceId, level, event, fields)
    }
  }

  /**
   * The StreamingTransport — the only API surface visible to
   * WecomStreamSession. All calls route through the SDK so we never touch
   * a WebSocket directly.
   */
  private makeStreamingTransport(): StreamingTransport {
    return {
      replyStreamNonBlocking: async (
        f: WsFrameHeaders, streamId: string, content: string,
      ): Promise<'sent' | 'skipped' | 'failed'> => {
        if (!this.wsClient || !this.authenticated) return 'failed'
        try {
          const r = await this.wsClient.replyStreamNonBlocking(
            f, streamId, content, false,
          )
          if (r === 'skipped') return 'skipped'
          this.counters.totalStreamPackets++
          return 'sent'
        } catch {
          return 'failed'
        }
      },
      replyStreamFinish: async (
        f: WsFrameHeaders, streamId: string, content: string,
      ): Promise<'sent' | 'failed'> => {
        if (!this.wsClient || !this.authenticated) return 'failed'
        try {
          await this.wsClient.replyStream(f, streamId, content, true)
          this.counters.totalStreamPackets++
          return 'sent'
        } catch (err) {
          logEvent(this.instanceId, 'warn', 'stream_finish_failed', {
            streamId,
            cat: 'protocol',
            err: err instanceof Error ? err.message : String(err),
          })
          return 'failed'
        }
      },
      queuePush: (chatId, text, chatType, sourceTag, trace) =>
        this.queuePush(chatId, text, chatType, sourceTag, trace),
      isAuthenticated: () => this.authenticated,
    }
  }

  /**
   * Fallback path for streaming.finish when no stream session was ever
   * established (the WS was unauthenticated at every update + finish call).
   * Mirrors `send()`'s 24h-reply-then-push fallback so the final answer is
   * never silently dropped.
   */
  private async deliverFinalWithoutSession(
    chatId: string,
    chatType: 'direct' | 'group',
    trace: string,
    frame: WsFrameHeaders,
    finalText: string,
  ): Promise<void> {
    logEvent(this.instanceId, 'info', 'streaming_finish_fallback_begin', {
      trace,
      chatId,
      bytes: Buffer.byteLength(finalText, 'utf8'),
    })
    const delivered = await this.deliverReply(chatId, chatType, trace, frame, finalText, {
      quoted: true,
      sourceTag: `stream-finish:${trace}`,
    })
    if (!delivered) {
      this.counters.totalError++
      throw new Error(
        `[WecomBot:${this.instanceId}] streaming.finish fallback failed for chat ${chatId} (trace=${trace})`,
      )
    }
    logEvent(this.instanceId, 'info', 'streaming_finish_fallback_sent', {
      trace,
      chatId,
    })
  }

  // ── Push queueing (across brief WS bounces) ─────────────────

  /**
   * Internal push that awaits the SDK's ack and reports honest delivery
   * status. Used by `queuePush` and `flushPendingPushes` so the
   * StreamingTransport.queuePush contract (Promise<boolean> = delivered)
   * holds end-to-end.
   *
   * The public `pushToChat` keeps its fire-and-forget boolean shape to
   * preserve the `ImChannelInstance` contract for external callers.
   */
  private async pushToChatAwaited(
    chatId: string,
    text: string,
    chatType: 'direct' | 'group',
    trace?: string,
  ): Promise<boolean> {
    if (!this.wsClient || !this.authenticated) {
      logEvent(this.instanceId, 'warn', 'push_unavailable', {
        trace,
        chatId,
        chatType,
        authenticated: this.authenticated,
        cat: 'network',
      })
      return false
    }
    const sanitized = ensureUtf8(text)
    const bytes = Buffer.byteLength(sanitized, 'utf8')
    try {
      await this.wsClient.sendMessage(chatId, {
        msgtype: 'markdown',
        markdown: { content: sanitized },
      })
      this.counters.totalPush++
      logEvent(this.instanceId, 'info', 'push_sent', {
        trace,
        chatId,
        chatType,
        bytes,
      })
      return true
    } catch (err) {
      this.counters.totalError++
      logEvent(this.instanceId, 'error', 'push_send_error', {
        trace,
        chatId,
        chatType,
        cat: 'network',
        err: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  private queuePush(
    chatId: string,
    text: string,
    chatType: 'direct' | 'group',
    sourceTag: string,
    trace?: string,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.authenticated) {
        // Honest ack: await the SDK's send before resolving so the caller
        // (e.g. WecomStreamSession.finalPushSent) sees real delivery state.
        void this.pushToChatAwaited(chatId, text, chatType, trace).then(resolve)
        return
      }
      const entry: PendingPush = {
        chatId,
        text,
        chatType,
        enqueuedAt: Date.now(),
        sourceTag,
        trace,
        resolve,
      }
      this.pendingPushes.push(entry)
      logEvent(this.instanceId, 'info', 'push_queued', {
        trace,
        chatId,
        chatType,
        source: sourceTag,
        queueLen: this.pendingPushes.length,
        bytes: Buffer.byteLength(text, 'utf8'),
      })
      setTimeout(() => {
        const idx = this.pendingPushes.indexOf(entry)
        if (idx === -1) return
        this.pendingPushes.splice(idx, 1)
        this.counters.totalError++
        logEvent(this.instanceId, 'error', 'push_queue_timeout', {
          trace,
          chatId,
          source: sourceTag,
          waitMs: PUSH_QUEUE_WAIT_MS,
          cat: 'network',
        })
        resolve(false)
      }, PUSH_QUEUE_WAIT_MS)
    })
  }

  private flushPendingPushes(): void {
    if (this.pendingPushes.length === 0) return
    const drained = this.pendingPushes.splice(0)
    logEvent(this.instanceId, 'info', 'push_queue_flush_start', {
      count: drained.length,
    })
    let delivered = 0
    let dropped = 0
    let remaining = drained.length
    const finalize = (): void => {
      logEvent(this.instanceId, 'info', 'push_queue_flush_done', {
        delivered,
        dropped,
        failed: drained.length - delivered - dropped,
      })
    }
    for (const entry of drained) {
      if (Date.now() - entry.enqueuedAt > PUSH_QUEUE_WAIT_MS) {
        dropped++
        logEvent(this.instanceId, 'error', 'push_queue_flush_stale', {
          trace: entry.trace,
          chatId: entry.chatId,
          source: entry.sourceTag,
          ageMs: Date.now() - entry.enqueuedAt,
          cat: 'internal',
        })
        entry.resolve(false)
        if (--remaining === 0) finalize()
        continue
      }
      void this.pushToChatAwaited(
        entry.chatId, entry.text, entry.chatType, entry.trace,
      ).then((ok) => {
        if (ok) delivered++
        entry.resolve(ok)
        if (--remaining === 0) finalize()
      })
    }
  }

  // ── File send (uploadMedia + replyMedia / sendMediaMessage) ───

  /**
   * Rejects with an Error the digital human can relay to the user — a file over
   * the size limit, or what the platform said — and resolves false only when
   * the connection is down.
   */
  private async sendFileToChat(
    chatId: string,
    filePath: string,
    chatType: 'direct' | 'group',
    filename?: string,
  ): Promise<boolean> {
    const displayName = filename || basename(filePath)
    const { size } = await stat(filePath)
    const mediaType = mediaTypeFor(extname(filePath).toLowerCase(), size)
    const limit = UPLOAD_LIMIT_BYTES[mediaType]
    if (size > limit) {
      logEvent(this.instanceId, 'warn', 'send_file_too_large', {
        chatId, displayName, mediaType, bytes: size, limitBytes: limit,
      })
      throw new Error(
        `The file is ${(size / MIB).toFixed(1)} MB, over the ${limit / MIB} MB limit WeCom sets for ` +
        `${mediaType === 'image' ? 'images' : 'files'}. Compress it or split it into smaller parts, then send again.`,
      )
    }

    if (!this.wsClient || !this.authenticated) {
      logEvent(this.instanceId, 'warn', 'send_file_skip_ws_not_open', {
        chatId, cat: 'network',
      })
      return false
    }
    try {
      const fileBuf = await readFile(filePath)

      logEvent(this.instanceId, 'info', 'send_file_start', {
        chatId,
        chatType,
        displayName,
        mediaType,
        bytes: fileBuf.length,
      })

      const t0 = Date.now()
      const uploadResult = await this.wsClient.uploadMedia(fileBuf, {
        type: mediaType,
        filename: displayName,
      })
      logEvent(this.instanceId, 'info', 'upload_complete', {
        chatId,
        mediaId: uploadResult.media_id,
        displayName,
        elapsedMs: Date.now() - t0,
      })

      // Prefer passive reply when we still have a valid frame, otherwise push.
      const entry = this.frameCache.get(chatId)
      const canReply = entry && Date.now() - entry.ts < REPLY_WINDOW_MS
      if (canReply && entry) {
        await this.wsClient.replyMedia(entry.frame, mediaType, uploadResult.media_id)
        logEvent(this.instanceId, 'info', 'send_file_sent', {
          chatId, displayName, mediaType, mediaId: uploadResult.media_id, via: 'reply',
        })
      } else {
        await this.wsClient.sendMediaMessage(chatId, mediaType, uploadResult.media_id)
        logEvent(this.instanceId, 'info', 'send_file_sent', {
          chatId, displayName, mediaType, mediaId: uploadResult.media_id, via: 'push',
        })
      }
      return true
    } catch (err) {
      this.counters.totalError++
      const reason = describeSendFailure(err)
      logEvent(this.instanceId, 'error', 'send_file_failed', {
        chatId,
        displayName,
        mediaType,
        cat: 'protocol',
        err: reason,
      })
      throw new Error(`WeCom did not deliver the file: ${reason}`)
    }
  }

  // ── Media collection (download + decrypt + decode) ─────────────

  private async collectMedia(
    fragment: BaseMessage | NonNullable<BaseMessage['quote']>,
    fragmentMsgType: 'text' | 'image' | 'mixed' | 'voice' | 'file' | 'video',
    attachments: InboundAttachment[],
    images: ImageAttachment[],
  ): Promise<void> {
    const frag = fragment as Record<string, unknown>
    if (fragmentMsgType === 'image') {
      const img = frag.image as ImageMessage['image'] | undefined
      if (img?.url && img.aeskey) {
        await this.fetchImage(img.url, img.aeskey, attachments, images)
      }
    } else if (fragmentMsgType === 'file') {
      const file = frag.file as FileMessage['file'] | undefined
      if (file?.url && file.aeskey) {
        await this.fetchFile(file.url, file.aeskey, 'file', `file_${Date.now()}`, attachments)
      }
    } else if (fragmentMsgType === 'video') {
      const video = frag.video as VideoMessage['video'] | undefined
      if (video?.url && video.aeskey) {
        await this.fetchFile(video.url, video.aeskey, 'video', `video_${Date.now()}.mp4`, attachments)
      }
    } else if (fragmentMsgType === 'mixed') {
      const mixed = frag.mixed as MixedMessage['mixed'] | undefined
      const items = mixed?.msg_item ?? []
      for (const item of items) {
        if (item.msgtype === 'image' && item.image?.url && item.image.aeskey) {
          await this.fetchImage(item.image.url, item.image.aeskey, attachments, images)
        }
      }
    }
  }

  /** Download an encrypted image, save locally, and prepare for multimodal AI. */
  private async fetchImage(
    url: string,
    aesKey: string,
    attachments: InboundAttachment[],
    images: ImageAttachment[],
  ): Promise<void> {
    try {
      const { buffer, filename } = await downloadWecomMedia(url, aesKey)
      const staged = await stageMediaFile(TEMP_DIR, filename || `image_${Date.now()}.jpg`, buffer)

      // The bytes decide: WeCom URLs carry no extension and screenshots are PNG.
      // A model rejects a mislabeled image for the whole conversation, so an
      // unrecognized format goes as a file only.
      const mediaType = detectImageMediaType(buffer)

      attachments.push({
        type: 'image',
        filename: staged.filename,
        localPath: staged.localPath,
        ...(mediaType ? { mimeType: mediaType } : {}),
      })
      if (mediaType) {
        images.push(await inboundImage(buffer, {
          id: `wecom_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: staged.filename,
          mediaType,
        }, this.instanceId))
      } else {
        logEvent(this.instanceId, 'warn', 'image_format_unrecognized', { filename: staged.filename, bytes: buffer.length })
      }
      logEvent(this.instanceId, 'info', 'media_download_done', {
        mediaType: 'image',
        filename: staged.filename,
        bytes: buffer.length,
      })
    } catch (err) {
      this.counters.totalError++
      logEvent(this.instanceId, 'error', 'image_download_failed', {
        cat: 'network',
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /** Download an encrypted file/video, save locally, register as attachment. */
  private async fetchFile(
    url: string,
    aesKey: string,
    type: 'file' | 'video',
    fallbackName: string,
    attachments: InboundAttachment[],
  ): Promise<void> {
    try {
      const { buffer, filename } = await downloadWecomMedia(url, aesKey)
      const staged = await stageMediaFile(TEMP_DIR, filename || fallbackName, buffer)
      attachments.push({ type, filename: staged.filename, localPath: staged.localPath })
      logEvent(this.instanceId, 'info', 'media_download_done', {
        mediaType: type,
        filename: staged.filename,
        bytes: buffer.length,
      })
    } catch (err) {
      this.counters.totalError++
      logEvent(this.instanceId, 'error', 'media_download_failed', {
        mediaType: type,
        cat: 'network',
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // ── Text extraction (mirrors prior behaviour) ─────────────────

  private extractText(body: BaseMessage): string {
    const mainText = this.extractTextFromFragment(body)
    if (body.quote) {
      const quoteText = this.extractTextFromFragment(
        body.quote as unknown as Record<string, unknown>,
      )
      if (quoteText) {
        return mainText
          ? `${mainText}\n\n[Quoted message: ${quoteText}]`
          : `[Quoted message: ${quoteText}]`
      }
    }
    return mainText
  }

  private extractTextFromFragment(fragment: Record<string, unknown>): string {
    const f = fragment as {
      msgtype?: string
      text?: { content?: string }
      voice?: { content?: string }
      file?: { filename?: string }
      link?: { title?: string; url?: string }
      mixed?: { msg_item?: Array<{ msgtype?: string; text?: { content?: string } }> }
    }
    switch (f.msgtype) {
      case 'text':
        return (f.text as TextMessage['text'] | undefined)?.content ?? ''
      case 'image':
        return '(image)'
      case 'voice': {
        // WeCom sends its own transcript of what was said.
        const spoken = f.voice?.content?.trim()
        return spoken ? `(voice transcript) ${spoken}` : '(voice message)'
      }
      case 'file':
        return `(file: ${f.file?.filename ?? 'unknown'})`
      case 'video':
        return '(video)'
      case 'link':
        return `(link: ${f.link?.title ?? f.link?.url ?? ''})`
      case 'mixed': {
        const items = f.mixed?.msg_item ?? []
        const parts = items
          .filter((it) => it.msgtype === 'text')
          .map((it) => (it.text?.content ?? '').trim())
          .filter(Boolean)
        return parts.length > 0 ? parts.join(' ') : '(mixed media)'
      }
      default:
        return `(${f.msgtype ?? 'unknown message type'})`
    }
  }

  // ── Frame cache cleanup ────────────────────────────────────────

  private cleanupExpiredFrames(): void {
    const now = Date.now()
    let cleaned = 0
    for (const [chatId, entry] of this.frameCache) {
      if (now - entry.ts > REPLY_WINDOW_MS) {
        this.frameCache.delete(chatId)
        cleaned++
      }
    }
    if (cleaned > 0) {
      logEvent(this.instanceId, 'info', 'frame_cache_cleanup', {
        cleaned,
        remaining: this.frameCache.size,
      })
    }
  }
}

