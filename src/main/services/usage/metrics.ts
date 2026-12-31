import type { UsageComponent, UsageComponents, UsageQuality, UsageTotal } from '../../../shared/types/usage'
import type { UsageInterval } from './facts'

const tokenKeys = ['input', 'output', 'cacheRead', 'cacheCreation'] as const
const qualityRank = { absent: 0, zero_filled: 1, estimated: 2, reported: 3 } as const
const absent: UsageComponent = { value: null, quality: 'absent' }

const componentKeys = [...tokenKeys, 'reasoning'] as const
export type UsageComponentKey = typeof componentKeys[number]
export type UsageCounts = Partial<Record<UsageComponentKey | 'total', unknown>>

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function weaker(left: UsageQuality, right: UsageQuality): UsageQuality {
  return qualityRank[left] < qualityRank[right] ? left : right
}

function splitPrompt(usage: UsageComponents, total: number | undefined): void {
  const { input, output, cacheRead, cacheCreation } = usage
  const prompt = input.value
  if (prompt === null || input.quality === 'zero_filled') return
  const read = cacheRead.value ?? 0
  const write = cacheCreation.value ?? 0
  const extra = total !== undefined && output.quality === 'reported' ? total - prompt - output.value! : undefined

  // A gateway can expose separate counters in an OpenAI envelope. A subset larger
  // than its parent alone does not establish that the counters are additive.
  if (extra !== undefined && extra > 0 && extra === read + write) {
    usage.inputIncludesCacheRead = false
    usage.inputIncludesCacheCreation = false
    return
  }
  if (write > 0) {
    if (extra === 0 && read + write <= prompt) usage.inputIncludesCacheCreation = true
    else if (extra === write && read <= prompt && write !== read) usage.inputIncludesCacheCreation = false
    else {
      usage.unsplittable = true
      usage.cacheCreation = absent
    }
  }
  if (read > prompt || cacheRead.quality === 'estimated') {
    usage.unsplittable = true
    usage.cacheRead = absent
    usage.inputIncludesCacheRead = undefined
  }
  const included = (usage.cacheRead.value ?? 0) + (usage.inputIncludesCacheCreation ? write : 0)
  if (included) usage.input = { value: prompt - included, quality: input.quality }
  usage.inputInclusive = usage.cacheRead.quality !== 'reported'
}

export function normalizeUsage(
  raw: UsageCounts = {}, estimates: UsageCounts = {}, zeroFilled: readonly UsageComponentKey[] = [], inclusive = false,
  protocol?: string, outcome?: string,
): UsageComponents {
  const total = validCount(raw.total) ? raw.total : undefined
  const unsettled = outcome === 'failed' || outcome === 'cancelled'
  function component(key: UsageComponentKey): UsageComponent {
    const reported = raw[key]
    if (validCount(reported)) return { value: reported, quality: 'reported' }
    const estimate = estimates[key]
    if (total === undefined && !unsettled && validCount(estimate) && estimate > 0) {
      // A full-prompt estimate cannot be added to separately reported cache tokens.
      const overlapsCache = key === 'input' && ((validCount(raw.cacheRead) && raw.cacheRead > 0) ||
        (validCount(raw.cacheCreation) && raw.cacheCreation > 0))
      if (!overlapsCache) return { value: estimate, quality: 'estimated' }
    }
    return zeroFilled.includes(key) ? { value: 0, quality: 'zero_filled' } : absent
  }
  const usage: UsageComponents = {
    input: component('input'), output: component('output'), cacheRead: component('cacheRead'),
    cacheCreation: component('cacheCreation'), reasoning: component('reasoning'), inputInclusive: false,
    normalizationVersion: 2, protocol, inputIncludesCacheRead: inclusive,
    inputIncludesCacheCreation: inclusive ? undefined : false,
    outputIncludesReasoning: inclusive || protocol === 'anthropic' ? true : undefined,
  }
  if (unsettled && total === undefined) {
    for (const key of ['input', 'output'] as const) {
      const value = estimates[key]
      if (!validCount(raw[key]) && validCount(value)) (usage.unsettledEstimate ??= {})[key] = value
    }
  }
  if (inclusive) splitPrompt(usage, total)
  if (usage.outputIncludesReasoning && usage.output.quality === 'estimated' && usage.reasoning.quality === 'reported') {
    // Reported reasoning is a lower bound, not an extra charge on top of estimated output.
    usage.output.value = Math.max(usage.output.value!, usage.reasoning.value!)
  }
  if (usage.reasoning.value !== null && (usage.outputIncludesReasoning !== true ||
      (usage.output.quality === 'reported' && usage.reasoning.value > usage.output.value!))) {
    usage.unsplittable = true
    usage.outputIncludesReasoning = undefined
    if (usage.reasoning.value > 0) usage.reasoning = absent
  }
  if (total !== undefined) {
    usage.providerTotal = { value: total, quality: 'reported' }
    const sum = tokenKeys.reduce((n, key) => n + (usage[key].value ?? 0), 0)
    if (sum !== total || usage.input.quality !== 'reported' || usage.output.quality !== 'reported') usage.unsplittable = true
    // Do not expose mutually impossible components as an additive breakdown.
    if (sum > total) {
      for (const key of componentKeys) if (raw[key] !== 0) usage[key] = absent
    }
  }
  if (usage.unsplittable) {
    for (const key of componentKeys) {
      const value = raw[key]
      if (usage[key].quality === 'absent' && validCount(value)) (usage.unallocated ??= {})[key] = value
    }
  }
  return usage
}

