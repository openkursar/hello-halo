/**
 * For someone with no AI source yet: the model account the organization
 * sign-in brings, named as the build names it, with signing in as the way to
 * get it. Shown in the model picker above the way to other AI sources.
 */
import { useEffect, type ReactNode } from 'react'
import { ChevronRight, Sparkles } from 'lucide-react'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import { isElectron } from '../../api/transport'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { orgEntryLabel, orgFirstModelOffer } from './org-sign-in-view'
import { OrgSignInProgress } from './OrgSignInProgress'
import { OrgSwitchConfirm } from './OrgSwitchConfirm'
import { useOrgSwitchConfirmation } from './useOrgSwitchConfirmation'

export function canOfferFirstModel() {
  return orgSignInOffered() && isElectron()
}

export function useOrgFirstModelOffer() {
  const state = useOrgSignInStore(s => s.state)
  const readFailed = useOrgSignInStore(s => s.readFailed)
  const start = useOrgSignInStore(s => s.start)
  useEffect(() => { start() }, [start])
  return { state, account: orgFirstModelOffer(state, readFailed, true, false) }
}

export function OrgFirstModelOffer({ onOtherSource, fallback }: { onOtherSource: () => void; fallback: ReactNode }) {
  const { t } = useTranslation()
  const { state, account } = useOrgFirstModelOffer()
  const signIn = useOrgSignInStore(s => s.signIn)
  const confirmation = useOrgSwitchConfirmation()
  if (!account) return <>{fallback}</>
  const name = state?.name || t('Organization')
  const entry = orgEntryLabel(state, getCurrentLanguage(), name)
  const signedIn = state?.status === 'active'
  return (
    <div className="p-3">
      <div className="rounded-lg bg-secondary/60 p-3" data-testid="org-model-offer">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Sparkles aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 break-words text-sm font-semibold text-foreground">{account.label}</span>
          <span className="text-xs text-muted-foreground">{t('Included with {{name}}', { name })}</span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('No setup needed — sign in and start. The same sign-in also opens {{entry}}.', { entry })}
        </p>
        {confirmation.confirming && signedIn ? (
          <div className="mt-3"><OrgSwitchConfirm onCancel={confirmation.cancel} onComplete={confirmation.close} /></div>
        ) : (
          <button
            ref={confirmation.triggerRef}
            type="button"
            disabled={state?.signingIn}
            onClick={() => signedIn ? confirmation.open() : void signIn()}
            className="mt-3 w-full min-h-11 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60 sm:min-h-9"
          >
            {state?.signingIn ? t('Waiting for sign-in…') : signedIn ? t('Switch') : name}
          </button>
        )}
        <OrgSignInProgress className="mt-2 text-xs" />
      </div>
      <button type="button" onClick={onOtherSource}
        className="mt-2 flex w-full min-h-11 items-center justify-center gap-1 rounded-lg bg-secondary/60 px-3 py-2 text-sm text-foreground hover:bg-secondary transition-colors ease-halo sm:min-h-0">
        {t('Set up another AI source')}<ChevronRight className="w-4 h-4 shrink-0" />
      </button>
    </div>
  )
}
