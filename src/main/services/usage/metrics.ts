import type { UsageComponent, UsageComponents, UsageQuality, UsageTotal } from '../../../shared/types/usage'
import type { UsageInterval } from './facts'

const tokenKeys = ['input', 'output', 'cacheRead', 'cacheCreation'] as const
const qualityRank = { absent: 0, zero_filled: 1, estimated: 2, reported: 3 } as const
const absent: UsageComponent = { value: null, quality: 'absent' }

export type UsageComponentKey = Exclude<keyof UsageComponents, 'inputInclusive'>
export type UsageCounts = Partial<Record<UsageComponentKey, unknown>>

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function weaker(left: UsageQuality, right: UsageQuality): UsageQuality {
  return qualityRank[left] < qualityRank[right] ? left : right
}

export function normalizeUsage(
  raw: UsageCounts = {}, estimates: UsageCounts = {}, zeroFilled: readonly UsageComponentKey[] = [], inclusive = false,
): UsageComponents {
  function component(key: UsageComponentKey): UsageComponent {
    const reported = raw[key]
    if (validCount(reported)) return { value: reported, quality: 'reported' }
    const estimate = estimates[key]
    if (validCount(estimate)) return { value: estimate, quality: 'estimated' }
    return zeroFilled.includes(key) ? { value: 0, quality: 'zero_filled' } : absent
  }
  let input = component('input')
  let cacheRead = component('cacheRead')
  const inputKnown = qualityRank[input.quality] >= qualityRank.estimated
  let inputInclusive = inclusive && inputKnown
  if (inclusive && inputKnown) {
    if (cacheRead.value !== null && qualityRank[cacheRead.quality] >= qualityRank.estimated && cacheRead.value <= input.value!) {
      input = { value: input.value! - cacheRead.value, quality: weaker(input.quality, cacheRead.quality) }
      inputInclusive = false
    } else {
      cacheRead = absent
    }
  }
  return { input, cacheRead, output: component('output'), cacheCreation: component('cacheCreation'), reasoning: component('reasoning'), inputInclusive }
}

export function measureUsage(usage: UsageComponents): UsageTotal {
  let total = 0
  let estimated = 0
  let supplied = 0
  for (const key of tokenKeys) {
    const { value, quality } = usage[key]
    total += value ?? 0
    if (quality === 'estimated') estimated += value ?? 0
    if (quality === 'reported' || quality === 'estimated') supplied++
  }
  return { total, estimated, coverage: supplied === 0 ? 'none' : supplied === 4 ? 'complete' : 'partial' }
}

export function mergeUsage(components: Iterable<UsageComponents>): UsageComponents {
  const result = normalizeUsage()
  for (const usage of components) {
    result.inputInclusive ||= usage.inputInclusive
    for (const key of [...tokenKeys, 'reasoning'] as const) {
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
