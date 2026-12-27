/**
 * AppEngineSelector against a host that predates Pi (source-pinned: unit tests run in Node).
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const code = readFileSync(
  resolve(__dirname, '../../../src/renderer/components/apps/AppEngineSelector.tsx'),
  'utf-8',
)

describe('AppEngineSelector engine descriptor loading', () => {
  it('only requires descriptors for engines the host availability report reports', () => {
    const loadStart = code.indexOf('const load = async () =>')
    const loadEnd = code.indexOf('useEffect(', loadStart)
    const body = code.slice(loadStart, loadEnd)

    const availabilityIndex = body.indexOf('await api.getEngineAvailability()')
    const filterIndex = body.indexOf('ENGINE_IDS.filter(engineId => reportData.engines.some(')
    const descriptorIndex = body.indexOf('api.getEngineCapabilities(engineId)')
    expect(availabilityIndex).toBeGreaterThan(-1)
    expect(filterIndex).toBeGreaterThan(availabilityIndex)
    expect(descriptorIndex).toBeGreaterThan(filterIndex)
    // No fan-out over all client ENGINE_IDS when the host never reported them.
    expect(body).not.toContain('...ENGINE_IDS.map(engineId => api.getEngineCapabilities')
    expect(body).toContain('requestedIds.map(engineId => api.getEngineCapabilities(engineId))')
    expect(body).toContain('[requestedIds[index], result.data]')
  })
})
