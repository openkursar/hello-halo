export type CategoryRef =
  | { kind: 'chat'; conversationId: string }
  | { kind: 'app'; appId: string; conversationId: string }
  | { kind: 'team'; teamId: string; epochId: string }

export function categoryRowKey(ref: CategoryRef) {
  return ref.kind === 'team' ? `team:${ref.teamId}:${ref.epochId}` : ref.conversationId
}

export type Category = { id: string; name: string; count?: number }
export type OrganizationAction =
  | { type: 'pin'; ref: CategoryRef; pinned: boolean }
  | { type: 'hide' | 'restore'; ref: Extract<CategoryRef, { kind: 'team' }> }
  | { type: 'restoreAll'; teamId: string }
export const MAX_ORGANIZATION_MOVES = 500
export const MAX_ORGANIZATION_BYTES = 96 * 1024
export type Assignment = { categoryId: string; ref: CategoryRef }
export interface CategoryWindow {
  since?: number
  limits: Record<string, number>
  refs: CategoryRef[]
}
export type CategoryQuery = string | CategoryWindow | { refs: CategoryRef[]; exact: true }
export interface ConversationCategories {
  window?: { counts: Record<string, number>; keys: string[] }
  groups: Category[]
  byRow: Record<string, Assignment>
  states?: Record<string, { ref: CategoryRef; pinned: boolean; hidden: boolean }>
  nextCursor?: string
}
export interface CategorySnapshot extends ConversationCategories {
  revision: string
  context: string
  preferenceKey: string
}
export type CategoryRead = CategorySnapshot | { revision: string }
export type CategoryEdit =
  | { type: 'create'; group: Category }
  | { type: 'rename'; id: string; expectedName: string; name: string }
  | { type: 'remove'; id: string; expectedName: string; expectedCount: number }
  | { type: 'reorder'; id: string; targetId: string }
export type AssignmentChange = { ref: CategoryRef; categoryId: string | null }
export type CategoryMove = AssignmentChange & { expected: string | null; revision?: string }
export interface CategoryPatch {
  edit?: CategoryEdit
  moves?: CategoryMove[]
  undo?: boolean
  state?: OrganizationAction
}
export interface CategoryDelta {
  edit?: CategoryEdit
  moves?: AssignmentChange[]
  skipped?: number
  state?: OrganizationAction
  updatedAt?: string
}
export interface CategoryEvent {
  spaceId: string
  context?: string
  reset?: boolean
  undo?: CategoryPatch
  previousRevision?: string
  revision: string
  delta?: CategoryDelta
}
