import { useCallback, useRef, useState } from 'react'

export function useOrgSwitchConfirmation() {
  const [confirming, setConfirming] = useState(false)
  const returnFocus = useRef(false)
  const triggerRef = useCallback((button: HTMLButtonElement | null) => {
    if (button && returnFocus.current) {
      returnFocus.current = false
      button.focus({ preventScroll: true })
    }
  }, [])

  return {
    confirming,
    triggerRef,
    open: () => setConfirming(true),
    close: () => setConfirming(false),
    cancel: () => {
      returnFocus.current = true
      setConfirming(false)
    },
  }
}
