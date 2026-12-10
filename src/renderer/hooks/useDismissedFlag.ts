import { useCallback, useState } from 'react'

/** A hint the person closed for good on this client, kept until local storage is cleared. */
export function useDismissedFlag(key: string): [boolean, () => void] {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(key) === '1'
    } catch {
      return false
    }
  })
  const dismiss = useCallback(() => {
    try {
      localStorage.setItem(key, '1')
    } catch (error) {
      console.warn(`[useDismissedFlag] Could not keep ${key}; it shows again next time`, error)
    }
    setDismissed(true)
  }, [key])
  return [dismissed, dismiss]
}
