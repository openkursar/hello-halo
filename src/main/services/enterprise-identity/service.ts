import { createHash } from 'crypto'
import { rmdirSync } from 'fs'
import {
  ENTERPRISE_IDENTITY_CONTRACT_VERSION,
  type EnterpriseIdentityProvider,
  type OrgMailbox,
  type OrgProviderSnapshot,
  type OrgSignInAlternative,
  type OrgToolCredential,
} from '../../../shared/interfaces/enterprise-identity-provider'
import type { OrganizationSignInProof } from '../../../shared/interfaces/ai-source-provider'
import type { OrgCapabilityView, OrgMailboxRefusalHelp, OrgModelAccountView, OrgSignInRequest, OrgSignInResult, OrgSignInState } from '../../../shared/types/enterprise-identity'
import { Emitter, type IDisposable } from '../../platform/event'
import type { LoginWindow, LoginWindowOptions } from '../login-window'
import { credentialFileOf, withdrawCredential, writeCredential } from './credential-slot'
import { OrgBrowserCookies, type BrowserCookieStore } from './browser-cookies'
import { MailboxRefusalRecord } from './mailbox-refusal'

export interface EnterpriseToolBindingConfig {
  toolId: string
  capability: string
  audience: string
  env: string
  staticEnv?: Record<string, string>
}

export interface ToolCredentialBinding {
  toolId: string
  env: string
  file: string
  staticEnv?: Record<string, string>
}

export interface EnterpriseIdentityServiceOptions {
  name?: string
  entryLabel?: OrgSignInState['entryLabel']
  bindings: EnterpriseToolBindingConfig[]
  modelAccounts?: OrgModelAccountView[]
  /** Sign-ins offered instead of the organization's, such as a model account people can sign in to directly. */
  alternatives?: OrgSignInAlternative[]
  credentialDir: string
  loadProvider: () => Promise<EnterpriseIdentityProvider | null>
  openWindow: (options: LoginWindowOptions) => LoginWindow
  prepareCredentials?: () => Promise<boolean>
  /** Where the provider's browser cookies go, and where their names are recorded between runs. */
  browserCookies?: { store: () => BrowserCookieStore; recordFile: string }
  /**
   * The build offers the person's mailbox under this capability. `refusalFile`
   * keeps a refusal of the sign-in's password between runs (see mailbox-refusal.ts).
   */
  mail?: { capability: string; refusalFile?: string; refusal?: OrgMailboxRefusalHelp }
  now?: () => number
  signInTimeoutMs?: number
  refreshMarginMs?: number
  log?: Pick<Console, 'error' | 'warn' | 'info'>
}

const AUDIENCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_TIMER_MS = 2 ** 31 - 1
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const ISSUE_RETRY_MS = [30_000, 120_000, 300_000]
const RESTORE_WAIT_MS = 10_000
/** `mailbox()` answers from memory; one that hangs must not hold up every turn waiting for it. */
const MAILBOX_READ_TIMEOUT_MS = 5_000

type SignOutScope = Parameters<EnterpriseIdentityProvider['signOut']>[0]

export function usableBindings(bindings: EnterpriseToolBindingConfig[] | undefined): EnterpriseToolBindingConfig[] {
  const candidates = (bindings ?? []).filter(binding =>
    binding && typeof binding.toolId === 'string' && binding.toolId !== '' &&
    typeof binding.capability === 'string' && binding.capability !== '' &&
    typeof binding.audience === 'string' && AUDIENCE.test(binding.audience) &&
    typeof binding.env === 'string' && binding.env !== '')
  const capabilities = new Map<string, Set<string>>()
  for (const binding of candidates) {
    const key = binding.audience.toLowerCase()
    const uses = capabilities.get(key) ?? new Set<string>()
    uses.add(`${binding.audience}:${binding.capability}`)
    capabilities.set(key, uses)
  }
  return candidates.filter(binding => capabilities.get(binding.audience.toLowerCase())?.size === 1)
}

export function toolCredentialBindings(
  bindings: EnterpriseToolBindingConfig[] | undefined,
  credentialDir: string,
): ToolCredentialBinding[] {
  return usableBindings(bindings).map(binding => ({
    toolId: binding.toolId,
    env: binding.env,
    file: credentialFileOf(credentialDir, binding.audience),
    ...(binding.staticEnv ? { staticEnv: binding.staticEnv } : {}),
  }))
}

const MAX_DISPLAY_TEXT = 200

/** A display text given as a string or a locale map; anything else is dropped. */
export function displayText(value: unknown): string | Record<string, string> | undefined {
  const usable = (text: unknown): text is string => typeof text === 'string' && !!text.trim() && text.length <= MAX_DISPLAY_TEXT
  if (usable(value)) return value.trim()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value).filter(([, text]) => usable(text)) as [string, string][]
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function iconName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value) ? value : undefined
}

function validMethodId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : undefined
}

function isProviderSnapshot(snapshot: unknown): snapshot is OrgProviderSnapshot {
  if (!snapshot || typeof snapshot !== 'object') return false
  const { phase, subject, capabilities, account } = snapshot as Partial<OrgProviderSnapshot>
  if (phase !== 'restoring' && phase !== 'settled') return false
  if (subject !== undefined && (typeof subject !== 'string' || !subject.trim())) return false
  if (account !== undefined && (typeof account?.displayName !== 'string')) return false
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return false
  const states = Object.values(capabilities)
  if (phase === 'settled' && states.length > 0 && subject === undefined) return false
  return states.every(state => state && (state.status === 'ready' || state.status === 'expired') &&
    (state.expiresAt === undefined || Number.isFinite(state.expiresAt)))
}

