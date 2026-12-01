/**
 * The quota ring and its panel warn in the theme's warning color, so a low or
 * possibly outdated quota reads the same in dark and light themes.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }), getCurrentLanguage: () => 'en' }))
vi.mock('../../../src/renderer/api', () => ({ api: { openExternal: vi.fn() } }))
vi.mock('../../../src/renderer/hooks/useSourceQuota', () => ({ useSourceQuota: vi.fn() }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: vi.fn() }))
vi.mock('../../../src/renderer/services/home-telemetry', () => ({ trackHome: vi.fn() }))

const { QuotaRing } = await import('../../../src/renderer/components/ai-config/QuotaPill')
const { QuotaDetails } = await import('../../../src/renderer/components/ai-config/QuotaPopover')

describe('quota warnings', () => {
  it('use the theme warning color for a low ring and an outdated reading', () => {
    const ring = renderToStaticMarkup(createElement(QuotaRing, { ratio: 0.1, low: true }))
    const details = renderToStaticMarkup(createElement(QuotaDetails, { snapshot: { total: 100, used: 90, remaining: 10 } as never, stale: true }))
    expect(ring).toContain('stroke-halo-warning')
    expect(details).toContain('text-halo-warning')
    expect(ring + details).not.toMatch(/amber-/)
  })
})
