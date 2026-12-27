/**
 * LocalEnginePanel connection-failure handling (source-pinned: unit tests run in Node).
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const code = readFileSync(
  resolve(__dirname, '../../../src/renderer/components/settings/LocalEnginePanel.tsx'),
  'utf-8',
)

describe('LocalEnginePanel failure messages', () => {
  it('distinguishes settings persistence failure from a bad executable path without raw errors', () => {
    expect(code).toContain("response.code === 'persist'")
    expect(code).toContain("t('Could not save Pi connection. Check that the Halo configuration file is writable and try again.')")
    expect(code).toContain("t('Could not connect Pi. Check the executable path and try again.')")
    expect(code).not.toMatch(/setMessage\(.*response\.error/)
  })

  it('keeps the typed path when connection fails and tells the user to reopen settings when refresh fails after a save', () => {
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
    expect(catchBranch).toContain('saved')
    expect(catchBranch).toContain("t('Pi connection was saved. Reopen this settings panel to refresh its status.')")
    expect(catchBranch).toContain("t('Could not connect Pi. Check the executable path and try again.')")
  })
})
