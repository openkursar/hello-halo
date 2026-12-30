/**
 * Unit tests for apps/runtime/im-channels/feishu-bot.provider.
 *
 * The provider is the whole contract surface ImChannelManager and
 * dispatch-inbound see, so these pin the behaviours whose failure is invisible
 * from the outside:
 *
 *   1. validateConfig rejects an App ID of the wrong shape. The SDK refuses such
 *      an ID with a log line only, which in the UI looks like a bot that simply
 *      never connects.
 *   2. credentialId answers with the App ID — Feishu delivers each event to ONE
 *      connection, so two instances sharing an app split traffic at random.
 *   3. Inbound translation produces the normalized shape dispatch-inbound reads,
 *      including media staged to disk and inlined for the model.
 *   4. A group chat's display name is resolved once and cached.
 *   5. A failed quote-reply retries as a plain send before surfacing an error —
 *      a recalled parent message must not swallow the answer.
 *   6. start()/stop() never throw, stop() is idempotent, and the connection
 *      state maps onto the shared vocabulary.
 *
 * The Feishu SDK is fully mocked: no network, no credentials.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type {
  ImChannelInstance,
  ImChannelProvider,
} from '../../../../../src/shared/types/im-channel'
import type { InboundMessage, ReplyHandle } from '../../../../../src/shared/types/inbound-message'
import { imagesForVision } from '../../../../../src/main/apps/runtime/im-channels/inbound-image'

vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => globalThis.__HALO_TEST_DIR__ },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  nativeImage: { createFromBuffer: () => ({
    isEmpty: () => false, toBitmap: () => Buffer.from([0, 0, 0, 255]), toJPEG: () => Buffer.from('ffd8ffd9', 'hex'),
  }) },
}))

const resolveProxyAgentMock = vi.fn(async (): Promise<unknown> => undefined)
vi.mock('../../../../../src/main/services/proxy-fetch', () => ({
  resolveProxyAgent: () => resolveProxyAgentMock(),
  resolveProxyDialAgent: () => resolveProxyAgentMock(),
}))

const notifyAppEventMock = vi.fn()
vi.mock('../../../../../src/main/services/notification.service', () => ({
  notifyAppEvent: (...args: unknown[]) => notifyAppEventMock(...args),
}))

const staged: { dir: string; filename: string; bytes: number; pruneOlderThanMs?: number }[] = []
vi.mock('../../../../../src/main/apps/runtime/im-channels/media-temp-files', () => ({
  stageMediaFile: async (dir: string, filename: string, data: Buffer, pruneOlderThanMs?: number) => {
    staged.push({ dir, filename, bytes: data.byteLength, pruneOlderThanMs })
    return { localPath: `${dir}/${filename}`, filename }
  },
  pruneMediaTempDir: () => 0,
}))

/** Handles registered by the provider, so a test can emit SDK events. */
interface FakeChannel {
  /** Options the provider passed to createLarkChannel. */
  createOptions: Record<string, unknown> | undefined
  handlers: Record<string, (payload?: unknown) => unknown>
  connectCount: number
  disconnectCount: number
  state: 'idle' | 'connecting' | 'reconnecting' | 'connected' | 'failed'
  sends: { to: string; input: unknown; opts?: { replyTo?: string } }[]
  streams: { to: string; opts?: { replyTo?: string } }[]
  policyUpdates: Record<string, unknown>[]
  chatInfoCalls: string[]
  /** Reject the next N sends that carry replyTo. */
  failQuoted: number
  failAllSends: boolean
  connectRejects: boolean
  /** What a refused connect() throws; a generic failure when unset. */
  connectError: unknown
  /** When set, connect() waits on it before building its WebSocket client. */
  held?: Promise<'up' | 'ws-timeout'>
  /** Built by connect() once the bot identity is known, like LarkChannel.rawWsClient. */
  rawWsClient?: { close: ReturnType<typeof vi.fn> }
  on(name: string, handler: (payload?: unknown) => unknown): () => void
  connect(): Promise<void>
  disconnect(): Promise<void>
  getConnectionStatus(): { state: string; reconnectAttempts: number }
  send(to: string, input: unknown, opts?: { replyTo?: string }): Promise<unknown>
  stream(to: string, input: unknown, opts?: { replyTo?: string }): Promise<unknown>
  updatePolicy(partial: Record<string, unknown>): void
  getChatInfo(chatId: string): Promise<{ chatId: string; name?: string; chatType: string }>
  chatInfoName: string | undefined
  downloadResource(fileKey: string, type: string): Promise<Buffer>
  nextResourceBytes: Buffer
  resourceRequests: { messageId: string; fileKey: string; type: string }[]
  resourceError?: { code: number; msg: string }
  contactName?: string
  contactError?: { code: number; msg: string }
  contactCalls: number
  rawClient: {
    contact: {
      v3: {
        user: {
          get: (payload: {
            path: { user_id: string }
            params: { user_id_type: string }
          }) => Promise<{ data?: { user?: { name?: string } } }>
        }
      }
    }
    im: {
      v1: {
        messageResource: {
          get: (payload: {
            path: { message_id: string; file_key: string }
            params: { type: string }
          }) => Promise<{ getReadableStream: () => NodeJS.ReadableStream }>
        }
      }
    }
  }
}

