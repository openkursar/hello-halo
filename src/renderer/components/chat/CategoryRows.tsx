import { ChevronRight } from 'lucide-react'
import { DndContext, MouseSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core'
import type { ReactNode } from 'react'
import { useTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { TaskStatusDot } from '../pulse/TaskStatusDot'
import type { CategoryLine } from './conversation-category-model'

export function ManageCategories({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return <button type="button" onClick={onClick} aria-label={t('Manage categories')} title={t('Manage categories')}
    className="absolute right-[27px] top-1/2 -translate-y-1/2 grid h-[23px] w-[23px] place-items-center rounded-[6px] text-muted-foreground hover:bg-surface-hover hover:text-foreground opacity-0 pointer-events-none group-hover/section:opacity-100 group-hover/section:pointer-events-auto group-has-[:focus-visible]/section:opacity-100 group-has-[:focus-visible]/section:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto">
    <svg aria-hidden="true" className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7h5m4 0h9M3 17h9m4 0h5" />
      <circle cx="10" cy="7" r="2" />
      <circle cx="14" cy="17" r="2" />
    </svg>
  </button>
}

export function CategoryHeader({ row, onToggle }: {
  row: Extract<CategoryLine, { type: 'category-header' }>; onToggle: () => void
}) {
  const { setNodeRef, isOver } = useDroppable({ id: row.group.id })
  return <button ref={setNodeRef} type="button" data-category-id={row.group.id} onClick={onToggle} aria-expanded={row.open} title={row.group.name}
    className={cn('group/category flex h-8 w-full items-center gap-1.5 rounded-sm pl-2.5 pr-2 text-[13px] font-medium text-foreground/80 theme-dark:text-muted-foreground hover:bg-secondary',
      isOver && 'bg-secondary ring-1 ring-inset ring-primary')}>
    <span className="truncate">{row.group.name}</span>
    {row.attention && <TaskStatusDot status={row.attention} size="sm" />}
    <ChevronRight className={cn('ml-auto h-3 w-3 shrink-0 text-subtle-foreground transition-[transform,opacity]',
      row.open && 'rotate-90 opacity-0 group-hover/category:opacity-100 group-focus-visible/category:opacity-100 [@media(hover:none)]:opacity-100')} />
  </button>
}

export function CategoryDragArea({ enabled, children, onMove, onDrag }: { enabled: boolean; children: ReactNode; onMove: (keys: string[], id: string) => void; onDrag: (key?: string) => void }) {
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 6 } }))
  if (!enabled) return <>{children}</>
  return <DndContext sensors={sensors} collisionDetection={pointerWithin}
    onDragStart={({ active }) => onDrag(String(active.id))} onDragCancel={() => onDrag()}
    onDragEnd={({ active, over }) => { onDrag(); if (over) onMove([String(active.id)], String(over.id)) }}>
    {children}
  </DndContext>
}

export function DraggableConversation({ rowKey, children, className }: { rowKey: string; children: ReactNode; className: string }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: rowKey })
  return <div ref={setNodeRef} data-row-key={rowKey} className={cn(className, isDragging && 'opacity-40')}
    onMouseDown={event => {
      const target = event.target as Element
      if (target.closest('input,textarea,form,a,button[title],button[aria-haspopup],button[aria-label]')) return
      listeners?.onMouseDown?.(event)
    }}>{children}</div>
}
