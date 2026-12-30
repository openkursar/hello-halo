import { randomUUID } from 'crypto'
import { app, powerMonitor } from 'electron'
import { promises as fsp } from 'fs'
import { dirname, join } from 'path'
import { pathToFileURL } from 'url'
import type { EnterpriseIdentityProvider, OrgMailbox, OrgSignInAlternative, OrgToolCredential } from '../../../shared/interfaces/enterprise-identity-provider'
import { resolveLocalizedText } from '../../../shared/types/ai-sources'
import type { OrgModelAccountView, OrgSignInRequest, OrgSignInResult, OrgSignInState } from '../../../shared/types/enterprise-identity'
import { getEnterpriseIdentityConfig, getEnterpriseMailConfig, getProductConfigPath, type EnterpriseModelAccountConfig } from '../../foundation/product-config'
import { openLoginWindow } from '../login-window'
import { displayText, EnterpriseIdentityService, iconName, OrgMailboxError, toolCredentialBindings, type OrgAccountsView, type OrgMailboxView, type ToolCredentialBinding } from './service'
import type { BrowserCookieStore } from './browser-cookies'

export interface EnterpriseIdentityHostOptions {
  credentialDir: string
  /** The built-in browser's cookies and a file outside `credentialDir` naming what was written there. */
  browserCookies?: { store: () => BrowserCookieStore; recordFile: string }
  /** Outside `credentialDir`: that the person's mailbox refused the sign-in's password, kept between runs. */
  mailboxRefusalFile?: string
  onDidChange: (state: OrgSignInState) => void
  onPrincipalChange?: () => void
  /** Main process only: what the model accounts that come with the sign-in should follow. */
  onDidChangeModelAccounts?: (state: OrgModelAccountsState) => void
}

/** The sign-in as its model accounts see it; never sent to a renderer. */
export interface OrgModelAccountsState {
  status: OrgAccountsView['status']
  /** Opaque; differs between two people signed in one after the other. */
  personKey?: string
  /** Whether each account's own capability works now, by AI source type. */
  modelReady: Record<string, boolean>
}

const UNCONFIGURED: OrgSignInState = {
  status: 'unconfigured', capabilities: [], boundTools: [], signingIn: false, canUnbindDevice: false,
}

let hostOptions: EnterpriseIdentityHostOptions | undefined
let service: EnterpriseIdentityService | undefined
let leftovers: Promise<boolean> | undefined
let stopHostListeners: (() => void) | undefined

async function clearLeftoverCredentials(dir: string): Promise<boolean> {
  try {
    await fsp.rm(dir, { recursive: true, force: true })
    return true
  } catch {
    // An existing launcher still resolves the old path even if the provider has not been loaded.
    const retired = `${dir}.${randomUUID()}.retired`
    try {
      await fsp.rename(dir, retired)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      console.error('[EnterpriseIdentity] Could not detach credentials left by the previous run')
      return false
    }
    try {
      await fsp.rm(retired, { recursive: true, force: true })
    } catch {
      console.error('[EnterpriseIdentity] Could not delete detached credentials left by the previous run')
    }
    return true
  }
}

export function initEnterpriseIdentity(options: EnterpriseIdentityHostOptions): void {
  if (!getEnterpriseIdentityConfig()) return
  hostOptions = options
  leftovers = clearLeftoverCredentials(options.credentialDir)
}

export function getToolCredentialBindings(): ToolCredentialBinding[] {
  const config = getEnterpriseIdentityConfig()
  if (!config || !hostOptions) return []
  return toolCredentialBindings(config.toolCredentials, hostOptions.credentialDir)
}

async function loadProvider(modulePath: string): Promise<EnterpriseIdentityProvider | null> {
  const file = join(dirname(getProductConfigPath()), modulePath)
  const mod = await import(pathToFileURL(file).href) as Record<string, unknown>
  const getter = Object.keys(mod).find(key => key.startsWith('get') && key.endsWith('Provider') && typeof mod[key] === 'function')
  if (!getter) {
    console.error('[EnterpriseIdentity] Provider module exports no get…Provider()')
    return null
  }
  return (mod[getter] as () => EnterpriseIdentityProvider)()
}

