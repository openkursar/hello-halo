/**
 * useAppFormValues — unsaved formValues survive override-only app refreshes
 * (new object reference, unchanged userConfig values), while real userConfig
 * changes and real app switches (appId change) still sync.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({ runner: null as any }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (v: any) => env.runner.state(v),
  useEffect: (fn: any, deps?: any[]) => env.runner.effect(fn, deps),
}))

import { useAppFormValues } from '../../../src/renderer/components/apps/app-form-sync'

class Runner {
  values: any[] = []
  deps: any[][] = []
  effects: Array<() => void> = []
  index = 0
  state(initial: any) {
    const i = this.index++
    if (!(i in this.values)) this.values[i] = initial
    return [this.values[i], (u: any) => { this.values[i] = typeof u === 'function' ? u(this.values[i]) : u }]
  }
  effect(fn: () => void, d?: any[]) {
    const i = this.index++
    const last = this.deps[i]
    if (!d || !last || d.length !== last.length || d.some((v, k) => v !== last[k])) {
      this.deps[i] = d ?? []
      this.effects.push(fn)
    }
  }
  render(appId: string, userConfig: Record<string, unknown>) {
    this.index = 0
    this.effects = []
    env.runner = this
    const out = useAppFormValues(appId, userConfig)
    for (const fn of this.effects.splice(0)) fn()
    return out
  }
}

describe('useAppFormValues value-keyed sync', () => {
  let r: Runner
  beforeEach(() => { r = new Runner() })

  it('override-only refresh (new app/userConfig object, same values) keeps unsaved form edits', () => {
    r.render('app-1', { url: 'https://x.example' })
    // User types unsaved edit:
    r.render('app-1', { url: 'https://x.example' }).setFormValues({ url: 'https://user-edit.example' })
    r.render('app-1', { url: 'https://x.example' })
    // Store refresh replaces app/userConfig object reference (override-only change):
    const after = r.render('app-1', { url: 'https://x.example' })
    expect(after.formValues.url).toBe('https://user-edit.example') // draft preserved!
  })

  it('real userConfig change and real app switch still reset form values', () => {
    r.render('app-1', { url: 'a' })
    r.render('app-1', { url: 'unsaved' })
    // Real persisted userConfig changed:
    r.render('app-1', { url: 'b' }); expect(r.values[0].url).toBe('b')
    r.render('app-1', { url: 'b' }).setFormValues({ url: 'dirty' })
    // Real app switch (app.id changed):
    r.render('app-2', { url: 'other' }); expect(r.values[0].url).toBe('other')
  })
})
