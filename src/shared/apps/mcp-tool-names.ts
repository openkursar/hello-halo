export function normalizeMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** Resolve only choices represented by the original names we have seen. */
export function projectMcpToolChoices(originals: readonly string[], exact: readonly string[], legacy: readonly string[]) {
  const represented = new Set<string>()
  const disabled = new Set(exact)
  const aliases = new Set(legacy)
  for (const name of originals) {
    const alias = normalizeMcpName(name)
    if (aliases.has(name)) {
      disabled.add(name)
      represented.add(name)
    }
    if (aliases.has(alias)) {
      disabled.add(name)
      represented.add(alias)
    }
  }
  return { disabled: [...disabled], unresolved: legacy.filter(name => !represented.has(name)) }
}

/** Keep a legacy choice until the user explicitly enables a tool it covered. */
export function updateMcpToolChoices(
  originals: readonly string[], exact: readonly string[], legacy: readonly string[], next: readonly string[],
) {
  const off = new Set(next)
  const unresolved = new Set(projectMcpToolChoices(originals, exact, legacy).unresolved)
  const enabled = new Set(originals.filter(name => !off.has(name)).flatMap(name => [name, normalizeMcpName(name)]))
  const keepLegacy = legacy.filter(name => unresolved.has(name) ? off.has(name) : !enabled.has(name))
  const covered = new Set(projectMcpToolChoices(originals, [], keepLegacy).disabled)
  const previousExact = new Set(exact)
  return {
    disabledTools: next.filter(name => previousExact.has(name) || (!unresolved.has(name) && !covered.has(name))),
    legacyDisabledTools: keepLegacy,
  }
}
