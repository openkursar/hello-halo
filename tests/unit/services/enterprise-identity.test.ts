import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRequire } from 'module'
import { runInNewContext } from 'vm'
import { renderCredentialPreload } from '../../../src/main/services/cli-tools/launchers/credentials'

const faults = vi.hoisted(() => ({ replace: new Set<string>(), remove: new Set<string>() }))
vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>()
  return {
    ...fs,
    renameSync(from: string, to: string) {
      if (faults.replace.has(to)) throw new Error('rename denied')
      fs.renameSync(from, to)
    },
    rmSync(path: string, options?: Parameters<typeof fs.rmSync>[1]) {
      if (faults.remove.has(path)) throw new Error('unlink denied')
      fs.rmSync(path, options)
    },
  }
})
import {
  EnterpriseIdentityService,
  toolCredentialBindings,
  type EnterpriseToolBindingConfig,
} from '../../../src/main/services/enterprise-identity/service'
import type { EnterpriseIdentityProvider, OrgCapabilityInfo, OrgProviderSnapshot, OrgSignInOutcome, OrgToolCredential } from '../../../src/shared/interfaces/enterprise-identity-provider'
import type { LoginWindowOptions } from '../../../src/main/services/login-window'

const BINDINGS: EnterpriseToolBindingConfig[] = [
  { toolId: 'npm.gitbeaker', capability: 'intranet', audience: 'code-host', env: 'GITBEAKER_TOKEN', staticEnv: { GITBEAKER_HOST: 'https://git.example' } },
  { toolId: 'npm.mailer', capability: 'mail', audience: 'mail', env: 'MAIL_TOKEN' },
]

type ServiceOptions = ConstructorParameters<typeof EnterpriseIdentityService>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

class FakeProvider implements EnterpriseIdentityProvider {
  readonly contractVersion = 2
  current: OrgProviderSnapshot = { phase: 'settled', capabilities: {} }
  private listeners = new Set<() => void>()
  readonly terminal = deferred<OrgSignInOutcome>()
  readonly supportsDeviceUnbind = true
  readonly beginSignIn = vi.fn(async () => ({ flowId: 'flow', url: 'https://login.example/' }))
  readonly awaitSignIn = vi.fn(() => this.terminal.promise)
  readonly cancelSignIn = vi.fn(async () => {})
  readonly signOut = vi.fn(async (_scope: 'session' | 'device') => this.set({ phase: 'settled', capabilities: {} }))
  readonly verify = vi.fn(async () => {})
  readonly issueCredential = vi.fn(async (audience: string) => ({ token: `mock-${audience}`, expiresAt: Date.now() + 60_000 }))

  snapshot() { return this.current }
  capabilityCatalog(): OrgCapabilityInfo[] { return [{ id: 'intranet', label: 'Intranet' }, { id: 'mail', label: 'Mail' }] }
  onDidChange(listener: () => void) {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }
  set(snapshot: OrgProviderSnapshot) {
    this.current = snapshot
    for (const listener of this.listeners) listener()
  }
}

const active = (subject = 'principal-a', capabilities: OrgProviderSnapshot['capabilities'] = {
  intranet: { status: 'ready' }, mail: { status: 'ready' },
}): OrgProviderSnapshot => ({ phase: 'settled', subject, account: { displayName: 'Same name' }, capabilities })

let dir: string
let credentialDir: string
let provider: FakeProvider
let windowOptions: LoginWindowOptions | undefined
const services: EnterpriseIdentityService[] = []
const window = { focus: vi.fn(), close: vi.fn() }
const loadProvider = vi.fn(async () => provider)
const openWindow = vi.fn((options: LoginWindowOptions) => { windowOptions = options; return window })
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
const credentialPath = (audience: string) => join(credentialDir, `${audience}.json`)
const credential = (audience: string): OrgToolCredential => JSON.parse(readFileSync(credentialPath(audience), 'utf8'))
const require = createRequire(import.meta.url)
function launcherToken(audience: string): string | undefined {
  const binding = toolCredentialBindings(BINDINGS, credentialDir).find(binding => binding.file === credentialPath(audience))!
  const env: Record<string, string> = { [binding.env]: 'inherited' }
  runInNewContext(renderCredentialPreload(binding), { process: { env }, require, Date })
  return env[binding.env]
}
const flush = () => vi.advanceTimersByTimeAsync(0)

function newService(overrides: Partial<ServiceOptions> = {}) {
  const service = new EnterpriseIdentityService({
    name: 'Organization', bindings: BINDINGS, credentialDir, loadProvider, openWindow, log, ...overrides,
  })
  services.push(service)
  return service
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'halo-enterprise-identity-'))
  credentialDir = join(dir, 'enterprise-identity')
  provider = new FakeProvider()
  windowOptions = undefined
})

