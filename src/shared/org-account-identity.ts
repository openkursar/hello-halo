/**
 * Who is signed in to the organization, put together from what the sign-in
 * reports and from the model account that comes with it. One reading for the
 * settings card and for what the model is told. Renderer-safe: no Node or
 * Electron.
 */
import type { AISource } from './types/ai-sources'
import type { OrgSignInState } from './types/enterprise-identity'

export type OrgAccountRef = Pick<AISource, 'signedInWith' | 'accessToken' | 'user'>

/** The organization's model account signed in through the account's own login, which holds its own token. */
export function orgAccountSignedInDirectly(account: Pick<AISource, 'signedInWith' | 'accessToken'> | undefined): boolean {
  return account?.signedInWith === 'direct' && !!account.accessToken
}

function reported(state: OrgSignInState | null, accounts: readonly OrgAccountRef[]): { login?: string; name?: string } {
  const account = state?.account
  const direct = state?.status !== 'active' ? accounts.find(orgAccountSignedInDirectly)?.user : undefined
  const login = account?.username?.trim() || direct?.uid?.trim()
  let name = account?.displayName?.trim() || direct?.name?.trim()
  // Only an account issued for the same reported login can supply a missing display name.
  if (account && login && (!name || name === login)) {
    name = accounts.find(source => !source.signedInWith && source.user?.uid === login)?.user?.name?.trim() || name
  }
  return { login, name }
}

function startsWithLogin(name: string, login: string): boolean {
  return name.startsWith(`${login}(`) || name.startsWith(`${login}（`)
}

/** `login(name)`, or whichever of the two is known. */
export function orgAccountLabel(state: OrgSignInState | null, accounts: readonly OrgAccountRef[]): string | undefined {
  const { login, name } = reported(state, accounts)
  if (!login || !name || login === name || startsWithLogin(name, login)) return name || login
  return `${login}(${name})`
}

export interface OrgUserIdentity {
  userId?: string
  userName?: string
}

/**
 * The signed-in person as the model is told: the login and the name apart.
 * The login is what the sign-in reports, or the account signed in on its own.
 * A stored account never supplies it for a sign-in that reports only a name: a
 * name does not say whose the account is, and a stale one would name someone else.
 */
export function orgUserIdentity(state: OrgSignInState | null, accounts: readonly OrgAccountRef[]): OrgUserIdentity {
  const { login, name } = reported(state, accounts)
  const userName = login && name && startsWithLogin(name, login) && /[)）]$/.test(name) ? name.slice(login.length + 1, -1).trim() : name
  return {
    ...(login ? { userId: login } : {}),
    ...(userName && userName !== login ? { userName } : {}),
  }
}
