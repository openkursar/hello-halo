/**
 * The owner's words waiting behind a turn that serves someone else stay shown
 * until their own turn has written them into the transcript — and only that:
 * the same words said earlier do not count, and two identical waiting messages
 * leave one at a time.
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))

import { stillWaiting, waitingPanelItems, type WaitingMessage } from '../../../src/renderer/components/team/WaitingAfterTurn'

import { createWaitingMessages } from '../../../src/renderer/components/team/waiting-messages'
import type { AppChatInputReceipt } from '../../../src/shared/apps/app-types'

const at = Date.parse('2026-11-25T10:00:00.000Z')
const waiting = (key: string, content: string): WaitingMessage => ({ key, content, at })
const user = (content: string, time: number) => ({ id: `u${time}`, role: 'user', content, timestamp: new Date(time).toISOString() }) as never

describe('waiting after the turn', () => {
  it('handles failures before and after acknowledgement, scoped to the original member and receipt', async () => {
    let receive!: (receipt: AppChatInputReceipt) => void
    const stop = vi.fn()
    const queue = createWaitingMessages(callback => { receive = callback; return stop })
    const images = [{ type: 'image' as const, id: 'i', mediaType: 'image/png' as const, data: 'aA==' }]
    const references = [{ id: 'r', source: { kind: 'terminal' as const, title: 'console' }, quote: 'x' }]
    const send = (conversationId: string, correlationId: string, content: string, early?: AppChatInputReceipt['status']) =>
      queue.send(conversationId, { content, images, references, at }, async () => {
        if (early) receive({ conversationId, correlationId, status: early })
        return { conversationId, correlationId }
      })
    await send('a', 'one', 'same')
    await send('a', 'two', 'same')
    await send('b', 'three', '', 'failed')
    await send('b', 'four', '', 'recorded')
    const notify = vi.fn()
    const unsubscribe = queue.subscribe('b', notify)
    receive({ conversationId: 'a', correlationId: 'two', status: 'failed' })
    receive({ conversationId: 'a', correlationId: 'one', status: 'withdrawn' })
    expect(notify).not.toHaveBeenCalled()
    expect(queue.get('a')).toMatchObject([{ content: 'same', images, references, failed: true, key: 'two' }])
    expect(queue.get('b')).toMatchObject([{ content: '', images, references, failed: true, key: 'three' }])
    unsubscribe()
    queue.update('a', [])
    queue.update('b', [])
    expect(stop).toHaveBeenCalledOnce()
  })

  it('shows an ordinary send once, keeps it withdrawable on return and respects a racing receipt', async () => {
    let receive!: (receipt: AppChatInputReceipt) => void
    const queue = createWaitingMessages(callback => { receive = callback; return vi.fn() })
    const key = { conversationId: 'lead', correlationId: 'one' }
    const bubble = { id: 'local', role: 'user' as const, content: 'same', timestamp: new Date(at).toISOString() }
    const input = { content: bubble.content, at, optimisticId: bubble.id }
    await queue.send('lead', input, async () => key)
    const [item] = queue.get('lead')
    expect(waitingPanelItems(queue.get('lead'), [bubble])).toEqual([])
    expect(waitingPanelItems(queue.get('lead'), [bubble], 'colleague')).toEqual([item])
    expect(waitingPanelItems(queue.get('research'), [])).toEqual([])
    expect(waitingPanelItems(queue.get('lead'), [user('same', at)])).toEqual([item])
    expect(queue.applyWithdrawal('lead', item, { withdrawn: false, status: 'pending' })).toBe(false)
    receive({ ...key, status: 'recorded' })
    queue.applyWithdrawal('lead', item, { withdrawn: false, status: 'unconfirmed' })
    expect(queue.get('lead')).toEqual([])
    await queue.send('lead', input, async () => ({ ...key, correlationId: 'two' }))
    const [second] = waitingPanelItems(queue.get('lead'), [])
    expect(queue.applyWithdrawal('lead', second, { withdrawn: true })).toBe(true)
    receive({ ...key, correlationId: 'two', status: 'withdrawn' })
    expect(queue.get('lead')).toEqual([])
  })

  it('does not infer rejection or delivery from a lost response and identical text', async () => {
    const queue = createWaitingMessages(() => vi.fn())
    const restore = vi.fn(() => true)
    await queue.send('a', { content: 'same', at }, async () => ({ unconfirmed: true }), restore)
    expect(restore).not.toHaveBeenCalled()
    expect(stillWaiting(queue.get('a'), [user('same', at)])).toMatchObject([{ unconfirmed: true, content: 'same' }])
    queue.update('a', [])
  })

  it('recovers only pending IDs after authentication, including a late HTTP acknowledgement', async () => {
    let auth!: (current: () => boolean) => void
    let switchServer!: () => void
    let host = 'a'
    let receive!: (receipt: AppChatInputReceipt) => void
    const lookup = vi.fn()
    const queue = createWaitingMessages(callback => { receive = callback; return vi.fn() }, {
      server: () => host,
      onServerChange: callback => { switchServer = callback; return vi.fn() },
      onAuthenticated: callback => { auth = callback; auth(() => true); return vi.fn() },
      lookup,
    })
    const first = { conversationId: 'a', correlationId: 'one' }
    const late = { ...first, correlationId: 'late' }
    const submit = vi.fn(async () => late)
    await queue.send('a', { content: 'same', at }, async () => first)
    const inFlight = queue.send('a', { content: 'same', at }, submit)
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...late, status: 'failed' }])
    auth(() => true)
    await inFlight
    expect(lookup.mock.calls).toEqual([[[first]], [[late]]])
    await vi.waitFor(() => expect(queue.get('a')).toMatchObject([{ failed: false }, { failed: true }]))
    host = 'b'
    switchServer()
    auth(() => true)
    expect(queue.get('a')).toEqual([])
    expect(lookup).toHaveBeenCalledTimes(2)
    host = 'a'
    switchServer()
    lookup.mockResolvedValueOnce([{ ...first, status: 'failed' }])
    auth(() => true)
    receive({ ...first, status: 'recorded' })
    await Promise.resolve()
    expect(lookup).toHaveBeenLastCalledWith([first])
    expect(queue.get('a')).toMatchObject([{ key: 'late', failed: true }])
    expect(submit).toHaveBeenCalledOnce()
  })

  it('keeps a missing outcome pending until withdrawal and accepts late evidence only for that input', async () => {
    let receive!: (receipt: AppChatInputReceipt) => void
    let host = 'a'
    let auth!: (current: () => boolean) => void
    const lookup = vi.fn(async () => [])
    const queue = createWaitingMessages(listener => { receive = listener; return vi.fn() }, {
      server: () => host, onServerChange: () => vi.fn(), lookup,
      onAuthenticated: callback => { auth = callback; return vi.fn() },
    })
    const key = { conversationId: 'chat', correlationId: 'one' }
    const input = { content: 'check', at, images: [{ type: 'image' as const, id: 'i', mediaType: 'image/png' as const, data: 'aA==' }],
      references: [{ id: 'r', source: { kind: 'terminal' as const, title: 'console' }, quote: 'quote' }] }
    const submit = vi.fn(async () => key)
    await queue.send('chat', input, submit)
    const [item] = queue.get('chat')
    auth(() => true)
    await Promise.resolve()
    expect(lookup).toHaveBeenCalledWith([key])
    for (const status of [undefined, 'pending'] as const) {
      expect(queue.applyWithdrawal('chat', item, { withdrawn: false, status })).toBe(false)
      expect(queue.get('chat')[0]).toBe(item)
    }
    const unknown = { withdrawn: false, status: 'unconfirmed' as const }
    host = 'b'
    await queue.send('chat', input, submit)
    queue.applyWithdrawal('chat', item, unknown)
    expect(queue.get('chat')[0].failed).toBe(false)
    host = 'a'
    queue.applyWithdrawal('chat', item, unknown)
    expect(queue.get('chat')).toMatchObject([{ ...input, failed: true, unconfirmed: true }])
    expect(stillWaiting(queue.get('chat'), [user('check', at)])).toHaveLength(1)
    expect(stillWaiting(queue.get('chat'), [{ id: 'm', role: 'user', content: 'check', timestamp: new Date(at).toISOString(), metadata: key }])).toEqual([])
    receive({ ...key, status: 'recorded' })
    queue.applyWithdrawal('chat', item, unknown)
    expect(queue.get('chat')).toEqual([])
    host = 'b'
    const [second] = queue.get('chat')
    receive({ ...key, status: 'failed' })
    queue.applyWithdrawal('chat', second, unknown)
    expect(queue.get('chat')).toMatchObject([{ ...input, failed: true, unconfirmed: false }])
    expect(submit).toHaveBeenCalledTimes(2)
  })

  it('reserves the full string budget for two members’ image batches until the first receipt settles', async () => {
    let receive!: (receipt: AppChatInputReceipt) => void
    const queue = createWaitingMessages(callback => { receive = callback; return vi.fn() })
    const images = Array.from({ length: 3 }, (_, i) => ({
      type: 'image' as const, id: String(i), mediaType: 'image/png' as const, data: 'a'.repeat(8 * 1024 * 1024),
    }))
    const batch = { content: '', images, at }
    const key = { conversationId: 'a', correlationId: 'batch' }
    const next = vi.fn(async () => true)
    const pending = queue.send('a', batch, async () => key)
    expect(queue.send('b', batch, next)).toBe(false)
    expect(await pending).toBe(true)
    expect(queue.get('a')[0].images).toBe(images)
    expect(queue.send('b', batch, next)).toBe(false)
    expect(next).not.toHaveBeenCalled()
    receive({ ...key, status: 'recorded' })
    expect(await queue.send('b', batch, next)).toBe(true)
    expect(next).toHaveBeenCalledOnce()
  })

  it('reserves capacity before injection and keeps refused input separate from newer work', async () => {
    const queue = createWaitingMessages(() => vi.fn())
    const images = [{ type: 'image' as const, id: 'i', mediaType: 'image/png' as const, data: 'aA==' }]
    const references = [{ id: 'r', source: { kind: 'terminal' as const, title: 'console' }, quote: 'x' }]
    const item = { content: 'same', images, references, at }
    const delivered = vi.fn(async () => true)
    const restore = vi.fn(() => false)
    const pending = Array.from({ length: 127 }, () => queue.send('b', item, delivered))
    const failed = queue.send('a', item, async () => false, restore)
    expect(queue.send('c', item, delivered)).toBe(false)
    expect(delivered).toHaveBeenCalledTimes(127)
    await Promise.all([...pending, failed])
    expect(restore).toHaveBeenCalledOnce()
    expect(queue.get('b')).toEqual([])
    expect(queue.get('a')).toMatchObject([{ ...item, failed: true }])
    expect(stillWaiting(queue.get('a'), [user('same', at)])).toEqual(queue.get('a'))
    expect(await queue.send('c', item, delivered)).toBe(true)
    const huge = { ...item, images: [{ ...images[0], data: 'a'.repeat(48 * 1024 * 1024) }] }
    expect(queue.send('c', huge, delivered)).toBe(false)
    expect(delivered).toHaveBeenCalledTimes(128)
  })

  it('releases both the reservation and the receipt listener on a thrown submission', async () => {
    const stop = vi.fn()
    const queue = createWaitingMessages(() => stop)
    await expect(queue.send('a', { content: 'draft', at }, () => { throw new Error('offline') })).rejects.toThrow('offline')
    expect(stop).toHaveBeenCalledOnce()
    const sends = Array.from({ length: 128 }, () => queue.send('a', { content: 'a', at }, async () => true))
    expect(await Promise.all(sends)).toEqual(Array(128).fill(true))
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('stays until its own turn records it', () => {
    const items = [waiting('a', 'use ai-terminal')]
    expect(stillWaiting(items, [])).toEqual(items)
    // Said the same thing an hour before: not this message.
    expect(stillWaiting(items, [user('use ai-terminal', at - 3_600_000)])).toEqual(items)
    expect(stillWaiting(items, [user(' use ai-terminal ', at + 60_000)])).toEqual([])
  })

  it('matches image-only messages by receipt even if history arrives before the send response', () => {
    const first = { ...waiting('a', ''), correlationId: 'one' }
    const second = { ...waiting('b', ''), correlationId: 'two' }
    const recorded = { role: 'user' as const, id: 'u', content: '', timestamp: new Date(at).toISOString(), metadata: { correlationId: 'two' } }
    expect(stillWaiting([first], [recorded])).toEqual([first])
    expect(stillWaiting([first, second], [recorded])).toEqual([first])
  })

  it('lets identical messages go one record at a time', () => {
    const items = [waiting('a', 'again'), waiting('b', 'again')]
    expect(stillWaiting(items, [user('again', at + 1000)]).map(item => item.key)).toEqual(['b'])
  })
})
