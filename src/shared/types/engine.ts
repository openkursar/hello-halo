export const ENGINE_IDS = ['anthropic', 'halo', 'codex', 'dsh', 'pi'] as const

export type EngineId = typeof ENGINE_IDS[number]

export interface LocalEngineInstallation {
  selectedPath: string
  version: string
  stamp: string
}

export function requiresLocalInstallation(engine: EngineId): engine is 'anthropic' | 'codex' | 'pi' {
  return engine === 'anthropic' || engine === 'codex' || engine === 'pi'
}

export function isEngineId(value: unknown): value is EngineId {
  return typeof value === 'string' && (ENGINE_IDS as readonly string[]).includes(value)
}
