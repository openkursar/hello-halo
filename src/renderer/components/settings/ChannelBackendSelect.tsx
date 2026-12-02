/**
 * Backend picker for an IM channel instance — which digital human answers this
 * bot. Two kinds of target: a standalone digital human, or one member of a team
 * (that member fronts the chat and can pull in its teammates).
 *
 * Shared by every provider's instance card so the two kinds stay one control.
 */

import { useRef, useState } from 'react'
import { Bot } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { pickableDigitalHumans } from '../../utils/people-model'
import type { AppStatus } from '../../../shared/apps/app-types'
import type { TeamListItem } from '../../../shared/apps/team-types'

/** A team as this picker needs it: its name and the members it can offer. */
export type ChannelBackendTeam = Pick<TeamListItem, 'id' | 'name' | 'localMembers' | 'ephemeral'>

/** A digital human as this picker needs it. */
export interface ChannelBackendApp {
  id: string
  status: AppStatus
  spec: { name: string; type: string }
  collaborationOnly?: true
}

/** The instance fields this control owns. */
export interface ChannelBackendValue {
  appId: string
  teamId?: string
}

interface CommonProps {
  value: ChannelBackendValue
  /** Every digital human, so a binding is named even when its target is no longer offered. */
  automationApps: ChannelBackendApp[]
  /** Saved teams with at least one member on this machine are offerable. */
  teams: ChannelBackendTeam[]
}

/**
 * Encode a target as a `<select>` option value. A team binding with no member
 * (an old config bound to a team that had no lead) still encodes — it is a
 * binding that cannot be served, not an empty one, and the control says so
 * rather than showing the "nothing selected" placeholder.
 */
function encodeTarget(value: ChannelBackendValue): string {
  if (value.teamId) return `team:${value.teamId}:${value.appId}`
  return value.appId ? `app:${value.appId}` : ''
}

/** Ids are uuids, so the first ':' after the prefix is always the separator. */
function decodeTarget(raw: string): ChannelBackendValue {
  if (raw.startsWith('team:')) {
    const rest = raw.slice('team:'.length)
    const sep = rest.indexOf(':')
    if (sep > 0) return { teamId: rest.slice(0, sep), appId: rest.slice(sep + 1) }
  }
  if (raw.startsWith('app:')) return { appId: raw.slice('app:'.length), teamId: undefined }
  return { appId: '', teamId: undefined }
}

/**
 * Teams that can back a channel from this machine. A temporary collaboration is
 * left out: it exists for one piece of work the person never set up as a team.
 */
function offerableTeams(teams: ChannelBackendTeam[]): ChannelBackendTeam[] {
  return teams.filter((tm) => !tm.ephemeral && tm.localMembers.length > 0)
}

/**
 * Name of the currently bound target, for the collapsed instance header. A
 * binding whose target no longer exists (member removed, app uninstalled) says
 * so rather than rendering blank.
 */
function backendName({ value, automationApps, teams }: CommonProps, t: (text: string, options?: Record<string, unknown>) => string): string {
  if (value.teamId) {
    const team = teams.find((tm) => tm.id === value.teamId)
    const member = team?.localMembers.find((m) => m.appId === value.appId)
    return team && member
      ? t('{{member}} · Team {{team}}', { member: member.memberName, team: team.name })
      : t('Binding unavailable')
  }
  if (!value.appId) return t('Not bound')
  return automationApps.find((a) => a.id === value.appId)?.spec.name ?? t('Binding unavailable')
}

export function ChannelBackendName(props: CommonProps) {
  const { t } = useTranslation()
  return <>{backendName(props, t)}</>
}

interface ChannelBackendSelectProps extends CommonProps {
  onChange: (value: ChannelBackendValue) => void
}

export function ChannelBackendSelect({
  value,
  automationApps,
  teams,
  onChange,
}: ChannelBackendSelectProps) {
  const { t } = useTranslation()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const changing = useRef(false)
  const [confirming, setConfirming] = useState(false)
  const currentBinding = useRef(encodeTarget(value))
  currentBinding.current = encodeTarget(value)

  const handleChange = async (raw: string) => {
    const previous = encodeTarget(value)
    if (raw === previous || changing.current) return
    const target = decodeTarget(raw)
    if (!value.appId) { onChange(target); return }
    changing.current = true
    setConfirming(true)
    try {
      const confirmed = await showConfirm({
        title: t('Rebind this bot?'),
        message: t('Move this bot from "{{from}}" to "{{to}}"? "{{from}}" will stop receiving new messages from this bot.', {
          from: backendName({ value, automationApps, teams }, t),
          to: backendName({ value: target, automationApps, teams }, t),
        }),
        confirmLabel: t('Rebind'),
        cancelLabel: t('Cancel'),
        variant: 'default',
      })
      if (!confirmed) return
      if (currentBinding.current !== previous) {
        console.warn('[ChannelBackendSelect] Rebinding cancelled because the displayed binding changed')
        return
      }
      onChange(target)
    } finally {
      changing.current = false
      setConfirming(false)
    }
  }

  const offeredApps = pickableDigitalHumans(automationApps)
  const selectable = offerableTeams(teams)
  const selected = encodeTarget(value)
  const boundTeam = value.teamId ? teams.find((tm) => tm.id === value.teamId) : undefined
  const boundMember = boundTeam?.localMembers.find((m) => m.appId === value.appId)
  // A binding can outlive its target (member removed, app uninstalled) or point
  // at one no longer offered (a temporary collaboration's member). Carry it as a
  // disabled option under its own name so the control shows what is bound
  // instead of falling back to the placeholder, which reads as "nothing is bound".
  const bindingNotOffered = selected !== '' && (
    value.teamId
      ? !boundMember || !selectable.some((tm) => tm.id === value.teamId)
      : !offeredApps.some((a) => a.id === value.appId)
  )

  return (
    <div className="space-y-1">
      <label className="text-sm text-foreground">
        {t('Backend')} <span className="text-red-400">*</span>
      </label>
      <div className="relative">
        <Bot className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
        <select
          value={selected}
          onChange={(e) => { void handleChange(e.target.value) }}
          disabled={confirming}
          className="w-full bg-secondary border border-transparent rounded-lg pl-9 pr-3 py-2 text-sm focus:outline-none focus:border-primary appearance-none cursor-pointer"
        >
          <option value="">{t('Select a digital human or team member')}</option>
          {bindingNotOffered && (
            <option value={selected} disabled>
              {backendName({ value, automationApps, teams }, t)}
            </option>
          )}
          {offeredApps.length > 0 && (
            <optgroup label={t('Digital Humans')}>
              {offeredApps.map((app) => (
                <option key={app.id} value={`app:${app.id}`}>
                  {app.spec.name}
                </option>
              ))}
            </optgroup>
          )}
          {selectable.map((tm) => (
            <optgroup key={tm.id} label={t('Team: {{name}}', { name: tm.name })}>
              {tm.localMembers.map((m) => (
                <option key={m.appId} value={`team:${tm.id}:${m.appId}`}>
                  {m.isLead ? t('{{name}} (lead)', { name: m.memberName }) : m.memberName}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <p className="text-xs text-muted-foreground">
        {boundTeam && boundMember
          ? t('{{member}} answers this Bot as part of {{team}}, and can bring in teammates', {
              member: boundMember.memberName,
              team: boundTeam.name,
            })
          : t('All messages from this Bot will be handled by this digital human')}
      </p>
      {DialogComponent}
    </div>
  )
}
