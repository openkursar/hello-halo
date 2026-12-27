/**
 * Pi refresh-failure routing and CC/Codex refresh preservation (source-pinned in Node).
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const read = (file: string) => readFileSync(resolve(__dirname, '../../../src', file), 'utf-8')
const panel = read('renderer/components/settings/LocalEnginePanel.tsx')
const section = read('renderer/components/settings/AdvancedSection.tsx')

describe('Pi availability refresh after connect', () => {
  it('keeps CC and Codex handleRuntimeReady non-throwing on availability failure and still reloads the engine store', () => {
    const start = section.indexOf('const handleRuntimeReady = async')
    const end = section.indexOf('const handlePiConnected', start)
    const body = section.slice(start, end)
    expect(body).not.toContain('!availability.success || !availability.data) throw')
    expect(body).toContain('if (choice === engineChoice.current && availability.success && availability.data) applyEngineAvailability(')
    expect(body).toContain('await useEngineStore.getState().reload()')
  })

  it('routes Pi refresh failure through handlePiConnected and parent-level stale state that survives remount and scan', () => {
    const piFnStart = section.indexOf('const handlePiConnected = async')
    const piFnEnd = section.indexOf('const handleMaxTurnsChange', piFnStart)
    const piBody = section.slice(piFnStart, piFnEnd)
    expect(piBody).toContain('setPiAvailabilityStale(true)')
    expect(piBody).toContain('if (!availability.success || !availability.data) return false')
    expect(piBody).toContain('applyEngineAvailability(')

    // Parent holds the stale flag and only clears it when a fresh report is applied.
    const applyFn = section.slice(section.indexOf('const applyEngineAvailability ='), section.indexOf('const [focusedRuntime]'))
    expect(applyFn).toContain('setEngineAvailability(report)')
    expect(applyFn).toContain('setPiAvailabilityStale(false)')
    expect(section).toContain('available={piAvailabilityStale ? undefined : engineAvailability?.engines.find(')
    expect(section).toContain('onConnected={handlePiConnected}')

    // Panel has no local stale-reset state and renders the saved-but-refresh-failed message.
    expect(panel).not.toContain('refreshFailed')
    expect(panel).toContain("t('Pi connection was saved. Reopen settings to refresh its status.')")
    expect(panel).not.toContain("t('Pi connection was saved. Reopen this settings panel")
  })
})
