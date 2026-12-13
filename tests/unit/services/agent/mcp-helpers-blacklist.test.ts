/**
 * Runtime defense-in-depth filter for `security.mcpCommandBlacklist`.
 *
 * The install-time gate in `AppManager.install()` is the primary defense,
 * but an admin can tighten the policy *after* installs already exist
 * (deployment-time update, policy bump in a new build). When that happens
 * the runtime path in `getDbMcpServers()` / `getMcpServersForRequires()`
 * must drop the now-blacklisted MCP before its config reaches the SDK,
 * so the child process is never spawned.
 *
 * These tests pin that behavior. They mock the App manager + product
 * config so the helpers can be exercised in isolation without DB / FS.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'


// Newly reachable via ai-sources/manager.ts or mcp-manager.ts pulling in
// analytics.service.ts (which statically imports providers/baidu.ts's
// `BrowserWindow` from 'electron') — mock it out like every other test that
// touches this transitive chain, so this file's own module graph controls
// what it needs rather than the real telemetry provider stack.
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() }
}))

// Partial-mock auth-loader: only override loadProductConfig — every other
// export (getDataFolderName, etc.) is consulted by config.service during
// module init and must keep its real implementation.
vi.mock('../../../../src/main/foundation/product-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/foundation/product-config')>()
  return {
    ...actual,
    loadProductConfig: vi.fn(() => ({ name: 'test', version: '0.0.0', authProviders: [] })),
  }
})

vi.mock('../../../../src/main/services/app-bridge', () => ({
  getAppManager: vi.fn(),
}))

import { loadProductConfig } from '../../../../src/main/foundation/product-config'
import { getAppManager } from '../../../../src/main/services/app-bridge'
import { getDbMcpServers, getMcpServersForRequires } from '../../../../src/main/services/agent/helpers'
import { buildToolDiscoveryOptions } from '../../../../src/main/services/agent/tool-discovery'

type MockedFn = ReturnType<typeof vi.fn>

function setBlacklist(blacklist?: string[]): void {
  ;(loadProductConfig as unknown as MockedFn).mockReturnValue({
    name: 'test',
    version: '0.0.0',
    authProviders: [],
    ...(blacklist !== undefined ? { security: { mcpCommandBlacklist: blacklist } } : {}),
  })
}

interface FakeMcpApp {
  id: string
  specId: string
  spaceId: string | null
  status: 'active' | 'paused'
  spec: {
    type: 'mcp'
    mcp_server: {
      transport?: 'stdio' | 'sse' | 'streamable-http'
      command: string
      args?: string[]
    }
  }
  userConfig?: Record<string, unknown>
  userOverrides?: { mcpContext?: { loading?: 'eager' | 'deferred'; summary?: string } }
}

function setInstalledMcps(apps: FakeMcpApp[]): void {
  ;(getAppManager as unknown as MockedFn).mockReturnValue({
    listEffectiveMcpApps: (_spaceId: string) => apps,
    // getMcpAppByDependency() is consulted by getMcpServersForRequires —
    // resolve the test fixture by specId so the helper can build its map.
    getMcpAppByDependency: ({ id }: { id: string }) => apps.find((a) => a.specId === id) ?? null,
  })
}

function stdioMcp(specId: string, command: string, overrides?: Partial<FakeMcpApp>): FakeMcpApp {
  return {
    id: `id-${specId}`,
    specId,
    spaceId: 'space-x',
    status: 'active',
    spec: { type: 'mcp', mcp_server: { transport: 'stdio', command } },
    ...overrides,
  }
}

const SPACE = 'space-x'

describe('agent/helpers — MCP command blacklist runtime filter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setBlacklist(undefined)
  })

  it('resolves a declared image-gen installation before the built-in fallback', () => {
    setInstalledMcps([stdioMcp('image-gen', 'echo')])
    const run = getMcpServersForRequires([{ id: 'image-gen' }], SPACE)
    expect(buildToolDiscoveryOptions(run)?.services['image-gen'].identity).toBe('app:id-image-gen')
    expect(getMcpServersForRequires([{ id: 'image-gen', enabled: false }], SPACE)).toEqual({})
  })

  it('carries installed context through both entry selectors without exporting it to the MCP process', () => {
    setInstalledMcps([stdioMcp('customer', 'echo', {
      userConfig: { API_TOKEN: 'fixture-token' },
      userOverrides: { mcpContext: { loading: 'eager', summary: 'Customer orders' } },
    }), stdioMcp('paused', 'echo', { status: 'paused' })])
    const chat = getDbMcpServers(SPACE)!
    const run = getMcpServersForRequires([{ id: 'customer' }, { id: 'paused' }], SPACE)
    const expected = { services: { customer: { identity: 'app:id-customer', loading: 'eager', summary: 'Customer orders' } } }
    expect(buildToolDiscoveryOptions(chat)).toEqual(expected)
    expect(buildToolDiscoveryOptions(run)).toEqual(expected)
    expect(chat.customer).toEqual({ command: 'echo', env: { API_TOKEN: 'fixture-token' } })
    expect(JSON.stringify(chat)).not.toContain('Customer orders')
  })

  // ---------------------------------------------------------------------------
  // getDbMcpServers
  // ---------------------------------------------------------------------------

  describe('getDbMcpServers', () => {
    it('returns every installed stdio MCP when no blacklist is configured', () => {
      setBlacklist(undefined)
      setInstalledMcps([
        stdioMcp('echo-mcp', 'echo'),
        stdioMcp('rm-mcp', 'rm'),
      ])
      const result = getDbMcpServers(SPACE)
      expect(result).not.toBeNull()
      expect(Object.keys(result!).sort()).toEqual(['echo-mcp', 'rm-mcp'])
    })

    it('drops stdio MCPs whose command matches the blacklist (post-install tightening)', () => {
      setBlacklist(['rm'])
      setInstalledMcps([
        stdioMcp('echo-mcp', 'echo'),
        stdioMcp('rm-mcp', 'rm'),
      ])
      const result = getDbMcpServers(SPACE)
      expect(result).not.toBeNull()
      expect(Object.keys(result!)).toEqual(['echo-mcp'])
    })

    it('applies the same basename normalization as install-time check', () => {
      setBlacklist(['cmd'])
      setInstalledMcps([
        stdioMcp('windows-cmd', 'C:\\Windows\\System32\\cmd.exe'),
        stdioMcp('windows-bat', 'C:\\tools\\cmd.bat'),
        stdioMcp('safe', '/usr/bin/echo'),
      ])
      const result = getDbMcpServers(SPACE)
      expect(result).not.toBeNull()
      expect(Object.keys(result!)).toEqual(['safe'])
    })

    it('returns null when every installed MCP is filtered out', () => {
      setBlacklist(['rm'])
      setInstalledMcps([stdioMcp('rm-mcp', 'rm')])
      expect(getDbMcpServers(SPACE)).toBeNull()
    })

    it('never filters SSE / streamable-http MCPs (no stdio command to spawn)', () => {
      // The remote transports use `command` as a URL field — they don't
      // spawn a child process, so the blacklist (a process-name policy)
      // must not touch them. The remoteMcpSafe policy is the separate gate
      // for remote MCPs.
      setBlacklist(['https'])
      setInstalledMcps([
        {
          id: 'sse-id',
          specId: 'sse-mcp',
          spaceId: SPACE,
          status: 'active',
          spec: {
            type: 'mcp',
            mcp_server: { transport: 'sse', command: 'https://example.com/sse' },
          },
        },
        {
          id: 'http-id',
          specId: 'http-mcp',
          spaceId: SPACE,
          status: 'active',
          spec: {
            type: 'mcp',
            mcp_server: { transport: 'streamable-http', command: 'https://example.com/mcp' },
          },
        },
      ])
      const result = getDbMcpServers(SPACE)
      expect(result).not.toBeNull()
      expect(Object.keys(result!).sort()).toEqual(['http-mcp', 'sse-mcp'])
    })
  })

  // ---------------------------------------------------------------------------
  // getMcpServersForRequires
  // ---------------------------------------------------------------------------

  describe('getMcpServersForRequires', () => {
    it('returns the declared stdio MCP when no blacklist is configured', () => {
      setBlacklist(undefined)
      setInstalledMcps([stdioMcp('echo-mcp', 'echo')])
      const result = getMcpServersForRequires([{ id: 'echo-mcp' }], SPACE)
      expect(Object.keys(result)).toEqual(['echo-mcp'])
    })

    it('drops a declared MCP whose command is on the blacklist', () => {
      setBlacklist(['rm'])
      setInstalledMcps([
        stdioMcp('echo-mcp', 'echo'),
        stdioMcp('rm-mcp', 'rm'),
      ])
      const result = getMcpServersForRequires(
        [{ id: 'echo-mcp' }, { id: 'rm-mcp' }],
        SPACE,
      )
      expect(Object.keys(result)).toEqual(['echo-mcp'])
    })

    it('skips a dependency explicitly disabled for this digital human (enabled: false)', () => {
      setInstalledMcps([
        stdioMcp('echo-mcp', 'echo'),
        stdioMcp('cat-mcp', 'cat'),
      ])
      const result = getMcpServersForRequires(
        [{ id: 'echo-mcp', enabled: false }, { id: 'cat-mcp' }],
        SPACE,
      )
      // echo-mcp is installed + active but the per-app switch is off → excluded.
      // cat-mcp has no flag → treated as enabled → injected.
      expect(Object.keys(result)).toEqual(['cat-mcp'])
    })

    it('injects a dependency with enabled: true (explicit) same as an absent flag', () => {
      setInstalledMcps([stdioMcp('echo-mcp', 'echo')])
      const result = getMcpServersForRequires([{ id: 'echo-mcp', enabled: true }], SPACE)
      expect(Object.keys(result)).toEqual(['echo-mcp'])
    })
  })
})
