/**
 * A task's collaboration record can hold thousands of records: only the newest
 * batch goes on the page at first, the rest as the reader scrolls toward them.
 */

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')), i18n: { language: 'en' } }),
}))
vi.mock('../../../src/renderer/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => createElement('div', { className: 'markdown' }, content),
}))

import { TaskActivityTimeline, TIMELINE_BATCH } from '../../../src/renderer/components/team/workbench/TaskActivityTimeline'
import type { RosterMember, TeamActivity, TeamDetail } from '../../../src/shared/apps/team-types'

const roster = [{ appId: 'lead', memberName: 'Lead', role: '', isLead: true, spaceId: null, status: 'idle', sameMachine: true, presence: 'online' }] as RosterMember[]
const activity = (i: number): TeamActivity => ({
  id: `act-${i}`, teamId: 'team', epochId: 'task', kind: 'message', actorAppId: 'lead', targetAppId: null,
  subject: `Exchange number ${i}`, body: null, refId: null, correlationId: null, status: null, createdAt: 1_760_000_000_000 + i * 60_000,
}) as TeamActivity

function render(total: number): string {
  return renderToStaticMarkup(createElement(TaskActivityTimeline, {
    messages: [], activities: Array.from({ length: total }, (_, i) => activity(i)), detail: { roster } as unknown as TeamDetail, showEmpty: false, openArtifact: () => {},
  }))
}

const cards = (html: string) => [...html.matchAll(/data-activity-id="act-(\d+)"/g)].map(match => Number(match[1]))

describe('the collaboration record in batches', () => {
  it('puts only the newest batch on the page, newest first', () => {
    const shown = cards(render(3633))
    expect(TIMELINE_BATCH).toBeLessThanOrEqual(20)
    expect(shown).toHaveLength(TIMELINE_BATCH)
    expect(shown[0]).toBe(3632)
    expect(shown.at(-1)).toBe(3633 - TIMELINE_BATCH)
  })

  it('leaves a marker at the end only while older records remain', () => {
    expect(render(TIMELINE_BATCH + 1)).toContain('aria-hidden="true" class="h-px"')
    expect(render(TIMELINE_BATCH)).not.toContain('class="h-px"')
    expect(cards(render(TIMELINE_BATCH))).toHaveLength(TIMELINE_BATCH)
  })
})
