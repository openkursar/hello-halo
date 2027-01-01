import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Search, X } from 'lucide-react'
import { messageSummaryText } from '../../../shared/content-reference'
import { useTranslation } from '../../i18n'
import type { TranscriptRows } from './transcript'

export const PROMPT_HEIGHT = 44
export const SEARCH_HEIGHT = 40

interface Props {
  rows: TranscriptRows
  initial: number
  height: number
  searchable: boolean
  mobile: boolean
  label: (index: number) => string
  choose: (index: number) => void
}

function promptText(rows: TranscriptRows, index: number) {
  const { content, metadata } = rows.messages[rows.prompts[index]]
  if (metadata?.references?.length || content.includes('</attached_paths>')) {
    return messageSummaryText(content, metadata?.references)
  }
  return content
}

function findPrompts(rows: TranscriptRows, query: string, firstOnly = false) {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  const hits: { index: number; offset: number }[] = []
  for (let index = 0; index < rows.prompts.length; index++) {
    const offset = promptText(rows, index).search(pattern)
    if (offset < 0) continue
    hits.push({ index, offset })
    if (firstOnly) break
  }
  return hits
}

function excerpt(text: string, offset: number, length: number) {
  const end = offset + length
  const before = text.slice(Math.max(0, offset - 16), offset)
  return <>
    {offset > 8 ? `…${Array.from(before).slice(-7).join('')}` : before}
    <mark className="rounded-sm bg-primary/20 text-foreground">{text.slice(offset, end)}</mark>
    {text.slice(end, end + 160)}
  </>
}

export function PromptPicker({ rows, initial, height, searchable, mobile, label, choose }: Props) {
  const { t } = useTranslation()
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const term = searchable ? query.trim() : ''
  const [filter, setFilter] = useState('')
  const pending = composing || term !== filter
  const moveOnFilter = useRef(0)
  useEffect(() => {
    if (composing || term === filter) return
    const timer = setTimeout(() => setFilter(term), 150)
    return () => clearTimeout(timer)
  }, [composing, term, filter])
  function changeQuery(value: string) {
    setQuery(value)
    if (!value.trim()) setFilter('')
  }
  const hits = useMemo(() => filter ? findPrompts(rows, filter) : null, [rows, filter])
  const count = hits?.length ?? rows.prompts.length
  const page = height / PROMPT_HEIGHT
  const [cursor, setCursor] = useState(initial)
  const [top, setTop] = useState(() => Math.min(initial, count - page))
  const unfiltered = useRef({ scroll: initial * PROMPT_HEIGHT, cursor: initial })
  const selected = Math.min(cursor, count - 1)
  const start = Math.max(0, top - 2)
  const end = Math.min(count, top + page + 3)
  const active = !pending && selected >= start && selected < end ? `${id}-${selected}` : undefined
  const name = `${t('Current conversation')} · ${t('Question')}`

  useLayoutEffect(() => {
    const el = list.current!
    const next = Math.min(moveOnFilter.current, Math.max(0, count - 1))
    moveOnFilter.current = 0
    el.scrollTop = filter ? Math.max(0, next + 1 - page) * PROMPT_HEIGHT : unfiltered.current.scroll
    setTop(Math.floor(el.scrollTop / PROMPT_HEIGHT))
    setCursor(filter ? next : unfiltered.current.cursor)
  }, [filter])
  useLayoutEffect(() => {
    const target = !mobile && searchable && window.matchMedia('(hover: hover)').matches ? input.current : list.current
    target?.focus({ preventScroll: true })
  }, [mobile, searchable])

  function navigate(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || composing || event.nativeEvent.keyCode === 229) {
      event.stopPropagation()
      return
    }
    const editing = event.target === input.current
    if (editing && (event.key === ' ' || ((event.key === 'Home' || event.key === 'End') && query))) return
    const targets: Record<string, number> = { ArrowUp: selected - 1, ArrowDown: selected + 1, Home: 0, End: count - 1 }
    const confirm = event.key === 'Enter' || event.key === ' '
    if (!confirm && !Object.hasOwn(targets, event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (pending) {
      // A key pressed before the debounce expires belongs to the new results.
      if (confirm) {
        const first = findPrompts(rows, term, true)[0]
        if (first) return choose(first.index)
      }
      moveOnFilter.current = event.key === 'ArrowDown' ? 1 : 0
      setFilter(term)
      return
    }
    if (!count) return
    if (confirm) return choose(hits ? hits[selected].index : selected)
    const index = Math.max(0, Math.min(targets[event.key], count - 1))
    setCursor(index)
    if (!hits) unfiltered.current.cursor = index
    const el = list.current!
    const y = index * PROMPT_HEIGHT
    el.scrollTop = Math.min(y, Math.max(el.scrollTop, y + PROMPT_HEIGHT - height))
  }

  return (
    <>
      {searchable && (
        <div className="flex items-center gap-2 border-b border-border-soft px-2 text-muted-foreground" style={{ height: SEARCH_HEIGHT }}>
          <Search size={15} className="shrink-0" aria-hidden="true" />
          <input ref={input} role="combobox" aria-label={t('Find my messages')} aria-controls={id}
            aria-expanded="true" aria-autocomplete="list" aria-activedescendant={active}
            placeholder={t('Find my messages')} autoComplete="off" spellCheck={false} maxLength={256}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            value={query} onChange={event => changeQuery(event.target.value)} onKeyDown={navigate}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
          {query && <button type="button" aria-label={t('Clear search')} className="-mr-1 grid size-8 place-items-center rounded-lg hover:bg-surface-hover"
            onClick={() => { changeQuery(''); input.current?.focus({ preventScroll: true }) }}><X size={14} /></button>}
        </div>
      )}
      <div id={id} role="listbox" aria-label={name} aria-activedescendant={active} aria-busy={pending}
        tabIndex={searchable ? -1 : 0} ref={list} className="overflow-y-auto overscroll-contain outline-none" style={{ height }}
        onScroll={event => {
          const scroll = event.currentTarget.scrollTop
          if (!hits) unfiltered.current.scroll = scroll
          setTop(Math.floor(scroll / PROMPT_HEIGHT))
        }} onKeyDown={navigate}>
        {!count && !pending && <div role="status" className="p-4 text-center text-sm text-muted-foreground">{t('No matches')}</div>}
        <div className={pending ? 'pointer-events-none opacity-50' : ''} style={{ height: count * PROMPT_HEIGHT, paddingTop: start * PROMPT_HEIGHT }}>
          {Array.from({ length: end - start }, (_, offset) => {
            const i = start + offset
            const hit = hits?.[i]
            const index = hit?.index ?? i
            return (
              <div key={i} id={`${id}-${i}`} role="option" aria-selected={selected === i} aria-posinset={i + 1} aria-setsize={count}
                onClick={() => { if (!pending) choose(index) }} style={{ height: PROMPT_HEIGHT }}
                className="flex cursor-pointer items-center gap-3 rounded-lg px-2 text-left text-sm hover:bg-surface-hover aria-selected:bg-muted aria-selected:ring-1 aria-selected:ring-inset aria-selected:ring-ring">
                <span className="text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                <span className="truncate" dir="auto">{hit ? excerpt(promptText(rows, index), hit.offset, filter.length) : label(index)}</span>
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}