afterEach(() => {
  faults.replace.clear()
  faults.remove.clear()
  for (const service of services.splice(0)) service.dispose()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('organization sign-in projection', () => {
  it('loads on state demand and never presents a restoring provider as signed out', async () => {
    const service = newService()
    const changed = vi.fn()
    service.onDidChange(changed)
    provider.current = { phase: 'restoring', capabilities: {} }
    expect(service.peekState().status).toBe('loading')
    expect(loadProvider).not.toHaveBeenCalled()
    expect(service.getState().status).toBe('loading')
    await flush()
    expect(changed.mock.calls.map(([state]) => state.status)).toEqual(['restoring'])
    expect(service.getState()).toMatchObject({ status: 'restoring', name: 'Organization' })
    expect(vi.getTimerCount()).toBe(0)
    provider.set({ phase: 'settled', capabilities: {} })
    expect(service.getState().status).toBe('signed-out')
    provider.set(active('principal-a', { intranet: { status: 'expired' } }))
    expect(service.getState()).toMatchObject({
      status: 'active',
      account: { displayName: 'Same name' },
      capabilities: [
        { id: 'intranet', label: 'Intranet', status: 'expired' },
        { id: 'mail', label: 'Mail', status: 'missing' },
      ],
    })
    expect(service.getState()).not.toHaveProperty('subject')
    expect(loadProvider).toHaveBeenCalledTimes(1)
  })

  it.each(['state', 'sign-in'] as const)('retries a transient provider load failure on the next %s request', async retry => {
    const load = vi.fn(async () => provider).mockRejectedValueOnce(new Error('temporary'))
    const service = newService({ loadProvider: load })
    expect(service.getState().status).toBe('loading')
    await flush()
    expect(service.peekState().status).toBe('unavailable')
    expect(log.error).toHaveBeenCalledOnce()
    if (retry === 'state') service.getState()
    else void service.signIn()
    await flush()
    expect(service.peekState().status).toBe('signed-out')
    expect(load).toHaveBeenCalledTimes(2)
    expect(provider.beginSignIn).toHaveBeenCalledTimes(retry === 'sign-in' ? 1 : 0)
  })

  it('recovers a failed load and a cached provider snapshot on Retry without a provider event', async () => {
    const load = vi.fn(async () => provider).mockRejectedValueOnce(new Error('temporary load'))
    const service = newService({ loadProvider: load })
    vi.spyOn(provider, 'snapshot').mockImplementationOnce(() => { throw new Error('temporary snapshot') })
    service.getState()
    await flush()
    expect(service.peekState()).toMatchObject({ status: 'unavailable', unavailableReason: 'temporary' })
    expect(await service.retry()).toMatchObject({ status: 'unavailable', unavailableReason: 'temporary' })
    provider.current = active()
    expect(await service.retry()).toMatchObject({ status: 'active' })
    await flush()
    expect(launcherToken('code-host')).toBe('mock-code-host')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('rejects a v1 provider before calling any of its methods', async () => {
    const snapshot = vi.fn()
    const unsupported = { contractVersion: 1, snapshot } as unknown as EnterpriseIdentityProvider
    const load = vi.fn(async () => unsupported)
    const service = newService({ loadProvider: load })
    service.getState()
    await flush()
    expect(service.getState().status).toBe('unavailable')
    expect(await service.signIn()).toBe('failed')
    expect(await service.retry()).toMatchObject({ status: 'unavailable', unavailableReason: 'incompatible' })
    expect(load).toHaveBeenCalledOnce()
    expect(snapshot).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('contract'))
  })
})

describe('organization tool credentials', () => {
  it.each([
    ['missing subject', { subject: undefined }],
    ['blank subject', { subject: ' ' }],
    ['non-string subject', { subject: 42 }],
    ['illegal phase', { phase: 'unknown' }],
    ['illegal status', { capabilities: { unlisted: { status: 'pending' } } }],
    ['non-finite expiry', { capabilities: { intranet: { status: 'ready', expiresAt: Infinity } } }],
  ])('rejects %s, removes existing credentials, and discards a late issue', async (_label, invalid) => {
    const issue = deferred<OrgToolCredential>()
    provider.issueCredential.mockImplementationOnce(() => issue.promise)
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    expect(launcherToken('mail')).toBe('mock-mail')
    provider.set({ ...active(), ...invalid } as OrgProviderSnapshot)
    expect(service.peekState().status).toBe('unavailable')
    expect(service.peekState().capabilities).toEqual([])
    expect(launcherToken('mail')).toBeUndefined()
    issue.resolve({ token: 'late', expiresAt: Date.now() + 30_000 })
    await flush()
    expect(launcherToken('code-host')).toBeUndefined()
    expect(provider.issueCredential).toHaveBeenCalledTimes(2)
    expect(log.error.mock.calls).toEqual([['[EnterpriseIdentity] Provider state could not be read']])
  })

  it.each(['replace', 'remove'] as const)('withdraws just one capability when %s fails', async fault => {
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    faults[fault].add(credentialPath('code-host'))
    provider.set(active('principal-a', { intranet: { status: 'expired' }, mail: { status: 'ready' } }))
    expect(launcherToken('code-host')).toBeUndefined()
    expect(launcherToken('mail')).toBe('mock-mail')
    expect(service.peekState().credentialFailed).toBeUndefined()
    if (fault === 'remove') expect(credential('code-host')).toEqual({ token: '', expiresAt: 0 })
  })

  it('marks a single audience withdrawal failure without withdrawing a healthy audience', async () => {
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    faults.replace.add(credentialPath('code-host'))
    faults.remove.add(credentialPath('code-host'))
    const partial = active('principal-a', { intranet: { status: 'expired' }, mail: { status: 'ready' } })
    provider.set(partial)
    expect(service.peekState()).toMatchObject({ status: 'active', withdrawalPending: true })
    expect(service.peekState().credentialFailed).toBeUndefined()
    expect(service.peekState().boundTools.map(tool => tool.access)).toEqual(['maybe-still-valid', 'ready'])
    expect(launcherToken('mail')).toBe('mock-mail')
    expect(launcherToken('code-host')).toBe('mock-code-host')
    faults.replace.clear()
    await service.retry()
    expect(launcherToken('code-host')).toBeUndefined()
    expect(service.peekState().boundTools.map(tool => tool.access)).toEqual(['none', 'ready'])
    expect(service.peekState().withdrawalPending).toBeUndefined()
  })

  it('does not issue for another subject before every old slot is withdrawn', async () => {
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    faults.replace.add(credentialPath('code-host'))
    faults.remove.add(credentialPath('code-host'))
    provider.issueCredential.mockImplementation(async audience => ({ token: `new-${audience}`, expiresAt: Date.now() + 60_000 }))
    provider.set(active('principal-b'))
    await flush()
    expect(service.peekState()).toMatchObject({ status: 'unavailable', withdrawalPending: true })
    expect(service.peekState().boundTools.map(tool => tool.access)).toEqual(['maybe-still-valid', 'none'])
    expect(provider.issueCredential).toHaveBeenCalledTimes(2)
    expect(launcherToken('mail')).toBeUndefined()
    expect(launcherToken('code-host')).toBe('mock-code-host')
    faults.replace.clear()
    provider.set(active('principal-b'))
    expect(launcherToken('code-host')).toBeUndefined()
    faults.remove.clear()
    await flush()
    expect(launcherToken('code-host')).toBe('new-code-host')
    expect(launcherToken('mail')).toBe('new-mail')
  })

  it('rejects local sign-out on total withdrawal failure and clears launcher access on retry', async () => {
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    faults.replace.add(credentialPath('code-host'))
    faults.remove.add(credentialPath('code-host'))
    await expect(service.signOut('session')).rejects.toThrow('Tool credentials could not be removed')
    expect(service.peekState()).toMatchObject({ status: 'active', withdrawalPending: true })
    expect(service.peekState().credentialFailed).toBeUndefined()
    expect(provider.signOut).not.toHaveBeenCalled()
    expect(launcherToken('mail')).toBeUndefined()
    expect(launcherToken('code-host')).toBe('mock-code-host')
    faults.replace.clear()
    provider.signOut.mockRejectedValueOnce(new Error('offline'))
    await expect(service.retry()).rejects.toThrow('Organization sign-out could not be confirmed')
    expect(launcherToken('code-host')).toBeUndefined()
    expect(launcherToken('mail')).toBeUndefined()
    expect(service.peekState().status).toBe('active')
    expect(service.peekState().withdrawalPending).toBeUndefined()
    expect((await service.retry()).status).toBe('signed-out')
    expect(provider.signOut.mock.calls).toEqual([['session'], ['session']])
  })
  it('caps expiry and withdraws only the audience for the expired or missing capability', async () => {
    const service = newService()
    const expiry = Date.now() + 5_000
    provider.current = active('principal-a', { intranet: { status: 'ready', expiresAt: expiry }, mail: { status: 'ready' } })
    service.getState()
    await flush()
    expect(credential('code-host').expiresAt).toBe(expiry)
    if (process.platform !== 'win32') expect(statSync(credentialPath('code-host')).mode & 0o777).toBe(0o600)
    expect(service.getState().boundTools.every(tool => tool.access === 'ready')).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.getState().capabilities.map(item => item.status)).toEqual(['expired', 'ready'])
    expect(existsSync(credentialPath('code-host'))).toBe(false)
    expect(credential('mail').token).toBe('mock-mail')
    expect(vi.getTimerCount()).toBe(1)
    provider.set(active('principal-a', { intranet: { status: 'expired' } }))
    expect(existsSync(credentialPath('mail'))).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not resurrect a withdrawn audience when its issue resolves late', async () => {
    const issue = deferred<OrgToolCredential>()
    provider.issueCredential.mockImplementationOnce(() => issue.promise)
    const service = newService()
    provider.current = active()
    service.getState()
    await flush()
    expect(provider.issueCredential).toHaveBeenCalledWith('code-host')
    provider.set(active('principal-a', { mail: { status: 'ready' } }))
    issue.resolve({ token: 'late', expiresAt: Date.now() + 5_000 })
    await flush()
    expect(existsSync(credentialPath('code-host'))).toBe(false)
    expect(credential('mail').token).toBe('mock-mail')
  })

  it('does not overwrite subject B credentials when subject A has the same name and resolves last', async () => {
    const issueA = deferred<OrgToolCredential>()
    provider.issueCredential.mockImplementationOnce(() => issueA.promise)
    const service = newService()
    provider.current = active()
    service.getState()
    await flush()
    expect(existsSync(credentialPath('mail'))).toBe(true)
    provider.issueCredential.mockImplementation(audience => Promise.resolve({ token: `new-${audience}`, expiresAt: Date.now() + 60_000 }))
    provider.set(active('principal-b'))
    expect(existsSync(credentialPath('mail'))).toBe(false)
    await flush()
    expect(credential('code-host').token).toBe('new-code-host')
    issueA.resolve({ token: 'prior-principal', expiresAt: Date.now() + 60_000 })
    await flush()
    expect(credential('code-host').token).toBe('new-code-host')
    expect(credential('mail').token).toBe('new-mail')
  })

  it('renews healthy audiences and keeps a failed renewal usable until its own expiry', async () => {
    const service = newService()
    provider.current = active()
    service.getState()
    await flush()
    const first = credential('mail').expiresAt
    provider.issueCredential.mockImplementation(async audience => {
      if (audience === 'code-host') throw new Error('refused')
      return { token: 'refreshed', expiresAt: Date.now() + 60_000 }
    })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(credential('mail')).toMatchObject({ token: 'refreshed', expiresAt: first + 30_000 })
    expect(launcherToken('code-host')).toBe('mock-code-host')
    expect(service.getState().credentialFailed).toBeUndefined()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(launcherToken('code-host')).toBeUndefined()
    expect(service.getState().credentialFailed).toBe(true)
    expect(launcherToken('mail')).toBe('refreshed')
  })

  it.each(['provider change', 'verify', 'Retry'] as const)('bounds renewal retries and resets after %s', async trigger => {
    const snapshot = active('principal-a', { intranet: { status: 'ready' } })
    provider.current = snapshot
    const service = newService()
    service.getState()
    await flush()
    provider.issueCredential.mockRejectedValue(new Error('offline'))
    for (const [index, delay] of [30_000, 30_000, 120_000, 300_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(provider.issueCredential).toHaveBeenCalledTimes(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(provider.issueCredential).toHaveBeenCalledTimes(index + 2)
    }
    expect(service.peekState().credentialFailed).toBe(true)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(provider.issueCredential).toHaveBeenCalledTimes(5)
    provider.issueCredential.mockResolvedValueOnce({ token: 'recovered', expiresAt: Date.now() + 60_000 })
    if (trigger === 'verify') await service.verify()
    else if (trigger === 'Retry') await service.retry()
    else provider.set(snapshot)
    await flush()
    expect(provider.issueCredential).toHaveBeenCalledTimes(6)
    expect(launcherToken('code-host')).toBe('recovered')
    expect(service.peekState().credentialFailed).toBeUndefined()
  })

  it.each(['session', 'device'] as const)('retries an unconfirmed %s sign-out without reopening access', async scope => {
    provider.current = active()
    const service = newService()
    service.getState()
    await flush()
    provider.signOut.mockRejectedValueOnce(new Error('offline'))
    await expect(service.signOut(scope)).rejects.toThrow('could not be confirmed')
    provider.set(active())
    expect(launcherToken('code-host')).toBeUndefined()
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.toBeUndefined()
    expect(provider.issueCredential).toHaveBeenCalledTimes(2)
    provider.terminal.resolve('succeeded')
    await expect(service.signIn()).resolves.toBe('failed')
    expect(provider.beginSignIn).not.toHaveBeenCalled()
    await expect(service.retry()).resolves.toMatchObject({ status: 'signed-out' })
    expect(provider.signOut.mock.calls).toEqual([[scope], [scope]])
    await expect(service.signIn({ chooseMethod: true })).resolves.toBe('succeeded')
  })

  it.each(['session', 'device'] as const)('publishes an unconfirmed %s exit only while it needs a retry', async scope => {
    provider.current = active()
    const service = newService()
    const changed = vi.fn()
    service.onDidChange(changed)
    service.getState()
    await flush()
    provider.signOut.mockRejectedValueOnce(new Error('offline'))
    const first = service.signOut(scope)
    expect(service.getState()).not.toHaveProperty('pendingSignOut')
    await expect(first).rejects.toThrow('could not be confirmed')
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ pendingSignOut: scope }))
    expect(service.getState()).toMatchObject({ pendingSignOut: scope, status: 'active' })
    provider.set({ phase: 'settled', capabilities: {} })
    expect(service.getState()).toMatchObject({ pendingSignOut: scope, status: 'signed-out' })
    const confirmation = deferred<void>()
    provider.signOut.mockReturnValueOnce(confirmation.promise)
    const retry = service.retry()
    await flush()
    expect(service.getState()).not.toHaveProperty('pendingSignOut')
    expect(provider.signOut.mock.calls).toEqual([[scope], [scope]])
    confirmation.resolve()
    const result = await retry
    expect(result).toBe(service.getState())
    expect(result.status).toBe('signed-out')
    expect(result).not.toHaveProperty('pendingSignOut')
  })

  it('keeps a pending device unbind when a switch is requested with the provider offline', async () => {
    const load = vi.fn(async () => provider).mockRejectedValueOnce(new Error('offline'))
    const service = newService({ loadProvider: load })
    await expect(service.signOut('device')).rejects.toThrow('could not be confirmed')
    await expect(service.signOutForSwitch()).resolves.toBe('sign-out-pending')
    expect(provider.signOut).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledOnce()
    expect(service.getState()).toMatchObject({ status: 'unavailable', pendingSignOut: 'device' })
    await flush()
    expect(service.getState()).toMatchObject({ status: 'signed-out', pendingSignOut: 'device' })
    await expect(service.retry()).resolves.toMatchObject({ status: 'signed-out' })
    expect(provider.signOut.mock.calls).toEqual([['device']])
  })

  it.each([
    ['device', 'session'],
    ['session', 'device'],
  ] as const)('never loses device unbinding when a failed %s exit is followed by %s', async (first, next) => {
    const service = newService()
    provider.signOut.mockRejectedValueOnce(new Error('offline'))
    await expect(service.signOut(first)).rejects.toThrow('could not be confirmed')
    expect(service.getState().pendingSignOut).toBe(first)
    await expect(service.signOut(next)).resolves.toMatchObject({ status: 'signed-out' })
    expect(provider.signOut.mock.calls).toEqual([[first], ['device']])
    expect(service.getState()).not.toHaveProperty('pendingSignOut')
  })

  it('can still sign in after requesting device unbinding from a provider without it', async () => {
    Object.assign(provider, { supportsDeviceUnbind: false })
    const service = newService()
    await expect(service.signOut('device')).rejects.toThrow('not available')
    await expect(service.retry()).resolves.toMatchObject({ status: 'signed-out' })
    expect(provider.signOut).not.toHaveBeenCalled()
    provider.terminal.resolve('succeeded')
    await expect(service.signIn()).resolves.toBe('succeeded')
  })

  it('removes files before device unbinding and on quit', async () => {
    const service = newService()
    provider.current = active()
    service.getState()
    await flush()
    provider.signOut.mockImplementation(async () => {
      expect(existsSync(credentialDir)).toBe(false)
      provider.set({ phase: 'settled', capabilities: {} })
    })
    expect((await service.signOut('device')).status).toBe('signed-out')
    expect(provider.signOut).toHaveBeenCalledWith('device')
    const signedInAgain = service.signIn()
    await flush()
    provider.set(active())
    provider.terminal.resolve('succeeded')
    await signedInAgain
    await flush()
    expect(existsSync(credentialPath('mail'))).toBe(true)
    service.dispose()
    expect(existsSync(credentialDir)).toBe(false)
  })

  it('preserves CLI binding paths and fixed variables while rejecting conflicting audience ownership', () => {
    expect(toolCredentialBindings(BINDINGS, credentialDir)[0]).toEqual({
      toolId: 'npm.gitbeaker', env: 'GITBEAKER_TOKEN', file: credentialPath('code-host'),
      staticEnv: { GITBEAKER_HOST: 'https://git.example' },
    })
    expect(toolCredentialBindings([...BINDINGS, { ...BINDINGS[0], capability: 'mail' }], credentialDir))
      .toEqual(toolCredentialBindings([BINDINGS[1]], credentialDir))
  })
})

describe('organization sign-in lifetime', () => {
  it('expires while activation is pending and a new attempt can use the loaded provider', async () => {
    const loading = deferred<EnterpriseIdentityProvider>()
    const service = newService({ loadProvider: () => loading.promise, signInTimeoutMs: 1000 })
    const first = service.signIn()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await first).toBe('expired')
    const second = service.signIn()
    loading.resolve(provider)
    await flush()
    expect(second).not.toBe(first)
    expect(provider.beginSignIn).toHaveBeenCalledOnce()
    expect(openWindow).toHaveBeenCalledOnce()
  })

  it('expires a hung beginSignIn, starts fresh on retry, and only cancels the late flow', async () => {
    const late = deferred<{ flowId: string; url: string }>()
    provider.beginSignIn.mockImplementationOnce(() => late.promise)
    const service = newService({ signInTimeoutMs: 1000 })
    const first = service.signIn()
    expect(service.signIn()).toBe(first)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await first).toBe('expired')
    expect(openWindow).not.toHaveBeenCalled()
    const second = service.signIn()
    await flush()
    expect(provider.beginSignIn).toHaveBeenCalledTimes(2)
    late.resolve({ flowId: 'stale', url: 'https://login.example/' })
    await flush()
    expect(provider.cancelSignIn.mock.calls).toEqual([['stale']])
    expect(openWindow).toHaveBeenCalledOnce()
    provider.terminal.resolve('succeeded')
    expect(await second).toBe('succeeded')
  })

  it.each(['session', 'device'] as const)('cancels the attempt before %s sign-out and ignores stale provider success', async scope => {
    const service = newService()
    const result = service.signIn()
    await flush()
    expect(service.peekState().signingIn).toBe(true)
    const signOut = service.signOut(scope)
    expect(await result).toBe('cancelled')
    expect(window.close).toHaveBeenCalledOnce()
    expect(provider.cancelSignIn.mock.calls).toEqual([['flow']])
    expect((await signOut).status).toBe('signed-out')
    provider.set(active('stale'))
    provider.terminal.resolve('succeeded')
    await flush()
    expect(service.peekState().status).toBe('signed-out')
    expect(launcherToken('code-host')).toBeUndefined()
    expect(provider.issueCredential).not.toHaveBeenCalled()
  })

  it('cancels a flow ID returned after sign-out without opening its window', async () => {
    const late = deferred<{ flowId: string; url: string }>()
    provider.beginSignIn.mockImplementationOnce(() => late.promise)
    const service = newService()
    const result = service.signIn()
    await flush()
    await service.signOut('session')
    expect(await result).toBe('cancelled')
    late.resolve({ flowId: 'stale', url: 'https://login.example/' })
    await flush()
    expect(provider.cancelSignIn.mock.calls).toEqual([['stale']])
    expect(openWindow).not.toHaveBeenCalled()
    expect(provider.awaitSignIn).not.toHaveBeenCalled()
  })
  it('focuses a pending sign-in and closes only when that flow becomes terminal', async () => {
    const service = newService()
    const result = service.signIn()
    await flush()
    expect(service.getState().signingIn).toBe(true)
    provider.set(active())
    await flush()
    expect(window.close).not.toHaveBeenCalled()
    expect(service.signIn()).toBe(result)
    expect(window.focus).toHaveBeenCalledOnce()
    expect(provider.beginSignIn).toHaveBeenCalledOnce()
    provider.terminal.resolve('succeeded')
    expect(await result).toBe('succeeded')
    expect(window.close).toHaveBeenCalledOnce()
    expect(provider.cancelSignIn).not.toHaveBeenCalled()
    expect(service.getState().signingIn).toBe(false)
  })

  it.each(['cancelled', 'expired'] as const)('cancels once on %s and ignores subsequent outcomes', async outcome => {
    const service = newService()
    const result = service.signIn()
    await flush()
    windowOptions!.onEnd(outcome)
    windowOptions!.onEnd(outcome === 'expired' ? 'cancelled' : 'expired')
    provider.terminal.resolve('succeeded')
    expect(await result).toBe(outcome)
    await flush()
    expect(provider.cancelSignIn.mock.calls).toEqual([['flow']])
    expect(window.close).toHaveBeenCalledOnce()
  })

  it('offers configured alternatives, passes extra origins and returns only a known choice', async () => {
    const alternatives = [{ id: 'model-direct', label: 'Model account', description: 'Trial models' }]
    provider.beginSignIn.mockResolvedValueOnce({ flowId: 'flow', url: 'https://login.example/', origins: ['https://consent.example', 42] } as never)
    const service = newService({ alternatives })
    const result = service.signIn()
    await flush()
    expect(provider.beginSignIn).toHaveBeenCalledWith({ alternatives })
    expect(windowOptions!.origins).toEqual(['https://consent.example'])
    provider.terminal.resolve({ alternative: 'model-direct' })
    expect(await result).toEqual({ alternative: 'model-direct' })
    expect(window.close).toHaveBeenCalledOnce()
    expect(provider.cancelSignIn).not.toHaveBeenCalled()
    expect(service.getState().status).toBe('signed-out')
  })

  it.each([false, true])('shares only a matching sign-in request (chooseMethod: %s)', async chooseMethod => {
    const service = newService()
    const first = service.signIn(chooseMethod ? { chooseMethod } : undefined)
    await flush()
    expect(service.signIn({ chooseMethod })).toBe(first)
    const other = service.signIn({ chooseMethod: !chooseMethod })
    expect(window.focus).toHaveBeenCalledTimes(2)
    provider.terminal.resolve('succeeded')
    await expect(other).resolves.toBe('busy')
    await expect(first).resolves.toBe('succeeded')
    expect(openWindow).toHaveBeenCalledOnce()
    expect(provider.beginSignIn).toHaveBeenCalledOnce()
  })

  it('focuses only an existing sign-in window without activating or starting a sign-in', async () => {
    const service = newService()
    service.focusSignIn()
    expect(loadProvider).not.toHaveBeenCalled()
    const first = service.signIn()
    service.focusSignIn()
    expect(window.focus).not.toHaveBeenCalled()
    await flush()
    service.focusSignIn()
    expect(window.focus).toHaveBeenCalledOnce()
    provider.terminal.resolve('succeeded')
    await first
    service.focusSignIn()
    expect(openWindow).toHaveBeenCalledOnce()
    expect(provider.beginSignIn).toHaveBeenCalledOnce()
    expect(window.focus).toHaveBeenCalledOnce()
  })

  it('does not cancel a sign-in for a switch, even before its window opens', async () => {
    const service = newService()
    const first = service.signIn()
    await expect(service.signOutForSwitch()).resolves.toBe('busy')
    await flush()
    await expect(service.signOutForSwitch()).resolves.toBe('busy')
    expect(window.focus).toHaveBeenCalledOnce()
    expect(provider.signOut).not.toHaveBeenCalled()
    expect(provider.cancelSignIn).not.toHaveBeenCalled()
    provider.terminal.resolve('succeeded')
    await expect(first).resolves.toBe('succeeded')
    const signOut = service.signOutForSwitch()
    await expect(service.signIn()).resolves.toBe('failed')
    await expect(signOut).resolves.toMatchObject({ status: 'signed-out' })
    expect(provider.signOut.mock.calls).toEqual([['session']])
  })

  it('treats a choice that was not offered as a failed sign-in', async () => {
    const service = newService()
    const result = service.signIn()
    await flush()
    expect(provider.beginSignIn).toHaveBeenCalledWith(undefined)
    provider.terminal.resolve({ alternative: 'model-direct' })
    expect(await result).toBe('failed')
    expect(provider.cancelSignIn.mock.calls).toEqual([['flow']])
  })

  it('asks the provider for a choice of method when the person switches, beside any alternatives', async () => {
    const alternatives = [{ id: 'model-direct', label: 'Model account' }]
    const service = newService({ alternatives })
    void service.signIn({ chooseMethod: true })
    await flush()
    expect(provider.beginSignIn).toHaveBeenCalledWith({ alternatives, chooseMethod: true })
    provider.terminal.resolve('cancelled')
    await flush()
    void newService().signIn({ chooseMethod: true })
    await flush()
    expect(provider.beginSignIn).toHaveBeenLastCalledWith({ chooseMethod: true })
  })

  it('shows the way the person signed in and each capability\'s details, dropping what is invalid', async () => {
    vi.spyOn(provider, 'capabilityCatalog').mockReturnValue([
      { id: 'intranet', label: 'Intranet', icon: 'server', description: { en: 'Tickets', 'zh-CN': '工单', fr: 42 as never } },
      { id: 'mail', label: 'Mail', icon: 'Bad Icon', description: '' },
    ])
    provider.current = { ...active(), account: { username: 'member', displayName: 'Example Member' }, method: { label: '  Phone scan  ' } }
    const service = newService()
    service.getState()
    await flush()
    const state = service.getState()
    expect(state.method).toEqual({ label: 'Phone scan' })
    expect(state.account).toEqual({ username: 'member', displayName: 'Example Member' })
    expect(state).not.toHaveProperty('subject')
    expect(state.capabilities).toEqual([
      { id: 'intranet', label: 'Intranet', status: 'ready', icon: 'server', description: { en: 'Tickets', 'zh-CN': '工单' } },
      { id: 'mail', label: 'Mail', status: 'ready' },
    ])
    provider.set({ ...active(), method: { label: 7 as never } })
    expect(service.getState().method).toBeUndefined()
    await service.signOut('session')
    expect(service.getState()).toMatchObject({ status: 'signed-out', capabilities: [{ id: 'intranet', status: 'missing', icon: 'server' }, { id: 'mail', status: 'missing' }] })
    expect(service.getState().method).toBeUndefined()
  })

  it('prunes local expiry on resume before a deduplicated verification that may fail', async () => {
    let now = Date.now()
    const recheck = deferred<void>()
    provider.verify.mockImplementation(async () => { await recheck.promise; throw new Error('offline') })
    provider.current = active('principal-a', { intranet: { status: 'ready', expiresAt: now + 1000 } })
    const service = newService({ now: () => now })
    service.getState()
    await flush()
    expect(existsSync(credentialPath('code-host'))).toBe(true)
    now += 2000
    const check = service.verify()
    expect(service.verify()).toBe(check)
    expect(service.getState().capabilities[0].status).toBe('expired')
    expect(existsSync(credentialPath('code-host'))).toBe(false)
    recheck.resolve()
    await check
    expect(provider.verify).toHaveBeenCalledOnce()
    expect(provider.signOut).not.toHaveBeenCalled()
    expect(service.getState().status).toBe('active')
  })
})

