/**
 * Transcript — the one message shape every conversation reader produces and
 * every conversation view consumes.
 *
 * Space conversations (JSON + thoughts file) and digital-human sessions (JSONL
 * event log) store messages differently; both readers emit `TranscriptMessage`
 * so the chat page, cross-conversation reads, search and team-lead reads stay
 * storage-agnostic.
 *
 * Pure types (renderer-safe, no Electron/Node).
 */

import type { FileChangesSummary } from '../file-changes'
import type { LiveInputOutcome } from './agent-input'
import type { ContentReference } from './content-reference'
import type { GoalInput } from './goal'
import type { ImageAttachment } from './image-attachment'
import type { MessageTask } from './message-task'
import type { KBSource } from './tlon'
import type { SkillNotice } from './skills'
import type { ReasoningEffortLevel } from '../constants/reasoning-effort'

// ============================================
// Thought process
// ============================================

export type ThoughtType = 'thinking' | 'text' | 'tool_use' | 'tool_result' | 'system' | 'result' | 'error'

/** Progress reported by an external engine for a tool's background task. */
export interface TaskProgress {
  taskId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  lastToolName?: string
  toolCount: number
  durationMs: number
  summary?: string
  totalTokens?: number
}

export interface Thought {
  id: string
  type: ThoughtType
  content: string
  timestamp: string
  skillNotice?: SkillNotice
  toolName?: string
  toolInput?: Record<string, unknown>
  toolOutput?: string
  isError?: boolean
  /** Original SDK error code (rate_limit, authentication_failed, ...) */
  errorCode?: string
  duration?: number
  /** True while content is being streamed (live state only) */
  isStreaming?: boolean
  /** True when tool params are complete (live state only) */
  isReady?: boolean
  /** The tool_use thought carries its own result once it arrives */
  toolResult?: {
    output: string
    isError: boolean
    timestamp: string
  }
  /** Stored parent thought ID for nested tool messages. */
  parentToolUseId?: string
  taskProgress?: TaskProgress
  /** On a `system` step: the engine compacted the context here. */
  compaction?: { trigger: 'manual' | 'auto' }
}

/** Lightweight digest of a message's thoughts, shown while they are not loaded. */
export interface ThoughtsSummary {
  count: number
  types: Partial<Record<ThoughtType, number>>
  skillNotices?: SkillNotice[]
  /** Context compactions among the `system` steps; absent when none (and in summaries written before they were counted). */
  compactions?: number
  /** Wall-clock seconds between the first and last thought; absent for a single thought. */
  duration?: number
}

// ============================================
// Message
// ============================================

export type TranscriptRole = 'user' | 'assistant' | 'system'

/**
 * How a message entered the conversation. Absent = an ordinary turn.
 * - `injection`: user text folded into an in-flight turn
 * - `reminder`: a scheduled reminder returning to the chat that set it
 * - `cross-conversation`: delivered by another conversation; stored as
 *   `role: 'system'` so it can never read as the owner speaking
 * - `cross-conversation-notice`: system notice written into the sending
 *   conversation (e.g. delivery cooldown)
 * - `team-message`: a team member's message or a collaboration status notice
 *   delivered to the coordinating conversation
 * - `push`: a message the digital human sent to this chat on its own, outside
 *   the chat's turns (see {@link ChatPushVia}); stored as `role: 'assistant'`
 * - `environment-notice`: legacy connection notice; no longer written or shown
 * - `workspace-notice`: records that the conversation's workspace was deleted or
 *   could not be found and it continues in the digital human's current one
 * - `continuity-notice`: tells whoever reads this chat in Halo that the engine
 *   could not restore its own record of earlier turns and the next reply
 *   continues from this transcript instead; never sent to an IM party
 */
export type TranscriptSource =
  | 'reminder'
  | 'injection'
  | 'cross-conversation'
  | 'cross-conversation-notice'
  | 'team-message'
  | 'push'
  | 'continuity-notice'
  | 'environment-notice'
  | 'workspace-notice'

/**
 * What sent a pushed message: `notify_bot` (`message`), a run's result sent to
 * the chats that receive results (`result`), or a question for the owner
 * (`question`).
 */
export type ChatPushVia = 'message' | 'result' | 'question'

export interface ToolCall {
  id: string
  name: string
  status: 'pending' | 'running' | 'success' | 'error' | 'waiting_approval'
  input: Record<string, unknown>
  output?: string
  error?: string
  progress?: number
  requiresApproval?: boolean
  description?: string
}

/** Token usage statistics from the engine's result message. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalCostUsd: number
  /** Scope of the engine's estimate. Older records use the cumulative display convention. */
  costScope?: 'turn' | 'session'
  contextWindow: number
}

export interface TeamInputAuthor {
  nodeId: string
  displayName: string
}

/** The transcript attribution of a team input, independent of its execution authority. */
export interface TeamInputOrigin {
  kind?: import('../apps/team-types').TeamTriggerContext['kind']
  correlationId: string
  author?: TeamInputAuthor
  /** Received from another machine without a verified author. */
  remote?: true
}

/**
 * Provenance a writer may attach to a stored message. Flat on purpose: it is
 * the shape space conversations already persist, and digital-human transcripts
 * store it verbatim beside `_source`.
 */
