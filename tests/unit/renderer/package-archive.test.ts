/**
 * Unit tests for the archive read ceiling.
 *
 * Extraction is synchronous, so an oversized archive freezes the renderer.
 * The ceiling lives at the read because leaving it to each caller is exactly
 * how the skill parser ended up without one.
 */

import { zipSync } from 'fflate'
import { describe, it, expect, vi } from 'vitest'
import {
  readArchiveEntries,
  ArchiveTooLarge,
  MAX_ARCHIVE_BYTES,
} from '../../../src/renderer/components/apps/package-archive'

function oversizedFile(size: number): File {
  const file = new File([], 'pkg.zip')
  Object.defineProperty(file, 'size', { value: size })
  return file
}

describe('readArchiveEntries', () => {
  it('refuses an oversized archive before extracting it', async () => {
    const file = oversizedFile(MAX_ARCHIVE_BYTES + 1)
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer')
    await expect(readArchiveEntries(file)).rejects.toBeInstanceOf(ArchiveTooLarge)
    expect(arrayBuffer).not.toHaveBeenCalled()
  })

  it('reports the offending size, so the refusal is actionable', async () => {
    await expect(readArchiveEntries(oversizedFile(15 * 1024 * 1024)))
      .rejects.toThrow(/15\.0 MB/)
  })

  it('extracts a valid archive at the 10 MB limit', async () => {
    const spec = new TextEncoder().encode('name: Example')
    const archive = (size: number) => zipSync({ 'spec.yaml': spec, 'asset.bin': new Uint8Array(size) }, { level: 0 })
    const payloadSize = 10 * 1024 * 1024 - archive(0).length
    const file = new File([archive(payloadSize).slice()], 'pkg.zip')
    expect(file.size).toBe(MAX_ARCHIVE_BYTES)

    const entries = await readArchiveEntries(file)
    expect(entries['spec.yaml']).toEqual(spec)
    expect(entries['asset.bin']).toHaveLength(payloadSize)
  })
})
