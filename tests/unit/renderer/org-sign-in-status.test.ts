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
  desktop: true, offered: true, language: 'en', state: null as OrgSignInState | null, lastResult: null as string | null,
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
  const store = () => ({ state: env.state, readFailed: false, lastResult: env.lastResult, start: () => {}, retry: vi.fn(), signIn: vi.fn() })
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
    env.lastResult = null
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
    env.config = { aiSources: { sources: [{ authType: 'api-key', apiKey: 'fixture' }] } }
    const html = render()
    expect(trigger(html)).not.toContain(' title=')
    expect(card(html)).not.toContain('You can keep chatting without it.')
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

  it('shows requirements only before signing in, even when the signed-in method does not grant mail or models', () => {
    const capabilities: OrgSignInState['capabilities'] = [
      { id: 'intranet', label: 'Internal systems', description: 'Tickets and requests', status: 'missing' },
      { id: 'mail', label: 'Mail', description: 'Mail and calendar', requirement: 'Needs the office app', status: 'missing' },
    ]
    const modelAccounts = [{ aiSourceType: 'cloud', label: 'Trial models', description: 'Ready to use', requirement: 'Needs model access', capability: 'model' }]
    env.state = { ...signedOut, capabilities, modelAccounts }
    let html = card(render())
    expect(html).toContain('>Tickets and requests<')
    expect(html).toContain('>Mail and calendar · Needs the office app<')
    expect(html).toContain('>Ready to use · Needs model access<')

    env.state = { ...active, capabilities: [{ ...capabilities[0], status: 'ready' }, capabilities[1]], modelAccounts }
    html = card(render())
    expect(html).toContain('>Mail and calendar<')
    expect(html).toContain('>Ready to use<')
    expect(html).toContain('>Set up by hand<')
    expect(html).not.toMatch(/Needs the office app|Needs model access/)
  })

  it('resolves each signed-out description and requirement before combining them, including a requirement on its own', () => {
    env.language = 'fr-CA'
    env.state = { ...signedOut,
      capabilities: [{ id: 'mail', label: 'Mail', requirement: { en: 'Needs the office app', fr: 'Application requise' }, status: 'missing' }],
      modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model', description: 'Signed-in details',
        signedOutDescription: { en: 'No setup needed', fr: 'Sans configuration' }, requirement: { fr: 'Compte requis' } }],
    }
    const html = card(render())
    expect(html).toContain('>Application requise<')
    expect(html).toContain('>Sans configuration · Compte requis<')
    expect(html).not.toMatch(/Signed-in details|\[object Object\]/)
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
    expect(card(html)).toContain('Switch sign-in method</button>')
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
    expect(card(html)).toContain('Switch sign-in method</button>')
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

  it('keeps an unconfirmed sign-out visible even if the provider already reports signed out', () => {
    env.lastResult = 'sign-out-failed'
    const html = card(render())
    expect(html).toContain('Could not confirm sign-out. Please try again.')
    expect(html).toMatch(/<button[^>]*>Retry<\/button>/)
    expect(html).not.toContain('org-sign-in-action')
  })

  it.each(['session', 'device'] as const)('offers Retry, not sign-in or a busy message, for an unfinished %s sign-out', scope => {
    env.state = { ...signedOut, pendingSignOut: scope }
    const html = render()
    expect(trigger(html)).toContain('Could not confirm sign-out. Please try again.')
    expect(card(html)).toMatch(/<button[^>]*>Retry<\/button>/)
    expect(card(html)).not.toContain('org-sign-in-action')
    expect(card(html)).not.toContain('Another sign-in is in progress.')
  })

  it('explains why a conflicting request did not switch the active login', () => {
    env.lastResult = 'busy'
    expect(card(render())).toContain('Another sign-in is in progress. Finish or cancel it before switching.')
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

  describe('details the build gives', () => {
    const detailed = (state: OrgSignInState): OrgSignInState => ({
      ...state,
      capabilities: state.capabilities.map(capability => capability.id === 'intranet'
        ? { ...capability, icon: 'server', description: { en: 'Tickets, requirements', 'zh-CN': '工单、需求' } }
        : { ...capability, icon: 'unknown-icon', description: 'Work mail, calendar' }),
      modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model', icon: 'sparkles', description: 'Quota beside the input', signedOutDescription: 'No setup needed' }],
    })

    it('shows each row with its description but no icon tile, and the way the person signed in beside Switch', () => {
      env.state = { ...detailed(active), method: { label: 'Phone scan' } }
      const html = card(render())
      expect(html).toContain('Tickets, requirements')
      expect(html).toContain('Work mail, calendar')
      expect(html).toContain('Quota beside the input')
      expect(html).not.toContain('No setup needed')
      expect(html).not.toMatch(/<li\b[^>]*data-testid="org-(?:capability|model-account)"[^>]*>(?:(?!<\/li>)[\s\S])*?<svg/)
      expect(html).toMatch(/>Phone scan<\/span>[\s\S]*Switch/)
      expect(html.match(/>Connected</g)).toHaveLength(2)
    })

    it('resolves descriptions in the interface language', () => {
      env.state = detailed(active)
      env.language = 'zh-CN'
      expect(card(render())).toContain('工单、需求')
    })

    it('shows the known login and name only once, and does not borrow a different person’s name', () => {
      const account = { username: 'member', displayName: 'Example Member' }
      env.state = { ...detailed(active), account }
      expect(card(render())).toContain('>member(Example Member)</span>')
      account.displayName = 'member(Example Member)'
      expect(card(render())).toContain('>member(Example Member)</span>')
      account.displayName = 'member'
      const model = { id: 'org', provider: 'cloud', managedBy: 'organization', user: { uid: 'other', name: 'Other Member' } }
      env.config = { aiSources: { sources: [model] } }
      expect(card(render())).toContain('>member</span>')
      expect(card(render())).not.toContain('Other Member')
      model.user = { uid: 'member', name: 'Example Member' }
      expect(card(render())).toContain('>member(Example Member)</span>')
    })

    it('names a direct account and its sign-in from the configured alternative', () => {
      env.state = detailed(signedOut)
      env.state.modelAccounts![0].directSignInLabel = { en: 'Account login', fr: 'Compte direct' }
      env.config = { aiSources: { sources: [{ provider: 'cloud', managedBy: 'organization', signedInWith: 'direct', accessToken: 'test', user: { name: 'Example Member', uid: 'member' } }] } }
      env.language = 'fr-CA'
      const html = card(render())
      expect(html).toContain('>member(Example Member)</span>')
      expect(html).toContain('>Compte direct</span>')
    })

    it('shortens an expiry to Expired, as the card offers signing in again below', () => {
      env.state = detailed({ ...active, capabilities: [active.capabilities[0], { id: 'mail', label: 'Mail', status: 'expired' }] })
      const html = card(render())
      expect(html).toContain('>Expired<')
      expect(html).not.toContain('Expired, sign in again')
    })

    it('says signing in opens the rows and uses the signed-out description while signed out, with no status', () => {
      env.state = detailed(signedOut)
      const html = card(render())
      expect(html).toContain('Available after Example Org')
      expect(html).toContain('No setup needed')
      expect(html).not.toContain('Quota beside the input')
      expect(html).not.toMatch(/Connected|Not signed in</)
    })

    it('renders as before without them: no tiles, no description lines, no footer label', () => {
      env.state = active
      const html = card(render())
      expect(html).not.toContain('place-items-center')
      expect(html).not.toContain('text-faint-foreground')
      expect(html).toMatch(/class="flex items-center gap-2\.5 justify-end"><button/)
      env.state = signedOut
      expect(card(render())).toContain('Available after Example Org')
    })
  })

  it('stays calm for the model account signed in with its own login', () => {
    env.config = { aiSources: { sources: [{
      id: 'org', provider: 'cloud', authType: 'oauth', managedBy: 'organization', signedInWith: 'direct', accessToken: 'tok', user: { name: 'Contractor' },
    }] } }
    const html = render()
    expect(html).toContain('data-tone="ok"')
    expect(card(html)).toContain('Contractor')
    expect(card(html)).toContain('Switch sign-in method</button>')
    expect(card(html)).toContain('Set up by hand')
    expect(card(html)).not.toContain('Internal systems')
    expect(card(html)).not.toContain('org-sign-in-action')
  })
})
