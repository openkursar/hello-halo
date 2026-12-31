import { USAGE_INPUT_CATEGORIES, USAGE_INPUT_FLAGS, type UsageInputProfile } from '../../../../shared/types/usage'

export const sourceRefPattern = /^s_[a-f0-9]{24}$/

function validTokens(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff
}

export function projectInputProfile(raw: unknown, sourcesAllowed: boolean) {
  const data = raw as UsageInputProfile | undefined
  if (data?.version !== 1 || data.estimatorVersion !== 1 || !['anthropic', 'openai', 'custom'].includes(data.basis) ||
      !['complete', 'partial'].includes(data.coverage) || !Array.isArray(data.categories) || data.categories.length > USAGE_INPUT_CATEGORIES.length ||
      !Array.isArray(data.flags) || data.flags.length > 17 || !Array.isArray(data.sources) || data.sources.length > 32) return null
  const remaining = new Map<string, number>()
  for (const item of data.categories) {
    if (!Array.isArray(item) || item.length !== 2 || !USAGE_INPUT_CATEGORIES.includes(item[0]) || !validTokens(item[1]) || remaining.has(item[0])) return null
    remaining.set(item[0], item[1])
  }
  const categories = [...remaining]
  const sources: UsageInputProfile['sources'] = []
  for (const item of data.sources) {
    if (!Array.isArray(item) || item.length !== 6) return null
    const [category, ref, tokens, repeated, first, unknown] = item
    const available = remaining.get(category)
    if (available === undefined || typeof ref !== 'string' || !sourceRefPattern.test(ref) || ![tokens, repeated, first, unknown].every(validTokens) ||
        repeated + first + unknown !== tokens || available < tokens) return null
    remaining.set(category, available - tokens)
    if (sourcesAllowed) sources.push([category, ref, tokens, repeated, first, unknown])
  }
  return {
    version: data.version, basis: data.basis, estimatorVersion: data.estimatorVersion, coverage: data.coverage,
    flags: data.flags.filter(flag => USAGE_INPUT_FLAGS.includes(flag)), categories,
    unclassified: [...remaining.values()].reduce((sum, n) => sum + n, 0),
    ...(sourcesAllowed ? { sources } : { sourcesRestricted: true }),
  }
}
