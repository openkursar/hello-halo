import { expect, it, vi } from 'vitest'
import { isManualRelayMode, isTunnelSafe, tunnelProviderName } from '../../../../src/main/services/security-policy'
import { startNamedTunnel, startTunnel } from '../../../../src/main/services/remote/tunnel'

const product = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/main/foundation/product-config', () => ({ loadProductConfig: product }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: vi.fn() }))
vi.mock('../../../../src/main/services/health', () => ({}))
vi.mock('child_process', () => ({ spawn: vi.fn() }))

const relayTrust = { serverUrl: 'https://relay.invalid/' }
const security = { tunnelSafe: false }
it.each([
  [{}, 'cloudflare', false],
  [{ security, tunnelProvider: 'cloudflare' }, 'cloudflare', false],
  [{ security, tunnelProvider: 'halo', relayTrust }, 'halo', false],
  [{ relayTrust }, 'halo', false],
  [{ security, tunnelProvider: 'halo' }, 'halo', true]
] as const)('selects the backend from %j', (config, provider, manual) => {
  product.mockReturnValue(config)
  expect(isTunnelSafe()).toBe(false)
  expect(tunnelProviderName()).toBe(provider)
  expect(isManualRelayMode()).toBe(manual)
})

it.each([
  { security: { tunnelSafe: true }, tunnelProvider: 'cloudflare' },
  { security: { tunnelSafe: true }, tunnelProvider: 'halo' },
  { security: { tunnelSafe: true }, tunnelProvider: 'halo', relayTrust },
  { security, tunnelProvider: 'halo' },
  { security, tunnelProvider: 'halo', relayTrust },
  { relayTrust }
])('blocks both direct public tunnel starts for %j', async config => {
  product.mockReturnValue(config)
  if (config.security?.tunnelSafe) {
    expect(isTunnelSafe()).toBe(true)
    expect(isManualRelayMode()).toBe(false)
  }
  const denied = { code: 'TUNNEL_DISABLED_BY_POLICY' }
  await expect(startTunnel(3456)).rejects.toMatchObject(denied)
  await expect(startNamedTunnel(3456, { hostname: 'test.invalid', tunnelId: 'test', accountTag: 'test', tunnelSecret: 'test', issuerUrl: 'https://issuer.invalid', issuedAt: 1 })).rejects.toMatchObject(denied)
})
