import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, Clock3 } from 'lucide-react'
import type { TeamActivity, TeamDetail } from '../../../../shared/apps/team-types'
import { parseSpaceCoordinatorAppId } from '../../../../shared/apps/team-types'
import type { Message } from '../../../types'
import type { ActivityEntry } from '../../../../shared/apps/app-types'
import { EscalationCard } from '../../apps/EscalationCard'
import { useTranslation } from '../../../i18n'
import { formatTeamReceipt } from '../../../utils/team-turn-timeout'
import { AutomationAvatar } from '../../apps/AutomationAvatar'
import { MessageRow } from '../../chat/MessageRow'
import { InjectionAnnotation } from '../../chat/InjectionAnnotation'
import { DispatchLine, OpenersLine } from '../../chat/team-collab'
import { inputsByReply, showsTimeLabel, previousDrawn } from '../../chat/transcript'
import { TranscriptTimeLabel } from '../../chat/TranscriptTimeLabel'
import { TaskTimestamp } from './TaskTimestamp'
import { taskTime } from './time'
import { undeliveredParties } from '../../../../shared/apps/team-failures'
import { activityLevel, activityPage, CONVERSATION_PAGE_SIZE, isTeamBackgroundTurn, decisionMessageId, isCheckRunRow, isFoldableCheckRun, isReportActivity, COLLABORATION_PREVIEW_LIMIT, taskConversationRows, type SharedTaskDecision } from './model'
import { UndeliveredNote } from './UndeliveredNote'
import { CheckRunLine } from './CheckRunLine'
import { ReportCard } from './ReportCard'
import { useTeamFileMenu } from './useTeamFileMenu'

/**
 * Marks the question a person was just brought to, so the jump is seen even
 * when it was already on screen: the question card (not its name row, so the
 * avatar stays clear) takes a ring in its own amber, set a little apart, that
 * fades out. Once per arrival, never repeated: it says "here", not a state.
 * Without motion it holds still for a moment and then goes.
 */
function markArrival(article: HTMLElement) {
  const card = article.lastElementChild as HTMLElement | null
  if (!card || typeof card.animate !== 'function') return
  const ring = (alpha: number) => ({ outline: `2px solid hsl(var(--halo-warning) / ${alpha})`, outlineOffset: '3px' })
  const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  card.animate(still
    ? [ring(0.6), ring(0.6)]
    : [{ ...ring(0.6), offset: 0 }, { ...ring(0.6), offset: 0.5 }, { ...ring(0), offset: 1 }],
  { duration: 1800, easing: 'ease-out' })
}

