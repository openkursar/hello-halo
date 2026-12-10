/**
 * Resolve the pi executable on this computer.
 *
 * pi is the user's own install, never bundled with Halo, so availability is a
 * property of the machine: probe-time resolution answers "is there a pi to
 * use", and launch-time resolution answers "where is it". Both go through
 * this one module so the search order is written once; the filesystem and
 * environment arrive as parameters so the rules are testable without Electron.
 *
 * Search order:
 *   1. `HALO_PI_PATH` — an explicit override (Settings / support escape hatch).
 *   2. Every directory on `PATH` (covers npm global installs, Homebrew, and
 *      the pi installer's PATH entry when the user's shell profile adds it).
 *   3. Well-known install locations that are commonly absent from a GUI app's
 *      PATH (the pi installer puts the binary at `~/.pi/agent/bin/pi`; a login
 *      shell is not guaranteed to have run for a packaged app).
 */

import { existsSync } from 'fs'
import { spawnSync } from 'child_process'
import { homedir } from 'os'
import path from 'path'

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

/** The first executable file in `dir`, or null. */
function findExecutableIn(dir: string, names: string[]): string | null {
  for (const name of names) {
    const candidate = path.join(dir, name)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // Unreadable entry — treat as absent, keep searching.
    }
  }
  return null
}

/**
 * The absolute path to the pi executable, or null when no install is found.
 * Returns a file that exists; whether it runs is the probe's `pi --version`.
 */
export function resolvePiExecutable(
  platform: string = process.platform,
  env: PiResolveEnv = {}
): string | null {
  const names = executableNames(platform)
  const pathEnv = env.pathEnv ?? process.env.PATH ?? ''
  const homeDir = env.homeDir ?? homedir()
  const override = env.haloPiPath ?? process.env.HALO_PI_PATH

  if (override) {
    try {
      if (existsSync(override)) return override
    } catch {
      // Fall through to the normal search.
    }
  }

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const found = findExecutableIn(dir, names)
    if (found) return found
  }

  for (const dir of env.wellKnownDirs ?? wellKnownDirs(homeDir, platform)) {
    const found = findExecutableIn(dir, names)
    if (found) return found
  }

  return null
}

/**
 * The installed pi version (e.g. "1.8.0"), or null when the binary does not
 * run. Spawning `pi --version` is the interface check the availability probe
 * reports: a file that exists but cannot execute (broken shim, wrong arch,
 * truncated download) reads as unavailable here, not at the first message.
 * `runner` is a seam for tests; production uses a plain spawnSync.
 */
export function probePiVersion(
  executable: string,
  runner: (command: string, args: string[]) => { stdout: string; status: number | null } = (command, args) => {
    const result = spawnSync(command, ['--version', ...args], {
      encoding: 'utf-8',
      timeout: 10_000,
      windowsHide: true,
    })
    return { stdout: String(result.stdout ?? ''), status: result.status }
  }
): string | null {
  try {
    const { stdout, status } = runner(executable, [])
    if (status !== 0) return null
    const match = /\d+\.\d+\.\d+/.exec(stdout)
    return match ? match[0] : null
  } catch {
    return null
  }
}
