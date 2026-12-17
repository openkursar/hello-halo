import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { TokenUsage } from '../../../src/renderer/types'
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
    expect(html).toContain('Estimated cost $0.30')
    expect(html).not.toContain('$0.50')
    expect(render(true, usage({ totalCostUsd: 0.003 }))).toContain('Estimated cost $0.0030')
  })

  it('keeps context and tokens but no charge for a load-balancing group', () => {
    const html = render(false)
    expect(html).not.toContain('$')
    expect(html).toContain('Used 12K / 200K')
    expect(html).toContain('6%')
    expect(html).toContain('Input')
    expect(html).toContain('Output')
  })

  it.each([0, -1, NaN, Infinity])('never displays a nonpositive or nonfinite price: %s', totalCostUsd => {
    expect(render(true, usage({ totalCostUsd }))).not.toContain('Estimated cost')
  })

  it('warns as the context fills even when dollars are hidden', () => {
    expect(render(false, usage({ inputTokens: 170_000 }))).toContain('Approaching context limit')
    expect(render(false, usage({ inputTokens: 195_000 }))).toContain('Context will be automatically compressed soon')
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
      { label: 'Input', value: 30 }, { label: 'Output', value: 0, reasoning: null },
      { label: 'Cache read', value: null }, { label: 'Cache write', value: null },
    ])
  })

  it('counts a split cache read exactly once when another call reported inclusive input', () => {
    const mixed: UsageComponents = { ...components, inputInclusive: true,
      input: { quality: 'reported', value: 140 }, cacheRead: { quality: 'reported', value: 60 } }
    expect(usageComponentRows(mixed)).toEqual([
      { label: 'Input (incl. cache)', value: 200 }, { label: 'Output', value: 0, reasoning: null }, { label: 'Cache write', value: null },
    ])
    expect(usageComponentRows({ ...mixed, input: { quality: 'absent', value: null } })[0].value).toBeNull()
  })

  it('omits the unsplit cache row and keeps reported reasoning within output, including zero', () => {
    expect(usageComponentRows({ ...components, inputInclusive: true, reasoning: { quality: 'reported', value: 0 } })).toEqual([
      { label: 'Input (incl. cache)', value: 30 }, { label: 'Output', value: 0, reasoning: 0 }, { label: 'Cache write', value: null },
    ])
  })
})
