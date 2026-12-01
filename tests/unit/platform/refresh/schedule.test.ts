import { afterEach, describe, expect, it, vi } from 'vitest'
import { KeyedRefreshSchedule, RefreshSchedule, startRefreshBackstop } from '../../../../src/main/platform/refresh'

const TIMING = { freshMs: 15 * 60_000, retryMs: 2 * 60_000, maxRetryMs: 60 * 60_000 }

describe('RefreshSchedule', () => {
  afterEach(() => { vi.useRealTimers() })

  it('stays fresh after a success and backs off after failures, doubling up to the cap', () => {
    let now = 0
    const schedule = new RefreshSchedule(TIMING, () => now)
    expect(schedule.isDue()).toBe(true)

    schedule.succeeded()
    now = TIMING.freshMs - 1
    expect(schedule.isDue()).toBe(false)
    now += 1
    expect(schedule.isDue()).toBe(true)

    const waits: number[] = []
    for (let i = 0; i < 7; i++) {
      const start = now
      schedule.failed()
      while (!schedule.isDue()) now += 1000
      waits.push(now - start)
    }
    expect(waits.slice(0, 3)).toEqual([TIMING.retryMs, TIMING.retryMs * 2, TIMING.retryMs * 4])
    expect(waits[6]).toBe(TIMING.maxRetryMs)

    schedule.succeeded()
    schedule.failed()
    now += TIMING.retryMs
    expect(schedule.isDue()).toBe(true)
  })

  it('retries at a flat wait without a cap', () => {
    let now = 0
    const schedule = new RefreshSchedule({ freshMs: 10, retryMs: 5 }, () => now)
    schedule.failed()
    schedule.failed()
    now = 5
    expect(schedule.isDue()).toBe(true)
  })

  it('runs one refresh at a time and settles the schedule from its outcome', async () => {
    let now = 0
    const schedule = new RefreshSchedule(TIMING, () => now)
    let finish!: (value: string) => void
    const task = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
    const first = schedule.run(task)
    const second = schedule.run(task)
    expect(schedule.running).not.toBeNull()
    finish('done')
    await expect(first).resolves.toBe('done')
    await expect(second).resolves.toBe('done')
    expect(task).toHaveBeenCalledTimes(1)
    expect(schedule.running).toBeNull()
    expect(schedule.isDue()).toBe(false)

    now = TIMING.freshMs
    await expect(schedule.run(async () => { throw new Error('offline') })).rejects.toThrow('offline')
    expect(schedule.isDue()).toBe(false)
    now += TIMING.retryMs
    expect(schedule.isDue()).toBe(true)
  })

  it('keeps one schedule per key and forgets removed keys', () => {
    let now = 0
    const schedules = new KeyedRefreshSchedule({ freshMs: 100, retryMs: 10 }, () => now)
    schedules.succeeded('a')
    schedules.failed('b')
    expect(schedules.isDue('a')).toBe(false)
    expect(schedules.isDue('b')).toBe(false)
    expect(schedules.isDue('c')).toBe(true)
    schedules.retain(['b'])
    expect(schedules.isDue('a')).toBe(true)
    now = 10
    expect(schedules.isDue('b')).toBe(true)
  })

  it('backstop fires within its jitter, re-arms, and stops', () => {
    vi.useFakeTimers()
    const onDue = vi.fn()
    const stop = startRefreshBackstop(60_000, 3_000, onDue)
    vi.advanceTimersByTime(56_999)
    expect(onDue).not.toHaveBeenCalled()
    vi.advanceTimersByTime(6_002)
    expect(onDue).toHaveBeenCalledTimes(1)
    stop()
    vi.advanceTimersByTime(600_000)
    expect(onDue).toHaveBeenCalledTimes(1)
  })
})
