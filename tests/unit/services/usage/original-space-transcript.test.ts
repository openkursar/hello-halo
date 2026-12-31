import * as fs from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { usageReadHandlers } from '../../../../src/main/controllers/usage.controller'

vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: (id: string) => id === 'space' ? { path: globalThis.__HALO_TEST_DIR__, isTemp: true } : null,
  getRegisteredSpaceLocation: (id: string) => id === 'space' ? { path: globalThis.__HALO_TEST_DIR__, isTemp: true } : undefined,
  hasSpace: (id: string) => id === 'space',
}))
vi.mock('../../../../src/main/services/tlon', () => ({ getSeedKBIds: () => [] }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: () => undefined }))
vi.mock('../../../../src/main/apps/runtime', () => ({ hasAppRunTranscript: vi.fn() }))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamStore: () => null }))
vi.mock('../../../../src/main/services/usage', () => ({ usageReadGeneration: () => 0, getUsageService: () => ({ queries: {
  detail: ({ activityId }: { activityId: string }) => ({ row: { activityId, label: { kind: 'space_chat' } },
    titleTargets: [{ activityId, spaceId: activityId, conversationId: 'cold' }],
    link: { conversationId: 'cold', target: { kind: 'space', spaceId: activityId } } }),
} }) }))
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync) }
})

it('checks a cold legacy transcript without reading, caching, or migrating its content', async () => {
  const { readFileSync, writeFileSync } = await import('fs')
  const directory = join(globalThis.__HALO_TEST_DIR__, 'conversations')
  fs.mkdirSync(directory)
  const file = join(directory, 'cold.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'cold', messages: [{ role: 'assistant', content: 'x'.repeat(8 * 1024 * 1024) }] }))
  vi.mocked(readFileSync).mockClear(); vi.mocked(writeFileSync).mockClear()
  const before = fs.statSync(file)
  const start = performance.now()
  expect((await usageReadHandlers.usageGetActivityDetail({ activityId: 'space' }))?.link?.exists).toBe(true)
  const duration = performance.now() - start
  expect((await usageReadHandlers.usageGetActivityDetail({ activityId: 'deleted-space' }))?.link?.exists).toBe(false)
  expect(readFileSync).not.toHaveBeenCalled()
  expect(writeFileSync).not.toHaveBeenCalled()
  expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs)
  expect(fs.readdirSync(directory)).toEqual(['cold.json'])
  console.info('[Usage] Cold transcript link check', { bytes: before.size, durationMs: duration })
})