/** Only compare one complete reported prompt against an input profile, never a sum of sends. */
export function reportedInputTokens(usage: UsageComponents): number | undefined {
  const { input, cacheRead, cacheCreation } = usage
  if (usage.unsplittable || input.quality !== 'reported' || input.value === null) return
  if (!usage.inputIncludesCacheRead && (cacheRead.quality !== 'reported' || cacheCreation.quality !== 'reported')) return
  return input.value + (cacheRead.value ?? 0) + (cacheCreation.value ?? 0)
}

export function measureUsage(usage: UsageComponents): UsageTotal {
  if (usage.measured) return usage.measured
  let total = 0
  let estimated = 0
  let supplied = 0
  for (const key of tokenKeys) {
    const { value, quality } = usage[key]
    total += value ?? 0
    if (quality === 'estimated') estimated += value ?? 0
    if (quality === 'reported' || quality === 'estimated') supplied++
  }
  const reported = usage.providerTotal?.value
  const coverage = supplied === 0 && reported == null ? 'none' : supplied === 4 && !usage.unsplittable ? 'complete' : 'partial'
  return { total: reported ?? total, estimated: reported == null ? estimated : 0, coverage }
}

function hasCacheRead(usage: UsageComponents): boolean {
  return usage.cacheRead.quality === 'reported' || usage.cacheRead.quality === 'estimated'
}

/** Accumulate effective rows before paging. A mixed component's quality alone cannot recover its estimated share. */
export function mergeUsageInto(result: UsageComponents, usage: UsageComponents): void {
  const nextTotal = measureUsage(usage)
  const previousTotal = result.measured
  if (previousTotal) {
    previousTotal.total += nextTotal.total
    previousTotal.estimated += nextTotal.estimated
    if (previousTotal.coverage !== nextTotal.coverage) previousTotal.coverage = 'partial'
    result.providerTotal = undefined
    result.unallocated = undefined
    result.inputIncludesCacheRead = undefined
    result.inputIncludesCacheCreation = undefined
    result.outputIncludesReasoning = undefined
    result.protocol = undefined
    if (result.normalizationVersion !== usage.normalizationVersion) result.normalizationVersion = undefined
  } else {
    result.measured = { ...nextTotal }
    result.normalizationVersion = usage.normalizationVersion
    result.providerTotal = usage.providerTotal
    result.unallocated = usage.unallocated
    result.inputIncludesCacheRead = usage.inputIncludesCacheRead
    result.inputIncludesCacheCreation = usage.inputIncludesCacheCreation
    result.outputIncludesReasoning = usage.outputIncludesReasoning
    result.protocol = usage.protocol
  }
  if (usage.cacheReadPartial || (previousTotal && hasCacheRead(result) !== hasCacheRead(usage))) result.cacheReadPartial = true
  result.inputInclusive ||= usage.inputInclusive
  if (usage.unsplittable) result.unsplittable = true
  if (usage.unsettledEstimate) {
    const sum = result.unsettledEstimate ??= {}
    for (const key of ['input', 'output'] as const) {
      const value = usage.unsettledEstimate[key]
      if (value !== undefined) sum[key] = (sum[key] ?? 0) + value
    }
  }
  for (const key of componentKeys) {
    const previous = result[key]
    const next = usage[key]
    if (next.value === null) continue
    if (previous.value === null || previous.quality === 'zero_filled') result[key] = next
    else if (next.quality !== 'zero_filled') result[key] = {
      value: previous.value + next.value,
      quality: weaker(previous.quality, next.quality),
    }
  }
}

export function mergeUsage(components: Iterable<UsageComponents>): UsageComponents {
  const result = normalizeUsage()
  for (const usage of components) mergeUsageInto(result, usage)
  return result
}

