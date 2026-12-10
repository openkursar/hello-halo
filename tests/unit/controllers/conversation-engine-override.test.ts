import { beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  conversation: null as Record<string, unknown> | null,
  validate: vi.fn(),
  save: vi.fn(),
}))
vi.mock('../../../src/main/services/conversation.service', () => ({
  getConversation: () => state.conversation,
  updateConversation: (_spaceId: string, _id: string, updates: Record<string, unknown>) => {
    state.save(updates)
    return { ...state.conversation, ...updates }
  },
}))
vi.mock('../../../src/main/services/agent', () => ({
  assertEngineSourceSelection: state.validate,
  ensureEngineAvailable: async () => {},
  getLegacyEngine: () => 'halo',
}))
vi.mock('../../../src/main/foundation/config.service', () => ({ getConfig: () => ({}) }))
vi.mock('../../../src/main/platform/task-state', () => ({ getTaskStateService: () => ({}) }))

import { updateConversation } from '../../../src/main/controllers/conversation.controller'

beforeEach(() => {
  state.conversation = { id: 'chat', engineRoutingVersion: 1, engineId: 'halo', modelSourceId: 'removed-account', modelId: 'old-model' }
  state.validate.mockReset().mockResolvedValue(undefined)
  state.save.mockReset()
})

it('checks an engine change against the stored account as stored, not as a new account choice', async () => {
  expect(await updateConversation('space', 'chat', { engineOverride: 'dsh' })).toMatchObject({ success: true })
  expect(state.validate).toHaveBeenCalledWith('dsh', expect.objectContaining({ modelSourceId: 'removed-account' }), { choosingAccount: false })
  expect(state.save).toHaveBeenCalledWith({ engineOverride: 'dsh' })
})

it('marks an account change as a new choice that must still exist', async () => {
  expect(await updateConversation('space', 'chat', { modelSourceId: 'picked', modelId: 'm' })).toMatchObject({ success: true })
  expect(state.validate).toHaveBeenCalledWith('halo', expect.objectContaining({ modelSourceId: 'picked' }), { choosingAccount: true })
})

it('does not save an engine change the account check refuses', async () => {
  state.validate.mockRejectedValueOnce(new Error('This account requires Claude Code. Choose Claude Code or another model account.'))
  expect(await updateConversation('space', 'chat', { engineOverride: 'dsh' })).toMatchObject({ success: false, error: expect.stringContaining('Claude Code') })
  expect(state.save).not.toHaveBeenCalled()
})
