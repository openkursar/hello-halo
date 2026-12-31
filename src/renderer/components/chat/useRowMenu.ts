import { useLayoutEffect, useRef, type RefObject } from 'react'

/** Both row menus and their portaled submenu form a single dismissal boundary. */
export function useRowMenu(anchor: HTMLElement | null, menu: RefObject<HTMLDivElement>, close: () => void, placement: 'bottom-end' | 'right' | 'more-space' = 'bottom-end') {
  const dismiss = useRef(close)
  dismiss.current = close
  useLayoutEffect(() => {
    const root = menu.current
    if (!anchor || !root) return
    const place = () => {
      if (!anchor.isConnected) { dismiss.current(); return }
      const rect = anchor.getBoundingClientRect()
      const below = window.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      if (placement === 'more-space') root.style.setProperty('--row-menu-space', `${Math.max(0, above, below)}px`)
      const { width, height } = root.getBoundingClientRect()
      const beside = placement === 'right' && rect.right + 8 + width <= window.innerWidth - 8
      const left = beside ? rect.right + 8 : rect.right - width
      let top = rect.bottom + 4
      if (beside) {
        root.style.removeProperty('--row-menu-space')
        top = rect.top + (rect.height - height) / 2
      } else if (placement === 'more-space') {
        if (above > below) top = rect.top - height - 4
      } else if (placement === 'right') {
        root.style.setProperty('--row-menu-space', `${Math.max(above, below)}px`)
        if (height > below && above > below) top = rect.top - height - 4
      } else if (height > below) {
        top = rect.top - height - 4
      }
      root.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`
      root.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`
    }
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || anchor.contains(target) || root.contains(target) || target.closest('[data-category-layer]')) return
      dismiss.current()
    }
    const scroll = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(anchor)) dismiss.current()
    }
    const keyboard = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss.current()
        anchor.focus({ preventScroll: true })
      } else if (root.contains(event.target as Node) && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        const choices = Array.from(root.querySelectorAll<HTMLButtonElement>('button:enabled'))
        const i = choices.indexOf(document.activeElement as HTMLButtonElement)
        event.preventDefault()
        event.stopPropagation()
        choices[(i + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]?.focus()
      }
    }
    place()
    if (anchor.matches(':focus-visible')) root.querySelector<HTMLButtonElement>('button:enabled')?.focus()
    const observer = new ResizeObserver(place)
    observer.observe(root)
    observer.observe(anchor)
    window.addEventListener('resize', place)
    document.addEventListener('scroll', scroll, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', keyboard, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', scroll, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', keyboard, true)
    }
  }, [anchor, menu, placement])
}
