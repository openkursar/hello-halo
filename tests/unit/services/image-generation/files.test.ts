import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { outputDirectory, readReferences, saveImage } from '../../../../src/main/services/image-generation/files'

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAG0lEQVR4AWNk+P//PwMSYGJAA0wMaICJAQ0AAMORAwWlE1GRAAAAAElFTkSuQmCC'
const png = Buffer.from(data, 'base64')
const signal = new AbortController().signal
let root: string
let workspace: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'image-reference-'))
  workspace = await mkdtemp(join(root, '海报 project '))
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('keeps original attachment bytes, checks the real format and will not silently omit a missing reference', async () => {
  const images = [{ id: 'photo', type: 'image' as const, mediaType: 'image/jpeg' as const, data }]
  const directory = await outputDirectory(workspace)
  const path = await saveImage(directory, png, signal)
  const refs = await readReferences(workspace, ['attachment:1', path], images, signal)
  expect(refs).toEqual([{ bytes: png, mime: 'image/png' }, { bytes: png, mime: 'image/png' }])
  await expect(readReferences(workspace, [path, 'attachment:2'], images, signal)).rejects.toThrow(/unavailable/)
  expect(await readFile(path)).toEqual(png)
})

it('rejects escaped references and linked output directories before contacting a provider', async () => {
  await writeFile(join(root, 'outside.png'), png)
  await symlink(root, join(workspace, 'generated-images'), 'junction')
  await expect(outputDirectory(workspace)).rejects.toThrow(/link/)
  await expect(readReferences(workspace, ['generated-images/outside.png'], [], signal)).rejects.toThrow(/workspace/)
})

it('does not publish truncated or cancelled images', async () => {
  const directory = await outputDirectory(workspace)
  await expect(saveImage(directory, png.subarray(0, -5), signal)).rejects.toThrow(/damaged/)
  await expect(saveImage(directory, png, AbortSignal.abort())).rejects.toThrow()
  expect(await readdir(directory)).toEqual([])
})
