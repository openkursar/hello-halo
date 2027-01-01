import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/Popover'

interface ComposerDetailsPopoverProps {
  label: string
  title?: string
  icon: ReactNode
  className: string
  panelClassName?: string
  align: 'start' | 'end'
  clickOnly?: boolean
  onShow?: () => void
  children: ReactNode
}

/** Status details can be glanced at with a pointer, pinned with a tap, or entered from the keyboard. */
export function ComposerDetailsPopover({ label, title, icon, className, panelClassName, align, clickOnly = false, onShow, children }: ComposerDetailsPopoverProps) {
  const [open, setOpen] = useState(false)
  const pinned = useRef(false)
  const keyboardFocus = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout>>()
  const cancelClose = () => clearTimeout(closeTimer.current)
  useEffect(() => cancelClose, [])

  const close = () => {
    cancelClose()
    pinned.current = false
    keyboardFocus.current = false
    setOpen(false)
  }
  const show = () => {
    cancelClose()
    if (!open) onShow?.()
    setOpen(true)
  }
  const leave = () => {
    cancelClose()
    if (!pinned.current && !keyboardFocus.current) closeTimer.current = setTimeout(close, 150)
  }
  const onBlur = (event: React.FocusEvent) => {
    const next = event.relatedTarget
    if (next === trigger.current || (next instanceof Node && panel.current?.contains(next))) return
    keyboardFocus.current = false
    if (next) close()
  }
  const actions = () => panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled), a[href]')

  return (
    <Popover open={open} onOpenChange={next => { if (!next) close() }}>
      <PopoverAnchor>
        <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={title}
          className={className}
          onPointerEnter={clickOnly ? undefined : event => { if (event.pointerType === 'mouse') show() }}
          onPointerLeave={clickOnly ? undefined : event => { if (event.pointerType === 'mouse') leave() }}
          onFocus={clickOnly ? undefined : event => {
            if (event.currentTarget.matches(':focus-visible')) { keyboardFocus.current = true; show() }
          }}
          onBlur={onBlur}
          onClick={event => {
            if (!clickOnly && event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === 'mouse') {
              keyboardFocus.current = false
              pinned.current = false
              show()
              return
            }
            if (pinned.current) close()
            else { pinned.current = true; show() }
          }}
          onKeyDown={event => {
            if (open && !event.shiftKey && (event.key === 'Tab' || (!clickOnly && (event.key === 'Enter' || event.key === ' ')))) {
              const first = actions()?.[0]
              if (first) { event.preventDefault(); first.focus() }
            }
          }}
        >{icon}</button>
      </PopoverAnchor>
      <PopoverContent side="top" align={align} sideOffset={8} narrowBoundary="[data-chat-area]"
        className={panelClassName}
        onPointerEnter={cancelClose}
        onPointerLeave={event => { if (event.pointerType === 'mouse') leave() }}>
        <div ref={panel} onFocus={() => { keyboardFocus.current = true; cancelClose() }} onBlur={onBlur}
          onKeyDown={event => {
            const buttons = actions()
            if (event.key === 'Escape') {
              trigger.current?.focus({ preventScroll: true })
              close()
            } else if (event.key === 'Tab' && buttons?.length) {
              if (event.shiftKey && event.target === buttons[0]) {
                event.preventDefault()
                trigger.current?.focus()
              } else if (!event.shiftKey && event.target === buttons[buttons.length - 1]) {
                // Resume the toolbar's tab order rather than the portal's position at the end of the document.
                trigger.current?.focus()
              }
            }
          }}>{children}</div>
      </PopoverContent>
    </Popover>
  )
}
