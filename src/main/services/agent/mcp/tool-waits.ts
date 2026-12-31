// An in-process server belongs to one engine session, even when the resource
// it operates is shared. Never key a wake-up by a terminal or conversation id.
const bindings = new WeakMap<object, ToolWaits>()

class ToolWaits {
  private current?: AbortController
  private closed = false

  constructor(private readonly hasPendingInput: () => boolean) {}

  signal(): AbortSignal {
    // Input may have been accepted during asynchronous tool admission.
    if (this.closed) return AbortSignal.abort('cancelled')
    if (this.hasPendingInput()) return AbortSignal.abort('live-input')
    return (this.current ??= new AbortController()).signal
  }

  wake(reason: 'live-input' | 'cancelled'): void {
    if (reason === 'cancelled') this.closed = true
    const waiting = this.current
    this.current = undefined
    waiting?.abort(reason)
  }
}

export function bindToolWaits(server: unknown, session: { hasPendingInput?: () => boolean }) {
  if (!server || typeof server !== 'object') return
  const owner = new WeakRef(session)
  const waits = new ToolWaits(() => owner.deref()?.hasPendingInput?.() === true)
  bindings.set(server, waits)
  return waits
}

/** Only for interruptible observation, never as a command's execution deadline. */
export function toolWaitSignal(server: object, extra: unknown): AbortSignal | undefined {
  const live = bindings.get(server)?.signal()
  const cancel = extra && typeof extra === 'object' && 'signal' in extra ? extra.signal : undefined
  if (!(cancel instanceof AbortSignal)) return live
  return live ? AbortSignal.any([cancel, live]) : cancel
}