vi.mock('@larksuiteoapi/node-sdk', () => {
  const registry: FakeChannel[] = []
  // Set by a test before the provider builds its next channel, so a connect
  // failure can be staged for a channel object the test does not hold yet.
  const failNextConnect = { value: false }
  const nextConnectError = { value: undefined as unknown }
  // Per new channel, in order: undefined connects, anything else is thrown.
  // Takes precedence over failNextConnect while it has entries.
  const connectScript: unknown[] = []
  const holdNextConnect = { value: undefined as Promise<'up' | 'ws-timeout'> | undefined }

  function createLarkChannel(opts?: Record<string, unknown>): FakeChannel {
    const scripted = connectScript.length > 0 ? { outcome: connectScript.shift() } : undefined
    const held = holdNextConnect.value
    holdNextConnect.value = undefined
    const channel: FakeChannel = {
      createOptions: opts,
      handlers: {},
      connectCount: 0,
      disconnectCount: 0,
      state: 'idle',
      sends: [],
      streams: [],
      policyUpdates: [],
      chatInfoCalls: [],
      failQuoted: 0,
      failAllSends: false,
      connectRejects: scripted ? scripted.outcome !== undefined : failNextConnect.value,
      connectError: scripted ? scripted.outcome : nextConnectError.value,
      held,
      on(name, handler) {
        channel.handlers[name] = handler
        return () => { delete channel.handlers[name] }
      },
      async connect() {
        channel.connectCount++
        if (channel.held) {
          // Like LarkChannel: the bot identity (tenant token) comes first, and
          // only then is the WebSocket client built and started.
          const outcome = await channel.held
          channel.rawWsClient = { close: vi.fn() }
          if (outcome === 'ws-timeout') throw new Error('WebSocket handshake did not complete within 15000ms')
          channel.state = 'connected'
          return
        }
        if (channel.connectRejects) {
          channel.state = 'failed'
          throw channel.connectError ?? new Error('invalid app secret')
        }
        channel.state = 'connected'
      },
      async disconnect() {
        channel.disconnectCount++
        channel.state = 'idle'
      },
      getConnectionStatus() {
        return { state: channel.state, reconnectAttempts: 0 }
      },
      async send(to, input, opts) {
        if (channel.failAllSends) throw new Error('send refused')
        if (opts?.replyTo && channel.failQuoted > 0) {
          channel.failQuoted--
          throw new Error('parent message was recalled')
        }
        channel.sends.push({ to, input, opts })
        return { messageId: 'om_sent' }
      },
      async stream(to, input, opts) {
        channel.streams.push({ to, opts })
        const producer = (input as { markdown: (c: unknown) => Promise<void> }).markdown
        await producer({ setContent: async () => undefined })
        return { messageId: 'om_stream' }
      },
      updatePolicy(partial) {
        channel.policyUpdates.push(partial)
      },
      async getChatInfo(chatId) {
        channel.chatInfoCalls.push(chatId)
        return { chatId, name: channel.chatInfoName, chatType: 'group' }
      },
      chatInfoName: 'Release Room' as string | undefined,
      async downloadResource() {
        return channel.nextResourceBytes
      },
      nextResourceBytes: Buffer.from('binary-bytes'),
      resourceRequests: [],
      resourceError: undefined,
      contactName: undefined,
      contactError: undefined,
      contactCalls: 0,
      rawClient: {
        contact: {
          v3: {
            user: {
              get: async () => {
                channel.contactCalls++
                if (channel.contactError) {
                  // eslint-disable-next-line @typescript-eslint/no-require-imports
                  const { Readable } = require('stream')
                  throw Object.assign(new Error('Request failed with status code 400'), {
                    response: { data: Readable.from([Buffer.from(JSON.stringify(channel.contactError))]) },
                  })
                }
                return { data: { user: { name: channel.contactName } } }
              },
            },
          },
        },
        im: {
          v1: {
            messageResource: {
              get: async (payload: {
                path: { message_id: string; file_key: string }
                params: { type: string }
              }) => {
                channel.resourceRequests.push({
                  messageId: payload.path.message_id,
                  fileKey: payload.path.file_key,
                  type: payload.params.type,
                })
                if (channel.resourceError) {
                  // Downloads stream, so a rejection arrives with its body
                  // unread — the shape the real client produces.
                  // eslint-disable-next-line @typescript-eslint/no-require-imports
                  const { Readable } = require('stream')
                  throw Object.assign(new Error('Request failed with status code 400'), {
                    response: { data: Readable.from([Buffer.from(JSON.stringify(channel.resourceError))]) },
                  })
                }
                const bytes = channel.nextResourceBytes
                return {
                  getReadableStream: () => {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports
                    const { Readable } = require('stream')
                    return Readable.from([bytes])
                  },
                }
              },
            },
          },
        },
      },
    }
    registry.push(channel)
    return channel
  }

  return {
    createLarkChannel,
    defaultHttpInstance: { defaults: {} as Record<string, unknown> },
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
    __channels: registry,
    __failNextConnect: failNextConnect,
    __nextConnectError: nextConnectError,
    __connectScript: connectScript,
    __holdNextConnect: holdNextConnect,
  }
})

const sdk = await import('@larksuiteoapi/node-sdk')
const { FeishuBotProvider } = await import(
  '../../../../../src/main/apps/runtime/im-channels/feishu-bot.provider'
)
const { ImChannelManager } = await import('../../../../../src/main/apps/runtime/im-channels/manager')

const VALID_APP_ID = 'cli_a1b2c3d4e5f60718'

function registry(): FakeChannel[] {
  return (sdk as unknown as { __channels: FakeChannel[] }).__channels
}

/** Outcomes for the next channels' connect(), in order: undefined connects, an error is thrown. */
function scriptConnects(...outcomes: unknown[]): void {
  ;(sdk as unknown as { __connectScript: unknown[] }).__connectScript.splice(0, Infinity, ...outcomes)
}

/** Hold the next channel's connect() in its bot-identity step until released. */
function holdNextConnect(): (outcome: 'up' | 'ws-timeout') => void {
  let release!: (outcome: 'up' | 'ws-timeout') => void
  ;(sdk as unknown as { __holdNextConnect: { value: Promise<'up' | 'ws-timeout'> } }).__holdNextConnect.value =
    new Promise((resolve) => { release = resolve })
  return release
}

function failNextConnect(value: boolean, error?: unknown): void {
  ;(sdk as unknown as { __failNextConnect: { value: boolean } }).__failNextConnect.value = value
  ;(sdk as unknown as { __nextConnectError: { value: unknown } }).__nextConnectError.value = value ? error : undefined
}

/**
 * The error chain the real SDK produces when the first connect cannot get a
 * tenant token (recorded against open.feishu.cn: HTTP 200, code 10014 for both
 * an unknown App ID and a wrong App Secret).
 */
function botIdentityError(cause: Error): Error {
  return Object.assign(
    new Error('could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function'),
    { name: 'LarkChannelError', code: 'not_connected', cause },
  )
}

/** The WebSocket endpoint's answer, as LarkChannel.connect() rejects with it. */
function wsEndpointError(code: number, msg: string): Error {
  return Object.assign(
    new Error(`WebSocket connect failed: pullConnectConfig failed: code=${code}, msg=${msg}`),
    { name: 'LarkChannelError', code: 'not_connected' },
  )
}

function latestChannel(): FakeChannel {
  const list = registry()
  return list[list.length - 1]
}

interface Started {
  provider: ImChannelProvider
  instance: ImChannelInstance
  channel: FakeChannel
  inbound: { msg: InboundMessage; reply: ReplyHandle }[]
}

async function startInstance(config: Record<string, unknown> = {}): Promise<Started> {
  const provider = new FeishuBotProvider()
  const instance = provider.createInstance('inst-1', {
    appId: VALID_APP_ID,
    appSecret: 'secret',
    domain: 'feishu',
    requireMention: true,
    quoteReply: true,
    ...config,
  })
  const inbound: { msg: InboundMessage; reply: ReplyHandle }[] = []
  instance.onInbound((msg, reply) => { inbound.push({ msg, reply }) })
  instance.start()
  // openChannel() awaits the proxy lookup before constructing the channel.
  await flushMicrotasks()
  return { provider, instance, channel: latestChannel(), inbound }
}

