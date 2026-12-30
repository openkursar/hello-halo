import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type Active, type Over } from '@dnd-kit/core'
import { hasSortableData, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Check, GripVertical, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { CATEGORY_SEARCH_THRESHOLD, CategoryChoices, CategorySearch, type CategoryGroups } from './CategoryMenu'

import type { SidebarCandidate as CategoryItem } from '../../stores/sidebar-candidates.store'
import { MAX_ORGANIZATION_MOVES, type Category as Group } from '../../../shared/types/conversation-categories'

export type CategorySelection = { item: CategoryItem; revision?: string }
export type CategoryDialogMode =
  | { kind: 'manage' }
  | { kind: 'create'; selection: CategorySelection[]; revision?: string }

interface CategoryDialogProps {
  mode: CategoryDialogMode
  groups: readonly Group[]
  revision?: string
  items: readonly CategoryItem[]
  hasMore: boolean
  loading: boolean
  onLoadMore: () => void
  onBulk: () => void
  onQuery?: (query: string, selected: ReadonlySet<string>) => void
  onClose: () => void
  onMove: (selection: CategorySelection[], id: string | null, revision?: string) => Promise<boolean>
  onCreate: (name: string, selection: CategorySelection[], revision?: string) => Promise<boolean>
  onRename: (id: string, expectedName: string, name: string, revision?: string) => Promise<boolean>
  onDelete: (id: string, expectedName: string, expectedCount: number, revision?: string) => Promise<boolean>
  onOrder: (id: string, targetId: string, revision?: string) => Promise<boolean>
}

type EditorTarget = Group | 'new'
type Page = CategoryDialogMode | { kind: 'bulk' | 'destination' }

const button = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-sm border px-3 py-1.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50 sm:min-h-9 sm:px-4'
const secondary = cn(button, 'border-border bg-secondary text-foreground hover:bg-surface-hover')
const primary = cn(button, 'border-primary bg-primary text-primary-foreground enabled:hover:bg-primary-hover')
const quiet = 'rounded-md px-2 py-2 text-[13px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50'
const rowAction = 'flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground enabled:hover:bg-surface-hover enabled:hover:text-foreground disabled:opacity-30 sm:h-8 sm:w-8'
const results = 'min-h-16 overflow-y-auto overscroll-contain -mx-1 px-1'
const empty = 'py-7 text-center text-sm text-muted-foreground'
const actions = 'flex shrink-0 flex-wrap items-center justify-end gap-2'

function DialogHeading({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return <header className="shrink-0 space-y-1.5">
    <div className="flex items-center justify-between gap-x-3">
      <h2 className="min-w-0 break-words text-base font-semibold">{title}</h2>
      {children}
    </div>
    {hint && <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>}
  </header>
}

function categoryNameError(value: string, groups: CategoryGroups, t: (key: string) => string, except?: string) {
  if (!value) return t('Enter a category name.')
  if (Array.from(value).length > 40) return t('Use 40 characters or fewer.')
  const normalize = (text: string) => text.trim().normalize('NFKC').toLowerCase()
  const key = normalize(value)
  if (groups.some(group => group.id !== except && normalize(group.name) === key)) return t('A category with this name already exists.')
}

function CategoryNameEditor({ original, groups, revision, onSave, onFinish }: {
  original?: Group
  groups: CategoryGroups
  revision?: string
  onSave: (value: string, revision?: string, expectedName?: string) => Promise<boolean>
  onFinish: () => void
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const errorId = useId()
  const [name, setName] = useState(original?.name ?? '')
  const [baseline, setBaseline] = useState({ revision, name: original?.name })
  const [review, setReview] = useState(false)
  const current = original && groups.find(group => group.id === original.id)
  useLayoutEffect(() => {
    if (!review) return
    setBaseline({ revision, name: current?.name })
    setReview(false)
  }, [review, revision, current])
  const notice = original && !current ? t('This category was deleted. Your draft is still here.')
    : current && current.name !== original?.name ? t('Current name: {{name}}.', { name: current.name }) : ''
  const [error, setError] = useState('')
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [])
  useLayoutEffect(() => {
    if (!original || error) row.current?.scrollIntoView({ block: 'nearest' })
  }, [original, error])
  const save = async () => {
    const value = name.trim()
    const problem = categoryNameError(value, groups, t, original?.id)
    if (problem) setError(problem)
    else if (original && !current) return
    else if (value !== current?.name && !await onSave(value, baseline.revision, baseline.name)) {
      setReview(true)
      setError(t('Could not save the change. Please try again.'))
    } else return onFinish()
    input.current?.focus({ preventScroll: true })
  }
  return <div ref={row} className="flex min-w-0 flex-1 items-start">
    <div className="mr-1 min-w-0 flex-1">
      <input ref={input} type="text" aria-label={t('Category name')} placeholder={t('Category name')} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
        className={cn('h-9 w-full rounded-md border bg-input px-2 text-base outline-none sm:h-8 sm:text-sm',
          error ? 'border-destructive' : 'border-border focus:border-primary')}
        value={name} onChange={event => { setName(event.target.value); setError('') }} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); save() }
        }} />
      {(error || notice) && <p id={errorId} role="alert" className="mt-1 break-words text-xs text-foreground">{[notice, error].filter(Boolean).join(' ')}</p>}
    </div>
    <button type="button" disabled={!!original && !current} className={cn(rowAction, 'text-primary')} title={t('Save')} aria-label={t('Save')} onClick={save}><Check aria-hidden className="h-4 w-4" /></button>
    <button type="button" className={rowAction} title={t('Cancel')} aria-label={t('Cancel')} onClick={onFinish}><X aria-hidden className="h-4 w-4" /></button>
  </div>
}