function directSignInAlternatives(accounts: EnterpriseModelAccountConfig[] | undefined, locale: string): OrgSignInAlternative[] {
  if (!Array.isArray(accounts)) return []
  const seen = new Set<string>()
  return accounts.flatMap(account => {
    const id = account?.aiSourceType
    const direct = account?.directSignIn
    if (typeof id !== 'string' || !id || seen.has(id) || !direct?.label) return []
    seen.add(id)
    const label = resolveLocalizedText(direct.label, locale)
    const description = direct.description ? resolveLocalizedText(direct.description, locale) : ''
    return label ? [{ id, label, ...(description ? { description } : {}) }] : []
  })
}

export function modelAccountViews(accounts: EnterpriseModelAccountConfig[] | undefined, locale: string): OrgModelAccountView[] {
  if (!Array.isArray(accounts)) return []
  const seen = new Set<string>()
  return accounts.flatMap(account => {
    const aiSourceType = account?.aiSourceType
    if (typeof aiSourceType !== 'string' || !aiSourceType || typeof account.capability !== 'string' || !account.capability || !account.label || seen.has(aiSourceType)) return []
    seen.add(aiSourceType)
    const label = resolveLocalizedText(account.label, locale)
    if (!label) return []
    const description = displayText(account.description)
    const signedOutDescription = displayText(account.signedOutDescription)
    const requirement = displayText(account.requirement)
    const directSignInLabel = displayText(account.directSignIn?.label)
    const icon = iconName(account.icon)
    return [{
      aiSourceType, label, capability: account.capability,
      ...(description ? { description } : {}),
      ...(signedOutDescription ? { signedOutDescription } : {}),
      ...(requirement ? { requirement } : {}),
      ...(directSignInLabel ? { directSignInLabel } : {}),
      ...(icon ? { icon } : {}),
    }]
  })
}

export function modelAccountsState(view: OrgAccountsView, accounts: EnterpriseModelAccountConfig[] | undefined): OrgModelAccountsState {
  const modelReady: Record<string, boolean> = {}
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (typeof account?.aiSourceType !== 'string' || typeof account.capability !== 'string') continue
    modelReady[account.aiSourceType] = view.status === 'active' && view.ready.includes(account.capability)
  }
  return { status: view.status, ...(view.personKey ? { personKey: view.personKey } : {}), modelReady }
}

function getService(): EnterpriseIdentityService | undefined {
  if (service) return service
  const config = getEnterpriseIdentityConfig()
  if (!config || !hostOptions) return undefined
  const identityCredentialDir = hostOptions.credentialDir
  const locale = app.getLocale()
  const mail = getEnterpriseMailConfig()
  const identity = new EnterpriseIdentityService({
    name: config.name ? resolveLocalizedText(config.name, locale) : undefined,
    entryLabel: config.entryLabel,
    bindings: config.toolCredentials ?? [],
    modelAccounts: modelAccountViews(config.modelAccounts, locale),
    alternatives: directSignInAlternatives(config.modelAccounts, locale),
    credentialDir: identityCredentialDir,
    loadProvider: () => loadProvider(config.provider),
    openWindow: openLoginWindow,
    ...(hostOptions.browserCookies ? { browserCookies: hostOptions.browserCookies } : {}),
    ...(mail ? { mail: {
      capability: mail.capability,
      ...(hostOptions.mailboxRefusalFile ? { refusalFile: hostOptions.mailboxRefusalFile } : {}),
      ...(mail.refusal ? { refusal: mail.refusal } : {}),
    } } : {}),
    prepareCredentials: () => {
      const cleanup = leftovers ?? clearLeftoverCredentials(identityCredentialDir)
      leftovers = undefined
      return cleanup
    },
  })
  const changes = identity.onDidChange(hostOptions.onDidChange)
  const followAccounts = hostOptions.onDidChangeModelAccounts
  const principalChanged = hostOptions.onPrincipalChange
  const accountChanges = identity.onDidChangeAccounts(view => {
    principalChanged?.()
    followAccounts?.(modelAccountsState(view, config.modelAccounts))
  })
  const resume = () => void identity.verify()
  powerMonitor.on('resume', resume)
  stopHostListeners = () => {
    changes.dispose()
    accountChanges?.dispose()
    powerMonitor.removeListener('resume', resume)
  }
  service = identity
  return service
}

/** Main-only storage identity, independent of display details and token renewal. */
export function currentOrganizationOwner(): string | undefined {
  const config = getEnterpriseIdentityConfig()
  if (!config) return 'profile'
  if (!service || service.peekState().pendingSignOut) return
  const { personKey } = service.accountsView()
  return personKey ? JSON.stringify(['principal', config.provider, personKey]) : undefined
}

