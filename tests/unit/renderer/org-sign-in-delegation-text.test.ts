/**
 * What the screens promise about the organization sign-in: a delegation that
 * grants everything says the sign-in stays the owner's, and capability states
 * use the theme's status colors.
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
  it('is named as staying the owner\'s where the build has it, and not mentioned otherwise', () => {
    env.offered = true
    expect(picker()).toContain('Operating Halo itself and your organization sign-in stay yours.')
    env.offered = false
    expect(picker()).toContain('Operating Halo itself stays yours.')
    expect(picker()).not.toContain('organization sign-in')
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
