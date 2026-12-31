import type { UsageComponents } from '../../../../shared/types/usage'

export const componentColumns = [
  ['input', 'input', 'input'], ['output', 'output', 'output'], ['cacheRead', 'cache', 'cache_read'],
  ['cacheCreation', 'creation', 'creation'], ['reasoning', 'reasoning', 'reasoning'],
] as const

// Counts, rather than flags, let a late dispatch withdraw a prior estimate or an ambiguous split.
export const compositionColumns = ['observations', 'unavailable', 'inclusive', 'unsplittable',
  ...componentColumns.flatMap(([, name, value]) => [value, `${name}_known`, `${name}_estimated`, `${name}_filled`])]
export const compositionParameters = compositionColumns.map(() => '?').join(', ')

const measures = ['total', 'estimated', 'complete', 'partial', 'missing']
const cacheColumns = ['observations', 'cache_read', 'cache_known', 'cache_estimated']
const cacheIndices = cacheColumns.map(name => compositionColumns.indexOf(name))
const activityColumns = [...measures, ...cacheColumns]
const accumulate = (columns: string[]) => columns.map(name => `${name} = ${name} + excluded.${name}`).join(', ')
export const activityTokenColumns = activityColumns.join(', ')
export const activityTokenTotals = accumulate(activityColumns)
export const tokenTotals = accumulate([...measures, 'attempts', 'retries', 'failed', ...compositionColumns])

export function activityCacheValues(composition: number[]) {
  return cacheIndices.map(index => composition[index])
}

export function compositionValues(usage: UsageComponents, sign: 1 | -1) {
  if (usage.normalizationVersion !== 2) return [sign, sign, ...compositionColumns.slice(2).map(() => 0)]
  const values = [sign, 0, usage.inputInclusive ? sign : 0, usage.unsplittable ? sign : 0]
  for (const [key] of componentColumns) {
    const { value, quality } = usage[key]
    values.push(sign * (value ?? 0), quality === 'reported' || quality === 'estimated' ? sign : 0,
      quality === 'estimated' ? sign : 0, quality === 'zero_filled' ? sign : 0)
  }
  return values
}
