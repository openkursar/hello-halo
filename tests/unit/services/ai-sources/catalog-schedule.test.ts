import { describe, it, expect } from 'vitest'
import { CatalogReadSlots, CatalogSchedule, CATALOG_FRESH_MS, CATALOG_RETRY_MS, CATALOG_CONCURRENCY } from '../../../../src/main/services/ai-sources/catalog-schedule'

function schedule(): { clock: { now: number }; schedule: CatalogSchedule } {
  const clock = { now: 1_000_000 }
  return { clock, schedule: new CatalogSchedule(() => clock.now) }
}

describe('CatalogSchedule', () => {
  it('treats a source never read in this process as due', () => {
    const { schedule: s } = schedule()
    expect(s.isDue('a')).toBe(true)
  })

  it('keeps a current catalog fresh for the fresh window', () => {
    const { clock, schedule: s } = schedule()
    s.record('a', true)
    clock.now += CATALOG_FRESH_MS - 1
    expect(s.isDue('a')).toBe(false)
    clock.now += 1
    expect(s.isDue('a')).toBe(true)
  })

  it('retries a failed or fallback read sooner than a current one expires', () => {
    const { clock, schedule: s } = schedule()
    s.record('a', false)
    expect(s.isDue('a')).toBe(false)
    clock.now += CATALOG_RETRY_MS
    expect(s.isDue('a')).toBe(true)
    expect(CATALOG_RETRY_MS).toBeLessThan(CATALOG_FRESH_MS)
  })

  it('forgets removed sources so a re-added id starts due', () => {
    const { schedule: s } = schedule()
    s.record('a', true)
    s.record('b', true)
    s.retain(['b'])
    expect(s.isDue('a')).toBe(true)
    expect(s.isDue('b')).toBe(false)
  })

  it('keeps retrying a login account at the flat retry delay however often it fails', () => {
    const { clock, schedule: s } = schedule()
    for (let attempt = 0; attempt < 6; attempt++) {
      s.record('a', false)
      clock.now += CATALOG_RETRY_MS - 1
      expect(s.isDue('a')).toBe(false)
      clock.now += 1
      expect(s.isDue('a')).toBe(true)
    }
  })

  describe('an API-key account\'s endpoint', () => {
    const MINUTE = 60_000

    it('is due when never read, or when asked with an endpoint it was not read with', () => {
      const { schedule: s } = schedule()
      expect(s.isDue('a', 'v1')).toBe(true)
      s.record('a', true, 'v1')
      expect(s.isDue('a', 'v1')).toBe(false)
      expect(s.isDue('a', 'v2')).toBe(true)
    })

    it('waits twice as long after each consecutive failure, up to the fresh window', () => {
      const { clock, schedule: s } = schedule()
      const waits: number[] = []
      for (let failure = 0; failure < 7; failure++) {
        s.record('a', false, 'v1')
        let waited = 0
        while (!s.isDue('a', 'v1')) { clock.now += MINUTE; waited += 1 }
        waits.push(waited)
      }
      expect(waits).toEqual([2, 4, 8, 15, 15, 15, 15])
    })

    it('starts over with a read that worked', () => {
      const { clock, schedule: s } = schedule()
      for (let failure = 0; failure < 4; failure++) s.record('a', false, 'v1')
      s.record('a', true, 'v1')
      clock.now += CATALOG_FRESH_MS
      expect(s.isDue('a', 'v1')).toBe(true)
      s.record('a', false, 'v1')
      clock.now += CATALOG_RETRY_MS
      expect(s.isDue('a', 'v1')).toBe(true)
    })

    it('starts over when the endpoint changes', () => {
      const { clock, schedule: s } = schedule()
      for (let failure = 0; failure < 4; failure++) s.record('a', false, 'v1')
      expect(s.isDue('a', 'v1')).toBe(false)
      expect(s.isDue('a', 'v2')).toBe(true)
      s.record('a', false, 'v2')
      clock.now += CATALOG_RETRY_MS
      expect(s.isDue('a', 'v2')).toBe(true)
    })

    it('does not disturb a login account sharing nothing but the id space', () => {
      const { schedule: s } = schedule()
      s.record('login', false)
      s.record('key', false, 'v1')
      expect(s.isDue('login')).toBe(false)
      s.retain(['login'])
      expect(s.isDue('key', 'v1')).toBe(true)
      expect(s.isDue('login')).toBe(false)
    })

    describe('with no catalog to read', () => {
      it('stays quiet however long it waits, until the endpoint changes', () => {
        const { clock, schedule: s } = schedule()
        s.park('a', 'v1')
        s.record('a', false, 'v1')
        clock.now += 24 * 60 * MINUTE
        expect(s.isDue('a', 'v1')).toBe(false)
        expect(s.isDue('a', 'v2')).toBe(true)
      })

      it('is released by a read that worked', () => {
        const { clock, schedule: s } = schedule()
        s.park('a', 'v1')
        s.record('a', true, 'v1')
        clock.now += CATALOG_FRESH_MS
        expect(s.isDue('a', 'v1')).toBe(true)
      })
    })
  })

  it('bounds the reads in flight', () => {
    expect(CATALOG_CONCURRENCY).toBeGreaterThan(0)
    expect(CATALOG_CONCURRENCY).toBeLessThanOrEqual(8)
  })

  describe('the reads in flight', () => {
    it('lets at most its limit run at once, whoever asks, and hands each freed slot to the next in line', async () => {
      const slots = new CatalogReadSlots(2)
      const started: number[] = []
      const finish: Array<() => void> = []
      let running = 0
      let peak = 0
      const read = (n: number) => slots.run(() => new Promise<number>(resolve => {
        started.push(n)
        running++
        peak = Math.max(peak, running)
        finish.push(() => { running--; resolve(n) })
      }))
      const results = Promise.all([1, 2, 3, 4, 5].map(read))
      await Promise.resolve()
      expect(started).toEqual([1, 2])
      finish[0]()
      await Promise.resolve()
      await Promise.resolve()
      expect(started).toEqual([1, 2, 3])
      for (let i = 1; i < 5; i++) {
        while (finish.length <= i) await Promise.resolve()
        finish[i]()
      }
      expect(await results).toEqual([1, 2, 3, 4, 5])
      expect(peak).toBe(2)
    })

    it('frees its slot when a read fails', async () => {
      const slots = new CatalogReadSlots(1)
      await expect(slots.run(async () => { throw new Error('unreachable') })).rejects.toThrow('unreachable')
      await expect(slots.run(async () => 'next')).resolves.toBe('next')
    })
  })
})
