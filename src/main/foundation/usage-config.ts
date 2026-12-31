export interface UsageConfig {
  inputProfile?: boolean
}

let enabled = false
const listeners = new Set<(value: boolean) => void>()

/** An in-memory preference: request preparation must never read config.json. */
export function isInputProfileEnabled(): boolean {
  return enabled
}

export function refreshUsageConfig(config?: UsageConfig): void {
  const next = config?.inputProfile === true
  if (enabled === next) return
  enabled = next
  for (const listener of listeners) {
    try { listener(next) } catch {
      console.warn('[Config] Input composition preference could not reach a session')
    }
  }
}

export function onInputProfileChange(listener: (value: boolean) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