export function unionIntervals(intervals: readonly UsageInterval[]): UsageInterval[] {
  const sorted = intervals.filter(({ startedAt, endedAt }) => endedAt > startedAt).sort((a, b) => a.startedAt - b.startedAt)
  const merged: UsageInterval[] = []
  for (const interval of sorted) {
    const last = merged.at(-1)
    if (last && interval.startedAt <= last.endedAt) last.endedAt = Math.max(last.endedAt, interval.endedAt)
    else merged.push({ ...interval })
  }
  return merged
}

export function subtractIntervals(included: readonly UsageInterval[], excluded: readonly UsageInterval[]): UsageInterval[] {
  const source = unionIntervals(included)
  const mask = unionIntervals(excluded)
  const result: UsageInterval[] = []
  let maskIndex = 0
  for (const { startedAt, endedAt } of source) {
    let left = startedAt
    while (maskIndex < mask.length && mask[maskIndex].endedAt <= left) maskIndex++
    while (maskIndex < mask.length && mask[maskIndex].startedAt < endedAt) {
      const overlap = mask[maskIndex]
      if (overlap.startedAt > left) result.push({ startedAt: left, endedAt: overlap.startedAt })
      left = Math.max(left, overlap.endedAt)
      if (left >= endedAt) break
      maskIndex++
    }
    if (left < endedAt) result.push({ startedAt: left, endedAt })
  }
  return result
}

const duration = (intervals: readonly UsageInterval[]) => intervals.reduce((total, interval) => total + interval.endedAt - interval.startedAt, 0)

export function workDuration(segments: readonly UsageInterval[], blocking: readonly UsageInterval[]): number {
  return duration(subtractIntervals(segments, blocking))
}

export function splitElapsed(
  bounds: UsageInterval, model: readonly UsageInterval[], tools: readonly UsageInterval[], wait: readonly UsageInterval[],
) {
  const clip = (intervals: readonly UsageInterval[]) => intervals.map(interval => ({
    startedAt: Math.max(interval.startedAt, bounds.startedAt), endedAt: Math.min(interval.endedAt, bounds.endedAt),
  }))
  const waiting = unionIntervals(clip(wait))
  const executingTools = subtractIntervals(clip(tools), waiting)
  const executingModel = subtractIntervals(clip(model), [...waiting, ...executingTools])
  const elapsedMs = Math.max(0, bounds.endedAt - bounds.startedAt)
  const waitMs = duration(waiting)
  const toolMs = duration(executingTools)
  const modelMs = duration(executingModel)
  return { elapsedMs, modelMs, toolMs, waitMs, otherMs: elapsedMs - modelMs - toolMs - waitMs }
}

export function localDay(timestamp: number, offsetMinutes: number): string {
  return new Date(timestamp + offsetMinutes * 60_000).toISOString().slice(0, 10)
}

const dayMs = 86_400_000
const dayFormats = new Map<string, Intl.DateTimeFormat>()

function dayFormat(timeZone: string) {
  let format = dayFormats.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    if (dayFormats.size >= 32) dayFormats.delete(dayFormats.keys().next().value!)
    dayFormats.set(timeZone, format)
  }
  return format
}

export function recordedDayAt(offsetMinutes: number, timeZone?: string | null) {
  let format: Intl.DateTimeFormat | undefined
  if (timeZone && timeZone !== 'UTC') {
    try {
      format = dayFormat(timeZone)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      console.warn('[Usage] Invalid recorded timezone; using its captured offset')
    }
  }
  const offset = timeZone === 'UTC' ? 0 : offsetMinutes * 60_000
  const dayAt = format ? (timestamp: number) => format.format(timestamp) : (timestamp: number) => localDay(timestamp, offset / 60_000)
  return { dayAt, offset, format }
}

export function* localDaySlices({ startedAt, endedAt }: UsageInterval, offsetMinutes: number, timeZone?: string | null) {
  const { dayAt, offset, format } = recordedDayAt(offsetMinutes, timeZone)
  const lastDay = endedAt > startedAt ? dayAt(endedAt - 1) : null
  for (let start = startedAt; start < endedAt;) {
    const day = dayAt(start)
    let end = endedAt
    if (day !== lastDay) {
      if (format) {
        let lower = start
        let upper = Math.min(endedAt, start + 2 * dayMs)
        while (upper - lower > 1) {
          const middle = lower + Math.floor((upper - lower) / 2)
          if (dayAt(middle) === day) lower = middle
          else upper = middle
        }
        end = upper
      } else {
        end = Math.min(endedAt, (Math.floor((start + offset) / dayMs) + 1) * dayMs - offset)
      }
    }
    yield { day, startedAt: start, durationMs: end - start }
    start = end
  }
}
