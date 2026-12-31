import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Message, TokenUsage } from '../../../src/renderer/types'
import { nextTranscriptRows } from '../../../src/renderer/components/chat/transcript/transcript-rows'
import type { UsageComponents } from '../../../src/shared/types/usage'

const env = vi.hoisted(() => ({ open: false }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react,
    useRef: (initial: unknown) => react.useRef(initial === null ? { isConnected: true, getBoundingClientRect: () => ({ top: 320, bottom: 344, left: 20 }) } : initial),
    useState: (initial: unknown) => initial === null ? [env.open ? { left: 20, top: 350 } : null, (value: unknown) => { env.open = value != null }] : react.useState(initial),
    useLayoutEffect: () => {},
  }
})
vi.mock('react-dom', () => ({ createPortal: (children: ReactElement) => children }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => false }))
vi.mock('../../../src/renderer/i18n', () => {
  const t = (key: string, values?: Record<string, unknown>) => key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name]))
  return { default: { t }, useTranslation: () => ({ t }), getCurrentLanguage: () => 'en' }
})

import { TokenUsageIndicator } from '../../../src/renderer/components/chat/TokenUsageIndicator'
import { TokenCostContext } from '../../../src/renderer/components/chat/token-cost-context'
import { usageComponentRows } from '../../../src/renderer/lib/usage-format'

const usage = (extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: 12_000, outputTokens: 800, cacheReadTokens: 0, cacheCreationTokens: 0,
  totalCostUsd: 0.5, contextWindow: 200_000, ...extra,
} as TokenUsage)

function render(costShown?: boolean, tokenUsage = usage(), previousCost = 0) {
  vi.stubGlobal('window', { innerWidth: 900, innerHeight: 700 })
  vi.stubGlobal('document', { body: {} })
  let button: ReactElement
  function Reply() {
    const tree = TokenUsageIndicator({ messageId: 'reply', tokenUsage, previousCost })
    button = tree.props.children[0]
    return tree
  }
  const element = costShown === undefined ? createElement(Reply) : createElement(TokenCostContext.Provider, { value: costShown }, createElement(Reply))
  env.open = false
  expect(renderToStaticMarkup(element)).not.toContain('role="tooltip"')
  button!.props.onPointerEnter({ pointerType: 'mouse' })
  const html = renderToStaticMarkup(element)
  expect(html).toContain('role="tooltip"')
  return html
}

afterEach(() => { vi.unstubAllGlobals() })

