/**
 * The API Key field reports a finished entry (pasted, left, Enter) and never
 * a keystroke, and shows the endpoint's refusal right under the key with a Retry.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
  getCurrentLanguage: () => 'en',
}))

import { ApiKeyField } from '../../../src/renderer/components/settings/ApiKeyField'

interface FieldProps {
  value?: string
  failureMessage?: string | null
  failureNote?: string | null
  fetching?: boolean
}

function callbacks() {
  return { onChange: vi.fn(), onCommit: vi.fn(), onPaste: vi.fn(), onRetry: vi.fn() }
}

function render(props: FieldProps = {}, handlers = callbacks()) {
  const element = createElement(ApiKeyField, { value: '', placeholder: 'key', ...props, ...handlers })
  return renderToStaticMarkup(element)
}

/** The field's elements with their React props, found without a DOM. */
function elementsOf(node: ReactNode, found: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach(child => elementsOf(child, found))
  else if (isValidElement(node)) {
    found.push(node)
    elementsOf((node.props as { children?: ReactNode }).children, found)
  }
  return found
}

// The field holds one piece of state (whether the key is shown); a call outside
// React returns the tree with that state at its initial value.
async function inputProps(handlers: ReturnType<typeof callbacks>) {
  vi.resetModules()
  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react')
    return { ...actual, useState: <T,>(initial: T) => [initial, vi.fn()] as const }
  })
  const { ApiKeyField: Field } = await import('../../../src/renderer/components/settings/ApiKeyField')
  const tree = (Field as unknown as (props: object) => ReactElement)({ value: 'abc', placeholder: 'key', ...handlers })
  vi.doUnmock('react')
  const input = elementsOf(tree).find(element => element.type === 'input')
  return input!.props as {
    onChange: (event: { target: { value: string } }) => void
    onBlur: () => void
    onPaste: () => void
    onKeyDown: (event: { key: string }) => void
  }
}

describe('ApiKeyField entry reporting', () => {
  it('reports keystrokes as plain changes, never as a finished entry', async () => {
    const handlers = callbacks()
    const input = await inputProps(handlers)
    for (const value of ['a', 'ab', 'abc']) input.onChange({ target: { value } })
    input.onKeyDown({ key: 'c' })
    expect(handlers.onChange.mock.calls.map(call => call[0])).toEqual(['a', 'ab', 'abc'])
    expect(handlers.onCommit).not.toHaveBeenCalled()
    expect(handlers.onPaste).not.toHaveBeenCalled()
  })

  it('reports a finished entry when the field is left or Enter is pressed', async () => {
    const handlers = callbacks()
    const input = await inputProps(handlers)
    input.onBlur()
    expect(handlers.onCommit).toHaveBeenCalledTimes(1)
    input.onKeyDown({ key: 'Enter' })
    expect(handlers.onCommit).toHaveBeenCalledTimes(2)
  })

  it('reports a paste on its own, so the form can commit after the pasted text lands', async () => {
    const handlers = callbacks()
    const input = await inputProps(handlers)
    input.onPaste()
    expect(handlers.onPaste).toHaveBeenCalledTimes(1)
    expect(handlers.onCommit).not.toHaveBeenCalled()
  })
})

describe('ApiKeyField failure line', () => {
  it('shows the endpoint\'s words under the key, with a Retry', () => {
    const html = render({ value: 'k', failureMessage: 'The gateway refused this key: ip blacklist denied' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('The gateway refused this key: ip blacklist denied')
    expect(html).toContain('Retry')
    const input = html.match(/<input\b[^>]*>/)?.[0]
    expect(input).toContain('type="password"')
    expect(input).toContain('aria-invalid="true"')
    expect(html.indexOf('<input')).toBeLessThan(html.indexOf('role="alert"'))
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf('Retry'))
  })

  it('keeps the key in the field', () => {
    expect(render({ value: 'secret-key', failureMessage: 'refused' })).toContain('value="secret-key"')
  })

  it('shows no line without a failure', () => {
    const html = render({ value: 'k' })
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('Retry')
  })

  it('says what the refusal means for saving, next to it', () => {
    const html = render({ failureMessage: 'refused', failureNote: 'Saving waits until the gateway accepts this key.' })
    expect(html).toMatch(/>refused<[\s\S]*>Saving waits until the gateway accepts this key\.</)
  })

  it('names the show/hide button for assistive technology', () => {
    expect(render({ value: 'k' })).toContain('aria-label="Show API key"')
  })

  it.each([false, true])('disables only a Retry already in progress (fetching: %s)', fetching => {
    const html = render({ failureMessage: 'refused', fetching })
    const retry = html.match(/<button\b[\s\S]*?<\/button>/g)?.find(button => button.includes('Retry'))
    expect(retry).toBeDefined()
    expect(retry?.includes(' disabled=""')).toBe(fetching)
  })
})
