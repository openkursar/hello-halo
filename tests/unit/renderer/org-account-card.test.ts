/**
 * The organization card's actions: one primary action, so a card already
 * signed in with the account's own login offers the organization's sign-in as
 * a secondary action, while a signed-out card leads with it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'
import type { AISource } from '../../../src/shared/types/ai-sources'

const env = vi.hoisted(() => ({ state: null as OrgSignInState | null }))

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => true }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => {
  const store = () => ({ state: env.state, readFailed: false, lastResult: null, deviceCode: null, signIn: vi.fn(), signOut: vi.fn(), retry: vi.fn() })
  return { useOrgSignInStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({ openWorkMailboxSettings: vi.fn() })
  return { useAppStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})

import { OrgAccountCard } from '../../../src/renderer/components/org-sign-in/OrgAccountCard'

const signedOut: OrgSignInState = {
  status: 'signed-out', name: 'Example Org',
  capabilities: [{ id: 'model', label: 'Models', status: 'missing' }],
  modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model' }],
  boundTools: [], signingIn: false, canUnbindDevice: true,
}
const direct = {
  id: 'org', name: 'Example Org', provider: 'cloud', authType: 'oauth', apiUrl: '', model: 'cloud-model', availableModels: [],
  managedBy: 'organization', signedInWith: 'direct', accessToken: 'tok', user: { name: 'Contractor', uid: 'c1' },
  createdAt: 't', updatedAt: 't',
} as AISource

function render(account?: AISource): string {
  return renderToStaticMarkup(createElement(OrgAccountCard, {
    account, organizationSources: account ? [account] : [], chosen: !!account, expanded: true, busy: false,
    onToggle: () => {}, onChoose: () => {}, onEdit: () => {},
  }))
}
function signInButton(html: string): string {
  const button = html.match(/<button[^>]*data-testid="org-account-sign-in"[^>]*>/)
  if (!button) throw new Error('No sign-in button')
  return button[0]
}

describe('the organization card\'s sign-in action', () => {
  beforeEach(() => { env.state = signedOut })

  it('is secondary, like Edit, on a card signed in with the account\'s own login', () => {
    const html = render(direct)
    const button = signInButton(html)
    expect(button).toContain('bg-secondary')
    expect(button).not.toContain('bg-primary')
    expect(html).toContain('Sign out')
  })

  it('leads a card that is not signed in', () => {
    expect(signInButton(render())).toContain('bg-primary')
  })
})

describe('the organization card\'s capabilities', () => {
  it('offer mail the sign-in does not include as set up by hand, never as not included', () => {
    env.state = {
      ...signedOut, status: 'active', mailCapability: 'mail', account: { displayName: 'Example Member' },
      capabilities: [{ id: 'model', label: 'Models', status: 'ready' }, { id: 'mail', label: 'Mail', status: 'missing' }],
    }
    const html = render()
    expect(html).toMatch(/data-status="by-hand"[\s\S]*Set up by hand/)
    expect(html).not.toContain('Not included')
  })
})
