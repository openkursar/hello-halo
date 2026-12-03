/**
 * A build can say that a model provider's account comes with its organization
 * sign-in. That provider's own login is then marked, so every login list offers
 * the sign-in in its place; builds that say nothing keep their logins as they are.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { EnterpriseModelAccountConfig } from '../../../src/main/foundation/product-config'

const env = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({ app: { getAppPath: () => env.root, isPackaged: true } }))

const login = (type: string) => ({ type, displayName: type, description: '', icon: 'cloud', iconBgColor: '#000000', recommended: false, enabled: true })

async function providersFor(product: Record<string, unknown>) {
  writeFileSync(join(env.root, 'product.json'), JSON.stringify({ authProviders: [login('cloud'), login('other')], ...product }))
  vi.resetModules()
  const { getEnabledAuthProviderConfigs } = await import('../../../src/main/services/ai-sources/auth-loader')
  return getEnabledAuthProviderConfigs().map(provider => [provider.type, provider.organizationSignIn ?? false])
}

beforeEach(() => {
  env.root = mkdtempSync(join(tmpdir(), 'halo-product-org-models-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(env.root, { recursive: true, force: true })
})

describe('model accounts that come with the organization sign-in', () => {
  it('marks only the declared provider', async () => {
    expect(await providersFor({
      enterpriseIdentity: { provider: './id.js', modelAccounts: [{ aiSourceType: 'cloud', capability: 'model', audience: 'cloud-model' }] },
    })).toEqual([['cloud', true], ['other', false]])
  })

  it('leaves every login alone without an organization sign-in or without model accounts', async () => {
    expect(await providersFor({})).toEqual([['cloud', false], ['other', false]])
    expect(await providersFor({ enterpriseIdentity: { provider: './id.js' } })).toEqual([['cloud', false], ['other', false]])
    expect(await providersFor({ enterpriseIdentity: { modelAccounts: [{ aiSourceType: 'cloud' }] } })).toEqual([['cloud', false], ['other', false]])
  })

  it('is declared in the product schema with the fields the sign-in needs', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../product.schema.json', import.meta.url), 'utf8'))
    const items = schema.properties.enterpriseIdentity.properties.modelAccounts.items
    expect(items).toMatchObject({
      required: ['aiSourceType', 'capability', 'audience'], additionalProperties: false,
    })
    // The schema refuses undeclared fields, so a field the config type gains must be declared there too.
    const fields = {
      aiSourceType: true, capability: true, audience: true, label: true, directSignIn: true,
      description: true, signedOutDescription: true, requirement: true, icon: true,
    } satisfies Record<keyof EnterpriseModelAccountConfig, true>
    expect(Object.keys(items.properties).sort()).toEqual(Object.keys(fields).sort())
    for (const field of ['label', 'description', 'signedOutDescription', 'requirement']) {
      expect(items.properties[field].oneOf.map((form: { type: string }) => form.type)).toEqual(['string', 'object'])
    }
  })

  it('requires the sign-in\'s name when it brings model accounts, which carry that name', async () => {
    const { default: Ajv } = await import('ajv')
    const schema = JSON.parse(readFileSync(new URL('../../../product.schema.json', import.meta.url), 'utf8'))
    const check = new Ajv({ strict: false }).compile(schema.properties.enterpriseIdentity)
    const account = { aiSourceType: 'cloud', capability: 'model', audience: 'cloud-model' }
    expect(check({ provider: './id.js', modelAccounts: [account] })).toBe(false)
    expect(check({ provider: './id.js', name: 'Example Org', modelAccounts: [account] })).toBe(true)
    expect(check({ provider: './id.js' })).toBe(true)
  })
})

describe('whether the build offers the organization sign-in', () => {
  async function offered(product: Record<string, unknown>) {
    writeFileSync(join(env.root, 'product.json'), JSON.stringify({ authProviders: [], ...product }))
    vi.resetModules()
    return (await import('../../../src/main/foundation/product-config')).offersOrgSignIn()
  }

  it('needs the sign-in module; a block without one offers nothing anywhere', async () => {
    expect(await offered({ enterpriseIdentity: { provider: './id.js' } })).toBe(true)
    expect(await offered({ enterpriseIdentity: { name: 'Example Org' } })).toBe(false)
    expect(await offered({})).toBe(false)
  })

  it('is the one check the desktop window and remote clients are told by', () => {
    for (const file of ['../../../src/main/index.ts', '../../../src/main/http/routes/config.routes.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source).toContain('offersOrgSignIn()')
      expect(source).not.toMatch(/product\.enterpriseIdentity\)|!!getEnterpriseIdentityConfig\(\)/)
    }
  })
})

describe('the organization mailbox\'s refusal explanation', () => {
  const mail = { capability: 'mail', imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true } }
  async function mailConfig(refusal: unknown) {
    writeFileSync(join(env.root, 'product.json'), JSON.stringify({ authProviders: [], enterpriseIdentity: { provider: './id.js', mail: { ...mail, refusal } } }))
    vi.resetModules()
    return (await import('../../../src/main/foundation/product-config')).getEnterpriseMailConfig()
  }

  it('is kept when well formed, localized like other product texts', async () => {
    const refusal = { description: { en: 'Enter the client password.', 'zh-CN': '请填写客户端专用密码。' }, docs: { url: 'https://help.example.com/mail', label: { en: 'How to get it' } } }
    expect((await mailConfig(refusal))?.refusal).toEqual(refusal)
    expect((await mailConfig({ description: 'Enter the client password.' }))?.refusal).toEqual({ description: 'Enter the client password.' })
  })

  it('is dropped, keeping the mailbox, when malformed or its link is not https', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const refusal of [{}, { description: '' }, { description: { en: 1 } }, { description: 'x', docs: { url: 'http://help.example.com' } }, { description: 'x', docs: { url: 'javascript:alert(1)' } }]) {
      const config = await mailConfig(refusal)
      expect(config).toMatchObject({ capability: 'mail' })
      expect(config).not.toHaveProperty('refusal')
    }
  })

  it('is declared in the product schema', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../product.schema.json', import.meta.url), 'utf8'))
    expect(schema.properties.enterpriseIdentity.properties.mail.properties.refusal).toMatchObject({ required: ['description'], additionalProperties: false })
  })
})
