import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronUp, List } from 'lucide-react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/Popover'
import { messageSummaryText } from '../../../shared/content-reference'
import { useTranslation } from '../../i18n'
import { useDismiss } from '../../hooks/useDismiss'
import { PromptPicker, PROMPT_HEIGHT, SEARCH_HEIGHT } from './PromptPicker'
import type { TranscriptRows } from './transcript'

interface Props {
  scroller: HTMLElement
  rows: TranscriptRows
  hasEarlier: boolean
  slot?: HTMLElement | null
  onJump: (row: number) => void
}

const STEP = 12
const MAX_MARKS = 48
const PREVIEW_DELAY = 120

function promptAt(prompts: readonly number[], row: number) {
  let lo = 0
  let hi = prompts.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (prompts[mid] <= row) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 1)
}

function useReadingPosition(scroller: HTMLElement, prompts: readonly number[]) {
  const [current, setCurrent] = useState(prompts.length - 1)
  const [height, setHeight] = useState(0)
  useEffect(() => {
    let frame = 0
    let last = -1
    const update = () => {
      frame = 0
      const remaining = scroller.scrollHeight - scroller.clientHeight
      if (remaining <= 1) return
      let index = prompts.length - 1
      if (remaining - scroller.scrollTop > 2) {
        const box = scroller.getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height * 0.2 + 2)
        const row = hit?.closest<HTMLElement>('[data-transcript-index]')
        if (!row || !scroller.contains(row) || row.ariaHidden) return
        index = promptAt(prompts, Number(row.dataset.transcriptIndex))
      }
      if (index !== last) {
        last = index
        setCurrent(index)
      }
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    const content = scroller.firstElementChild
    const observer = new ResizeObserver(() => {
      const overflows = scroller.scrollHeight > scroller.clientHeight + 1
      setHeight(overflows ? scroller.clientHeight : 0)
      // Once scrollable, don't wake up for every line of a streaming reply.
      if (content) {
        if (overflows) observer.unobserve(content)
        else observer.observe(content)
      }
      schedule()
    })
    observer.observe(scroller)
    scroller.addEventListener('scroll', schedule, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      scroller.removeEventListener('scroll', schedule)
      observer.disconnect()
    }
  }, [scroller, prompts])
  return { current: Math.min(current, prompts.length - 1), height }
}

