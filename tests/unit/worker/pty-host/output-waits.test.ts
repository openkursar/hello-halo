import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OutputWaits } from '../../../../src/worker/pty-host/output-waits'

describe('waiting for interpreted terminal output', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('does not scan a quiet terminal or match earlier text, and coalesces bursts across waits', async () => {
    let buffer = 'already done\n'
    const snapshot = vi.fn(() => buffer)
    const waits = new OutputWaits(snapshot, () => buffer)
    const stale = waits.start('stale', 'already done', 600000)
    const fresh = waits.start('fresh', 'ready', 600000)
    snapshot.mockClear()
    vi.advanceTimersByTime(300000)
    expect(snapshot).not.toHaveBeenCalled()
    for (const chunk of ['rea', 'dy', '\n']) {
      buffer += chunk
      waits.changed()
    }
    vi.advanceTimersByTime(300)
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(await fresh).toMatchObject({ outcome: 'found' })
    waits.cancel('stale', 'live-input')
    expect(await stale).toMatchObject({ outcome: 'live-input' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps independent deadlines, notices late matches and does not infer success from silence', async () => {
    let buffer = 'shell $'
    const waits = new OutputWaits(() => buffer, () => buffer)
    const quiet = waits.start('quiet', 'success', 1000)
    const found = waits.start('short', 'success', 1100)
    const other = waits.start('long', 'next', 5000)
    vi.advanceTimersByTime(1000)
    expect(await quiet).toMatchObject({ outcome: 'timeout', content: '' })
    buffer += '\nsuccess'
    waits.changed()
    vi.advanceTimersByTime(100)
    expect(await found).toMatchObject({ outcome: 'found' })
    waits.end('exited', 7)
    expect(await other).toMatchObject({ outcome: 'exited', exitCode: 7 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('yields for the original prompt, not a progress bar, another prompt or an old line', async () => {
    let buffer = 'host %'
    const waits = new OutputWaits(() => buffer, () => buffer)
    const result = waits.start('ssh', 'ready', 60000, 'host %')
    for (const line of ['45%', 'remote $', 'host %']) {
      buffer += `\n${line}`
      waits.changed()
      vi.advanceTimersByTime(300)
      expect(waits.active).toBe(line !== 'host %')
    }
    expect(await result).toMatchObject({ outcome: 'prompt', exitCode: undefined })
  })

  it('preserves a final match and the unsuccessful command status in the same burst', async () => {
    let buffer = 'old'
    const waits = new OutputWaits(() => buffer, () => buffer)
    const matched = waits.start('match', 'partial', 5000)
    const missed = waits.start('miss', 'success', 5000)
    buffer += '\npartial'
    waits.changed()
    waits.end('command-complete', 9)
    expect(await matched).toMatchObject({ outcome: 'found', ended: 'command-complete', exitCode: 9 })
    expect(await missed).toMatchObject({ outcome: 'command-complete', content: 'partial', exitCode: 9 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never forwards echoed keyboard input on takeover, including a prompt in the same burst', async () => {
    let buffer = ''
    const screen = vi.fn(() => buffer)
    const waits = new OutputWaits(() => buffer, screen)
    const found = waits.start('login', 'logged in', 60000)
    const absent = waits.start('wait', 'next prompt', 60000)
    waits.userInput()
    buffer = 'private input\nlogged in'
    waits.changed()
    vi.advanceTimersByTime(300)
    expect(await found).toMatchObject({ outcome: 'found', userTyped: true, content: '' })
    expect(await absent).toMatchObject({ outcome: 'user-input', userTyped: true, content: '' })
    expect(screen).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
