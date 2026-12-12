/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * WebSocket Manager - Handles real-time communication with remote clients
 * Replaces IPC events for remote access
 */

import { WebSocket, WebSocketServer } from 'ws'
import { IncomingMessage } from 'http'
import { randomBytes } from 'crypto'
import { v4 as uuidv4 } from 'uuid'
import { webSocketAuthResult, parseCredentialType, verifyOfficeCredential, type CredentialType } from './auth/index'
import { resolveIdentity, type AuthProof } from './identity/index'
import { getFederationStore, DEFAULT_OFFICE_SCOPE, type OfficeScope } from '../apps/federation/index'
import { getTeamStore } from '../apps/team'
import { parseTeamSessionKey } from '../../shared/apps/im-keys'
import { shouldDeliverAgentEvent } from '../../shared/agent-event-visibility'
import { clearDetailConversations, setDetailConversations } from '../services/conversation-detail'
import { isServerMode } from '../foundation/runtime-mode'

// The credential a client authenticated with. Drives per-credential event
// visibility: remote-control sees everything (unchanged); office-member is
// scoped to its own office's team sessions only.
interface ClientCredential {
  type: CredentialType
  officeId?: string
  scope?: OfficeScope
  /**
   * The node identity this office-member session PROVED at the auth handshake
   * via a device-key challenge–response (see the 'auth' case). Set only for
   * federation-node sessions; a bearer-only office session (viewer) has none
   * and is never allowed to speak federation frames. The federation host
   * asserts an inbound frame's self-reported `fromNode` against this bound
   * value to reject spoofed-origin frames (a joiner can only speak as the node
   * its session proved).
   */
  nodeId?: string
}

/**
 * One-shot auth challenge issued to a client that requested a federation-node
 * session. The nonce is signed by the client's identity key and verified via
 * the identity resolver registry; it is consumed on first use and expires so a
 * captured challenge cannot be replayed on a later connection.
 */
interface PendingChallenge {
  /** base64 nonce bytes the client must sign. */
  nonce: string
  issuedAt: number
}

/** A challenge older than this is void; the client must re-auth to get a new one. */
const CHALLENGE_TTL_MS = 60_000

interface WebSocketClient {
  id: string
  ws: WebSocket
  authenticated: boolean
  browserAttachments?: Map<string, { viewerId: string; detach?: () => void }>
  /** Socket address captured at upgrade time — feeds the auth lockout counters */
  ip: string
  /**
   * End-user identity declared by a local transport bridge, for the
   * remote-access "connected devices" display. Set from the protocol-defined
   * X-Halo-Remote-User header when the connection arrives through a
   * loopback bridge (see the relay protocol spec); direct LAN/localhost
   * connections have no such identity and show only the IP + user agent.
   */
  remoteUser: string | null
  userAgent: string
  connectedAt: number
  subscriptions: Set<string> // conversationIds this client is subscribed to
  credential: ClientCredential | null
  /** Outstanding federation-auth challenge, if any (one-shot, TTL-bound). */
  pendingChallenge: PendingChallenge | null
  /** Liveness flag for the ping/pong keepalive sweep (reset each ping). */
  isAlive: boolean
}

/**
 * Whether a conversationId belongs to the given office. Currently an office
 * maps 1:1 to a team, so officeId === teamId of the team session key.
 */
function isOfficeConversation(conversationId: string, officeId: string | undefined): boolean {
  if (!officeId) return false
  const parsed = parseTeamSessionKey(conversationId)
  return parsed !== null && parsed.teamId === officeId
}

// Store all connected clients
const clients = new Map<string, WebSocketClient>()

// ── Client-membership seam ──────────────────────────────────────────────────
// The remote-access service subscribes here to push a fresh status (client
// count + list) to the settings UI whenever a remote client joins or leaves.
// Without it the list only refreshes on an explicit user-triggered fetch, so a
// toggle taken mid-reconnect shows a stale snapshot (the "list is reversed"
// illusion). Fire-and-forget: handler exceptions must never take the socket
// path down.
type ClientsChangedHandler = () => void
let clientsChangedHandler: ClientsChangedHandler | null = null

export function setClientsChangedHandler(handler: ClientsChangedHandler | null): void {
  clientsChangedHandler = handler
}