/**
 * The sign-in as the accounts that come with it see it. Main process only:
 * `personKey` tells one signed-in person from another and never leaves it.
 */
export interface OrgAccountsView {
  /**
   * 'signed-out' from the moment a sign-out is asked for, whether or not the
   * provider confirms it; 'unsettled' while loading, restoring or unavailable.
   */
  status: 'active' | 'signed-out' | 'unsettled'
  personKey?: string
  /** Capabilities that work now. */
  ready: string[]
}

interface AudienceState {
  capability: string
  generation: number
  limit?: number
  expiresAt?: number
  refreshAt?: number
  pending: boolean
  issueFailures: number
  issueFailed?: boolean
  withdrawalFailed?: boolean
}

interface SignInAttempt {
  chooseMethod: boolean
  result: Promise<OrgSignInResult>
  resolve: (result: OrgSignInResult) => void
  timeout: ReturnType<typeof setTimeout>
  flowId?: string
  window?: LoginWindow
}

export class EnterpriseIdentityService {
  private readonly bindings: EnterpriseToolBindingConfig[]
  private readonly audiences = new Map<string, AudienceState>()
  private readonly now: () => number
  private readonly log: Pick<Console, 'error' | 'warn' | 'info'>
  private readonly changes = new Emitter<OrgSignInState>()
  private readonly accountChanges = new Emitter<OrgAccountsView>()
  private readonly cookies?: OrgBrowserCookies
  readonly onDidChange = this.changes.event
  readonly onDidChangeAccounts = this.accountChanges.event
  private accounts = ''
  private state: OrgSignInState
  private providerLoad?: Promise<void>
  private providerIncompatible = false
  private provider?: EnterpriseIdentityProvider
  private preparation?: Promise<boolean>
  private credentialsReady: boolean
  private preparationFailed = false
  private providerChanges?: IDisposable
  private verification?: Promise<void>
  private signOutTask?: Promise<OrgSignInState>
  private signOutScope?: SignOutScope
  private pendingSignOut?: SignOutScope
  private retryTask?: Promise<OrgSignInState>
  private attempt?: SignInAttempt
  private timer?: ReturnType<typeof setTimeout>
  private subject?: string
  private methodId?: string
  /** Only the address and sign-in name are kept; the password is read again for each connection. */
  private mailbox?: { key: string; address: string; username: string }
  private mailboxKey?: string
  private mailboxReady = false
  private mailboxLoad?: { key: string; task: Promise<void> }
  private mailboxSettledKey?: string
  /** The last read for that key found no usable mailbox, which a provider change does not alter. */
  private mailboxAbsent = false
  /** The provider answered "no mailbox" for that key; asked again only when the person or capability changes. */
  private mailboxDeclined = false
  /** The mail server refused this person's sign-in password; not offered again until they sign in again. */
  private mailboxRefusedKey?: string
  private readonly mailboxRefusals?: MailboxRefusalRecord
  /** Moves when a refusal is withdrawn, so a record read before that does not bring it back. */
  private mailboxRefusalEpoch = 0
  private issuanceBlocked = false
  private signedOutLocally = false
  private disposed = false

  constructor(private readonly options: EnterpriseIdentityServiceOptions) {
    this.bindings = usableBindings(options.bindings)
    this.credentialsReady = !options.prepareCredentials
    this.now = options.now ?? Date.now
    this.log = options.log ?? console
    if (this.bindings.length !== options.bindings.length) {
      this.log.warn('[EnterpriseIdentity] Ignored invalid or conflicting credential bindings', { count: options.bindings.length - this.bindings.length })
    }
    for (const { audience, capability } of this.bindings) {
      this.audiences.set(audience, { capability, generation: 0, pending: false, issueFailures: 0 })
    }
    this.state = this.baseState('loading')
    if (options.browserCookies) {
      this.cookies = new OrgBrowserCookies({
        ...options.browserCookies,
        now: this.now,
        log: this.log,
        ...(options.refreshMarginMs !== undefined ? { refreshMarginMs: options.refreshMarginMs } : {}),
      })
    }
    if (options.mail?.refusalFile) this.mailboxRefusals = new MailboxRefusalRecord(options.mail.refusalFile, this.log)
  }

  getState(): OrgSignInState {
    void this.prepareCredentials()
    void this.activate()
    return this.state
  }

  peekState(): OrgSignInState {
    return this.state
  }

  accountsView(): OrgAccountsView {
    const state = this.state
    if (this.issuanceBlocked || this.signedOutLocally || state.status === 'signed-out') return { status: 'signed-out', ready: [] }
    if (state.status !== 'active' || this.subject === undefined) return { status: 'unsettled', ready: [] }
    return {
      status: 'active',
      personKey: createHash('sha256').update(this.subject).digest('hex').slice(0, 16),
      ready: state.capabilities.filter(capability => capability.status === 'ready').map(capability => capability.id).sort(),
    }
  }

  private notifyAccounts(): void {
    if (this.disposed) return
    const view = this.accountsView()
    const key = JSON.stringify(view)
    if (key === this.accounts) return
    this.accounts = key
    this.accountChanges.fire(view)
  }

