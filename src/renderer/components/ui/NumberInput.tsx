/**
 * NumberInput — a whole-number field that can be emptied while typing.
 *
 * A bare controlled `<input type="number">` whose handler ignores text that is
 * not a valid number snaps straight back to its value, so the last digit can
 * never be deleted. This field keeps the typed text as a draft until editing
 * ends (focus leaves or Enter). Then a number outside the bounds is brought to
 * the nearest bound, and empty or unusable text puts back the value from
 * before editing.
 *
 * `onValueChange` hears each accepted number while typing, for forms saved
 * later; `onValueCommit` hears the final number once editing ends, for settings
 * saved immediately.
 */

import { useRef, useState, type InputHTMLAttributes } from 'react'
import { readWholeNumber, settleWholeNumber } from './number-draft'

type NativeInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'defaultValue' | 'onChange' | 'min' | 'max'
>

interface NumberInputProps extends NativeInputProps {
  value: number
  onValueChange?: (value: number) => void
  onValueCommit?: (value: number) => void
  /** Smallest accepted value; defaults to 1. */
  min?: number
  max?: number
}

export function NumberInput({
  value,
  onValueChange,
  onValueCommit,
  min = 1,
  max,
  onKeyDown,
  onBlur,
  ...rest
}: NumberInputProps) {
  const [draft, setDraft] = useState<string | null>(null)
  // Taken at the first keystroke, not on focus: a field focused from another
  // screen may receive its loaded value after it already has focus.
  const valueBefore = useRef(value)

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={draft ?? String(value)}
      onChange={event => {
        if (draft === null) valueBefore.current = value
        setDraft(event.target.value)
        const next = readWholeNumber(event.target.value, min, max)
        if (next !== null && next !== value) onValueChange?.(next)
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) event.currentTarget.blur()
        onKeyDown?.(event)
      }}
      onBlur={event => {
        if (draft !== null) {
          const settled = settleWholeNumber(draft, valueBefore.current, min, max)
          if (settled !== value) onValueChange?.(settled)
          if (settled !== valueBefore.current) onValueCommit?.(settled)
          setDraft(null)
        }
        onBlur?.(event)
      }}
    />
  )
}
