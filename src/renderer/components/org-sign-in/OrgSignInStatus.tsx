/**
 * The sign-in entry stays beside Knowledge, marked while the person needs to
 * sign in or set up mail. An unconfigured build makes no state request.
 */
import { useEffect, useState } from 'react'
import { ArrowLeftRight, Briefcase, Loader2 } from 'lucide-react'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import { isElectron } from '../../api/transport'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { useAppStore } from '../../stores/app.store'
import { hasAnyAISource } from '../../types'
import { ComposerDetailsPopover } from '../chat/ComposerDetailsPopover'
import { orgAccountSignedInDirectly, orgEntryLabel, orgIndicatorView, orgMailByHandCapability, orgMailboxSetupCapability } from './org-sign-in-view'
import { OrgCapabilityList } from './OrgCapabilityList'
import { OrgSignInNotice } from './OrgSignInNotice'
import { OrgSignInProgress } from './OrgSignInProgress'
import { useOrgModelAccountList } from './useOrgModelAccountList'

/** Clears the briefcase under the corner mark, whatever the button's background. */
const BADGE_CUTOUT = {
  WebkitMaskImage: 'radial-gradient(circle at 15.5px 3px, transparent 4.6px, #000 5.1px)',
  maskImage: 'radial-gradient(circle at 15.5px 3px, transparent 4.6px, #000 5.1px)',
}

export function OrgSignInStatus() {
  return orgSignInOffered() ? <OrgSignInIndicator /> : null
}