/** Let the provider's async channel open settle. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_sender',
    senderName: 'Dong',
    content: 'hello there',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1_700_000_000_000,
    ...overrides,
  }
}

async function emitMessage(started: Started, msg: Record<string, unknown>): Promise<void> {
  await started.channel.handlers.message?.(msg)
}

// The provider loads the SDK with its first channel. Opening one here puts
// every test on the steady state, where a channel opens within the microtasks
// startInstance() flushes.
beforeAll(async () => {
  const instance = new FeishuBotProvider().createInstance('sdk-warm-up', {
    appId: VALID_APP_ID,
    appSecret: 'secret',
    domain: 'feishu',
  })
  instance.start()
  await vi.waitFor(() => expect(registry().length).toBeGreaterThan(0))
  instance.stop()
})

beforeEach(() => {
  registry().length = 0
  staged.length = 0
  notifyAppEventMock.mockClear()
  failNextConnect(false)
})

describe('FeishuBotProvider — contract', () => {
  const provider = new FeishuBotProvider()

  it('declares itself as the feishu-bot plugin', () => {
    expect(provider.type).toBe('feishu-bot')
    expect(provider.direction).toBe('bidirectional')
    expect(provider.defaultConfig).toMatchObject({ domain: 'feishu', requireMention: true })
  })

  it('rejects an App ID of the wrong shape', () => {
    expect(provider.validateConfig({ appId: '', appSecret: 's' })).toMatch(/App ID is required/)
    expect(provider.validateConfig({ appId: 'not-an-app-id', appSecret: 's' })).toMatch(/cli_/)
    expect(provider.validateConfig({ appId: VALID_APP_ID })).toMatch(/App Secret/)
    expect(provider.validateConfig({ appId: VALID_APP_ID, appSecret: 's', domain: 'slack' }))
      .toMatch(/feishu.*lark/)
    expect(provider.validateConfig({ appId: VALID_APP_ID, appSecret: 's' })).toBeNull()
  })

  it('identifies the credential by App ID so one app cannot back two digital humans', () => {
    expect(provider.credentialId?.({ appId: VALID_APP_ID })).toBe(VALID_APP_ID)
    expect(provider.credentialId?.({ appId: '  ' })).toBeUndefined()
    expect(provider.credentialId?.({})).toBeUndefined()
  })

  it('marks only the preference fields as hot-updatable', () => {
    expect(provider.hotUpdatableConfigKeys).toEqual(['requireMention', 'quoteReply'])
  })
})

describe('FeishuBotProvider — lifecycle', () => {
  it('connects on start and reports connection state', async () => {
    const started = await startInstance()
    expect(started.channel.connectCount).toBe(1)
    expect(started.instance.isConnected()).toBe(true)
    expect(started.instance.getConnectionState?.()).toBe('online')
  })

  it('does not open a connection without credentials', async () => {
    const provider = new FeishuBotProvider()
    const instance = provider.createInstance('inst-2', { appId: '', appSecret: '' })
    const before = registry().length
    expect(() => instance.start()).not.toThrow()
    await flushMicrotasks()
    expect(registry().length).toBe(before)
    expect(instance.isConnected()).toBe(false)
  })

  it('reports a link that was up and is being brought back as reconnecting, never offline', async () => {
    const started = await startInstance()
    started.channel.state = 'reconnecting'
    expect(started.instance.getConnectionState?.()).toBe('reconnecting')
    started.channel.state = 'failed'
    expect(started.instance.getConnectionState?.()).toBe('reconnecting')
    started.instance.stop()
    expect(started.instance.getConnectionState?.()).toBe('offline')
  })

  it('notifies the user once when the connection cannot be established', async () => {
    failNextConnect(true)
    const provider = new FeishuBotProvider()
    const instance = provider.createInstance('inst-3', {
      appId: VALID_APP_ID,
      appSecret: 'wrong',
    })
    instance.start()
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))

    expect(notifyAppEventMock).toHaveBeenCalledTimes(1)
    // Still being retried, so it reads as connecting with the reason attached.
    expect(instance.getConnectionState?.()).toBe('connecting')
    expect(instance.getLinkStatus?.()?.lastError).toContain('invalid app secret')
    instance.stop()
    failNextConnect(false)
  })

  it('rebuilds the channel after a failed first connect (the SDK has no loop yet)', async () => {
    vi.useFakeTimers()
    try {
      failNextConnect(true)
      const provider = new FeishuBotProvider()
      const instance = provider.createInstance('inst-retry', {
        appId: VALID_APP_ID,
        appSecret: 'secret',
      })
      instance.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(registry()).toHaveLength(1)

      // The retry must build a NEW channel object, because a channel whose
      // connect() failed before the handshake owns no reconnect loop.
      failNextConnect(false)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(registry().length).toBeGreaterThan(1)
      expect(latestChannel().connectCount).toBe(1)
      expect(instance.isConnected()).toBe(true)

      instance.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rebuilds the channel when the SDK reports a terminal link failure', async () => {
    vi.useFakeTimers()
    try {
      const started = await startInstance()
      const before = registry().length
      started.channel.state = 'failed'
      started.channel.handlers.error?.({ code: 'not_connected', message: 'gave up' })

      await vi.advanceTimersByTimeAsync(15_000)
      expect(registry().length).toBe(before + 1)

      started.instance.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops retrying once the instance is stopped', async () => {
    vi.useFakeTimers()
    try {
      failNextConnect(true)
      const provider = new FeishuBotProvider()
      const instance = provider.createInstance('inst-retry-stop', {
        appId: VALID_APP_ID,
        appSecret: 'secret',
      })
      instance.start()
      await vi.advanceTimersByTimeAsync(0)
      const afterStart = registry().length

      instance.stop()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(registry().length).toBe(afterStart)
    } finally {
      failNextConnect(false)
      vi.useRealTimers()
    }
  })

  it('closes the WebSocket client of a channel that never finished connecting', async () => {
    // LarkChannel.disconnect() does nothing before the first handshake, while
    // its WebSocket client keeps redialling on its own and, once through, takes
    // a share of the app's event deliveries with no handler left.
    vi.useFakeTimers()
    try {
      failNextConnect(true)
      const provider = new FeishuBotProvider()
      const instance = provider.createInstance('inst-zombie', {
        appId: VALID_APP_ID,
        appSecret: 'secret',
      })
      instance.start()
      await vi.advanceTimersByTimeAsync(0)
      const failed = latestChannel() as FakeChannel & { rawWsClient?: { close: ReturnType<typeof vi.fn> } }
      failed.rawWsClient = { close: vi.fn() }

      failNextConnect(false)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(latestChannel()).not.toBe(failed)
      expect(failed.rawWsClient.close).toHaveBeenCalledWith({ force: true })
      instance.stop()
    } finally {
      failNextConnect(false)
      vi.useRealTimers()
    }
  })

  describe('a channel replaced while still fetching its bot identity', () => {
    // LarkChannel builds its WebSocket client only after the tenant token
    // arrives, so a teardown in that step has nothing to close yet; the client
    // that opens afterwards has no handlers and would take a share of the
    // app's events and drop them.
    it('closes the WebSocket that opens after the replacement', async () => {
      vi.useFakeTimers()
      try {
        const release = holdNextConnect()
        const started = await startInstance()
        const stale = started.channel
        started.instance.reconnect()
        await vi.advanceTimersByTimeAsync(0)
        expect(latestChannel()).not.toBe(stale)
        expect(started.instance.getConnectionState?.()).toBe('online')
        const disconnectsBefore = stale.disconnectCount

        release('up')
        await vi.advanceTimersByTimeAsync(0)
        expect(stale.rawWsClient?.close).toHaveBeenCalledWith({ force: true })
        expect(stale.disconnectCount).toBe(disconnectsBefore + 1)
        expect(started.instance.getConnectionState?.()).toBe('online')
        started.instance.stop()
      } finally {
        vi.useRealTimers()
      }
    })

    it('closes the WebSocket client of a replaced channel whose handshake then times out', async () => {
      // The SDK rejects connect() after 15 s but its client keeps redialling.
      vi.useFakeTimers()
      try {
        const release = holdNextConnect()
        const started = await startInstance()
        const stale = started.channel
        started.instance.stop()

        release('ws-timeout')
        await vi.advanceTimersByTimeAsync(0)
        expect(stale.rawWsClient?.close).toHaveBeenCalledWith({ force: true })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('rebuilds a link the SDK has not brought back within 45 s, without cutting a quick reconnect short', async () => {
    vi.useFakeTimers()
    try {
      const started = await startInstance()
      const before = registry().length

      started.channel.state = 'reconnecting'
      started.channel.handlers.reconnecting?.()
      expect(started.instance.getConnectionState?.()).toBe('reconnecting')
      await vi.advanceTimersByTimeAsync(30_000)
      started.channel.state = 'connected'
      started.channel.handlers.reconnected?.()
      expect(started.instance.getConnectionState?.()).toBe('online')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(registry().length).toBe(before)

      started.channel.state = 'reconnecting'
      started.channel.handlers.reconnecting?.()
      await vi.advanceTimersByTimeAsync(45_000 + 1_500)
      expect(registry().length).toBe(before + 1)
      expect(started.instance.getLinkStatus?.()?.drops).toBe(2)
      started.instance.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('rejected credentials', () => {
    it.each([
      ['wrong App Secret', botIdentityError(new Error('failed to get tenant_access_token, code: 10014, msg: app secret invalid'))],
      ['unknown App ID', botIdentityError(new Error('failed to get tenant_access_token, code: 10014, msg: app id not exists'))],
      ['WebSocket endpoint refusing them', wsEndpointError(1000040345, 'app_id or app_secret is invalid')],
    ])('stops retrying on a %s and says why', async (_label, error) => {
      vi.useFakeTimers()
      try {
        failNextConnect(true, error)
        const instance = new FeishuBotProvider().createInstance('inst-cred', {
          appId: VALID_APP_ID,
          appSecret: 'wrong',
        })
        instance.start()
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        expect(instance.getConnectionState?.()).toBe('offline')
        expect(instance.getLinkStatus?.()?.lastError).toContain('App ID or App Secret')

        const attempts = registry().length
        await vi.advanceTimersByTimeAsync(30 * 60_000)
        expect(registry().length).toBe(attempts)
        instance.stop()
      } finally {
        failNextConnect(false)
        vi.useRealTimers()
      }
    })

    it.each([
      ['refused connection', botIdentityError(new Error('connect ECONNREFUSED 203.0.113.10:443'))],
      ['timeout', botIdentityError(new Error('timeout of 15000ms exceeded'))],
      ['busy WebSocket endpoint', wsEndpointError(1000040343, 'internal error')],
    ])('keeps retrying a network failure (%s)', async (_label, error) => {
      vi.useFakeTimers()
      try {
        failNextConnect(true, error)
        const instance = new FeishuBotProvider().createInstance('inst-net', {
          appId: VALID_APP_ID,
          appSecret: 'secret',
        })
        instance.start()
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        expect(instance.getConnectionState?.()).toBe('connecting')
        const attempts = registry().length
        await vi.advanceTimersByTimeAsync(60_000)
        expect(registry().length).toBeGreaterThan(attempts)
        instance.stop()
      } finally {
        failNextConnect(false)
        vi.useRealTimers()
      }
    })

    it('connects again after Reconnect, or once the credentials are corrected', async () => {
      vi.useFakeTimers()
      const manager = new ImChannelManager()
      try {
        manager.registerProvider(new FeishuBotProvider())
        const cfg = {
          id: 'inst-fix',
          type: 'feishu-bot' as const,
          enabled: true,
          appId: 'dh-1',
          config: { appId: VALID_APP_ID, appSecret: 'wrong' },
        }
        failNextConnect(true, botIdentityError(new Error('failed to get tenant_access_token, code: 10014, msg: app secret invalid')))
        manager.applyConfig([cfg as never], () => {})
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('offline')

        // Reconnect retries at once; the platform still refuses, the card says so.
        manager.reconnectInstance('inst-fix')
        await vi.advanceTimersByTimeAsync(0)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('connecting')
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('offline')

        // Reconnect after the secret was fixed on the platform side.
        failNextConnect(false)
        manager.reconnectInstance('inst-fix')
        await vi.advanceTimersByTimeAsync(0)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('online')

        // A corrected secret in Settings: the manager rebuilds the instance.
        failNextConnect(true, botIdentityError(new Error('failed to get tenant_access_token, code: 10014, msg: app secret invalid')))
        manager.applyConfig([{ ...cfg, config: { appId: VALID_APP_ID, appSecret: 'stale' } } as never], () => {})
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('offline')
        failNextConnect(false)
        manager.applyConfig([{ ...cfg, config: { appId: VALID_APP_ID, appSecret: 'right' } } as never], () => {})
        await vi.advanceTimersByTimeAsync(0)
        expect(manager.getInstance('inst-fix')?.getConnectionState?.()).toBe('online')
      } finally {
        manager.stopAll()
        failNextConnect(false)
        vi.useRealTimers()
      }
    })
  })

  describe('the rejection budget', () => {
    const secretRejected = (): Error =>
      botIdentityError(new Error('failed to get tenant_access_token, code: 10014, msg: app secret invalid'))
    const unreachable = (): Error => botIdentityError(new Error('connect ECONNREFUSED 203.0.113.10:443'))

    beforeEach(() => {
      vi.useFakeTimers()
      // No jitter: redials 1, 2, 4, 8, 16, 30, 30 … s apart.
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
    })

    afterEach(() => {
      scriptConnects()
      failNextConnect(false)
      vi.restoreAllMocks()
      vi.useRealTimers()
    })

    function startBot(): { instance: ImChannelInstance; dials: () => number } {
      const before = registry().length
      const instance = new FeishuBotProvider().createInstance('inst-budget', {
        appId: VALID_APP_ID,
        appSecret: 'secret',
      })
      instance.start()
      return { instance, dials: () => registry().length - before }
    }

    it('does not stop on five rejections within the first minute, only on one a minute after the first', async () => {
      // A just-created app may be refused for a while before the platform knows it.
      failNextConnect(true, secretRejected())
      const { instance, dials } = startBot()

      await vi.advanceTimersByTimeAsync(30_000) // rejected at 0, 1, 3, 7, 15 s
      expect(dials()).toBe(5)
      expect(instance.getConnectionState?.()).toBe('connecting')

      await vi.advanceTimersByTimeAsync(40_000) // rejected at 31 s, then at 61 s → stop
      expect(instance.getConnectionState?.()).toBe('offline')
      expect(dials()).toBe(7)

      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(dials()).toBe(7)
      instance.stop()
    })

    it('keeps counting rejections across network failures in between', async () => {
      scriptConnects(
        secretRejected(), secretRejected(), secretRejected(), secretRejected(), // 0, 1, 3, 7 s
        unreachable(), unreachable(), unreachable(), // 15, 31, 61 s
        secretRejected(), // 91 s: the fifth rejection, a minute after the first
      )
      const { instance, dials } = startBot()

      await vi.advanceTimersByTimeAsync(90_000)
      expect(dials()).toBe(7)
      expect(instance.getConnectionState?.()).toBe('connecting')

      await vi.advanceTimersByTimeAsync(5_000)
      expect(dials()).toBe(8)
      expect(instance.getConnectionState?.()).toBe('offline')
      instance.stop()
    })

    it('starts counting again once the bot was connected in between', async () => {
      scriptConnects(
        secretRejected(), secretRejected(), secretRejected(), secretRejected(), // 0, 1, 3, 7 s
        undefined, // 15 s: connected
        ...Array.from({ length: 10 }, secretRejected), // after the drop: 62, 64, 68, 76, 92, 122 s …
      )
      const { instance, dials } = startBot()
      await vi.advanceTimersByTimeAsync(16_000)
      expect(instance.getConnectionState?.()).toBe('online')

      // At 16 s the link drops and the SDK does not bring it back within 45 s.
      const connected = latestChannel()
      connected.state = 'reconnecting'
      connected.handlers.reconnecting?.()

      await vi.advanceTimersByTimeAsync(84_000) // 100 s: five rejections since, at 62 … 92 s
      expect(dials()).toBe(10)
      expect(instance.getConnectionState?.()).toBe('reconnecting')

      await vi.advanceTimersByTimeAsync(26_000) // 126 s: rejected at 122 s, a minute after 62 s → stop
      expect(instance.getConnectionState?.()).toBe('offline')
      expect(dials()).toBe(11)
      instance.stop()
    })
  })

  it('stop() is idempotent and disconnects once', async () => {
    const started = await startInstance()
    started.instance.stop()
    started.instance.stop()
    expect(started.channel.disconnectCount).toBe(1)
  })

  it('applies a requireMention change to the live policy gate', async () => {
    const started = await startInstance()
    started.instance.updateConfig?.({
      appId: VALID_APP_ID,
      appSecret: 'secret',
      requireMention: false,
      quoteReply: true,
    })
    expect(started.channel.policyUpdates).toEqual([{ requireMention: false }])
  })
})

describe('FeishuBotProvider — HTTP transport', () => {
  interface AxiosLikeInstance {
    defaults: { httpsAgent?: unknown; httpAgent?: unknown; proxy?: unknown }
    request(config: Record<string, unknown>): Promise<unknown>
  }

  function transportOf(channel: FakeChannel): AxiosLikeInstance {
    return channel.createOptions?.httpInstance as AxiosLikeInstance
  }

  it('hands the SDK a private transport instead of mutating its module singleton', async () => {
    // A class instance, not a plain object: axios deep-clones plain objects
    // when building instance defaults but keeps class instances (like real
    // proxy agents) by reference.
    const fakeAgent = new (class FakeAgent {})()
    resolveProxyAgentMock.mockResolvedValueOnce(fakeAgent)
    const started = await startInstance()

    const transport = transportOf(started.channel)
    expect(transport).toBeDefined()
    expect(transport.defaults.httpsAgent).toBe(fakeAgent)
    expect(transport.defaults.httpAgent).toBe(fakeAgent)
    expect(transport.defaults.proxy).toBe(false)

    // The module-level defaultHttpInstance must stay pristine: mutating it
    // leaks one instance's proxy route into every other Feishu/Lark instance.
    const singleton = (sdk as unknown as { defaultHttpInstance: { defaults: Record<string, unknown> } })
      .defaultHttpInstance
    expect(singleton.defaults).toEqual({})
  })

  it('still provides a direct-connection transport when no proxy is configured', async () => {
    const started = await startInstance()
    const transport = transportOf(started.channel)
    expect(transport).toBeDefined()
    expect(transport.defaults.httpsAgent).toBeUndefined()
    expect(transport.defaults.proxy).toBe(false)
  })

  it('gives each instance its own transport', async () => {
    const first = await startInstance()
    const provider = new FeishuBotProvider()
    const instance = provider.createInstance('inst-b', {
      appId: 'cli_ffffffffffffffff',
      appSecret: 'secret',
    })
    instance.start()
    await flushMicrotasks()

    expect(transportOf(latestChannel())).not.toBe(transportOf(first.channel))
    instance.stop()
  })

  it('honors the SDK response contract: unwrap the body, {data, headers} on $return_headers', async () => {
    // The SDK's own call sites read the unwrapped body (e.g. resp.access_token,
    // WSClient's pullConnectConfig destructuring), so the private transport
    // must replicate the singleton's response interceptor exactly.
    const started = await startInstance()
    const transport = transportOf(started.channel)
    const adapter = async (config: Record<string, unknown>) => ({
      data: { code: 0, access_token: 'tok' },
      status: 200,
      statusText: 'OK',
      headers: { 'x-request-id': 'req-1' },
      config,
    })

    const plain = await transport.request({ url: 'https://example.invalid', adapter })
    expect(plain).toEqual({ code: 0, access_token: 'tok' })

    const withHeaders = await transport.request({
      url: 'https://example.invalid',
      adapter,
      $return_headers: true,
    }) as { data: unknown; headers: Record<string, string> }
    expect(withHeaders.data).toEqual({ code: 0, access_token: 'tok' })
    expect(withHeaders.headers).toMatchObject({ 'x-request-id': 'req-1' })
  })
})

describe('FeishuBotProvider — inbound translation', () => {
  it('normalizes a direct message and labels it with the person, not an id', async () => {
    const started = await startInstance()
    started.channel.chatInfoName = 'Dong Wang'
    await emitMessage(started, message())

    expect(started.inbound).toHaveLength(1)
    expect(started.inbound[0].msg).toMatchObject({
      body: 'hello there',
      from: 'ou_sender',
      fromName: 'Dong',
      channel: 'feishu-bot',
      chatType: 'direct',
      chatId: 'oc_chat',
      messageId: 'om_1',
      // Without this the conversation list shows a raw chat id, which tells
      // the user nothing about who they are talking to.
      chatName: 'Dong Wang',
    })
    expect(started.channel.chatInfoCalls).toEqual(['oc_chat'])
  })

  it('labels a nameless direct chat with the person on the other side', async () => {
    // Feishu names groups but never one-to-one chats, so without this the
    // conversation list shows an opaque chat id.
    const started = await startInstance()
    started.channel.chatInfoName = undefined
    started.channel.contactName = 'Dong Wang'
    await emitMessage(started, message())

    expect(started.inbound[0].msg.chatName).toBe('Dong Wang')
  })

  it('stops asking for names once the tenant refuses the contacts permission', async () => {
    const started = await startInstance()
    started.channel.chatInfoName = undefined
    started.channel.contactError = {
      code: 99991672,
      msg: 'Access denied. One of the following scopes is required: [contact:contact.base:readonly]',
    }
    await emitMessage(started, message({ messageId: 'om_a', chatId: 'oc_a' }))
    await emitMessage(started, message({ messageId: 'om_b', chatId: 'oc_b' }))

    // One refusal is enough: retrying cannot start working until the app is
    // re-published, and every attempt costs the turn a round trip.
    expect(started.channel.contactCalls).toBe(1)
  })

  it('falls back to the sender when neither the chat nor contacts yield a name', async () => {
    const started = await startInstance()
    started.channel.chatInfoName = undefined
    started.channel.contactName = undefined
    await emitMessage(started, message())
    expect(started.inbound[0].msg.chatName).toBe('Dong')
  })

  it('resolves a group chat name once and caches it', async () => {
    const started = await startInstance()
    await emitMessage(started, message({ chatType: 'group', messageId: 'om_a' }))
    await emitMessage(started, message({ chatType: 'group', messageId: 'om_b' }))

    expect(started.inbound[0].msg.chatType).toBe('group')
    expect(started.inbound[0].msg.chatName).toBe('Release Room')
    expect(started.channel.chatInfoCalls).toEqual(['oc_chat'])
  })

  it('publishes learned names so a conversation stops showing a raw id', async () => {
    // A conversation's label is fixed at first registration, so a name learned
    // later only reaches the screen through the directory this exposes.
    const started = await startInstance()
    started.channel.chatInfoName = 'Dong Wang'
    await emitMessage(started, message())

    const directory = await started.instance.identityCapability!.fetchIdentityDirectory()
    expect(directory.get('oc_chat')).toBe('Dong Wang')
  })

  it('publishes nothing for a chat whose name is unknown', async () => {
    const started = await startInstance()
    started.channel.chatInfoName = undefined
    await emitMessage(started, message())

    const directory = await started.instance.identityCapability!.fetchIdentityDirectory()
    expect(directory.size).toBe(0)
  })

  it('drops a message with no chat or sender', async () => {
    const started = await startInstance()
    await emitMessage(started, message({ chatId: '', senderId: '' }))
    expect(started.inbound).toHaveLength(0)
  })

  it('stages an inbound image to disk and inlines it for the model', async () => {
    const started = await startInstance()
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rest-of-the-png'),
    ])
    started.channel.nextResourceBytes = png
    await emitMessage(started, message({
      rawContentType: 'image',
      resources: [{ type: 'image', fileKey: 'img_key_1', fileName: 'diagram.png' }],
    }))

    const msg = started.inbound[0].msg
    expect(staged).toHaveLength(1)
    // Staging must also prune expired temp files, so cleanup does not depend
    // on an app restart.
    expect(staged[0].pruneOlderThanMs).toBe(24 * 60 * 60 * 1000)
    expect(msg.attachments?.[0]).toMatchObject({ type: 'image', filename: 'diagram.png' })
    expect(msg.images?.[0]).toMatchObject({
      type: 'image',
      mediaType: 'image/png',
      name: 'diagram.png',
    })
    expect(msg.images?.[0].data).toBe(png.toString('base64'))
    // Addressed by the message that carried it — fetching by key alone is the
    // API for re-reading the app's own uploads and is refused for this one.
    expect(started.channel.resourceRequests).toEqual([
      { messageId: 'om_1', fileKey: 'img_key_1', type: 'image' },
    ])
  })

  it('keeps the staged PNG and its path separate from the smaller JPEG for the model', async () => {
    const started = await startInstance()
    const png = Buffer.alloc(1024 * 1024)
    png.write('89504e470d0a1a0a0000000d494844520000040000000300', 'hex')
    started.channel.nextResourceBytes = png
    await emitMessage(started, message({
      rawContentType: 'image',
      resources: [{ type: 'image', fileKey: 'img_key', fileName: 'screen.png' }],
    }))
    const msg = started.inbound[0].msg
    expect(staged[0].bytes).toBe(png.length)
    expect(msg.attachments).toEqual([{
      type: 'image', filename: 'screen.png', localPath: `${staged[0].dir}/screen.png`, mimeType: 'image/png',
    }])
    expect(imagesForVision(msg.images)).toMatchObject([{ mediaType: 'image/jpeg', data: '/9j/2Q==', size: 4 }])
    expect(msg.images?.[0]).toMatchObject({ id: 'feishu-img_key-0', name: 'screen.png', mediaType: 'image/png', size: png.length })
    expect(msg.images?.[0].data === png.toString('base64')).toBe(true)
  })

  it('trusts the bytes over a misleading filename', async () => {
    const started = await startInstance()
    // Feishu often omits the name, and this provider then invents one ending in
    // .jpg — a PNG labelled image/jpeg makes the model reject the message.
    started.channel.nextResourceBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rest-of-the-png'),
    ])
    await emitMessage(started, message({
      rawContentType: 'image',
      resources: [{ type: 'image', fileKey: 'img_key_2' }],
    }))

    expect(started.inbound[0].msg.images?.[0].mediaType).toBe('image/png')
  })

  it('keeps an unrecognizable image as an attachment instead of mislabelling it', async () => {
    const started = await startInstance()
    started.channel.nextResourceBytes = Buffer.from('not-an-image-at-all')
    await emitMessage(started, message({
      rawContentType: 'image',
      resources: [
        { type: 'image', fileKey: 'img_key_3', fileName: 'mystery.bin' },
        { type: 'image', fileKey: 'img_key_4' },
      ],
    }))

    const msg = started.inbound[0].msg
    expect(msg.attachments?.[0]).toMatchObject({ type: 'image', filename: 'mystery.bin' })
    expect(msg.attachments?.[1].filename).toMatch(/\.jpg$/)
    expect(msg.attachments?.[1].mimeType).toBeUndefined()
    expect(msg.images).toBeUndefined()
  })

  it('tells the model an attachment was refused instead of letting it invent a reason', async () => {
    // The permission failure users actually hit. Silently dropping it makes the
    // model answer "I can't see the image", which reads as a fault in the model
    // rather than a permission the user can grant in one click.
    const started = await startInstance()
    started.channel.resourceError = {
      code: 99991672,
      msg: 'Access denied. One of the following scopes is required: [im:message:readonly]',
    }
    await emitMessage(started, message({
      rawContentType: 'image',
      resources: [{ type: 'image', fileKey: 'img_key_9', fileName: 'shot.png' }],
    }))

    const msg = started.inbound[0].msg
    expect(msg.attachments).toBeUndefined()
    expect(msg.images).toBeUndefined()
    expect(msg.body).toMatch(/could not be downloaded/i)
    expect(msg.body).toMatch(/lacks permission to read files/i)
  })

  it('carries a non-image resource as an attachment only', async () => {
    const started = await startInstance()
    started.channel.nextResourceBytes = Buffer.from('%PDF-1.7 ...')
    await emitMessage(started, message({
      rawContentType: 'file',
      resources: [{ type: 'file', fileKey: 'file_key_1', fileName: 'report.pdf' }],
    }))

    const msg = started.inbound[0].msg
    expect(msg.attachments?.[0]).toMatchObject({ type: 'file', filename: 'report.pdf' })
    expect(msg.images).toBeUndefined()
  })
})

describe('FeishuBotProvider — replies', () => {
  it('quotes the triggering message in a group chat', async () => {
    const started = await startInstance()
    await emitMessage(started, message({ chatType: 'group' }))
    await started.inbound[0].reply.send('answer')

    expect(started.channel.sends[0]).toMatchObject({
      to: 'oc_chat',
      input: { markdown: 'answer' },
      opts: { replyTo: 'om_1' },
    })
  })

  it('never quotes in a direct chat', async () => {
    const started = await startInstance()
    await emitMessage(started, message())
    await started.inbound[0].reply.send('answer')
    expect(started.channel.sends[0].opts).toBeUndefined()
  })

  it('honors quoteReply=false for group replies', async () => {
    const started = await startInstance({ quoteReply: false })
    await emitMessage(started, message({ chatType: 'group' }))
    await started.inbound[0].reply.send('answer')
    expect(started.channel.sends[0].opts).toBeUndefined()
  })

  it('retries without the quote when the quoted parent is gone', async () => {
    const started = await startInstance()
    started.channel.failQuoted = 1
    await emitMessage(started, message({ chatType: 'group' }))
    await started.inbound[0].reply.send('answer')

    expect(started.channel.sends).toHaveLength(1)
    expect(started.channel.sends[0].opts).toBeUndefined()
  })

  it('throws when the message cannot be delivered at all', async () => {
    const started = await startInstance()
    started.channel.failAllSends = true
    await emitMessage(started, message())
    await expect(started.inbound[0].reply.send('answer')).rejects.toThrow(/send refused/)
  })

  it('passes a delivery failure on by its message alone, never the SDK error with its request', async () => {
    const started = await startInstance()
    const token = 't-g1044aaaabbbbccccddddeeeeffff0000111122223333'
    started.channel.send = async () => {
      throw Object.assign(new Error('send refused'), { config: { headers: { Authorization: `Bearer ${token}` } }, cause: { token } })
    }
    await emitMessage(started, message())
    const failure = await started.inbound[0].reply.send('answer').catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('send refused')
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(token)
    expect((failure as Error).cause).toBeUndefined()
  })

  it('offers streaming, and a finish with no prior progress sends a plain message', async () => {
    const started = await startInstance()
    await emitMessage(started, message())
    const reply = started.inbound[0].reply
    expect(reply.streaming).toBeDefined()

    await reply.streaming!.finish('final answer')
    expect(started.channel.streams).toHaveLength(0)
    expect(started.channel.sends[0]).toMatchObject({ input: { markdown: 'final answer' } })
  })

  it('opens a streaming card once progress arrives', async () => {
    const started = await startInstance()
    await emitMessage(started, message({ chatType: 'group' }))
    const reply = started.inbound[0].reply

    await reply.streaming!.update({ type: 'status', text: 'working' })
    await reply.streaming!.finish('final answer')

    expect(started.channel.streams).toHaveLength(1)
    expect(started.channel.streams[0]).toMatchObject({ to: 'oc_chat', opts: { replyTo: 'om_1' } })
  })

  it('falls back to a plain message when the link drops mid-stream', async () => {
    const started = await startInstance()
    await emitMessage(started, message())
    const reply = started.inbound[0].reply
    await reply.streaming!.update({ type: 'status', text: 'working' })

    // The SDK reports it is reconnecting: an open card can no longer be patched.
    started.channel.handlers.reconnecting?.()
    await reply.streaming!.finish('final answer')

    expect(started.channel.sends.some(s => (s.input as { markdown?: string }).markdown === 'final answer')).toBe(true)
  })
})

describe('FeishuBotProvider — proactive push', () => {
  it('reports false before the channel exists', async () => {
    const provider = new FeishuBotProvider()
    const instance = provider.createInstance('inst-4', { appId: '', appSecret: '' })
    instance.start()
    await flushMicrotasks()
    expect(instance.pushToChat('oc_chat', 'ping', 'direct')).toBe(false)
  })

  it('accepts a push while the long connection is down, because sends are API calls', async () => {
    const started = await startInstance()
    started.channel.state = 'reconnecting'
    expect(started.instance.pushToChat('oc_chat', 'ping', 'direct')).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(started.channel.sends[0]).toMatchObject({ to: 'oc_chat', input: { markdown: 'ping' } })
  })

  it('exposes a stable file-send capability', async () => {
    const started = await startInstance()
    expect(started.instance.fileCapability).toBeDefined()
    // Stability matters: a capability that appears and disappears rebuilds the
    // agent session's tool set and destroys the turn that is starting.
    expect(started.instance.fileCapability).toBe(started.instance.fileCapability)
  })
})

describe('FeishuBotProvider — text longer than one message', () => {
  const MAX_CHARS = 3500
  /** About 9000 characters: three Feishu messages. */
  const LONG_ANSWER = Array.from({ length: 30 }, (_, i) => `第${i + 1}点：${'细节说明。'.repeat(58)}`).join('\n\n')

  function sentMarkdown(started: Started): string[] {
    return started.channel.sends.map(s => (s.input as { markdown: string }).markdown)
  }

  /** Bodies of `(i/n)` parts, in order, each within one message. */
  function partBodies(messages: string[]): string[] {
    return messages.map((text, i) => {
      const label = `(${i + 1}/${messages.length})\n\n`
      expect(text.startsWith(label)).toBe(true)
      expect(text.length).toBeLessThanOrEqual(MAX_CHARS)
      return text.slice(label.length)
    })
  }

  it('holds the SDK to the same per-message size, so it never splits a part again', async () => {
    const started = await startInstance()
    expect((started.channel.createOptions?.outbound as { textChunkLimit?: number }).textChunkLimit).toBe(MAX_CHARS)
  })

  it('replies in labeled parts, quoting the question only with the first', async () => {
    const started = await startInstance()
    await emitMessage(started, message({ chatType: 'group' }))

    await started.inbound[0].reply.send(LONG_ANSWER)

    expect(started.channel.sends.length).toBeGreaterThan(1)
    expect(started.channel.sends.map(s => s.opts?.replyTo)).toEqual(
      started.channel.sends.map((_, i) => (i === 0 ? 'om_1' : undefined)),
    )
    expect(partBodies(sentMarkdown(started)).join('')).toBe(LONG_ANSWER)
  })

  it('pushes a long message in labeled parts, in order', async () => {
    const started = await startInstance()

    expect(started.instance.pushToChat('oc_chat', LONG_ANSWER, 'group')).toBe(true)
    await vi.waitFor(() => expect(started.channel.sends.length).toBeGreaterThan(2))

    expect(partBodies(sentMarkdown(started)).join('')).toBe(LONG_ANSWER)
  })

  it('holds back the rest when a part fails, tells the chat, then reports the reply as failed', async () => {
    const started = await startInstance()
    await emitMessage(started, message())
    const send = started.channel.send.bind(started.channel)
    let attempts = 0
    started.channel.send = async (to, input, opts) => {
      attempts++
      if (attempts === 2) throw new Error('rate limited')
      return send(to, input, opts)
    }

    await expect(started.inbound[0].reply.send(LONG_ANSWER)).rejects.toThrow(/rate limited/)
    expect(attempts).toBe(3)
    expect(sentMarkdown(started)[1]).toBe('回复的第 2 条发送失败，完整内容请在 Halo 里查看')
  })
})