export const TaskConversation = memo(function TaskConversation({ messages, activities, epochId, appId, detail, showEmpty, working = false, onActivity, decisions = [], onAnswered, focusDecision, onDecisionFocused, emptyActions, onHumanConversation, taskCompleted = false, homepageConversation = false, readonly = false, remoteInputs, liveReply, onOpenMember, revealActivity, onActivityRevealed, endingShownBelow }: {
  messages: Message[]; activities: TeamActivity[]; epochId: string | null; appId?: string; detail: TeamDetail; showEmpty: boolean; onActivity: (id?: string) => void
  /** The member is running a turn here, drawn by `liveReply`, so the conversation is not empty. */
  working?: boolean
  decisions?: ActivityEntry[]; onAnswered?: (entry: ActivityEntry) => void
  focusDecision?: string | null; onDecisionFocused?: () => void
  emptyActions?: ReactNode; onHumanConversation?: (appId: string) => void
  taskCompleted?: boolean
  homepageConversation?: boolean
  readonly?: boolean
  /** See MessageRow `remoteInputs`. */
  remoteInputs?: boolean
  /** The reply being written; `senderShown` when the received line above already names the member. */
  liveReply?: (messages: Message[], senderShown: boolean) => ReactNode
  /** Switches to the other party of a collaboration message, to read it where they received or sent it. */
  onOpenMember?: (appId: string, activityId: string) => void
  revealActivity?: string | null; onActivityRevealed?: () => void
  /** The reply whose ending the room's interruption notice already states. */
  endingShownBelow?: string
}) {
  const { t } = useTranslation()
  const hasHumanConversation = useMemo(() => !isTeamBackgroundTurn(messages), [messages])
  useEffect(() => { if (hasHumanConversation && appId) onHumanConversation?.(appId) }, [hasHumanConversation, appId, onHumanConversation])
  const attached = useMemo(() => new Map(decisions.map(decision => [decision.id, decisionMessageId(decision, messages)])), [decisions, messages])
  const inputs = useMemo(() => inputsByReply(messages), [messages])
  const remote = detail.roster.find(member => member.appId === appId)?.sameMachine === false
  const files = useTeamFileMenu(detail.team.id, epochId, appId)
  const rows = useMemo(() => taskConversationRows(messages, activities, epochId, appId, decisions.filter(decision => !attached.get(decision.id)), { compact: homepageConversation, sharedDecisions: remote }), [messages, activities, epochId, appId, decisions, attached, homepageConversation, remote])
  const viewMore = homepageConversation ? t('View in team progress') : t('View more in task activity')
  const viewMoreLink = (activityId: string) => (
    <button onClick={() => onActivity(activityId)} className="inline-flex items-center gap-0.5 text-primary hover:underline">
      {viewMore}<ArrowUpRight size={11} aria-hidden="true" />
    </button>
  )
  const openable = (id: string | null): id is string => !!onOpenMember && !!id && id !== appId && !parseSpaceCoordinatorAppId(id) && detail.roster.some(member => member.appId === id)
  const openParty = (activity: TeamActivity, party: 'actorAppId' | 'targetAppId') => {
    const id = activity[party]
    return openable(id) ? () => onOpenMember?.(id, activity.id) : undefined
  }
  // Each message's name opens its party; the footer names the one party only when there is one.
  const partyLinks = (updates: TeamActivity[], party: 'actorAppId' | 'targetAppId' | ((activity: TeamActivity) => string | null)) => {
    const parties = [...new Set(updates.map(activity => typeof party === 'function' ? party(activity) : activity[party]))]
    const only = parties.length === 1 ? parties[0] : null
    const latest = updates[updates.length - 1]
    return openable(only)
      ? <button onClick={() => onOpenMember?.(only, latest.id)} className="inline-flex items-center gap-0.5 text-primary hover:underline">
        {t('View {{name}}’s conversation', { name: name(only) })}<ArrowRight size={11} aria-hidden="true" />
      </button>
      : parties.some(id => !openable(id)) ? viewMoreLink(latest.id) : null
  }
  const reveal = useMemo(() => revealActivity ? { messageId: revealActivity } : undefined, [revealActivity])
  const revealFor = (updates: TeamActivity[]) => reveal && updates.some(activity => activity.id === reveal.messageId) ? reveal : undefined
  const [olderPage, setOlderPage] = useState(0)
  const end = Math.max(0, rows.length - olderPage * CONVERSATION_PAGE_SIZE)
  const visibleRows = rows.slice(Math.max(0, end - CONVERSATION_PAGE_SIZE), end)
  // Time lines are decided over every loaded row on the timeline (messages, and on the
  // homepage the member's own lines and reports), so paging never moves one.
  const timed = useMemo(() => {
    const list: Array<{ rowId: string; timestamp: string; role: Message['role']; source?: Message['source'] }> = []
    for (const row of rows) {
      if (row.message) list.push({ rowId: row.id, timestamp: row.message.timestamp, role: row.message.role, source: row.message.source })
      else if (homepageConversation && appId && row.activities?.length) {
        const at = taskTime(row.activities[0].createdAt)
        // A member's line or report is not an answer to the row above it, so it is timed like any other row.
        if (at) list.push({ rowId: row.id, timestamp: new Date(at).toISOString(), role: 'system' })
      }
    }
    return { list, index: new Map(list.map((entry, index) => [entry.rowId, index])) }
  }, [rows, homepageConversation, appId])
  const segmentTime = (rowId: string) => {
    const index = timed.index.get(rowId)
    return index === undefined || !showsTimeLabel(timed.list[index], previousDrawn(timed.list, index)) ? null
      : <TranscriptTimeLabel timestamp={timed.list[index].timestamp} />
  }
  const latestReplyId = rows.findLast(row => row.message?.role === 'assistant' && !(homepageConversation && isFoldableCheckRun(row.message)))?.message?.id
  const lastUpdates = rows[rows.length - 1]?.activities
  const endsWithReceived = homepageConversation && olderPage === 0 && !!appId && !!lastUpdates
    && activityLevel(lastUpdates[lastUpdates.length - 1]) !== 'attention' && lastUpdates.every(activity => activity.targetAppId === appId)
  useEffect(() => { setOlderPage(0) }, [epochId, appId])
  const root = useRef<HTMLDivElement>(null)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const [revealing, setRevealing] = useState<string | null>(null)
  useEffect(() => {
    const onNavigate = (event: Event) => {
      const { messageId } = (event as CustomEvent<{ messageId: string }>).detail
      const index = rowsRef.current.findIndex(row => row.message?.id === messageId)
      if (index < 0) return
      setOlderPage(Math.floor((rowsRef.current.length - 1 - index) / CONVERSATION_PAGE_SIZE))
      setRevealing(messageId)
    }
    window.addEventListener('search:navigate-to-message', onNavigate)
    return () => window.removeEventListener('search:navigate-to-message', onNavigate)
  }, [])
  useLayoutEffect(() => {
    if (!revealing) return
    root.current?.querySelector(`[data-message-id="${CSS.escape(revealing)}"]`)?.scrollIntoView({ block: 'center' })
    setRevealing(null)
  }, [revealing, olderPage])
  useEffect(() => {
    if (!focusDecision) return
    const card = document.getElementById(`decision-${focusDecision}`)
    if (!card) {
      const index = rows.findIndex(row => row.decision?.id === focusDecision || row.message?.id === attached.get(focusDecision))
      if (index >= 0) setOlderPage(Math.floor((rows.length - 1 - index) / CONVERSATION_PAGE_SIZE))
      return
    }
    const frame = requestAnimationFrame(() => {
      card.scrollIntoView({ block: 'center' })
      markArrival(card)
      // Land in the reply box when there is one, so the user can answer right away.
      const target = card.querySelector<HTMLElement>('textarea:not([disabled]), input:not([type="hidden"]):not([disabled])') ?? card
      target.focus({ preventScroll: true })
      onDecisionFocused?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [focusDecision, rows, attached, olderPage, onDecisionFocused])
  useEffect(() => {
    if (!revealActivity) return
    const page = activityPage(rows, revealActivity)
    if (page === undefined) return
    if (page !== olderPage) { setOlderPage(page); return }
    // After the transcript has settled at its end, so the jump is not pinned back down.
    const frame = requestAnimationFrame(() => {
      const target = root.current?.querySelector(`[data-message-id="${CSS.escape(revealActivity)}"]`)
      if (!target) return
      target.scrollIntoView({ block: 'center' })
      onActivityRevealed?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [revealActivity, rows, olderPage, onActivityRevealed])
  const name = (id: string | null) => id && parseSpaceCoordinatorAppId(id) ? t('Main chat') : detail.roster.find(member => member.appId === id)?.memberName ?? t('Former member')
  const time = (timestamp: number) => {
    const at = taskTime(timestamp)
    if (at === null) return t('Time unknown')
    const date = new Date(at)
    return date.toLocaleString([], {
      ...(date.toDateString() !== new Date().toDateString() ? { month: 'short' as const, day: 'numeric' as const } : {}),
      hour: '2-digit', minute: '2-digit',
    })
  }
  const decisionCard = (decision: ActivityEntry) => <article key={decision.id} id={`decision-${decision.id}`} tabIndex={-1} className="scroll-m-4 rounded-xl focus:outline-none">
        <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground"><AutomationAvatar name={name(decision.appId)} size={22} /><span>{name(decision.appId)}</span><TaskTimestamp value={decision.ts} recordId={decision.id} format="datetime" className="ml-auto text-[11px] tabular-nums" /></div>
        <EscalationCard compactResolved readOnly={!onAnswered} entry={decision} appId={decision.appId} onResolved={onAnswered} />
      </article>
  const sharedDecisionCard = (decision: SharedTaskDecision) => {
    const member = detail.roster.find(item => item.appId === decision.appId)
    const actorName = member?.memberName ?? t('Former member')
    const pendingLabel = member?.sameMachine === false
      ? member.owner ? t('Waiting for {{owner}}’s decision', { owner: member.owner }) : t('Waiting for its owner’s decision')
      : t('Waiting for your decision')
    const answeredLabel = member?.owner ? t('{{owner}} answered', { owner: member.owner }) : t('Decision answered')
    return <article key={decision.refId} className={`overflow-hidden rounded-xl border ${decision.answer ? 'border-border' : 'border-halo-warning/30 bg-halo-warning/5'}`}>
      <header className="flex items-center gap-2 border-b border-border/70 px-3 py-2.5 text-xs">
        <AutomationAvatar name={actorName} size={22} />
        <span className="font-medium">{actorName}</span>
        <span className={`ml-1 flex items-center gap-1 ${decision.answer ? 'text-halo-success' : 'text-halo-warning'}`}>{decision.answer ? <CheckCircle2 size={13} /> : <Clock3 size={13} />}{decision.answer ? answeredLabel : pendingLabel}</span>
        <TaskTimestamp value={decision.answeredAt ?? decision.requestedAt} recordId={decision.refId} format="datetime" className="ml-auto text-[11px] tabular-nums text-muted-foreground" />
      </header>
      <div className="space-y-3 px-4 py-3">
        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-foreground">{decision.question}</p>
        {decision.answer && <div className="rounded-lg bg-secondary/60 px-3 py-2"><p className="text-[11px] text-muted-foreground">{t('Response')}</p><p className="mt-1 whitespace-pre-wrap break-words text-sm">{decision.answer}</p></div>}
        {!decision.answer && <p className="text-xs text-muted-foreground">{t('You can follow this decision here, but only the digital human’s owner can answer it.')}</p>}
      </div>
    </article>
  }
  const collaborationCard = (key: string, updates: TeamActivity[]) => {
    const latest = updates[updates.length - 1]
    const preview = updates.slice(-COLLABORATION_PREVIEW_LIMIT)
    return <details key={key} className="group min-w-0 overflow-hidden rounded-xl border border-dashed border-border text-xs text-muted-foreground open:border-solid">
      <summary className="flex cursor-pointer list-none items-start gap-2.5 px-3 py-3 transition-colors hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-4">
        <ChevronDown size={14} className="mt-0.5 shrink-0 -rotate-90 transition-transform group-open:rotate-0" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">{t('{{count}} collaboration messages', { count: updates.length })}</span>
            <span className="min-w-0 truncate">{name(latest.actorAppId)} → {name(latest.targetAppId)}</span>
          </span>
          <span className="mt-1 block truncate group-open:hidden">{formatTeamReceipt(t, latest, name) ?? (latest.subject || latest.body || '').replace(/\s+/g, ' ')}</span>
        </span>
        <TaskTimestamp value={latest.createdAt} recordId={latest.id} format="datetime" className="shrink-0 text-[11px] tabular-nums" />
      </summary>
      <div className="border-t border-border bg-secondary/20 px-3 pb-3 pt-3 sm:px-4 sm:pb-4">
        <p className="mb-3 text-[11px]">{t('Latest {{count}} messages in this segment', { count: preview.length })}</p>
        <ol className="space-y-2">{preview.map(activity => <li key={activity.id}>
          <button onClick={() => onActivity(activity.id)} aria-label={`${name(activity.actorAppId)} → ${name(activity.targetAppId)} · ${time(activity.createdAt)} · ${viewMore}`} className="group/update block w-full rounded-lg border border-border bg-background p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <span className="flex items-start gap-2.5">
              <span className="mt-0.5 shrink-0"><AutomationAvatar name={name(activity.actorAppId)} size={24} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 leading-5">
                  <span className="max-w-full truncate font-medium text-foreground">{name(activity.actorAppId)}</span>
                  <ArrowRight size={12} className="shrink-0 text-muted-foreground/60" aria-hidden="true" />
                  <span className="max-w-full truncate">{name(activity.targetAppId)}</span>
                </span>
                <TaskTimestamp value={activity.createdAt} recordId={activity.id} format="datetime" className="mt-0.5 block text-[11px] tabular-nums text-muted-foreground/80" />
              </span>
              <ChevronRight size={14} className="mt-1 shrink-0 text-muted-foreground/50 transition-colors group-hover/update:text-primary" aria-hidden="true" />
            </span>
            <span className="mt-2 line-clamp-3 break-words text-xs leading-5 text-foreground/80 sm:ml-[34px]">{formatTeamReceipt(t, activity, name) ?? (activity.body || activity.subject).replace(/\s+/g, ' ').trim()}</span>
          </button>
        </li>)}</ol>
        <button onClick={() => onActivity(latest.id)} className="mt-3 flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{viewMore}<ArrowRight size={13} aria-hidden="true" /></button>
      </div>
    </details>
  }
  return <div ref={root} className="min-w-0 space-y-3" onContextMenu={event => {
    if (!appId || remote || !(event.target instanceof Element)) return
    const id = event.target.closest('[data-message-id]')?.getAttribute('data-message-id')
    if (id && visibleRows.some(row => row.message?.id === id && row.message.role === 'assistant')) files.reply(event)
  }}>
    {files.menu}
    {showEmpty && homepageConversation && !rows.length && !working && appId && <div className="flex min-h-[55vh] flex-col items-center justify-center px-4 text-center">
      <span className="flex"><AutomationAvatar name={name(appId)} size={44} /></span>
      <p className="mt-4 text-sm text-muted-foreground">{readonly ? t('No messages yet') : t('Send a message to start chatting with {{name}}', { name: name(appId) })}</p>
      {emptyActions}
    </div>}
    {showEmpty && !homepageConversation && !hasHumanConversation && <div className="rounded-xl border border-dashed border-border p-4"><p className="text-sm leading-6 text-muted-foreground">{t('You have not talked to this digital human in this task yet.')}</p>{emptyActions}</div>}
    {rows.length > CONVERSATION_PAGE_SIZE && <nav className="flex items-center justify-between text-xs text-primary"><button disabled={end <= CONVERSATION_PAGE_SIZE} onClick={() => setOlderPage(value => value + 1)} className="min-h-9 disabled:opacity-40">{t('Older messages')}</button><button disabled={olderPage === 0} onClick={() => setOlderPage(value => Math.max(0, value - 1))} className="min-h-9 disabled:opacity-40">{t('Newer messages')}</button></nav>}
    {visibleRows.map(row => {
      if (homepageConversation && !!appId && isCheckRunRow(row)) return <Fragment key={row.id}>{segmentTime(row.id)}<CheckRunLine message={row.message!} reports={(row as { reports?: TeamActivity[] }).reports} /></Fragment>
      if (row.decision) return decisionCard(row.decision)
      if (row.sharedDecision) return sharedDecisionCard(row.sharedDecision)
      if (row.additions) return <div key={row.id} className="w-[85%]"><InjectionAnnotation messages={row.additions} /></div>
      if (row.message) {
        const messageId = row.message.id
        const requests = decisions.filter(decision => attached.get(decision.id) === messageId)
        const carried = inputs.get(messageId)
        const openersLine = row.openers?.length ? <OpenersLine
          senderName={homepageConversation && appId ? name(appId) : undefined}
          items={row.openers.map(activity => ({ id: activity.id, from: name(activity.actorAppId), onOpen: openParty(activity, 'actorAppId'), at: taskTime(activity.createdAt) ?? 0, content: formatTeamReceipt(t, activity, name) ?? (activity.body || activity.subject).trim() }))}
          footer={partyLinks(row.openers, 'actorAppId')} reveal={revealFor(row.openers)}
        /> : undefined
        // What this reply sent, and what reached it while it ran, as one exchange.
        const exchanged = [...row.dispatches ?? [], ...row.received ?? []]
        const otherParty = (activity: TeamActivity) => activity.targetAppId === appId ? activity.actorAppId : activity.targetAppId
        const dispatchLine = exchanged.length ? <DispatchLine
          senderName={homepageConversation && appId ? name(appId) : undefined}
          items={exchanged.map(activity => activity.targetAppId === appId
            ? { id: activity.id, from: name(activity.actorAppId), onOpen: openParty(activity, 'actorAppId'), at: taskTime(activity.createdAt) ?? 0, content: (activity.body || activity.subject).trim() }
            : { id: activity.id, to: name(activity.targetAppId), onOpen: openParty(activity, 'targetAppId'), at: taskTime(activity.createdAt) ?? 0, content: (activity.body || activity.subject).trim() })}
          footer={partyLinks(exchanged, otherParty)} reveal={revealFor(exchanged)}
        /> : undefined
        // A round reads in the order it happened: the reply, who it talked to on the way, then what it reported at the end.
        const reportCards = row.reports?.length ? <div className={dispatchLine ? '-mt-4 mb-7' : ''}>{row.reports.map(report => <ReportCard key={report.id} activity={report} />)}</div> : null
        const afterReply = reportCards ? <>{dispatchLine}{reportCards}</> : dispatchLine
        return <Fragment key={row.id}>{segmentTime(row.id)}<MessageRow message={row.message} openersLine={openersLine} afterReply={afterReply} hideBrowserLiveView hideTerminalOpen senderName={homepageConversation && appId ? name(appId) : undefined} remoteInputs={remoteInputs} injectionMessages={carried?.injections} arrivals={carried?.arrivals} afterThoughts={requests.length ? requests.map(decisionCard) : undefined} actionsOnHover={messageId !== latestReplyId} endingShownBelow={messageId === endingShownBelow} /></Fragment>
      }
      const updates = row.activities
      const latest = updates[updates.length - 1]
      if (activityLevel(latest) === 'attention') {
        const undelivered = undeliveredParties(latest)
        return <article key={row.id} className="rounded-lg border border-halo-warning/30 bg-halo-warning/10 p-3 text-xs">
          <p className="font-medium text-halo-warning">{name(undelivered ? undelivered.senderAppId : latest.actorAppId)} → {name(undelivered ? undelivered.recipientAppId : latest.targetAppId)}</p>
          {(!undelivered || latest.kind === 'message') && <p className="mt-1 whitespace-pre-wrap break-words">{formatTeamReceipt(t, latest, name) ?? (latest.subject || latest.body)}</p>}
          {undelivered && <UndeliveredNote recipient={detail.roster.find(member => member.appId === undelivered.recipientAppId)} taskCompleted={taskCompleted} className="mt-1 break-words" />}
          <button onClick={() => onActivity(latest.id)} className="mt-2 rounded px-1 py-1 text-primary hover:bg-secondary">{viewMore}</button>
        </article>
      }
      if (!homepageConversation || !appId) return collaborationCard(row.id, updates)
      // No shown reply carries these: a report is drawn as itself, and each run of messages reads as the member's own line, in order.
      const reports = updates.filter(isReportActivity)
      const runs: TeamActivity[][] = []
      for (const activity of updates.filter(activity => !isReportActivity(activity))) {
        const run = runs[runs.length - 1]
        if (run && (run[0].targetAppId === appId) === (activity.targetAppId === appId)) run.push(activity)
        else runs.push([activity])
      }
      return <Fragment key={row.id}>{segmentTime(row.id)}{reports.map(report => <div key={report.id} className="mb-5 w-[85%]"><ReportCard activity={report} /></div>)}{runs.map(run => <div key={run[0].id} className="w-[85%]">{run[0].targetAppId === appId
        ? <OpenersLine
          senderName={name(appId)}
          items={run.map(activity => ({ id: activity.id, from: name(activity.actorAppId), onOpen: openParty(activity, 'actorAppId'), at: taskTime(activity.createdAt) ?? 0, content: formatTeamReceipt(t, activity, name) ?? (activity.body || activity.subject).trim() }))}
          footer={partyLinks(run, 'actorAppId')} reveal={revealFor(run)}
        />
        : <DispatchLine
          senderName={name(appId)}
          items={run.map(activity => ({ id: activity.id, to: name(activity.targetAppId), onOpen: openParty(activity, 'targetAppId'), at: taskTime(activity.createdAt) ?? 0, content: formatTeamReceipt(t, activity, name) ?? (activity.body || activity.subject).trim() }))}
          footer={partyLinks(run, 'targetAppId')} reveal={revealFor(run)}
        />}</div>)}</Fragment>
    })}
    {liveReply?.(messages, endsWithReceived)}
  </div>
})
