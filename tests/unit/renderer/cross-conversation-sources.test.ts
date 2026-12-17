import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Message } from '../../../src/renderer/types'

const state = vi.hoisted(() => ({ currentSpaceId: 's', spaceStates: new Map() }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ useChatStore: (select: (value: typeof state) => unknown) => select(state) }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: () => [] }))
vi.mock('../../../src/renderer/utils/conversation-navigation', () => ({ navigateToConversation: vi.fn(), navigateToAppChat: vi.fn() }))

import { useCrossConversationSources } from '../../../src/renderer/components/chat/cross-conversation/useCrossConversationSources'

it('shares title reads across deliveries, follows renames and falls back to a non-clickable snapshot on deletion', () => {
  const title = vi.fn(() => 'Current')
  state.spaceStates.set('s', { conversations: [{ id: 'c', get title() { return title() } }] })
  const delivery: Message = { id: 'm', role: 'system', content: 'result', timestamp: 'now', source: 'cross-conversation',
    metadata: { fromConversationId: 'c', fromConversationTitle: 'Original' } }
  function Row() {
    const source = useCrossConversationSources([delivery]).get('m')!
    return createElement(source.open ? 'button' : 'span', null, source.title)
  }
  const render = () => renderToStaticMarkup(createElement(Row))
  expect(render()).toBe('<button>Current</button>')
  expect(render()).toBe('<button>Current</button>')
  expect(title).toHaveBeenCalledTimes(1)
  state.spaceStates.set('s', { conversations: [{ id: 'c', title: 'Revised' }] })
  expect(render()).toBe('<button>Revised</button>')
  state.spaceStates.set('s', { conversations: [] })
  expect(render()).toBe('<span>Original</span>')
})
