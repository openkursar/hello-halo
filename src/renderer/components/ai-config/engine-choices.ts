import { ENGINE_IDS, type EngineId } from '../../../shared/types/engine'
import type { RuntimeId } from '../../../shared/types/external-runtime'
import { getEngineSourceCompatibility, type EngineSourceDescriptor, type EngineSourceIssueCode } from '../../../shared/engine-source'
import type { EngineAvailabilityReport, EngineCapabilities } from '../../types'

interface EngineDescriptorApi {
  getEngineAvailability: () => Promise<{ success: boolean; data?: unknown }>
  getEngineCapabilities: (engineId: EngineId) => Promise<{ success: boolean; data?: unknown }>
}

/**
 * Load engine availability and capability descriptors with requests overlapped.
 * Descriptors are required only for engines the host's availability report
 * lists, so a newer client paired with a pre-Pi host never fails on Pi.
 */
export async function loadEngineReportAndCapabilities(
  api: EngineDescriptorApi,
): Promise<{ report: EngineAvailabilityReport; capabilities: Partial<Record<EngineId, EngineCapabilities>> } | null> {
  const capabilityCalls = new Map(ENGINE_IDS.map(engineId => [
    engineId,
    Promise.resolve(api.getEngineCapabilities(engineId)).catch(() => ({ success: false, data: undefined })),
  ]))
  const report = await api.getEngineAvailability()
  if (!report.success || !report.data) return null
  const reportData = report.data as EngineAvailabilityReport
  const requestedIds = ENGINE_IDS.filter(engineId => reportData.engines.some(item => item.engineId === engineId))
  const descriptors = await Promise.all(requestedIds.map(engineId => capabilityCalls.get(engineId)!))
  if (descriptors.some(result => !result.success || !result.data)) return null
  return {
    report: reportData,
    capabilities: Object.fromEntries(descriptors.map((result, index) => [requestedIds[index], result.data as EngineCapabilities])) as Partial<Record<EngineId, EngineCapabilities>>,
  }
}

export interface IncompatibleEngines {
  code: EngineSourceIssueCode
  engineIds: EngineId[]
}

/**
 * Listed engines the model account cannot serve, grouped by reason. The chosen
 * engine, and any engine sharing its reason, is left out: the picker already
 * explains that one.
 */
export function groupIncompatibleEngines(engineIds: readonly EngineId[], source: EngineSourceDescriptor | null | undefined, chosen: EngineId): IncompatibleEngines[] {
  const chosenResult = getEngineSourceCompatibility(chosen, source)
  const chosenCode = chosenResult.compatible ? null : chosenResult.code
  const groups: IncompatibleEngines[] = []
  for (const engineId of new Set(engineIds)) {
    if (engineId === chosen) continue
    const result = getEngineSourceCompatibility(engineId, source)
    if (result.compatible || result.code === chosenCode) continue
    const group = groups.find(item => item.code === result.code)
    if (group) group.engineIds.push(engineId)
    else groups.push({ code: result.code, engineIds: [engineId] })
  }
  return groups
}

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
