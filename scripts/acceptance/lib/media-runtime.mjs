import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { fingerprintFile } from '../../../tests/perf/build-identity/index.mjs'
import { execute } from './process.mjs'

export async function mediaRuntimeIdentity(root) {
  const name = `runtimes/media/.cache/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'}`
  const file = path.join(root, name)
  if (await fs.realpath(file) !== path.join(await fs.realpath(root), name)) throw new Error('The source media decoder must not be linked to another location')
  await fs.access(file, constants.X_OK)
  const { bytes, sha256 } = await fingerprintFile(file, name, 'media decoder')
  if (!bytes) throw new Error('The source media decoder is empty')
  return { path: name, bytes, sha256 }
}

/** Packaging, when selected, has already populated the same recipe-checked host cache. */
export async function prepareMediaRuntime(root, cases, { output, timeoutMs, environment }) {
  if (!cases.some(item => !item.blockedReason && item.testIds.length && item.requirements?.includes('media-runtime'))) return
  console.log('acceptance: preparing the source media decoder')
  const result = await execute(root, ['runtimes/media/build.mjs'], {
    environment, timeoutMs, logFile: path.join(output, 'media-runtime.log'),
  })
  if (result.code !== 0 || result.timedOut || result.cleanupFailed) throw new Error('Source media decoder preparation failed; see media-runtime.log')
  return mediaRuntimeIdentity(root)
}