describe('organization sign-in in the built-in browser', () => {
  // Cookie records are written with fs promises, which only real timers let finish.
  beforeEach(() => { vi.useRealTimers() })
  const ioFlush = async () => { for (let i = 0; i < 60; i++) await new Promise(resolve => setImmediate(resolve)) }
  function cookieStore() {
    const jar = new Map<string, string>()
    return {
      jar,
      get: vi.fn(async () => []),
      set: vi.fn(async (details: any) => { jar.set(details.name, details.value) }),
      remove: vi.fn(async (_url: string, name: string) => { jar.delete(name) }),
    }
  }

  it('writes the provider\'s cookies while signed in and removes them on sign-out', async () => {
    const store = cookieStore()
    const browserCookies = vi.fn(async () => [{ domain: '.example.com', name: 'TICKET', value: 'ticket-a', expiresAt: Date.now() + 3600_000 }])
    Object.assign(provider, { browserCookies })
    const service = newService({ browserCookies: { store: () => store, recordFile: join(dir, 'browser-cookies.json') } })
    provider.current = active()
    service.getState()
    await vi.waitFor(() => expect(store.jar.get('TICKET')).toBe('ticket-a'))
    expect(store.set).toHaveBeenCalledWith(expect.objectContaining({ httpOnly: true, domain: '.example.com' }))
    await service.signOut('session')
    await vi.waitFor(() => expect(store.jar.has('TICKET')).toBe(false))
  })

  it('costs nothing when the provider offers no browser cookies', async () => {
    const store = cookieStore()
    const service = newService({ browserCookies: { store: () => store, recordFile: join(dir, 'browser-cookies.json') } })
    provider.current = active()
    service.getState()
    await ioFlush()
    expect(store.set).not.toHaveBeenCalled()
    expect(existsSync(join(dir, 'browser-cookies.json'))).toBe(false)
  })
})

