/**
 * Unit test: services/agent/dsh/runtime — shell resolution and the child
 * environment built around it.
 *
 * The Windows half of this cannot be reached by running the runtime here, and
 * it is the half that breaks: `dsh-bash-local` spawns the bare name `bash`, so
 * a missing PATH entry turns every shell command into ENOENT on a platform the
 * developer machine never exercises.
 */

import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Changing process.platform alone does not change Node's path implementation.
// Keep filesystem operations native; simulate only shell lookup and PATH syntax.
vi.mock('path', async importOriginal => {
  const actual = await importOriginal<typeof import('path')>()
  return { ...actual, default: {
    ...actual,
    dirname: (file: string) => process.platform === 'win32' ? actual.win32.dirname(file) : actual.posix.dirname(file),
    get delimiter() { return process.platform === 'win32' ? ';' : ':' },
  } }
})

const detectGitBash = vi.fn()
vi.mock('../../../../../src/main/services/git-bash', () => ({
  detectGitBash: () => detectGitBash(),
}))

// The bundle is a build artifact: a fresh checkout, or a build that does not
// ship the engine, has none. These tests assert the launch environment only.
vi.mock('../../../../../src/main/services/agent/dsh/runtime/resolve', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveDshRuntime: () => ({ entryPath: '/stub/runtime.mjs', version: 'test' }),
}))

import { buildDshLaunchSpec } from '../../../../../src/main/services/agent/dsh/runtime/launch-spec'
import { resolveDshShell } from '../../../../../src/main/services/agent/dsh/runtime/resolve'

const realPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('resolveDshShell', () => {
  it('takes the Git Bash path and puts its directory on PATH for Windows', () => {
    setPlatform('win32')
    detectGitBash.mockReturnValue({
      found: true,
      path: 'C:\\Program Files\\Git\\bin\\bash.exe',
      source: 'system',
    })

    expect(resolveDshShell()).toEqual({
      path: 'C:\\Program Files\\Git\\bin\\bash.exe',
      pathPrepend: 'C:\\Program Files\\Git\\bin',
    })
  })

  it('leaves PATH untouched where bash is already on it', () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(resolveDshShell()).toEqual({ path: '/bin/bash', pathPrepend: null })
  })

  it('reports no shell rather than inventing a path', () => {
    setPlatform('win32')
    detectGitBash.mockReturnValue({ found: false, path: null, source: null })

    expect(resolveDshShell()).toBeNull()
  })
})

