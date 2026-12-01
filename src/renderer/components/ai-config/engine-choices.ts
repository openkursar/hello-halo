import { ENGINE_IDS, type EngineId } from '../../../shared/types/engine'
import type { RuntimeId } from '../../../shared/types/external-runtime'
import type { EngineAvailabilityReport } from '../../types'

/**
 * How an engine picker offers one engine: `ready` runs now, `set-up` opens the
 * engine's setup in Settings, `unavailable` is shown only because it is saved.
 */
export type EngineChoiceKind = 'ready' | 'set-up' | 'unavailable'

export interface EngineChoice {
  engineId: EngineId
  kind: EngineChoiceKind
}

export type EnginePick = { action: 'set-up'; runtimeId: RuntimeId } | { action: 'choose'; engineId?: EngineId }

/** Claude Code and Codex are installed or connected from the desktop app. */
export function isInstallableEngine(engineId: EngineId): engineId is RuntimeId {
  return engineId === 'anthropic' || engineId === 'codex'
}

/**
 * Engines a picker lists. One that cannot run is offered only when the person
 * can set it up from here; otherwise it is listed only while it is the saved
 * choice, so the picker still shows what is saved. Until availability is
 * known every engine is listed (the picker is disabled meanwhile).
 */
export function listEngineChoices({ report, remote, saved }: {
  report: EngineAvailabilityReport | null
  remote: boolean
  saved?: EngineId
}): EngineChoice[] {
  if (!report) return ENGINE_IDS.map(engineId => ({ engineId, kind: 'ready' }))
  return ENGINE_IDS.flatMap((engineId): EngineChoice[] => {
    if (report.engines.find(item => item.engineId === engineId)?.available) return [{ engineId, kind: 'ready' }]
    if (isInstallableEngine(engineId) && !remote) return [{ engineId, kind: 'set-up' }]
    return engineId === saved ? [{ engineId, kind: 'unavailable' }] : []
  })
}

/** Picking a `set-up` entry opens setup and never changes the saved engine. */
export function resolveEnginePick(choices: readonly EngineChoice[], value: string): EnginePick {
  const choice = choices.find(item => item.engineId === value)
  if (choice?.kind === 'set-up' && isInstallableEngine(choice.engineId)) return { action: 'set-up', runtimeId: choice.engineId }
  return { action: 'choose', engineId: choice?.engineId }
}
