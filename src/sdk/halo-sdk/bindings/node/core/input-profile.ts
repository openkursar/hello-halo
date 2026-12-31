import type { InputSegment } from '../contracts/core/input-profile.js';
import type { SDKMessage } from '../contracts/core/query-types.js';
import type { SDKSession } from '../contracts/core/session.js';
import { getLogger } from '../utils/logger.js';

const categories = new Set<InputSegment['category']>([
  'system', 'memory', 'knowledge', 'attachment', 'user', 'collaboration', 'host', 'automation', 'environment', 'history',
]);

/** Drop invalid annotations without changing admission of the actual message. */
export function boundedSegments(value?: InputSegment[]): InputSegment[] | undefined {
  if (value === undefined) return undefined;
  const invalid: InputSegment[] = [{ start: 0, end: 0, category: 'host' }];
  try {
    if (!Array.isArray(value) || value.length > 64) return invalid;
    const result: InputSegment[] = [];
    for (const { start, end, block = 0, category, ref } of value) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(block)
        || !categories.has(category) || (ref !== undefined && !Number.isSafeInteger(ref))) return invalid;
      result.push({ start, end, block, category, ...(ref !== undefined && { ref }) });
    }
    return result;
  } catch {
    getLogger('InputProfile').warn('Unreadable segment metadata discarded');
    return invalid;
  }
}

type Control = Pick<SDKSession, 'setInputProfile'>;
export type RuntimeQuery = AsyncGenerator<SDKMessage, void, undefined> & Control;

/** Keep runtime queries lazy, including when the setting changes before the first pull. */
export function controlledQuery<T extends Control>(create: () => Promise<T>, run: (owner: T, ready: Promise<void>) => AsyncGenerator<SDKMessage, void, undefined>): RuntimeQuery {
  let session: T | undefined;
  let pending: boolean | undefined;
  const iterator = (async function* () {
    session = await create();
    try { yield* run(session, pending === undefined ? Promise.resolve() : session.setInputProfile(pending)); }
    finally { session = undefined; }
  })();
  return Object.assign(iterator, {
    async setInputProfile(enabled: boolean) {
      if (session) await session.setInputProfile(enabled);
      else pending = enabled;
    },
  });
}
