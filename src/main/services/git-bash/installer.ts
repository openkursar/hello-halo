import { app } from 'electron'
import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, existsSync } from 'fs'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import https from 'https'
import { join } from 'path'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'
import portableGit from '../../../../resources/portable-git.json'
import { getAppLocalGitBashDir, hasPortableBash } from './detection'

const { version, archiveSha256 } = portableGit
const filename = `PortableGit-${version}-64-bit.7z.exe`
const mirrors = [
  'https://registry.npmmirror.com/-/binary/git-for-windows',
  'https://mirrors.huaweicloud.com/git-for-windows',
  'https://github.com/git-for-windows/git/releases/download'
]

export interface DownloadProgress {
  phase: 'downloading' | 'extracting' | 'configuring' | 'done' | 'error'
  progress: number
  message: string
  error?: string
}

export type ProgressCallback = (progress: DownloadProgress) => void

async function verifyArchive(file: string): Promise<void> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== archiveSha256) throw new Error('Portable Git archive failed integrity verification')
}

async function downloadFile(url: URL, file: string, progress: ProgressCallback, redirects = 0): Promise<void> {
  if (redirects > 5 || url.protocol !== 'https:') throw new Error('Invalid Portable Git download redirect')
  const response = await new Promise<import('http').IncomingMessage>((resolve, reject) => {
    const request = https.get(url, { timeout: 30000 }, resolve)
    request.once('error', reject)
    request.once('timeout', () => request.destroy(new Error('Download timed out')))
  })
  const status = response.statusCode ?? 0
  if (status !== 200) {
    response.destroy()
    const location = response.headers.location
    if (location && [301, 302, 303, 307, 308].includes(status)) {
      return downloadFile(new URL(location, url), file, progress, redirects + 1)
    }
    throw new Error(`HTTP ${status}`)
  }

  const total = Number(response.headers['content-length'])
  let received = 0
  let previous = -1
  response.on('data', chunk => {
    received += chunk.length
    if (received > 128 * 1024 * 1024) {
      response.destroy(new Error('Portable Git download exceeds size limit'))
      return
    }
    const percent = total > 0 ? Math.floor(received / total * 100) : 0
    if (percent !== previous) {
      previous = percent
      progress({ phase: 'downloading', progress: percent, message: `Downloading command execution environment... ${percent}%` })
    }
  })
  await pipeline(response, createWriteStream(file, { flags: 'wx' }))
}

// Only development builds or a damaged installation need interactive recovery.
export async function downloadAndInstallGitBash(onProgress: ProgressCallback): Promise<{
  success: boolean; path?: string; error?: string
}> {
  let scratch: string | undefined
  try {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Portable Git requires Windows x64')
    const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
    const local = join(resources, 'git-bash', filename)
    let archive: string | undefined
    if (existsSync(local)) {
      try {
        await verifyArchive(local)
        archive = local
      } catch (error) {
        console.warn('[GitBash] Ignoring unusable local recovery archive:', error)
      }
    }
    if (!archive) {
      scratch = await mkdtemp(join(app.getPath('temp'), 'halo-git-'))
      onProgress({ phase: 'downloading', progress: 0, message: 'Connecting to download server...' })
      for (const [index, mirror] of mirrors.entries()) {
        const url = new URL(`${mirror}/v${version}.windows.1/${filename}`)
        const candidate = join(scratch, `${index}-${filename}`)
        try {
          await downloadFile(url, candidate, onProgress)
          await verifyArchive(candidate)
          archive = candidate
          break
        } catch (error) {
          if (index === mirrors.length - 1) throw error
          console.warn(`[GitBash] Recovery download from ${url.host} failed; trying next source`, error)
        }
      }
    }

    if (!archive) throw new Error('No verified Portable Git archive available')
    const root = getAppLocalGitBashDir()
    onProgress({ phase: 'extracting', progress: 0, message: 'Installing...' })
    await mkdir(root, { recursive: true })
    await promisify(execFile)(archive, ['-y', `-o${root}`], { windowsHide: true, timeout: 180000 })
    if (!hasPortableBash(root)) throw new Error('Portable Git extraction is incomplete')
    onProgress({ phase: 'done', progress: 100, message: 'Initialization complete' })
    return { success: true, path: join(root, 'bin', 'bash.exe') }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[GitBash] Recovery failed:', message)
    onProgress({ phase: 'error', progress: 0, message: 'Initialization failed', error: message })
    return { success: false, error: message }
  } finally {
    if (scratch) await rm(scratch, { force: true, recursive: true, maxRetries: 2 }).catch(error => {
      console.warn('[GitBash] Failed to clean up the recovery download:', error)
    })
  }
}

export function getEstimatedDownloadSize(): string {
  return '~60MB'
}

export function getPortableGitVersion(): string {
  return version
}
