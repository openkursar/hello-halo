/**
 * What the screens promise about the organization sign-in: a delegation that
 * grants everything says the organization's tools and mailbox stay the
 * owner's and names what the browser still reaches, and capability states use
 * the theme's status colors.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const env = vi.hoisted(() => ({ offered: false }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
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
    const html = renderToStaticMarkup(createElement(OrgCapabilityList, { capabilities: [
      { id: 'model', label: 'Models', status: 'ready' },
      { id: 'mail', label: 'Mail', status: 'expired' },
    ] }))
    expect(html).toContain('text-halo-success')
    expect(html).toContain('text-halo-warning')
    expect(html).not.toMatch(/text-(green|amber)-/)
  })
})