describe('organization model account credentials', () => {
  it('issues on request for a ready capability, capped at its expiry, without writing a file', async () => {
    const expiry = Date.now() + 5_000
    provider.current = active('principal-a', { intranet: { status: 'ready', expiresAt: expiry }, mail: { status: 'expired' } })
    const service = newService({ bindings: [] })
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.toEqual({ token: 'mock-model', expiresAt: expiry })
    expect(existsSync(credentialPath('model'))).toBe(false)
    await expect(service.issueAccountCredential('model', 'mail')).resolves.toBeUndefined()
    await expect(service.issueAccountCredential('bad audience', 'intranet')).resolves.toBeUndefined()
  })

  it('names the way the person signed in only when the provider gives a usable id', async () => {
    provider.current = { ...active(), method: { label: 'Phone scan', id: 'qr_scan' } }
    const service = newService({ bindings: [] })
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.toMatchObject({ token: 'mock-model', method: 'qr_scan' })
    provider.set({ ...active(), method: { label: 'Phone scan', id: 'not valid!' } })
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.not.toHaveProperty('method')
  })

  it('issues nothing while signed out, and drops an issue the sign-out overtook', async () => {
    const service = newService({ bindings: [] })
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.toBeUndefined()
    provider.set(active())
    const issue = deferred<OrgToolCredential>()
    provider.issueCredential.mockImplementationOnce(() => issue.promise)
    const pending = service.issueAccountCredential('model', 'intranet')
    await flush()
    provider.set({ phase: 'settled', capabilities: {} })
    issue.resolve({ token: 'late', expiresAt: Date.now() + 30_000 })
    await expect(pending).resolves.toBeUndefined()
  })

  it('waits for a restore to settle', async () => {
    provider.current = { phase: 'restoring', capabilities: {} }
    const service = newService({ bindings: [] })
    const pending = service.issueAccountCredential('model', 'intranet')
    await flush()
    provider.set(active())
    await expect(pending).resolves.toMatchObject({ token: 'mock-model' })
  })

  it('reports a failed issue without the credential', async () => {
    provider.current = active()
    const service = newService({ bindings: [] })
    provider.issueCredential.mockRejectedValueOnce(new Error('offline'))
    await expect(service.issueAccountCredential('model', 'intranet')).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith('[EnterpriseIdentity] Could not obtain account credential', { audience: 'model' })
  })
})