export interface TranscriptProvenanceMetadata {
  /** Display-only snapshot of the operator of a team input. Never grants authority. */
  teamInputAuthor?: TeamInputAuthor
  /** Display-only fallback for an unsigned incoming team chat on the receiving machine. */
  remoteTeamInput?: true
  /**
   * Cross-conversation delivery. The title is a snapshot taken at delivery
   * time — the source may since be renamed or deleted.
   */
  fromConversationId?: string
  fromConversationTitle?: string
  summary?: string
  /**
   * The `waitForReply` correlation and forward-chain depth. On a team delivery
   * the correlation is also its team activity's, which the renderer matches.
   */
  correlationId?: string
  forwardDepth?: number
  /** Team delivery. `fromMemberName` is null for system-authored notices. */
  teamId?: string
  epochId?: string
  requestId?: string
  teamName?: string
  fromMemberName?: string | null
  teamTriggerKind?: string
  /** The bus envelope id and sender, retained for communication accounting. */
  teamMessageId?: string
  teamFromAppId?: string | null
  /** A runtime wake carrying a person's answer, not a teammate's message. */
  teamHumanAnswer?: boolean
  teamTurnTimeouts?: Array<{ memberName: string; timeoutMs?: number }>
  teamTurnReceiptWaits?: Array<{ memberName: string; receiptWaitMs: number }>
  teamTurnOtherEndings?: Array<{ memberName: string; kind: 'stopped' | 'error' | 'never_ran' | 'ended' }>
  /** Whether a delivered input joined existing work or opened the following turn. */
  inputMode?: 'live' | 'turn'
  /** Reply open at receipt, not a claim about which model step consumed the input. */
  inputReplyId?: string
  inputOutcome?: LiveInputOutcome
}

/** Where a stored message came from, as a writer states it. */
export interface TranscriptProvenance {
  source: TranscriptSource
  metadata?: TranscriptProvenanceMetadata
}

/**
 * How a reply ended before its answer was done: someone stopped it, it was cut
 * off, or it reached the step limit. A failed model request is `error` instead.
 */
export type ReplyEnding = 'stopped' | 'interrupted' | 'step-limit'

export interface TranscriptMessageMetadata extends TranscriptProvenanceMetadata {
  /** Distinguishes remote chat UI input from programmatic sends. Not an authorization signal. */
  fromClient?: boolean
  /** Usage ledger lookup key, separate from the transcript's message id. */
  usageReplyId?: string
  /** Set on a reply whose turn ended before its answer was done (assistant replies only). */
  ending?: ReplyEnding
  /** The enforced deadline for this reply, only when the team timer actually expired. */
  teamTurnTimeoutMs?: number
  /** Source input settings inherited by automatic continuations, including explicit off. */
  reasoning?: { thinkingEnabled: boolean; effort?: ReasoningEffortLevel }
  /** Lightweight file changes for immediate display without loading thoughts */
  fileChanges?: FileChangesSummary
  /** The goal the user set with this message (user messages only). */
  goal?: GoalInput
  /** Places the user pointed at, in the order they added them (user messages only). */
  references?: ContentReference[]
  /** Built-in task this message starts (user messages only). */
  task?: MessageTask
  /** What sent a pushed message (source `push` only). */
  pushVia?: ChatPushVia
  /**
   * The digital human that pushed the message when it is not the chat's own (one
   * linked to the chat), and its name when it was sent (source `push` only).
   */
  pushedByAppId?: string
  pushedByName?: string
}

export interface TranscriptMessage {
  /**
   * Stable for the life of the message: the same message has the same id on
   * every read, including reads made while its turn is still in flight.
   */
  id: string
  role: TranscriptRole
  content: string
  timestamp: string
  source?: TranscriptSource
  metadata?: TranscriptMessageMetadata
  images?: ImageAttachment[]
  tokenUsage?: TokenUsage
  /** Set when the assistant response failed (e.g. 429 rate limit). */
  error?: string
  /**
   * `null` = the thought process exists but is not loaded (see
   * `thoughtsSummary`); `undefined` = the message has none; array = loaded.
   */
  thoughts?: Thought[] | null
  thoughtsSummary?: ThoughtsSummary
  toolCalls?: ToolCall[]
  /** Knowledge-base documents the agent read this turn (clickable citations) */
  sources?: KBSource[]
}

// ============================================
// Paging
// ============================================

/** One page of a transcript, read from the newest message backwards. */
export interface TranscriptPage {
  /** Oldest → newest within the page */
  messages: TranscriptMessage[]
  /** True when messages older than this page exist */
  hasMoreBefore: boolean
  /** Id of the oldest message in the page (pass as `before` for the next older page); null for an empty page */
  cursor: string | null
  /** Message count of the whole transcript at read time */
  total: number
  /**
   * First message of an engine turn that has started and not ended, on newest
   * pages only. Its rows are partial: a live view draws them from the stream.
   */
  openTurnFrom?: string
}

export interface TranscriptPageRequest {
  /** Return messages older than the message with this id; absent = the newest page */
  before?: string
  /** Page size in messages */
  limit?: number
  /**
   * Newest page, extended backwards so it also holds the message with this id
   * (with a little context above it) — for jumping to a message that is not in
   * the newest page. Ignored with `before`, and when the id is unknown. Bounded
   * (`MAX_TRANSCRIPT_THROUGH`): a message further back than that is not reached.
   */
  through?: string
}
