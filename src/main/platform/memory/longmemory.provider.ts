/**
 * platform/memory -- optional LongMemory backend
 *
 * Opt-in native long-term memory backed by the official `longmemory` npm
 * package. The package is imported only when a provider is created, so the
 * default markdown memory path never loads it.
 *
 * Does NOT: replace or change the file-based memory, its layout, or any
 * default. A caller must ask for this provider explicitly.
 */

export interface LongMemoryOptions {
  store?: 'sqlite'
  db_path?: string
  tenant_id?: string
  user_id?: string
}

export interface LongMemoryIngestInput {
  user_id: string
  text: string
}

export interface LongMemoryRecallInput {
  text: string
  mode?: 'strict'
}

export interface LongMemoryProvider {
  ingest(input: LongMemoryIngestInput): Promise<unknown>
  recall(input: LongMemoryRecallInput): Promise<unknown>
  close(): Promise<void>
}

/**
 * Create a LongMemory client. With no options it is in-memory and needs no
 * service; pass `{ store: 'sqlite', db_path }` for persistence.
 */
export async function createLongMemoryProvider(options?: LongMemoryOptions): Promise<LongMemoryProvider> {
  const { createMemory } = await import('longmemory')
  const memory = await createMemory(options)

  return {
    ingest: (input) => memory.ingest(input),
    recall: (input) => memory.recall(input),
    close: () => memory.close()
  }
}