function notifyClientsChanged(): void {
  try {
    clientsChangedHandler?.()
  } catch (error) {
    console.error('[WS] clients-changed handler failed:', error)
  }
}

// WebSocket server instance
let wss: WebSocketServer | null = null

// ── Keepalive (WS-level ping/pong) ──────────────────────────────────────────
// Long-lived federation connections (joiner ↔ host) must survive NAT/firewall
// idle reaping and have dead peers detected promptly. A protocol-level ping
// every KEEPALIVE_INTERVAL_MS keeps the socket warm; a client that misses a
// pong between sweeps is terminated so its clientId frees up. Orthogonal to the
// app-level 'ping'/'pong' message and the federation presence heartbeats.
const KEEPALIVE_INTERVAL_MS = 15_000
let keepaliveTimer: ReturnType<typeof setInterval> | null = null

// ── Federation inbound seam (host side) ─────────────────────────────────────
// Incoming federation frames (from a joiner node's outbound connection) are
// routed to the runtime/federation layer via this registered handler, so this
// transport file stays decoupled from the federation module (mirrors the
// im-channels accessor pattern). The handler is set at startup by the
// FederationManager wiring; null until then (frames are dropped pre-init).
type FederationInboundHandler = (ctx: { clientId: string; officeId: string; frame: unknown }) => void
let federationInbound: FederationInboundHandler | null = null

export function setFederationInbound(handler: FederationInboundHandler | null): void {
  federationInbound = handler
}

/**
 * Send one federation frame to a specific connected client (host → joiner node).
 * The FederationManager maps a nodeId to the clientId that presented its
 * join-request. Returns false when the client is gone or not writable.
 */
export function sendFederationFrameToClient(clientId: string, frame: unknown): boolean {
  const client = clients.get(clientId)
  if (!client || client.ws.readyState !== WebSocket.OPEN) return false
  client.ws.send(JSON.stringify({ type: 'federation', payload: frame }))
  return true
}

/**
 * Send one event to a specific connected client. Used where a payload is for
 * the one client that asked for it and nobody else — a watched browser page's
 * frames, which are far too large to broadcast. Returns false when the client
 * is gone or not writable, which the sender reads as a dead viewer.
 */
export function sendEventToClient(clientId: string, channel: string, data: Record<string, unknown>): boolean {
  const client = clients.get(clientId)
  if (!client || !client.authenticated || client.ws.readyState !== WebSocket.OPEN) return false
  if (channel === 'browser:live-frame' && client.ws.bufferedAmount > 4 * 1024 * 1024) {
    sendToClient(client, { type: 'event', channel: 'browser:live-stopped', data: { viewId: data.viewId, reason: 'stalled' } })
    return false
  }
  client.ws.send(JSON.stringify({ type: 'event', channel, data }))
  return true
}

/**
 * Unsent bytes past which a client is skipped for a frame the sender marked
 * droppable (live stream batches, re-sendable feed traffic). Control frames are
 * never skipped. Without this a slow joiner grows the host's memory unbounded.
 */
const FEDERATION_DROPPABLE_BACKLOG_BYTES = 2 * 1024 * 1024

/**
 * Send one federation frame to many clients, serialized once. A backed-up client
 * gets `degrade()`'s reduced frame instead (serialized once, on first need), or
 * nothing when it returns null. Returns the clients that got less than the full
 * frame.
 */
export function sendFederationFrameToClients(
  clientIds: readonly string[],
  frame: unknown,
  opts: { droppable: boolean; degrade?: () => unknown | null }
): string[] {
  const json = JSON.stringify({ type: 'federation', payload: frame })
  let reduced: string | null | undefined
  const shed: string[] = []
  for (const clientId of clientIds) {
    const client = clients.get(clientId)
    if (!client || client.ws.readyState !== WebSocket.OPEN) continue
    if (opts.droppable && client.ws.bufferedAmount > FEDERATION_DROPPABLE_BACKLOG_BYTES) {
      shed.push(clientId)
      if (reduced === undefined) {
        const smaller = opts.degrade?.() ?? null
        reduced = smaller === null ? null : JSON.stringify({ type: 'federation', payload: smaller })
      }
      if (reduced !== null) client.ws.send(reduced)
      continue
    }
    client.ws.send(json)
  }
  return shed
}

