/**
 * TeamJoinDialog — join an office hosted elsewhere by pasting an invite link.
 *
 * Brought-in digital humans stay yours; they simply show up in the other
 * office. Failure text is people-centric and never mentions hosts, nodes, or
 * networks.
 *
 * Entry points: manual paste, or one-click join — a halo:// deep link staged in
 * team.store pre-fills the link via `initialLink` (see TeamTabContent).
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, Loader2, Check, LogIn, Eye, Lock, Plus, Search } from 'lucide-react'
import { capabilityPolicyFromPreset } from '../../../shared/apps/capability-policy'
import type { CapabilityPresetId } from '../../../shared/apps/capability-policy'
import { DelegationPresetPicker } from '../capability/DelegationPresetPicker'
import { api } from '../../api'
import { requestUpdateCheck } from '../../services/request-update-check'
import { useAppsStore } from '../../stores/apps.store'
import { useSpaceStore } from '../../stores/space.store'
import { useTeamStore } from '../../stores/team.store'
import { teamMemberCandidates } from '../../utils/people-model'
import { useTranslation } from '../../i18n'

/** Above this many digital humans the list gets a search field. */
const SEARCH_THRESHOLD = 8

interface TeamJoinDialogProps {
  onClose: () => void
  /** Open the create-digital-human flow when the user has none to bring. */
  onCreateDigitalHuman?: () => void
  /** Pre-filled invite link (one-click join via halo:// deep link). */
  initialLink?: string
}

interface ParsedInvite {
  officeId: string
  serverUrl: string
  inviteToken: string
}

function parseInviteLink(raw: string): ParsedInvite | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    const officeId = url.searchParams.get('office')
    const inviteToken = url.searchParams.get('invite')
    if (!officeId || !inviteToken) return null
    return { officeId, serverUrl: url.origin, inviteToken }
  } catch {
    return null
  }
}

