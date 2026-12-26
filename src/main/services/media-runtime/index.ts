import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

export function resolveAnalysisWorker(): string {
  const root = app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath()
  return join(root, 'out', 'main', 'worker', 'media-analysis.cjs')
}

/** Return the bundled executable only; the decoder handles spawn failures. */
export function resolveFfmpegPath(): string {
  const directory = app.isPackaged
    ? join(process.resourcesPath, 'media-runtime')
    : join(app.getAppPath(), 'runtimes', 'media', '.cache', `${process.platform}-${process.arch}`)
  const executable = join(directory, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  if (!app.isPackaged && !existsSync(executable)) {
    throw new Error('Media decoder missing in this development build. Run npm run runtime:media before testing media.')
  }
  return executable
}
