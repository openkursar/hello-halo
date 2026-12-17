/**
 * The hovered row's identity card in the conversation list: rows truncate their
 * title and the folded strip shows no title at all, so both lean on it.
 *
 * It keeps which row is hovered to itself. Held by the list, every pointer move
 * between rows would render the whole list again; here only the card renders,
 * and the list reaches it through the stable `show`/`hide` of its handle.
 */

import { forwardRef, memo, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, CheckCircle2, MinusCircle, Timer } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { TASK_STATUS_COLOR_CLASS, TaskStatusDot } from '../pulse/TaskStatusDot'
import { taskStatusLabel, type RowHoverCard } from './conversation-row-format'

export interface ConversationHoverCardHandle {
  /** Shows `card` beside `element` (a row, or a dot on the folded strip). */
  show: (element: HTMLElement, card: RowHoverCard) => void
  hide: () => void
}

type Shown = RowHoverCard & { top: number; left: number }

export const ConversationHoverCard = memo(forwardRef<ConversationHoverCardHandle, {
  /** Out of the way while a row is renamed or its menu is open; it comes back if the row is still hovered. */
  suppressed: boolean
}>(function ConversationHoverCard({ suppressed }, ref) {
  const { t } = useTranslation()
  const [card, setCard] = useState<Shown | null>(null)
  useImperativeHandle(ref, () => ({
    show: (element, next) => {
      const r = element.getBoundingClientRect()
      setCard({ ...next, top: r.top + r.height / 2, left: r.right + 8 })
    },
    hide: () => setCard(null),
  }), [])

  // Centred on its row, but shifted to stay inside the window — rows near the
  // bottom (or top) edge would otherwise cut the card off.
  const cardRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = cardRef.current
    if (!el || !card) return
    const margin = 8
    const h = el.offsetHeight
    const top = Math.min(Math.max(card.top - h / 2, margin), window.innerHeight - h - margin)
    el.style.top = `${top}px`
  }, [card, suppressed])

  if (!card || suppressed) return null
  const statusLabel = card.status ? taskStatusLabel(card.status, t) : undefined
  const details = [
    card.note && <span key="note" className="min-w-0 truncate">{card.note}</span>,
    card.checks && <span key="checks" className="flex shrink-0 items-center gap-1"><Timer className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />{card.checks}</span>,
  ].filter(Boolean)
  const status = card.outcome ? (
    <span className={`flex items-center gap-1 ${card.outcome.ended ? 'text-faint-foreground' : 'text-halo-success'}`}>
      {card.outcome.ended ? <MinusCircle className="h-3 w-3 shrink-0" aria-hidden="true" /> : <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
      {card.outcome.label}
    </span>
  ) : card.status && card.status !== 'idle' && statusLabel && (
    <span className={`task-status-text flex items-center gap-1 ${TASK_STATUS_COLOR_CLASS[card.status]}`}>
      <TaskStatusDot status={card.status} size="sm" />
      <span className="min-w-0 break-words">{statusLabel}</span>
    </span>
  )
  // Fixed-positioned and portaled: the row lists scroll, and a scroll
  // container clips anything reaching past its edge.
  return createPortal(
    <div
      ref={cardRef}
      role="tooltip"
      style={{ top: card.top, left: card.left }}
      className="pointer-events-none fixed z-[60] w-max min-w-[200px] max-w-[300px] rounded-lg border border-border-faint bg-popover px-3 py-2.5 shadow-soft"
    >
      <span className="line-clamp-3 break-words text-[13px] font-normal leading-5 text-foreground">{card.label}</span>
      {(status || card.time) && (
        <span className="mt-1 flex items-center gap-1.5 text-[11px] leading-4 text-faint-foreground">
          {status}
          {status && card.time && <span aria-hidden="true">·</span>}
          {card.time && <span className="shrink-0 tabular-nums">{card.time}</span>}
        </span>
      )}
      {card.elsewhere && (
        <span className="mt-1.5 block text-[11px] leading-4 text-muted-foreground">
          <span className="block">{card.elsewhere.where}</span>
          {/* The arrow follows the action it stands for, as it ends the row in the list. */}
          <span className="flex items-center gap-1 text-faint-foreground">
            {card.elsewhere.hint}
            <ArrowUpRight className="h-3 w-3 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          </span>
        </span>
      )}
      {details.length > 0 && (
        <span className="mt-1.5 flex items-center gap-1.5 overflow-hidden whitespace-nowrap text-[11px] leading-4 text-faint-foreground">
          {details.flatMap((item, index) => index ? [<span key={`sep-${index}`} aria-hidden="true">·</span>, item] : [item])}
        </span>
      )}
    </div>,
    document.body
  )
}))
