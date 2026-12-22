import { beforeEach, describe, expect, it, vi } from 'vitest'

const { inject } = vi.hoisted(() => ({ inject: vi.fn() }))
vi.mock('../../../src/renderer/api', () => ({ api: { appChatInject: inject } }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (text: string) => text } }))

import { injectTeamSessionMessage } from '../../../src/renderer/components/team/session-input'

const input = { appId: 'member', conversationId: 'app-chat:member:team:team:epoch', message: 'Please use the new evidence' }

beforeEach(() => inject.mockReset())

describe('local team session supplements', () => {
  it('uses app-chat live delivery for a team key without the unsupported virtual backend', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: true } })
    const fallback = vi.fn(async () => true)
    const references = [{ id: 'ref', content: 'evidence' }] as never
    expect(await injectTeamSessionMessage({ ...input, references }, fallback)).toBe(true)
    expect(inject).toHaveBeenCalledWith({ ...input, references })
    expect(fallback).not.toHaveBeenCalled()
  })

  it('uses the normal owner-send path when the current turn cannot accept the input', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: false } })
    const fallback = vi.fn(async () => true)
    expect(await injectTeamSessionMessage(input, fallback)).toBe(true)
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('keeps the response loss distinct when the turn ended just before injection', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: false } })
    const fallback = vi.fn(async () => ({ unconfirmed: true }))
    expect(await injectTeamSessionMessage(input, fallback)).toEqual({ unconfirmed: true })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('returns the draft when the owner stopped without restarting the work', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: false, stopped: true } })
    const fallback = vi.fn(async () => true)
    expect(await injectTeamSessionMessage(input, fallback)).toBe(false)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('sends the owner\'s words to wait behind a turn that serves a colleague', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: false, afterTurn: true, servesOther: 'colleague' } })
    const fallback = vi.fn(async () => true)
    const behind = vi.fn(async () => true)
    expect(await injectTeamSessionMessage(input, fallback, behind)).toBe(true)
    expect(behind).toHaveBeenCalledWith('colleague')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('still sends it after the turn when no waiting view is offered', async () => {
    inject.mockResolvedValue({ success: true, data: { delivered: false, afterTurn: true, servesOther: 'guest' } })
    const fallback = vi.fn(async () => true)
    expect(await injectTeamSessionMessage(input, fallback)).toBe(true)
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('does not send a follow-up to another server (afterTurn: %s)', async afterTurn => {
    inject.mockResolvedValue({ success: true, data: { delivered: false, afterTurn } })
    const fallback = vi.fn(async () => true)
    const behind = vi.fn(async () => true)
    expect(await injectTeamSessionMessage(input, fallback, behind, () => false)).toBe(false)
    expect(fallback).not.toHaveBeenCalled()
    expect(behind).not.toHaveBeenCalled()
  })

  it('keeps an authority refusal visible instead of falling back to a new privileged turn', async () => {
    inject.mockResolvedValue({ success: false, error: 'The target is not locally owned' })
    const fallback = vi.fn(async () => true)
    await expect(injectTeamSessionMessage(input, fallback)).rejects.toThrow('not locally owned')
    expect(fallback).not.toHaveBeenCalled()
  })
})
