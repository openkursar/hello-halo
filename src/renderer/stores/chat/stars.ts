import { api } from '../../api'
import type { ChatGet, ChatSet, ChatState, ConversationMeta } from './internal'

type Star = { starred: boolean; updatedAt?: string }

function withStar<T extends ConversationMeta>(meta: T, star?: Star): T {
  if (!star || (!!meta.starred === star.starred && (!star.updatedAt || star.updatedAt === meta.updatedAt))) return meta
  return { ...meta, starred: star.starred || undefined, updatedAt: star.updatedAt ?? meta.updatedAt }
}

// Keep only changes that overtake a read. Even an initially empty list can receive a pin.
const reads = new Set<ReturnType<typeof startStarRead>>()
export function startStarRead(spaceId: string, id?: string) {
  const changes = new Map<string, Star>()
  const read = {
    spaceId, id, changes,
    merge: <T extends ConversationMeta>(meta: T) => withStar(meta, changes.get(meta.id)),
    close: (): void => { reads.delete(read) }
  }
  reads.add(read)
  return read
}

function remember(spaceId: string, id: string, star: Star) {
  for (const read of reads) {
    if (read.spaceId === spaceId && (!read.id || read.id === id)) read.changes.set(id, star)
  }
}

export function starPatch(state: ChatState, spaceId: string, id: string, starred: boolean, updatedAt?: string) {
  const star = { starred, updatedAt }
  remember(spaceId, id, star)
  const space = state.spaceStates.get(spaceId)
  const row = space?.conversations.find(meta => meta.id === id)
  const cached = state.conversationCache.get(id)
  let { spaceStates, conversationCache } = state
  const updated = row && withStar(row, star)
  if (space && updated && updated !== row) {
    spaceStates = new Map(spaceStates)
    spaceStates.set(spaceId, { ...space, conversations: space.conversations.map(meta => meta === row ? updated : meta) })
  }
  const detail = cached?.spaceId === spaceId && withStar(cached, star)
  if (detail && detail !== cached) {
    conversationCache = new Map(conversationCache)
    conversationCache.set(id, detail)
  }
  return spaceStates === state.spaceStates && conversationCache === state.conversationCache ? state : { spaceStates, conversationCache }
}

/** An index read also repairs detail caches after a connection gap, without reading messages. */
export function listPatch(state: ChatState, spaceId: string, conversations: ConversationMeta[]) {
  const spaceStates = new Map(state.spaceStates)
  const space = spaceStates.get(spaceId) ?? { currentConversationId: null }
  spaceStates.set(spaceId, { ...space, conversations })
  let conversationCache = state.conversationCache
  for (const meta of conversations) {
    const cached = state.conversationCache.get(meta.id)
    if (cached?.spaceId !== spaceId || !!cached.starred === !!meta.starred) continue
    const star = { starred: !!meta.starred, updatedAt: meta.updatedAt }
    remember(spaceId, meta.id, star)
    if (conversationCache === state.conversationCache) conversationCache = new Map(conversationCache)
    conversationCache.set(meta.id, withStar(cached, star))
  }
  return { spaceStates, conversationCache }
}

type StarView = (spaceId: string | undefined, recover: boolean) => void
const views = new Set<StarView>()
export function watchStarViews(listener: StarView) {
  views.add(listener)
  return () => { views.delete(listener) }
}
export function notifyStarViews(spaceId: string | undefined, recover: boolean) {
  for (const view of views) view(spaceId, recover)
}

const refreshing = new Map<string, Promise<void>>()
export function refreshStarIndex(store: { getState: ChatGet; setState: ChatSet }, spaceId: string): Promise<void> {
  const previous = refreshing.get(spaceId)
  if (previous) return previous
  const stars = startStarRead(spaceId)
  const request = api.listConversations(spaceId).then(result => {
    if (!result.success || !result.data) throw new Error('Index read refused')
    const rows = result.data as ConversationMeta[]
    store.setState(state => {
      const space = state.spaceStates.get(spaceId)
      if (!space) return state
      const pins = new Map(rows.map(meta => [meta.id, stars.merge(meta)]))
      let changed = false
      const next = space.conversations.map(meta => {
        const saved = pins.get(meta.id)
        if (!saved || !!meta.starred === !!saved.starred) return meta
        changed = true
        const star = { starred: !!saved.starred, updatedAt: saved.updatedAt }
        remember(spaceId, meta.id, star)
        return withStar(meta, star)
      })
      return changed ? listPatch(state, spaceId, next) : state
    })
  }).catch(error => console.warn('[ChatStore] Pin refresh failed', { spaceId, error })).finally(() => {
    stars.close()
    refreshing.delete(spaceId)
  })
  refreshing.set(spaceId, request)
  return request
}