  /** The provider's session variables while something works now; never loads or checks anything. */
  sessionEnvironment(): Record<string, string> {
    const state = this.state
    if (!this.provider || this.signedOutLocally || state.status !== 'active' || state.withdrawalPending) return {}
    if (!state.capabilities.some(capability => capability.status === 'ready')) return {}
    let raw: unknown
    try {
      raw = this.provider.sessionEnvironment?.()
    } catch (error) {
      this.log.error('[EnterpriseIdentity] Session environment unavailable', { message: error instanceof Error ? error.message : String(error) })
      return {}
    }
    return sanitizeSessionEnvironment(raw)
  }

  /**
   * A credential for a model account's audience, issued on request and never
   * written to disk. Undefined unless the sign-in is active with the
   * capability ready; a restore in progress is waited for briefly.
   */
  async issueAccountCredential(audience: string, capability: string): Promise<OrganizationSignInProof | undefined> {
    if (!AUDIENCE.test(audience) || this.disposed) return undefined
    await this.activate()
    if (this.state.status === 'restoring') await this.leaveRestoring(RESTORE_WAIT_MS)
    const provider = this.provider
    const limit = () => {
      if (this.disposed || this.signedOutLocally || this.issuanceBlocked || this.signOutTask || this.state.status !== 'active') return undefined
      const ready = this.state.capabilities.find(item => item.id === capability && item.status === 'ready')
      return ready ? ready.expiresAt ?? Infinity : undefined
    }
    const before = limit()
    if (!provider || before === undefined) return undefined
    const subject = this.subject
    const method = this.methodId
    let credential: OrgToolCredential
    try {
      credential = await provider.issueCredential(audience)
    } catch {
      this.log.warn('[EnterpriseIdentity] Could not obtain account credential', { audience })
      return undefined
    }
    const after = limit()
    if (after === undefined || this.subject !== subject) return undefined
    const expiresAt = Math.min(after, credential?.expiresAt)
    if (typeof credential?.token !== 'string' || !credential.token || !Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      this.log.warn('[EnterpriseIdentity] Provider returned an invalid account credential', { audience })
      return undefined
    }
    return { token: credential.token, expiresAt, ...(method ? { method } : {}) }
  }

