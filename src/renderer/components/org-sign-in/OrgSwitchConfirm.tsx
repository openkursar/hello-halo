import { useEffect, useId, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'

interface OrgSwitchConfirmProps {
  onCancel: () => void
  onComplete: () => void
  cancelOnEscape?: boolean
}

export function OrgSwitchConfirm({ onCancel, onComplete, cancelOnEscape }: OrgSwitchConfirmProps) {
  const { t } = useTranslation()
  const switchSignIn = useOrgSignInStore(s => s.switchSignIn)
  const [working, setWorking] = useState(false)
  const messageId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { cancelRef.current?.focus({ preventScroll: true }) }, [])

  const confirm = () => {
    setWorking(true)
    void switchSignIn().then(onComplete)
  }

  const button = 'flex min-h-11 items-center justify-center gap-1 rounded-md px-3 text-xs transition-colors disabled:opacity-60 sm:min-h-8'
  return (
    <div role="group" aria-labelledby={messageId} className="space-y-2" data-testid="org-switch-confirm"
      onKeyDown={cancelOnEscape ? event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (!working) onCancel()
      } : undefined}>
      <p id={messageId} className="text-xs leading-5 text-foreground">
        {t('Switching sign-in signs you out first. Intranet tools, mail and the trial models pause until you sign in again.')}
      </p>
      <div className="flex justify-end gap-2">
        <button ref={cancelRef} type="button" disabled={working} onClick={onCancel}
          className={`${button} bg-secondary text-foreground hover:bg-surface-hover`}>
          {t('Cancel')}
        </button>
        <button type="button" disabled={working} onClick={confirm} data-testid="org-switch-confirm-action"
          className={`${button} bg-primary font-medium text-primary-foreground hover:bg-primary-hover`}>
          {working && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}{t('Sign out and switch')}
        </button>
      </div>
    </div>
  )
}
