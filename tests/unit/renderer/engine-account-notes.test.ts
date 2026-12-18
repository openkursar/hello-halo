import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { EngineId } from '../../../src/shared/types/engine'

vi.mock('../../../src/renderer/i18n', () => ({
  getCurrentLanguage: () => 'en',
  useTranslation: () => ({ t: (text: string, args?: Record<string, string>) => text.replace(/{{(\w+)}}/g, (_, key) => args?.[key] ?? key) }),
}))

import { groupIncompatibleEngines } from '../../../src/renderer/components/ai-config/engine-choices'
import { EngineAccountNotes } from '../../../src/renderer/components/ai-config/EngineAccountNotes'

const ALL: EngineId[] = ['anthropic', 'halo', 'codex', 'dsh', 'pi']
const labels: Record<EngineId, string> = { anthropic: 'Claude Code', halo: 'Halo SDK', codex: 'Codex SDK', dsh: 'DeepSeek dsh', pi: 'Pi' }
const anthropicAccount = { provider: 'halo-cloud', authType: 'oauth', apiType: 'anthropic' }
const delegatedAccount = { provider: 'claude-code', authType: 'delegated' }

describe('which greyed-out engines get a reason', () => {
  it('names Codex for an account it cannot speak to', () => {
    expect(groupIncompatibleEngines(ALL, anthropicAccount, 'halo')).toEqual([{ code: 'codex-unsupported-protocol', engineIds: ['codex'] }])
  })
  it('groups every engine a Claude Code-only account rules out under one reason', () => {
    expect(groupIncompatibleEngines(ALL, delegatedAccount, 'anthropic')).toEqual([{ code: 'delegated-requires-cc', engineIds: ['halo', 'codex', 'dsh', 'pi'] }])
  })
  it('leaves out the chosen engine and its reason, which the picker already explains', () => {
    expect(groupIncompatibleEngines(ALL, delegatedAccount, 'halo')).toEqual([])
  })
  it('lists an engine offered twice only once', () => {
    expect(groupIncompatibleEngines(['halo', 'codex', 'codex'], { isGroup: true }, 'halo')).toEqual([{ code: 'codex-unsupported-group', engineIds: ['codex'] }])
  })
  it('says nothing when every listed engine can use the account', () => {
    expect(groupIncompatibleEngines(ALL, { provider: 'openai', authType: 'api-key', apiType: 'responses' }, 'halo')).toEqual([])
    expect(groupIncompatibleEngines(ALL, null, 'halo')).toEqual([])
  })
})

describe('the reason shown under an engine picker', () => {
  const render = (source: object | null, chosen: EngineId) =>
    renderToStaticMarkup(createElement(EngineAccountNotes, { engineIds: ALL, source, chosen, labels }))

  it('tells what Codex needs', () => {
    expect(render(anthropicAccount, 'halo')).toContain('Codex SDK needs an OpenAI-compatible model account (Chat Completions or Responses).')
  })
  it('names all the engines a Claude Code-only account cannot use in one sentence', () => {
    expect(render(delegatedAccount, 'anthropic')).toContain('This model account works only with Claude Code, so Halo SDK, Codex SDK, DeepSeek dsh, and Pi cannot be used.')
  })
  it('renders nothing when there is nothing to explain', () => {
    expect(render(null, 'halo')).toBe('')
  })
})
