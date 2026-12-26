/**
 * Number fields must let their text be emptied while the person types: the
 * context window field in Model Config used to snap back to its value, so a
 * leftover "2" could never be deleted, and the Advanced settings fields had the
 * same defect. The text rules are tested directly; the wiring is pinned by
 * source (vitest runs here without a DOM).
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fieldState = vi.hoisted(() => ({
  draft: undefined as string | null | undefined,
  ref: undefined as { current: number } | undefined,
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: string | null) => {
    if (fieldState.draft === undefined) fieldState.draft = initial
    return [fieldState.draft, (next: string | null) => { fieldState.draft = next }]
  },
  useRef: (initial: number) => fieldState.ref ??= { current: initial },
}))

import { readWholeNumber, settleWholeNumber } from '../../../src/renderer/components/ui/number-draft'
import { NumberInput } from '../../../src/renderer/components/ui/NumberInput'

const source = (path: string) => readFileSync(resolve(__dirname, '../../../', path), 'utf8')

describe('readWholeNumber', () => {
  it('reads nothing from empty text, so the field may stay empty while typing', () => {
    expect(readWholeNumber('')).toBeNull()
    expect(readWholeNumber('  ')).toBeNull()
  })

  it('reports only whole numbers within the bounds while typing', () => {
    expect(readWholeNumber('1000000')).toBe(1_000_000)
    expect(readWholeNumber('0')).toBeNull()
    expect(readWholeNumber('-3')).toBeNull()
    expect(readWholeNumber('1.5')).toBeNull()
    expect(readWholeNumber('9', 10)).toBeNull()
    expect(readWholeNumber('10', 10, 20)).toBe(10)
    expect(readWholeNumber('21', 10, 20)).toBeNull()
    expect(readWholeNumber('9007199254740993')).toBeNull()
  })
})

describe('settleWholeNumber', () => {
  it('keeps an accepted number when editing ends', () => {
    expect(settleWholeNumber('1000000', 200_000, 40_000, 2_000_000)).toBe(1_000_000)
  })

  // Deleting "200000" digit by digit passes through numbers below the floor;
  // leaving the field empty must not keep any of them.
  it('puts back the value from before editing when the text is empty or not a whole number', () => {
    expect(settleWholeNumber('', 200_000, 40_000)).toBe(200_000)
    expect(settleWholeNumber('1.5', 200_000, 40_000)).toBe(200_000)
  })

  it('brings a whole number outside the bounds to the nearest bound', () => {
    expect(settleWholeNumber('2', 200_000, 40_000, 2_000_000)).toBe(40_000)
    expect(settleWholeNumber('3000000', 200_000, 40_000, 2_000_000)).toBe(2_000_000)
    expect(settleWholeNumber('0', 60)).toBe(1)
  })
})

describe('NumberInput wiring', () => {
  beforeEach(() => {
    fieldState.draft = undefined
    fieldState.ref = undefined
  })

  it('allows deleting the last digit and restores the pre-edit value without saving on blur', () => {
    let value = 200_000
    const onValueChange = vi.fn((next: number) => { value = next })
    const onValueCommit = vi.fn()
    const field = () => NumberInput({ value, min: 40_000, onValueChange, onValueCommit }).props
    field().onChange({ target: { value: '60000' } })
    expect(onValueChange).toHaveBeenCalledWith(60_000)
    field().onChange({ target: { value: '6' } })
    expect(field().value).toBe('6')
    field().onChange({ target: { value: '' } })
    expect(field().value).toBe('')
    expect(onValueChange).toHaveBeenCalledOnce()
    field().onBlur({})
    expect(field().value).toBe('200000')
    expect(onValueChange.mock.calls).toEqual([[60_000], [200_000]])
    expect(onValueCommit).not.toHaveBeenCalled()
  })

  it('commits a bounded value once on blur, not while the draft is out of range', () => {
    let value = 60
    const onValueCommit = vi.fn((next: number) => { value = next })
    const field = () => NumberInput({ value, min: 1, max: 90, onValueCommit }).props
    field().onChange({ target: { value: '100' } })
    expect(field().value).toBe('100')
    expect(onValueCommit).not.toHaveBeenCalled()
    field().onBlur({})
    expect(field().value).toBe('90')
    field().onBlur({})
    expect(onValueCommit.mock.calls).toEqual([[90]])
  })

  it('shows the draft while editing and settles it when editing ends', () => {
    const input = source('src/renderer/components/ui/NumberInput.tsx')
    expect(input).toContain('value={draft ?? String(value)}')
    expect(input).toContain('settleWholeNumber(draft, valueBefore.current, min, max)')
  })

  it('ends editing on Enter, but not on the Enter that confirms an input method candidate', () => {
    const onKeyDown = vi.fn()
    const field = NumberInput({ value: 60, onKeyDown }) as any
    const press = (patch: { isComposing?: boolean; keyCode?: number; key?: string }) => {
      const blur = vi.fn()
      field.props.onKeyDown({ key: patch.key ?? 'Enter', keyCode: patch.keyCode ?? 13, nativeEvent: { isComposing: patch.isComposing ?? false }, currentTarget: { blur } })
      return blur
    }
    expect(press({})).toHaveBeenCalledTimes(1)
    expect(press({ isComposing: true, keyCode: 229 })).not.toHaveBeenCalled()
    expect(press({ isComposing: true })).not.toHaveBeenCalled()
    expect(press({ keyCode: 229 })).not.toHaveBeenCalled()
    expect(press({ key: 'Tab', keyCode: 9 })).not.toHaveBeenCalled()
    expect(onKeyDown).toHaveBeenCalledTimes(5)
  })

  it('backs both Model Config number fields within the limits the app accepts', () => {
    const panel = source('src/renderer/components/settings/ModelConfigPanel.tsx')
    expect(panel).toContain("onValueChange={value => updateField('contextWindow', value)}")
    expect(panel).toContain("onValueChange={value => updateField('maxOutputTokens', value)}")
    expect(panel).toContain('min={CONTEXT_WINDOW_HARD_MIN}')
    expect(panel).toContain('max={MAX_OUTPUT_TOKENS_HARD_CAP}')
    expect(panel).not.toContain('type="number"')
  })

  it('backs every Advanced settings number field, saved when editing ends', () => {
    const advanced = source('src/renderer/components/settings/AdvancedSection.tsx')
    expect(advanced).not.toContain('type="number"')
    for (const commit of [
      'onValueCommit={handleMaxTurnsChange}',
      'onValueCommit={handleTeamTurnTimeoutChange}',
      'onValueCommit={(maxMessages) => handleTeamCircuitLimitChange({ maxMessages })}',
      'onValueCommit={(maxForwardDepth) => handleTeamCircuitLimitChange({ maxForwardDepth })}',
      'onValueCommit={handleTeamMaxConcurrentTurnsChange}',
      'onValueCommit={handleMaxResidentSessionsChange}',
    ]) expect(advanced).toContain(commit)
  })
})