interface CategoryRowActions {
  onEdit: (group: Group) => void
  onDelete: (group: Group) => void
}

function SortableCategory({ group, selected, disabled, onEdit, onDelete, children }: CategoryRowActions & {
  group: Group
  selected: boolean
  disabled: boolean
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const { id, name } = group
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled })
  const label = t('Reorder: {{name}}', { name })
  return <div ref={setNodeRef} data-category-id={id} data-sorting={isDragging || undefined}
    style={{ transform: CSS.Translate.toString(transform), transition }}
    className={cn('relative flex items-center rounded-lg py-1 pr-1 hover:bg-secondary', selected && 'bg-secondary', isDragging && 'z-10 bg-secondary shadow-soft')}>
    <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} disabled={disabled}
      aria-label={label} aria-roledescription={undefined} title={disabled ? undefined : label}
      className={cn(rowAction, 'mr-1 self-start text-subtle-foreground enabled:touch-none enabled:cursor-grab enabled:active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary')}>
      <GripVertical aria-hidden className="h-4 w-4" />
    </button>
    {children ?? <>
      <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
      <button type="button" className={rowAction} data-initial={selected ? '' : undefined} title={t('Rename: {{name}}', { name })}
        onClick={() => onEdit(group)}><Pencil className="h-3.5 w-3.5" /></button>
      <button type="button" className={cn(rowAction, 'enabled:hover:bg-destructive/10 enabled:hover:text-destructive')} title={t('Delete category: {{name}}', { name })}
        onClick={() => onDelete(group)}><Trash2 className="h-3.5 w-3.5" /></button>
    </>}
  </div>
}

interface CategoryManagerProps extends Pick<CategoryDialogProps, 'groups' | 'revision' | 'onOrder' | 'onRename' | 'onClose' | 'onCreate'> {
  highlight?: EditorTarget
  editing?: EditorTarget
  onEdit: (target: EditorTarget) => void
  onFinish: () => void
  onBulk: () => void
  onDelete: (group: Group) => void
}

