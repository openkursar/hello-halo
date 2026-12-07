import type { ReactNode } from 'react'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from '../../../i18n'

/** The same chevron button that folds the conversation's artifact rail, so a side column closes the same way everywhere. */
const CLOSE_BUTTON = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-faint-foreground transition-colors ease-halo hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

/** Folds the side panel away to the right and gives the list its full width back. */
export function PanelClose({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  return <button onClick={onClose} aria-label={t('Close details')} title={`${t('Close details')} · Esc`} className={CLOSE_BUTTON}>
    <ChevronRight className="h-4 w-4" aria-hidden="true" />
  </button>
}

/** The top of a side panel: a way back to what opened it, a way out, and the panel's own action. */
export function PanelBar({ docked, backTo, onBack, onClose, children }: {
  docked: boolean
  /** What the back arrow returns to, when this panel was opened from another one. */
  backTo?: string
  onBack: () => void
  onClose: () => void
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const back = backTo ?? (docked ? null : t('Back'))
  return <div className="flex min-h-12 shrink-0 items-center gap-1 px-3">
    {back !== null && <button onClick={backTo ? onBack : onClose} className="inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-[13px] text-subtle-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
      <ArrowLeft size={15} className="shrink-0" aria-hidden="true" /><span className="truncate">{back}</span>
    </button>}
    <div className="ml-auto flex min-w-0 items-center justify-end gap-1">
      {children}
      {docked && <PanelClose onClose={onClose} />}
    </div>
  </div>
}