/**
 * The node identity bound to a connected client's office-member session (proved
 * by the device-key challenge–response at auth; a joined node's nodeId equals
 * its Identity.id). Returns null for unknown/unauthenticated clients, bearer-only
 * viewer sessions, or non-office credentials — and a null here means the session
 * may never speak federation frames (enforced in the 'federation' case below).
 */
export function getSessionIdentity(clientId: string): string | null {
  const client = clients.get(clientId)
  if (!client || !client.authenticated) return null
  if (client.credential?.type !== 'office-member') return null
  return client.credential.nodeId || null
}

/** Connected, authenticated office-member client ids for a given office. */
export function listOfficeClientIds(officeId: string): string[] {
  const ids: string[] = []
  for (const client of Array.from(clients.values())) {
    if (
      client.authenticated &&
      client.credential?.type === 'office-member' &&
      client.credential.officeId === officeId
    ) {
      ids.push(client.id)
    }
  }
  return ids
}

/**
 * Loopback test for relay identity-header trust (see initWebSocket). Node
 * normalizes IPv4 loopback to ::ffff:127.0.0.1, so check both spellings.
 */
function isLoopbackAddr(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/**
 * Initialize WebSocket server
 */
export function initWebSocket(server: any): WebSocketServer {
  wss = new WebSocketServer({ server, path: '/ws' })

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const clientId = uuidv4()
    // Bridge identity headers (X-Halo-Client-IP / X-Halo-Remote-User) are
    // defined by the relay protocol and added by a transport bridge when it
    // forwards a tunneled client; bridges dial this server from loopback. A
    // LAN peer could forge them to rotate the lockout key or fake the
    // "connected devices" display, so they are only honored from loopback
    // sockets.
    const peerAddr = req.socket.remoteAddress || 'unknown'
    const fromRelay = isLoopbackAddr(peerAddr)
    const header = (name: string): string | undefined =>
      (req.headers?.[name] as string) || undefined
    const client: WebSocketClient = {
      id: clientId,
      ws,
      authenticated: false,
      ip: fromRelay ? (header('x-halo-client-ip') || peerAddr) : peerAddr,
      remoteUser: fromRelay ? (header('x-halo-remote-user') || null) : null,
      userAgent: header('user-agent') || '',
      connectedAt: Date.now(),
      subscriptions: new Set(),
      credential: null,
      pendingChallenge: null,
      isAlive: true
    }

    clients.set(clientId, client)
    console.log(`[WS] Client connected: ${clientId}`)
    notifyClientsChanged()

    // Keepalive: the peer (browser or the federation ws client) auto-replies to
    // protocol pings with a pong; mark alive so the sweep doesn't reap it.
    ws.on('pong', () => {
      client.isAlive = true
    })

    // Handle messages from client
    ws.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString())
        handleClientMessage(client, message)
      } catch (error) {
        console.error('[WS] Invalid message:', error)
      }
    })

    // Handle disconnection. Log the close code + reason so federation drops are
    // diagnosable (1006 = abnormal/no close frame → transport-level drop).
    ws.on('close', (code: number, reason: Buffer) => {
      clients.delete(clientId)
      clearDetailConversations(`ws:${clientId}`)
      releaseViewerAttachments(client)
      notifyClientsChanged()
      const why = reason?.length ? reason.toString() : ''
      console.log(`[WS] Client disconnected: ${clientId} code=${code}${why ? ` reason=${why}` : ''}`)
    })

    // Handle errors
    ws.on('error', (error) => {
      console.error(`[WS] Client error ${clientId}:`, error)
      clients.delete(clientId)
      clearDetailConversations(`ws:${clientId}`)
      releaseViewerAttachments(client)
      notifyClientsChanged()
    })
  })

  // Start the keepalive sweep once per server. Reap clients that missed a pong
  // since the last sweep; ping the rest. unref so it never holds the process.
  if (keepaliveTimer) clearInterval(keepaliveTimer)
  keepaliveTimer = setInterval(() => {
    for (const client of Array.from(clients.values())) {
      if (!client.isAlive) {
        console.warn(`[WS] Keepalive timeout; terminating client: ${client.id}`)
        try { client.ws.terminate() } catch { /* already gone */ }
        clients.delete(client.id)
        clearDetailConversations(`ws:${client.id}`)
        // terminate() with a close listener attached fires 'close'
        // asynchronously, which would double-notify; that path is idempotent
        // (a fresh status push), so notify here only for symmetry with the
        // synchronous removal above.
        notifyClientsChanged()
        continue
      }
      client.isAlive = false
      try { client.ws.ping() } catch { /* will be reaped next sweep */ }
    }
  }, KEEPALIVE_INTERVAL_MS)
  if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref()

  console.log('[WS] WebSocket server initialized')
  return wss
}

