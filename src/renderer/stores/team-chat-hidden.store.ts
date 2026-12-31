import type { CategoryRef, ConversationCategories } from '../../shared/types/conversation-categories'
import { teamTaskKey } from './team-chat-pins.store'

export type HiddenTeamChat = Extract<CategoryRef, { kind: 'team' }>

export function teamOrganization(states: ConversationCategories['states']) {
  const pins: string[] = []
  const hidden: Record<string, HiddenTeamChat> = {}
  const refs: HiddenTeamChat[] = []
  for (const state of Object.values(states ?? {})) {
    const { ref } = state
    if (ref.kind !== 'team' || (!state.pinned && !state.hidden)) continue
    const key = teamTaskKey(ref.teamId, ref.epochId)
    if (state.hidden) hidden[key] = ref
    else pins.push(key)
    refs.push(ref)
  }
  return { pins, hidden, refs }
}
