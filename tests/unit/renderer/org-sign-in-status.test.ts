/**
 * The composer's organization indicator: always there, an amber mark while
 * signed out that opens the sign-in; the sign-in button is a separate
 * invitation, shown only while signed out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const env = vi.hoisted(() => ({
  desktop: true, state: null as OrgSignInState | null, quota: null as null | { total: number; remaining: number },
  config: null as null | { aiSources: { sources: unknown[] } },
}))

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.desktop }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => true }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => {
  const store = () => ({ state: env.state, readFailed: false, lastResult: null, start: () => {}, retry: vi.fn(), signIn: vi.fn() })
  return { useOrgSignInStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({ config: env.config, openWorkMailboxSettings: vi.fn() })
  return { useAppStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
vi.mock('../../../src/renderer/components/ai-config/QuotaPill', () => ({
  QuotaRing: () => createElement('span', { 'data-ring': true }),
  useComposerQuota: () => ({
    snapshot: env.quota, stale: false, hasBar: !!env.quota, ratio: 0.5, low: false,
    label: env.quota ? `Remaining quota: ${env.quota.remaining}` : '', opened: () => {},
  }),
}))
vi.mock('../../../src/renderer/components/ai-config/QuotaPopover', () => ({ QuotaDetails: () => null }))

const { OrgSignInStatus } = await import('../../../src/renderer/components/org-sign-in/OrgSignInStatus')

const signedOut: OrgSignInState = {
  status: 'signed-out', name: 'Example Org', capabilities: [{ id: 'model', label: 'Models', status: 'missing' }],
  boundTools: [], signingIn: false, canUnbindDevice: false,
}
const active: OrgSignInState = {
  ...signedOut, status: 'active', account: { displayName: 'Example Member' },
  capabilities: [{ id: 'model', label: 'Models', status: 'ready' }],
}

const render = (props: { invitation?: boolean; quotaSourceId?: string } = {}) =>
  renderToStaticMarkup(createElement(OrgSignInStatus, props))

describe('the composer organization indicator', () => {
  beforeEach(() => {
    env.desktop = true
    env.state = signedOut
    env.quota = null
    env.config = null
  })

  it('stays beside send while signed out, as the amber mark', () => {
    const html = render({ quotaSourceId: 'cloud' })
    expect(html).toContain('data-testid="org-sign-in-status"')
    expect(html).toContain('data-tone="attention"')
    expect(html).toContain('aria-label="Not signed in to Example Org"')
    expect(html).not.toContain('org-sign-in-invitation')
  })

  it('stays for an account signed in another way, whose quota is in its panel', () => {
    env.quota = { total: 100, remaining: 50 }
    expect(render({ quotaSourceId: 'cloud' })).toContain('data-tone="attention"')
  })

  it('offers the sign-in button only as the invitation, and only while signed out on the desktop', () => {
    expect(render({ invitation: true })).toContain('data-testid="org-sign-in-invitation"')
    expect(render({ invitation: true })).toContain('Sign in to Example Org')
    env.state = active
    expect(render({ invitation: true })).toBe('')
    expect(render({ quotaSourceId: 'cloud' })).toContain('data-tone="ok"')
    env.state = signedOut
    env.desktop = false
    expect(render({ invitation: true })).toBe('')
    expect(render({ quotaSourceId: 'cloud' })).toContain('data-tone="attention"')
  })

  it('stays calm with no invitation for the model account signed in with its own login', () => {
    env.config = { aiSources: { sources: [{
      id: 'org', provider: 'cloud', authType: 'oauth', managedBy: 'organization', signedInWith: 'direct', accessToken: 'tok', user: { name: 'Contractor' },
    }] } }
    expect(render({ quotaSourceId: 'org' })).toContain('data-tone="ok"')
    expect(render({ invitation: true })).toBe('')
  })
})