export function getEnterpriseIdentityState(): OrgSignInState {
  return getService()?.getState() ?? peekEnterpriseIdentityState()
}

/**
 * The build's explanation for a mail server that does not accept the sign-in,
 * in the app's language, or undefined for Halo's generic one. Reads the
 * product configuration only.
 */
export function orgMailboxRefusalText(): { description: string; url?: string } | undefined {
  const refusal = getEnterpriseMailConfig()?.refusal
  if (!refusal) return undefined
  return { description: resolveLocalizedText(refusal.description, app.getLocale()), ...(refusal.docs ? { url: refusal.docs.url } : {}) }
}

export function peekEnterpriseIdentityState(): OrgSignInState {
  if (service) return service.peekState()
  if (!getEnterpriseIdentityConfig()) return UNCONFIGURED
  return hostOptions
    ? { ...UNCONFIGURED, status: 'loading' }
    : { ...UNCONFIGURED, status: 'unavailable', unavailableReason: 'temporary' }
}

/**
 * Applies the organization's session variables to a user session or terminal
 * environment. Reads memory only; an unsigned-in or unconfigured build adds nothing.
 * Returns what was applied, so a session can tell when it needs rebuilding.
 */
export function applyOrgSessionEnv(env: Record<string, string | undefined>): string {
  const extra = service?.sessionEnvironment() ?? {}
  const names = Object.keys(extra).sort()
  for (const name of names) env[name] = extra[name]
  return names.map(name => `${name}=${extra[name]}`).join('\n')
}

/**
 * Proof of the current sign-in for a model account that comes with it, issued
 * for the account's audience. Undefined without a ready sign-in.
 */
export async function issueModelAccountCredential(aiSourceType: string): Promise<OrgToolCredential | undefined> {
  const accounts = getEnterpriseIdentityConfig()?.modelAccounts
  const account = Array.isArray(accounts) ? accounts.find(item => item?.aiSourceType === aiSourceType) : undefined
  if (typeof account?.audience !== 'string' || typeof account.capability !== 'string') return undefined
  return getService()?.issueAccountCredential(account.audience, account.capability)
}

export { OrgMailboxError }

export type { OrgMailboxView } from './service'

/**
 * The person's organization mailbox, loading the provider and reading the
 * address first when needed; undefined when the build offers none or the
 * current sign-in carries none.
 */
export async function resolveOrgMailbox(): Promise<OrgMailboxView | undefined> {
  if (!getEnterpriseMailConfig()) return undefined
  return getService()?.resolveMailbox()
}

/** The person changed the mailbox so it takes the sign-in's password; allow one more try. */
export function retryOrgMailbox(): void {
  service?.retryMailbox()
}

/** The mail server refused the mailbox's password; it is not handed out again until the next sign-in, also after a restart. */
export function reportOrgMailboxRefused(address: string): void {
  service?.reportMailboxRefused(address)
}

/** The mailbox with its password for one connection; throws {@link OrgMailboxError} when it cannot connect. */
export function getOrgMailboxCredential(): Promise<OrgMailbox> {
  return service?.mailboxCredential() ?? Promise.reject(new OrgMailboxError('unavailable'))
}

/** After the built-in browser's data was cleared: signed-in pages get the sign-in's cookies back. Memory only when unused. */
export function restoreOrgBrowserCookies(): Promise<void> {
  return service?.restoreBrowserCookies() ?? Promise.resolve()
}

export async function retryEnterpriseIdentity(): Promise<OrgSignInState> {
  return (await getService()?.retry()) ?? peekEnterpriseIdentityState()
}

export function signInEnterpriseIdentity(options?: OrgSignInRequest): Promise<OrgSignInResult> {
  return getService()?.signIn(options) ?? Promise.resolve('failed')
}

export function focusEnterpriseIdentitySignIn(): void {
  service?.focusSignIn()
}

export async function signOutEnterpriseIdentityForSwitch(): Promise<OrgSignInState | 'busy' | 'sign-out-pending'> {
  const identity = getService()
  if (!identity) throw new Error('Organization sign-out is not available')
  return identity.signOutForSwitch()
}

export async function signOutEnterpriseIdentity(scope: 'session' | 'device'): Promise<OrgSignInState> {
  return (await getService()?.signOut(scope)) ?? peekEnterpriseIdentityState()
}

export function shutdownEnterpriseIdentity(): void {
  stopHostListeners?.()
  stopHostListeners = undefined
  service?.dispose()
  service = undefined
  hostOptions = undefined
  leftovers = undefined
}
