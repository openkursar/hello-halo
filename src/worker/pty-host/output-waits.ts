import type { PtyHostResponsePayloads } from '../../shared/protocol/pty-host.protocol'
import type { TerminalWaitInterruption, TerminalWaitOutcome } from '../../shared/types/terminal'
import { capOutput, diffTail } from './text-utils'

type Result = PtyHostResponsePayloads['wait-for']
interface Pending {
  baseline: string
  needle: string
  prompt?: string
  resolve: (value: Result) => void
  deadline: NodeJS.Timeout
  userTyped: boolean
}

// Coalesce a burst across all observers of the same PTY.
const COALESCE_MS = 250

function atPrompt(text: string, prompt: string): boolean {
  return text === prompt || text.endsWith(`\n${prompt}`)
}

export class OutputWaits {
  private readonly pending = new Map<string, Pending>()
  private scheduled?: NodeJS.Timeout

  constructor(
    private readonly snapshot: () => string,
    private readonly screen: () => string,
    private readonly readNew?: (after: string) => string
  ) {}

  get active(): boolean { return this.pending.size > 0 }

  start(id: string, needle: string, timeoutMs: number, prompt?: string, lastRead?: string): Promise<Result> {
    const baseline = this.snapshot()
    if (prompt && lastRead !== undefined && baseline !== lastRead && atPrompt(baseline, prompt)) {
      return Promise.resolve({ outcome: 'prompt', content: capOutput(diffTail(lastRead, baseline)).text })
    }
    return new Promise(resolve => {
      const deadline = setTimeout(() => this.check('timeout', id), timeoutMs)
      this.pending.set(id, { baseline, needle, prompt, resolve, deadline, userTyped: false })
    })
  }

  changed(): void {
    if (!this.pending.size || this.scheduled) return
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined
      this.check()
    }, COALESCE_MS)
  }

  userInput(): void {
    // Let the same keystroke produce the expected prompt, but never return its echo.
    for (const wait of this.pending.values()) wait.userTyped = true
    this.changed()
  }

  cancel(id: string, reason: TerminalWaitInterruption): void {
    const wait = this.pending.get(id)
    if (wait) this.finish(id, wait, { outcome: reason, content: '' })
  }

  end(outcome: 'exited' | 'command-complete', exitCode: number | null): boolean {
    if (!this.pending.size) return false
    this.check(outcome, undefined, exitCode)
    return true
  }

  private check(end?: TerminalWaitOutcome, only?: string, exitCode?: number | null): void {
    const after = this.snapshot()
    for (const [id, wait] of this.pending) {
      if (only !== undefined && id !== only) continue
      const delta = diffTail(wait.baseline, after)
      // A prompt is a reason to recheck, never evidence that the command succeeded.
      let outcome = end
      if (delta.includes(wait.needle)) outcome = 'found'
      else if (wait.userTyped) outcome = 'user-input'
      else if (!end && wait.prompt && atPrompt(delta, wait.prompt)) outcome = 'prompt'
      if (!outcome) continue
      const ended = end === 'command-complete' || end === 'exited' ? end : undefined
      let content = ''
      if (!wait.userTyped) {
        if (outcome === 'timeout' && this.readNew) content = this.readNew(after)
        else content = capOutput(outcome === 'found' ? this.screen() : delta).text
      }
      this.finish(id, wait, { outcome, content, ended, exitCode, userTyped: wait.userTyped })
    }
  }

  private finish(id: string, wait: Pending, result: Result): void {
    clearTimeout(wait.deadline)
    this.pending.delete(id)
    if (!this.pending.size && this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = undefined
    }
    wait.resolve(result)
  }
}