export const PromptNavigation = memo(function PromptNavigation({ scroller, rows, hasEarlier, onJump, slot }: Props) {
  const { t } = useTranslation()
  const { prompts, messages } = rows
  const { current, height } = useReadingPosition(scroller, prompts)
  const [hover, setHover] = useState<number | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const [picker, setPicker] = useState<{ index: number; y: number } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const rail = useRef<HTMLButtonElement>(null)
  const count = Math.max(1, Math.min(prompts.length, MAX_MARKS, Math.floor((height - 112) / STEP)))
  const active = Math.floor(current * count / prompts.length)
  const first = (mark: number) => Math.ceil(mark * prompts.length / count)
  const label = (index: number) => {
    const message = messages[prompts[index]]
    const text = messageSummaryText(message.content.slice(0, 512), message.metadata?.references).trim()
    if (text) return text.slice(0, 240)
    const task = message.metadata?.task
    if (task) return task.variant === 'team' ? t('Team review') : t('Quick review')
    return message.images?.length ? t('Image') : t('Message')
  }
  useEffect(() => {
    if (hover === null) return
    const timer = setTimeout(() => setPreview(hover), PREVIEW_DELAY)
    return () => clearTimeout(timer)
  }, [hover])
  const point = (mark: number | null) => {
    setHover(mark)
    setPreview(null)
  }
  const close = () => {
    if (slot || root.current?.contains(document.activeElement)) rail.current?.focus({ preventScroll: true })
    setPicker(null)
    point(null)
  }
  const expanded = !slot && (!!picker || preview !== null)
  useDismiss(root, expanded, close)
  useEffect(() => {
    if (!expanded) return
    const keepCanvas = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault()
    }
    document.addEventListener('keydown', keepCanvas, true)
    return () => document.removeEventListener('keydown', keepCanvas, true)
  }, [expanded])
  const choose = (index: number) => {
    close()
    onJump(prompts[index])
  }
  if (!height) return null
  const visible = preview !== null && preview === hover && preview < count && count >= 5 && !picker
  const mark = hover !== null && hover < count ? hover : null
  const compact = count < 5
  const offset = (slot: number) => (slot + 0.5 - count / 2) * STEP
  const searchable = prompts.length > count
  const searchHeight = searchable ? SEARCH_HEIGHT : 0
  const listHeight = PROMPT_HEIGHT * Math.max(1, Math.min(6, prompts.length, Math.floor((height - searchHeight - 40) / PROMPT_HEIGHT)))
  const edge = Math.max(0, (height - listHeight - searchHeight) / 2 - 14)
  const options = picker && (
    <PromptPicker rows={rows} initial={Math.min(picker.index, prompts.length - 1)} height={listHeight}
      searchable={searchable} mobile={!!slot} label={label} choose={choose} />
  )
  if (slot !== undefined) return slot && createPortal(
    <div ref={root} data-testid="prompt-navigation" className="flex">
      <Popover open={!!picker} onOpenChange={open => { if (!open) close() }}>
        <PopoverAnchor>
          <button ref={rail} type="button" aria-label={`${t('Current conversation')} · ${t('Question')}`}
            aria-expanded={!!picker} aria-haspopup="listbox"
            onClick={() => setPicker(picker ? null : { index: current, y: 0 })}
            className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-hover">
            <List className="size-4" />
          </button>
        </PopoverAnchor>
        <PopoverContent align="end" className="w-80 max-w-[calc(100vw-24px)] rounded-xl p-1.5">{options}</PopoverContent>
      </Popover>
    </div>, slot
  )
  return (
    <div ref={root} data-testid="prompt-navigation" className="pointer-events-none absolute inset-x-3 top-1/2 z-10 flex h-0 items-center justify-end"
      onPointerLeave={() => point(null)}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPicker(null) }}>
      <button ref={rail} type="button" aria-label={`${t('Current conversation')} · ${t('Question')}`} aria-expanded={!!picker} aria-haspopup="listbox"
        className="pointer-events-auto flex items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={event => {
          if (picker) return close()
          const target = (event.target as Element).closest<HTMLElement>('[data-mark]')
          const slot = target ? Number(target.dataset.mark) : null
          if (slot !== null && first(slot + 1) === first(slot) + 1) return choose(first(slot))
          point(null)
          setPicker({ index: slot === null ? current : first(slot), y: slot === null ? 0 : offset(slot) })
        }}>
        <span className={`flex h-10 w-6 items-center justify-center text-muted-foreground ${compact ? '' : 'sm:[@media(hover:hover)]:hidden'}`}>
          <List className="size-4" />
        </span>
        {!compact && <span aria-hidden="true" className="hidden w-6 sm:[@media(hover:hover)]:block">
          {Array.from({ length: count }, (_, i) => {
            const distance = mark === null ? Infinity : Math.abs(i - mark)
            const width = [24, 18, 13, 9][distance] ?? (active === i ? 13 : 6)
            return (
              <span key={i} data-mark={i} className="flex h-3 items-center justify-end" onPointerEnter={() => point(i)}>
                <span className={`pointer-events-none h-[2px] w-6 origin-right rounded-full bg-foreground motion-safe:transition-[transform,opacity] motion-safe:duration-100 ${i === preview ? 'opacity-100' : i === active ? 'opacity-60' : distance < 3 ? 'opacity-40' : 'opacity-20'}`}
                  style={{ transform: `scaleX(${width / 24})` }} />
              </span>
            )
          })}
        </span>}
      </button>
      {picker && (
        <div className="pointer-events-auto absolute right-11 w-80 max-w-[calc(100%-44px)] -translate-y-1/2 rounded-xl border border-border-soft bg-popover p-1.5 text-popover-foreground shadow-pop"
          style={{ top: Math.min(edge, Math.max(-edge, picker.y)) }}>
          {options}
        </div>
      )}
      {visible && (
        <div data-testid="prompt-preview" className="pointer-events-auto absolute right-8 w-80 max-w-[calc(100%-32px)] after:absolute after:inset-y-0 after:left-full after:w-2.5 -translate-y-1/2 rounded-xl border border-border-soft bg-popover px-3 py-2 text-sm leading-5 text-popover-foreground shadow-pop"
          style={{ top: offset(preview) }}>
          <div className="line-clamp-3 break-words" dir="auto">{label(first(preview))}</div>
          {first(preview + 1) - first(preview) > 1 && <div className="mt-1 text-xs tabular-nums text-muted-foreground">{first(preview) + 1}–{first(preview + 1)}</div>}
          {hasEarlier && preview === 0 && <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"><ChevronUp className="size-3" />{t('Older messages')}</div>}
        </div>
      )}
    </div>
  )
})
