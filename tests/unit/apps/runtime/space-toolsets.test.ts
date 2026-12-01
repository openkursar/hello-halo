/**
 * Email in a space conversation comes only with a build whose organization
 * sign-in brings a mailbox, and there it serves every mailbox the person has;
 * a space conversation never gets notifications. The person's own settings
 * are read again only after the settings file changed.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({
  file: '',
  channels: undefined as Record<string, unknown> | undefined,
  mail: undefined as Record<string, unknown> | undefined,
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
  getEnterpriseMailConfig: () => state.mail,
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
const organizationMail = { capability: 'mail', imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true } }
const toolset = (id: string) => state.definitions.find(definition => definition.id === id)

registerSpaceChatToolsets()

beforeEach(() => {
  state.file = join(dir, 'config.json')
  state.mail = undefined
  save(undefined)
  state.reads = 0
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('email in a space conversation', () => {
  it('is not offered in a build without an organization mailbox, whatever the person set up, and reads nothing', () => {
    save({ email: email({ caldavUrl: 'https://dav.qq.com/{email}/' }), wecom: { enabled: true, webhook: 'https://example.invalid' } })
    state.reads = 0
    expect(toolset('halo-email')!.isAvailable()).toBe(false)
    expect(state.reads).toBe(0)
  })

  it('is offered in a build whose sign-in brings a mailbox, and brings the calendar once one of the person\'s mailboxes has one', () => {
    state.mail = organizationMail
    expect(toolset('halo-email')!.isAvailable()).toBe(true)
    expect(toolset('halo-email')!.variant?.()).toBe('')
    save({ email: email({ caldavUrl: 'https://dav.qq.com/{email}/' }) })
    expect(toolset('halo-email')!.variant?.()).toBe('calendar')
  })

  it('reads the person\'s settings again only after the file changed', () => {
    state.mail = organizationMail
    save({ email: email() })
    state.reads = 0
    for (let turn = 0; turn < 5; turn++) toolset('halo-email')!.variant?.()
    expect(state.reads).toBe(1)
  })
})

describe('notifications in a space conversation', () => {
  it('are never offered: only a digital human sends notifications', () => {
    state.mail = organizationMail
    save({ wecom: { enabled: true, webhook: 'https://example.invalid' } })
    expect(state.definitions.map(definition => definition.id)).toEqual(['halo-email'])
  })
})
