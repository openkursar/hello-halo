import { createHash } from 'node:crypto'
import { USAGE_HOST_SOURCES, USAGE_INPUT_CATEGORIES, USAGE_INPUT_FLAGS, type UsageInputProfile } from '../../../shared/types/usage'

const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff
const keyFor = (...parts: string[]) => `s_${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24)}`

export function hostSource(ref: number) {
  return keyFor('host', String(ref))
}

let hostKeys: ReadonlyMap<number, string> | undefined

export function hostSourceKeys(): ReadonlyMap<number, string> {
  return hostKeys ??= new Map(Object.values(USAGE_HOST_SOURCES).map(([, ref]) => [ref, hostSource(ref)]))
}

// Native references are session-local. Only stable identities, never the native dictionary or content, reach the ledger.
export class InputSources {
  private readonly refs = new Map<number, string>()

  bind(ref: number, kind: string, scope: string, name: string) {
    if (!Number.isSafeInteger(ref) || ref >= 0 || ref < -0x7fffffff) return
    const key = keyFor(kind, scope, name)
    if (this.refs.size >= 512 && !this.refs.has(ref)) this.refs.delete(this.refs.keys().next().value!)
    this.refs.set(ref, key)
    return key
  }

  profile(raw: Record<string, unknown>): UsageInputProfile | undefined {
    const { version, basis, estimatorVersion, categories, sources, flags, coverage } = raw
    if (version !== 1 || estimatorVersion !== 1 || (basis !== 'openai' && basis !== 'anthropic' && basis !== 'custom') ||
        (coverage !== 'complete' && coverage !== 'partial') || !Array.isArray(categories) || categories.length > USAGE_INPUT_CATEGORIES.length ||
        !Array.isArray(sources) || sources.length > 32 || !Array.isArray(flags) || flags.length > 16) return
    const result: UsageInputProfile = { version, basis, estimatorVersion, coverage, categories: [], sources: [], flags: [] }
    const remaining = new Map<string, number>()
    for (const item of categories) {
      if (!Array.isArray(item) || item.length !== 2 || !USAGE_INPUT_CATEGORIES.includes(item[0]) || !valid(item[1]) || remaining.has(item[0])) return
      remaining.set(item[0], item[1])
      result.categories.push([item[0], item[1]])
    }
    const groups = new Map<string, UsageInputProfile['sources'][number]>()
    for (const item of sources) {
      if (!Array.isArray(item) || item.length !== 6) return
      const [category, ref, tokens, repeated, first, unknown] = item
      const rest = remaining.get(category)
      if (rest === undefined || !Number.isSafeInteger(ref) || !valid(tokens) || !valid(repeated) || !valid(first) || !valid(unknown) ||
          tokens > rest || tokens !== repeated + first + unknown) return
      remaining.set(category, rest - tokens)
      const id = ref > 0 ? hostSourceKeys().get(ref) : this.refs.get(ref)
      if (!id) { result.coverage = 'partial'; continue }
      const key = `${category}:${id}`
      const row = groups.get(key)
      if (row) { row[2] += tokens; row[3] += repeated; row[4] += first; row[5] += unknown }
      else groups.set(key, [category, id, tokens, repeated, first, unknown])
    }
    const unnamedHost = (remaining.get('host') ?? 0) > 0
    if (unnamedHost) result.coverage = 'partial'
    // The stable host keys are longer than native numeric references. Budget the expanded ASCII tuples too.
    let remainingBytes = 4096 - 352
    for (const [category, amount] of result.categories) remainingBytes -= category.length + String(amount).length + 6
    for (const row of groups.values()) {
      const [category, id, tokens, repeated, first, unknown] = row
      remainingBytes -= category.length + id.length + 12 + String(tokens).length + String(repeated).length + String(first).length + String(unknown).length
      if (remainingBytes < 0) { result.coverage = 'partial'; break }
      result.sources.push(row)
    }
    result.flags = [...new Set(flags.filter(value => USAGE_INPUT_FLAGS.includes(value)))]
    if (remainingBytes < 0 && !result.flags.includes('overflow')) result.flags.push('overflow')
    if ((unnamedHost || result.coverage !== coverage) && !result.flags.includes('unclassified')) result.flags.push('unclassified')
    return result
  }
}
