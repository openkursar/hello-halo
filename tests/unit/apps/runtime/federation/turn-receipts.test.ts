import { describe, expect, it, vi } from 'vitest'
import { createTurnReceipts } from '../../../../../src/main/apps/runtime/federation/turn-receipts'

const route = { officeId: 'office', epochId: 'epoch', peerId: 'relay', ownerId: 'owner', appId: 'member' }
const result = { kind: 'result' as const, content: 'original answer' }

describe('detached remote receipt observation', () => {
  it('converts only a bound relay’s historical deadline marker into a wait, and retains the owner result once', () => {
    const receipts = createTurnReceipts(vi.fn())
    const primary = vi.fn(), late = vi.fn()
    const sub = receipts.register('corr', primary)
    receipts.bind('corr', route)
    const wait = vi.fn(() => sub.detach?.(late))
    sub.onWait?.(wait)
    const old = { kind: 'undelivered' as const, reason: 'relay-wake-timeout' }
    receipts.complete('corr', old, 'other', 'office')
    receipts.complete('corr', old, 'relay', 'other-office')
    expect(wait).not.toHaveBeenCalled()
    receipts.complete('corr', old, 'relay', 'office')
    expect(wait).toHaveBeenCalledWith(600000)
    expect(primary).not.toHaveBeenCalled()
    receipts.complete('corr', result, 'other', 'office')
    expect(late).not.toHaveBeenCalled()
    receipts.complete('corr', result, 'relay', 'office')
    receipts.complete('corr', result, 'relay', 'office')
    expect(late.mock.calls).toEqual([[result]])
    const replacement = receipts.register('corr', primary)
    receipts.bind('corr', { ...route, ownerId: 'relay' })
    sub()
    receipts.complete('corr', old, 'relay', 'office')
    expect(primary.mock.calls).toEqual([[old]])
    replacement()
  })

  it('bounds only detached entries and forgets them on expiry, work closure and teardown', () => {
    vi.useFakeTimers()
    try {
      const receipts = createTurnReceipts(vi.fn())
      const dropped = vi.fn(), audit = vi.fn(), active = vi.fn()
      receipts.register('still-active', active)
      receipts.bind('still-active', route)
      for (let index = 0; index <= 1024; index++) {
        const id = `original-${index}`
        const sub = receipts.register(id, active)
        receipts.bind(id, route)
        sub.detach?.(audit, dropped)
      }
      expect(receipts.detached).toBe(1024)
      expect(dropped).toHaveBeenCalledOnce()
      receipts.complete('original-0', result, 'relay', 'office')
      expect(audit).not.toHaveBeenCalled()
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
      receipts.complete('original-1', result, 'relay', 'office')
      expect(audit).not.toHaveBeenCalled()
      expect(receipts.detached).toBe(1023)
      receipts.sweep()
      expect(receipts.detached).toBe(0)
      expect(receipts.size).toBe(1)
      for (const [id, office] of [['valid', 'other-office'], ['closed', 'office']]) {
        const sub = receipts.register(id, active)
        receipts.bind(id, { ...route, officeId: office }); sub.detach?.(audit)
      }
      receipts.forgetWork('office', route.epochId, route.appId)
      expect(receipts.detached).toBe(1)
      receipts.close('office', 'closed')
      expect(receipts.size).toBe(0)
      expect(receipts.detached).toBe(1)
      receipts.close('other-office', 'closed')
      expect(receipts.detached).toBe(0)
      expect(audit).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
})