/**
 * Consume the client's pending challenge (one-shot, TTL-bound) and resolve the
 * presented proof to an identity. Returns null on any failure: no outstanding
 * challenge, expired challenge, proof not signed over THIS challenge, or an
 * unresolvable/invalid proof. The challenge is cleared unconditionally so a
 * failed attempt can never retry against the same nonce.
 */
function consumeChallengeAndResolve(
  client: WebSocketClient,
  proof: unknown
): { id: string; displayName: string } | null {
  const challenge = client.pendingChallenge
  client.pendingChallenge = null
  if (!challenge) return null
  if (Date.now() - challenge.issuedAt > CHALLENGE_TTL_MS) return null
  if (typeof proof !== 'object' || proof === null) return null
  const p = proof as Record<string, unknown>
  // The proof must be over the nonce THIS connection issued — a signature over
  // any other bytes (e.g. a captured older challenge) is rejected before crypto.
  if (p.challenge !== challenge.nonce) return null
  return resolveIdentity(p as unknown as AuthProof)
}

/**
 * Roster re-entry admission check. A proven identity qualifies only when it is
 * ALREADY an admitted node of the office in the local ledger (fail-closed: no
 * ledger, no row → refused; this path never performs a first admission). The
 * session's scope is the invite overlay persisted on a member row this identity
 * brought in, falling back to the default-open overlay for pre-scope rows.
 */
function resolveReentrySession(
  officeId: string,
  identityId: string
): { scope: OfficeScope } | null {
  const node = getFederationStore()?.getNode(officeId, identityId)
  if (!node) return null
  const member = getTeamStore()
    ?.listMembersByTeam(officeId)
    .find((m) => m.memberIdentity === identityId && m.scopeJson)
  if (member?.scopeJson) {
    try {
      return { scope: JSON.parse(member.scopeJson) as OfficeScope }
    } catch {
      /* fall through to the default overlay */
    }
  }
  return { scope: DEFAULT_OFFICE_SCOPE }
}

/**
 * A vanished client must stop gating everything it was watching: its unacked
 * terminal backlog would pause a pty forever (see ai-terminal/flow-control.ts),
 * and an unacked browser frame would hold that page's frame lease open.
 */
function releaseViewerAttachments(client: WebSocketClient): void {
  void import('../services/ai-terminal').then(({ terminalViewerDisconnected }) => {
    terminalViewerDisconnected(client.id)
  }).catch(() => { /* terminal module unavailable on this platform */ })
  releaseBrowserAttachments(client)
}

function releaseBrowserAttachments(client: WebSocketClient): void {
  const attachments = client.browserAttachments
  client.browserAttachments = undefined
  for (const attachment of attachments?.values() ?? []) attachment.detach?.()
}

/**
 * Handle incoming message from client
 */
