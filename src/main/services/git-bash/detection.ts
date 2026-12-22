import { existsSync } from 'fs'
import { isAbsolute, join } from 'path'
import { app } from 'electron'

const MOCK_BASH_MARKER = 'mock-bash'

export interface GitBashDetectionResult {
  found: boolean
  path: string | null
  source: 'system' | 'app-local' | 'env-var' | null
}

export interface GitBashAvailability {
  available: boolean
  needsSetup: boolean
  mockMode: boolean
  path: string | null
  source: GitBashDetectionResult['source'] | 'mock'
  configUpdated?: boolean
}

function bundledBashPath(): string | null {
  return app.isPackaged && process.resourcesPath
    ? join(process.resourcesPath, 'git-bash', 'bin', 'bash.exe')
    : null
}

// A cancelled extraction may have left the launcher but not the shell itself.
export function hasPortableBash(root: string): boolean {
  return ['bin/bash.exe', 'usr/bin/bash.exe', 'usr/bin/sh.exe', 'usr/bin/msys-2.0.dll', 'cmd/git.exe', 'mingw64/bin/git.exe']
    .every(file => existsSync(join(root, file)))
}

function usableShell(file: string): boolean {
  if (file === bundledBashPath() || file === join(getAppLocalGitBashDir(), 'bin', 'bash.exe')) {
    return hasPortableBash(join(file, '..', '..'))
  }
  return existsSync(file)
}

// Upgrades retain the user's shell. Only fall back to the shipped copy on a clean machine.
export function detectGitBash(): GitBashDetectionResult {
  // Non-Windows platforms use system bash
  if (process.platform !== 'win32') {
    return { found: true, path: '/bin/bash', source: 'system' }
  }

  // 1. Check environment variable. Ignore Halo's mock bash fallback so it
  // cannot mask a real Git Bash installation added after the user skipped setup.
  const envPath = process.env.CLAUDE_CODE_GIT_BASH_PATH
  if (envPath && !envPath.includes(MOCK_BASH_MARKER) && usableShell(envPath)) {
    console.log('[GitBash] Found via environment variable:', envPath)
    return { found: true, path: envPath, source: 'env-var' }
  }

  // 2. Check app-local installation (managed by Halo)
  const localGitBash = join(getAppLocalGitBashDir(), 'bin', 'bash.exe')
  if (hasPortableBash(getAppLocalGitBashDir())) {
    console.log('[GitBash] Found app-local installation:', localGitBash)
    return { found: true, path: localGitBash, source: 'app-local' }
  }

  // 3. Check system installation paths
  const systemPaths = [
    join(process.env.PROGRAMFILES || '', 'Git', 'bin', 'bash.exe'),
    join(process.env['PROGRAMFILES(X86)'] || '', 'Git', 'bin', 'bash.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
  ]

  for (const p of systemPaths) {
    if (isAbsolute(p) && existsSync(p)) {
      console.log('[GitBash] Found system installation:', p)
      return { found: true, path: p, source: 'system' }
    }
  }

  // 4. Try to find git in PATH and derive bash path
  const gitFromPath = findGitInPath()
  if (gitFromPath) {
    // Git is typically at: C:\Program Files\Git\cmd\git.exe
    // Bash is at: C:\Program Files\Git\bin\bash.exe
    const bashPath = join(gitFromPath, '..', '..', 'bin', 'bash.exe')
    if (existsSync(bashPath)) {
      console.log('[GitBash] Found via PATH:', bashPath)
      return { found: true, path: bashPath, source: 'system' }
    }
  }

  const bundled = bundledBashPath()
  if (bundled && usableShell(bundled)) {
    return { found: true, path: bundled, source: 'app-local' }
  }

  console.warn('[GitBash] No existing or bundled shell found; using setup fallback')
  return { found: false, path: null, source: null }
}

/**
 * Find git.exe in PATH environment variable
 */
function findGitInPath(): string | null {
  const pathEnv = process.env.PATH || ''
  const paths = pathEnv.split(';')

  for (const p of paths) {
    if (!isAbsolute(p)) continue
    const gitExe = join(p, 'git.exe')
    if (existsSync(gitExe)) {
      return gitExe
    }
  }
  return null
}

/**
 * Resolve Git Bash availability from config plus current system state.
 *
 * A previous skip only means the user skipped setup at that time. It must not
 * block Halo from adopting a real Git Bash installation that appears later.
 */
export function resolveGitBashAvailability(config: {
  gitBash?: {
    installed?: boolean
    path?: string | null
    skipped?: boolean
  }
}, persistConfig?: (gitBash: { installed: boolean; path: string | null; skipped: boolean }) => void): GitBashAvailability {
  if (process.platform !== 'win32') {
    return { available: true, needsSetup: false, mockMode: false, path: '/bin/bash', source: 'system' }
  }

  const savedPath = config.gitBash?.installed && config.gitBash?.path ? config.gitBash.path : null
  if (savedPath) {
    if (usableShell(savedPath)) {
      return { available: true, needsSetup: false, mockMode: false, path: savedPath, source: 'app-local' }
    }

    persistConfig?.({ installed: false, path: null, skipped: false })
  }

  const detection = detectGitBash()
  if (detection.found && detection.path) {
    // The installation directory is not a user preference. In particular, a
    // second build sharing this profile must not depend on the first one's files.
    if (detection.path === bundledBashPath()) {
      return { available: true, needsSetup: false, mockMode: false, path: detection.path, source: 'app-local' }
    }
    const configUpdated = !config.gitBash?.installed || config.gitBash.path !== detection.path || !!config.gitBash.skipped
    if (configUpdated) {
      persistConfig?.({ installed: true, path: detection.path, skipped: false })
    }

    return {
      available: true,
      needsSetup: false,
      mockMode: false,
      path: detection.path,
      source: detection.source,
      configUpdated
    }
  }

  if (config.gitBash?.skipped) {
    return { available: true, needsSetup: false, mockMode: true, path: null, source: 'mock' }
  }

  return { available: false, needsSetup: true, mockMode: false, path: null, source: null }
}

/**
 * Get the path to the app-local Git Bash installation directory
 */
export function getAppLocalGitBashDir(): string {
  return join(app.getPath('userData'), 'git-bash')
}

export function isAppLocalInstallation(): boolean {
  const result = detectGitBash()
  return result.found && result.source === 'app-local'
}

/**
 * Set the Git Bash path environment variable for Claude Code SDK
 */
export function setGitBashPathEnv(path: string): void {
  process.env.CLAUDE_CODE_GIT_BASH_PATH = path
  console.log('[GitBash] Environment variable set:', path)
}
