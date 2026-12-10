import type { ReplyEnding } from './types/transcript'
import { validTimeoutMs } from './apps/team-turn-timeout'

/** `raw` as a reply ending this build knows, or undefined: a stored or received value is not trusted as one. */
export function readReplyEnding(raw: unknown): ReplyEnding | undefined {
  return raw === 'stopped' || raw === 'interrupted' || raw === 'step-limit' ? raw : undefined
}

export function readTeamTurnTimeoutMs(raw: unknown): number | undefined {
  return validTimeoutMs(raw) ? raw : undefined
}