function handleClientMessage(
  client: WebSocketClient,
  message: { type: string; payload?: any }
): void {
  switch (message.type) {
    case 'auth': {
      releaseBrowserAttachments(client)
      const token: unknown = message.payload?.token
      // An office token is verified independently from the remote-control PIN.
      if (typeof token === 'string' && parseCredentialType(token) === 'office-member') {
        const cred = verifyOfficeCredential(token)
        if (cred) {
          const wantsFederation = message.payload?.federation === true
          const proof: unknown = message.payload?.proof

          if (wantsFederation && !proof) {
            // Federation-node session leg 1: the invite token is a shareable
            // bearer and proves nothing about WHO presents it, so a node session
            // must additionally prove its portable identity. Issue a one-shot
            // nonce; the client answers with a device-key signature over it.
            client.pendingChallenge = {
              nonce: randomBytes(32).toString('base64'),
              issuedAt: Date.now(),
            }
            sendToClient(client, {
              type: 'auth:challenge',
              payload: { nonce: client.pendingChallenge.nonce },
            })
            console.log(`[WS] Client ${client.id} federation auth: challenge issued`)
            break
          }

          if (wantsFederation && proof) {
            // Leg 2: verify the signed challenge through the identity-resolver
            // registry (device-key today; SSO/internet resolvers plug in later).
            const identity = consumeChallengeAndResolve(client, proof)
            if (!identity) {
              sendToClient(client, { type: 'auth:failed', error: 'Invalid identity proof' })
              console.warn(`[WS] Client ${client.id} federation auth: proof rejected`)
              setTimeout(() => client.ws.close(), 100)
              break
            }
            client.authenticated = true
            client.credential = {
              type: 'office-member',
              officeId: cred.officeId,
              scope: cred.scope,
              nodeId: identity.id,
            }
            sendToClient(client, { type: 'auth:success' })
            console.log(`[WS] Client ${client.id} authenticated (office node ${identity.id})`)
            break
          }

          // Bearer-only office session (viewer): may subscribe to its office's
          // events and read via the scoped HTTP routes, but holds NO proven node
          // identity — it can never speak federation frames (gated below).
          client.authenticated = true
          client.credential = {
            type: 'office-member',
            officeId: cred.officeId,
            scope: cred.scope,
          }
          sendToClient(client, { type: 'auth:success' })
          console.log(`[WS] Client ${client.id} authenticated (office viewer)`)
          break
        }
      } else if (typeof token === 'string') {
        const result = webSocketAuthResult(token, client.ip, !!client.remoteUser)
        if (result === 'locked' && client.remoteUser) {
          client.ws.close(1013, 'Try again later')
          break
        }
        if (result === 'accepted') {
          client.authenticated = true
          client.credential = { type: 'remote-control' }
          sendToClient(client, { type: 'auth:success', payload: { browserLive: true, browserCredentials: isServerMode() } })
          console.log(`[WS] Client ${client.id} authenticated successfully`)
          break
        }
      }
      // Roster re-entry (federation only). A node whose invite token can no
      // longer be verified HERE — it was signed by a lost creator's key, e.g. a
      // survivor dialing a newly-elected authority — is re-admitted when its
      // PROVEN identity is already an admitted node of the office in the local
      // ledger. Never a first admission: an identity with no node row is refused.
      if (
        message.payload?.federation === true &&
        typeof message.payload?.officeId === 'string' &&
        message.payload.officeId
      ) {
        const reentryOfficeId: string = message.payload.officeId
        const proof: unknown = message.payload?.proof
        if (!proof) {
          client.pendingChallenge = {
            nonce: randomBytes(32).toString('base64'),
            issuedAt: Date.now(),
          }
          sendToClient(client, {
            type: 'auth:challenge',
            payload: { nonce: client.pendingChallenge.nonce },
          })
          console.log(`[WS] Client ${client.id} roster re-entry: challenge issued office=${reentryOfficeId}`)
          break
        }
        const identity = consumeChallengeAndResolve(client, proof)
        const admitted = identity ? resolveReentrySession(reentryOfficeId, identity.id) : null
        if (!identity || !admitted) {
          sendToClient(client, { type: 'auth:failed', error: 'Invalid identity proof' })
          console.warn(`[WS] Client ${client.id} roster re-entry rejected office=${reentryOfficeId}`)
          setTimeout(() => client.ws.close(), 100)
          break
        }
        client.authenticated = true
        client.credential = {
          type: 'office-member',
          officeId: reentryOfficeId,
          scope: admitted.scope,
          nodeId: identity.id,
        }
        sendToClient(client, { type: 'auth:success' })
        console.log(`[WS] Client ${client.id} re-admitted (office node ${identity.id})`)
        break
      }
      if (client.remoteUser) {
        client.ws.close(4001, 'Relay session expired')
        break
      }
      sendToClient(client, { type: 'auth:failed', error: 'Invalid token' })
      console.log(`[WS] Client ${client.id} authentication failed`)
      // Close connection after failed auth
      setTimeout(() => client.ws.close(), 100)
      break
    }

    case 'subscribe':
      // Subscribe to conversation events (requires authentication)
      if (!client.authenticated) {
        sendToClient(client, { type: 'error', error: 'Not authenticated' })
        break
      }
      if (message.payload?.conversationId) {
        const conversationId: string = message.payload.conversationId
        // Office-member clients may only subscribe to their own office's team
        // session keys — never an arbitrary session's agent:* stream.
        if (
          client.credential?.type === 'office-member' &&
          !isOfficeConversation(conversationId, client.credential.officeId)
        ) {
          sendToClient(client, { type: 'error', error: 'Subscription not permitted' })
          break
        }
        client.subscriptions.add(conversationId)
        recordClientDetail(client)
        console.log(`[WS] Client ${client.id} subscribed to ${conversationId}`)
      }
      break

    case 'unsubscribe':
      // Unsubscribe from conversation events
      if (message.payload?.conversationId) {
        client.subscriptions.delete(message.payload.conversationId)
        recordClientDetail(client)
      }
      break

    case 'federation':
      // Federation control/activity frames from a joiner node. Only authenticated
      // office-member sessions with a PROVEN node identity may speak federation
      // (bearer-only viewers cannot — the invite link alone must never let its
      // holder inject frames), and only for their own office (the inbound handler
      // + coordinator re-verify the frame's officeId).
      if (
        !client.authenticated ||
        client.credential?.type !== 'office-member' ||
        !client.credential.officeId ||
        !client.credential.nodeId
      ) {
        sendToClient(client, { type: 'error', error: 'Federation not permitted' })
        break
      }
      try {
        federationInbound?.({ clientId: client.id, officeId: client.credential.officeId, frame: message.payload })
      } catch (err) {
        console.error('[WS] federation inbound handler error:', err)
      }
      break

    case 'ping':
      sendToClient(client, { type: 'pong' })
      break

    case 'terminal-input':
      // Low-latency remote keyboard → pty. Authenticated clients only.
      if (!client.authenticated) {
        sendToClient(client, { type: 'error', error: 'Not authenticated' })
        break
      }
      if (message.payload?.sessionId && typeof message.payload.data === 'string') {
        void import('../services/ai-terminal').then(({ terminalInput }) => {
          terminalInput(message.payload.sessionId, message.payload.data)
        })
      }
      break

    case 'terminal-resize': {
      if (!client.authenticated) {
        sendToClient(client, { type: 'error', error: 'Not authenticated' })
        break
      }
      const cols = Number(message.payload?.cols)
      const rows = Number(message.payload?.rows)
      if (
        typeof message.payload?.sessionId === 'string' &&
        Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0
      ) {
        void import('../services/ai-terminal').then(({ terminalResize }) => {
          terminalResize(message.payload.sessionId, cols, rows)
        })
      }
      break
    }

    // Remote viewer flow control: an attached viewer's rendered-char acks gate
    // the pty's output rate (see ai-terminal/flow-control.ts). The client id is
    // the viewer id, so a dropped connection detaches everything it gated.
    case 'terminal-attach':
      if (!client.authenticated) {
        sendToClient(client, { type: 'error', error: 'Not authenticated' })
        break
      }
      if (typeof message.payload?.sessionId === 'string') {
        void import('../services/ai-terminal').then(({ terminalViewerAttach }) => {
          terminalViewerAttach(message.payload.sessionId, client.id)
        })
      }
      break

    case 'terminal-detach':
      if (!client.authenticated) break
      if (typeof message.payload?.sessionId === 'string') {
        void import('../services/ai-terminal').then(({ terminalViewerDetach }) => {
          terminalViewerDetach(message.payload.sessionId, client.id)
        })
      }
      break

    case 'terminal-ack': {
      if (!client.authenticated) break
      const charCount = Number(message.payload?.charCount)
      if (typeof message.payload?.sessionId === 'string' && Number.isFinite(charCount)) {
        void import('../services/ai-terminal').then(({ terminalViewerAck }) => {
          terminalViewerAck(message.payload.sessionId, client.id, charCount)
        })
      }
      break
    }

    // Watching a browser page this client cannot host itself. Frames go only to
    // the client that asked, so delivery is per-client rather than broadcast,
    // and a failed send is how the stream learns this viewer is gone.
    case 'browser-live-attach': {
      if (!client.authenticated) {
        sendToClient(client, { type: 'error', error: 'Not authenticated' })
        break
      }
      const viewId = message.payload?.viewId
      if (typeof viewId !== 'string') break
      if (!mayUseBrowserLive(client)) {
        sendEventToClient(client.id, 'browser:live-stopped', { viewId, reason: 'unavailable' })
        break
      }
      const attachments = client.browserAttachments ??= new Map()
      if (attachments.has(viewId)) break
      const attachment: { viewerId: string; detach?: () => void } = { viewerId: uuidv4() }
      attachments.set(viewId, attachment)
      const isCurrent = () => currentBrowserAttachment(client, viewId) === attachment
      const forget = (reason: 'gone' | 'unavailable') => {
        if (!isCurrent()) return
        attachments.delete(viewId)
        sendEventToClient(client.id, 'browser:live-stopped', { viewId, reason })
      }
      void Promise.all([import('../services/browser-live'), import('../services/ai-browser')]).then(([live, { isLiveConversationPage }]) => {
        if (!isCurrent()) return
        if (!isLiveConversationPage(viewId) || !live.browserLiveAttach(viewId, {
          viewerId: attachment.viewerId,
          isCurrent,
          frame: (frame) => {
            if (!isCurrent()) return false
            const delivered = sendEventToClient(client.id, 'browser:live-frame', frame as unknown as Record<string, unknown>)
            if (!delivered) attachments.delete(viewId)
            return delivered
          },
          stopped: (stopped) => {
            if (!isCurrent()) return
            attachments.delete(viewId)
            sendEventToClient(client.id, 'browser:live-stopped', stopped as unknown as Record<string, unknown>)
          },
        })) {
          forget('gone')
          return
        }
        attachment.detach = () => live.browserLiveDetach(viewId, attachment.viewerId)
      }).catch(() => {
        console.warn(`[WS] Could not start browser attachment for ${client.id}`)
        forget('unavailable')
      })
      break
    }

    case 'browser-live-detach': {
      if (!mayUseBrowserLive(client)) break
      const viewId = message.payload?.viewId
      if (typeof viewId !== 'string') break
      const attachment = client.browserAttachments?.get(viewId)
      client.browserAttachments?.delete(viewId)
      attachment?.detach?.()
      break
    }

    case 'browser-live-ack': {
      if (!mayUseBrowserLive(client)) break
      const viewId = message.payload?.viewId
      const seq = message.payload?.seq
      if (typeof viewId !== 'string' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) break
      const attachment = currentBrowserAttachment(client, viewId)
      if (!attachment?.detach) break
      void import('../services/browser-live').then(({ browserLiveAck }) => {
        if (currentBrowserAttachment(client, viewId) === attachment) browserLiveAck(viewId, attachment.viewerId, seq)
      }).catch(() => { /* nothing was streaming */ })
      break
    }

    case 'browser-live-detail': {
      if (!mayUseBrowserLive(client)) break
      const viewId = message.payload?.viewId
      if (typeof viewId !== 'string') break
      const scope = message.payload?.scope === 'page' ? 'page' : 'screen'
      const attachment = currentBrowserAttachment(client, viewId)
      if (!attachment?.detach) break
      void import('../services/browser-live').then(({ browserLiveRequestDetail }) => {
        if (currentBrowserAttachment(client, viewId) === attachment) browserLiveRequestDetail(viewId, attachment.viewerId, scope)
      }).catch(() => { /* nothing was streaming */ })
      break
    }

    case 'browser-live-input': {
      if (!mayUseBrowserLive(client)) break
      const viewId = message.payload?.viewId
      if (typeof viewId !== 'string') break
      const attachment = currentBrowserAttachment(client, viewId)
      if (!attachment?.detach) break
      void import('../services/browser-live').then(({ browserLiveInput }) => {
        if (currentBrowserAttachment(client, viewId) === attachment) browserLiveInput(viewId, attachment.viewerId, message.payload?.input)
      }).catch(() => { /* nothing was streaming */ })
      break
    }

    default:
      console.log(`[WS] Unknown message type: ${message.type}`)
  }
}

