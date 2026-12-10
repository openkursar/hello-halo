/**
 * The mailbox that comes with the organization sign-in, shown inside the
 * Email card in Settings. When the mail server does not accept the sign-in,
 * the row says so (the build may give its own explanation and link) and
 * offers the ways out in place: enter the mailbox's password for mail clients
 * (checked with the mail server before it is kept), or try again.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { BadgeCheck, CircleAlert, ExternalLink, Loader2 } from 'lucide-react'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { api } from '../../api'
import { resolveLocalizedText } from '../../../shared/types'
import type { ChannelDocsLink } from '../../../shared/types/notification-channels'
import type { OrgMailboxActionResult, OrgSignInState } from '../../../shared/types/enterprise-identity'
import { WORK_MAILBOX_ANCHOR } from './org-sign-in-view'

interface OrgMailboxRowProps {
  mailbox: NonNullable<OrgSignInState['mailbox']>
  /** Name of the sign-in it comes with. */
  source: string
  /** A client password is saved for this mailbox and used instead of the sign-in's. */
  usesClientPassword: boolean
  /** Actions run on the desktop only, like signing in. */
  desktop: boolean
  docs?: ChannelDocsLink
  /** Opened from a "needs setup" prompt: bring the row into view. */
  focus?: boolean
  /** Settings changed by an action; reload them. */
  onChanged: () => void
}

type Busy = 'save' | 'reconnect' | 'forget' | null

export function OrgMailboxRow({ mailbox, source, usesClientPassword, desktop, docs, focus, onChanged }: OrgMailboxRowProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const row = useRef<HTMLDivElement | null>(null)
  const input = useRef<HTMLInputElement | null>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState<Busy>(null)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  // Set once Remove succeeds, so the input shows whichever of the new settings and the new mailbox state arrives first.
  const [removed, setRemoved] = useState(false)

  const needsSetup = mailbox.status !== 'expired' && (mailbox.status === 'refused' || removed) && !usesClientPassword
  const ready = mailbox.status !== 'expired' && !needsSetup

  useEffect(() => {
    if (!focus) return
    // After the settings page has scrolled to the section.
    const timer = setTimeout(() => {
      row.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      input.current?.focus()
    }, 150)
    return () => clearTimeout(timer)
  }, [focus])

  const failure = (result: Extract<OrgMailboxActionResult, { ok: false }>, refusedText: string) =>
    result.reason === 'refused' ? refusedText
      : result.reason === 'unreachable' ? t('Could not reach the mail server. Check the network and try again.')
        : t('Sign in again, then try once more.')

  const run = async (kind: Exclude<Busy, null>, action: () => Promise<{ success: boolean; data?: OrgMailboxActionResult; error?: string }>, refusedText: string) => {
    setBusy(kind)
    setNote(null)
    try {
      const response = await action()
      const result = response.success ? response.data : undefined
      if (result?.ok) {
        setPassword('')
        setRemoved(kind === 'forget')
        if (kind === 'reconnect') setNote({ tone: 'ok', text: t('Connected. The AI can use this mailbox now.') })
        onChanged()
      } else {
        setNote({ tone: 'error', text: result ? failure(result, refusedText) : t('Something went wrong. Please try again.') })
      }
    } catch {
      setNote({ tone: 'error', text: t('Something went wrong. Please try again.') })
    } finally {
      setBusy(null)
    }
  }

  const save = () => {
    if (!password || busy) return
    void run('save', () => api.enterpriseIdentityMailboxSavePassword({ password }),
      t('The mail server did not accept this password. Check it and try again.'))
  }

  const language = getCurrentLanguage()
  // The sentence the AI is told as well (DEFAULT_MAIL_REFUSAL_TEXT), unless the build gives its own.
  const explanation = mailbox.refusal
    ? resolveLocalizedText(mailbox.refusal.description, language)
    : t('The mail server did not accept your organization sign-in. If your mailbox has a separate password for mail clients, enter it here.')
  const help = mailbox.refusal?.docs ?? docs
  const guide = help && (
    <button
      type="button"
      onClick={() => { void api.openExternal(help.url) }}
      className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
    >
      {help.label ? resolveLocalizedText(help.label, language) : t('How to get it? View guide')}
      <ExternalLink className="w-3 h-3" />
    </button>
  )

  return (
    <div ref={row} id={WORK_MAILBOX_ANCHOR} className="px-4 pb-3 -mt-1 text-xs text-muted-foreground" data-testid="org-mailbox" data-status={needsSetup ? 'needs-setup' : mailbox.status}>
      <div className="flex items-start gap-2">
        {ready
          ? <BadgeCheck aria-hidden="true" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-primary" />
          : <CircleAlert aria-hidden="true" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-halo-warning" />}
        <div className="min-w-0 flex-1 leading-relaxed">
          <p>
            <span className="font-medium text-foreground break-all">{mailbox.address}</span>
            <span> · {t('From {{name}}', { name: source })}</span>
          </p>

          {mailbox.status === 'expired' && <p>{t('Sign in again to let the AI use this mailbox.')}</p>}

          {ready && !usesClientPassword && <p>{t('The AI can read and send email with it while you are signed in; notifications still use the account above.')}</p>}

          {ready && usesClientPassword && (
            <p>
              {t('Uses the client password you entered.')}{' '}
              {desktop && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void run('forget', () => api.enterpriseIdentityMailboxForgetPassword(), '')}
                  className="text-primary hover:underline disabled:opacity-60"
                >
                  {t('Remove')}
                </button>
              )}
            </p>
          )}

          {needsSetup && (
            <div className="mt-1 space-y-2">
              <p className="text-foreground whitespace-pre-line">{explanation}</p>
              {guide}
              {desktop ? (
                <>
                  <div className="space-y-1">
                    <label htmlFor={inputId} className="block">{t('Password for mail clients')}</label>
                    <form
                      className="flex flex-col gap-2 sm:flex-row"
                      onSubmit={event => { event.preventDefault(); save() }}
                    >
                      <input
                        ref={input}
                        id={inputId}
                        type="password"
                        autoComplete="off"
                        value={password}
                        disabled={busy !== null}
                        onChange={event => { setPassword(event.target.value); setNote(null) }}
                        className="min-h-9 w-full sm:flex-1 bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm text-foreground focus:outline-none focus:border-primary disabled:opacity-60"
                      />
                      <button
                        type="submit"
                        disabled={!password || busy !== null}
                        className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                      >
                        {busy === 'save' && <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />}
                        {busy === 'save' ? t('Checking…') : t('Save')}
                      </button>
                    </form>
                  </div>
                  <div>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void run('reconnect', () => api.enterpriseIdentityMailboxReconnect(),
                        t('The mail server still did not accept your organization sign-in.'))}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-secondary px-3 text-sm text-foreground hover:bg-muted disabled:opacity-60"
                    >
                      {busy === 'reconnect' && <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />}
                      {t('Try again')}
                    </button>
                  </div>
                </>
              ) : (
                <p>{t('Set this up in the Halo desktop app.')}</p>
              )}
            </div>
          )}

          {note && (
            <p role="status" className={`mt-1 ${note.tone === 'ok' ? 'text-halo-success' : 'text-destructive'}`}>
              {note.text}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
