import { categoryRowKey, type CategoryDelta, type CategoryMove, type CategoryPatch, type CategoryRef } from '../../shared/types/conversation-categories'
import type { CategoryState } from './conversation-categories.store'

export const CATEGORY_PEEK = 5

export function planMove(state: CategoryState, refs: CategoryRef[], id: string | null, createName?: string) {
  const moves: CategoryMove[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    const key = categoryRowKey(ref)
    const expected = state.byRow[key]?.categoryId ?? null
    if (expected === id || seen.has(key)) continue
    seen.add(key)
    moves.push({ ref, expected, categoryId: id })
  }
  const patch: CategoryPatch = { moves }
  const undo: CategoryPatch = {
    undo: true,
    moves: moves.map(({ ref, expected, categoryId }) => ({ ref, categoryId: expected, expected: categoryId })),
  }
  if (createName !== undefined && id) {
    const name = createName.trim()
    patch.edit = { type: 'create', group: { id, name } }
    undo.edit = { type: 'remove', id, expectedName: name, expectedCount: 0 }
  }
  return { patch, undo, count: moves.length }
}

// Commands and notifications share the same committed result, including partial undo.
export function applyCategoryDelta(state: CategoryState, { edit, moves, state: action }: CategoryDelta): CategoryState | undefined {
  let { groups, byRow, open, shown, showAll } = state
  if (edit) {
    groups = groups.slice()
    if (edit.type === 'create') {
      if (groups.some(g => g.id === edit.group.id)) return
      groups.push({ ...edit.group, count: 0 })
    } else {
      const index = groups.findIndex(g => g.id === edit.id)
      if (index < 0) return
      if (edit.type === 'rename') groups[index] = { ...groups[index], name: edit.name }
      else if (edit.type === 'reorder') {
        const target = groups.findIndex(g => g.id === edit.targetId)
        if (target < 0) return
        groups.splice(target, 0, ...groups.splice(index, 1))
      } else {
        groups.splice(index, 1)
        open = { ...open }
        shown = { ...shown }
        delete open[edit.id]
        delete shown[edit.id]
        showAll = groups.length > CATEGORY_PEEK && showAll
        byRow = Object.fromEntries(Object.entries(byRow).filter(([, item]) => item.categoryId !== edit.id))
      }
    }
  }
  if (moves?.length) {
    if (byRow === state.byRow) byRow = { ...byRow }
    for (const { ref, categoryId } of moves) {
      const key = categoryRowKey(ref)
      if (categoryId === null) delete byRow[key]
      else byRow[key] = { ref, categoryId }
    }
  }
  if (moves?.length) {
    const counts = new Map<string, number>()
    for (const { ref, categoryId } of moves) {
      const prior = state.byRow[categoryRowKey(ref)]?.categoryId
      if (prior) counts.set(prior, (counts.get(prior) ?? 0) - 1)
      if (categoryId) counts.set(categoryId, (counts.get(categoryId) ?? 0) + 1)
    }
    groups = groups.map(group => group.count === undefined || !counts.has(group.id) ? group
      : { ...group, count: group.count + counts.get(group.id)! })
  }
  let states = state.states
  if (action?.type === 'restoreAll') {
    states = Object.fromEntries(Object.entries(states ?? {}).filter(([, item]) =>
      !item.hidden || item.ref.kind !== 'team' || item.ref.teamId !== action.teamId))
  } else if (action && action.ref.kind !== 'chat') {
    const key = categoryRowKey(action.ref)
    states = { ...states }
    if (action.type === 'hide' || (action.type === 'pin' && action.pinned)) {
      states[key] = { ref: action.ref, pinned: action.type === 'pin', hidden: action.type === 'hide' }
    } else delete states[key]
  }
  return { ...state, groups, byRow, open, shown, showAll, states }
}
