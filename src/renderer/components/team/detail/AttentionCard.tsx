import type { ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from '../../../i18n'
import { markdownPreview } from '../../../utils/markdown-preview'
import { AutomationAvatar } from '../../apps/AutomationAvatar'

/** Markdown as one plain line: marks and list bullets dropped, lines run together. */
export function plainLine(markdown: string): string {
  return markdownPreview(markdown).replace(/^• /gm, '').replace(/\s+/g, ' ').trim()
}

export type AttentionKind = 'error' | 'answer' | 'confirm' | 'stalled'

export interface AttentionRow {
  key: string
  /** The member the line is about; also ties the line to the same face on the team scene. */
  appId: string | null
  name: string
  kind: AttentionKind
  /** Who has to act, said in full ("Needs you to answer", "Needs Ann to handle it"), as no column head names it. */
  on?: ReactNode
  /** What it says, in one line; the whole text on hover. */
  note?: ReactNode
  noteTitle?: string
  /** At the note's end, on the same line: the way to deal with it. */
  action?: ReactNode
  trailing?: ReactNode
  /** Under the note, the width of the note column: the way to answer a question in place. */
  below?: ReactNode
}

/** The way to deal with a line, right after its words: dark grey whatever the line's state, as the chip already carries the colour. */
export const ATTENTION_ACTION = 'inline-flex shrink-0 items-center gap-0.5 rounded text-[12.5px] font-medium text-foreground/80 transition-colors hover:text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

/** Between the parts of a note line (its words, a time, the action), so a cut note never runs into what follows. */
export function AttentionDot() {
  return <span aria-hidden="true" className="shrink-0 text-faint-foreground">·</span>
}

const KIND_ORDER: Record<AttentionKind, number> = { error: 0, answer: 1, confirm: 2, stalled: 3 }
const DOT: Record<AttentionKind, string> = { error: 'bg-halo-error', answer: 'bg-halo-warning', confirm: 'bg-halo-warning', stalled: 'bg-halo-warning' }
const SURFACE: Record<AttentionKind, { head: string; title: string }> = {
  error: { head: 'bg-halo-error/[0.06]', title: 'text-destructive' },
  answer: { head: 'bg-halo-warning/[0.08]', title: 'text-halo-warning' },
  confirm: { head: 'bg-secondary/40', title: 'text-halo-warning' },
  stalled: { head: 'bg-halo-warning/[0.08]', title: 'text-halo-warning' },
}
const CHIP: Record<AttentionKind, string> = {
  error: 'bg-destructive/[0.08] text-destructive',
  answer: 'bg-halo-warning/[0.12] text-halo-warning',
  confirm: 'bg-halo-warning/[0.08] text-halo-warning',
  stalled: 'bg-halo-warning/[0.12] text-halo-warning',
}

export function attentionLabel(kind: AttentionKind, t: TFunction): string {
  switch (kind) {
    case 'error': return t('Errored')
    case 'answer': return t('Awaiting your answer')
    case 'confirm': return t('Awaiting confirmation')
    case 'stalled': return t('Stopped partway')
  }
}

function KindChip({ kind }: { kind: AttentionKind }) {
  const { t } = useTranslation()
  return <span className={`inline-block whitespace-nowrap rounded-[5px] px-1.5 text-[11px] leading-[19px] ${CHIP[kind]}`}>{attentionLabel(kind, t)}</span>
}

/**
 * "Needs attention" as a small table: who, in what state, who has to act, and what
 * it says, failures first. Every line reads the same way across, so four lines of
 * trouble compare at a glance instead of reading as four sentences.
 */
export function AttentionCard({ title, rows, headerAction, footer, onOpenMember, className = '' }: {
  title: string
  headerAction?: ReactNode
  rows: readonly AttentionRow[]
  footer?: ReactNode
  /** Turns to a member in this task; absent for a name that is not on the roster. */
  onOpenMember?: (appId: string) => void
  className?: string
}) {
  const ordered = [...rows].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  const lead = ordered[0]?.kind ?? 'confirm'
  const surface = SURFACE[lead]
  return <section aria-label={title} data-attention="" data-tone={lead} className={`overflow-hidden rounded-2xl border border-border-soft [&_b]:font-semibold ${className}`}>
    <div className={`flex min-w-0 items-center gap-2 border-b border-border-soft ${surface.head} px-4 py-2 text-[12.5px]`}>
      <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[lead]}`} />
      <h3 className={`min-w-0 truncate font-medium ${surface.title}`}>{title}</h3>
      <span className="shrink-0 tabular-nums text-faint-foreground">{rows.length}</span>
      {headerAction && <span className="ml-auto text-right">{headerAction}</span>}
    </div>
    {/* No column heads: each cell says what it is ("Needs Ann to handle it"), so a heading row would only repeat it. */}
    <div role="table" aria-label={title} className="attention-table">
      {ordered.map(row => {
        const face = <><AutomationAvatar name={row.name} size={20} /><b className="min-w-0 truncate">{row.name}</b></>
        const open = row.appId && onOpenMember ? onOpenMember : null
        return <div key={row.key} role="row" data-link-app={row.appId ?? undefined} className="attention-row">
          <span role="cell" className="attention-member">
            {open && row.appId
              ? <button type="button" onClick={() => open(row.appId!)} className="flex min-w-0 max-w-full items-center gap-2 rounded-md text-left decoration-foreground/30 underline-offset-[3px] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{face}</button>
              : <span className="flex min-w-0 items-center gap-2">{face}</span>}
          </span>
          <span role="cell" className="attention-state"><KindChip kind={row.kind} /></span>
          <span role="cell" title={typeof row.on === 'string' ? row.on : undefined} className="attention-on truncate text-subtle-foreground">{row.on}</span>
          <div role="cell" className="attention-note min-w-0">
            {(row.note || row.action || row.trailing) && <p className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap text-[12.5px] text-subtle-foreground">
              {row.note && <span title={row.noteTitle ?? (typeof row.note === 'string' ? markdownPreview(row.note) : undefined)} className="min-w-0 truncate">{typeof row.note === 'string' ? plainLine(row.note) : row.note}</span>}
              {row.note && row.action && <AttentionDot />}
              {row.action && <span className="shrink-0">{row.action}</span>}
              {row.trailing && <span className="ml-auto shrink-0 text-right">{row.trailing}</span>}
            </p>}
            {row.below}
          </div>
        </div>
      })}
    </div>
    {footer && <div className={`flex items-center gap-2 border-t border-border-soft text-[12.5px]`}>{footer}</div>}
  </section>
}
