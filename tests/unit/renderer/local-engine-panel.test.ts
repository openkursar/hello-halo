/**
 * LocalEnginePanel connection-failure handling (source-pinned: unit tests run in Node).
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const read = (file: string) => readFileSync(resolve(__dirname, '../../../src', file), 'utf-8')
const code = read('renderer/components/settings/LocalEnginePanel.tsx')
const section = read('renderer/components/settings/AdvancedSection.tsx')

describe('LocalEnginePanel failure messages', () => {
  it('distinguishes settings persistence failure from a bad executable path without raw errors', () => {
    expect(code).toContain("response.code === 'persist'")
    expect(code).toContain("t('Could not save Pi connection. Check that the Halo configuration file is writable and try again.')")
    expect(code).toContain("t('Could not connect Pi. Check the executable path and try again.')")
    expect(code).not.toMatch(/setMessage\(.*response\.error/)
  })

  it('keeps the typed path when connection fails and hides the stale moved warning when post-save refresh fails', () => {
    const failureIndex = code.indexOf('if (!response.success)')
    const refreshIndex = code.indexOf('await onConnected()')
    const catchIndex = code.indexOf('} catch {')
    const clearIndex = code.indexOf("setPath('')")
    expect(failureIndex).toBeGreaterThan(-1)
    expect(refreshIndex).toBeGreaterThan(failureIndex)
    expect(catchIndex).toBeGreaterThan(refreshIndex)
    expect(clearIndex).toBeGreaterThan(failureIndex)
    expect(clearIndex).toBeLessThan(refreshIndex)

    const failureBranch = code.slice(failureIndex, clearIndex)
    expect(failureBranch).not.toContain("setPath('')")
    expect(failureBranch).not.toContain('setPaths([])')

    const catchBranch = code.slice(catchIndex, code.indexOf('finally {'))
    expect(catchBranch).toContain('if (saved) setRefreshFailed(true)')
    expect(catchBranch).toContain("t('Pi connection was saved. Reopen settings to refresh its status.')")
    expect(code).toContain('{available === false && !refreshFailed &&')
  })

  it('handleRuntimeReady rejects unsuccessful availability responses instead of resolving with stale availability', () => {
    const fnStart = section.indexOf('const handleRuntimeReady = async')
    const fnEnd = section.indexOf('const handleMaxTurnsChange', fnStart)
    const body = section.slice(fnStart, fnEnd)
    const availabilityThrow = body.indexOf("if (!availability.success || !availability.data) throw new Error(")
    expect(availabilityThrow).toBeGreaterThan(body.indexOf('setConfig(updated)'))
    expect(availabilityThrow).toBeLessThan(body.indexOf('setEngineAvailability('))
  })
})