describe('reply cost', () => {
  it('shows only this reply’s estimated charge, not the cumulative charge', () => {
    const html = render(undefined, usage(), 0.2)
    expect(html).toContain('Estimated cost')
    expect(html).toContain('$0.30')
    expect(html).not.toContain('$0.50')
    expect(render(true, usage({ totalCostUsd: 0.003 }))).toContain('$0.0030')
  })

  it('never subtracts a previous estimate from a turn price', () => {
    expect(render(true, usage({ costScope: 'turn' }), 0.2)).toContain('$0.50')
    expect(render(true, usage({ costScope: 'turn', totalCostUsd: 0.1 }), 0.5)).toContain('$0.10')
    expect(render(false, usage({ costScope: 'turn' }), 0.2)).not.toContain('$')
  })

  it('keeps legacy and session estimates cumulative without carrying a turn price into the next session', () => {
    const messages = [
      usage({ totalCostUsd: 0.2 }), usage({ totalCostUsd: 0.5, costScope: 'session' }),
      usage({ totalCostUsd: 0.2, costScope: 'turn' }), usage({ totalCostUsd: 0.5, costScope: 'turn' }),
      usage({ totalCostUsd: 0.1, costScope: 'turn' }), usage({ totalCostUsd: 0.2, costScope: 'session' }),
      usage({ totalCostUsd: 0, costScope: 'session' }), usage({ totalCostUsd: 0.6, costScope: 'session' }),
    ].map((tokenUsage, index): Message => ({ id: `reply-${index}`, role: 'assistant', content: 'Done.', timestamp: '', tokenUsage }))
    const initial = nextTranscriptRows(null, messages.slice(0, 6), false)
    const added = nextTranscriptRows(initial, messages, false)
    expect(added.previousCosts).toEqual(nextTranscriptRows(null, messages, false).previousCosts)
    const charges = added.messages.map((message, index) => render(true, message.tokenUsage, added.previousCosts[index]).match(/\$[\d.]+/)?.[0])
    expect(charges).toEqual(['$0.20', '$0.30', '$0.20', '$0.50', '$0.10', '$0.20', undefined, '$0.40'])
  })

  it('keeps context and tokens but no charge for a load-balancing group', () => {
    const html = render(false)
    expect(html).not.toContain('$')
    expect(html).toContain('Context 12K')
    expect(html).toContain('12K / 200K')
    expect(html).toContain('6%')
    expect(html).toContain('Input')
    expect(html).toContain('Output')
  })

  it.each([0, -1, NaN, Infinity])('never displays a nonpositive or nonfinite price: %s', totalCostUsd => {
    expect(render(true, usage({ totalCostUsd }))).not.toContain('Estimated cost')
  })

  it.each([[170_000, '85%'], [195_000, '98%'], [204_000, '102%']])('shows the recorded context at %s tokens without predicting compression', (inputTokens, percent) => {
    const html = render(false, usage({ inputTokens }))
    expect(html).toContain(percent)
    expect(html).not.toMatch(/Approaching context limit|automatically compressed soon/)
  })
})

describe('the token breakdown shared by activity details and reply popups', () => {
  const components: UsageComponents = {
    input: { value: 30, quality: 'estimated' }, output: { value: 0, quality: 'reported' },
    cacheRead: { value: 0, quality: 'zero_filled' }, cacheCreation: { value: null, quality: 'absent' },
    reasoning: { value: 0, quality: 'zero_filled' }, inputInclusive: false,
  }

  it('keeps a measured zero but never fills missing detailed figures from the legacy summary', () => {
    expect(usageComponentRows(components, usage())).toEqual([
      { label: 'Uncached input', value: 30 }, { label: 'Cache read', value: null },
      { label: 'Cache write', value: null }, { label: 'Output', value: 0, reasoning: null },
    ])
  })

  it('counts a split cache read exactly once when another call reported inclusive input', () => {
    const mixed: UsageComponents = { ...components, inputInclusive: true,
      input: { quality: 'reported', value: 140 }, cacheRead: { quality: 'reported', value: 60 } }
    expect(usageComponentRows(mixed)).toEqual([
      { label: 'Input', value: 200 }, { label: 'Of which cache read (partially known)', value: 60 },
      { label: 'Cache write', value: null }, { label: 'Output', value: 0, reasoning: null },
    ])
    expect(usageComponentRows({ ...mixed, input: { quality: 'absent', value: null } })[0].value).toBeNull()
  })

  it('distinguishes a partial zero from both an explicit zero and a missing cache read', () => {
    const known: UsageComponents = { ...components, cacheRead: { quality: 'reported', value: 0 } }
    expect(usageComponentRows(known)[1]).toEqual({ label: 'Cache read', value: 0 })
    expect(usageComponentRows({ ...known, cacheReadPartial: true })[1]).toEqual({ label: 'Cache read (partially known)', value: 0 })
    expect(usageComponentRows({ ...known, inputInclusive: true })[1]).toEqual({ label: 'Of which cache read (partially known)', value: 0 })
  })

  it('omits the unsplit cache row and keeps reported reasoning within output, including zero', () => {
    expect(usageComponentRows({ ...components, inputInclusive: true, reasoning: { quality: 'reported', value: 0 } })).toEqual([
      { label: 'Input (incl. cache)', value: 30 }, { label: 'Cache write', value: null }, { label: 'Output', value: 0, reasoning: 0 },
    ])
  })
})
