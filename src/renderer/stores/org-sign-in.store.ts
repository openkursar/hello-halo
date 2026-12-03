import { create } from 'zustand'
import { api } from '../api'
import { isElectron, onServerUrlChange, onWsAuthenticated } from '../api/transport'
import { orgSignInOffered } from '../api/enterprise-identity.api'
import { cancelAccountLogin, finishAccountLogin, startAccountLogin } from '../services/account-login'
import type { RpcResponse } from '../../shared/rpc/define'
import type { OrgSignInRequest, OrgSignInResult, OrgSignInState } from '../../shared/types/enterprise-identity'
import type { HaloConfig } from '../types'
import { useAppStore } from './app.store'

/** A device-code account login waiting for the person to enter its code. */
export interface OrgDeviceCode {
  userCode: string
  verificationUri?: string
}

interface OrgSignInStore {
  state: OrgSignInState | null
  readFailed: boolean
  lastResult: OrgSignInResult | 'sign-out-failed' | null
  /** Shown while the direct account sign-in chosen in the sign-in window waits for a code. */
  deviceCode: OrgDeviceCode | null
  start: () => void
  retry: () => Promise<void>
  /** Joins a sign-in already running, including the direct account sign-in chosen in its window. */
  signIn: (options?: OrgSignInRequest) => Promise<OrgSignInResult>
  signOut: (scope: 'session' | 'device') => Promise<void>
  /**
   * Ends the organization session, keeping this device's authorization, then
   * opens the sign-in with no way in started so the person picks one.
   * A failed sign-out is reported without opening the chooser.
   */
  switchSignIn: () => Promise<OrgSignInResult>
}

function unwrap<T>(res: RpcResponse<T>): T {
  if (!res.success || res.data === undefined) throw new Error(res.error || 'Request failed')
  return res.data
}

/** Signs in to a model account on its own and loads the saved account. */
async function signInDirectly(provider: string, showCode: (code: OrgDeviceCode | null) => void): Promise<OrgSignInResult> {
  let loginId: string | undefined
  try {
    const started = await startAccountLogin(provider)
    loginId = started.ok ? started.login.loginId : started.loginId
    if (!started.ok) throw new Error(started.error || 'Login did not start')
    const { login } = started
    if (!login.redirect && login.userCode) showCode({ userCode: login.userCode, verificationUri: login.verificationUri })
    const done = await finishAccountLogin(login, login.redirect ? 'window' : 'wait')
    if (!done.ok) {
      void cancelAccountLogin(provider, login.loginId)
      return done.closed ? 'cancelled' : 'failed'
    }
  } catch (error) {
    console.warn('[OrgSignIn] Direct account sign-in failed', error)
    if (loginId) void cancelAccountLogin(provider, loginId)
    return 'failed'
  } finally {
    showCode(null)
  }
  // The account is saved; a failed read is retried, never a second sign-in.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const latest = await api.getConfig({ snapshot: true })
      if (latest.success && latest.data) {
        useAppStore.getState().setConfig(latest.data as HaloConfig)
        break
      }
    } catch {
      console.warn('[OrgSignIn] Could not reload settings after direct sign-in')
    }
  }
  return { alternative: provider }
}

export const useOrgSignInStore = create<OrgSignInStore>((set, get) => {
  let stop: (() => void) | undefined
  let revision = 0
  type Intent = 'sign-in' | 'choose-method' | 'switch'
  let running: { intent: Intent; result: Promise<OrgSignInResult> } | undefined
  let directLogin = false

  const run = async (intent: Intent): Promise<OrgSignInResult> => {
    set({ lastResult: null })
    if (intent === 'switch') {
      try {
        const before = ++revision
        const state = unwrap(await api.enterpriseIdentitySignOutForSwitch())
        if (state === 'busy') {
          set({ lastResult: 'busy' })
          return 'busy'
        }
        if (state === 'sign-out-pending') {
          await read(api.enterpriseIdentityState)
          return 'failed'
        }
        if (revision === before) set({ state, readFailed: false })
      } catch {
        console.warn('[OrgSignIn] Could not confirm sign-out; method chooser not opened')
        set({ lastResult: 'sign-out-failed' })
        return 'failed'
      }
    }
    let result: OrgSignInResult
    try {
      result = unwrap(await (intent === 'sign-in' ? api.enterpriseIdentitySignIn() : api.enterpriseIdentitySignIn({ chooseMethod: true })))
    } catch (error) {
      console.warn('[OrgSignIn] Sign-in failed', error)
      result = 'failed'
    }
    if (typeof result === 'object') {
      directLogin = true
      result = await signInDirectly(result.alternative, deviceCode => set({ deviceCode }))
    }
    set({ lastResult: result })
    return result
  }

  const signIn = (intent: Intent) => {
    if (running) {
      if (running.intent === intent) return running.result
      if (!directLogin) void api.enterpriseIdentityFocusSignIn().catch(() => console.warn('[OrgSignIn] Could not focus the sign-in window'))
      set({ lastResult: 'busy' })
      return Promise.resolve<OrgSignInResult>('busy')
    }
    const result = run(intent).finally(() => { running = undefined; directLogin = false })
    running = { intent, result }
    return result
  }

  const read = async (request: () => Promise<RpcResponse<OrgSignInState>>, isCurrent = () => true) => {
    const before = ++revision
    try {
      const state = unwrap(await request())
      if (revision === before && isCurrent()) set({ state, readFailed: false })
    } catch (error) {
      console.warn('[OrgSignIn] Could not refresh organization sign-in', error)
      if (revision === before && isCurrent()) set({ readFailed: true })
    }
  }

  return {
    state: null,
    readFailed: false,
    lastResult: null,
    deviceCode: null,

    start: () => {
      if (stop || !orgSignInOffered()) return
      const unsubscribe = api.onEnterpriseIdentityChanged(next => {
        revision++
        set({ state: next, readFailed: false })
      })
      if (isElectron()) {
        stop = unsubscribe
        void read(api.enterpriseIdentityState)
        return
      }
      const stopRefresh = onWsAuthenticated(isCurrent => void read(api.enterpriseIdentityState, isCurrent))
      const stopServer = onServerUrlChange(() => {
        stop?.()
        stop = undefined
        revision++
        set({ state: null, readFailed: false, lastResult: null })
      })
      stop = () => { unsubscribe(); stopRefresh(); stopServer() }
    },

    retry: async () => {
      const { state, lastResult } = get()
      if (isElectron() && lastResult === 'sign-out-failed' && state?.pendingSignOut !== 'device') await signIn('switch')
      else await read(isElectron() ? api.enterpriseIdentityRetry : api.enterpriseIdentityState)
    },

    signIn: options => {
      const { state, lastResult } = get()
      if (lastResult === 'sign-out-failed' && state?.pendingSignOut !== 'device') return signIn('switch')
      if (state?.pendingSignOut) return get().retry().then(() => get().state?.pendingSignOut ? 'failed' : 'cancelled')
      return signIn(options?.chooseMethod ? 'choose-method' : 'sign-in')
    },

    signOut: async (scope) => {
      set({ lastResult: null })
      const before = ++revision
      const state = unwrap(await api.enterpriseIdentitySignOut({ scope }))
      if (revision === before) set({ state, readFailed: false })
    },

    switchSignIn: () => signIn('switch'),
  }
})