function CategoryManager({ groups, revision, highlight, editing, onOrder, onEdit, onRename, onFinish, onDelete, onBulk, onCreate, onClose }: CategoryManagerProps) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [failed, setFailed] = useState(false)
  const query = search.trim().toLowerCase()
  const creating = editing === 'new'
  const renaming = creating ? undefined : editing
  const dragRevision = useRef<string>()
  const filtered = useMemo(() => {
    const matches = query ? groups.filter(group => group.id === renaming?.id || group.name.toLowerCase().includes(query)) : groups
    return renaming && !matches.some(group => group.id === renaming.id) ? [...matches, renaming] : matches
  }, [groups, query, renaming])
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const ids = useMemo(() => filtered.map(group => group.id), [filtered])
  const position = (active: Active, target: Active | Over | null = active) => {
    if (!hasSortableData(active) || !hasSortableData(target)) return
    return t('{{name}}: {{position}} of {{total}}', {
      name: filtered[active.data.current.sortable.index]?.name, position: target.data.current.sortable.index + 1, total: filtered.length,
    })
  }
  return <>
    <DialogHeading title={t('Manage categories')} hint={t('Only you see these categories.')}>
      <button type="button" className={rowAction} onClick={onClose} aria-label={t('Close')} title={t('Close')}><X aria-hidden className="h-4 w-4" /></button>
    </DialogHeading>
    {(groups.length > CATEGORY_SEARCH_THRESHOLD || search) && <CategorySearch label={t('Search categories')} value={search} onChange={setSearch} />}
    <div className={results}>
      <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[({ transform }) => ({ ...transform, x: 0 })]}
        accessibility={{
          screenReaderInstructions: { draggable: t('Press Space to pick up, use the arrow keys to move, then Space to drop or Escape to cancel.') },
          announcements: {
            onDragStart: ({ active }) => position(active),
            onDragOver: ({ active, over }) => position(active, over),
            onDragEnd: () => undefined,
            onDragCancel: () => t('Cancelled'),
          },
        }}
        onDragStart={() => { dragRevision.current = revision }}
        onDragEnd={async ({ active, over }) => {
          if (!query && over && active.id !== over.id) setFailed(!await onOrder(String(active.id), String(over.id), dragRevision.current))
        }}>
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          {filtered.map(group => <SortableCategory key={group.id} group={group}
            selected={highlight !== 'new' && group.id === highlight?.id} disabled={!!editing || !!query || groups.length < 2} onEdit={onEdit} onDelete={onDelete}>
            {group.id === renaming?.id ? <CategoryNameEditor original={renaming} groups={groups} revision={revision} onSave={(value, base, expected) => onRename(group.id, expected ?? group.name, value, base)} onFinish={onFinish} /> : null}
          </SortableCategory>)}
        </SortableContext>
      </DndContext>
      {creating && <div className="flex items-start rounded-lg bg-secondary py-1 pr-1">
        <span aria-hidden className={cn(rowAction, 'mr-1')}><Plus className="h-4 w-4" /></span>
        <CategoryNameEditor groups={groups} revision={revision} onSave={(value, base) => onCreate(value, [], base)} onFinish={onFinish} />
      </div>}
      {!creating && !filtered.length && <p className={empty}>{query ? t('No matching categories') : t('No categories yet. Create one or select conversations to organize together.')}</p>}
    </div>
    {failed && <p role="alert" className="text-xs text-destructive">{t('Could not save the new order. Please try again.')}</p>}
    <footer className={actions}>
      {query && <span className="mr-auto text-xs text-muted-foreground">{t('Clear the search to reorder.')}</span>}
      <div className="flex max-w-full items-stretch justify-end gap-2">
        <button type="button" className={secondary} onClick={onBulk}>{t('Organize conversations in bulk')}</button>
        <button type="button" data-initial={!groups.length || highlight === 'new' ? '' : undefined} className={primary} disabled={creating} onClick={() => onEdit('new')}><Plus aria-hidden className="h-4 w-4 shrink-0" />{t('New category')}</button>
      </div>
    </footer>
  </>
}

function canMove(item: CategoryItem) {
  return !item.hidden && !item.uninstalled
}

