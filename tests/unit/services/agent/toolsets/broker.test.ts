/**
 * buildMcpServerRecord assembles the creation-time in-process MCP server set.
 * These pin the assembly invariants (open/close semantics live in
 * toolsets-last-used.test.ts and are not re-tested here):
 *   - the capabilities meta server is present iff at least one toolset is disabled;
 *   - EVERY instance is created fresh per build: an in-process MCP server binds
 *     to exactly one session transport, so an instance reused across session
 *     rebuilds fails to connect and its tools silently vanish;
 *   - halo-apps is gated by config.agent.enableDigitalHumans.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const config = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../../../../../src/main/services/ai-sources', () => ({ getImageSource: () => config.value.image }))
const openSets = vi.hoisted(() => new Map<string, Set<string>>())
const metaCalls = vi.hoisted(() => ({ n: 0 }))

const createCanvasMcpServer = vi.hoisted(() => (scope: unknown) => ({ name: 'canvas', scope }))
vi.mock('../../../../../src/main/services/canvas-show', () => ({ createCanvasMcpServer }))
vi.mock('../../../../../src/main/foundation/config.service', () => ({
  getConfig: vi.fn(() => config.value),
  saveConfig: vi.fn()
}))

vi.mock('../../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: vi.fn(() => ({ tag: 'web-search' }))
}))
vi.mock('../../../../../src/main/services/app-bridge', () => ({
  createHaloAppsMcpServer: vi.fn((spaceId: string) => ({ tag: 'halo-apps', spaceId }))
}))
vi.mock('../../../../../src/main/services/official-docs-mcp', () => ({
  createOfficialDocsSession: vi.fn(() => ({ server: { tag: 'halo-docs' }, guideConsulted: () => false }))
}))
vi.mock('../../../../../src/main/services/agent/events', () => ({ emitAgentEvent: vi.fn() }))

vi.mock('../../../../../src/main/services/agent/toolsets/meta-server', () => ({
  createBrokerMetaServer: vi.fn(() => ({ tag: `meta-${++metaCalls.n}` })),
  CAPABILITIES_SERVER_NAME: 'capabilities'
}))

const ALL = ['ai-browser', 'ai-terminal', 'ocr', 'halo-team', 'halo-api-ref']
const contextManaged = (id: string) => id !== 'optional-fixture'
vi.mock('../../../../../src/main/services/agent/toolsets/registry', () => ({
  getAvailableToolsets: vi.fn(() => [
    ...[...ALL, ...(config.value.optional ? ['optional-fixture'] : [])].map(id => ({ id, contextManaged: contextManaged(id) })),
    ...(config.value.mail !== undefined ? [{ id: 'halo-email', contextManaged: true, variant: () => String(config.value.mail) }] : []),
  ]),
  getToolset: vi.fn((id: string) =>
    [...ALL, 'optional-fixture'].includes(id) ? { id, contextManaged: contextManaged(id), createServer: vi.fn(() => ({ tag: `toolset-${id}` })) } : undefined
  )
}))

vi.mock('../../../../../src/main/services/agent/toolsets/state', () => ({
  getExcludedToolsets: () => new Set(),
  getOpenToolsets: vi.fn((_s: string, c: string) => openSets.get(c) ?? new Set<string>()),
  markOpen: vi.fn((_space: string, conversation: string, id: string) => {
    const open = openSets.get(conversation) ?? new Set<string>()
    const changed = !open.has(id)
    open.add(id)
    openSets.set(conversation, open)
    return changed
  }),
  markClosed: vi.fn()
}))

import { automaticToolsetsKey, buildMcpServerRecord, listToolsetStatuses, requestToolset } from '../../../../../src/main/services/agent/toolsets/broker'
import { TEAM_MCP_SERVER_NAME } from '../../../../../src/shared/apps/team-types'
import { getConfig } from '../../../../../src/main/foundation/config.service'
import { applyMediaRestrictions, buildMediaTools } from '../../../../../src/main/services/agent/media-tools'
import type { ToolsetScope } from '../../../../../src/main/services/agent/toolsets/types'

const scope: ToolsetScope = { spaceId: 'space-1', conversationId: 'conv-1', workDir: '/tmp' }

it('mounts a fresh image server only while configured, without pinning an account to the session', () => {
  const off = automaticToolsetsKey()
  expect(buildMcpServerRecord(scope)).not.toHaveProperty('image-gen')
  config.value.image = { id: 'a' }
  const on = automaticToolsetsKey()
  const first = buildMcpServerRecord(scope)['image-gen']
  expect(first).toMatchObject({ type: 'sdk', instance: { name: 'image-gen', toolCallTimeoutMs: 310_000 } })
  expect(on).not.toBe(off)
  config.value.image = { id: 'b' }
  expect(automaticToolsetsKey()).toBe(on)
  expect(buildMcpServerRecord(scope)['image-gen']).not.toBe(first)
  delete config.value.image
  expect(automaticToolsetsKey()).toBe(off)
})

it('offers timing alone to a text-only session and never overrides a read denial or installed service', async () => {
  const restricted = { ...scope, mediaAccess: { images: false, sound: false } }
  const media = buildMcpServerRecord(restricted).media as import('../../../../../src/main/services/agent/mcp/types').SdkMcpServerConfig
  expect(media.instance.listTools().map(tool => tool.name)).toEqual(['inspect_media'])
  expect(await media.instance.callTool('read_media', { path: 'clip.mp4', mode: 'both' })).toBeUndefined()
  expect(buildMcpServerRecord(restricted, { media: {} })).not.toHaveProperty('media')
  for (const deny of ['Read', 'Read(//private/**)', 'mcp__media__inspect_media']) {
    config.value = { agent: { disabledTools: [deny] } }
    expect(buildMcpServerRecord(restricted)).not.toHaveProperty('media')
  }
})

it('mounts media without reading configuration again when supplied the session policy', () => {
  const calls = vi.mocked(getConfig).mock.calls.length
  const media = buildMediaTools('/tmp', null, { images: true, sound: true, denied: [] })
  expect(media).toHaveProperty('media')
  applyMediaRestrictions(media, ['Read(//private/**)'])
  expect(media).not.toHaveProperty('media')
  const installed = { media: { type: 'sdk' } }
  applyMediaRestrictions(installed, ['Read'])
  expect(installed).toHaveProperty('media')
  expect(vi.mocked(getConfig).mock.calls.length - calls).toBe(0)
})

function setOpen(ids: string[]): void {
  openSets.set('conv-1', new Set(ids))
}

beforeEach(() => {
  config.value = {}
  openSets.clear()
  metaCalls.n = 0
  vi.clearAllMocks()
})

describe('automaticToolsetsKey — what an open space conversation is compared on', () => {
  it('names the available context-managed toolsets with their variants, and nothing optional', () => {
    const none = automaticToolsetsKey()
    expect(none).toBe('ai-browser,ai-terminal,halo-api-ref,halo-team,ocr')
    config.value = { optional: true }
    expect(automaticToolsetsKey()).toBe(none)
    config.value = { mail: '' }
    expect(automaticToolsetsKey()).toBe(`${none.replace('halo-api-ref', 'halo-api-ref,halo-email:')}`)
    config.value = { mail: 'calendar' }
    expect(automaticToolsetsKey()).toContain('halo-email:calendar')
  })
})

describe('buildMcpServerRecord — capabilities meta server', () => {
  it('includes capabilities when at least one toolset is disabled', () => {
    config.value = { optional: true }
    setOpen(['ai-browser'])
    const record = buildMcpServerRecord(scope)
    expect(record.capabilities).toEqual({ tag: 'meta-1' })
    expect(record).not.toHaveProperty('optional-fixture')
  })

  it('omits capabilities once every toolset is open', () => {
    config.value = { optional: true }
    setOpen([...ALL, 'optional-fixture'])
    const record = buildMcpServerRecord(scope)
    expect(record['optional-fixture']).toEqual({ tag: 'toolset-optional-fixture' })
    expect(record.capabilities).toBeUndefined()
  })

  it('recreates the capabilities server on every build', () => {
    config.value = { optional: true }
    setOpen([])
    const first = buildMcpServerRecord(scope).capabilities
    const second = buildMcpServerRecord(scope).capabilities
    expect([first, second]).toEqual([{ tag: 'meta-1' }, { tag: 'meta-2' }])
    expect(first).not.toBe(second)
  })
})

describe('buildMcpServerRecord — fresh instances per build', () => {
  // Regression pin: a per-conversation instance cache once made a rebuilt session
  // receive instances still bound to the torn-down session's transport, whose
  // connect failure is swallowed by the SDK (tools silently unavailable).
  it('creates new always-on / toolset instances on every build', () => {
    setOpen(['ai-browser'])
    const a = buildMcpServerRecord(scope)
    const b = buildMcpServerRecord(scope)
    expect(b['web-search']).not.toBe(a['web-search'])
    expect(b['ai-browser']).not.toBe(a['ai-browser'])
  })

  it('gives different conversations their own instances', () => {
    setOpen([])
    openSets.set('conv-2', new Set())
    const a = buildMcpServerRecord(scope)
    const b = buildMcpServerRecord({ ...scope, conversationId: 'conv-2' })
    expect(b['web-search']).not.toBe(a['web-search'])
  })
})

describe('buildMcpServerRecord — bringing work in front of the user', () => {
  it('gives every space conversation its own canvas server, scoped to it', () => {
    const record = buildMcpServerRecord(scope)
    expect(record.canvas).toEqual({ name: 'canvas', scope: { spaceId: scope.spaceId, conversationId: scope.conversationId, workDir: scope.workDir } })
    expect(buildMcpServerRecord(scope).canvas).not.toBe(record.canvas)
  })
})

describe('buildMcpServerRecord — core Halo API', () => {
  it('is available without a stored selection', () => {
    setOpen([])
    expect(buildMcpServerRecord(scope)['halo-api-ref']).toEqual({ tag: 'toolset-halo-api-ref' })
  })

  it('is present once the toolset is open', () => {
    setOpen(['halo-api-ref'])
    expect(buildMcpServerRecord(scope)['halo-api-ref']).toEqual({ tag: 'toolset-halo-api-ref' })
  })
})

describe('buildMcpServerRecord — halo-apps gating', () => {
  it('includes halo-apps by default (enableDigitalHumans undefined)', () => {
    setOpen([])
    const record = buildMcpServerRecord(scope)
    expect(record['halo-apps']).toEqual({ tag: 'halo-apps', spaceId: 'space-1' })
  })

  it('includes halo-apps when enableDigitalHumans is explicitly true', () => {
    config.value = { agent: { enableDigitalHumans: true } }
    setOpen([])
    expect(buildMcpServerRecord(scope)['halo-apps']).toEqual({ tag: 'halo-apps', spaceId: scope.spaceId })
  })

  it('omits halo-apps when enableDigitalHumans is false', () => {
    config.value = { agent: { enableDigitalHumans: false } }
    setOpen([])
    expect(buildMcpServerRecord(scope)['halo-apps']).toBeUndefined()
    // web-search is unconditional.
    expect(buildMcpServerRecord(scope)['web-search']).toBeDefined()
  })
})

describe('buildMcpServerRecord — Halo Team capability', () => {
  it('supplies collaboration without a context-loading switch', () => {
    setOpen([])
    expect(buildMcpServerRecord(scope)[TEAM_MCP_SERVER_NAME]).toEqual({ tag: 'toolset-halo-team' })
  })
})


describe('automatic Halo context capabilities', () => {
  const automatic = { ...scope, toolContextMode: 'automatic' as const }

  it('mounts core capabilities including Halo API independently of old switches', () => {
    setOpen([])
    const record = buildMcpServerRecord(automatic)
    expect(record['ai-browser']).toBeDefined()
    expect(record['ai-terminal']).toBeDefined()
    expect(record.ocr).toBeDefined()
    expect(record['halo-team']).toBeDefined()
    expect(record['halo-api-ref']).toBeDefined()
    const statuses = listToolsetStatuses(scope.spaceId, scope.conversationId, 'automatic')
    expect(statuses.filter(item => item.configurable !== false).map(item => item.id)).toEqual([])
    expect(statuses.find(item => item.id === 'ai-terminal')).toMatchObject({ open: true, configurable: false })
    expect(listToolsetStatuses(scope.spaceId, scope.conversationId, 'pending').find(item => item.id === 'ai-terminal'))
      .toMatchObject({ open: true, configurable: false })
    expect(listToolsetStatuses(scope.spaceId, scope.conversationId, 'manual').find(item => item.id === 'ai-terminal'))
      .toMatchObject({ open: true, configurable: false })
  })

  it('does not advertise a request tool for permanently available capabilities', () => {
    setOpen(['halo-api-ref'])
    const record = buildMcpServerRecord(automatic)
    expect(record['halo-api-ref']).toBeDefined()
    expect(record.capabilities).toBeUndefined()
  })

  it('does not ask a person to enable a capability already managed by the SDK', () => {
    setOpen([])
    expect(requestToolset(automatic, 'ai-terminal')).toMatchObject({ ok: true, alreadyOpen: true })
  })

  it('uses stable registry order independently of saved selections', () => {
    setOpen(['halo-api-ref', 'ai-terminal', 'ai-browser'])
    expect(Object.keys(buildMcpServerRecord(scope)).filter(id => ALL.includes(id)))
      .toEqual(ALL)
  })
})


it('prepares an image-required legacy capability in the same creation without scheduling another rebuild', () => {
  setOpen([])
  const record = buildMcpServerRecord({ ...scope, toolContextMode: 'manual', requiredToolsets: ['ocr'] })
  expect(record.ocr).toBeDefined()
  expect(openSets.get('conv-1')?.has('ocr')).toBe(true)
})

it('does not persist an automatic capability as an old manual selection', () => {
  setOpen([])
  buildMcpServerRecord({ ...scope, toolContextMode: 'automatic', requiredToolsets: ['ocr'] })
  expect(openSets.get('conv-1')?.size).toBe(0)
})

it('lets the AI activate an optional capability without asking a person', () => {
  config.value = { optional: true }
  setOpen([])
  expect(requestToolset(scope, 'optional-fixture').ok).toBe(true)
  expect(openSets.get('conv-1')?.has('optional-fixture')).toBe(true)
  const refreshed = buildMcpServerRecord(scope)
  expect(refreshed['optional-fixture']).toEqual({ tag: 'toolset-optional-fixture' })
  expect(refreshed.capabilities).toBeUndefined()
})
