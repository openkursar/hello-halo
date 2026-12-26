import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { haloFileUrlToPath } from '../../../../src/shared/halo-file-url'
import {
  createConversation, deleteConversation, flushAllPendingIndexWrites, getConversation, withImageFiles, type Message,
} from '../../../../src/main/services/conversation.service'
import { onAgentEvent } from '../../../../src/main/services/agent/events'
import { injectMessage } from '../../../../src/main/services/agent/inject-message'
import { withInputImageFiles } from '../../../../src/main/services/agent/image-attachments'

const state = vi.hoisted(() => ({
  space: { id: 'space', path: '', isTemp: true },
  sessions: new Map<string, unknown>(),
  withdraw: vi.fn(),
}))
vi.mock('../../../../src/main/services/space.service', () => ({
  hasSpace: () => true, getSpace: () => state.space, touchSpaceActivity: () => {},
}))
vi.mock('../../../../src/main/services/tlon', () => ({ getSeedKBIds: () => [] }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: () => undefined }))
vi.mock('../../../../src/main/services/agent/helpers', () => ({ getWorkingDir: () => state.space.path }))
vi.mock('../../../../src/main/services/agent/session-manager', () => ({ v2Sessions: state.sessions }))
vi.mock('../../../../src/main/services/agent/live-turn', () => ({
  hasLiveTurn: () => true,
  sendIntoLiveTurn: (_id: string, _text: string, _images: unknown, options: { onWithdrawn: () => void }) => {
    state.withdraw.mockImplementation(options.onWithdrawn)
    return true
  },
}))

beforeEach(() => { state.space.path = mkdtempSync(join(tmpdir(), 'live-images-')) })
afterEach(async () => {
  flushAllPendingIndexWrites()
  await new Promise<void>(resolve => setImmediate(resolve))
  state.sessions.clear()
  state.withdraw.mockReset()
  rmSync(state.space.path, { recursive: true, force: true })
})

it('reuses the conversation preview after stop and reload, deleting it without deleting the same image used for OCR', () => {
  const { id: spaceId, path } = state.space
  const image = { id: 'photo', type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' } as const
  const previews: Message[] = []
  const portable: Message[] = []
  const subscription = onAgentEvent(event => {
    const messages = event.data.messages as Message[]
    previews.push(...withInputImageFiles(event.spaceId, messages))
    portable.push(...messages)
  })
  function append(supportsVision: boolean) {
    const { id } = createConversation(spaceId)
    state.sessions.set(id, { spaceId, session: {}, imageInput: { model: 'model', supportsVision, ocrAvailable: true } })
    injectMessage(id, '', undefined, [{ ...image }])
    state.withdraw()
    return id
  }
  try {
    const ocr = append(false)
    const vision = append(true)
    const [shared, , arrived, stopped] = previews.map(message => message.images![0])
    const preview = haloFileUrlToPath(arrived.url!)
    expect(arrived).toMatchObject({ id: image.id, data: '' })
    expect(stopped.url).toBe(arrived.url)
    expect(previews[3].metadata?.inputOutcome).toBe('stopped')
    expect(portable.map(message => message.images![0].data)).toEqual(Array(4).fill(image.data))
    expect(readFileSync(preview, 'utf8')).toBe('hello')
    expect(withImageFiles(spaceId, getConversation(spaceId, vision)!).messages[0].images![0].url).toBe(arrived.url)
    expect(deleteConversation(spaceId, vision)).toBe(true)
    expect(existsSync(preview)).toBe(false)
    expect(deleteConversation(spaceId, ocr)).toBe(true)
    expect(readdirSync(join(path, 'attachments'))).toHaveLength(1)
    expect(readFileSync(haloFileUrlToPath(shared.url!), 'utf8')).toBe('hello')
  } finally {
    subscription.dispose()
  }
})
