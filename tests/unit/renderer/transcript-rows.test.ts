/**
 * Transcript rows are derived again only from the first changed message, and
 * must always equal what a full build of the same messages gives: the drawn
 * rows, their keys, each row's previous cost and the injected messages shown
 * on each reply.
 */

import { describe, expect, it } from 'vitest'
import { inputsByReply, nextTranscriptRows, openerOwner, type TranscriptRows } from '../../../src/renderer/components/chat/transcript/transcript-rows'
import type { Message } from '../../../src/renderer/types'
import { appendLiveInputs, withoutLiveInputs } from '../../../src/renderer/utils/live-inputs'

let seq = 0
const message = (fields: Partial<Message>): Message =>
  ({ id: `m${++seq}`, role: 'user', content: 'text', timestamp: '', ...fields }) as Message
const user = (fields: Partial<Message> = {}) => message({ role: 'user', ...fields })
const reply = (cost?: number, fields: Partial<Message> = {}) =>
  message({ role: 'assistant', content: 'reply', ...(cost ? { tokenUsage: { totalCostUsd: cost } as Message['tokenUsage'] } : {}), ...fields })
const injection = () => message({ role: 'user', source: 'injection' })

/** What the transcript showed before rows were derived incrementally. */
function reference(source: readonly Message[], isGenerating: boolean) {
  let display = source.filter((m, index) => {
    if (m.source !== 'injection') return true
    while (index && source[index - 1].source === 'injection') index--
    return source[index - 1]?.role !== 'assistant'
  })
  if (isGenerating) {
    display = display.filter((m, i) => !(i === display.length - 1 && m.role === 'assistant' && !m.content
      && source.at(-1)?.source !== 'injection'))
  }
  const seen = new Map<string, number>()
  const keys = display.map(m => {
    const key = m.clientKey ?? m.id
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    return n === 0 ? key : `${key}#${n}`
  })
  const injections = new Map<string, Message[]>()
  source.forEach((m, i) => {
    if (m.role !== 'assistant') return
    const run: Message[] = []
    for (let j = i + 1; j < source.length && source[j].source === 'injection'; j++) run.push(source[j])
    if (run.length) injections.set(m.id, run)
  })
  let last = 0
  const previousCosts = display.map(m => {
    const before = last
    if (m.role === 'assistant' && m.tokenUsage?.totalCostUsd) last = m.tokenUsage.totalCostUsd
    return before
  })
  return { messages: display, keys, previousCosts, injections }
}

function expectMatchesReference(rows: TranscriptRows, source: readonly Message[], isGenerating: boolean) {
  const expected = reference(source, isGenerating)
  expect(rows.messages).toEqual(expected.messages)
  expect(rows.prompts).toEqual(expected.messages.flatMap((m, i) => m.role === 'user' ? [i] : []))
  rows.messages.forEach((m, i) => expect(m).toBe(expected.messages[i]))
  expect(rows.keys).toEqual(expected.keys)
  expect(rows.previousCosts).toEqual(expected.previousCosts)
  expect([...rows.injections.entries()].sort()).toEqual([...expected.injections.entries()].sort())
}

