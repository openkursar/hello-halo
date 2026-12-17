import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as sdk from '@hello-halo/agent-sdk/native'
import { effectiveSkillCatalog } from '../../../../src/main/apps/skills/catalog'
import type { AppManagerService } from '../../../../src/main/apps/manager'
import { registerAppBridge } from '../../../../src/main/services/app-bridge'
import { createHaloSdkModule } from '../../../../src/main/services/agent/halo'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'

vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => globalThis.__HALO_TEST_DIR__ }))

it('counts the same slash command from a global file and its workspace override as separate skills', async () => {
  const home = globalThis.__HALO_TEST_DIR__
  const workspace = join(home, 'with-override')
  const other = join(home, 'without-override')
  mkdirSync(other)
  for (const [root, instructions] of [[home, 'Global instructions'], [workspace, 'Workspace instructions']]) {
    const file = join(root, '.agents', 'skills', 'report', 'SKILL.md')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `---\nname: report\ndescription: Write a report\n---\n${instructions}\n`)
  }
  const manager = { listSkillRecords: () => [] } as unknown as AppManagerService
  registerAppBridge({ getAppManager: () => manager, createHaloAppsMcpServer: vi.fn(), onMcpAppsChange: () => () => {},
    getEffectiveSkillCatalog: (spaceId, workDir) => effectiveSkillCatalog({ manager, spaceId, workDir: workDir!,
      haloDir: join(home, '.halo'), spaceDataPath: null, legacyGlobalRoots: [] }) })
  const host = createHaloSdkModule(sdk)
  const ledger = createUsageDatabase(':memory:')
  const { observer } = createUsageCollector(fact => ledger.append([fact]))
  const modelInputs: string[] = []
  const provider = { id: 'fixture', name: 'fixture', capabilities: () => ({ streaming: true, toolCalling: true, thinking: false,
    imageInput: false, pdfInput: false, audioInput: false, videoInput: false, caching: false, systemPromptStyle: 'top_level' }),
    async createMessage() { throw new Error('Unexpected non-streaming request') },
    async *createMessageStream(request: { messages: unknown }) {
      modelInputs.push(JSON.stringify(request.messages))
      yield { type: 'message_start', id: 'turn', model: 'fixture', usage: { input_tokens: 1 } }
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
      yield { type: 'text_delta', index: 0, text: 'Reported.' }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', stopReason: 'end_turn', usage: { output_tokens: 1 } }
      yield { type: 'message_stop' }
    },
  }
  try {
    for (const [spaceId, cwd] of [['first', workspace], ['second', other]]) {
      const session = await host.createSession({ model: 'fixture', provider, workerGroup: spaceId, cwd, env: { HOME: home, USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.config') }, persistSession: false, tools: ['Skill'], settingSources: [], usageEvents: true })
      try {
        observer.opened({ key: spaceId, engine: 'halo', routed: false, kind: 'session' })
        observer.attached?.(spaceId, { context: { workspace: { key: spaceId }, workKind: 'space_chat', channel: 'desktop', trigger: 'user_message', initiator: 'owner' } })
        await session.send('/report')
        for await (const frame of session.stream()) {
          observer.frame(spaceId, frame)
          if (frame.type === 'result') { expect(frame.is_error).toBe(false); break }
        }
      } finally { session.close() }
    }
    expect(modelInputs).toHaveLength(2)
    expect(modelInputs[0]).toContain('Workspace instructions')
    expect(modelInputs[1]).toContain('Global instructions')
    const details = createUsageDetails(ledger, createUsageQueries(ledger))
    expect(details.tools({ period: 'week', offset: 0, timezone: 'UTC', view: 'skills' }).rows).toMatchObject([
      { key: 'global:report', name: 'report', scope: 'global', loaded: 1, requests: 1 },
      { key: 'space:report', name: 'report', scope: 'space', loaded: 1, requests: 1 },
    ])
  } finally { await host.close(); ledger.close(true) }
})
