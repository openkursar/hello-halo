/**
 * The one line above the home composer for someone with no AI source yet,
 * whose way to a first model is the organization sign-in: the sign-in's name is
 * the link that starts it, and × hides the line for good. Desktop only, where
 * signing in is possible; nothing for anyone who already has a model.
 */
import { X } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { canOfferFirstModel, useOrgFirstModelOffer } from './OrgFirstModelOffer'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { useAppStore } from '../../stores/app.store'
import { useDismissedFlag } from '../../hooks/useDismissedFlag'
import type { OrgSignInState } from '../../../shared/types/enterprise-identity'
import { OrgSignInProgress } from './OrgSignInProgress'
import { OrgSwitchConfirm } from './OrgSwitchConfirm'
import { useOrgSwitchConfirmation } from './useOrgSwitchConfirmation'

const DISMISSED_KEY = 'halo.orgSignIn.homeLine.dismissed'
/** Stands in for the link while the sentence is translated, so the link keeps its place in every language. */
const LINK = '\u0000'

export function OrgSignInHomeLine() {
  return canOfferFirstModel() ? <HomeModelStatus /> : null
}

function HomeModelStatus() {
  const empty = useAppStore(s => s.config?.aiSources?.sources?.length === 0)
  return empty ? <HomeModelOffer /> : null
}

function HomeModelOffer() {
  const { account, state } = useOrgFirstModelOffer()
  return account && state ? <HomeLine state={state} /> : null
}

function HomeLine({ state }: { state: OrgSignInState }) {
  const { t } = useTranslation()
  const signIn = useOrgSignInStore(s => s.signIn)
  const [dismissed, dismiss] = useDismissedFlag(DISMISSED_KEY)
  const confirmation = useOrgSwitchConfirmation()
  if (dismissed) return null
  if (confirmation.confirming && state.status === 'active') {
    return (
      <div className="mx-auto mb-3 w-full max-w-chat px-3">
        <OrgSwitchConfirm onCancel={confirmation.cancel} onComplete={confirmation.close} cancelOnEscape />
      </div>
    )
  }

  const name = state?.name || t('Organization')
  const sentence = state.status === 'active'
    ? t('No model available yet. Switch sign-in with {{name}} to get started.', { name: LINK })
    : t('No model available yet. Sign in to {{name}} to start right away.', { name: LINK })
  const [before, after] = sentence.split(LINK)
  const link = (
    <button
      ref={confirmation.triggerRef}
      type="button"
      data-testid="org-sign-in-home-link"
      disabled={state?.signingIn}
      onClick={() => state.status === 'active' ? confirmation.open() : void signIn()}
      className="font-medium text-primary hover:underline disabled:opacity-60"
    >
      {name}
    </button>
  )

  return (
    <div className="mx-auto mb-3 w-full max-w-chat px-3" data-testid="org-sign-in-home-line">
      <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-halo-warning" />
        <p className="min-w-0 break-words">
          {after === undefined ? <>{before} {link}</> : <>{before}{link}{after}</>}
        </p>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t("Don't show again")}
          title={t("Don't show again")}
          className="-m-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-faint-foreground hover:bg-secondary hover:text-foreground sm:h-6 sm:w-6"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      </div>
      <OrgSignInProgress className="mt-1 text-center text-xs" />
    </div>
  )
}