describe('buildDshLaunchSpec', () => {
  let dataDir = ''

  beforeEach(() => {
    dataDir = globalThis.__HALO_TEST_DIR__
    // Pin the interpreter: which one wins depends on the machine running the
    // suite, and this asserts the environment, not the interpreter choice.
    vi.stubEnv('HALO_DSH_NODE', '/stub/node')
  })

  function build(
    options: Partial<Parameters<typeof buildDshLaunchSpec>[0]> = {}
  ): Record<string, string> {
    return buildDshLaunchSpec({
      workDir: '/work',
      runtimeDataDir: dataDir,
      apiKey: 'k',
      ...options,
    }).env
  }

  it('prepends the shell directory so the bare name `bash` resolves', () => {
    setPlatform('win32')
    vi.stubEnv('PATH', 'C:\\Windows\\System32')
    const bash = 'C:\\Git\\bin\\bash.exe'
    detectGitBash.mockReturnValue({ found: true, path: bash, source: 'system' })

    const env = build()

    expect(env.DSH_SHELL_PATH).toBe(bash)
    expect(env.PATH).toBe('C:\\Git\\bin;C:\\Windows\\System32')
  })

  it('names the shell without reordering PATH on POSIX', () => {
    setPlatform('darwin')
    vi.stubEnv('PATH', '/opt/homebrew/bin:/usr/bin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    const env = build()

    expect(env.DSH_SHELL_PATH).toBe('/bin/bash')
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin')
  })

  it('gives the runtime the session variables it was handed, without touching PATH', () => {
    setPlatform('darwin')
    vi.stubEnv('PATH', '/usr/bin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    const env = build({ sessionEnv: { EC_BROKER_COMMAND: '["broker"]' } })

    expect(env.PATH).toBe('/usr/bin')
    expect(env.EC_BROKER_COMMAND).toBe('["broker"]')
    expect(build().EC_BROKER_COMMAND).toBeUndefined()
  })

  it('omits the shell variable when none was found, leaving the config to fall back', () => {
    setPlatform('win32')
    detectGitBash.mockReturnValue({ found: false, path: null, source: null })

    expect(build().DSH_SHELL_PATH).toBeUndefined()
  })

  it('passes only the allowlisted ambient variables to the child', () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })
    vi.stubEnv('ANTHROPIC_API_KEY', 'must-not-reach-the-model-provider')
    vi.stubEnv('LANG', 'fixture-locale')
    const env = build()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.LANG).toBe('fixture-locale')
  })

  it('routes web search through the same endpoint as the conversation', () => {
    // Search holds its own endpoint whose default is DeepSeek's API; left
    // there, it would carry Halo's encoded backend descriptor off the machine.
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    const env = build({ baseUrl: 'http://127.0.0.1:3457/v1' })

    expect(env.DEEPSEEK_BASE_URL).toBe('http://127.0.0.1:3457/v1')
    expect(env.DEEPSEEK_SEARCH_BASE_URL).toBe('http://127.0.0.1:3457/v1')
  })

  it('declares image input only for a model Halo judges vision-capable', () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(build().DSH_MODEL_CATALOG).toBeUndefined()
    // The entry carries no window: the Settings-governed one must still apply.
    expect(JSON.parse(build({ imageInputModel: 'deepseek-flash' }).DSH_MODEL_CATALOG)).toEqual([
      { id: 'deepseek-flash', inputModalities: ['text', 'image'] },
    ])
  })

  it("keeps the runtime's home inside Halo's data directory", () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(build().DSH_HOME).toBe(path.join(dataDir, 'home'))
  })

  it('names every skill folder Halo reads so the runtime sees the same skills', () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    const roots = JSON.parse(build().DSH_SKILL_DIRS)

    // Global folders come before the workspace ones, which can then override them.
    expect(roots).toContain(path.join('/work', '.agents', 'skills'))
    expect(roots).toContain(path.join('/work', '.claude', 'skills'))
    expect(roots.some((root: string) => root.endsWith(path.join('.agents', 'skills')) && !root.startsWith('/work'))).toBe(true)
    expect(roots.some((root: string) => root.endsWith(path.join('claude-config', 'skills')))).toBe(true)
    expect(roots.indexOf(path.join('/work', '.agents', 'skills'))).toBeGreaterThan(roots.findIndex((root: string) => root.endsWith(path.join('claude-config', 'skills'))))
  })

  it('carries MCP configuration in the environment, never on the command line', () => {
    // Arguments are visible to any process listing on the machine.
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    const spec = buildDshLaunchSpec({
      workDir: '/work',
      runtimeDataDir: dataDir,
      apiKey: 'k',
      mcpServers: {
        files: { transport: 'stdio', command: 'server', args: [], env: { TOKEN: 'secret' } },
      },
    })

    expect(JSON.parse(spec.env.DSH_MCP_SERVERS).files.env.TOKEN).toBe('secret')
    expect(spec.args.join(' ')).not.toContain('secret')
  })

  it('names the active model context window so compaction has a real capacity', () => {
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(build({ contextWindow: 200_000 }).DSH_CONTEXT_WINDOW).toBe('200000')
  })

  it('leaves the window unset when Halo knows nothing about the model', () => {
    // The composition falls back to the adapter default; naming a guess here
    // would cap a model that genuinely holds more.
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(build().DSH_CONTEXT_WINDOW).toBeUndefined()
  })

  it('still defines the MCP table when no server is configured', () => {
    // The composition reads the variable unconditionally; leaving it unset
    // would fail the load rather than mount nothing.
    setPlatform('darwin')
    detectGitBash.mockReturnValue({ found: true, path: '/bin/bash', source: 'system' })

    expect(build().DSH_MCP_SERVERS).toBe('{}')
  })
})
