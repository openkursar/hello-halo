/**
 * Email and notifications in a space conversation are offered by the person's
 * settings as they stand at each turn, and the settings file is read again
 * only after it changed: every turn asks.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({
  file: '',
  channels: undefined as Record<string, unknown> | undefined,
  reads: 0,
  definitions: [] as Array<{ id: string; isAvailable: () => boolean; variant?: () => string }>,
}))

vi.mock('../../../../src/main/foundation/config.service', async importOriginal => ({
  ...(await importOriginal<object>()),
  getConfigPath: () => state.file,
  getConfig: () => {
    state.reads += 1
    return { notificationChannels: state.channels }
  },
  saveConfig: vi.fn(),
}))
vi.mock('../../../../src/main/foundation/product-config', () => ({
  getServiceDefaults: () => undefined,
  getEnterpriseMailConfig: () => undefined,
  getNotifyChannelsConfig: () => undefined,
}))
vi.mock('../../../../src/main/services/enterprise-identity', () => ({
  OrgMailboxError: class extends Error {},
  peekEnterpriseIdentityState: () => ({}),
  resolveOrgMailbox: async () => undefined,
  getOrgMailboxCredential: vi.fn(),
  reportOrgMailboxRefused: vi.fn(),
  retryOrgMailbox: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/toolsets/registry', () => ({
  registerToolset: (definition: (typeof state.definitions)[number]) => { state.definitions.push(definition) },
}))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({ tool: vi.fn(), createSdkMcpServer: vi.fn() }))
vi.mock('../../../../src/main/apps/runtime/notify-tool', () => ({ createChannelNotifyServer: vi.fn() }))

import { registerSpaceChatToolsets } from '../../../../src/main/apps/runtime/space-toolsets'

const dir = mkdtempSync(join(tmpdir(), 'halo-space-toolsets-'))
let saves = 0

/** Saving settings rewrites the file; the stamp moves with it. */
function save(channels: Record<string, unknown> | undefined): void {
  state.channels = channels
  saves += 1
  writeFileSync(state.file, JSON.stringify({ channels, saves }))
  utimesSync(state.file, new Date(), new Date(Date.now() + saves * 1000))
}

const email = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  smtp: { host: 'smtp.qq.com', port: 465, secure: true, user: 'me@qq.com', password: 'app-password' },
  defaultTo: '',
  ...overrides,
})
const toolset = (id: string) => state.definitions.find(definition => definition.id === id)!

registerSpaceChatToolsets()

beforeEach(() => {
  state.file = join(dir, 'config.json')
  save(undefined)
  state.reads = 0
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('email and notifications in a space conversation', () => {
  it('are offered once a mailbox or channel is set up, and email brings the calendar once it has one', () => {
    expect(toolset('halo-email').isAvailable()).toBe(false)
    expect(toolset('halo-notify').isAvailable()).toBe(false)

    save({ email: email() })
    expect(toolset('halo-email').isAvailable()).toBe(true)
    expect(toolset('halo-notify').isAvailable()).toBe(true)
    expect(toolset('halo-email').variant?.()).toBe('')

    save({ email: email({ caldavUrl: 'https://dav.qq.com/{email}/' }) })
    expect(toolset('halo-email').variant?.()).toBe('calendar')
  })

  it('read the settings again only after the file changed', () => {
    save({ email: email() })
    state.reads = 0
    for (let turn = 0; turn < 5; turn++) {
      toolset('halo-email').isAvailable()
      toolset('halo-email').variant?.()
      toolset('halo-notify').isAvailable()
    }
    expect(state.reads).toBe(1)
  })
})
