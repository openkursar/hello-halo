import { expect, it, vi } from 'vitest'
import { useState } from 'react'
import { HttpTriggerCard } from '../../../src/renderer/components/common/HttpTriggerCard'

vi.mock('../../../src/renderer/api', () => ({ api: { isRemoteMode: () => false } }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: () => vi.fn() }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: vi.fn(), useEffect: vi.fn(), useMemo: (fn: () => unknown) => fn()
}))

it.each(['app', 'team'] as const)('never builds a %s trigger from a manual gateway', kind => {
  const path = kind === 'app' ? '/api/apps/id/trigger' : '/api/teams/id/run'
  function render(configuredRelay?: boolean) {
    const status = {
      configuredRelay, enabled: true,
      server: { running: true, token: 'fixture', localUrl: 'http://localhost', lanUrl: 'http://lan.invalid' },
      tunnel: { status: 'running', mode: 'relay', url: 'https://gateway.invalid' }
    }
    for (const value of [true, true, status, null, 'internet']) vi.mocked(useState).mockReturnValueOnce([value, vi.fn()])
    return JSON.stringify(HttpTriggerCard({ kind, id: 'id' }))
  }
  expect(render()).toContain(`https://gateway.invalid${path}`)
  for (const configured of [true, false]) {
    const card = render(configured)
    expect(card).not.toContain('gateway.invalid')
    expect(card).toContain('http://lan.invalid')
    expect(card).toContain(`http://localhost${path}`)
  }
})