function ConversationResults({ rows, names, query, onQuery, selected, onToggle, hasMore, loading, onLoadMore }: Pick<CategoryDialogProps, 'loading' | 'hasMore' | 'onLoadMore'> & {
  rows: readonly CategoryItem[]
  names: ReadonlyMap<string, string>
  query: string
  onQuery: (query: string) => void
  selected: ReadonlyMap<string, CategorySelection>
  onToggle: (rows: readonly CategoryItem[], checked: boolean) => void
}) {
  const { t } = useTranslation()
  const [limit, setLimit] = useState(80)
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return rows
    return rows.filter(row => [row.title, row.source, row.categoryId && names.get(row.categoryId)].some(text => text?.toLowerCase().includes(needle)))
  }, [rows, query, names])
  const all = !!matches.length && matches.every(row => selected.has(row.key))
  return <>
    <CategorySearch label={t('Search by title, source or category')} value={query} onChange={value => { setLimit(80); onQuery(value) }} />
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2">
      <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">{t('{{selected}} selected · {{matches}} matches', { selected: selected.size, matches: matches.length })}</span>
      <button type="button" disabled={!matches.length} onClick={() => onToggle(matches, !all)} className={quiet}>
        {all ? t('Deselect results') : t('Select all results')}
      </button>
    </div>
    <div key={query} className={results}>
      {matches.slice(0, limit).map(row => {
        const description = [row.source, row.pinned && t('Pinned'), row.categoryId && names.get(row.categoryId)].filter(Boolean).join(' · ')
        return <label key={row.key} className={cn('flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-secondary focus-within:bg-secondary', selected.has(row.key) && 'bg-primary/10')}>
          <input type="checkbox" aria-label={t('Select: {{title}}', { title: row.title })} checked={selected.has(row.key)}
            className="h-4 w-4 shrink-0 accent-primary" onChange={event => onToggle([row], event.target.checked)} />
          <span className="min-w-0 flex-1">
            <span className="block truncate" title={row.title}>{row.title}</span>
            <span className="block truncate text-xs text-muted-foreground" title={description}>{description}</span>
          </span>
        </label>
      })}
      {!matches.length && <p className={empty}>{loading ? t('Loading…') : t('No matching conversations')}</p>}
      {matches.length > limit && <button type="button" className={cn(quiet, 'w-full')} onClick={() => setLimit(limit + 80)}>{t('Show more')}</button>}
    </div>
    {hasMore && <button type="button" disabled={loading} className={cn(quiet, 'shrink-0 self-center')} onClick={onLoadMore}>
      {loading ? t('Loading…') : t('Load more')}
    </button>}
  </>
}