function OrgSignInIndicator() {
  const { t } = useTranslation()
  const state = useOrgSignInStore(s => s.state)
  const readFailed = useOrgSignInStore(s => s.readFailed)
  const start = useOrgSignInStore(s => s.start)
  const retry = useOrgSignInStore(s => s.retry)
  const signIn = useOrgSignInStore(s => s.signIn)
  const [retrying, setRetrying] = useState(false)
  const desktop = isElectron()

  useEffect(() => { start() }, [start])

  const config = useAppStore(s => s.config)
  const openWorkMailboxSettings = useAppStore(s => s.openWorkMailboxSettings)
  const organizationSources = config?.aiSources?.sources?.filter(source => source.managedBy === 'organization') ?? []
  const directAccount = organizationSources.find(orgAccountSignedInDirectly)
  const modelAccounts = useOrgModelAccountList(organizationSources)
  const view = orgIndicatorView(state, desktop, readFailed, orgMailboxSetupCapability(state, config), !!directAccount)
  if (view.tone === 'hidden') return null

  const name = state?.name || t('Organization')
  const { notice, signedIn } = view
  const signedOut = !notice && !signedIn
  const mailLabel = state?.capabilities.find(capability => capability.id === view.mailboxSetup)?.label
  const status = notice === 'withdrawal' ? t('Earlier access may still work until it expires.')
    : !notice && view.tone === 'attention' && view.mailboxSetup && signedIn && view.expired.length === 0
    ? t('{{name}}: {{capability}} needs setup', { name, capability: mailLabel ?? view.mailboxSetup })
    : !notice && view.tone === 'attention'
    ? (signedOut ? t('Not signed in to {{name}}', { name })
        : view.expired.length ? t('{{name}}: {{capability}} needs signing in again', { name, capability: view.expired.map(c => c.label).join(', ') })
        : t('Sign in again'))
    : view.tone === 'pending' ? t('Checking {{name}} sign-in', { name })
      : null
  const entry = orgEntryLabel(state, getCurrentLanguage(), name)

  const busy = state?.signingIn || view.tone === 'pending'
  const attention = view.tone === 'attention'
  // With no model at all, the model button and the home line already carry the one mark that matters.
  const marked = attention && !busy && !(config?.aiSources && !hasAnyAISource(config.aiSources))
  const canAct = desktop && !state?.signingIn
  const accountName = state?.account?.displayName || (view.signedInDirectly ? directAccount?.user?.name : undefined)
  const mailByHand = orgMailByHandCapability(state, view.signedInDirectly)
  const primaryButton = 'w-full min-h-11 sm:min-h-9 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60'

  return (
    <div className="flex shrink-0" data-testid="org-sign-in-status" data-tone={view.tone}>
      <ComposerDetailsPopover align="start" pinOnMouseClick label={status ? `${entry}. ${status}` : entry}
        className={`relative flex h-8 shrink-0 items-center gap-[5px] px-[7px] sm:px-[9px] rounded-sm cursor-pointer transition-colors ease-halo ${signedIn ? 'text-muted-foreground' : 'text-faint-foreground'} hover:text-foreground hover:bg-secondary aria-expanded:bg-secondary aria-expanded:text-foreground`}
        panelClassName="w-80 rounded-xl"
        icon={<>
          {/* The mark sits on the icon's corner, so a narrow composer that keeps only the icon shows it the same way. */}
          <span className="relative flex shrink-0">
            <Briefcase size={17} className="flex-shrink-0" style={marked ? BADGE_CUTOUT : undefined} />
            {marked && <span aria-hidden="true" className="absolute left-[12.5px] top-0 h-1.5 w-1.5 rounded-full bg-halo-warning" />}
          </span>
          <span className="hidden text-xs whitespace-nowrap sm:inline">{entry}</span>
          {busy && <Loader2 aria-hidden="true" className="hidden w-3.5 h-3.5 shrink-0 animate-spin text-faint-foreground sm:block" />}
        </>}
      >
        <div className="space-y-3 p-4" data-testid="org-sign-in-popover">
          <div>
            <div className="flex items-baseline gap-2">
              <span className="shrink-0 text-[15px] font-semibold text-foreground">{entry}</span>
              {accountName && <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground" title={accountName}>{accountName}</span>}
            </div>
            {/* Said once under the title rather than on every row. */}
            {signedOut && (
              <p className="mt-1 text-xs text-muted-foreground">{t('Available after {{name}}', { name })}</p>
            )}
          </div>

          {notice && <OrgSignInNotice notice={notice} />}
          {(!notice || notice === 'issue-failed') && (state?.status === 'active' || state?.status === 'signed-out') && (
            <div className="rounded-lg bg-secondary/60 px-3 py-3">
              <OrgCapabilityList
                capabilities={view.signedInDirectly ? state.capabilities.filter(c => c.id === mailByHand) : state.capabilities}
                compact
                signedIn={signedIn}
                showStatus={signedIn}
                modelAccounts={modelAccounts}
                setup={view.mailboxSetup ? { capability: view.mailboxSetup, open: openWorkMailboxSettings } : undefined}
                byHand={mailByHand ? { capability: mailByHand, open: openWorkMailboxSettings } : undefined}
              />
            </div>
          )}

          <OrgSignInProgress />

          {view.offerRetry && (
            <button type="button" disabled={retrying || state?.signingIn} onClick={() => {
              setRetrying(true)
              void retry().finally(() => setRetrying(false))
            }} className={primaryButton}>
              {t('Retry')}
            </button>
          )}
          {!desktop && notice && notice !== 'incompatible' && notice !== 'pending' && !view.offerRetry && (
            <p className="text-xs text-muted-foreground">{t('Manage organization sign-in from the Halo desktop app.')}</p>
          )}
          {view.tone === 'attention' && view.offerSignIn && (
            desktop ? (
              <button type="button" data-testid="org-sign-in-action" disabled={!canAct} onClick={() => void signIn()} className={primaryButton}>
                {state?.signingIn ? t('Waiting for sign-in…') : signedOut ? name : t('Sign in again')}
              </button>
            ) : (
              <p className="text-xs text-muted-foreground">{t('Sign in from the Halo desktop app.')}</p>
            )
          )}

          {desktop && signedIn && !notice && (
            <div className="flex justify-end border-t border-border-faint pt-2">
              <button
                type="button"
                disabled={!canAct}
                onClick={() => void signIn()}
                className="flex min-h-11 items-center gap-1 rounded-md text-xs text-primary transition-opacity hover:opacity-75 disabled:opacity-60 sm:min-h-0"
              >
                <ArrowLeftRight aria-hidden="true" className="h-3.5 w-3.5" />{t('Switch sign-in method')}
              </button>
            </div>
          )}
        </div>
      </ComposerDetailsPopover>
    </div>
  )
}