describe('FeishuBotProvider — SDK logs', () => {
  const TENANT_TOKEN = 't-g1044aaaabbbbccccddddeeeeffff0000111122223333'
  const APP_SECRET = 'appSecretValue0123456789abcdefABCD'

  interface SdkLoggerLike {
    error(...args: unknown[]): void
    info(...args: unknown[]): void
  }

  /** A rejected call through the instance's own transport: a real axios error, request config and all. */
  async function rejectedRequest(started: Started, config: Record<string, unknown>): Promise<unknown> {
    const transport = started.channel.createOptions?.httpInstance as { request(c: Record<string, unknown>): Promise<unknown> }
    return transport.request({
      ...config,
      adapter: async (requestConfig: Record<string, unknown>) => {
        throw Object.assign(new Error('Request failed with status code 400'), {
          isAxiosError: true,
          code: 'ERR_BAD_REQUEST',
          config: requestConfig,
          response: { status: 400, data: { code: 99991663, msg: 'invalid access token' }, headers: {}, config: requestConfig },
          toJSON: (): Record<string, unknown> => ({ message: 'Request failed with status code 400', config: requestConfig }),
        })
      },
    }).then(() => undefined, (err: unknown) => err)
  }

  it('logs a failed request by its status, endpoint and platform code, never its credentials', async () => {
    const started = await startInstance()
    const logger = started.channel.createOptions?.logger as SdkLoggerLike
    const lines: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)) })
    try {
      const tokenRequest = await rejectedRequest(started, {
        method: 'post',
        url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        data: { app_id: VALID_APP_ID, app_secret: APP_SECRET },
      })
      const apiCall = await rejectedRequest(started, {
        method: 'get',
        url: `https://open.feishu.cn/open-apis/im/v1/chats/oc_1?user_access_token=${TENANT_TOKEN}`,
        headers: { Authorization: `Bearer ${TENANT_TOKEN}` },
      })
      // The SDK logs its errors wrapped in an array.
      logger.error([tokenRequest])
      logger.error([apiCall], { authorization: `Bearer ${TENANT_TOKEN}`, app_secret: APP_SECRET })
    } finally {
      spy.mockRestore()
    }

    const output = lines.join('\n')
    expect(lines).toHaveLength(2)
    expect(output).not.toContain(APP_SECRET)
    expect(output).not.toContain(TENANT_TOKEN)
    expect(output).not.toMatch(/user_access_token=/)
    expect(lines[0]).toContain('event=sdk')
    expect(lines[0]).toContain('status=400')
    expect(lines[0]).toContain('request=POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal')
    expect(lines[0]).toContain('platform=99991663:invalid access token')
    expect(lines[1]).toContain('request=GET https://open.feishu.cn/open-apis/im/v1/chats/oc_1')
    expect(lines[1]).toContain('[REDACTED]')
  })

  it('keeps an ordinary SDK line readable and bounded', async () => {
    const started = await startInstance()
    const logger = started.channel.createOptions?.logger as SdkLoggerLike
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)) })
    try {
      logger.info('[ws]', 'reconnect success', { attempt: 2 })
      logger.info('x'.repeat(10_000))
    } finally {
      spy.mockRestore()
    }

    expect(lines[0]).toContain('[ws] reconnect success {\\"attempt\\":2}')
    expect(lines[1].length).toBeLessThan(2_300)
  })

  it('redacts a token before cutting a long line, so no part of it is left at the cut', async () => {
    const started = await startInstance()
    const logger = started.channel.createOptions?.logger as SdkLoggerLike
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)) })
    try {
      // Long enough that the token straddles the 2048-character cut.
      logger.info(`${'x'.repeat(2_030)} Bearer ${TENANT_TOKEN} tail`)
    } finally {
      spy.mockRestore()
    }
    expect(lines[0]).not.toContain(TENANT_TOKEN.slice(0, 10))
  })
})
