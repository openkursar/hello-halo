import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Message, Thought } from '../../../src/renderer/types'

vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (value: string) => value }) }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({
  useChatStore: (select: (state: unknown) => unknown) => select({ loadMessageThoughts: async () => [], currentSpaceId: 'space' }),
  selectActiveConversationId: () => 'conversation',
}))
vi.mock('../../../src/renderer/stores/space.store', () => ({ useSpaceStore: (select: (state: unknown) => unknown) => select({ currentSpace: null }) }))
vi.mock('../../../src/renderer/components/references', () => ({
  useConversationReferenceScope: () => null, useTextReferences: () => {},
  MessageReferenceChips: () => null, MessageTaskCard: () => null,
}))
vi.mock('../../../src/renderer/components/chat/CollapsedThoughtProcess', () => ({
  CollapsedThoughtProcess: () => createElement('div', { 'data-process': 'inline' }, 'Thought process'),
  LazyCollapsedThoughtProcess: () => createElement('div', { 'data-process': 'lazy' }, 'Thought process'),
}))
vi.mock('../../../src/renderer/components/chat/StandingWork', () => ({ StandingRunLine: () => 'Compact reminder' }))
vi.mock('../../../src/renderer/components/chat/ArrivalCard', () => ({ TrailingArrivals: () => null }))
vi.mock('../../../src/renderer/components/chat/transcript', () => ({ mergeArrivalThoughts: () => [], toArrivalThought: () => null }))
vi.mock('../../../src/renderer/components/chat/cross-conversation', () => ({
  CrossConversationNotice: () => null,
  isCrossConversationMessage: () => false, isCrossConversationNotice: () => false,
}))
vi.mock('../../../src/renderer/components/chat/team-collab', () => ({ ReplyOpeners: () => null, receivedLineKey: () => null }))
vi.mock('../../../src/renderer/components/tool/BrowserTaskCard', () => ({ BrowserTaskCard: () => null, isBrowserTool: () => false }))
vi.mock('../../../src/renderer/components/tool/TerminalTaskCard', () => ({ TerminalTaskCard: () => null, isTerminalTool: () => false }))
vi.mock('../../../src/renderer/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => createElement('span', null, content) }))
vi.mock('../../../src/renderer/components/diff', () => ({ FileChangesFooter: () => null }))
vi.mock('../../../src/renderer/components/chat/ImageAttachmentPreview', () => ({ MessageImages: () => null }))
vi.mock('../../../src/renderer/components/chat/TokenUsageIndicator', () => ({ TokenUsageIndicator: () => null }))
vi.mock('../../../src/renderer/components/chat/SourceChips', () => ({ SourceChips: () => null }))
vi.mock('../../../src/renderer/components/goal', () => ({ GoalSetBadge: () => null }))

import { MessageRow, TeamInputViewer } from '../../../src/renderer/components/chat/MessageRow'

const timestamp = '2026-01-01T00:00:00.000Z'
function processFields(name: 'inline' | 'lazy', type: 'error' | 'thinking' | 'tool_use'): Pick<Message, 'thoughts' | 'thoughtsSummary'> {
  const thought: Thought = { id: 'process', type, content: 'Recorded process', timestamp, ...(type === 'tool_use' ? { toolName: 'Read' } : {}) }
  return name === 'inline' ? { thoughts: [thought] } : { thoughts: null, thoughtsSummary: { count: 1, types: { [type]: 1 }, duration: 0 } }
}

it('folds only pure reminders and shows persisted additions and stop information', () => {
  const message: Message = { id: 'reply', role: 'assistant', content: 'Checking', timestamp, ...processFields('lazy', 'tool_use') }
  expect(renderToStaticMarkup(createElement(MessageRow, { message, reminderRun: true }))).toContain('Compact reminder')
  const html = renderToStaticMarkup(createElement(MessageRow, { message, reminderRun: true,
    injectionMessages: [{ id: 'later', role: 'user', content: 'Include May too', timestamp, metadata: { inputOutcome: 'stopped' } }],
  }))
  expect(html).toContain('Include May too')
  expect(html).toContain('Stopped, not handled')
  expect(renderToStaticMarkup(createElement(MessageRow, {
    message: { ...message, metadata: { ending: 'stopped' } }, reminderRun: true,
  }))).toContain('Stopped.')
})

describe('remote team transcript inputs', () => {
  const message: Message = { id: 'input', role: 'user', content: 'Check the figures', timestamp }

  it('does not label a legacy input with the remote recipient or imply the viewer wrote it', () => {
    const html = renderToStaticMarkup(createElement(MessageRow, { message, remoteInputs: true, senderName: 'Recipient AI' }))
    expect(html).toContain('Check the figures')
    expect(html).toContain('justify-start')
    expect(html).not.toContain('Recipient AI')
    expect(html).toContain('From a remote conversation')
  })

  it('shows unsigned incoming words on the left without relabelling local history', () => {
    const render = (input: Message) => renderToStaticMarkup(createElement(TeamInputViewer.Provider, { value: 'node-b' },
      createElement(MessageRow, { message: input, remoteInputs: false, senderName: 'Recipient AI' })))
    const incoming = render({ ...message, metadata: { remoteTeamInput: true } })
    expect(incoming).toContain('From a remote conversation')
    expect(incoming).toContain('justify-start')
    expect(incoming).not.toContain('Recipient AI')
    expect(render(message)).toContain('justify-end')
    expect(render(message)).not.toContain('From a remote conversation')
  })

  it('uses the recorded operator, not the machine that hosts the transcript', () => {
    const authored = { ...message, metadata: { teamInputAuthor: { nodeId: 'node-a', displayName: 'Operator A' } } }
    const render = (nodeId: string, remoteInputs: boolean) => renderToStaticMarkup(createElement(TeamInputViewer.Provider, { value: nodeId },
      createElement(MessageRow, { message: authored, remoteInputs, senderName: 'Recipient AI' })))
    expect(render('node-b', false)).toContain('Operator A')
    expect(render('node-b', true)).toContain('justify-start')
    expect(render('node-a', true)).not.toContain('Operator A')
    expect(render('node-a', true)).toContain('justify-end')
    const pending = renderToStaticMarkup(createElement(MessageRow, {
      message: { ...message, id: 'pending-user-1' }, remoteInputs: true,
    }))
    expect(pending).toContain('justify-end')
    expect(pending).not.toContain('From a remote conversation')
  })
})

describe('persisted assistant errors beside thought history', () => {
  for (const name of ['inline', 'lazy'] as const) {
    it(`shows the existing error block with ${name} thoughts and no reply text`, () => {
      const message: Message = { id: 'failed-reply', role: 'assistant', content: '', error: '401: Synthetic provider rejection', timestamp, ...processFields(name, 'error') }
      const html = renderToStaticMarkup(createElement(MessageRow, { message }))
      expect(html).toContain(`data-process="${name}"`)
      expect(html).toContain('data-message-id="failed-reply"')
      expect(html).toContain('401: Synthetic provider rejection')
      expect(html.match(/Something went wrong/g)).toHaveLength(1)
      expect(html).not.toContain('message-assistant')
    })

    for (const type of ['tool_use', 'thinking'] as const) {
      it(`keeps ${name} ${type}-only output free of an empty message bubble`, () => {
        const message: Message = { id: 'process-only', role: 'assistant', content: '', timestamp, ...processFields(name, type) }
        const html = renderToStaticMarkup(createElement(MessageRow, { message }))
        expect(html).toContain(`data-process="${name}"`)
        expect(html).not.toContain('data-message-id="process-only"')
        expect(html).not.toContain('message-assistant')
        expect(html).not.toContain('Something went wrong')
      })
    }
  }
})