/**
 * Whether a client may watch or operate a browser page. A page shows whatever
 * the AI has signed into, so watching is as privileged as operating: only the
 * install's owner (remote-control) qualifies. An office-member session is a
 * peer node or a team viewer and never reaches a page, whatever view id it
 * names.
 */
function mayUseBrowserLive(client: WebSocketClient): boolean {
  return client.authenticated && client.credential?.type === 'remote-control'
}

function currentBrowserAttachment(client: WebSocketClient, viewId: string) {
  if (!mayUseBrowserLive(client) || clients.get(client.id) !== client || client.ws.readyState !== WebSocket.OPEN) return
  return client.browserAttachments?.get(viewId)
}

/**
 * Record what a remote viewer renders in detail. Office-member clients are
 * peer nodes, whose watching federation tracks itself.
 */
function recordClientDetail(client: WebSocketClient): void {
  if (client.credential?.type === 'office-member') return
  setDetailConversations(`ws:${client.id}`, client.subscriptions)
}

/**
 * Send message to a specific client
 */
function sendToClient(client: WebSocketClient, message: object): void {
  if (client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify(message))
  }
}

/**
 * Broadcast event to all subscribed clients
 * This is called from agent.service.ts
 */
export function broadcastToWebSocket(
  channel: string,
  data: Record<string, unknown>
): void {
  const conversationId = data.conversationId
  if (typeof conversationId !== 'string' || conversationId.length === 0) {
    // This function is strictly conversation-scoped. Missing conversationId would otherwise
    // silently drop events (no client can be subscribed to "undefined").
    console.warn(`[WS] broadcastToWebSocket called without conversationId for channel: ${channel}`)
    return
  }

  for (const client of Array.from(clients.values())) {
    if (!client.authenticated) continue
    // Office peers (joiner nodes) receive only what they subscribed to: their
    // federation leg consumes no status events. Viewers get the rule shared with
    // IPC — detail for subscribed conversations, status for all.
    const delivered = client.credential?.type === 'office-member'
      ? client.subscriptions.has(conversationId)
      : shouldDeliverAgentEvent(channel, conversationId, client.subscriptions, data)
    if (!delivered) continue
    // Defense-in-depth on top of the subscription gate: an office-member client
    // can NEVER receive an arbitrary session's stream, only its own office's
    // team sessions.
    if (
      client.credential?.type === 'office-member' &&
      !isOfficeConversation(conversationId, client.credential.officeId)
    ) {
      continue
    }
    sendToClient(client, {
      type: 'event',
      channel,
      data
    })
  }
}

