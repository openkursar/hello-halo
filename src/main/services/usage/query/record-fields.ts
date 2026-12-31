import { USAGE_FORMAT_VERSION, USAGE_INPUT_CATEGORIES, USAGE_INPUT_FLAGS, type UsageComponent, type UsageComponents,
  type UsageGap, type UsageInputProfile } from '../../../../shared/types/usage'

// Column compatibility says nothing about the JSON inside a newer ledger. Only project fields used by this reader.
export function incompatible(field: string): never {
  console.warn('[Usage] Cannot read incompatible ledger field', { field })
  throw new Error('USAGE_INCOMPATIBLE_RECORD')
}

export function requireVersion(version: number) {
  if (version !== USAGE_FORMAT_VERSION) incompatible('fact version')
}

export function readText(value: unknown): string {
  return typeof value === 'string' ? value : incompatible('text')
}

export function readNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : incompatible('number')
}

export function readGap(version: number, json: string): UsageGap {
  const data = JSON.parse(json)
  const from = readNumber(data?.from), to = readNumber(data?.to)
  if (Math.abs(from) > 8.64e15 || Math.abs(to) > 8.64e15 || from > to) incompatible('gap range')
  return { from, to, reason: version === USAGE_FORMAT_VERSION ? readText(data.reason) : 'unknown' }
}

function validCount(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}

function component(item: UsageComponent): UsageComponent {
  if (!item || (item.value !== null && !validCount(item.value)) || (item.quality !== 'reported' && item.quality !== 'estimated' &&
      item.quality !== 'absent' && item.quality !== 'zero_filled')) incompatible('token component')
  return { value: item.value, quality: item.quality }
}

export function readComponents(data: UsageComponents): UsageComponents {
  if (typeof data?.inputInclusive !== 'boolean' || (data.normalizationVersion !== undefined && data.normalizationVersion !== 2)) {
    incompatible('usage format')
  }
  const result: UsageComponents = {
    input: component(data.input), output: component(data.output), cacheRead: component(data.cacheRead),
    cacheCreation: component(data.cacheCreation), reasoning: component(data.reasoning), inputInclusive: data.inputInclusive,
  }
  if (data.normalizationVersion !== undefined) result.normalizationVersion = data.normalizationVersion
  if (data.protocol !== undefined) result.protocol = readText(data.protocol)
  if (data.providerTotal !== undefined) result.providerTotal = component(data.providerTotal)
  for (const key of ['inputIncludesCacheRead', 'inputIncludesCacheCreation', 'outputIncludesReasoning', 'unsplittable'] as const) {
    const value = data[key]
    if (value !== undefined) result[key] = typeof value === 'boolean' ? value : incompatible('usage flag')
  }
  if (data.measured !== undefined) {
    const { total, estimated, coverage } = data.measured ?? {}
    if (!validCount(total) || !validCount(estimated) || !['complete', 'partial', 'none'].includes(coverage)) incompatible('measured usage')
    result.measured = { total, estimated, coverage }
  }
  for (const field of ['unallocated', 'unsettledEstimate'] as const) {
    const amounts = data[field]
    if (amounts === undefined) continue
    if (!amounts || typeof amounts !== 'object' || Array.isArray(amounts)) incompatible(field)
    const projected: NonNullable<UsageComponents['unallocated']> = {}
    for (const key of ['input', 'output', 'cacheRead', 'cacheCreation', 'reasoning'] as const) {
      if (field === 'unsettledEstimate' && key !== 'input' && key !== 'output') continue
      const value = (amounts as typeof projected)[key]
      if (value !== undefined) projected[key] = validCount(value) ? value : incompatible(field)
    }
    result[field] = projected
  }
  return result
}

// The optional profile is versioned independently from the billable measurement.
export function readProfile(data: UsageInputProfile): UsageInputProfile | undefined {
  if (data?.version !== 1 || data.estimatorVersion !== 1 || !['anthropic', 'openai', 'custom'].includes(data.basis) ||
      !['complete', 'partial'].includes(data.coverage) || !Array.isArray(data.categories) || data.categories.length > USAGE_INPUT_CATEGORIES.length ||
      !Array.isArray(data.sources) || data.sources.length > 32 || !Array.isArray(data.flags) || data.flags.length > 17 ||
      !data.flags.every(flag => USAGE_INPUT_FLAGS.includes(flag))) return
  const remaining = new Map<string, number>()
  for (const item of data.categories) {
    if (!Array.isArray(item) || item.length !== 2 || !USAGE_INPUT_CATEGORIES.includes(item[0]) ||
        !validCount(item[1]) || remaining.has(item[0])) return
    remaining.set(item[0], item[1])
  }
  for (const item of data.sources) {
    if (!Array.isArray(item) || item.length !== 6) return
    const [category, ref, tokens, repeated, first, unknown] = item
    const rest = remaining.get(category)
    if (rest === undefined || typeof ref !== 'string' || !ref.length || ref.length > 256 || ![tokens, repeated, first, unknown].every(validCount) ||
        tokens > rest || tokens !== repeated + first + unknown) return
    remaining.set(category, rest - tokens)
  }
  const { version, estimatorVersion, coverage, basis, categories, sources, flags } = data
  return { version, estimatorVersion, coverage, basis, categories, sources, flags }
}
