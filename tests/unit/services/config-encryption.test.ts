/**
 * Config encryption + masking unit tests.
 *
 * Covers the four public functions in config-encryption.ts:
 *   encryptConfigFields / decryptConfigFields — at-rest envelope
 *   maskConfigFields — output masking
 *   unmaskSentinels — sentinel preservation on write
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../../src/main/foundation/credential-safety', () => ({
  isCredentialAtRestSafe: vi.fn(() => false),
}))

import { isCredentialAtRestSafe } from '../../../src/main/foundation/credential-safety'
import {
  encryptConfigFields,
  decryptConfigFields,
  applyFailedDecodeGuard,
  maskConfigFields,
  maskDesktopConfigFields,
  maskOAuthFields,
  unmaskSentinels,
  configHasUnmigratedCredentials,
  MASK_SENTINEL,
} from '../../../src/main/foundation/config-encryption'

type MockFn = ReturnType<typeof vi.fn>

function setProfile(gm: boolean): void {
  ;(isCredentialAtRestSafe as unknown as MockFn).mockReturnValue(gm)
}

function makeConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api: { provider: 'openai', apiKey: 'sk-test-123', apiUrl: '' },
    aiSources: {
      version: 2,
      currentId: 'src-1',
      sources: [
        {
          id: 'src-1',
          name: 'Test',
          provider: 'openai',
          apiKey: 'sk-source-key',
          accessToken: 'access-tok',
          refreshToken: 'refresh-tok',
          oauth: {
            accessToken: 'oauth-access',
            refreshToken: 'oauth-refresh',
          },
        },
      ],
    },
    remoteAccess: { enabled: true, port: 3847, password: '123456' },
    mcpServers: {
      myServer: {
        command: 'node',
        env: { API_KEY: 'mcp-secret', PYTHONPATH: '/usr/lib' },
        headers: { Authorization: 'Bearer mcp-tok' },
      },
    },
    notificationChannels: {
      email: { password: 'email-pass' },
      wecom: { secret: 'wecom-sec' },
      dingtalk: { appKey: 'dt-key', appSecret: 'dt-secret' },
      feishu: { appSecret: 'fs-secret' },
      webhook: { url: 'https://hook.example.com', secret: 'wh-secret' },
    },
    wecomBot: { secret: 'legacy-bot-sec' },
    ...overrides,
  }
}

function makeSmtpConfig(password: string) {
  return { notificationChannels: { email: { smtp: { host: 'smtp.example.test', password } } } }
}

describe('config-encryption', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('SMTP password', () => {
    it('reads legacy plaintext in enterprise mode and encrypts it on the next write', () => {
      setProfile(true)
      const password = 'fixture-smtp-password'
      const config = makeSmtpConfig(password)

      expect(configHasUnmigratedCredentials(config)).toBe(true)
      expect(decryptConfigFields(config)).toEqual([])
      expect(config.notificationChannels.email.smtp.password).toBe(password)

      encryptConfigFields(config)
      expect(config.notificationChannels.email.smtp.password).toMatch(/^gmcred:v2:/)
      expect(config.notificationChannels.email.smtp.host).toBe('smtp.example.test')
      expect(configHasUnmigratedCredentials(config)).toBe(false)

      expect(decryptConfigFields(config)).toEqual([])
      expect(config).toEqual(makeSmtpConfig(password))
    })

    it('does not encrypt the password in the open-source build but masks it on both transports', () => {
      setProfile(false)
      const config = makeSmtpConfig('fixture-smtp-password')
      encryptConfigFields(config)

      expect(maskConfigFields(config)).toEqual(makeSmtpConfig(MASK_SENTINEL))
      expect(maskDesktopConfigFields(config)).toEqual(makeSmtpConfig(MASK_SENTINEL))
      expect(config).toEqual(makeSmtpConfig('fixture-smtp-password'))
    })

    it('restores the currently stored password, not an earlier value from the client', () => {
      const incoming = maskConfigFields(makeSmtpConfig('old-fixture-password'))
      const existing = makeSmtpConfig('new-fixture-password')

      unmaskSentinels(incoming, existing)
      expect(incoming).toEqual(existing)
    })

    it.each([
      {},
      makeSmtpConfig(MASK_SENTINEL),
      { notificationChannels: { email: { password: 'fixture-flat-password' } } },
    ])('does not save a sentinel without a matching SMTP password (%j)', existing => {
      const incoming = makeSmtpConfig(MASK_SENTINEL)
      unmaskSentinels(incoming, existing)
      expect(incoming).toEqual(makeSmtpConfig(''))
    })

    it.each(['new-fixture-password', ''])('passes an explicit password change through to the writer (%j)', password => {
      const incoming = makeSmtpConfig(password)
      unmaskSentinels(incoming, makeSmtpConfig('old-fixture-password'))
      expect(incoming).toEqual(makeSmtpConfig(password))
    })

    it('preserves undecodable SMTP ciphertext until the user re-enters the password', () => {
      setProfile(true)
      const ciphertext = 'gmcred:v2:invalid-fixture'
      const config = makeSmtpConfig(ciphertext)
      const failures = decryptConfigFields(config)

      expect(config.notificationChannels.email.smtp.password).toBe('')
      expect(failures).toEqual([{
        path: 'notificationChannels.email.smtp.password',
        label: 'Email password',
        ciphertext,
        reason: 'v2-key-mismatch',
        recoverable: 'user',
      }])
      const failed = new Map(failures.map(failure => [failure.path, failure.ciphertext]))
      const toWrite = structuredClone(config)
      encryptConfigFields(toWrite)
      applyFailedDecodeGuard(toWrite, failed)
      expect(toWrite.notificationChannels.email.smtp.password).toBe(ciphertext)

      const repaired = makeSmtpConfig('reentered-fixture-password')
      encryptConfigFields(repaired)
      applyFailedDecodeGuard(repaired, failed)
      expect(decryptConfigFields(repaired)).toEqual([])
      expect(repaired).toEqual(makeSmtpConfig('reentered-fixture-password'))
    })
  })

  // --------------------------------------------------------------------------
  // At-rest encryption
  // --------------------------------------------------------------------------

  describe('encryptConfigFields + decryptConfigFields', () => {
    it('is identity when credentialAtRestSafe is off (open-source default)', () => {
      setProfile(false)
      const config = makeConfig()
      const before = JSON.stringify(config)
      encryptConfigFields(config)
      expect(JSON.stringify(config)).toBe(before)
    })

    it('encrypts and decrypts all sensitive fields when credentialAtRestSafe is on', () => {
      setProfile(true)
      const config = makeConfig()
      const original = JSON.parse(JSON.stringify(config))

      encryptConfigFields(config)

      // Verify fields are encrypted (start with gmcred:v2:)
      expect((config.api as any).apiKey).toMatch(/^gmcred:v2:/)
      const src = (config.aiSources as any).sources[0]
      expect(src.apiKey).toMatch(/^gmcred:v2:/)
      expect(src.accessToken).toMatch(/^gmcred:v2:/)
      expect(src.refreshToken).toMatch(/^gmcred:v2:/)
      expect(src.oauth.accessToken).toMatch(/^gmcred:v2:/)
      expect(src.oauth.refreshToken).toMatch(/^gmcred:v2:/)

      // MCP env: only the sensitive key, not PYTHONPATH
      const mcp = (config.mcpServers as any).myServer
      expect(mcp.env.API_KEY).toMatch(/^gmcred:v2:/)
      expect(mcp.env.PYTHONPATH).toBe('/usr/lib')
      expect(mcp.headers.Authorization).toMatch(/^gmcred:v2:/)

      // Notification channels
      expect((config.notificationChannels as any).email.password).toMatch(/^gmcred:v2:/)
      expect((config.notificationChannels as any).wecom.secret).toMatch(/^gmcred:v2:/)
      expect((config.notificationChannels as any).dingtalk.appKey).toMatch(/^gmcred:v2:/)

      // Roundtrip
      decryptConfigFields(config)
      expect((config.api as any).apiKey).toBe(original.api.apiKey)
      expect(src.apiKey).toBe(original.aiSources.sources[0].apiKey)
      expect(mcp.env.API_KEY).toBe('mcp-secret')
      expect((config.notificationChannels as any).email.password).toBe('email-pass')
    })

    it('does not double-encrypt already-encrypted values on re-save', () => {
      setProfile(true)
      const config = makeConfig()
      encryptConfigFields(config)
      const firstPass = (config.api as any).apiKey
      encryptConfigFields(config)
      expect((config.api as any).apiKey).toBe(firstPass)
    })
  })

  // --------------------------------------------------------------------------
  // Migration detection
  // --------------------------------------------------------------------------

  describe('configHasUnmigratedCredentials', () => {
    it('is true when sensitive fields are still plaintext under at-rest mode', () => {
      setProfile(true)
      expect(configHasUnmigratedCredentials(makeConfig())).toBe(true)
    })

    it('is false once all sensitive fields are encrypted under the master key', () => {
      setProfile(true)
      const config = makeConfig()
      encryptConfigFields(config)
      expect(configHasUnmigratedCredentials(config)).toBe(false)
    })
  })

  // --------------------------------------------------------------------------
  // Output masking
  // --------------------------------------------------------------------------

  describe('maskConfigFields', () => {
    it('masks desktop managed tokens without changing custom API-key editing', () => {
      const config = makeConfig()
      const masked = maskOAuthFields(config)
      const source = (masked.aiSources as any).sources[0]
      expect(source.apiKey).toBe('sk-source-key')
      expect(source.accessToken).toBe(MASK_SENTINEL)
      expect(source.refreshToken).toBe(MASK_SENTINEL)
      expect(source.oauth.accessToken).toBe(MASK_SENTINEL)
      expect(source.oauth.refreshToken).toBe(MASK_SENTINEL)
      expect((config.aiSources as any).sources[0].accessToken).toBe('access-tok')
    })

    it('replaces all sensitive fields with *** in the returned clone', () => {
      setProfile(false)
      const config = makeConfig()
      const masked = maskConfigFields(config)

      expect((masked.api as any).apiKey).toBe(MASK_SENTINEL)
      const src = (masked.aiSources as any).sources[0]
      expect(src.apiKey).toBe(MASK_SENTINEL)
      expect(src.accessToken).toBe(MASK_SENTINEL)
      expect(src.refreshToken).toBe(MASK_SENTINEL)
      expect(src.oauth.accessToken).toBe(MASK_SENTINEL)
      expect(src.oauth.refreshToken).toBe(MASK_SENTINEL)

      // remoteAccess.password is also masked
      expect((masked.remoteAccess as any).password).toBe(MASK_SENTINEL)

      // MCP sensitive env masked, non-sensitive preserved
      expect((masked.mcpServers as any).myServer.env.API_KEY).toBe(MASK_SENTINEL)
      expect((masked.mcpServers as any).myServer.env.PYTHONPATH).toBe('/usr/lib')
      expect((masked.mcpServers as any).myServer.headers.Authorization).toBe(MASK_SENTINEL)

      // Notification channels
      expect((masked.notificationChannels as any).email.password).toBe(MASK_SENTINEL)
      expect((masked.notificationChannels as any).webhook.secret).toBe(MASK_SENTINEL)
      // webhook.url is NOT masked (it's an endpoint, not a credential)
      expect((masked.notificationChannels as any).webhook.url).toBe('https://hook.example.com')
    })

    it('masks the work mailbox client password and keeps its address', () => {
      setProfile(false)
      const config = { organizationMailbox: { address: 'zhangsan@example.com', username: 'zhangsan', password: 'fixture-client-password' } }
      const masked = maskConfigFields(config) as typeof config
      expect(masked.organizationMailbox).toEqual({ address: 'zhangsan@example.com', username: 'zhangsan', password: MASK_SENTINEL })
    })

    it('does not mutate the original config object', () => {
      setProfile(false)
      const config = makeConfig()
      const originalApiKey = (config.api as any).apiKey
      maskConfigFields(config)
      expect((config.api as any).apiKey).toBe(originalApiKey)
    })

    it('handles absent optional sections without throwing', () => {
      const config = { api: { provider: 'openai', apiKey: '', apiUrl: '' } }
      expect(() => maskConfigFields(config as any)).not.toThrow()
    })
  })

  // --------------------------------------------------------------------------
  // Sentinel preservation
  // --------------------------------------------------------------------------

  describe('unmaskSentinels', () => {
    it('restores *** to the existing value for each sensitive field', () => {
      const existing = makeConfig()
      const incoming = makeConfig()

      // Simulate client sending *** for all sensitive fields
      ;(incoming.api as any).apiKey = MASK_SENTINEL
      ;(incoming.aiSources as any).sources[0].apiKey = MASK_SENTINEL
      ;(incoming.notificationChannels as any).email.password = MASK_SENTINEL
      ;(incoming.mcpServers as any).myServer.env.API_KEY = MASK_SENTINEL

      unmaskSentinels(incoming, existing)

      expect((incoming.api as any).apiKey).toBe('sk-test-123')
      expect((incoming.aiSources as any).sources[0].apiKey).toBe('sk-source-key')
      expect((incoming.notificationChannels as any).email.password).toBe('email-pass')
      expect((incoming.mcpServers as any).myServer.env.API_KEY).toBe('mcp-secret')
    })

    it('restores the work mailbox client password when a whole-settings save sends it back masked', () => {
      const existing = { organizationMailbox: { address: 'zhangsan@example.com', username: 'zhangsan', password: 'fixture-client-password' } }
      const incoming = { organizationMailbox: { address: 'zhangsan@example.com', username: 'zhangsan', password: MASK_SENTINEL } }

      unmaskSentinels(incoming, existing)

      expect(incoming.organizationMailbox.password).toBe('fixture-client-password')
    })

    it('preserves explicitly-changed values (not ***)', () => {
      const existing = makeConfig()
      const incoming = makeConfig()
      ;(incoming.api as any).apiKey = 'sk-new-key'

      unmaskSentinels(incoming, existing)

      expect((incoming.api as any).apiKey).toBe('sk-new-key')
    })

    it('does not cross-contaminate between array sources', () => {
      const existing = makeConfig()
      ;(existing.aiSources as any).sources.push({
        id: 'src-2',
        name: 'Other',
        provider: 'anthropic',
        apiKey: 'sk-other-key',
      })

      const incoming = JSON.parse(JSON.stringify(existing))
      ;(incoming.aiSources as any).sources[0].apiKey = MASK_SENTINEL
      ;(incoming.aiSources as any).sources[1].apiKey = MASK_SENTINEL

      unmaskSentinels(incoming, existing)

      expect((incoming.aiSources as any).sources[0].apiKey).toBe('sk-source-key')
      expect((incoming.aiSources as any).sources[1].apiKey).toBe('sk-other-key')
    })

    it('handles absent sections in incoming gracefully', () => {
      const existing = makeConfig()
      const incoming: Record<string, unknown> = { api: { provider: 'openai', apiKey: MASK_SENTINEL, apiUrl: '' } }

      expect(() => unmaskSentinels(incoming, existing)).not.toThrow()
      expect((incoming.api as any).apiKey).toBe('sk-test-123')
    })

    it('restores remoteAccess.password sentinel', () => {
      const existing = makeConfig()
      const incoming = makeConfig()
      ;(incoming.remoteAccess as any).password = MASK_SENTINEL

      unmaskSentinels(incoming, existing)

      expect((incoming.remoteAccess as any).password).toBe('123456')
    })

    it('matches sources by id, not index, when the client reorders them', () => {
      const existing = makeConfig()
      ;(existing.aiSources as any).sources.push({
        id: 'src-2',
        name: 'Other',
        provider: 'anthropic',
        apiKey: 'sk-other-key',
      })

      // Client sends the same sources in reversed order, both masked.
      const incoming = JSON.parse(JSON.stringify(existing))
      ;(incoming.aiSources as any).sources.reverse()
      ;(incoming.aiSources as any).sources[0].apiKey = MASK_SENTINEL // src-2
      ;(incoming.aiSources as any).sources[1].apiKey = MASK_SENTINEL // src-1

      unmaskSentinels(incoming, existing)

      // Index-based matching would swap these; id-based keeps each correct.
      expect((incoming.aiSources as any).sources[0].apiKey).toBe('sk-other-key')
      expect((incoming.aiSources as any).sources[1].apiKey).toBe('sk-source-key')
    })

    // ── IM channel instances ───────────────────────────────────────
    // Bug #172: WeCom Bot Secret lost after restart. The frontend
    // (MessageChannelsSection.saveInstances) sends the full instances
    // array; unchanged instances carry `config.secret === '***'` from
    // getConfig(). unmaskSentinels must restore each by instance ID,
    // never persist the literal '***', and self-heal prior corruption.

    it('restores IM channel instance secrets by instance ID, not array index', () => {
      const existing = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: 'real-secret-a' } },
            { id: 'B', type: 'wecom-bot', config: { botId: 'aib-b', secret: 'real-secret-b' } },
          ],
        },
      }
      // Incoming array reordered [B, A] with both secrets masked.
      const incoming = {
        imChannels: {
          instances: [
            { id: 'B', type: 'wecom-bot', config: { botId: 'aib-b', secret: MASK_SENTINEL } },
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }

      unmaskSentinels(incoming as any, existing as any)

      const inc = (incoming.imChannels as any).instances
      expect(inc[0].config.secret).toBe('real-secret-b')
      expect(inc[1].config.secret).toBe('real-secret-a')
    })

    it('preserves a new IM channel instance real secret when prepended before existing masked instance', () => {
      const existing = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: 'real-secret-a' } },
          ],
        },
      }
      // Incoming: new B (real secret) prepended before A (masked).
      const incoming = {
        imChannels: {
          instances: [
            { id: 'B', type: 'wecom-bot', config: { botId: 'aib-b', secret: 'real-secret-b' } },
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }

      unmaskSentinels(incoming as any, existing as any)

      const inc = (incoming.imChannels as any).instances
      expect(inc[0].config.secret).toBe('real-secret-b')
      expect(inc[1].config.secret).toBe('real-secret-a')
    })

    it('clears IM channel instance *** to empty string when no matching existing instance exists', () => {
      // Existing has no instance at all; incoming carries a stale '***'.
      const existing = { imChannels: { instances: [] } }
      const incoming = {
        imChannels: {
          instances: [
            { id: 'orphan', type: 'wecom-bot', config: { botId: 'aib-x', secret: MASK_SENTINEL } },
          ],
        },
      }

      unmaskSentinels(incoming as any, existing as any)

      expect((incoming.imChannels as any).instances[0].config.secret).toBe('')
    })

    it('self-heals a corrupted existing IM channel *** to empty string', () => {
      // Simulates prior corruption: '***' was previously written to disk.
      const existing = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }
      const incoming = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }

      unmaskSentinels(incoming as any, existing as any)

      expect((incoming.imChannels as any).instances[0].config.secret).toBe('')
    })

    it('restoreMap clears unmatched sentinels when existing config is undefined', () => {
      // Edge case: existing instance missing entirely (incoming references
      // an id that does not exist). restoreMap must not leave '***' in place.
      const existing = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: 'real-secret-a' } },
          ],
        },
      }
      const incoming = {
        imChannels: {
          instances: [
            // B has no counterpart in existing.
            { id: 'B', type: 'wecom-bot', config: { botId: 'aib-b', secret: MASK_SENTINEL } },
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }

      unmaskSentinels(incoming as any, existing as any)

      const inc = (incoming.imChannels as any).instances
      expect(inc[0].config.secret).toBe('')
      expect(inc[1].config.secret).toBe('real-secret-a')
    })

    it('does not mutate existing during self-heal (existing is read-only)', () => {
      const existing = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }
      const incoming = {
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: MASK_SENTINEL } },
          ],
        },
      }
      const existingBefore = JSON.parse(JSON.stringify(existing))

      unmaskSentinels(incoming as any, existing as any)

      // The contract states `existing` is read-only.
      expect(existing).toEqual(existingBefore)
    })

    it('skips IM channel restore when incoming.imChannels is absent (partial update)', () => {
      // Partial config update: only api is touched, imChannels not in incoming.
      const existing = {
        api: { provider: 'openai', apiKey: 'sk-real', apiUrl: '' },
        imChannels: {
          instances: [
            { id: 'A', type: 'wecom-bot', config: { botId: 'aib-a', secret: 'real-secret-a' } },
          ],
        },
      }
      const incoming = { api: { provider: 'openai', apiKey: MASK_SENTINEL, apiUrl: '' } }

      expect(() => unmaskSentinels(incoming as any, existing as any)).not.toThrow()
      expect((incoming as any).api.apiKey).toBe('sk-real')
    })
  })

  // --------------------------------------------------------------------------
  // Non-destructive decode failure contract (invariant ②)
  // --------------------------------------------------------------------------

  describe('decryptConfigFields failure reporting', () => {
    it('reports undecodable fields, empties the in-memory value, and keeps the ciphertext', () => {
      const config = {
        api: { provider: 'openai', apiKey: 'enc:undecodable-legacy', apiUrl: '' },
      }
      const failures = decryptConfigFields(config)

      // Consumer sees empty (never the raw ciphertext)...
      expect((config.api as any).apiKey).toBe('')
      // ...and the original ciphertext is reported for the write guard, tagged
      // with the decode reason and a user-recovery classification.
      expect(failures).toContainEqual({
        path: 'api.apiKey',
        label: 'API key',
        ciphertext: 'enc:undecodable-legacy',
        reason: 'legacy-safestorage',
        recoverable: 'user',
      })
    })

    it('reports no failures for plaintext / empty values', () => {
      const config = { api: { provider: 'openai', apiKey: 'sk-plain', apiUrl: '' } }
      expect(decryptConfigFields(config)).toEqual([])
    })

    it('classifies internal device/tunnel secrets as auto-recoverable', () => {
      const config = {
        deviceIdentity: { deviceId: 'x', deviceSecret: 'enc:orphaned-device' },
        remoteAccess: { namedTunnel: { tunnelSecret: 'enc:orphaned-tunnel' } },
      }
      const failures = decryptConfigFields(config)

      const byPath = new Map(failures.map((f) => [f.path, f]))
      expect(byPath.get('deviceIdentity.deviceSecret')?.recoverable).toBe('auto')
      expect(byPath.get('remoteAccess.namedTunnel.tunnelSecret')?.recoverable).toBe('auto')
      // In-memory value is emptied so the consumer re-issues a fresh secret.
      expect((config.deviceIdentity as any).deviceSecret).toBe('')
      expect((config.remoteAccess as any).namedTunnel.tunnelSecret).toBe('')
    })
  })

  describe('applyFailedDecodeGuard', () => {
    it('restores the original ciphertext for a still-empty failed field', () => {
      const failed = new Map([['api.apiKey', 'enc:original-cipher']])
      const config = { api: { provider: 'openai', apiKey: '', apiUrl: '' } }

      applyFailedDecodeGuard(config, failed)

      expect((config.api as any).apiKey).toBe('enc:original-cipher')
    })

    it('keeps a value the user explicitly re-entered (non-empty wins)', () => {
      const failed = new Map([['api.apiKey', 'enc:original-cipher']])
      const config = { api: { provider: 'openai', apiKey: 'sk-re-entered', apiUrl: '' } }

      applyFailedDecodeGuard(config, failed)

      expect((config.api as any).apiKey).toBe('sk-re-entered')
    })

    it('is a no-op with an empty failure map', () => {
      const config = { api: { provider: 'openai', apiKey: '', apiUrl: '' } }
      applyFailedDecodeGuard(config, new Map())
      expect((config.api as any).apiKey).toBe('')
    })

    it('keys array sections by id so deletion/reorder cannot cross-wire ciphertext', () => {
      // Disk order: two orphaned sources A and B (both undecodable).
      const disk = {
        aiSources: {
          version: 2,
          currentId: 'a',
          sources: [
            { id: 'a', name: 'A', provider: 'openai', apiKey: 'enc:fail-A' },
            { id: 'b', name: 'B', provider: 'openai', apiKey: 'enc:fail-B' },
          ],
        },
      }
      const failures = decryptConfigFields(disk)
      const failedMap = new Map(failures.map((f) => [f.path, f.ciphertext]))

      // Client deletes A and submits only B (still orphaned → empty). With an
      // index-based key, B (now at index 0) would receive A's ciphertext.
      const toWrite = {
        aiSources: {
          version: 2,
          currentId: 'b',
          sources: [{ id: 'b', name: 'B', provider: 'openai', apiKey: '' }],
        },
      }
      applyFailedDecodeGuard(toWrite, failedMap)

      expect((toWrite.aiSources.sources[0] as any).apiKey).toBe('enc:fail-B')
    })
  })

  // --------------------------------------------------------------------------
  // Device identity + named tunnel (permanent remote-access hostname)
  // --------------------------------------------------------------------------

  describe('deviceIdentity + remoteAccess.namedTunnel', () => {
    function makeTunnelConfig(): Record<string, unknown> {
      return makeConfig({
        deviceIdentity: {
          deviceId: '74b24652-1dac-4ab4-9a41-6d94d0f8624c',
          deviceSecret: 'f'.repeat(64),
        },
        remoteAccess: {
          enabled: true,
          port: 3847,
          password: '123456',
          tunnelEnabled: true,
          namedTunnel: {
            hostname: 'r-abc123.example.com',
            tunnelId: 'tid-1',
            accountTag: 'acc-1',
            tunnelSecret: 'base64-tunnel-secret',
            issuerUrl: 'https://issuer.example.com',
            issuedAt: 1,
          },
        },
      })
    }

    it('encrypts both secrets at rest when credentialAtRestSafe is on', () => {
      setProfile(true)
      const config = makeTunnelConfig()

      encryptConfigFields(config)
      expect((config.deviceIdentity as any).deviceSecret).toMatch(/^gmcred:v2:/)
      expect((config.remoteAccess as any).namedTunnel.tunnelSecret).toMatch(/^gmcred:v2:/)
      // Non-secret grant fields stay readable
      expect((config.remoteAccess as any).namedTunnel.hostname).toBe('r-abc123.example.com')

      decryptConfigFields(config)
      expect((config.deviceIdentity as any).deviceSecret).toBe('f'.repeat(64))
      expect((config.remoteAccess as any).namedTunnel.tunnelSecret).toBe('base64-tunnel-secret')
    })

    it('masks both secrets on output', () => {
      setProfile(false)
      const masked = maskConfigFields(makeTunnelConfig())
      expect((masked.deviceIdentity as any).deviceSecret).toBe(MASK_SENTINEL)
      expect((masked.remoteAccess as any).namedTunnel.tunnelSecret).toBe(MASK_SENTINEL)
      expect((masked.remoteAccess as any).namedTunnel.hostname).toBe('r-abc123.example.com')
    })

    it('restores masked sentinels on write-back', () => {
      const existing = makeTunnelConfig()
      const incoming = makeTunnelConfig()
      ;(incoming.deviceIdentity as any).deviceSecret = MASK_SENTINEL
      ;(incoming.remoteAccess as any).namedTunnel.tunnelSecret = MASK_SENTINEL

      unmaskSentinels(incoming, existing)

      expect((incoming.deviceIdentity as any).deviceSecret).toBe('f'.repeat(64))
      expect((incoming.remoteAccess as any).namedTunnel.tunnelSecret).toBe('base64-tunnel-secret')
    })

    it('handles configs without deviceIdentity or namedTunnel gracefully', () => {
      setProfile(true)
      const config = makeConfig()
      expect(() => encryptConfigFields(config)).not.toThrow()
      expect(() => unmaskSentinels(makeConfig(), makeConfig())).not.toThrow()
    })
  })
})