describe('the sign-in as its model accounts see it', () => {
  it('tells one person from another without naming either', async () => {
    provider.current = active('principal-a', { intranet: { status: 'ready' }, mail: { status: 'expired' } })
    const service = newService({ bindings: [] })
    const views: Array<ReturnType<typeof service.accountsView>> = []
    service.onDidChangeAccounts(view => views.push(view))
    service.getState()
    await flush()
    expect(views.at(-1)).toMatchObject({ status: 'active', ready: ['intranet'] })
    const first = views.at(-1)!.personKey
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(views)).not.toContain('principal-a')

    // Same capabilities, same display name: only the person differs.
    provider.set(active('principal-b', { intranet: { status: 'ready' }, mail: { status: 'expired' } }))
    expect(views.at(-1)!.personKey).not.toBe(first)
  })

  it('is signed out from the moment a sign-out is asked for, even when the provider never confirms it', async () => {
    provider.current = active()
    const service = newService({ bindings: [] })
    const views: Array<ReturnType<typeof service.accountsView>> = []
    service.onDidChangeAccounts(view => views.push(view))
    service.getState()
    await flush()
    expect(views.at(-1)!.status).toBe('active')

    provider.signOut.mockRejectedValueOnce(new Error('offline'))
    const signOut = service.signOut('session')
    expect(views.at(-1)).toEqual({ status: 'signed-out', ready: [] })
    await expect(signOut).rejects.toThrow('could not be confirmed')
    expect(service.peekState().status).toBe('active')
    expect(service.accountsView().status).toBe('signed-out')
  })
})

