import { createHash } from 'node:crypto'

/** Grouping and invalidation share a key distinct from the ledger's conversation lookup id. */
export function usageChatKey(workspace: string | undefined, conversation: string): string {
  return createHash('sha256').update(JSON.stringify([workspace, conversation])).digest('hex').slice(0, 32)
}
