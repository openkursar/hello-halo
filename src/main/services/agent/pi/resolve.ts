import { stat } from 'fs/promises'
import { spawn } from 'child_process'
import { homedir } from 'os'
import path from 'path'
import type { LocalEngineInstallation } from '../../../../shared/types/engine'

/** How long the version probe may run before it reads as broken. */
const VERSION_PROBE_TIMEOUT_MS = 3_000
/** Output cap for the probe; a chatty shim is treated as broken. */
const VERSION_PROBE_MAX_BYTES = 64 * 1024

export interface PiResolveEnv {
  /** The PATH value to search. Defaults to process.env.PATH. */
  pathEnv?: string
  /** Home directory for well-known locations. Defaults to os.homedir(). */
  homeDir?: string
  /** Explicit override. Defaults to process.env.HALO_PI_PATH. */
  haloPiPath?: string
  /** Well-known install locations, overriding the built-in list (tests). */
  wellKnownDirs?: string[]
}

/** Executable names by platform. */
const PI_BIN_NAMES: Record<string, string[]> = {
  win32: ['pi.exe', 'pi.cmd', 'pi.bat', 'pi'],
  default: ['pi'],
}

function executableNames(platform: string): string[] {
  return PI_BIN_NAMES[platform] ?? PI_BIN_NAMES.default
}

function wellKnownDirs(homeDir: string, platform: string): string[] {
  const dirs = [path.join(homeDir, '.pi', 'agent', 'bin')]
  if (platform === 'win32') {
    dirs.push(path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'npm'))
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', path.join(homeDir, '.local', 'bin'))
  }
  return dirs
}

/** Discovery is explicit. Never run a candidate just because it is on PATH. */
export async function findPiInstallations(
  platform: string = process.platform,
  env: PiResolveEnv = {}
): Promise<string[]> {
  const candidates = new Set<string>()
  const override = env.haloPiPath ?? process.env.HALO_PI_PATH
  if (override && path.isAbsolute(override)) candidates.add(override)
  const dirs = [
    ...(env.pathEnv ?? process.env.PATH ?? '').split(path.delimiter),
    ...(env.wellKnownDirs ?? wellKnownDirs(env.homeDir ?? homedir(), platform)),
  ]
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue
    for (const name of executableNames(platform)) candidates.add(path.join(dir, name))
  }
  const paths = [...candidates]
  const stamps = await Promise.all(paths.map(fileStamp))
  return paths.filter((_, i) => stamps[i])
}

async function fileStamp(file: string): Promise<string | null> {
  try {
    const info = await stat(file)
    return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeMs, info.mode].join(':') : null
  } catch {
    return null
  }
}

export async function selectedPiExecutable(selection?: LocalEngineInstallation): Promise<string | null> {
  if (!selection?.stamp || typeof selection.selectedPath !== 'string' || !path.isAbsolute(selection.selectedPath)) return null
  return await fileStamp(selection.selectedPath) === selection.stamp ? selection.selectedPath : null
}

export async function checkPiInstallation(selectedPath: string): Promise<LocalEngineInstallation | null> {
  if (typeof selectedPath !== 'string' || !path.isAbsolute(selectedPath)) return null
  const stamp = await fileStamp(selectedPath)
  if (!stamp) return null
  const version = await probePiVersion(selectedPath)
  if (!version || stamp !== await fileStamp(selectedPath)) return null
  return { selectedPath, version, stamp }
}

/** cmd.exe requires one quoted command line. Never interpolate shell syntax into a shim. */
export function piCommand(command: string, args: string[], platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args, windowsVerbatimArguments: false }
  }
  const parts = [command, ...args]
  if (parts.some(part => /["%\r\n!^&|<>]/.test(part))) throw new Error('Unsupported character in Pi shim arguments')
  const line = parts.map(part => '"' + part + '"').join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', '"' + line + '"'],
    windowsVerbatimArguments: true,
  }
}

export async function probePiVersion(
  executable: string,
  run: (command: string) => Promise<{ stdout: string; code: number | null }> = defaultVersionProbe
): Promise<string | null> {
  try {
    const { stdout, code } = await run(executable)
    if (code !== 0) return null
    return /^(?:pi(?: version)?\s+)?v?(\d+\.\d+\.\d+)(?:[-+][\w.-]+)?$/i.exec(stdout.trim())?.[1] ?? null
  } catch {
    return null
  }
}

function defaultVersionProbe(file: string): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve) => {
    const { command, args, windowsVerbatimArguments } = piCommand(file, ['--version'])
    const child = spawn(command, args, {
      windowsVerbatimArguments, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    })
    let stdout = ''
    let bytes = 0
    const timeout = setTimeout(cancel, VERSION_PROBE_TIMEOUT_MS)
    function finish(code: number | null) {
      clearTimeout(timeout)
      resolve({ stdout, code })
    }
    function cancel() {
      finish(null)
      child.stdout.destroy()
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
      } else child.kill('SIGKILL')
    }
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > VERSION_PROBE_MAX_BYTES) return cancel()
      stdout += chunk.toString()
    })
    child.on('error', () => finish(null))
    child.on('close', finish)
  })
}