  private leaveRestoring(timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
      let listener: IDisposable | undefined
      const done = () => {
        clearTimeout(timer)
        listener?.dispose()
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      listener = this.onDidChange(state => { if (state.status !== 'restoring') done() })
    })
  }

  /** The person's mailbox address, its sign-in name, and whether it can connect now; never the password. */
  mailboxView(): OrgMailboxView | undefined {
    const mailbox = this.mailbox
    if (!mailbox || mailbox.key !== this.mailboxKey) return undefined
    return { address: mailbox.address, username: mailbox.username, ready: this.mailboxReady, refused: this.mailboxRefusedKey === mailbox.key }
  }

  /**
   * The mail server refused the password: the mailbox asks for its own client
   * password. Retrying would only add failed logins to the person's domain
   * account, so the password is not handed out again until they sign in again.
   */
  reportMailboxRefused(address: string): void {
    const view = this.mailboxView()
    if (!view || !sameAddress(view.address, address) || view.refused) return
    const key = this.mailboxKey!
    this.mailboxRefusedKey = key
    this.log.warn('[EnterpriseIdentity] The mail server refused the sign-in password; the mailbox stays unused until the next sign-in')
    void this.mailboxRefusals?.remember(key, view.address)
    this.reconcile()
  }

  /** The person says the mailbox now takes the sign-in's password; hand it out again for one more try. */
  retryMailbox(): void {
    if (this.mailboxRefusedKey === undefined) return
    this.withdrawMailboxRefusal()
    this.reconcile()
  }

  private withdrawMailboxRefusal(): void {
    this.mailboxRefusedKey = undefined
    this.mailboxRefusalEpoch += 1
    void this.mailboxRefusals?.forget()
  }

  /** Like {@link mailboxView}, after loading the provider and the address when the build offers a mailbox. */
  async resolveMailbox(): Promise<OrgMailboxView | undefined> {
    if (!this.options.mail || this.disposed) return undefined
    const settledBefore = this.mailboxSettledKey
    void this.prepareCredentials()
    await this.activate()
    // A read that failed before this call is tried again, not on every state change; a provider that said "none" is not asked again for this person.
    if (!this.mailbox && !this.mailboxDeclined && this.mailboxReady && this.mailboxKey !== undefined && settledBefore === this.mailboxKey && this.mailboxSettledKey === this.mailboxKey) {
      this.mailboxSettledKey = undefined
      this.reconcile()
    }
    await this.mailboxLoad?.task
    return this.mailboxView()
  }

  /** The mailbox with its password for one connection. Never retained here. */
  async mailboxCredential(): Promise<OrgMailbox> {
    const view = this.mailboxView()
    const provider = this.provider
    if (!view || !provider?.mailbox) throw new OrgMailboxError('unavailable')
    if (!view.ready) throw new OrgMailboxError('expired')
    if (view.refused) throw new OrgMailboxError('refused')
    let value: unknown
    try {
      value = await readMailbox(provider)
    } catch {
      this.log.warn('[EnterpriseIdentity] Provider could not supply the mailbox credential')
      throw new OrgMailboxError('expired')
    }
    const mailbox = usableMailbox(value)
    const current = this.mailboxView()
    if (!mailbox || !current?.ready || !sameAddress(mailbox.address, view.address) || !sameAddress(current.address, view.address)) {
      throw new OrgMailboxError('unavailable')
    }
    if (mailbox.expiresAt <= this.now()) throw new OrgMailboxError('expired')
    return mailbox
  }

  /** The built-in browser's data was cleared; the sign-in's page cookies are written again. */
  restoreBrowserCookies(): Promise<void> {
    return this.cookies?.restore() ?? Promise.resolve()
  }

  retry(): Promise<OrgSignInState> {
    return this.retryTask ??= Promise.resolve().then(async () => {
      if (this.disposed) return this.state
      if (this.signOutTask) return this.signOutTask
      if (this.pendingSignOut) return this.signOut(this.pendingSignOut)
      await this.prepareCredentials()
      if (this.disposed || this.signOutTask) return this.state
      if (this.provider) this.reconcile(true)
      else await this.activate()
      return this.state
    }).finally(() => { this.retryTask = undefined })
  }

  private activate(): Promise<void> {
    if (this.disposed || this.provider || this.providerIncompatible) return Promise.resolve()
    return this.providerLoad ??= Promise.resolve().then(async () => {
      const provider = await this.options.loadProvider()
      if (this.disposed) return
      if (!provider || provider.contractVersion !== ENTERPRISE_IDENTITY_CONTRACT_VERSION) {
        this.providerIncompatible = true
        this.providerUnavailable(`Incompatible provider contract; expected version ${ENTERPRISE_IDENTITY_CONTRACT_VERSION}`, 'incompatible')
        return
      }
      this.providerChanges = provider.onDidChange(() => this.reconcile(true))
      this.provider = provider
      this.reconcile()
    }).catch(() => this.providerUnavailable('Provider activation failed')).finally(() => {
      this.providerLoad = undefined
    })
  }

  private prepareCredentials(): Promise<boolean> {
    if (this.credentialsReady || !this.options.prepareCredentials) return Promise.resolve(true)
    return this.preparation ??= this.options.prepareCredentials().catch(() => {
      this.log.error('[EnterpriseIdentity] Startup credential cleanup failed')
      return false
    }).then(ready => {
      this.credentialsReady = ready
      this.preparationFailed = !ready
      if (this.provider) this.reconcile()
      else this.publish(this.baseState(this.state.status, this.state.unavailableReason))
      return ready
    }).finally(() => {
      this.preparation = undefined
    })
  }

  verify(): Promise<void> {
    this.reconcile(!this.verification)
    const provider = this.provider
    if (!provider?.verify || this.signOutTask || this.disposed) return Promise.resolve()
    return this.verification ??= Promise.resolve().then(() => provider.verify?.()).catch(() => {
      this.log.warn('[EnterpriseIdentity] Resume verification failed; retaining provider state')
    }).finally(() => {
      this.verification = undefined
      this.reconcile()
    })
  }

  focusSignIn(): void {
    this.attempt?.window?.focus()
  }

  signIn(options: OrgSignInRequest = {}): Promise<OrgSignInResult> {
    if (this.signOutTask || this.pendingSignOut) {
      this.log.warn('[EnterpriseIdentity] Did not start sign-in before sign-out was confirmed', { scope: this.pendingSignOut ?? this.signOutScope })
      return Promise.resolve('failed')
    }
    const chooseMethod = options.chooseMethod === true
    if (this.attempt) {
      this.focusSignIn()
      if (this.attempt.chooseMethod === chooseMethod) return this.attempt.result
      this.log.warn('[EnterpriseIdentity] Sign-in is busy with a different request', { chooseMethod })
      return Promise.resolve('busy')
    }
    if (this.disposed) return Promise.resolve('failed')
    let resolve!: SignInAttempt['resolve']
    const promise = new Promise<OrgSignInResult>(settle => { resolve = settle })
    const attempt: SignInAttempt = {
      chooseMethod, result: promise, resolve,
      timeout: setTimeout(() => this.finishSignIn(attempt, 'expired', this.provider), this.options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS),
    }
    attempt.timeout.unref?.()
    this.attempt = attempt
    void this.runSignIn(attempt)
    return promise
  }

  private async runSignIn(attempt: SignInAttempt): Promise<void> {
    void this.prepareCredentials()
    await this.activate()
    if (this.attempt !== attempt) return
    const provider = this.provider
    if (!provider) {
      this.finishSignIn(attempt, 'failed')
      return
    }
    try {
      const alternatives = this.options.alternatives ?? []
      const options = { ...(alternatives.length ? { alternatives } : {}), ...(attempt.chooseMethod ? { chooseMethod: true } : {}) }
      const { flowId, url, origins } = await provider.beginSignIn(Object.keys(options).length ? options : undefined)
      if (typeof flowId !== 'string' || !flowId) throw new Error('Missing sign-in flow ID')
      attempt.flowId = flowId
      if (this.attempt !== attempt) {
        this.cancelSignIn(provider, flowId)
        return
      }
      attempt.window = this.options.openWindow({
        url,
        origins: Array.isArray(origins) ? origins.filter(origin => typeof origin === 'string') : undefined,
        title: this.options.name,
        onEnd: outcome => this.finishSignIn(attempt, outcome, provider),
      })
      this.reconcile()
      const outcome = await provider.awaitSignIn(flowId)
      if (typeof outcome === 'object' && outcome !== null) {
        const chosen = alternatives.find(alternative => alternative.id === outcome.alternative)
        if (!chosen) throw new Error('Unknown sign-in alternative')
        this.finishSignIn(attempt, { alternative: chosen.id })
        return
      }
      switch (outcome) {
        case 'succeeded':
        case 'failed':
        case 'cancelled':
        case 'expired':
          this.finishSignIn(attempt, outcome)
          break
        default:
          throw new Error('Unknown sign-in outcome')
      }
    } catch {
      if (this.attempt !== attempt) return
      this.log.error('[EnterpriseIdentity] Sign-in could not proceed')
      this.finishSignIn(attempt, 'failed', provider)
    }
  }

  private finishSignIn(attempt: SignInAttempt, result: OrgSignInResult, cancelWith?: EnterpriseIdentityProvider): void {
    if (this.attempt !== attempt) return
    this.attempt = undefined
    clearTimeout(attempt.timeout)
    attempt.window?.close()
    if (cancelWith && attempt.flowId) this.cancelSignIn(cancelWith, attempt.flowId)
    if (result === 'succeeded') {
      this.issuanceBlocked = false
      this.signedOutLocally = false
      this.withdrawMailboxRefusal()
    }
    if (this.provider) this.reconcile(result === 'succeeded')
    else this.publish(this.baseState(this.state.status, this.state.unavailableReason))
    attempt.resolve(result)
    this.log.info('[EnterpriseIdentity] Sign-in ended', { outcome: result })
  }

  private cancelSignIn(provider: EnterpriseIdentityProvider, flowId: string): void {
    try {
      void provider.cancelSignIn(flowId).catch(() => {
        this.log.warn('[EnterpriseIdentity] Provider did not confirm sign-in cancellation')
      })
    } catch {
      this.log.warn('[EnterpriseIdentity] Provider could not cancel sign-in')
    }
  }

  signOutForSwitch(): Promise<OrgSignInState | 'busy' | 'sign-out-pending'> {
    if (this.attempt) {
      this.focusSignIn()
      this.log.warn('[EnterpriseIdentity] Did not sign out to switch methods while a sign-in is in progress')
      return Promise.resolve('busy')
    }
    if (this.pendingSignOut === 'device') {
      this.log.warn('[EnterpriseIdentity] Did not switch methods while device unbinding is pending')
      return Promise.resolve('sign-out-pending')
    }
    return this.signOut('session')
  }

  signOut(requestedScope: SignOutScope): Promise<OrgSignInState> {
    const scope = this.pendingSignOut === 'device' ? 'device' : requestedScope
    if (this.signOutTask) {
      if (scope === 'device' && this.signOutScope === 'session') {
        return this.signOutTask.then(() => this.signOut('device'))
      }
      return this.signOutTask
    }
    this.pendingSignOut = scope
    this.signOutScope = scope
    const task = Promise.resolve().then(() => this.performSignOut(scope)).finally(() => {
      this.signOutTask = undefined
      this.signOutScope = undefined
      if (this.provider) this.reconcile()
      else this.publish(this.baseState(this.state.status, this.state.unavailableReason))
    }).then(() => this.state)
    this.signOutTask = task
    this.issuanceBlocked = true
    if (this.state.pendingSignOut) {
      const { pendingSignOut: _pendingSignOut, ...state } = this.state
      this.publish(state)
    }
    // The accounts that come with the sign-in end now, with the tool credentials.
    this.notifyAccounts()
    if (this.attempt) this.finishSignIn(this.attempt, 'cancelled', this.provider)
    return task
  }

  private async performSignOut(scope: SignOutScope): Promise<void> {
    const prepared = await this.prepareCredentials()
    if (this.disposed) return
    const withdrawn = this.withdrawAll()
    await this.cookies?.withdraw()
    this.reconcile()
    if (!prepared || !withdrawn) {
      if (!this.provider) this.publish(this.baseState(this.state.status, this.state.unavailableReason))
      throw new Error('Tool credentials could not be removed')
    }
    await this.activate()
    const provider = this.provider
    if (this.disposed) return
    if (!provider) throw new Error('Organization sign-out could not be confirmed')
    if (scope === 'device' && !provider.supportsDeviceUnbind) {
      this.pendingSignOut = undefined
      this.log.warn('[EnterpriseIdentity] Provider does not support device unbinding')
      throw new Error('Device unbinding is not available')
    }
    try {
      await provider.signOut(scope)
      this.pendingSignOut = undefined
      this.signedOutLocally = true
    } catch {
      this.log.error('[EnterpriseIdentity] Provider did not confirm sign-out', { scope })
      throw new Error('Organization sign-out could not be confirmed')
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.providerChanges?.dispose()
    if (this.attempt) this.finishSignIn(this.attempt, 'cancelled', this.provider)
    this.withdrawAll()
    this.cookies?.dispose()
    this.changes.dispose()
    this.accountChanges.dispose()
  }

  private baseState(status: OrgSignInState['status'], unavailableReason?: OrgSignInState['unavailableReason']): OrgSignInState {
    const now = this.now()
    const boundTools = this.bindings.map(({ toolId, capability, audience }) => {
      const slot = this.audiences.get(audience)
      const access = this.preparationFailed || slot?.withdrawalFailed ? 'maybe-still-valid' :
        (slot?.expiresAt ?? 0) > now ? 'ready' : 'none'
      return { toolId, capability, access } as const
    })
    const withdrawalPending = this.preparationFailed || boundTools.some(tool => tool.access === 'maybe-still-valid')
    const credentialFailed = [...this.audiences.values()].some(slot =>
      slot.issueFailed && (slot.expiresAt ?? 0) <= now)
    return {
      status,
      ...(this.options.name ? { name: this.options.name } : {}),
      ...(this.options.entryLabel ? { entryLabel: this.options.entryLabel } : {}),
      ...(this.options.modelAccounts?.length ? { modelAccounts: this.options.modelAccounts } : {}),
      ...(this.options.mail ? { mailCapability: this.options.mail.capability } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
      capabilities: [],
      boundTools,
      signingIn: !!this.attempt?.window,
      canUnbindDevice: false,
      ...(!this.signOutTask && this.pendingSignOut ? { pendingSignOut: this.pendingSignOut } : {}),
      ...(withdrawalPending ? { withdrawalPending: true } : {}),
      ...(credentialFailed ? { credentialFailed: true } : {}),
    }
  }

  private publish(state: OrgSignInState): void {
    if (this.disposed) return
    if (JSON.stringify(this.state) !== JSON.stringify(state)) {
      this.state = state
      this.changes.fire(state)
    }
    // The person can change while what the screen shows does not.
    this.notifyAccounts()
  }

  private providerUnavailable(reason: string, unavailableReason: OrgSignInState['unavailableReason'] = 'temporary'): void {
    if (this.disposed) return
    this.log.error(`[EnterpriseIdentity] ${reason}`)
    this.armTimer(Infinity, this.now())
    this.withdrawAll()
    void this.cookies?.withdraw()
    this.subject = undefined
    this.clearMailbox()
    this.publish(this.baseState('unavailable', unavailableReason))
  }

  private reconcile(resetRetries = false): void {
    if (this.disposed || !this.provider) return
    const provider = this.provider
    let snapshot: OrgProviderSnapshot
    let capabilities: OrgCapabilityView[]
    let canUnbindDevice: boolean
    const now = this.now()
    try {
      snapshot = provider.snapshot()
      if (!isProviderSnapshot(snapshot)) throw new Error('Invalid provider snapshot')
      capabilities = provider.capabilityCatalog().map(entry => {
        const { id, label } = entry
        const capability = Object.hasOwn(snapshot.capabilities, id) ? snapshot.capabilities[id] : undefined
        const expiresAt = capability?.expiresAt
        const status = !capability ? 'missing' : capability.status === 'expired' ||
          (expiresAt !== undefined && expiresAt <= now) ? 'expired' : 'ready'
        const description = displayText(entry.description)
        const requirement = displayText(entry.requirement)
        const icon = iconName(entry.icon)
        return {
          id, label, status,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(description ? { description } : {}),
          ...(requirement ? { requirement } : {}),
          ...(icon ? { icon } : {}),
        }
      })
      canUnbindDevice = provider.supportsDeviceUnbind === true
    } catch {
      this.providerUnavailable('Provider state could not be read')
      return
    }
    if (this.signedOutLocally) {
      this.cookies?.sync(provider, undefined, null)
      this.syncMailbox(provider, undefined, false, false)
      this.publish({
        ...this.baseState('signed-out'),
        capabilities: capabilities.map(({ expiresAt: _expiresAt, ...capability }) => ({ ...capability, status: 'missing' as const })),
        canUnbindDevice,
      })
      return
    }
    if (snapshot.subject !== this.subject) {
      if (!this.withdrawAll()) {
        this.armTimer(Infinity, now)
        this.publish(this.baseState('unavailable', 'temporary'))
        return
      }
      this.subject = snapshot.subject
    }
    const status = snapshot.phase === 'restoring' ? 'restoring' :
      capabilities.some(capability => capability.status !== 'missing') ? 'active' : 'signed-out'
    const ready = new Map(capabilities.filter(capability => capability.status === 'ready').map(capability => [capability.id, capability]))
    let deadline = Infinity
    for (const capability of ready.values()) {
      if (capability.expiresAt !== undefined) deadline = Math.min(deadline, capability.expiresAt)
    }
    for (const [audience, slot] of this.audiences) {
      const capability = this.credentialsReady && status === 'active' && !this.issuanceBlocked ? ready.get(slot.capability) : undefined
      const limit = capability ? capability.expiresAt ?? Infinity : undefined
      if (slot.withdrawalFailed && (!resetRetries || !this.withdraw(audience, slot))) continue
      if (slot.limit !== undefined && slot.limit !== limit && !this.withdraw(audience, slot)) continue
      slot.limit = limit
      if (limit === undefined) continue
      if (resetRetries && slot.issueFailed) {
        slot.issueFailures = 0
        slot.refreshAt = now
      }
      if (!slot.pending && ((slot.refreshAt ?? Infinity) <= now ||
          (slot.expiresAt === undefined && !slot.issueFailed))) {
        void this.issue(provider, audience, slot, limit)
      }
      if (slot.expiresAt !== undefined && slot.expiresAt > now) deadline = Math.min(deadline, slot.expiresAt)
      if (!slot.pending && slot.refreshAt !== undefined) deadline = Math.min(deadline, slot.refreshAt)
    }
    this.armTimer(deadline, now)
    const signedIn = this.credentialsReady && status === 'active' && !this.issuanceBlocked && ready.size > 0
    this.cookies?.sync(provider, snapshot.subject, signedIn ? `${snapshot.subject}\u0000${[...ready.keys()].sort().join(',')}` : null, resetRetries)
    const mailCapability = this.options.mail
      ? capabilities.find(capability => capability.id === this.options.mail?.capability && capability.status !== 'missing')
      : undefined
    const mailboxKey = mailCapability && status === 'active' && !this.issuanceBlocked ? snapshot.subject : undefined
    this.syncMailbox(provider, mailboxKey, mailCapability?.status === 'ready', resetRetries)
    const mailbox = this.mailboxView()
    const methodLabel = displayText(snapshot.method?.label)
    this.methodId = status === 'active' ? validMethodId(snapshot.method?.id) : undefined
    const username = typeof snapshot.account?.username === 'string' ? snapshot.account.username.trim().slice(0, MAX_DISPLAY_TEXT) : ''
    this.publish({
      ...this.baseState(status),
      ...(snapshot.account && status === 'active' ? { account: { displayName: snapshot.account.displayName, ...(username ? { username } : {}) } } : {}),
      ...(methodLabel && status === 'active' ? { method: { label: methodLabel } } : {}),
      capabilities,
      canUnbindDevice,
      ...(mailbox && this.options.mail ? { mailbox: {
        address: mailbox.address,
        status: !mailbox.ready ? 'expired' as const : mailbox.refused ? 'refused' as const : 'ready' as const,
        capability: this.options.mail.capability,
        ...(this.options.mail.refusal ? { refusal: this.options.mail.refusal } : {}),
      } } : {}),
    })
  }

  /**
   * Keeps the address of the current person's mailbox. It is read once per
   * person while the mail capability is ready and kept while that capability
   * is merely expired, so a lapsed mailbox still answers "sign in again"
   * rather than leaving another account to be used in its place.
   */
  private syncMailbox(provider: EnterpriseIdentityProvider, key: string | undefined, ready: boolean, retry: boolean): void {
    if (key === undefined) {
      this.clearMailbox()
      return
    }
    this.mailboxKey = key
    this.mailboxReady = ready
    if (this.mailbox && this.mailbox.key !== key) this.mailbox = undefined
    if (this.mailbox || !ready || this.mailboxLoad?.key === key) return
    if (this.mailboxSettledKey === key && (!retry || this.mailboxAbsent)) return
    const epoch = this.mailboxRefusalEpoch
    const task: Promise<void> = Promise.resolve().then(() => provider.mailbox ? readMailbox(provider) : null).then(async value => {
      if (this.mailboxLoad?.task !== task) return
      const mailbox = usableMailbox(value)
      if (value !== null && !mailbox) this.log.warn('[EnterpriseIdentity] Ignored an invalid mailbox from the provider')
      const refused = mailbox && this.mailboxRefusals ? await this.mailboxRefusals.refused(key, mailbox.address) : false
      if (this.mailboxLoad?.task !== task) return
      if (mailbox && this.mailboxKey === key) {
        this.mailbox = { key, address: mailbox.address, username: mailbox.username }
        if (refused && epoch === this.mailboxRefusalEpoch) {
          this.mailboxRefusedKey = key
          this.log.info('[EnterpriseIdentity] The mailbox refused the sign-in password in an earlier run; it stays unused until the next sign-in')
        }
      } else if (!mailbox) this.log.info('[EnterpriseIdentity] The sign-in offers no mailbox')
      this.mailboxAbsent = !mailbox
      this.mailboxDeclined = value === null
    }, () => {
      if (this.mailboxLoad?.task !== task) return
      this.mailboxAbsent = false
      this.mailboxDeclined = false
      this.log.warn('[EnterpriseIdentity] Provider could not supply the mailbox')
    }).finally(() => {
      if (this.mailboxLoad?.task !== task) return
      this.mailboxLoad = undefined
      this.mailboxSettledKey = key
      this.reconcile()
    })
    this.mailboxLoad = { key, task }
  }

  private clearMailbox(): void {
    this.mailbox = undefined
    this.mailboxKey = undefined
    this.mailboxReady = false
    this.mailboxLoad = undefined
    this.mailboxSettledKey = undefined
    this.mailboxAbsent = false
    this.mailboxDeclined = false
    this.mailboxRefusedKey = undefined
  }

  private armTimer(deadline: number, now: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!Number.isFinite(deadline) || deadline <= now) return
    this.timer = setTimeout(() => this.reconcile(), Math.min(Math.ceil(deadline - now), MAX_TIMER_MS))
    this.timer.unref?.()
  }

  private async issue(provider: EnterpriseIdentityProvider, audience: string, slot: AudienceState, limit: number): Promise<void> {
    slot.pending = true
    const { generation } = slot
    const current = () => slot.generation === generation && !this.disposed && !this.issuanceBlocked
    try {
      await Promise.resolve()
      if (!current() || limit <= this.now()) return
      const credential = await provider.issueCredential(audience)
      if (!current() || limit <= this.now()) return
      const now = this.now()
      const expiresAt = Math.min(limit, credential.expiresAt)
      if (typeof credential.token !== 'string' || !credential.token || !Number.isFinite(credential.expiresAt) || expiresAt <= now) {
        throw new Error('Invalid tool credential')
      }
      if (slot.expiresAt !== undefined && expiresAt <= slot.expiresAt) {
        this.scheduleIssueRetry(slot, now)
        this.log.warn('[EnterpriseIdentity] Renewal did not extend the tool credential', { audience, attempt: slot.issueFailures })
      } else {
        writeCredential(credentialFileOf(this.options.credentialDir, audience), credential.token, expiresAt)
        slot.expiresAt = expiresAt
        slot.issueFailures = 0
        slot.issueFailed = false
        const remaining = expiresAt - now
        slot.refreshAt = expiresAt < limit ? now + Math.max(1, remaining - Math.min(this.options.refreshMarginMs ?? 60_000, remaining / 2)) : undefined
      }
    } catch {
      if (!current()) return
      this.scheduleIssueRetry(slot, this.now())
      this.log.warn('[EnterpriseIdentity] Could not obtain tool credential', { audience, attempt: slot.issueFailures })
    } finally {
      if (slot.generation === generation) {
        slot.pending = false
        this.reconcile()
      }
    }
  }

  private scheduleIssueRetry(slot: AudienceState, now: number): void {
    slot.issueFailed = true
    const delay = ISSUE_RETRY_MS[slot.issueFailures++]
    slot.refreshAt = delay === undefined ? undefined : now + delay
  }

  private withdraw(audience: string, slot: AudienceState): boolean {
    slot.generation++
    slot.limit = undefined
    slot.pending = false
    slot.refreshAt = undefined
    slot.issueFailures = 0
    slot.issueFailed = false
    if (slot.expiresAt === undefined && !slot.withdrawalFailed) return true
    if (!withdrawCredential(credentialFileOf(this.options.credentialDir, audience))) {
      if (!slot.withdrawalFailed) this.log.error('[EnterpriseIdentity] Could not withdraw tool credential', { audience })
      slot.withdrawalFailed = true
      return false
    }
    slot.expiresAt = undefined
    slot.withdrawalFailed = false
    return true
  }

  private withdrawAll(): boolean {
    let withdrawn = true
    for (const [audience, slot] of this.audiences) {
      if (!this.withdraw(audience, slot)) withdrawn = false
    }
    if (withdrawn && this.credentialsReady && this.audiences.size > 0) {
      try {
        rmdirSync(this.options.credentialDir)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') this.log.warn('[EnterpriseIdentity] Could not remove the credential directory')
      }
    }
    return withdrawn
  }
}

