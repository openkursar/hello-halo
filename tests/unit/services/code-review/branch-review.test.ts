import { describe, it, expect, vi } from 'vitest'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { initRepo, isolateGit, makeTempDir, removeRepoDir } from '../git/_repo'
import type { CodeReviewTask } from '../../../../src/shared/types/message-task'
import { parseReferences } from '../../../../src/shared/content-reference'

const paths = vi.hoisted(() => ({ data: '', root: '' }))
vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: (id: string) => ({ id, path: paths.data, isTemp: false }),
  getSpaceDir: () => paths.root,
  hasSpace: () => true,
  touchSpaceActivity: () => undefined,
}))
vi.mock('../../../../src/main/services/tlon', () => ({ getSeedKBIds: () => [] }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: () => ({}) }))
vi.mock('../../../../src/main/services/agent', async () => {
  const { addMessage } = await import('../../../../src/main/services/conversation.service')
  return {
    ...(await vi.importActual<object>('../../../../src/main/services/agent/prompt-text')),
    getWorkingDir: () => paths.root,
    resolveDefaultEngine: async () => 'halo',
    closeToolset: () => ({ ok: true }),
    sendMessage: async ({ conversationId, task }: { conversationId: string; task: CodeReviewTask }) => {
      addMessage('space', conversationId, { role: 'user', content: '', metadata: { task } })
    },
  }
})

import { getLatestReview, startReview } from '../../../../src/main/services/code-review'
import { addMessage } from '../../../../src/main/services/conversation.service'

describe('branch review history', () => {
  it('keeps the captured versions in the conversation without creating or replacing a local baseline', async () => {
    const restore = isolateGit()
    const dir = makeTempDir()
    try {
      paths.data = join(dir, 'data')
      paths.root = join(dir, 'repo')
      const repo = initRepo(paths.root)
      repo.write('shared.ts', 'base\n')
      const base = repo.commitAll('base')
      repo.git('checkout', '-qb', 'topic')
      repo.write('shared.ts', 'topic\n')
      const tip = repo.commitAll('topic')
      repo.git('checkout', '-q', 'main')
      repo.write('shared.ts', 'local\n')
      const request = {
        spaceId: 'space', repoRoot: repo.root, variant: 'quick' as const, fileCount: 1,
        title: 'Review', language: 'en', scopeLabel: 'Commits on topic',
        scope: { kind: 'branch' as const, revision: 'topic', range: { base, tip } },
      }
      const latest = join(paths.data, '.halo', 'code-review', 'latest.json')
      const first = await startReview(request)
      expect(first.ok).toBe(true)
      expect(existsSync(latest)).toBe(false)
      const local = await startReview({ ...request, scope: { kind: 'uncommitted' }, scopeLabel: 'Uncommitted changes' })
      if (!local.ok) throw new Error(local.message)
      const original = readFileSync(latest)
      const result = await startReview(request)
      if (!result.ok) throw new Error(result.message)
      const source = { kind: 'diff', path: join(repo.root, 'shared.ts'), side: 'after', compareLabel: request.scopeLabel,
        repo: { root: repo.root, branch: 'topic', beforeRevision: base, afterRevision: tip } }
      const parsed = parseReferences([{ id: 'ref', source, quote: 'topic', range: { startLine: 1, endLine: 1 } }])
      if (!parsed.ok) throw new Error('Reference rejected')
      addMessage('space', result.conversationId, { role: 'user', content: 'Check this', metadata: { references: parsed.references } })
      repo.git('branch', '-f', 'topic', base)
      const file = join(paths.data, '.halo', 'conversations', `${result.conversationId}.json`)
      const messages = JSON.parse(readFileSync(file, 'utf8')).messages
      expect(messages[0].metadata.task.scope).toEqual(request.scope)
      expect(messages[1].metadata.references[0].source).toEqual(source)
      expect(readFileSync(latest)).toEqual(original)
      expect(getLatestReview('space', repo.root)).toEqual(local.record)
    } finally {
      restore()
      removeRepoDir(dir)
    }
  })
})
