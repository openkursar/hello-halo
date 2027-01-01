import { randomUUID } from 'node:crypto'
import { categoryRowKey, MAX_ORGANIZATION_BYTES, MAX_ORGANIZATION_MOVES, type CategoryPatch, type CategoryDelta, type CategoryRef } from '../../../shared/types/conversation-categories'
import type { ConversationCategoryStore } from '../conversation-category-store'
import { conflict, type Revisions } from './revisions'

export type Visibility = 'visible' | 'waiting' | 'unavailable' | 'denied'
export type Inspect = (space: string, refs: CategoryRef[]) => Map<string, Visibility>
export function refuse(code: string): never { throw Object.assign(new Error(code), { code }) }

export function prepare(store: ConversationCategoryStore, inspect: Inspect, space: string, owner: string, versions: Revisions, revision: string, input: CategoryPatch) {
  versions.changed(revision)
  if (!input || (input.moves && !Array.isArray(input.moves))) refuse('CATEGORY_INVALID')
  if ((input.moves?.length ?? 0) > MAX_ORGANIZATION_MOVES || Buffer.byteLength(JSON.stringify(input)) > MAX_ORGANIZATION_BYTES) refuse('CATEGORY_LIMIT')
  const patch = { ...input }
  const { state, edit, undo } = patch
  let cascade: CategoryRef[] = []
  if (state) {
    if (edit || patch.moves || undo) refuse('CATEGORY_INVALID')
    if (state.type === 'restoreAll') {
      if (versions.changed(revision, `hidden:${state.teamId}`)) conflict()
      cascade = store.hiddenRefs(space, owner, state.teamId, 501)
      let batch = cascade
      while (batch.length) {
        const access = inspect(space, batch)
        for (const ref of batch) {
          const status = access.get(categoryRowKey(ref))
          if (status !== 'visible' && status !== 'waiting') refuse(status === 'denied' ? 'CATEGORY_DENIED' : 'CATEGORY_UNAVAILABLE')
        }
        const last = batch[batch.length - 1]
        if (batch.length < 501 || last.kind !== 'team') break
        batch = store.hiddenRefs(space, owner, state.teamId, 501, last.epochId)
      }
    } else {
      const { ref } = state
      if (state.type === 'pin' ? typeof state.pinned !== 'boolean' : ref.kind !== 'team') refuse('CATEGORY_INVALID')
      const key = categoryRowKey(ref)
      if (versions.changed(revision, `state:${key}`)) conflict()
      const status = inspect(space, [ref]).get(key)
      if (status !== 'visible' && status !== 'waiting') refuse(status === 'denied' ? 'CATEGORY_DENIED' : 'CATEGORY_UNAVAILABLE')
      if (state.type === 'hide' && status === 'waiting') refuse('CATEGORY_WAITING')
    }
  }
  if (edit?.type === 'create') {
    const id = randomUUID()
    patch.edit = { type: 'create', group: { id, name: edit.group.name } }
    patch.moves = patch.moves?.map(move => {
      if (move.categoryId !== edit.group.id) refuse('CATEGORY_INVALID')
      return { ...move, categoryId: id }
    })
  } else if (edit?.type === 'reorder') {
    if (versions.changed(revision, 'order')) conflict()
  } else if (edit?.type === 'rename') {
    if (versions.changed(revision, `name:${edit.id}`)) conflict()
  } else if (edit?.type === 'remove') {
    if (versions.changed(revision, `name:${edit.id}`, `members:${edit.id}`, ...(undo ? [`position:${edit.id}`] : []))) {
      if (!undo) conflict()
      patch.edit = undefined
    } else if (!undo) cascade = store.readGroupRefs(space, owner, edit.id, 501)
  }
  let skipped = 0
  const before = new Map<string, string | null>()
  if (patch.moves?.length) {
    const refs = patch.moves.map(move => move.ref)
    if (new Set(refs.map(categoryRowKey)).size !== refs.length) refuse('CATEGORY_INVALID')
    const visibility = inspect(space, refs)
    const { states, byRow } = store.readRefs(space, owner, refs)
    patch.moves = patch.moves.filter(move => {
      const key = categoryRowKey(move.ref)
      const status = visibility.get(key)
      const changed = versions.changed(undo ? revision : move.revision ?? revision, `row:${key}`) || (byRow[key]?.categoryId ?? null) !== move.expected
      if (!changed && status && (status === 'visible' || status === 'waiting') && !states?.[key]?.hidden && move.expected === move.categoryId) return false
      if (changed || states?.[key]?.hidden || (status !== 'visible' && status !== 'waiting')) {
        if (!undo) {
          if (changed || states?.[key]?.hidden) conflict()
          refuse(status === 'denied' ? 'CATEGORY_DENIED' : 'CATEGORY_UNAVAILABLE')
        }
        skipped++
        return false
      }
      before.set(key, move.expected)
      return true
    })
  }
  return { patch, skipped, before, cascade }
}

export function effects(delta: CategoryDelta, before: Map<string, string | null>, cascade: CategoryRef[]) {
  const keys = new Set<string>()
  const { edit, state } = delta
  if (edit) {
    if (edit.type !== 'rename') keys.add('order')
    if (edit.type === 'reorder') keys.add(`position:${edit.id}`)
    else keys.add(`name:${edit.type === 'create' ? edit.group.id : edit.id}`)
    if (edit.type === 'remove') for (const ref of cascade) keys.add(`row:${categoryRowKey(ref)}`)
  }
  const undo: CategoryPatch = { undo: true, moves: [] }
  for (const { ref, categoryId } of delta.moves ?? []) {
    const key = categoryRowKey(ref)
    const origin = before.get(key) ?? null
    keys.add(`row:${key}`)
    if (origin) keys.add(`members:${origin}`)
    if (categoryId) keys.add(`members:${categoryId}`)
    undo.moves!.push({ ref, expected: categoryId, categoryId: origin })
  }
  if (edit?.type === 'create') undo.edit = { type: 'remove', id: edit.group.id, expectedName: edit.group.name, expectedCount: 0 }
  if (state?.type === 'restoreAll') {
    keys.add(`hidden:${state.teamId}`)
    for (const ref of cascade) keys.add(`state:${categoryRowKey(ref)}`)
  } else if (state) {
    keys.add(`state:${categoryRowKey(state.ref)}`)
    if (state.type !== 'pin') keys.add(`hidden:${state.ref.teamId}`)
  }
  return { keys, undo: undo.moves?.length ? undo : undefined }
}