describe('transcript rows', () => {
  it('derives a sent message and its turn from the tail, keeping the rows before it', () => {
    const history = [user(), reply(0.1), user(), reply(0.3)]
    const opened = nextTranscriptRows(null, history, false)
    const sent = [...history, user({ clientKey: 'pending-1' }), reply(undefined, { content: '' })]
    const sending = nextTranscriptRows(opened, sent, true)
    expectMatchesReference(sending, sent, true)
    expect(sending.messages).toHaveLength(5)
    expect(sending.keyRows).toBe(opened.keyRows)

    const settled = [...history, user({ clientKey: 'pending-1' }), reply(0.5)]
    const done = nextTranscriptRows(sending, settled, false)
    expectMatchesReference(done, settled, false)
    expect(done.previousCosts.at(-1)).toBe(0.3)
    expect(nextTranscriptRows(done, settled, false)).toBe(done)
  })

  it.each([2, 3, 4])('shows a %i MiB image added before any reply block once, including after stop and reopen', mib => {
    const initial = [user(), reply(), user()]
    const addition = user({ source: 'injection', content: 'also', images: [
      { id: 'image', type: 'image', mediaType: 'image/png', data: 'A'.repeat(4 * Math.ceil(mib * 1024 * 1024 / 3)) },
    ] })
    const source = [...initial, addition]
    const overlay = appendLiveInputs([], [addition], { textBlockVersion: 1, textOffset: 0 })
    const active = nextTranscriptRows(nextTranscriptRows(null, initial, true), withoutLiveInputs(source, overlay), true)
    expect([...active.messages, ...overlay.map(item => item.message)].filter(item => item === addition)).toHaveLength(1)
    expect(active.injections.size).toBe(0)
    for (const ended of [[...source, reply()], [...initial, { ...addition, metadata: { inputOutcome: 'stopped' as const } }]]) {
      const finished = nextTranscriptRows(active, ended, false)
      expect(finished.messages).toEqual(ended)
      expect(finished.injections.size).toBe(0)
      expect(nextTranscriptRows(null, ended, false).messages).toEqual(ended)
    }
  })

  it('keeps a running turn’s placeholder visible for transcript-only injections through turn end', () => {
    const placeholder = reply(undefined, { content: '' })
    const source = [user(), placeholder, injection(), injection()]
    const running = nextTranscriptRows(null, source, true)
    expectMatchesReference(running, source, true)
    expect(running.messages).toContain(placeholder)
    const ended = nextTranscriptRows(running, source, false)
    expectMatchesReference(ended, source, false)
    expect(ended.injections.get(placeholder.id)).toHaveLength(2)
  })

  it.each(['full', 'incremental'] as const)('preserves oversized image injections without duplicating live images (%s)', (mode) => {
    const olderReply = reply(0.1)
    const olderInjection = injection()
    const history = [user(), olderReply, olderInjection, user()]
    const placeholder = reply(undefined, { content: '' })
    const started = [...history, placeholder]
    const before = nextTranscriptRows(null, started, true)
    const large = message({
      source: 'injection', content: '', timestamp: '2026-11-05T10:00:00Z',
      images: [{ id: 'large', type: 'image', mediaType: 'image/png', data: 'A'.repeat(4 * 1024 * 1024 + 4) }],
    })
    const normal = message({
      source: 'injection', content: '', timestamp: '2026-11-05T10:00:01Z',
      images: [{ id: 'normal', type: 'image', mediaType: 'image/png', data: 'AAAA' }],
    })
    const anchor = { textBlockVersion: 0, textOffset: 0 }
    const overlay = appendLiveInputs([], [large], anchor)
    expect(overlay).toEqual([])
    const source = [...started, large]
    const rows = nextTranscriptRows(mode === 'full' ? null : before, withoutLiveInputs(source, overlay), true)
    expect(rows.messages).toEqual([...before.messages, placeholder])
    expect(rows.injections.get(placeholder.id)).toEqual([large])
    expect(rows.injections.get(placeholder.id)?.[0]).toBe(large)
    expect(rows.injections.get(placeholder.id)?.[0].images).toBe(large.images)
    expect(rows.injections.get(olderReply.id)).toEqual([olderInjection])
    if (mode === 'incremental') expect(rows.keyRows).toBe(before.keyRows)

    const withNormal = appendLiveInputs(overlay, [normal], anchor)
    expect(withNormal.map(input => input.message)).toEqual([normal])
    const mixed = nextTranscriptRows(mode === 'full' ? null : rows, withoutLiveInputs([...source, normal], withNormal), true)
    expect(mixed.messages).toEqual(rows.messages)
    expect(mixed.injections.get(placeholder.id)).toEqual([large])
    expect(mixed.source).not.toContain(normal)
    if (mode === 'incremental') expect(mixed.keyRows).toBe(rows.keyRows)

    const normalOnly = nextTranscriptRows(mode === 'full' ? null : mixed, withoutLiveInputs([...started, normal], withNormal), true)
    expect(normalOnly.messages).not.toContain(placeholder)
    expect(normalOnly.injections.has(placeholder.id)).toBe(false)
    expect(normalOnly.injections.get(olderReply.id)).toEqual([olderInjection])
    if (mode === 'incremental') expect(normalOnly.keyRows).toBe(mixed.keyRows)

    const settled = nextTranscriptRows(mixed, [...source, normal], false)
    expect(settled.messages.filter(item => item === placeholder)).toHaveLength(1)
    expect(settled.injections.get(placeholder.id)).toEqual([large, normal])
  })

  it('draws a delivery read mid-turn in the reply it joined, and one that opened a turn on the reply it opened', () => {
    const first = reply()
    const live = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live', inputReplyId: first.id } })
    const idle = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const second = reply()
    const source = [user(), first, live, injection(), idle, second]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual([source[0], first, second])
    expect(rows.arrivals.get(first.id)).toEqual([live])
    expect(rows.arrivals.has(second.id)).toBe(false)
    expect(rows.openers.get(second.id)).toEqual([idle])
    expect(rows.injections.get(first.id)).toEqual([source[3]])
    // No reply yet and no turn running: the delivery is its own card.
    const pending = nextTranscriptRows(null, source.slice(0, -1), false)
    expect(pending.messages).toContain(idle)
    const appended = nextTranscriptRows(pending, source, false)
    expect(appended.messages).toEqual(rows.messages)
    expect([...appended.arrivals]).toEqual([...rows.arrivals])
    expect([...appended.openers]).toEqual([...rows.openers])
  })

  it('finds the reply a delivery drawn on its sender line belongs to, so a jump can land there', () => {
    const opener = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const second = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const opened = reply()
    const shown = user()
    const rows = nextTranscriptRows(null, [shown, reply(), opener, second, opened], false)
    expect(openerOwner(rows, opener.id)).toBe(opened.id)
    expect(openerOwner(rows, second.id)).toBe(opened.id)
    expect(openerOwner(rows, shown.id)).toBeUndefined()
  })

  it('gives a running turn its openers, at the end or before its placeholder, and keeps them on the settled reply', () => {
    const opener = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const notice = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const history = [user(), reply()]
    const started = nextTranscriptRows(nextTranscriptRows(null, history, false), [...history, opener, notice], true)
    expect(started.messages).toEqual(history)
    expect(started.liveOpeners).toEqual([opener, notice])

    const placeholder = reply(undefined, { content: '' })
    const running = nextTranscriptRows(started, [...history, opener, notice, placeholder], true)
    expect(running.messages).toEqual(history)
    expect(running.liveOpeners).toEqual([opener, notice])

    const settled = { ...placeholder, content: 'done' }
    const done = nextTranscriptRows(running, [...history, opener, notice, settled], false)
    expect(done.messages).toEqual([...history, settled])
    expect(done.openers.get(settled.id)).toEqual([opener, notice])
    expect(done.liveOpeners).toEqual([])
  })

  it('never draws a delivery on a push, a record stored without the marker, or a reply after a user message', () => {
    const opener = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const push = reply(undefined, { source: 'push' })
    const legacy = message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other' } })
    const source = [user(), reply(), opener, push, legacy, reply(), opener, user(), reply()]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual(source)
    expect(rows.openers.size).toBe(0)
  })

  it('draws another conversation’s message that opened a turn on the reply it opened, beside a teammate’s', () => {
    const cross = message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other', inputMode: 'turn' } })
    const team = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'turn' } })
    const unreadable = message({ role: 'system', source: 'cross-conversation', metadata: { inputMode: 'turn' } })
    const opened = reply()
    const history = [user(), reply()]
    const rows = nextTranscriptRows(null, [...history, cross, team, opened], false)
    expect(rows.messages).toEqual([...history, opened])
    expect(rows.openers.get(opened.id)).toEqual([cross, team])
    expect(openerOwner(rows, cross.id)).toBe(opened.id)
    expect(nextTranscriptRows(null, [...history, cross], true).liveOpeners).toEqual([cross])
    expect(nextTranscriptRows(null, [...history, unreadable, opened], false).openers.size).toBe(0)
  })

  it('gives a view drawing its own selection the same attachment, by reply', () => {
    const first = reply()
    const live = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live', inputReplyId: first.id } })
    const added = injection()
    const source = [user(), first, live, added, message({ role: 'system', source: 'cross-conversation' }), injection(), reply()]
    const rows = nextTranscriptRows(null, source, false)
    const byReply = inputsByReply(source)
    expect([...byReply.keys()]).toEqual([first.id])
    expect(byReply.get(first.id)).toEqual({ injections: rows.injections.get(first.id), arrivals: rows.arrivals.get(first.id) })
    expect(byReply.get(first.id)).toEqual({ injections: [added], arrivals: [live] })
  })

  it('draws another conversation’s message read mid-turn in the reply it joined, never in a push', () => {
    const first = reply()
    const crossLive = message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other', inputMode: 'live', inputReplyId: first.id } })
    const crossOpener = message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other' } })
    const second = reply()
    const source = [user(), first, crossLive, crossOpener, second]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual([source[0], first, crossOpener, second])
    expect(rows.arrivals.get(first.id)).toEqual([crossLive])
    const push = reply(undefined, { source: 'push' })
    const pushed = [user(), push, message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live', inputReplyId: push.id } })]
    expect(nextTranscriptRows(null, pushed, false).arrivals.size).toBe(0)
  })

  it('keeps a running turn’s placeholder hidden while it receives deliveries', () => {
    const placeholder = reply(undefined, { content: '' })
    const live = message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other', inputMode: 'live', inputReplyId: placeholder.id } })
    const source = [user(), placeholder, live]
    const running = nextTranscriptRows(null, source, true)
    expect(running.messages).toEqual([source[0]])
    expect(running.arrivals.get(placeholder.id)).toEqual([live])
  })

  it('never draws the runtime’s wakes to a lead, while a member’s message and a run start stay', () => {
    const wake = (teamTriggerKind: string, fields: Partial<Message['metadata']> = {}) =>
      message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', teamTriggerKind, inputMode: 'turn', ...fields } as Message['metadata'] })
    const first = reply()
    const liveReport = wake('member_stopped', { inputMode: 'live', inputReplyId: first.id })
    const check = wake('periodic_check')
    const report = wake('member_stopped')
    const member = wake('team_message')
    const opened = reply()
    const source = [user(), first, liveReport, check, report, member, opened]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual([source[0], first, opened])
    expect(rows.arrivals.has(first.id)).toBe(false)
    expect(rows.openers.get(opened.id)).toEqual([member])
    expect(inputsByReply(source).has(first.id)).toBe(false)

    const unanswered = nextTranscriptRows(null, [user(), reply(), report, wake('run_start', { inputMode: undefined })], false)
    expect(unanswered.messages.map(m => m.metadata?.teamTriggerKind)).toEqual([undefined, undefined, 'run_start'])
    const running = nextTranscriptRows(null, [user(), reply(), check, report], true)
    expect(running.liveOpeners).toEqual([])
  })

  it('does not guess ownership for old or incomplete team records', () => {
    const first = reply()
    const legacy = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team' } })
    const missingProvenance = message({ role: 'system', source: 'team-message', metadata: { inputMode: 'live' } })
    const source = [user(), first, legacy, missingProvenance, reply()]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual(source)
    expect(rows.arrivals.size).toBe(0)
  })

  it('keeps team deliveries attached across a visible cross-conversation input', () => {
    const first = reply()
    const other = message({ role: 'system', source: 'cross-conversation' })
    const team = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live', inputReplyId: first.id } })
    const source = [user(), first, other, team]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual([source[0], first, other])
    expect(rows.arrivals.get(first.id)).toEqual([team])
  })

  it('leaves unanchored continuation inputs visible instead of assigning them to the last answer', () => {
    const first = reply(0.1)
    const late = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live' } })
    const missingReply = message({ role: 'system', source: 'team-message', metadata: { teamId: 'team', inputMode: 'live', inputReplyId: 'removed-placeholder' } })
    const source = [user(), first, late, missingReply, reply(0.2)]
    const rows = nextTranscriptRows(null, source, false)
    expect(rows.messages).toEqual(source)
    expect(rows.arrivals.size).toBe(0)
  })

  it('does not move owner additions across unrelated system messages', () => {
    const source = [user(), reply(), message({ role: 'system', source: 'cross-conversation' }), injection()]
    expectMatchesReference(nextTranscriptRows(null, source, false), source, false)
    const running = [user(), reply(undefined, { content: '' }), message({ role: 'system', source: 'cross-conversation' })]
    expectMatchesReference(nextTranscriptRows(null, running, true), running, true)
  })

  it('keeps incremental team grouping equal to a fresh build while records change', () => {
    let source: Message[] = [user(), reply(0.1)]
    let rows = nextTranscriptRows(null, source, false)
    for (let i = 0; i < 60; i++) {
      const previousReply = [...source].reverse().find(m => m.role === 'assistant')!
      source = [...source, message({ role: 'system', source: 'team-message', metadata: {
        teamId: 'team', inputMode: i % 3 === 0 ? 'turn' : 'live', inputReplyId: previousReply.id,
      } })]
      if (i % 4 === 0) source.push(reply(0.2))
      if (i % 5 === 0) source.push(message({ role: 'system', source: 'cross-conversation' }))
      if (i % 6 === 0) source.push(message({ role: 'system', source: 'cross-conversation', metadata: { fromConversationId: 'other', inputMode: 'live', inputReplyId: previousReply.id } }))
      if (i % 7 === 0) source = source.slice(0, -2)
      rows = nextTranscriptRows(rows, source, i % 2 === 0)
      const full = nextTranscriptRows(null, source, i % 2 === 0)
      expect(rows.messages).toEqual(full.messages)
      expect(rows.keys).toEqual(full.keys)
      expect(rows.previousCosts).toEqual(full.previousCosts)
      expect([...rows.injections]).toEqual([...full.injections])
      expect([...rows.arrivals]).toEqual([...full.arrivals])
      expect([...rows.openers]).toEqual([...full.openers])
      expect(rows.liveOpeners).toEqual(full.liveOpeners)
    }
  })

  it('falls back to a full build for a repeated key, an older page or another conversation', () => {
    const first = user()
    const source = [first, reply(0.1)]
    const rows = nextTranscriptRows(null, source, false)
    const repeated = [...source, { ...first }]
    expectMatchesReference(nextTranscriptRows(rows, repeated, false), repeated, false)
    const older = [user(), reply(), ...source]
    expectMatchesReference(nextTranscriptRows(rows, older, false), older, false)
    const other = [user(), reply(0.2)]
    expectMatchesReference(nextTranscriptRows(rows, other, false), other, false)
  })

  it('matches a full build over long random sequences of transcript changes', () => {
    let random = 11
    const next = () => (random = (random * 48271) % 2147483647) / 2147483647
    const pick = <T,>(items: T[]) => items[Math.floor(next() * items.length)]
    for (let run = 0; run < 40; run++) {
      let source: Message[] = []
      let isGenerating = false
      let rows = nextTranscriptRows(null, source, isGenerating)
      for (let op = 0; op < 150; op++) {
        const roll = next()
        if (roll < 0.35) {
          const kind = next()
          const added = kind < 0.35 ? user() : kind < 0.6 ? reply(next() < 0.5 ? Math.round(next() * 100) / 100 : undefined)
            : kind < 0.75 ? injection() : kind < 0.85 ? reply(undefined, { content: '' })
            : kind < 0.9 && source.length ? { ...pick(source) } : user({ clientKey: `pending-${op}` })
          source = [...source, added]
        } else if (roll < 0.5 && source.length) {
          // The settled twin of the last message keeps its key.
          const last = source[source.length - 1]
          source = [...source.slice(0, -1), { ...last, content: last.content || 'settled' }]
        } else if (roll < 0.65 && source.length) {
          // Thoughts loaded or dropped for one message: a new object in place.
          const index = Math.floor(next() * source.length)
          source = source.map((m, i) => (i === index ? { ...m, thoughts: null } : m))
        } else if (roll < 0.8) {
          isGenerating = !isGenerating
        } else if (roll < 0.9) {
          source = source.slice(0, Math.floor(next() * (source.length + 1)))
        } else if (roll < 0.95) {
          source = [user(), reply(0.01), ...source]
        } else {
          source = Array.from({ length: Math.floor(next() * 6) }, () => (next() < 0.5 ? user() : reply(0.02)))
        }
        rows = nextTranscriptRows(rows, source, isGenerating)
        expectMatchesReference(rows, source, isGenerating)
      }
    }
  })
})
