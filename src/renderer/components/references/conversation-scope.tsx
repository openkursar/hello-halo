/**
 * Which conversation a chat transcript shows, for the replies inside it: a
 * reply's text becomes a reference to that conversation, and its file
 * mentions become links into that conversation's space. Only the chat beside
 * the canvas provides it — the main chat or a team conversation opened there;
 * other transcripts (team workbench, run details) render the same message
 * components but are not that chat.
 */

import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react'
import { pathRelativeTo } from '../../../shared/content-reference'
import { canvasLifecycle } from '../../services/canvas-lifecycle'
import { useChatStore } from '../../stores/chat.store'
import { useNotificationStore } from '../../stores/notification.store'
import i18n from '../../i18n'
import { branchReportTask } from '../../utils/review-progress'
import { FileLinkProvider, type FileLinkTarget } from './file-links'

export interface ConversationReferenceScopeValue {
  conversationId: string
  conversationTitle: string
}

const ConversationScopeContext = createContext<ConversationReferenceScopeValue | null>(null)

interface ConversationReferenceScopeProps {
  conversationId: string | null
  conversationTitle: string
  /** Space whose files the replies' mentions may link to. */
  spaceId: string | null
  /** The space's working directory, which relative mentions resolve against. */
  baseDir?: string
  children: ReactNode
}

export function openBranchReportFile(spaceId: string, conversationId: string, target: FileLinkTarget, messageId?: string): boolean {
  if (!messageId) return false
  const messages = useChatStore.getState().conversationCache.get(conversationId)?.messages
  const task = messages && branchReportTask(messages, messageId)
  if (!task || task.scope.kind !== 'branch' || pathRelativeTo(target.path, task.repoRoot) === null) return false
  const { repoRoot, scope } = task
  if (!scope.range?.base || !scope.range.tip) {
    useNotificationStore.getState().show({ title: i18n.t('These changes are no longer available.'), variant: 'warning', duration: 4000 })
    return true
  }
  const diffRepo = { root: repoRoot, branch: scope.revision, beforeRevision: scope.range.base, afterRevision: scope.range.tip }
  void canvasLifecycle.openChanges({ kind: 'git', spaceId, repoRoot }, {
    reveal: { diffRepo, path: target.path, range: target.range, side: 'after' },
  })
  return true
}

export function ConversationReferenceScope({ conversationId, conversationTitle, spaceId, baseDir, children }: ConversationReferenceScopeProps) {
  const value = useMemo(
    () => (conversationId ? { conversationId, conversationTitle } : null),
    [conversationId, conversationTitle],
  )
  const onOpen = useCallback((target: FileLinkTarget, messageId?: string) =>
    !!spaceId && !!conversationId && openBranchReportFile(spaceId, conversationId, target, messageId), [spaceId, conversationId])
  const scoped = <ConversationScopeContext.Provider value={value}>{children}</ConversationScopeContext.Provider>
  return spaceId ? <FileLinkProvider spaceId={spaceId} baseDir={baseDir} onOpen={onOpen}>{scoped}</FileLinkProvider> : scoped
}

export function useConversationReferenceScope(): ConversationReferenceScopeValue | null {
  return useContext(ConversationScopeContext)
}
