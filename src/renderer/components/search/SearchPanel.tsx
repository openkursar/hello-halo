/**
 * Search Panel — global command palette, prototype `#cmdk`.
 *
 * Two layers coexist here, matching the two real capabilities this app has
 * (the prototype only ever modeled the first one — its CMDK_ITEMS are a
 * static demo list, title-match only, no real full-text search):
 *
 * - Quick jump: instant, as-you-type title, source and category matching across
 *   conversations (current space), tasks, digital humans, and knowledge
 *   bases — click a row, it opens immediately. Matches the prototype's
 *   grouped-by-type results and its empty-query "quick actions + recent"
 *   view exactly.
 * - Message content search: the existing async full-text search across
 *   message bodies (not just titles), scoped to conversation/space/global,
 *   with a progress bar and cancel — kept as-is, just triggered explicitly
 *   now (via Enter / clicking the "search message content" row) instead of
 *   being the panel's only mode.
 *
 * Typing always shows the quick-jump layer first; running a message-content
 * search swaps the body to the existing results UI until the query changes
 * again.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  Search, Loader2, MessageSquare, CornerDownRight, ChevronDown, Check, RotateCw,
  SquarePen, Bot, FolderKanban, BookOpen, Settings, SquareCheckBig
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { api } from '@/api'
import { useChatStore, selectActiveConversationId } from '@/stores/chat.store'
import { useSpaceStore, useSpaceNameResolver } from '@/stores/space.store'
import { useAppStore } from '@/stores/app.store'
import { useAppsPageStore, tabForAppType } from '@/stores/apps-page.store'
import { useTlonStore } from '@/stores/tlon.store'
import { useSearchStore } from '@/stores/search.store'
import { useTranslation } from '@/i18n'
import { openSearchResultConversation } from '@/utils/conversation-navigation'
import { requestCategoryReveal } from '../../stores/conversation-categories.store'
import { useSidebarCandidatesStore, type SidebarSnapshot } from '../../stores/sidebar-candidates.store'
import { useSearchSidebarSnapshot, useSourceCandidates } from '../../hooks/useSidebarCandidates'
import type { SearchResult as SearchResultItem } from '../../../shared/types/search'
import { matchQuickJumps, useQuickJumpCandidates, type QuickJumpItem, type QuickJumpType } from './useQuickJumpCandidates'
import { openQuickJumpConversation } from './quick-jump-navigation'
import { searchSession } from './search-session'
import { trackNavigate } from '@/services/home-telemetry'

export type SearchScope = 'conversation' | 'space' | 'global'

interface SearchPanelProps {
  isOpen: boolean
  onClose: () => void
}

const TYPE_ICON: Record<QuickJumpType, typeof MessageSquare> = {
  conv: MessageSquare,
  agent: Bot,
  task: SquareCheckBig,
  kb: BookOpen,
}

// Group + render order matches the prototype's renderCmdk() type loop.
const GROUP_ORDER: QuickJumpType[] = ['conv', 'agent', 'task', 'kb']

export function SearchPanel({ isOpen, onClose }: SearchPanelProps) {
  return isOpen ? <OpenSearchPanel onClose={onClose} /> : null
}

const SearchWithoutSidebar = memo(function SearchWithoutSidebar({ spaceId, publish }: {
  spaceId: string
  publish: (snapshot?: SidebarSnapshot) => void
}) {
  const snapshot = useSearchSidebarSnapshot(spaceId)
  useEffect(() => {
    publish(snapshot)
    return () => publish(undefined)
  }, [publish, snapshot])
  return null
})

function OpenSearchPanel({ onClose }: Pick<SearchPanelProps, 'onClose'>) {
  const inputRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const navigate = useAppStore(state => state.navigate)

  const currentSpaceId = useChatStore(state => state.currentSpaceId)
  const setCurrentSpace = useChatStore(state => state.setCurrentSpace)
  const createConversation = useChatStore(state => state.createConversation)
  // The conversation on screen (a selected digital human's, else the regular one)
  // is what "this conversation" means for a search scope.
  const currentConversationId = useChatStore(selectActiveConversationId)
  const { spaces, haloSpace, setCurrentSpace: setSpaceStoreCurrentSpace } = useSpaceStore()

  const {
    query,
    searchedQuery,
    searchScope,
    results,
    isSearching,
    progress,
    setQuery,
    setSearchedQuery,
    setScope,
    setResults,
    setIsSearching,
    setProgress,
    showHighlightBar
  } = useSearchStore()

  const spaceName = useSpaceNameResolver()
  const currentSpaceName = currentSpaceId ? spaceName(currentSpaceId) : ''
  const recentLabel = currentSpaceName ? t('Recent in {{space}}', { space: currentSpaceName }) : t('Recent')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false)

  // A message-content search has been run for the query currently in the
  // box — show its results/progress instead of the quick-jump layer.
  const showDeepSearch = isSearching || results !== null

  const mode = showDeepSearch ? 'none' : query.trim() ? 'all' : 'recent'
  const sidebar = useSidebarCandidatesStore(state => mode === 'all' && currentSpaceId ? state.get(currentSpaceId) : undefined)
  const [fallback, setFallback] = useState<SidebarSnapshot>()
  const base = sidebar ?? (fallback?.spaceId === currentSpaceId ? fallback : undefined)
  const { snapshot, loading, retry } = useSourceCandidates(mode === 'all' ? base : undefined, query)
  const candidates = useQuickJumpCandidates(snapshot, mode)

  useEffect(() => {
    const state = useSearchStore.getState()
    searchSession.open(state.openSurface, state.searchScope, state.query)
    return () => searchSession.close()
  }, [])

  useEffect(() => {
    const unsubscribe = api.onSearchProgress((data: unknown) => {
      const progressData = data as { current: number; total: number; searchId: string }
      setProgress({ current: progressData.current, total: progressData.total })
    })
    return unsubscribe
  }, [setProgress])

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 30)
    return () => clearTimeout(timer)
  }, [])

  // Esc closes. ⌘K's toggle-closed behavior lives centrally in
  // useSearchShortcuts (see its comment) so there's exactly one place
  // deciding open-vs-close instead of two listeners racing each other.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const recentConversations = mode === 'recent' ? candidates : []
  const groups = useMemo(() => {
    const hits = matchQuickJumps(candidates, query)
    let offset = 0
    return GROUP_ORDER.map(type => {
      const items = hits.filter(hit => hit.type === type)
      const group = { type, items, offset }
      offset += items.length
      return group
    })
  }, [candidates, query])
  const quickHits = useMemo(() => groups.flatMap(group => group.items), [groups])

  const openQuickJumpItem = (item: QuickJumpItem) => {
    if (item.target === 'agent') {
      trackNavigate('apps', 'search', 'search')
      navigate('apps')
      // The page keeps the tab it was left on; a digital human opens in its own tab.
      useAppsPageStore.getState().setCurrentTab(tabForAppType('automation'))
      useAppsPageStore.getState().selectApp(item.appId)
      onClose()
      return
    }
    if (item.target === 'kb') {
      trackNavigate('tlon', 'search', 'search')
      navigate('tlon')
      useTlonStore.getState().selectKB(item.kbId)
      onClose()
      return
    }
    if (openQuickJumpConversation(item)) onClose()
  }

  const runNewConversation = async () => {
    trackNavigate('space', 'search', 'search')
    navigate('space')
    if (currentSpaceId) await createConversation(currentSpaceId)
    onClose()
  }
  const runNewAgent = () => { trackNavigate('apps', 'search', 'search'); navigate('apps'); onClose() }
  const runSwitchSpace = () => {
    trackNavigate('space', 'search', 'search')
    navigate('space')
    onClose()
    // Delay lets SpacePage (and SpaceSelector within it) finish mounting if
    // we just navigated here from a different page — matches the delay
    // handleResultClick already uses for the same reason.
    setTimeout(() => window.dispatchEvent(new CustomEvent('space-selector:open')), 300)
  }
  const runOpenKnowledgeBase = () => { trackNavigate('tlon', 'search', 'search'); navigate('tlon'); onClose() }
  const runOpenSettings = () => { trackNavigate('settings', 'search', 'search'); navigate('settings'); onClose() }

  const quickActions = useMemo(() => [
    { key: 'action:new-conv', type: 'new_conv', icon: SquarePen, label: t('New Conversation'), run: runNewConversation },
    { key: 'action:new-agent', type: 'new_agent', icon: Bot, label: t('New Digital Human'), run: runNewAgent },
    { key: 'action:switch-space', type: 'switch_space', icon: FolderKanban, label: t('Switch Workspace'), run: runSwitchSpace },
    { key: 'action:open-kb', type: 'open_kb', icon: BookOpen, label: t('Open Knowledge Base'), run: runOpenKnowledgeBase },
    { key: 'action:open-settings', type: 'open_settings', icon: Settings, label: t('Open Settings'), run: runOpenSettings },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [currentSpaceId, t])

  const handleSearch = async () => {
    if (!query.trim()) return
    setIsSearching(true)
    setProgress({ current: 0, total: 0 })
    setResults([])
    setSearchedQuery(query)

    let actualScope = searchScope
    let actualConvId: string | undefined
    let actualSpaceId: string | undefined

    switch (searchScope) {
      case 'conversation':
        if (currentConversationId && currentSpaceId) {
          actualConvId = currentConversationId
          actualSpaceId = currentSpaceId
        } else if (currentSpaceId) {
          actualScope = 'space'
          actualSpaceId = currentSpaceId
        } else {
          actualScope = 'global'
        }
        break
      case 'space':
        if (currentSpaceId) {
          actualSpaceId = currentSpaceId
        } else {
          actualScope = 'global'
        }
        break
      case 'global':
        actualScope = 'global'
        break
    }

    const runId = searchSession.queryStarted(actualScope, query.length)
    try {
      const response = await api.search(query, actualScope, actualConvId, actualSpaceId)
      if (response.success && response.data) {
        const found = response.data as SearchResultItem[]
        setResults(found)
        searchSession.queryEnded(runId, 'done', found.length)
      } else {
        console.error('[Search] Error:', response.error)
        searchSession.queryEnded(runId, 'error')
      }
    } catch (error) {
      console.error('[Search] Exception:', error)
      searchSession.queryEnded(runId, 'error')
    } finally {
      setIsSearching(false)
    }
  }

  const handleResultClick = async (result: SearchResultItem, index: number) => {
    searchSession.pick('message_result', 'message', index + 1)
    try {
      if (result.spaceId !== currentSpaceId) {
        const targetSpace = result.spaceId === 'halo-temp' && haloSpace ? haloSpace : spaces.find(s => s.id === result.spaceId)
        if (!targetSpace) return
        setSpaceStoreCurrentSpace(targetSpace)
        setCurrentSpace(result.spaceId)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      navigate('space')
      await openSearchResultConversation(result)
      requestCategoryReveal(result.spaceId, result.conversationId)
      showHighlightBar(searchedQuery, results ?? [], index)
      onClose()

      setTimeout(() => {
        const event = new CustomEvent('search:navigate-to-message', {
          detail: { messageId: result.messageId, query: searchedQuery }
        })
        window.dispatchEvent(event)
      }, 300)
    } catch (error) {
      console.error('[Search] Error navigating to result:', error)
    }
  }

  const handleCancel = async () => {
    searchSession.queryCancelled()
    await api.cancelSearch()
    setIsSearching(false)
  }

  type QuickAction = (typeof quickActions)[number]

  const activateAction = (action: QuickAction, index: number) => {
    searchSession.pick('action', action.type, index + 1)
    return action.run()
  }
  const activateRecent = (item: QuickJumpItem, index: number) => {
    searchSession.pick('recent', 'conv', index + 1)
    return openQuickJumpItem(item)
  }
  const activateHit = (item: QuickJumpItem, index: number) => {
    searchSession.pick('quick_hit', item.type, index + 1)
    return openQuickJumpItem(item)
  }
  const activateSearchMessages = (rank: number) => {
    searchSession.pick('search_messages', 'message', rank)
    return handleSearch()
  }

  // Keep message search first when nothing matches, even with more tasks to load.
  const sourceActions: { icon: typeof Search; title: string; meta?: string; run: () => void }[] = []
  if (retry) sourceActions.push({ icon: RotateCw, title: t('Retry'), meta: t('Some work records could not be loaded.'), run: retry })
  if (snapshot?.more) sourceActions.push({ icon: ChevronDown, title: t('Load more'), run: snapshot.more })
  const loadingCandidates = loading || (!!currentSpaceId && !base)
  const rowCount = showDeepSearch ? 0 : mode === 'recent' ? quickActions.length + recentConversations.length
    : quickHits.length + 1 + sourceActions.length
  const activateSelection = () => {
    if (mode === 'recent') {
      const action = quickActions[selectedIndex]
      if (action) return activateAction(action, selectedIndex)
      const index = selectedIndex - quickActions.length
      if (recentConversations[index]) return activateRecent(recentConversations[index], index)
    } else if (quickHits[selectedIndex]) {
      return activateHit(quickHits[selectedIndex], selectedIndex)
    } else if (selectedIndex === quickHits.length) {
      return activateSearchMessages(selectedIndex + 1)
    } else {
      sourceActions[selectedIndex - quickHits.length - 1]?.run()
    }
  }

  useEffect(() => { setSelectedIndex(0) }, [query, showDeepSearch, currentSpaceId])
  useEffect(() => {
    if (selectedIndex >= rowCount && selectedIndex > 0) setSelectedIndex(Math.max(0, rowCount - 1))
    else if (rowCount) bodyRef.current?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' })
  }, [rowCount, selectedIndex])

  const handleQueryChange = (value: string) => {
    searchSession.noteQuery(value)
    setQuery(value)
    // A fresh keystroke always drops back to the quick-jump layer — without
    // this, editing the box after a message-content search keeps showing
    // stale results for a query that no longer matches the input.
    if (results !== null) setResults(null)
  }

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    if (scopeMenuOpen || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rowCount) return
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setSelectedIndex(i => Math.max(0, Math.min(i + step, rowCount - 1)))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      activateSelection()
    }
  }

  const scopeLabels: Record<SearchScope, string> = {
    conversation: t('Current conversation'),
    space: t('Current workspace'),
    global: t('All workspaces')
  }
  const scopeDescriptions = scopeLabels

  return (
    <>
      {mode === 'all' && currentSpaceId && !sidebar && (
        <SearchWithoutSidebar key={currentSpaceId} spaceId={currentSpaceId} publish={setFallback} />
      )}
      <div className="fixed inset-0 z-[100] bg-black/40" onClick={onClose} />
      <div className="fixed left-1/2 top-[11%] -translate-x-1/2 z-[101] w-[min(640px,92vw)] max-h-[72vh] bg-card border border-border rounded-2xl shadow-pop flex flex-col overflow-hidden">
        {/* Top bar: icon + input + scope pill */}
        <div className="flex-shrink-0 flex items-center gap-2.5 px-[14px] py-3 border-b border-border">
          <Search className="w-[18px] h-[18px] text-subtle-foreground flex-shrink-0" strokeWidth={1.8} />
          <input
            ref={inputRef}
            type="text"
            placeholder={t('Search conversations, files, tasks, knowledge bases, digital humans, or run an action...')}
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            className="flex-1 min-w-0 bg-transparent outline-none text-foreground text-[15px]"
          />
          <div className="relative flex-shrink-0">
            <button
              onClick={() => setScopeMenuOpen(v => !v)}
              className="flex items-center gap-1.5 h-7 px-2.5 rounded-full border border-border bg-secondary text-muted-foreground text-xs hover:border-primary transition-colors ease-halo"
            >
              {scopeLabels[searchScope]}
              <ChevronDown className="w-2.5 h-2.5 text-subtle-foreground" />
            </button>
            {scopeMenuOpen && (
              <div className="absolute right-0 top-[34px] w-[150px] p-[5px] rounded-md border border-border bg-card shadow-pop z-10">
                {(['conversation', 'space', 'global'] as SearchScope[]).map(s => (
                  <button
                    key={s}
                    onClick={() => { setScope(s); setScopeMenuOpen(false) }}
                    className={cn(
                      'w-full flex items-center gap-2 px-[9px] py-[7px] rounded text-xs transition-colors ease-halo hover:bg-secondary',
                      searchScope === s ? 'text-foreground' : 'text-muted-foreground'
                    )}
                  >
                    {scopeLabels[s]}
                    {searchScope === s && <Check className="w-3 h-3 text-primary ml-auto" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Body */}
        <div ref={bodyRef} className="flex-1 overflow-y-auto p-2">
          {showDeepSearch ? (
            isSearching ? (
              <div className="text-center py-8">
                <div className="mb-4 flex items-center justify-center gap-2 text-sm">
                  <Loader2 className="w-4 h-4 animate-spin text-subtle-foreground" />
                  {t('Searching {{scope}}...', { scope: scopeDescriptions[searchScope] })}
                </div>
                <div className="text-xs text-muted-foreground mb-4">
                  {t('Scanned {{current}} / {{total}} conversations', { current: progress.current, total: progress.total })}
                </div>
                <div className="w-full bg-border rounded-full h-2 mb-4">
                  <div
                    className="bg-primary h-2 rounded-full transition-all"
                    style={{ width: `${progress.total ? (progress.current / progress.total) * 100 : 0}%` }}
                  />
                </div>
                <button
                  onClick={handleCancel}
                  className="px-3 py-1 text-xs border border-border rounded hover:bg-muted transition-colors"
                >
                  {t('Cancel search')}
                </button>
              </div>
            ) : results && results.length > 0 ? (
              <div className="space-y-3">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-2">
                  <MessageSquare className="w-3.5 h-3.5" strokeWidth={1.8} />
                  {t('Found {{count}} results', { count: results.length })}
                </div>
                {results.map((result, idx) => (
                  <button
                    key={idx}
                    onClick={() => handleResultClick(result, idx)}
                    className="w-full text-left p-3 border border-border rounded hover:bg-muted/50 transition-colors text-sm"
                  >
                    <div className="flex items-start justify-between mb-2 gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground flex-shrink-0">
                            {result.spaceName}
                          </span>
                          <span className="font-medium text-xs truncate">{result.conversationTitle}</span>
                        </div>
                        <div className="text-xs text-muted-foreground mt-1">
                          {new Date(result.messageTimestamp).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })} {new Date(result.messageTimestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                        </div>
                      </div>
                      <span className="text-xs px-2 py-1 rounded bg-primary/10 text-primary flex-shrink-0">
                        {result.messageRole === 'user' ? t('You') : result.messageRole === 'system' ? t('System') : 'AI'}
                      </span>
                    </div>
                    <div className="text-sm text-foreground bg-muted/30 p-2 rounded mt-2 border-l-2 border-primary/50">
                      <span className="text-muted-foreground">{result.contextBefore}</span>
                      <span className="bg-yellow-500/30 font-semibold px-0.5 py-0 rounded">{searchedQuery}</span>
                      <span className="text-muted-foreground">{result.contextAfter}</span>
                    </div>
                    {result.matchCount > 1 && (
                      <div className="flex items-center gap-1 text-xs text-muted-foreground mt-1">
                        <CornerDownRight className="w-3 h-3" strokeWidth={1.8} />
                        {t('{{count}} matches in this message', { count: result.matchCount })}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <div className="text-center py-8 text-sm text-muted-foreground">{t('No matching results found')}</div>
            )
          ) : !query.trim() ? (
            <>
              <div className="px-[10px] pt-[10px] pb-1 flex items-center justify-between text-[11px] font-semibold text-subtle-foreground">
                {t('Quick actions')}
              </div>
              {quickActions.map((action, i) => (
                <CmdkRow
                  key={action.key}
                  icon={action.icon}
                  title={action.label}
                  selected={i === selectedIndex}
                  onClick={() => activateAction(action, i)}
                  onMouseMove={() => setSelectedIndex(i)}
                />
              ))}
              {recentConversations.length > 0 && (
                <>
                  <div className="px-[10px] pt-[10px] pb-1 flex items-center justify-between text-[11px] font-semibold text-subtle-foreground">
                    <span className="min-w-0 truncate" title={recentLabel}>{recentLabel}</span>
                  </div>
                  {recentConversations.map((item, i) => {
                    const idx = quickActions.length + i
                    return (
                      <CmdkRow
                        key={item.key}
                        icon={TYPE_ICON[item.type]}
                        title={item.title}
                        meta={item.meta}
                        selected={idx === selectedIndex}
                        onClick={() => activateRecent(item, i)}
                        onMouseMove={() => setSelectedIndex(idx)}
                      />
                    )
                  })}
                </>
              )}
            </>
          ) : (
            <>
              {quickHits.length === 0 ? (
                (loadingCandidates || !sourceActions.length) && <div role="status" className="text-center py-8 text-sm text-muted-foreground">
                  {loadingCandidates ? t('Loading…') : t('No quick-jump matches — try searching message content below')}
                </div>
              ) : (
                groups.map(({ type, items: group, offset }) => {
                  if (!group.length) return null
                  const typeLabel: Record<QuickJumpType, string> = {
                    conv: currentSpaceName ? t('Conversations in {{space}}', { space: currentSpaceName }) : t('Conversations'),
                    agent: t('Digital Humans'),
                    task: t('Tasks'),
                    kb: t('Knowledge Bases'),
                  }
                  return (
                    <div key={type}>
                      <div className="px-[10px] pt-[10px] pb-1 flex items-center justify-between text-[11px] font-semibold text-subtle-foreground">
                        <span className="min-w-0 truncate" title={typeLabel[type]}>{typeLabel[type]}</span>
                        <span className="flex-shrink-0">{group.length}</span>
                      </div>
                      {group.map((item, i) => {
                        const idx = offset + i
                        const note = item.target === 'team' && item.hidden ? t('Hidden')
                          : item.target === 'app' && item.uninstalled ? t('Uninstalled') : null
                        return (
                          <CmdkRow
                            key={item.key}
                            icon={item.target === 'app' ? Bot : TYPE_ICON[item.type]}
                            title={item.title}
                            note={note}
                            meta={item.meta}
                            selected={idx === selectedIndex}
                            onClick={() => activateHit(item, idx)}
                            onMouseMove={() => setSelectedIndex(idx)}
                          />
                        )
                      })}
                    </div>
                  )
                })
              )}
              <div className="mt-1 pt-1 border-t border-border-faint">
                <CmdkRow
                  icon={Search}
                  title={t('Search message content for "{{query}}"', { query })}
                  selected={quickHits.length === selectedIndex}
                  onClick={() => activateSearchMessages(quickHits.length + 1)}
                  onMouseMove={() => setSelectedIndex(quickHits.length)}
                />
                {sourceActions.map(({ icon, title, meta, run }, i) => (
                  <CmdkRow
                    key={title}
                    icon={icon}
                    title={title}
                    meta={meta}
                    selected={quickHits.length + 1 + i === selectedIndex}
                    onClick={() => { run(); inputRef.current?.focus() }}
                    onMouseMove={() => setSelectedIndex(quickHits.length + 1 + i)}
                  />
                ))}
              </div>
            </>
          )}
        </div>

        {/* Footer — keyboard hints, prototype `.cmdk-foot` */}
        <div className="flex-shrink-0 flex items-center gap-4 px-[14px] py-2 border-t border-border text-[11px] text-subtle-foreground">
          <span><kbd className="border border-border rounded px-1 mr-1">↑↓</kbd>{t('Navigate')}</span>
          <span><kbd className="border border-border rounded px-1 mr-1">↵</kbd>{t('Open')}</span>
          <span><kbd className="border border-border rounded px-1 mr-1">esc</kbd>{t('Close')}</span>
        </div>
      </div>
    </>
  )
}

function CmdkRow({
  icon: Icon,
  title,
  meta,
  note,
  selected,
  onClick,
  onMouseMove,
}: {
  icon: typeof MessageSquare
  title: string
  meta?: string
  note?: string | null
  selected: boolean
  onClick: () => void
  onMouseMove: () => void
}) {
  return (
    <button
      onClick={onClick}
      data-selected={selected ? '' : undefined}
      onMouseMove={onMouseMove}
      className={cn(
        'w-full flex items-center gap-[11px] px-[10px] py-2 rounded-md text-left transition-colors ease-halo',
        selected ? 'bg-secondary' : 'hover:bg-secondary'
      )}
    >
      <span className={cn(
        'w-7 h-7 rounded-sm flex items-center justify-center flex-shrink-0',
        selected ? 'bg-primary/[0.12]' : 'bg-secondary'
      )}>
        <Icon className="w-3.5 h-3.5 text-subtle-foreground" strokeWidth={1.8} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[13px] truncate">{title}</span>
        {meta && (
          <span className="block text-[11px] text-subtle-foreground mt-px sm:truncate" title={meta}>
            {note && <span className="block sm:inline sm:mr-2 text-muted-foreground">{note}</span>}
            <span className="block truncate sm:inline">{meta}</span>
          </span>
        )}
      </span>
    </button>
  )
}
