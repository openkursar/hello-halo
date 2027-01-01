import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronLeft, ChevronRight, Folder, FolderInput, FolderMinus, FolderPlus, Search } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

export type CategoryGroups = readonly { id: string; name: string }[]

interface CategoryMenuProps {
  groups: CategoryGroups
  current?: string
  onMove: (id: string | null) => void
  onCreate: () => void
  onClose: () => void
}

const itemClass = 'flex w-full items-center gap-2 px-3 py-2.5 sm:py-1.5 text-left text-sm transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none'
const iconClass = 'h-3.5 w-3.5 shrink-0'
export const CATEGORY_SEARCH_THRESHOLD = 6

export function CategorySearch({ label, value, onChange }: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return <label className="flex shrink-0 items-center gap-2 rounded-lg border border-border bg-input px-2.5 focus-within:border-primary">
    <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
    <input type="search" aria-label={label} placeholder={label} value={value} onChange={event => onChange(event.target.value)}
      className="h-9 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:h-8 sm:text-sm" />
  </label>
}

function navigateChoices(event: KeyboardEvent<HTMLDivElement>) {
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
  const search = event.target instanceof HTMLInputElement
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && !(search && event.key === 'Enter')) return
  event.preventDefault()
  event.stopPropagation()
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
  if (event.key === 'Enter') {
    event.currentTarget.querySelector<HTMLButtonElement>('[data-category-option]:enabled')?.click()
    return
  }
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const next = event.key === 'ArrowDown' ? index + 1 : index <= 0 ? buttons.length - 1 : index - 1
  buttons[next % buttons.length]?.focus()
}

