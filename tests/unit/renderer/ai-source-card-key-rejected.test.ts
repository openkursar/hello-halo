/**
 * An API-key account whose gateway refused its requests says so on its card,
 * with the gateway's own words, and points at Edit.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/components/icons/BrandIcons', () => ({ getBrandIcon: () => null }))

import { AISourceCard } from '../../../src/renderer/components/settings/AISourceCard'
import type { AISource } from '../../../src/shared/types/ai-sources'

const source: AISource = {
  id: 'gateway', name: 'Gateway account', provider: 'custom', authType: 'api-key', apiUrl: 'http://gateway.example/v1', apiKey: 'key',
  model: 'model-a', availableModels: [{ id: 'model-a', name: 'model-a' }], isPreset: true,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}
const refused = { detail: 'ip blacklist denied: test environment', at: '2026-12-01T00:00:00.000Z' }

function render(account: AISource, expanded: boolean): string {
  return renderToStaticMarkup(createElement(AISourceCard, {
    source: account, chosen: false, expanded, busy: false, signingOut: false,
    onHighlightEnd: vi.fn(), onToggle: vi.fn(), onChoose: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onLogout: vi.fn(),
  }))
}

describe('the account card after the gateway refused the account', () => {
  it('says it on the collapsed card without claiming the key is invalid', () => {
    const html = render({ ...source, keyRejected: refused }, false)
    expect(html).toContain('The gateway refused this account’s requests')
    expect(html).not.toMatch(/invalid/i)
  })

  it('shows the gateway\'s own text, as plain text, and a primary Edit once opened', () => {
    const html = render({ ...source, keyRejected: refused }, true)
    expect(html).toContain('ip blacklist denied: test environment')
    expect(html).not.toContain('role="alert"')
    expect(html).toMatch(/data-ai-source-edit[^>]*class="[^"]*bg-primary/)
  })

  it('puts the notice on its own full-width line on narrow screens and in the title column from the sm breakpoint', () => {
    const html = render({ ...source, keyRejected: refused }, false)
    expect(html).toMatch(/class="[^"]*hidden sm:flex[^"]*"[^>]*>[^<]*<svg[^>]*>.*?The gateway refused/s)
    expect(html).toMatch(/<div class="[^"]*sm:hidden[^"]*"><p[^>]*>.*?The gateway refused/s)
  })

  it('still says so when the gateway gave no text', () => {
    const html = render({ ...source, keyRejected: { at: refused.at } }, true)
    expect(html).toContain('The gateway refused this account’s requests')
    expect(html).not.toContain('ip blacklist')
  })

  it('shows nothing of the kind for an account the gateway accepts', () => {
    const html = render(source, true)
    expect(html).not.toContain('refused')
    expect(html).not.toMatch(/data-ai-source-edit[^>]*class="[^"]*bg-primary/)
  })

  it('never shows it on a signed-in account', () => {
    const html = render({ ...source, authType: 'oauth', keyRejected: refused }, true)
    expect(html).not.toContain('refused')
  })
})