const SESSION_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** Variables that decide how shells and runtimes start; a provider never sets them. */
const RESERVED_SESSION_ENV = /^(PATH|PATHEXT|HOME|USERPROFILE|SHELL|COMSPEC|SYSTEMROOT|TEMP|TMP|TMPDIR|NODE_.*|HALO_.*|ELECTRON_.*|LD_.*|DYLD_.*|ANTHROPIC_.*|OPENAI_.*)$/i
const MAX_SESSION_ENV = 16
const MAX_SESSION_ENV_VALUE = 4096

/** Only well-formed, non-reserved variables with bounded values pass. */
export function sanitizeSessionEnvironment(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_SESSION_ENV)) {
    if (!SESSION_ENV_NAME.test(name) || RESERVED_SESSION_ENV.test(name)) continue
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SESSION_ENV_VALUE || /[\0\r\n]/.test(value)) continue
    env[name] = value
  }
  return env
}

/** The signed-in person's mailbox, as last read; never its password. */
export interface OrgMailboxView {
  address: string
  /** The sign-in name the provider gave for the mail servers. */
  username: string
  /** False while the sign-in that brought it has lapsed. */
  ready: boolean
  /** Its server refused the sign-in's password, until the person signs in again. */
  refused: boolean
}

function readMailbox(provider: EnterpriseIdentityProvider): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The provider did not answer mailbox() in time')), MAILBOX_READ_TIMEOUT_MS)
    timer.unref?.()
  })
  return Promise.race([Promise.resolve().then(() => provider.mailbox?.() ?? null), deadline]).finally(() => clearTimeout(timer))
}

