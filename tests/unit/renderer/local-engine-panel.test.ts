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

  it('keeps the typed path on any failure and clears it only after success and refresh', () => {
    const failureIndex = code.indexOf('if (!response.success)')
    const clearIndex = code.indexOf("setPath('')")
    const refreshIndex = code.indexOf('await onConnected()')
    expect(failureIndex).toBeGreaterThan(-1)
    expect(clearIndex).toBeGreaterThan(refreshIndex)
    expect(refreshIndex).toBeGreaterThan(failureIndex)
    // The early-return failure branch never clears the manual input.
    const failureBranch = code.slice(failureIndex, code.indexOf('await onConnected()'))
    expect(failureBranch).not.toContain("setPath('')")
    expect(failureBranch).not.toContain('setPaths([])')
  })
})