describe('the mailbox that comes with the sign-in', () => {
  const mailbox = (overrides: Record<string, unknown> = {}) => ({
    address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 3_600_000, ...overrides,
  })

  function withMailbox(read: () => unknown) {
    Object.assign(provider, { mailbox: vi.fn(async () => read()) })
    return provider as FakeProvider & { mailbox: ReturnType<typeof vi.fn> }
  }

  it('keeps only the address, shows it, and reads the password again for each connection', async () => {
    const mailboxProvider = withMailbox(() => mailbox())
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    expect(await service.resolveMailbox()).toEqual({ address: 'zhangsan@example.com', username: 'zhangsan', ready: true, refused: false })
    expect(service.getState().mailbox).toEqual({ address: 'zhangsan@example.com', status: 'ready', capability: 'mail' })
    expect(JSON.stringify(service.getState())).not.toContain('ad-secret')
    expect(mailboxProvider.mailbox).toHaveBeenCalledTimes(1)

    expect(await service.mailboxCredential()).toMatchObject({ username: 'zhangsan', password: 'ad-secret' })
    expect(await service.mailboxCredential()).toMatchObject({ password: 'ad-secret' })
    expect(mailboxProvider.mailbox).toHaveBeenCalledTimes(3)
    expect(existsSync(credentialPath('mailbox'))).toBe(false)
  })

  it('names the mail capability also when the sign-in does not include it, and none without mail', async () => {
    provider.current = active('principal-a', { intranet: { status: 'ready' } })
    const service = newService({ mail: { capability: 'mail' } })
    service.getState()
    await flush()
    expect(service.getState()).toMatchObject({ status: 'active', mailCapability: 'mail' })
    expect(service.getState().mailbox).toBeUndefined()
    expect(newService().getState().mailCapability).toBeUndefined()
  })

  it('carries the build\'s refusal explanation to the settings row, and nothing without one', async () => {
    withMailbox(() => mailbox())
    provider.current = active()
    const refusal = { description: { en: 'Enter the client password.' }, docs: { url: 'https://help.example.com/mail' } }
    const service = newService({ mail: { capability: 'mail', refusal } })
    await service.resolveMailbox()
    expect(service.getState().mailbox).toEqual({ address: 'zhangsan@example.com', status: 'ready', capability: 'mail', refusal })
  })

  it('stays listed as expired while the mail capability lapses, and leaves with the sign-in', async () => {
    withMailbox(() => mailbox())
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    await service.resolveMailbox()
    provider.set(active('principal-a', { intranet: { status: 'ready' }, mail: { status: 'expired' } }))
    expect(service.mailboxView()).toEqual({ address: 'zhangsan@example.com', username: 'zhangsan', ready: false, refused: false })
    expect(service.getState().mailbox?.status).toBe('expired')
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'expired' })

    provider.set({ phase: 'settled', capabilities: {} })
    expect(service.mailboxView()).toBeUndefined()
    expect(service.getState().mailbox).toBeUndefined()
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'unavailable' })
  })

  it('forgets the address when another person signs in', async () => {
    let address = 'zhangsan@example.com'
    withMailbox(() => mailbox({ address }))
    provider.current = active('principal-a')
    const service = newService({ mail: { capability: 'mail' } })
    await service.resolveMailbox()
    address = 'lisi@example.com'
    provider.set(active('principal-b'))
    expect(service.mailboxView()).toBeUndefined()
    expect(await service.resolveMailbox()).toEqual({ address: 'lisi@example.com', username: 'zhangsan', ready: true, refused: false })
  })

  it('refuses a mailbox whose fields are not well formed, or whose address changed underneath', async () => {
    let value: unknown = mailbox({ address: 'not an address' })
    withMailbox(() => value)
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    expect(await service.resolveMailbox()).toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith('[EnterpriseIdentity] Ignored an invalid mailbox from the provider')

    value = mailbox()
    provider.set(active())
    await flush()
    expect(service.mailboxView()).toBeUndefined()
    expect((await service.resolveMailbox())?.address).toBe('zhangsan@example.com')
    value = mailbox({ address: 'other@example.com' })
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'unavailable' })
    value = mailbox({ password: 'line\nbreak' })
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'unavailable' })
    value = mailbox({ expiresAt: Date.now() - 1 })
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'expired' })
  })

  it('offers no mailbox when the build declares none or the provider has none', async () => {
    withMailbox(() => mailbox())
    provider.current = active()
    expect(await newService().resolveMailbox()).toBeUndefined()
    const none = withMailbox(() => null)
    const service = newService({ mail: { capability: 'mail' } })
    expect(await service.resolveMailbox()).toBeUndefined()
    expect(none.mailbox).toHaveBeenCalledTimes(1)
    service.getState()
    await flush()
    expect(none.mailbox).toHaveBeenCalledTimes(1)
    // Each turn resolves the mailbox; a provider that said "none" for this person is not asked again.
    expect(await service.resolveMailbox()).toBeUndefined()
    expect(await service.resolveMailbox()).toBeUndefined()
    expect(none.mailbox).toHaveBeenCalledTimes(1)
  })

  it('does not wait on a provider whose mailbox() hangs, and asks again on the next use', async () => {
    let hang = true
    const slow = withMailbox(() => (hang ? new Promise(() => undefined) : mailbox()))
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    const first = service.resolveMailbox()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await first).toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith('[EnterpriseIdentity] Provider could not supply the mailbox')
    hang = false
    expect((await service.resolveMailbox())?.address).toBe('zhangsan@example.com')
    expect(slow.mailbox).toHaveBeenCalledTimes(2)
  })

  it('asks again on the next use after a failed read, not on every state change', async () => {
    let fail = true
    const flaky = withMailbox(() => { if (fail) throw new Error('transient'); return mailbox() })
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    expect(await service.resolveMailbox()).toBeUndefined()
    service.getState()
    await flush()
    expect(flaky.mailbox).toHaveBeenCalledTimes(1)
    fail = false
    expect(await service.resolveMailbox()).toEqual({ address: 'zhangsan@example.com', username: 'zhangsan', ready: true, refused: false })
    expect(flaky.mailbox).toHaveBeenCalledTimes(2)
  })

  it('stops handing out a password the mail server refused until the person signs in again', async () => {
    const mailboxProvider = withMailbox(() => mailbox())
    provider.current = active()
    const service = newService({ mail: { capability: 'mail' } })
    await service.resolveMailbox()
    service.reportMailboxRefused('ZhangSan@example.com')
    expect(service.getState().mailbox).toEqual({ address: 'zhangsan@example.com', status: 'refused', capability: 'mail' })
    service.retryMailbox()
    expect(service.getState().mailbox?.status).toBe('ready')
    service.reportMailboxRefused('zhangsan@example.com')
    const calls = mailboxProvider.mailbox.mock.calls.length
    await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'refused' })
    expect(mailboxProvider.mailbox).toHaveBeenCalledTimes(calls)

    const signIn = service.signIn()
    await flush()
    provider.terminal.resolve('succeeded')
    expect(await signIn).toBe('succeeded')
    expect(service.getState().mailbox?.status).toBe('ready')
    expect(await service.mailboxCredential()).toMatchObject({ password: 'ad-secret' })
  })

  describe('a refusal outlives a restart', () => {
    const refusalFile = () => join(dir, 'enterprise-identity-mailbox.json')
    const options = () => ({ mail: { capability: 'mail', refusalFile: refusalFile() } })

    async function refusedInEarlierRun(): Promise<void> {
      withMailbox(() => mailbox())
      provider.current = active()
      const earlier = newService(options())
      await earlier.resolveMailbox()
      earlier.reportMailboxRefused('zhangsan@example.com')
      await vi.waitFor(() => expect(existsSync(refusalFile())).toBe(true))
      earlier.dispose()
    }

    it('keeps the password from the mail server after a restart, storing no secret', async () => {
      await refusedInEarlierRun()
      expect(readFileSync(refusalFile(), 'utf8')).not.toMatch(/ad-secret|principal-a/)
      const mailboxProvider = withMailbox(() => mailbox())
      const service = newService(options())
      expect((await service.resolveMailbox())?.refused).toBe(true)
      expect(service.getState().mailbox?.status).toBe('refused')
      const calls = mailboxProvider.mailbox.mock.calls.length
      await expect(service.mailboxCredential()).rejects.toMatchObject({ reason: 'refused' })
      expect(mailboxProvider.mailbox).toHaveBeenCalledTimes(calls)
    })

    it('is withdrawn by "reconnect" and by an interactive sign-in', async () => {
      await refusedInEarlierRun()
      const service = newService(options())
      await service.resolveMailbox()
      service.retryMailbox()
      await vi.waitFor(() => expect(existsSync(refusalFile())).toBe(false))
      expect(service.getState().mailbox?.status).toBe('ready')

      service.reportMailboxRefused('zhangsan@example.com')
      await vi.waitFor(() => expect(existsSync(refusalFile())).toBe(true))
      const signIn = service.signIn()
      await flush()
      provider.terminal.resolve('succeeded')
      expect(await signIn).toBe('succeeded')
      await vi.waitFor(() => expect(existsSync(refusalFile())).toBe(false))
    })

    it('does not follow another person', async () => {
      await refusedInEarlierRun()
      provider.current = active('principal-b')
      const service = newService(options())
      expect((await service.resolveMailbox())?.refused).toBe(false)
      await vi.waitFor(() => expect(existsSync(refusalFile())).toBe(false))
    })
  })
})
