/**
 * The sign-in entry at the composer's bottom left: always there in a build with
 * the organization sign-in, with an amber mark while something needs the
 * person, and a card that lists what the sign-in opens without ever naming
 * what a sign-in does not include.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const env = vi.hoisted(() => ({
  desktop: true, offered: true, language: 'en', state: null as OrgSignInState | null,
  config: null as null | { aiSources: { sources: unknown[] } },
}))

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => env.language,
}))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.desktop }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => env.offered }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => {
  const store = () => ({ state: env.state, readFailed: false, lastResult: null, start: () => {}, retry: vi.fn(), signIn: vi.fn() })
  return { useOrgSignInStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({ config: env.config, openWorkMailboxSettings: vi.fn() })
  return { useAppStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
// The card is drawn as if open, so its contents can be read from static markup.
vi.mock('../../../src/renderer/components/ui/Popover', async () => {
  const { createElement: h } = await import('react')
  return {
    Popover: ({ children }: { children: unknown }) => children,
    PopoverAnchor: ({ children }: { children: unknown }) => children,
    PopoverContent: ({ children }: { children: unknown }) => h('div', { 'data-card': true }, children as never),
  }
})

const { OrgSignInStatus } = await import('../../../src/renderer/components/org-sign-in/OrgSignInStatus')

const signedOut: OrgSignInState = {
  status: 'signed-out', name: 'Example Org', mailCapability: 'mail',
  capabilities: [
    { id: 'intranet', label: 'Internal systems', status: 'missing' },
    { id: 'mail', label: 'Mail', status: 'missing' },
  ],
  modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model' }],
  boundTools: [], signingIn: false, canUnbindDevice: false,
}
const active: OrgSignInState = {
  ...signedOut, status: 'active', account: { displayName: 'Example Member' },
  capabilities: [
    { id: 'intranet', label: 'Internal systems', status: 'ready' },
    { id: 'mail', label: 'Mail', status: 'ready' },
  ],
}

const render = () => renderToStaticMarkup(createElement(OrgSignInStatus))
const trigger = (html: string) => html.slice(0, html.indexOf('data-card'))
const card = (html: string) => html.slice(html.indexOf('data-card'))

describe('the organization sign-in entry', () => {
  beforeEach(() => {
    env.desktop = true
    env.offered = true
    env.language = 'en'
    env.state = signedOut
    env.config = null
  })

  it('names both the button and card in the current interface language', () => {
    env.state = { ...active, entryLabel: { en: 'Workspace tools', fr: 'Outils' } }
    for (const [language, label] of [['en', 'Workspace tools'], ['fr-CA', 'Outils']]) {
      env.language = language
      const html = render()
      expect(trigger(html)).toContain(`aria-label="${label}"`)
      expect(card(html)).toContain(`>${label}</span>`)
    }
  })

  it('is there only in a build with the organization sign-in', () => {
    env.offered = false
    expect(render()).toBe('')
  })

  it('invites signing in while signed out with the amber mark, and opens its card rather than the sign-in', () => {
    const html = render()
    expect(html).toContain('data-testid="org-sign-in-status"')
    expect(html).toContain('data-tone="attention"')
    expect(card(html)).toContain('>Example Org</span>')
    expect(trigger(html)).toContain('aria-label="Example Org. Not signed in to Example Org"')
    expect(trigger(html)).toContain('bg-halo-warning')
    // Rows without a status, and the sign-in's own name on the one primary button.
    expect(card(html)).toContain('Internal systems')
    expect(card(html)).toContain('Trial models')
    expect(card(html)).not.toMatch(/Not signed in<|Not included|Connected/)
    expect(card(html)).toMatch(/data-testid="org-sign-in-action"[^>]*>Example Org</)
    expect(card(html)).not.toContain('Switch')
    expect(trigger(html)).toContain('text-faint-foreground')
  })

  it('leaves the mark to the model button while there is no model at all', () => {
    env.config = { aiSources: { sources: [] } }
    const html = render()
    expect(html).toContain('data-tone="attention"')
    expect(trigger(html)).not.toContain('bg-halo-warning')
    expect(trigger(html)).toContain('text-faint-foreground')
  })

  it('describes each row, and says what a capability takes only while it is missing', () => {
    const described = (status: 'missing' | 'ready') => [
      { id: 'intranet', label: 'Internal systems', description: 'Tickets and requests', status },
      { id: 'mail', label: 'Mail', description: 'Mail and calendar', requirement: 'Needs the office app', status },
    ]
    const modelAccounts = [{ aiSourceType: 'cloud', label: 'Trial models', description: 'Ready to use', capability: 'model' }]
    env.state = { ...signedOut, capabilities: described('missing'), modelAccounts }
    let html = card(render())
    expect(html).toContain('Tickets and requests')
    expect(html).toContain('Mail and calendar · Needs the office app')
    expect(html).toContain('Ready to use')

    env.state = { ...active, capabilities: described('ready'), modelAccounts }
    html = card(render())
    expect(html).toContain('Mail and calendar')
    expect(html).not.toContain('Needs the office app')
  })

  it('is calm when signed in and fine: no mark, each row with its status, the account name and Switch', () => {
    env.state = active
    const html = render()
    expect(html).toContain('data-tone="ok"')
    expect(trigger(html)).toContain('aria-label="Example Org"')
    expect(trigger(html)).not.toContain('bg-halo-warning')
    expect(trigger(html)).toContain('text-muted-foreground')
    expect(trigger(html)).not.toContain('text-faint-foreground')
    expect(card(html)).toContain('Example Member')
    expect(card(html).match(/>Connected</g)).toHaveLength(2)
    expect(card(html)).toContain('Switch')
    expect(card(html)).not.toContain('org-sign-in-action')
  })

  it('marks an expiry and offers signing in again', () => {
    env.state = { ...active, capabilities: [active.capabilities[0], { id: 'mail', label: 'Mail', status: 'expired' }] }
    const html = render()
    expect(html).toContain('data-tone="attention"')
    expect(trigger(html)).toContain('Example Org: Mail needs signing in again')
    expect(card(html)).toContain('Expired, sign in again')
    expect(card(html)).toMatch(/data-testid="org-sign-in-action"[^>]*>Sign in again</)
  })

  it('keeps the account, expiry, manual mail and Switch after the last grant expires', () => {
    env.state = { ...active, capabilities: [
      { id: 'intranet', label: 'Internal systems', status: 'expired' },
      { id: 'mail', label: 'Mail', status: 'missing' },
    ] }
    const html = render()
    expect(trigger(html)).toContain('Example Org: Internal systems needs signing in again')
    expect(card(html)).toContain('Expired, sign in again')
    expect(card(html)).toContain('Set up by hand')
    expect(card(html)).toContain('Switch')
    expect(card(html)).toMatch(/data-testid="org-sign-in-action"[^>]*>Sign in again</)
  })

  it('marks a mailbox that needs setup', () => {
    env.state = { ...active, mailbox: { address: 'member@example.com', status: 'refused', capability: 'mail' } }
    const html = render()
    expect(trigger(html)).toContain('Example Org: Mail needs setup')
    expect(card(html)).toContain('data-status="needs-setup"')
  })

  it('offers mail a sign-in does not include as set up by hand, and names nothing else as missing', () => {
    env.state = { ...active, capabilities: [
      { id: 'intranet', label: 'Internal systems', status: 'ready' },
      { id: 'mail', label: 'Mail', status: 'missing' },
      { id: 'docs', label: 'Documents', status: 'missing' },
    ] }
    const html = render()
    expect(html).toContain('data-tone="ok"')
    expect(card(html)).toMatch(/data-status="by-hand"[\s\S]*<button[^>]*>Set up by hand<\/button>/)
    expect(card(html)).toMatch(/data-status="missing"><div[^>]*><span[^>]*>Documents<\/span><\/div><\/li>/)
    expect(html).not.toContain('Not included')
  })

  it('stays neutral while checking', () => {
    env.state = { ...signedOut, status: 'restoring' }
    const html = render()
    expect(html).toContain('data-tone="pending"')
    expect(trigger(html)).toContain('Checking Example Org sign-in')
    expect(trigger(html)).not.toContain('bg-halo-warning')
  })

  it('carries no quota, which stays with the model', () => {
    env.state = active
    expect(render()).not.toMatch(/Remaining quota|org-sign-in-quota/)
  })

  it('sends a remote client to the desktop app to sign in', () => {
    env.desktop = false
    const html = render()
    expect(card(html)).toContain('Sign in from the Halo desktop app.')
    expect(card(html)).not.toContain('org-sign-in-action')
  })

  it('stays calm for the model account signed in with its own login', () => {
    env.config = { aiSources: { sources: [{
      id: 'org', provider: 'cloud', authType: 'oauth', managedBy: 'organization', signedInWith: 'direct', accessToken: 'tok', user: { name: 'Contractor' },
    }] } }
    const html = render()
    expect(html).toContain('data-tone="ok"')
    expect(card(html)).toContain('Contractor')
    expect(card(html)).toContain('Switch')
    expect(card(html)).toContain('Set up by hand')
    expect(card(html)).not.toContain('Internal systems')
    expect(card(html)).not.toContain('org-sign-in-action')
  })
})
