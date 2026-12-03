/**
 * What the screens promise about the organization sign-in: a delegation that
 * grants everything says the organization's tools and mailbox stay the
 * owner's and names what the browser still reaches, capability states use the
 * theme's status colors, and each listed model account offers a retry only
 * where one can change it.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgModelAccountList } from '../../../src/renderer/components/org-sign-in/OrgCapabilityList'

const env = vi.hoisted(() => ({ offered: false }))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => env.offered }))

const { DelegationPresetPicker } = await import('../../../src/renderer/components/capability/DelegationPresetPicker')
const { OrgCapabilityList } = await import('../../../src/renderer/components/org-sign-in/OrgCapabilityList')

const picker = () => renderToStaticMarkup(createElement(DelegationPresetPicker, { value: 'full', onChange: vi.fn(), title: 'Permission', subtitle: 'For colleagues' }))

describe('the organization sign-in next to a delegation that grants everything', () => {
  it('keeps its tools and mailbox the owner\'s, says the browser still opens signed-in pages, and is not mentioned otherwise', () => {
    env.offered = true
    expect(picker()).toContain('your organization&#x27;s tools and mailbox, stay yours; with the browser on, it can still open organization pages you are signed in to, as you.')
    env.offered = false
    expect(picker()).toContain('Operating Halo itself stays yours.')
    expect(picker()).not.toContain('organization')
  })
})

describe('capability states', () => {
  it('use the theme status colors', () => {
    const html = renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: true, capabilities: [
      { id: 'model', label: 'Models', status: 'ready' },
      { id: 'mail', label: 'Mail', status: 'expired' },
    ] }))
    expect(html).toContain('text-halo-success')
    expect(html).toContain('text-halo-warning')
    expect(html).not.toMatch(/text-(green|amber)-/)
  })

  it('never say what a sign-in does not include: mail is offered by hand, anything else shows no status', () => {
    const open = vi.fn()
    const capabilities = [
      { id: 'intranet', label: 'Internal systems', status: 'ready' as const },
      { id: 'mail', label: 'Mail', status: 'missing' as const },
      { id: 'docs', label: 'Documents', status: 'missing' as const },
    ]
    const html = renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: true, capabilities, byHand: { capability: 'mail', open } }))
    expect(html).not.toContain('Not included')
    expect(html).toMatch(/data-status="by-hand"><div[^>]*><span[^>]*>Mail<\/span><button[^>]*>Set up by hand<\/button><\/div>/)
    expect(html).toMatch(/data-status="missing"><div[^>]*><span[^>]*>Documents<\/span><\/div><\/li>/)
    expect(renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: true, capabilities }))).not.toMatch(/Not included|Set up by hand/)
  })

  it('show no status at all while signed out, when asked not to', () => {
    const capabilities = [{ id: 'mail', label: 'Mail', status: 'missing' as const }]
    expect(renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: false, capabilities }))).toContain('Not signed in')
    expect(renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: false, capabilities, showStatus: false }))).not.toContain('Not signed in')
  })
})

describe('the model accounts listed after the capabilities', () => {
  const capabilities = [{ id: 'model', label: 'Models', status: 'ready' as const }]
  const list = (modelAccounts: Partial<OrgModelAccountList>) => renderToStaticMarkup(createElement(OrgCapabilityList, { signedIn: true, capabilities, modelAccounts: {
    rows: [], onRetry: vi.fn(), retrying: null, disabled: false, error: null, ...modelAccounts,
  } }))
  const retries = (html: string) => html.match(/aria-label="Retry [^"]+"/g) ?? []

  it('lists each one and offers a retry, named for its account, only to one not connected', () => {
    const html = list({ rows: [
      { aiSourceType: 'a', label: 'Trial models', status: 'not-connected' },
      { aiSourceType: 'b', label: 'Team models', status: 'ready' },
      { aiSourceType: 'c', label: 'Lab models', status: 'expired' },
    ] })
    expect(html.match(/data-testid="org-model-account"/g)).toHaveLength(3)
    // Signing in again after an expiry is the card's own action, never a second button here.
    expect(retries(html)).toEqual(['aria-label="Retry Trial models"'])
    expect(html).toContain('Expired, sign in again')
  })

  it('keeps a 44px touch target on narrow screens', () => {
    const html = list({ rows: [{ aiSourceType: 'a', label: 'Trial models', status: 'not-connected' }] })
    expect(html).toMatch(/aria-label="Retry Trial models"[^>]*class="[^"]*\bmin-h-11\b[^"]*\bsm:min-h-0\b/)
  })

  it('says why the last retry failed only beside its account while it is still not connected', () => {
    const error = { aiSourceType: 'a', message: 'Could not connect Trial models. Please try again later.' }
    expect(list({ rows: [{ aiSourceType: 'a', label: 'Trial models', status: 'not-connected' }], error })).toContain('role="alert"')
    expect(list({ rows: [{ aiSourceType: 'a', label: 'Trial models', status: 'ready' }], error })).not.toContain('role="alert"')
    expect(list({ rows: [{ aiSourceType: 'b', label: 'Team models', status: 'not-connected' }], error })).not.toContain('role="alert"')
  })

  it('holds every retry while one runs', () => {
    const html = list({ rows: [
      { aiSourceType: 'a', label: 'Trial models', status: 'not-connected' },
      { aiSourceType: 'b', label: 'Team models', status: 'not-connected' },
    ], retrying: 'a' })
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2)
    expect(html.match(/animate-spin/g)).toHaveLength(1)
  })
})