export function CategoryChoices({ groups, current, onMove, onCreate, allowRemove = false }: Omit<CategoryMenuProps, 'onClose'> & {
  allowRemove?: boolean
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const searchable = groups.length > CATEGORY_SEARCH_THRESHOLD
  const query = searchable ? search.trim().toLowerCase() : ''
  const matches = query ? groups.filter(group => group.name.toLowerCase().includes(query)) : groups
  return <div className="flex min-h-0 flex-col" role="menu" aria-label={t('Move to category')} onKeyDown={navigateChoices}>
    {searchable && <div className="shrink-0 px-2 pb-1 pt-1">
      <CategorySearch label={t('Search categories')} value={search} onChange={setSearch} />
    </div>}
    {groups.length > 0 && <div className="min-h-0 overflow-y-auto overscroll-contain">
      {matches.map(group => <button type="button" key={group.id} data-category-option="" role="menuitemradio"
        aria-checked={current === group.id} disabled={current === group.id} title={group.name}
        onClick={() => onMove(group.id)} className={cn(itemClass, 'disabled:text-muted-foreground disabled:hover:bg-transparent')}>
        <Folder aria-hidden className={iconClass} /><span className="flex-1 truncate">{group.name}</span>
        {current === group.id && <Check aria-hidden className={iconClass} />}
      </button>)}
      {!matches.length && <p className="px-3 py-4 text-center text-xs text-muted-foreground">{t('No matching categories')}</p>}
    </div>}
    <div className={cn('shrink-0', groups.length > 0 && 'mt-1 border-t border-border-soft pt-1')}>
      <button type="button" role="menuitem" className={itemClass} onClick={onCreate}><FolderPlus aria-hidden className={iconClass} />{t('New category')}</button>
      {allowRemove && <button type="button" role="menuitem" className={itemClass} onClick={() => onMove(null)}><FolderMinus aria-hidden className={iconClass} />{t('Remove from category')}</button>}
    </div>
  </div>
}

export function CategoryMenu({ groups, current, onMove, onCreate, onClose }: CategoryMenuProps) {
  const { t } = useTranslation()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const restoreFocus = useRef(false)
  const touched = useRef(false)
  const timer = useRef<number>()
  const departure = useRef<{ x: number; y: number }>()
  const [openedBy, setOpenedBy] = useState<'hover' | 'touch' | 'click' | null>(null)
  const [compact, setCompact] = useState(false)
  const open = openedBy !== null

  const cancelTimer = useCallback(() => {
    window.clearTimeout(timer.current)
    departure.current = undefined
  }, [])
  const close = useCallback((restore: boolean) => {
    cancelTimer()
    setOpenedBy(null)
    setCompact(false)
    restoreFocus.current = restore
  }, [cancelTimer])
  const delayClose = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => close(!!panel.current?.contains(document.activeElement)), 300)
  }, [close])
  const move = (target: string | null) => { onMove(target); onClose() }
  const create = () => { onCreate(); onClose() }

  useLayoutEffect(() => cancelTimer, [cancelTimer])

  useLayoutEffect(() => {
    const button = trigger.current
    const root = button?.closest<HTMLElement>('[role="menu"]') ?? button?.parentElement
    const menu = panel.current
    if (!open && restoreFocus.current) {
      restoreFocus.current = false
      button?.focus({ preventScroll: true })
    }
    if (!open || !button || !root || !menu) return
    const visibility = root.style.visibility
    const place = () => {
      const anchor = root.getBoundingClientRect()
      const { width, height } = menu.getBoundingClientRect()
      const gap = 4
      const margin = 8
      const fitsRight = anchor.right + gap + width <= window.innerWidth - margin
      const fitsLeft = anchor.left - gap - width >= margin
      const single = !fitsRight && !fitsLeft
      if (single && openedBy === 'hover') { close(false); return }
      setCompact(single)
      root.style.visibility = single ? 'hidden' : visibility
      const left = fitsRight ? anchor.right + gap : fitsLeft ? anchor.left - gap - width : anchor.left
      const top = single ? anchor.top : button.getBoundingClientRect().top - gap
      menu.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - margin - width))}px`
      menu.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - margin - height))}px`
    }
    place()
    if (openedBy === 'click') menu.querySelector<HTMLElement>('input, [role^="menuitem"]:enabled')?.focus({ preventScroll: true })
    else if (openedBy === 'touch') menu.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(root)
    observer.observe(menu)
    root.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      root.removeEventListener('scroll', place)
      root.style.visibility = visibility
    }
  }, [open, openedBy, close])

  useLayoutEffect(() => {
    if (!open) return
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      close(true)
    }
    const pointerMove = (event: globalThis.PointerEvent) => {
      const from = departure.current
      if (!from || !panel.current || event.pointerType === 'touch') return
      // Keep the submenu alive while the pointer crosses neighboring commands toward its near edge.
      const rect = panel.current.getBoundingClientRect()
      const edge = from.x < rect.left ? rect.left : rect.right
      const progress = (event.clientX - from.x) / (edge - from.x)
      if (progress > 0 && progress <= 1 && event.clientY >= from.y + (rect.top - from.y) * progress - 10
        && event.clientY <= from.y + (rect.bottom - from.y) * progress + 10) delayClose()
    }
    window.addEventListener('keydown', keydown, true)
    document.addEventListener('pointermove', pointerMove)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      document.removeEventListener('pointermove', pointerMove)
    }
  }, [open, close, delayClose])

  const leave = (event: PointerEvent) => {
    cancelTimer()
    if (event.pointerType === 'touch' || !open || compact) return
    if (event.currentTarget === trigger.current) departure.current = { x: event.clientX, y: event.clientY }
    else if (panel.current?.querySelector('input') === document.activeElement) return
    delayClose()
  }
  return <>
    <button ref={trigger} type="button" role="menuitem" aria-label={t('Move to category')}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      className={cn(itemClass, open && 'bg-secondary')}
      onPointerEnter={event => {
        cancelTimer()
        if (!open && event.pointerType !== 'touch') timer.current = window.setTimeout(() => setOpenedBy('hover'), 180)
      }} onPointerLeave={leave} onPointerDown={event => { touched.current = event.pointerType === 'touch' }}
      onClick={event => {
        event.stopPropagation()
        cancelTimer()
        setOpenedBy(touched.current && event.detail !== 0 ? 'touch' : 'click')
      }} onKeyDown={event => {
        if (event.key !== 'ArrowRight') return
        event.preventDefault()
        event.stopPropagation()
        cancelTimer()
        setOpenedBy('click')
      }}>
      <FolderInput aria-hidden className={iconClass} />
      <span className="flex-1">{t('Move to category')}</span>
      <ChevronRight aria-hidden className={iconClass} />
    </button>
    {current && <button type="button" role="menuitem" className={itemClass} onClick={event => { event.stopPropagation(); move(null) }}>
      <FolderMinus aria-hidden className={iconClass} />{t('Remove from current category')}
    </button>}
    {open && createPortal(<div ref={panel} id={id} data-category-layer="" tabIndex={-1}
      className="no-drag fixed z-[10000] flex max-h-[min(22rem,calc(100dvh-16px))] w-56 max-w-[calc(100vw-16px)] flex-col rounded-lg border border-border bg-popover py-1 text-popover-foreground shadow-lg outline-none"
      onPointerEnter={cancelTimer} onPointerLeave={leave} onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.key === 'ArrowLeft' && !(event.target instanceof HTMLInputElement)) { event.preventDefault(); close(true) }
      }}>
      {compact && <button type="button" className={cn(itemClass, 'text-muted-foreground')} onClick={() => close(true)}>
        <ChevronLeft aria-hidden className={iconClass} />{t('Back')}
      </button>}
      <CategoryChoices groups={groups} current={current} onMove={move} onCreate={create} />
    </div>, document.body)}
  </>
}
