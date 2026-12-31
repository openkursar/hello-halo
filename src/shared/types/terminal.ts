/**
 * Terminal domain types, shared by the main process (ai-terminal module), the
 * pty-host worker process, and transport layers. Pure data — no runtime deps —
 * so the worker can import them without touching Electron or main-process code.
 */

/**
 * Both transports answer "that session is not in the registry" with this code,
 * so a caller can tell "already gone" — often the outcome it wanted — from a
 * real failure without matching on message text.
 */
export const TERMINAL_NOT_FOUND = 'TERMINAL_NOT_FOUND'

/** The one response both transports return for a session not in the registry. */
export const NO_SUCH_TERMINAL_SESSION = {
  success: false as const,
  error: 'No such terminal session',
  code: TERMINAL_NOT_FOUND,
}

/** How a terminal session was created */
export type TerminalOwner = 'ai' | 'user'

/** Run state of a session */
export type TerminalRunState = 'running' | 'exited'

/** Shell family, used to decide which one-time hardening a session may apply. */
export type ShellFamily = 'posix' | 'other'

/**
 * A fully-resolved shell to spawn. Shell POLICY (which executable, which args,
 * which environment) lives in the main process (it may consult Electron paths /
 * installed Git Bash); the pty-host worker only executes a resolved spec.
 */
export interface ResolvedShellSpec {
  file: string
  args: string[]
  /** Complete pty environment — the worker spawns with exactly this */
  env: Record<string, string>
  /** posix = bash/zsh/sh family (accepts `set -o`); other = powershell/cmd/… */
  family: ShellFamily
}

/** Options for creating a session (caller-facing; shell is a preference path) */
export interface CreateTerminalOptions {
  /** Shell executable; defaults to the platform default shell */
  shell?: string
  /** Working directory; defaults to the space working dir */
  cwd?: string
  /** Initial columns (UI drives resize afterwards; AI does not control size) */
  cols?: number
  /** Initial rows */
  rows?: number
  /** Human-facing title */
  title?: string
  /** Who created the session */
  owner: TerminalOwner
  /**
   * Owning space id. Sessions are isolated by space: the AI's terminal_* tools
   * only see sessions from their own space, so an agent in one space cannot
   * list/read/write another space's terminals (e.g. a pre-authenticated SSH
   * session). Undefined only for legacy/untagged callers.
   */
  spaceId?: string
}

/** Public metadata for a session (terminal_list, UI) */
export interface TerminalInfo {
  id: string
  title: string
  shell: string
  cwd: string
  cols: number
  rows: number
  owner: TerminalOwner
  /**
   * True once the AI has operated this session through any terminal_* tool
   * (always true for owner==='ai', since the AI created it). Distinct from
   * `owner`: a user-opened terminal the AI later drove is `owner:'user'` but
   * `aiTouched:true`. A running aiTouched session is one of the AI's canvas
   * tabs, and closing that tab asks before ending it.
   */
  aiTouched: boolean
  state: TerminalRunState
  exitCode: number | null
  /** ms epoch of last output or input */
  lastActivityAt: number
  createdAt: number
  /** Owning space id (for per-space isolation of the AI's terminal tools) */
  spaceId?: string
}

/** The client list adds main-process AI activity to the worker's session metadata. */
export interface TerminalSnapshotEntry extends TerminalInfo {
  operating: boolean
  conversationId?: string
}

/** Result of a write-and-wait cycle */
export interface TerminalWriteResult {
  /** New output produced during the wait (interpreted screen text, not raw ANSI) */
  output: string
  /** Why the wait returned */
  reason: 'command-complete' | 'idle' | 'timeout' | 'exited' | 'superseded' | TerminalWaitInterruption
  /** False if the wait ended before input was queued to the PTY. */
  sent?: boolean
  /** Whether the command appears still running (timeout with no end marker) */
  running: boolean
  /** Exit code of the last command if known (OSC 133;D), else null */
  exitCode: number | null
  /** True when the shell appears to be waiting for interactive input */
  awaitingInput: boolean
  /**
   * True when the shell is wedged at a PS2 continuation prompt (unterminated
   * quote / open here-doc / dangling operator). The caller must send the
   * closing delimiter or an interrupt (Ctrl-C) rather than a new command.
   */
  awaitingContinuation: boolean
  /** Output truncated to the harness cap */
  truncated: boolean
}

/**
 * Read modes for terminal_read. All three are POSITIONAL reads of the buffer
 * (current view or a slice of history) — content search lives in its own
 * terminal_search tool, so no read mode carries a pattern.
 */
export type TerminalReadMode = 'new' | 'screen' | 'scrollback'

/** Result of a read */
export interface TerminalReadResult {
  mode: TerminalReadMode
  content: string
  truncated: boolean
  /** Cursor position for screen mode (row,col are 0-based, viewport-relative) */
  cursor?: { row: number; col: number }
}

/** Result of a scrollback search (terminal_search) */
export interface TerminalSearchResult {
  /** Matching lines with ±context and 1-based line numbers */
  content: string
  /** Total matching lines in history before the harness cap */
  totalMatches: number
  /** Result truncated to the harness cap */
  truncated: boolean
}

export type TerminalWaitInterruption = 'live-input' | 'user-input' | 'cancelled'
export type TerminalWaitOutcome = 'found' | 'timeout' | 'exited' | 'command-complete' | 'prompt' | TerminalWaitInterruption

/** Data event pushed to renderer / WS for live rendering */
export interface TerminalDataEvent {
  sessionId: string
  /** Raw pty output chunk (renderer xterm renders ANSI faithfully) */
  data: string
}

/** Lifecycle event pushed to renderer / WS */
export interface TerminalLifecycleEvent {
  sessionId: string
  /**
   * 'touched' fires once when a user-owned session first becomes aiTouched.
   * 'removed' fires when the main process drops the session from its registry
   * (pty-host eviction, or a kill of an already-exited session) — it is the
   * only way a mirror learns a session is gone, and always follows 'exited'.
   */
  type: 'created' | 'exited' | 'title' | 'ai-activity' | 'touched' | 'removed'
  info?: TerminalInfo
  /**
   * For 'ai-activity': whether the AI is operating the session, held a while
   * after its last call (shared/ai-operating.ts).
   */
  operating?: boolean
  /** For 'ai-activity': the conversation whose AI operates it, when known. */
  conversationId?: string
}
