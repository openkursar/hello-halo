/**
 * Popover — reusable floating content panel.
 *
 * Compound component API (Popover + PopoverTrigger + PopoverContent).
 * Supports controlled and uncontrolled open state.
 *
 * Features:
 *   - Portal rendering (escapes stacking context)
 *   - Viewport collision detection with auto-flip
 *   - Follows its trigger while the page scrolls or resizes; closes once the trigger is out of sight
 *   - Click-outside and Escape to dismiss
 *   - Keyboard accessible trigger (Enter / Space)
 *   - Scale-in entry animation
 *   - Configurable alignment and side offset
 */

import {
  createContext,
  useContext,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '../../lib/utils'

// ============================================
// Context
// ============================================

interface PopoverContextValue {
  open: boolean
  setOpen: (open: boolean) => void
  triggerRef: React.RefObject<HTMLDivElement>
}

const PopoverCtx = createContext<PopoverContextValue | null>(null)

function usePopoverCtx() {
  const ctx = useContext(PopoverCtx)
  if (!ctx) throw new Error('Popover compound components must be used within <Popover>')
  return ctx
}

// ============================================
// Popover (root)
// ============================================

interface PopoverProps {
  /** Controlled open state */
  open?: boolean
  /** Callback when open state changes */
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}

export function Popover({ open: controlled, onOpenChange, children }: PopoverProps) {
  const [internal, setInternal] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null!)

  const open = controlled ?? internal
  const setOpen = onOpenChange ?? setInternal

  return (
    <PopoverCtx.Provider value={{ open, setOpen, triggerRef }}>
      {children}
    </PopoverCtx.Provider>
  )
}

// ============================================
// PopoverTrigger
// ============================================

/** Position a controlled popover at a control that supplies its own interaction. */
export function PopoverAnchor({ children }: { children: ReactNode }) {
  const { triggerRef } = usePopoverCtx()
  return <div ref={triggerRef} className="inline-flex shrink-0">{children}</div>
}

interface PopoverTriggerProps {
  children: ReactNode
  className?: string
  /** Tooltip text; also used as the accessible name for icon-only triggers */
  title?: string
  /** Accessible name without a native tooltip, for triggers whose popover already explains them */
  ariaLabel?: string
}

export function PopoverTrigger({ children, className, title, ariaLabel }: PopoverTriggerProps) {
  const { setOpen, open, triggerRef } = usePopoverCtx()

  return (
    <div
      ref={triggerRef}
      role="button"
      tabIndex={0}
      title={title}
      aria-label={ariaLabel ?? title}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          setOpen(!open)
        }
      }}
      className={cn('inline-flex', className)}
    >
      {children}
    </div>
  )
}

// ============================================
// PopoverContent
// ============================================

interface PopoverContentProps {
  children: ReactNode
  /** Horizontal alignment relative to trigger */
  align?: 'start' | 'center' | 'end'
  /** Which side of the trigger to appear on */
  side?: 'top' | 'bottom'
  /** Gap between trigger and content (px) */
  sideOffset?: number
  className?: string
  /** Intercept outside input above embedded documents, whose events cannot bubble here. */
  dismissOverlay?: boolean
  /** Constrain the panel to the visible part of a trigger ancestor on narrow screens. */
  narrowBoundary?: string
  /** The content is portalled out of the trigger's tree, so hover-driven triggers track it here. */
  onPointerEnter?: (e: React.PointerEvent<HTMLDivElement>) => void
  onPointerLeave?: (e: React.PointerEvent<HTMLDivElement>) => void
}

export function PopoverContent({
  children,
  align = 'start',
  side = 'bottom',
  sideOffset = 4,
  className,
  dismissOverlay = false,
  narrowBoundary,
  onPointerEnter,
  onPointerLeave,
}: PopoverContentProps) {
  const { open, setOpen, triggerRef } = usePopoverCtx()
  const contentRef = useRef<HTMLDivElement>(null!)
  const [pos, setPos] = useState({ top: 0, left: 0 })
  const [ready, setReady] = useState(false)

  // Latest callback, so the effect below keeps its listeners when the parent passes a new one
  const closeRef = useRef(setOpen)
  closeRef.current = setOpen

  const place = useCallback(() => {
    const trigger = triggerRef.current
    const content = contentRef.current
    if (!trigger || !content) return

    const tr = trigger.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const margin = 8
    const boundary = narrowBoundary && vw < 640 ? trigger.closest(narrowBoundary)?.getBoundingClientRect() : null
    const minLeft = boundary ? Math.max(margin, boundary.left + 12) : margin
    const maxRight = boundary ? Math.min(vw - margin, boundary.right - 12) : vw - margin
    if (narrowBoundary) content.style.maxWidth = boundary ? `${Math.max(0, maxRight - minLeft)}px` : ''
    const cr = content.getBoundingClientRect()

    // Vertical: preferred side, flip if overflowing
    let top: number
    if (side === 'bottom') {
      top = tr.bottom + sideOffset
      if (top + cr.height > vh - margin) {
        top = tr.top - cr.height - sideOffset
      }
    } else {
      top = tr.top - cr.height - sideOffset
      if (top < margin) {
        top = tr.bottom + sideOffset
      }
    }

    // Horizontal: align relative to trigger
    let left: number
    if (align === 'start') {
      left = tr.left
    } else if (align === 'end') {
      left = tr.right - cr.width
    } else {
      left = tr.left + (tr.width - cr.width) / 2
    }

    // Clamp to viewport
    top = Math.max(margin, Math.min(top, vh - cr.height - margin))
    left = Math.max(minLeft, Math.min(left, maxRight - cr.width))

    setPos(prev => (prev.top === top && prev.left === left ? prev : { top, left }))
    setReady(true)
  }, [side, align, sideOffset, triggerRef, narrowBoundary])

  // Calculate position synchronously before paint
  useLayoutEffect(() => {
    if (!open) {
      setReady(false)
      return
    }
    place()
  }, [open, place])

  // A fixed panel does not travel with its trigger: follow it while the page scrolls or resizes,
  // and close once it has scrolled out of sight.
  useEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    if (!trigger) return

    const onScroll = (e: Event) => {
      if (e.target instanceof Node && e.target.contains(trigger)) place()
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries[entries.length - 1].isIntersecting) closeRef.current(false)
    })

    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', place)
    observer.observe(trigger)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', place)
      observer.disconnect()
    }
  }, [open, place, triggerRef])

  // Dismiss on click outside or Escape
  useEffect(() => {
    if (!open) return

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        contentRef.current && !contentRef.current.contains(target) &&
        triggerRef.current && !triggerRef.current.contains(target)
      ) {
        setOpen(false)
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Mark the key used, so window-level handlers (the canvas collapsing on Esc) leave it alone.
      e.preventDefault()
      setOpen(false)
    }

    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, setOpen])

  if (!open) return null

  return createPortal(
    <>
      {dismissOverlay && (
        <div
          aria-hidden="true"
          data-popover-dismiss-overlay=""
          className="fixed inset-0 z-50 no-drag"
          onPointerDown={event => {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          }}
        />
      )}
      <div
        ref={contentRef}
        role="dialog"
        className={cn(
          'fixed z-50 rounded-lg border border-border bg-popover text-popover-foreground shadow-pop outline-none',
          ready ? 'animate-pop-in' : 'opacity-0',
          className,
        )}
        style={{ top: pos.top, left: pos.left }}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
      >
        {children}
      </div>
    </>,
    document.body,
  )
}
