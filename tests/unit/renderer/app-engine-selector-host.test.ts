/**
 * Engine report + capability loading against pre-Pi hosts and overlapped requests.
 */

import { describe, expect, it } from 'vitest'
import { ENGINE_IDS, type EngineId } from '../../../src/shared/types/engine'
import { loadEngineReportAndCapabilities } from '../../../src/renderer/components/ai-config/engine-choices'

const caps = (engineId: string) => ({ engineId, features: { mcp: engineId !== 'pi' } })

describe('loadEngineReportAndCapabilities', () => {
  it('overlaps capability requests with availability and requires only host-reported results', async () => {
    let resolveReport!: (value: unknown) => void
    const reportPending = new Promise(resolve => { resolveReport = resolve })
    const started: EngineId[] = []

    const api = {
      getEngineAvailability: () => reportPending.then(() => ({
        success: true,
        data: { defaultEngine: 'halo', activeEngine: 'halo', degradedFrom: null,
          engines: [{ engineId: 'halo', available: true }, { engineId: 'codex', available: true }] },
      })),
      getEngineCapabilities: (engineId: EngineId) => {
        started.push(engineId)
        // A pre-Pi host either refuses or throws on an unknown Pi id.
        if (engineId === 'pi') return Promise.reject(new Error('Unknown agent engine'))
        return Promise.resolve({ success: true, data: caps(engineId) })
      },
    }

    const pending = loadEngineReportAndCapabilities(api)
    // Availability has not answered yet, but capability calls already started.
    expect(started).toEqual(ENGINE_IDS)
    resolveReport(null)

    const loaded = await pending
    expect(loaded?.report.defaultEngine).toBe('halo')
    expect(loaded?.capabilities.halo).toBeTruthy()
    expect(loaded?.capabilities.codex).toBeTruthy()
    expect(loaded?.capabilities.pi).toBeUndefined()
  })

  it('handles a pre-Pi host returning success:false for an unreported Pi descriptor', async () => {
    const api = {
      getEngineAvailability: async () => ({
        success: true,
        data: { defaultEngine: 'halo', activeEngine: 'halo', degradedFrom: null,
          engines: ENGINE_IDS.filter(id => id !== 'pi').map(engineId => ({ engineId, available: true })) },
      }),
      getEngineCapabilities: async (engineId: EngineId) => engineId === 'pi'
        ? { success: false }
        : { success: true, data: caps(engineId) },
    }
    const loaded = await loadEngineReportAndCapabilities(api)
    expect(loaded).not.toBeNull()
    expect(loaded?.capabilities.pi).toBeUndefined()
    expect(loaded?.capabilities.halo).toBeTruthy()
  })

  it('still fails when a descriptor for a host-reported engine cannot be loaded', async () => {
    const api = {
      getEngineAvailability: async () => ({
        success: true,
        data: { defaultEngine: 'pi', activeEngine: 'pi', degradedFrom: null,
          engines: [{ engineId: 'pi', available: true }] },
      }),
      getEngineCapabilities: async () => ({ success: false }),
    }
    expect(await loadEngineReportAndCapabilities(api)).toBeNull()
  })
})
