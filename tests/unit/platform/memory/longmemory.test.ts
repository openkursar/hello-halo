/**
 * Unit tests for the opt-in LongMemory provider
 *
 * Runs the adapter against the installed `longmemory` package: an in-memory
 * client needs no service and no configuration.
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  createLongMemoryProvider,
  type LongMemoryProvider
} from '../../../../src/main/platform/memory'

describe('LongMemory provider', () => {
  let memory: LongMemoryProvider | undefined

  afterEach(async () => {
    await memory?.close()
    memory = undefined
  })

  it('ingests and recalls through the official longmemory package', async () => {
    memory = await createLongMemoryProvider()

    await memory.ingest({ user_id: 'alice', text: 'I prefer TypeScript' })
    const result = await memory.recall({ text: 'What language?', mode: 'strict' })

    expect(result).toBeDefined()
  }, 30_000)
})