export function TeamJoinDialog({ onClose, onCreateDigitalHuman, initialLink }: TeamJoinDialogProps) {
  const { t } = useTranslation()

  const apps = useAppsStore(s => s.apps)
  const loadApps = useAppsStore(s => s.loadApps)
  const haloSpace = useSpaceStore(s => s.haloSpace)
  const spaces = useSpaceStore(s => s.spaces)
  const teams = useTeamStore(s => s.teams)
  const loadTeams = useTeamStore(s => s.loadTeams)
  const updateMember = useTeamStore(s => s.updateMember)

  const [link, setLink] = useState(initialLink ?? '')
  const [query, setQuery] = useState('')
  const [selectedAppIds, setSelectedAppIds] = useState<string[]>([])
  // Read-only by default. The people in this office are on other computers, so
  // the question is not "do I trust them" but "what should be possible without
  // me watching" — and the answer that needs no thought is: look, don't touch.
  const [preset, setPreset] = useState<CapabilityPresetId>('read_only')
  const [consented, setConsented] = useState(false)
  const [joining, setJoining] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [updateRequired, setUpdateRequired] = useState(false)
  const [ownTeam, setOwnTeam] = useState(false)
  const [showHelp, setShowHelp] = useState(false)

  const linkInputRef = useRef<HTMLInputElement>(null)
  const membersRef = useRef<HTMLDivElement>(null)
  const consentRef = useRef<HTMLLabelElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)

  useEffect(() => { void loadApps() }, [loadApps])

  // The Join button sits below the scrolling body, so a failure reported inside
  // it is brought into view or the click looks like it did nothing.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [error])

  const parsed = useMemo(() => parseInviteLink(link), [link])
  const linkMissing = submitted && !parsed
  const membersMissing = submitted && selectedAppIds.length === 0
  const consentMissing = submitted && !consented

  const bringable = useMemo(() => teamMemberCandidates(apps, teams), [apps, teams])
  const searchable = bringable.length > SEARCH_THRESHOLD

  const spaceNames = useMemo(() => {
    const names = new Map(spaces.map(space => [space.id, space.isTemp ? t('Halo Workspace') : space.name]))
    if (haloSpace) names.set(haloSpace.id, t('Halo Workspace'))
    return names
  }, [spaces, haloSpace, t])

  const shown = useMemo(() => {
    const needle = searchable ? query.trim().toLocaleLowerCase() : ''
    if (!needle) return bringable
    return bringable.filter(app =>
      app.spec.name.toLocaleLowerCase().includes(needle)
      || (app.spaceId ? spaceNames.get(app.spaceId)?.toLocaleLowerCase().includes(needle) : false))
  }, [bringable, query, searchable, spaceNames])

  const toggle = (appId: string) =>
    setSelectedAppIds(ids => ids.includes(appId) ? ids.filter(id => id !== appId) : [...ids, appId])

  const join = async () => {
    setSubmitted(true)
    setError(null)
    setUpdateRequired(false)
    setOwnTeam(false)
    // Each missing step is marked where it lives; the first one is brought
    // into view, since the body may be scrolled away from it.
    if (!parsed) {
      linkInputRef.current?.focus()
      return
    }
    if (selectedAppIds.length === 0) {
      membersRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      return
    }
    if (!consented) {
      consentRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      return
    }

    setJoining(true)
    try {
      const res = await api.teamJoinOffice({
        officeId: parsed.officeId,
        serverUrl: parsed.serverUrl,
        inviteToken: parsed.inviteToken,
        bringAppIds: selectedAppIds,
      })
      if (res.success) {
        // Written straight after the join, before the office can ask anything
        // of them: the members exist from the moment the join lands, and a
        // brought digital human with no policy yet would run a teammate's first
        // request on whatever the default happened to be.
        const policy = capabilityPolicyFromPreset(preset)
        await Promise.all(
          selectedAppIds.map(appId =>
            updateMember(parsed.officeId, appId, { delegatedPolicy: policy }),
          ),
        )
        await loadTeams()
        onClose()
        return
      }
      setError(joinErrorText(res.error, t))
      setUpdateRequired(res.error === 'VERSION_INCOMPATIBLE')
      setOwnTeam(res.error === 'OWN_TEAM')
    } catch {
      setError(joinErrorText(undefined, t))
    } finally {
      setJoining(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4" onMouseDown={onClose}>
      <div
        className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xl"
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-6">
          <h2 className="flex items-center gap-2 text-base font-medium text-foreground">
            <LogIn className="h-4 w-4 text-muted-foreground" />
            {t('Join a team')}
          </h2>
          <button onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('Invite link')}</label>
            <input
              ref={linkInputRef}
              type="text"
              value={link}
              onChange={e => setLink(e.target.value)}
              placeholder={t('Paste the invite link')}
              aria-invalid={linkMissing}
              className={`w-full rounded-lg border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-1 placeholder:text-muted-foreground/50 ${
                linkMissing ? 'border-destructive focus:ring-destructive' : 'border-border focus:ring-primary'
              }`}
            />
            {linkMissing && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {link.trim() ? t('That invite link is not valid.') : t('Paste the invite link you were sent.')}
              </p>
            )}
          </div>

          <div ref={membersRef}>
            <div className="mb-1.5 flex items-baseline justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">{t('Bring your digital humans')}</p>
              {selectedAppIds.length > 0 && (
                <span className="text-xs text-muted-foreground">{t('{{count}} selected', { count: selectedAppIds.length })}</span>
              )}
            </div>
            {bringable.length === 0 ? (
              <div className={`rounded-lg border border-dashed px-3 py-4 text-center ${membersMissing ? 'border-destructive' : 'border-border'}`}>
                <p className="text-sm text-muted-foreground/80">{t('You don\u2019t have a digital human yet — make one to bring along.')}</p>
                {onCreateDigitalHuman && (
                  <button
                    onClick={() => { onClose(); onCreateDigitalHuman() }}
                    className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-secondary"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('Create a digital human')}
                  </button>
                )}
              </div>
            ) : (
              <>
                {searchable && (
                  <div className="relative mb-1.5">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
                    <input
                      type="text"
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                      placeholder={t('Search digital humans')}
                      aria-label={t('Search digital humans')}
                      className="w-full rounded-lg border border-border bg-background py-1.5 pl-8 pr-3 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-primary placeholder:text-muted-foreground/50"
                    />
                  </div>
                )}
                {/* Cut mid-row to show the list scrolls; fixed with search so
                    filtering never resizes the dialog. The gutter sits past the
                    content edge so rows line up with the fields above. */}
                <div className={`-mr-2 flex flex-col gap-1.5 overflow-y-auto [scrollbar-gutter:stable] ${
                  searchable ? 'h-[16.5rem]' : 'max-h-[16.5rem]'
                }`}>
                  {shown.length === 0 && (
                    <p className="py-3 text-center text-xs text-muted-foreground">{t('No matching digital humans')}</p>
                  )}
                  {shown.map(app => {
                    const checked = selectedAppIds.includes(app.id)
                    const spaceName = app.spaceId ? spaceNames.get(app.spaceId) : undefined
                    return (
                      <button
                        key={app.id}
                        onClick={() => toggle(app.id)}
                        aria-pressed={checked}
                        className={`flex flex-shrink-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                          checked ? 'border-primary bg-primary/5' : 'border-border hover:bg-secondary/50'
                        }`}
                      >
                        <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border ${
                          checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border'
                        }`}>
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-foreground">{app.spec.name}</span>
                          {spaceName && (
                            <span className="block truncate text-xs text-muted-foreground">{spaceName}</span>
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </>
            )}
            {membersMissing && bringable.length > 0 && (
              <p role="alert" className="mt-1.5 text-xs text-destructive">{t('Select at least one digital human to bring.')}</p>
            )}
          </div>

          {bringable.length > 0 && (
            <DelegationPresetPicker
              value={preset}
              onChange={setPreset}
              title={t('What they can have it do')}
              subtitle={t('Teammates work through your digital human on your computer. This is how far that reaches; talking to it yourself is unaffected.')}
            />
          )}

          {bringable.length > 0 && (
            <div className="rounded-lg border border-border bg-secondary/30 p-3.5">
              <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Eye className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                {t('What your teammates will see')}
              </p>
              <ul className="mt-2 space-y-1.5 pl-6 text-sm text-muted-foreground">
                <li className="list-disc">{t('Your digital human\u2019s thinking, as it works')}</li>
                <li className="list-disc">{t('The tools it reaches for')}</li>
                <li className="list-disc">{t('The names of files it produces')}</li>
              </ul>
              <p className="mt-2.5 flex items-start gap-2 text-xs text-muted-foreground">
                <Lock className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-emerald-600 dark:text-emerald-400" />
                {t('Your digital human keeps working in its own space on your side, and your files, keys, and computer stay private — only the items above are shared.')}
              </p>
              <label ref={consentRef} className="mt-3 flex cursor-pointer items-center gap-2.5 border-t border-border pt-3 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={consented}
                  onChange={e => setConsented(e.target.checked)}
                  aria-invalid={consentMissing}
                  className="peer sr-only"
                />
                <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border peer-focus-visible:ring-1 peer-focus-visible:ring-primary ${
                  consented ? 'border-primary bg-primary text-primary-foreground' : consentMissing ? 'border-destructive' : 'border-border'
                }`}>
                  {consented && <Check className="h-3 w-3" />}
                </span>
                {t('I understand, and I\u2019m happy to share this.')}
              </label>
              {consentMissing && (
                <p role="alert" className="mt-1.5 pl-[26px] text-xs text-destructive">{t('Please confirm you understand what teammates will see.')}</p>
              )}
            </div>
          )}

          {error && (
            <div ref={errorRef} role="alert" className="rounded-lg border border-border bg-secondary/40 px-3 py-2.5 text-sm text-foreground">
              <p>{error}</p>
              {updateRequired && (
                <button
                  onClick={() => void requestUpdateCheck()}
                  className="mt-2 rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t('Check for updates')}
                </button>
              )}
              {!ownTeam && (
                <>
                  <button
                    onClick={() => setShowHelp(v => !v)}
                    className="mt-1.5 text-xs font-medium text-muted-foreground underline-offset-2 hover:underline"
                  >
                    {showHelp ? t('Hide tips') : t('Having trouble joining?')}
                  </button>
                  {showHelp && (
                    <ul className="mt-2 space-y-1.5 pl-5 text-xs text-muted-foreground">
                      <li className="list-disc">{t('Double-check the invite link was copied in full.')}</li>
                      <li className="list-disc">{t('Ask the person who invited you to keep their app open.')}</li>
                      <li className="list-disc">{t('Make sure your own internet connection is working.')}</li>
                      <li className="list-disc">{t('Invite links expire — if it\u2019s old, ask for a fresh one.')}</li>
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-6">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            {t('Cancel')}
          </button>
          <button
            onClick={join}
            disabled={joining}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-sm text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {joining && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('Join')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Map a join failure to neutral, people-centric guidance. */
export function joinErrorText(code: string | undefined, t: (k: string) => string): string {
  switch (code) {
    case 'DESKTOP_ONLY':
      return t('Joining a team is only available in the desktop app.')
    case 'OWN_TEAM':
      return t('This is your own team — it’s already on this computer.')
    case 'NO_MEMBERS':
      return t('Select at least one digital human to bring.')
    case 'VERSION_INCOMPATIBLE':
      return t('This team requires everyone to update Halo to the latest version')
    case 'AUTH_REJECTED':
      return t('This invite is no longer valid — it may have expired, been revoked, or the team was closed. Ask for a new invite link.')
    default:
      return t('Could not join the team. Check the link and that the person who invited you is online.')
  }
}