/** Why the organization mailbox cannot connect: never obtained, its sign-in lapsed, or its server refused the password. */
export class OrgMailboxError extends Error {
  constructor(readonly reason: 'unavailable' | 'expired' | 'refused') {
    super(reason === 'expired' ? 'The organization mailbox sign-in has expired'
      : reason === 'refused' ? 'The mail server refused the organization sign-in password'
      : 'The organization mailbox is not available')
    this.name = 'OrgMailboxError'
  }
}

const MAIL_ADDRESS = /^[^\s@<>()",;:\\[\]]{1,64}@[A-Za-z0-9.-]{1,253}$/
const CONTROL = /[\u0000-\u001f\u007f]/

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** A provider's mailbox when every field is well formed; the provider's own value is never trusted as is. */
export function usableMailbox(value: unknown): OrgMailbox | null {
  if (!value || typeof value !== 'object') return null
  const { address, username, password, expiresAt } = value as Partial<Record<keyof OrgMailbox, unknown>>
  if (typeof address !== 'string' || address.length > 254 || !MAIL_ADDRESS.test(address)) return null
  if (typeof username !== 'string' || !username || username.length > 256 || CONTROL.test(username)) return null
  if (typeof password !== 'string' || !password || password.length > 1024 || /[\u0000\r\n]/.test(password)) return null
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null
  return { address, username, password, expiresAt }
}
