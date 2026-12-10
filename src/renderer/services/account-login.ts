/**
 * One AI account login, in the order every screen runs it: start, then finish
 * in Halo's login window or with a code pasted by hand (redirect logins), or
 * by waiting while the person completes it elsewhere (device-code and
 * loopback logins). The main process owns the login; screens keep only what
 * they show.
 */

import { api } from '../api'

export interface AccountLogin {
  provider: string
  loginId: string
  loginUrl: string
  state: string
  /** Device-code logins: the code to enter at `verificationUri`. */
  userCode?: string
  verificationUri?: string
  /** Finished in Halo's login window, or by pasting the code shown after signing in. */
  redirect: boolean
}

export type AccountLoginStarted =
  | { ok: true; login: AccountLogin }
  /** `loginId` is set when the main process opened a login that must still be released. */
  | { ok: false; loginId?: string; error?: string }

export type AccountLoginFinish = 'window' | 'wait' | { code: string }

export type AccountLoginOutcome = { ok: true } | { ok: false; closed: boolean; error?: string }

const CLOSED_BY_USER = new Set(['Login window closed', 'Login cancelled'])

export async function startAccountLogin(provider: string): Promise<AccountLoginStarted> {
  const result = await api.authStartLogin(provider)
  const loginId = result.data?.loginId
  if (!result.success || !result.data || !loginId) return { ok: false, loginId, error: result.error }
  const { loginUrl, state, userCode, verificationUri, redirectUri } = result.data
  return { ok: true, login: { provider, loginId, loginUrl, state, userCode, verificationUri, redirect: !!(redirectUri && loginUrl) } }
}

export async function finishAccountLogin(login: AccountLogin, how: AccountLoginFinish): Promise<AccountLoginOutcome> {
  const result = how === 'window'
    ? await api.authOpenLoginWindow(login.provider, login.loginId)
    : await api.authCompleteLogin(login.provider, how === 'wait' ? login.state : how.code, login.loginId)
  if (result.success) return { ok: true }
  return { ok: false, closed: CLOSED_BY_USER.has(result.error ?? ''), error: result.error }
}

/** Releases a login that will not finish; answers why it could not, or null once it is gone. */
export async function cancelAccountLogin(provider: string, loginId: string): Promise<{ error?: string } | null> {
  try {
    const result = await api.authCancelLogin(provider, loginId)
    if (result.success) return null
    // The error text may echo authorization details; the log names only the provider.
    console.warn(`[AccountLogin] Could not cancel login for ${provider}`)
    return { error: result.error }
  } catch {
    console.warn(`[AccountLogin] Could not cancel login for ${provider}`)
    return {}
  }
}
