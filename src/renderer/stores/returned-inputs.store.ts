import { create } from 'zustand'
import type { ContentReference } from '../../shared/types/content-reference'
import type { ImageAttachment } from '../types'
import { getServerUrl } from '../api/transport'

interface Addition {
  content: string
  images: ImageAttachment[]
  references: ContentReference[]
}

export interface ReturnedInput extends Addition {
  id: number
  conversationId: string
  server: string | null
  bytes: number
}

const MAX_BYTES = 96 * 1024 * 1024
const MAX_INPUTS = 32
const pending = new Set<ReturnedInput>()
let sequence = 0
export const useReturnedInputs = create<ReturnedInput[]>(() => [])

/** Reserve before dispatch so a lost receipt never evicts an earlier draft. */
export function reserveAddition(conversationId: string, input: Addition): ReturnedInput | undefined {
  const bytes = 2 * (input.content.length + input.images.reduce((n, image) => n + image.data.length, 0)
    + input.references.reduce((n, ref) => n + (ref.quote?.length ?? 0) + (ref.note?.length ?? 0) + 512, 0))
  const held = [...pending, ...useReturnedInputs.getState()]
  if (held.length >= MAX_INPUTS || held.reduce((total, item) => total + item.bytes, bytes) > MAX_BYTES) {
    console.warn('[Composer] Addition withheld: recovery budget reached', { conversationId })
    return
  }
  const item = { ...input, id: ++sequence, conversationId, server: getServerUrl(), bytes }
  pending.add(item)
  return item
}

export function settleAddition(item: ReturnedInput, restore?: () => boolean): void {
  if (!pending.delete(item) || !restore) return
  if (item.server === getServerUrl() && restore()) return
  useReturnedInputs.setState(inputs => [...inputs, item], true)
}

export function removeReturnedInput(item: ReturnedInput): void {
  useReturnedInputs.setState(inputs => inputs.filter(input => input !== item), true)
}

export function forgetReturnedInputs(ids?: ReadonlySet<string> | string): void {
  const inputs = useReturnedInputs.getState()
  if (!pending.size && !inputs.length) return
  const server = getServerUrl()
  const matches = (item: ReturnedInput) => ids === undefined || (item.server === server &&
    (typeof ids === 'string' ? ids === item.conversationId : ids.has(item.conversationId)))
  for (const item of pending) if (matches(item)) pending.delete(item)
  const kept = inputs.filter(item => !matches(item))
  if (kept.length !== inputs.length) useReturnedInputs.setState(kept, true)
}
