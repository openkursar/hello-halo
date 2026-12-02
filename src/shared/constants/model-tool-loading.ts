/**
 * Which models load Halo SDK tools on demand.
 *
 * On demand, the model sees a short service directory and reaches a tool by
 * searching for it and calling it through a generic wrapper. Only models
 * known to use that wrapper reliably get it; every other model has all of its
 * tools declared directly.
 *
 * The families live in model-capabilities.json (`onDemandToolLoading`). Ids
 * are normalised like the capability preset lookup (routing prefix up to the
 * last `/` dropped, lowercased), and one trailing `[1m]` is ignored. A family
 * matches only from the start of the id and at its stated version or later;
 * an unmatched or missing id is off.
 */

import presetData from '../data/model-capabilities.json'
import type { ModelCapabilitiesPreset } from '../types/model-capabilities'

const families = ((presetData as ModelCapabilitiesPreset).onDemandToolLoading?.families ?? []).map(family => ({
  pattern: new RegExp(`^(?:${family.pattern})`),
  major: family.minVersion[0] ?? 0,
  minor: family.minVersion[1] ?? 0,
}))

export function supportsOnDemandToolLoading(modelId: string | null | undefined): boolean {
  if (!modelId) return false
  const id = modelId.slice(modelId.lastIndexOf('/') + 1).toLowerCase().replace(/\[1m\]$/, '')
  return families.some(family => {
    const version = family.pattern.exec(id)?.groups
    if (!version?.major) return false
    const major = Number(version.major)
    const minor = Number(version.minor ?? 0)
    return major > family.major || (major === family.major && minor >= family.minor)
  })
}
