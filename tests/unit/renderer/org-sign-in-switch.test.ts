/**
 * Switching how the person signs in: the session ends first (keeping this
 * device's authorization), and only then does the sign-in open asking for a
 * way in. A sign-out that cannot be confirmed opens nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const api = vi.hoisted(() => ({
  enterpriseIdentitySignIn: vi.fn(),
  enterpriseIdentityFocusSignIn: vi.fn(async () => ({ success: true })),
  enterpriseIdentityRetry: vi.fn(),
  enterpriseIdentityState: vi.fn(),
  enterpriseIdentitySignOutForSwitch: vi.fn(),
}))

vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/api/transport', () => ({
  isElectron: () => true, onServerUrlChange: vi.fn(), onWsAuthenticated: vi.fn(),
}))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => true }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: { getState: () => ({ setConfig: vi.fn() }) } }))

const { useOrgSignInStore } = await import('../../../src/renderer/stores/org-sign-in.store')

const base: OrgSignInState = { status: 'active', capabilities: [], boundTools: [], signingIn: false, canUnbindDevice: true }
const signedOut: OrgSignInState = { ...base, status: 'signed-out' }

describe('switching the organization sign-in method', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useOrgSignInStore.setState({ state: base, lastResult: null })
    api.enterpriseIdentitySignOutForSwitch.mockResolvedValue({ success: true, data: signedOut })
    api.enterpriseIdentitySignIn.mockResolvedValue({ success: true, data: 'succeeded' })
  })

  it('signs the session out, then opens the sign-in asking for a way in', async () => {
    const order: string[] = []
    api.enterpriseIdentitySignOutForSwitch.mockImplementation(async () => { order.push('sign-out'); return { success: true, data: signedOut } })
    api.enterpriseIdentitySignIn.mockImplementation(async () => { order.push('sign-in'); return { success: true, data: 'succeeded' } })
    expect(await useOrgSignInStore.getState().switchSignIn()).toBe('succeeded')
    expect(order).toEqual(['sign-out', 'sign-in'])
    expect(api.enterpriseIdentitySignOutForSwitch).toHaveBeenCalledWith()
    expect(api.enterpriseIdentitySignIn).toHaveBeenCalledWith({ chooseMethod: true })
    expect(useOrgSignInStore.getState().state?.status).toBe('signed-out')
  })

  it('opens nothing when the sign-out cannot be confirmed', async () => {
    api.enterpriseIdentitySignOutForSwitch.mockResolvedValue({ success: false, error: 'Organization sign-out could not be confirmed' })
    expect(await useOrgSignInStore.getState().switchSignIn()).toBe('failed')
    expect(useOrgSignInStore.getState().lastResult).toBe('sign-out-failed')
    expect(api.enterpriseIdentitySignIn).not.toHaveBeenCalled()
  })

  it('only asks for a way in when the organization is not signed in', async () => {
    useOrgSignInStore.setState({ state: signedOut })
    await useOrgSignInStore.getState().signIn({ chooseMethod: true })
    expect(api.enterpriseIdentitySignOutForSwitch).not.toHaveBeenCalled()
    expect(api.enterpriseIdentitySignIn).toHaveBeenCalledWith({ chooseMethod: true })
  })

  it('does not let another entry start the default method while sign-out is in progress', async () => {
    let finish!: () => void
    api.enterpriseIdentitySignOutForSwitch.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ success: true, data: signedOut })
    }))
    const store = useOrgSignInStore.getState()
    const switching = store.switchSignIn()
    expect(store.switchSignIn()).toBe(switching)
    const other = store.signIn()
    finish()
    await switching
    expect(await other).toBe('busy')
    expect(api.enterpriseIdentitySignOutForSwitch).toHaveBeenCalledTimes(1)
    expect(api.enterpriseIdentitySignIn.mock.calls).toEqual([[{ chooseMethod: true }]])
  })

  it('refuses a switch while a normal login is opening, without signing out or reporting its success', async () => {
    let finish!: () => void
    api.enterpriseIdentitySignIn.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ success: true, data: 'succeeded' })
    }))
    const store = useOrgSignInStore.getState()
    const original = store.signIn()
    const switchResult = store.switchSignIn()
    const notice = useOrgSignInStore.getState().lastResult
    finish()
    expect(await original).toBe('succeeded')
    expect(await switchResult).toBe('busy')
    expect(notice).toBe('busy')
    expect(api.enterpriseIdentityFocusSignIn).toHaveBeenCalledOnce()
    expect(api.enterpriseIdentitySignOutForSwitch).not.toHaveBeenCalled()
  })

  it.each(['signIn', 'retry'] as const)('retries the failed exit from %s even after signed-out was published', async action => {
    api.enterpriseIdentitySignOutForSwitch.mockResolvedValueOnce({ success: false, error: 'Could not confirm the exit' })
    const store = useOrgSignInStore.getState()
    expect(await store.switchSignIn()).toBe('failed')
    useOrgSignInStore.setState({ state: signedOut })
    expect(api.enterpriseIdentitySignIn).not.toHaveBeenCalled()
    await store[action]()
    expect(api.enterpriseIdentitySignOutForSwitch.mock.calls).toEqual([[], []])
    expect(api.enterpriseIdentitySignIn.mock.calls).toEqual([[{ chooseMethod: true }]])
  })

  it.each(['session', 'device'] as const)('does not open a chooser when retrying an explicit %s sign-out', async scope => {
    const store = useOrgSignInStore.getState()
    useOrgSignInStore.setState({ state: { ...signedOut, pendingSignOut: scope } })
    api.enterpriseIdentityRetry.mockResolvedValueOnce({ success: true, data: signedOut })
    expect(await store.signIn()).not.toBe('busy')
    expect(api.enterpriseIdentityRetry).toHaveBeenCalledOnce()
    expect(api.enterpriseIdentitySignIn).not.toHaveBeenCalled()
    expect(api.enterpriseIdentitySignOutForSwitch).not.toHaveBeenCalled()
    expect(useOrgSignInStore.getState().state?.pendingSignOut).toBeUndefined()
  })

  it('never interprets an unfinished device sign-out as an existing login window', async () => {
    api.enterpriseIdentitySignOutForSwitch.mockResolvedValueOnce({ success: true, data: 'sign-out-pending' })
    api.enterpriseIdentityState.mockResolvedValueOnce({ success: true, data: { ...signedOut, pendingSignOut: 'device' } })
    const store = useOrgSignInStore.getState()
    expect(await store.switchSignIn()).toBe('failed')
    expect(api.enterpriseIdentitySignIn).not.toHaveBeenCalled()
    expect(api.enterpriseIdentityFocusSignIn).not.toHaveBeenCalled()
    expect(useOrgSignInStore.getState().lastResult).not.toBe('busy')
  })

  it('leaves an ordinary sign-in without the option', async () => {
    await useOrgSignInStore.getState().signIn()
    expect(api.enterpriseIdentitySignIn).toHaveBeenCalledWith()
  })
})
