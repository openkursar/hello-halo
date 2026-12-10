import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamTurnNotice, TeamTurnView } from '../../../src/renderer/components/chat/TeamTurnNotice'
import { TurnErrorBubble } from '../../../src/renderer/components/chat/TurnErrorBubble'

const env = vi.hoisted(() => ({ remote: false }))
vi.mock('../../../src/renderer/api', () => ({ api: { isRemoteMode: () => env.remote } }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({
  t: (text: string, values: Record<string, unknown> = {}) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(values[key])),
}) }))

const render = (timeoutMs: number | undefined, local: boolean) => renderToStaticMarkup(
  createElement(TeamTurnView.Provider, { value: { name: 'Reviewer', local } }, createElement(TeamTurnNotice, { timeoutMs }))
)

describe('how a member reply ended', () => {
  beforeEach(() => { env.remote = false })

  it('names the actual deadline and offers a local setting only where it applies', () => {
    const html = render(17 * 60_000, true)
    expect(html).toContain('Reviewer reached the 17-minute time limit')
    expect(html).toContain('Adjust turn time limit')
    expect(html).not.toContain('Something went wrong')
    expect(render(17 * 60_000, false)).not.toContain('Adjust turn time limit')
    env.remote = true
    expect(render(17 * 60_000, true)).not.toContain('Adjust turn time limit')
  })

  it('does not invent a time limit from an unknown retirement or a malformed value', () => {
    for (const value of [undefined, 0, -1, NaN, Infinity]) {
      expect(render(value, true)).toContain('This reply was interrupted.')
      expect(render(value, true)).not.toContain('time limit')
    }
    const bubble = createElement(TurnErrorBubble, { error: 'Chat session ended before the reply completed.' })
    const old = renderToStaticMarkup(createElement(TeamTurnView.Provider, { value: { name: 'Reviewer', local: true } }, bubble))
    expect(old).toContain('This reply was interrupted.')
    expect(old).not.toContain('Something went wrong')
    expect(old).not.toContain('<button')
    const ordinary = renderToStaticMarkup(bubble)
    expect(ordinary).toContain('Something went wrong')
    expect(ordinary).toContain('Chat session ended before the reply completed.')
    expect(ordinary).not.toContain('This reply was interrupted.')
  })

  it('keeps a genuine provider error visible and does not treat its timeout as the team deadline', () => {
    const bubble = createElement(TurnErrorBubble, { error: 'Upstream request timed out' })
    for (const html of [renderToStaticMarkup(bubble), renderToStaticMarkup(createElement(TeamTurnView.Provider, { value: { name: 'Reviewer', local: true } }, bubble))]) {
      expect(html).toContain('Something went wrong')
      expect(html).toContain('Upstream request timed out')
      expect(html).not.toContain('Adjust turn time limit')
    }
  })
})
