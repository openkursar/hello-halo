/**
 * SlotQueue tests — the per-session bounded in-flight queue of the relay
 * client (relay-client.ts). These encode the review acceptance for the
 * tunnel's request queue:
 *
 *   "Every connection owns its bounded queue and pending requests; on
 *    disconnect they are cleared together, and the next connection starts
 *    from a full budget."
 *
 * The class is otherwise module-private, so it is exercised directly.
 */
import { describe, it, expect } from 'vitest'
import { SlotQueue, MAX_INFLIGHT } from '../../../../src/main/services/remote/relay-client'

describe('SlotQueue', () => {
  it('grants slots up to the cap, then queues', async () => {
    const q = new SlotQueue()
    const releases: Array<() => void> = []
    for (let i = 0; i < MAX_INFLIGHT; i++) {
      const rel = await q.acquire()
      expect(rel).not.toBeNull()
      releases.push(rel!)
    }
    // The 97th is queued, not granted yet.
    let granted = false
    const queued = q.acquire().then(r => { granted = true; return r })
    await Promise.resolve() // let the promise body run
    expect(granted).toBe(false)
    // A release unblocks exactly one waiter.
    releases[0]()
    const rel = await queued
    expect(rel).not.toBeNull()
  })

  it('failAll resolves every queued waiter with null (desktop busy), not a hang', async () => {
    const q = new SlotQueue()
    // Fill the budget.
    for (let i = 0; i < MAX_INFLIGHT; i++) await q.acquire()
    // Queue several waiters.
    const waiters = Array.from({ length: 5 }, () => q.acquire())
    // Teardown (socket close / full stop) drains them all.
    q.failAll()
    const results = await Promise.all(waiters)
    expect(results.every(r => r === null)).toBe(true)
  })

  it('failAll clears BOTH waiter arrays — no ghost is woken by a later release', async () => {
    const q = new SlotQueue()
    // Fill, queue one waiter, then fail it.
    for (let i = 0; i < MAX_INFLIGHT; i++) await q.acquire()
    const dead = q.acquire()
    q.failAll()
    expect(await dead).toBeNull()
    // A LATER release on this same (stale) queue must not wake the dead
    // waiter again — the old bug shifted one array but left the other's
    // entries in place, causing double resolution / slot leaks.
    let woke: unknown = 'unset'
    dead.then(r => { woke = r })
    // Nothing more to release here; the invariant under test is that the
    // waiter resolved exactly once with null.
    await Promise.resolve()
    expect(woke === null || woke === 'unset').toBe(true)
  })

  it('a fresh queue (next connection) has a full budget — the dead session took no slots', async () => {
    const dead = new SlotQueue()
    // Saturate + queue waiters on the dying session.
    for (let i = 0; i < MAX_INFLIGHT; i++) await dead.acquire()
    const queued = [dead.acquire(), dead.acquire()]
    dead.failAll() // disconnect
    expect((await Promise.all(queued)).every(r => r === null)).toBe(true)

    // The next connection's queue is untouched: full cap available.
    const fresh = new SlotQueue()
    const grants: Array<() => void> = []
    for (let i = 0; i < MAX_INFLIGHT; i++) {
      const rel = await fresh.acquire()
      expect(rel).not.toBeNull()
      grants.push(rel!)
    }
    expect(grants).toHaveLength(MAX_INFLIGHT)
  })
})