/**
 * Broadcast to all authenticated clients (for global events). Returns how many
 * clients it was sent to.
 */
export function broadcastToAll(channel: string, data: Record<string, unknown>): number {
  let sent = 0
  for (const client of Array.from(clients.values())) {
    if (!client.authenticated) continue
    // Office-member clients receive only office-scoped events belonging to their
    // own office. Global events carry teamId (team:updated/blackboard/message);
    // an absent or foreign teamId is dropped — default deny.
    if (client.credential?.type === 'office-member') {
      if (data.teamId !== client.credential.officeId) continue
    }
    sendToClient(client, {
      type: 'event',
      channel,
      data
    })
    sent++
  }
  return sent
}

/**
 * Get connected client count
 */
/**
 * Connected remote clients for the settings display: identity (relay user
 * when tunneled, else just the address), user agent and connect time.
 */
export function getClientDetails(): Array<{
  id: string
  ip: string
  remoteUser: string | null
  userAgent: string
  connectedAt: number
  authenticated: boolean
}> {
  return Array.from(clients.values())
    .map(c => ({
      id: c.id,
      ip: c.ip,
      remoteUser: c.remoteUser,
      userAgent: c.userAgent,
      connectedAt: c.connectedAt,
      authenticated: c.authenticated,
    }))
    // Stable display order regardless of Map insertion order: newest
    // connection first, ties broken by id. Without this the list order
    // flips when clients disconnect and reconnect (e.g. toggling the
    // tunnel drops and re-adds them), which reads as a shuffled list.
    .sort((a, b) => b.connectedAt - a.connectedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function getClientCount(): number {
  return clients.size
}

/**
 * Get authenticated client count
 */
export function disconnectRemoteControlClients(): void {
  for (const client of clients.values()) {
    if (client.credential?.type !== 'remote-control') continue
    client.authenticated = false
    client.ws.close(client.remoteUser ? 4001 : 1008, 'Access code changed')
  }
}

export function getAuthenticatedClientCount(): number {
  let count = 0
  for (const client of Array.from(clients.values())) {
    if (client.authenticated) count++
  }
  return count
}

/**
 * Shutdown WebSocket server
 */
export function shutdownWebSocket(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
  if (wss) {
    for (const client of Array.from(clients.values())) {
      releaseBrowserAttachments(client)
      client.ws.close()
    }
    clients.clear()
    wss.close()
    wss = null
    console.log('[WS] WebSocket server shutdown')
  }
}