export function CategoryDialog(props: CategoryDialogProps) {
  const { mode, groups, items, revision, onClose, onCreate, onRename, onMove, onDelete } = props
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const errorId = useId()
  const [page, setPage] = useState<Page>(mode)
  const [highlight, setHighlight] = useState<EditorTarget>()
  const [editing, setEditing] = useState<EditorTarget>()
  const [deleting, setDeleting] = useState<Group & { revision?: string }>()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Map<string, CategorySelection>>(() => new Map())
  const [review, setReview] = useState<'move' | 'delete'>()
  const [changed, setChanged] = useState<CategoryItem[]>([])
  const [unavailable, setUnavailable] = useState<CategoryItem[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const names = useMemo(() => new Map(groups.map(group => [group.id, group.name])), [groups])
  const bulk = page.kind === 'bulk'
  const rows = useMemo(() => bulk ? items.filter(canMove) : [], [items, bulk])

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useLayoutEffect(() => {
    if (editing) return
    const element = dialog.current!
    const initial = element.querySelector<HTMLElement>('[data-initial]') ?? element.querySelector<HTMLElement>('input, [role^="menuitem"]:enabled')
    if (initial) {
      initial.focus({ preventScroll: true })
      initial.scrollIntoView({ block: 'nearest' })
      if (initial instanceof HTMLInputElement && initial.type === 'text') initial.select()
    } else element.focus()
  }, [page.kind, editing])

  const show = (next: Page) => {
    setError('')
    setName('')
    setEditing(undefined)
    setPage(next)
  }
  const back = () => {
    if (deleting) { setDeleting(undefined); setError('') }
    else if (editing) setEditing(undefined)
    else if (page.kind === 'destination') show({ kind: 'bulk' })
    else if (page.kind === 'create' && mode.kind === 'manage') show({ kind: groups.length ? 'destination' : 'bulk' })
    else if (page.kind === 'bulk') show(mode)
    else onClose()
  }
  const toggle = (matches: readonly CategoryItem[], checked: boolean) => {
    setError('')
    setSelected(previous => {
      const next = new Map(previous)
      for (const item of matches) {
        if (!checked) next.delete(item.key)
        else if (!next.has(item.key)) next.set(item.key, { item, revision })
      }
      return next
    })
  }
  const selection = useMemo(() => page.kind === 'create' ? page.selection : page.kind === 'destination' ? Array.from(selected.values()) : [], [page, selected])
  // Freeze the refreshed facts once for a deliberate retry, not on later notifications.
  useLayoutEffect(() => {
    if (!review || (review === 'move' && props.loading)) return
    setReview(undefined)
    if (review === 'delete') {
      const current = groups.find(group => group.id === deleting?.id)
      if (current) setDeleting({ ...current, revision })
      else { setDeleting(undefined); setError(t('This category is no longer available.')) }
      return
    }
    const available = new Map(items.filter(canMove).map(item => [item.key, item]))
    const changes: CategoryItem[] = []
    const refreshed = selection.map(entry => {
      const item = available.get(entry.item.key)
      if (!item) return entry
      if (item.categoryId !== entry.item.categoryId) changes.push(item)
      return { item, revision }
    })
    setUnavailable(selection.filter(({ item }) => !available.has(item.key)).map(({ item }) => item))
    setChanged(changes)
    setSelected(new Map(refreshed.map(entry => [entry.item.key, entry])))
    if (page.kind === 'create') setPage({ ...page, selection: refreshed, revision })
  }, [review, revision, items, groups, deleting, selection, page, props.loading])
  const moveFailed = () => {
    setReview('move')
    setError(t('Could not move the selected conversations. Review the selection and try again.'))
  }
  const save = async () => {
    if (page.kind !== 'create') return
    const value = name.trim()
    const problem = categoryNameError(value, groups, t)
    if (problem) return setError(problem)
    if (!await onCreate(value, selection, page.revision)) return moveFailed()
    onClose()
  }
  const move = async (id: string | null) => {
    if (id !== null && !names.has(id)) return setError(t('This category changed. Go back and try again.'))
    if (await onMove(selection, id, revision)) onClose()
    else moveFailed()
  }
  const current = selection[0]?.item.categoryId
  const moving = page.kind === 'create' && selection.length > 0
  const title = page.kind === 'manage' ? t('Manage categories')
    : page.kind === 'create' ? moving ? t('Create a category and move') : t('New category')
    : page.kind === 'destination' ? t('Move to category')
    : t('Organize conversations in bulk')
  const missing = unavailable.filter(item => selected.get(item.key)?.item === item)
  const deselectUnavailable = () => {
    const keys = new Set(missing.map(item => item.key))
    toggle(missing, false)
    if (page.kind === 'create') {
      setPage({ ...page, selection: selection.filter(entry => !keys.has(entry.item.key)) })
    } else if (page.kind === 'destination' && missing.length === selected.size) {
      show({ kind: 'bulk' })
    }
    setUnavailable([])
  }
  const feedback = <>
    {!!missing.length && <div className="space-y-1 text-xs">
      <p>{t('Unavailable conversations ({{count}})', { count: missing.length })}</p>
      <ul className="max-h-24 overflow-y-auto break-words text-muted-foreground">
        {missing.map(item => <li key={item.key}>{item.title}</li>)}
      </ul>
      <button type="button" className={cn(quiet, 'text-primary')} onClick={deselectUnavailable}>{t('Deselect unavailable conversations')}</button>
    </div>}
    {error && <p id={errorId} role="alert" className="text-xs text-destructive">{error}</p>}
    {!!changed.length && !!selection.length && <div className="max-h-32 overflow-y-auto break-words text-xs text-muted-foreground">
      {changed.map(item => selected.has(item.key) && <p key={item.key}>{t('{{title}} is now in {{category}}.', { title: item.title, category: item.categoryId ? names.get(item.categoryId) : t('Uncategorized') })}</p>)}
    </div>}
  </>

  return createPortal(<dialog ref={dialog} data-category-layer="" aria-label={title}
    onCancel={event => { event.preventDefault(); back() }}
    onKeyDown={event => {
      if (deleting) return
      // During a drag the document sensor owns these keys, including Escape.
      if (!editing && event.currentTarget.querySelector('[data-sorting]')) {
        if (event.key === 'Escape') event.preventDefault()
        return
      }
      event.stopPropagation()
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      if (event.key === 'Escape') { event.preventDefault(); back() }
    }}
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) back() }}
    className={cn('no-drag m-auto w-[calc(100%-1.5rem)] rounded-2xl border border-border bg-popover p-0 text-sm text-popover-foreground shadow-pop backdrop:bg-foreground/20 theme-dark:backdrop:bg-background/65',
      bulk || page.kind === 'manage' ? 'max-w-xl' : 'max-w-sm',
      deleting && '[&_[role=alertdialog]]:max-w-[min(24rem,calc(100vw-3.5rem))] [&_[role=alertdialog]]:[overflow-wrap:anywhere]')}>
    <div className="flex max-h-[min(42rem,calc(100dvh-2rem))] flex-col gap-3 overflow-y-auto p-4 sm:gap-4 sm:p-5">
      {page.kind === 'manage' && <CategoryManager groups={groups} revision={revision} highlight={highlight} onOrder={props.onOrder} onClose={onClose}
        editing={editing} onEdit={target => { setHighlight(target); setEditing(target) }} onRename={onRename} onFinish={back}
        onDelete={group => { setError(''); setDeleting({ ...group, revision }) }} onCreate={onCreate}
        onBulk={() => { props.onBulk(); setQuery(''); setSelected(new Map()); setChanged([]); setUnavailable([]); show({ kind: 'bulk' }) }} />}
      {page.kind === 'manage' && !deleting && feedback}
      {bulk && <>
        <DialogHeading title={title} hint={t('Pinned conversations stay pinned when you move them.')} />
        <ConversationResults rows={rows} names={names} query={query} onQuery={value => { setQuery(value); props.onQuery?.(value, new Set(selected.keys())) }} selected={selected}
          onToggle={toggle} loading={props.loading} hasMore={props.hasMore} onLoadMore={props.onLoadMore} />
        {feedback}
        <footer className={actions}>
          <button type="button" className={secondary} onClick={back}>{t('Cancel')}</button>
          <button type="button" className={primary} disabled={!selected.size} onClick={() => {
            if (selected.size > MAX_ORGANIZATION_MOVES) return setError(t('Select up to {{count}} conversations at a time.', { count: MAX_ORGANIZATION_MOVES }))
            show(groups.length ? { kind: 'destination' } : { kind: 'create', selection: Array.from(selected.values()), revision })
          }}>{t('Move to category')}</button>
        </footer>
      </>}
      {page.kind === 'destination' && <>
        <DialogHeading title={title} hint={t('Choose where to move the selected conversations ({{count}}).', { count: selected.size })} />
        <CategoryChoices groups={groups} current={selection.every(({ item }) => item.categoryId === current) ? current : undefined}
          allowRemove={selection.some(({ item }) => !!item.categoryId)} onMove={move} onCreate={() => show({ kind: 'create', selection, revision })} />
        {feedback}
        <footer className={actions}><button type="button" className={secondary} onClick={back}>{t('Back')}</button></footer>
      </>}
      {page.kind === 'create' && <>
        <DialogHeading title={title} hint={moving ? t('Conversations to move: {{count}}. Only your sidebar changes.', { count: selection.length }) : undefined} />
        <input type="text" aria-label={t('Category name')} placeholder={t('Category name')} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          className="h-10 w-full shrink-0 rounded-lg border border-border bg-input px-3 text-base focus:border-primary focus:outline-none sm:h-9 sm:text-sm"
          value={name} onChange={event => { setName(event.target.value); setError('') }} onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); save() }
          }} />
        {feedback}
        <footer className={actions}>
          <button type="button" className={secondary} onClick={back}>{t('Cancel')}</button>
          <button type="button" className={primary} onClick={save}>{moving ? t('Create and move') : t('Create')}</button>
        </footer>
      </>}
    </div>
    {deleting && <ConfirmDialog
      title={t('Delete “{{name}}”?', { name: deleting.name })}
      message={t('Only the category will be deleted. All linked conversations ({{count}}) will be kept.', { count: deleting.count ?? 0 })}
      details={error ? feedback : undefined}
      cancelLabel={t('Cancel')} confirmLabel={t('Delete category')} confirmOnEnter={false}
      onCancel={back} onConfirm={async () => {
        if (await onDelete(deleting.id, deleting.name, deleting.count ?? 0, deleting.revision)) back()
        else {
          setReview('delete')
          setError(t('Could not confirm deletion. Review the category before trying again.'))
        }
      }} />}
  </dialog>, document.body)
}
