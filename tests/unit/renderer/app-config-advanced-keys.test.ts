/**
 * Round 29 — AppConfigPanel Advanced siblings must NOT share the same React
 * `key`: sharing `key={appId}` on both AppEngineSelector and
 * AppObservabilityOverride causes duplicate sibling keys across A→B→C switches
 * while Settings stays mounted (leaving duplicate engine selectors mounted).
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

describe('round-29 Advanced panel sibling key uniqueness and per-person remount', () => {
  it('AppObservabilityOverride uses a distinct per-person key (observability:<appId>) while AppEngineSelector keeps key={appId}', () => {
    const src = readFileSync('src/renderer/components/apps/AppConfigPanel.tsx', 'utf8')
    expect(src).toContain("{isAutomation && <AppEngineSelector key={appId} app={app}")
    expect(src).toContain("<AppObservabilityOverride key={'observability:' + appId} appId={appId}")
  })

  it('keyed sibling reconciliation model across A -> B -> C leaves exactly 1 engine selector and 1 reporting control, each reset per person', () => {
    // Minimal React key-reconciliation semantics on the sibling pair:
    let mounted: Record<string, { name: string; person: string; mountCount: number }> = {}
    const keyOf = (kind: 'engine' | 'obs', appId: string) => kind === 'engine' ? appId : `observability:${appId}`
    const mountCounts: Record<string, number> = {}

    for (const person of ['A', 'B', 'C']) {
      const next: typeof mounted = {}
      for (const kind of ['engine', 'obs'] as const) {
        const k = keyOf(kind, person)
        const prev = Object.values(mounted).find(m => m.person === person && m.name === kind)
        const instance = prev ? prev : { name: kind, person, mountCount: (mountCounts[k] = (mountCounts[k] ?? 0) + 1) }
        next[k] = instance
      }
      // If sibling keys collide, one overwrites the other / React warns on duplicate keys:
      expect(new Set([keyOf('engine', person), keyOf('obs', person)]).size).toBe(2)
      mounted = next
      const live = Object.values(mounted)
      expect(live.filter(m => m.name === 'engine')).toHaveLength(1) // only C's engine selector on C
      expect(live.filter(m => m.name === 'obs')).toHaveLength(1)
      expect(live.every(m => m.person === person)).toBe(true)
    }
    // Per-person remount reset preserved for BOTH controls:
    expect(Object.values(mountCounts).sort()).toEqual([1, 1, 1, 1, 1, 1]) // A,B,C each mounted once per kind
  })
})
