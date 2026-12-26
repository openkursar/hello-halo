import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createConversation: vi.fn(), sendMessage: vi.fn(), deleteConversation: vi.fn(),
  retainConversationDetail: vi.fn(() => vi.fn()), forgetConversation: vi.fn(), show: vi.fn(),
}))
vi.mock('../../../src/renderer/api', () => ({ api: mocks }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (text: string) => text } }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ useChatStore: { getState: () => mocks } }))
vi.mock('../../../src/renderer/stores/notification.store', () => ({ useNotificationStore: { getState: () => mocks } }))

import { useTlonStore } from '../../../src/renderer/stores/tlon.store'

beforeEach(() => {
  vi.clearAllMocks()
  useTlonStore.setState({ chatSessions: {} })
  mocks.deleteConversation.mockResolvedValue({ success: true })
})

it('does not start a turn when creation finishes after leaving the knowledge base', async () => {
  mocks.createConversation.mockResolvedValueOnce({ success: true, data: { id: 'late' } })
  const sending = useTlonStore.getState().sendChatMessage('kb', 'question')
  await useTlonStore.getState().clearChat('kb')
  await sending
  expect(mocks.sendMessage).not.toHaveBeenCalled()
  expect(mocks.deleteConversation).toHaveBeenCalledWith('halo-temp', 'late')
})

it.each([{ success: false }, { success: true, data: false }])('does not forget a failed deletion and can retry: %j', async result => {
  useTlonStore.setState({ chatSessions: { kb: { conversationId: 'existing', generating: true, messages: [] } } })
  mocks.deleteConversation.mockResolvedValueOnce(result)
  await useTlonStore.getState().clearChat('kb')
  expect(mocks.forgetConversation).not.toHaveBeenCalled()
  expect(mocks.show).toHaveBeenCalledOnce()
  await useTlonStore.getState().clearChat('kb')
  expect(mocks.forgetConversation).toHaveBeenCalledWith('existing')
  expect(mocks.deleteConversation).toHaveBeenCalledTimes(2)
})

it('does not write a cancelled send error into the next knowledge chat', async () => {
  let reject!: (error: Error) => void
  mocks.sendMessage.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail }))
  useTlonStore.setState({ chatSessions: { kb: { conversationId: 'old', generating: false, messages: [] } } })
  const sending = useTlonStore.getState().sendChatMessage('kb', 'question')
  await useTlonStore.getState().clearChat('kb')
  useTlonStore.setState({ chatSessions: { kb: { conversationId: 'new', generating: false, messages: [] } } })
  reject(new Error('cancelled'))
  await sending
  expect(useTlonStore.getState().chatSessions.kb.messages).toHaveLength(0)
})
