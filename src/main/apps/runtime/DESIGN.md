# apps/runtime -- Design Decisions

> Module owner: apps/runtime
> Date: 2026-02-21
> Status: Implementation

---

## 1. Module Role

Core glue layer that connects all platform modules and the existing Agent service
to provide App execution capabilities. This is the **only module** that crosses
layer boundaries (apps/ → platform/ → services/).

Responsibilities:
- Translate App subscriptions into scheduler jobs + event-bus subscriptions
- Execute App runs: create Agent session → inject prompt/tools → process results
- Manage the Activity Layer (automation_runs + activity_entries)
- Provide `report_to_user` MCP tool for AI-to-user communication
- Handle escalation lifecycle (waiting_user → user responds → new run with context)
- Enforce concurrency limits (global maxConcurrentRuns)

Does NOT:
- Install/configure Apps (that's apps/manager)
- Implement scheduling algorithms (that's platform/scheduler)
- Filter events (that's platform/event-bus)
- Directly operate AI Browser DOM (the agent uses the browser MCP tools)

---

## 2. Key Design Decisions

### 2.1 Own Session Assembly on the Shared Engine

Each digital human may select an engine through `userOverrides.engineId`.
Runtime resolves that preference once per turn, before credentials, prompt and
permission assembly. A running session keeps its original engine; a changed
preference applies when it becomes idle. Without an explicit preference, an
existing session keeps its persisted engine binding, a legacy session uses the
retained legacy default, and only a new conversation or run reads the current
default. Historical CC bindings without a recorded user runtime selection are
resolved to Halo by the shared agent policy; their compatible native history is
restored lazily before considering neutral history. Explicit app overrides remain
choices. An unavailable explicitly selected engine fails rather than falling
back. Team and IM turns enter the same app-chat path, so their capability and
permission checks use the resolved session engine too.

The first engine choice is persisted before SDK creation, so a failed first start
still retries on the same engine after a default change or restart. This routing
record contains no native session ID; the first native acknowledgement replaces
it with the engine/session binding. A consumer captures
the prior binding before preparation and writes through compare-and-swap; its
late completion cannot replace a newer engine's binding. Switching engines uses
bounded neutral transcript context in the next user input, never native resume
of another engine's session id or replayed tool calls. Active tasks are not
interrupted by a preference write.

History reads also report engine ownership without starting a runtime. Paged
chat transcripts carry optional `engineId` and `engineBinding` metadata; legacy
full-message IPC/HTTP responses retain their `data` array and add those fields
to the response envelope. The renderer uses this identity for cold IM views and
digital-human chat capabilities, rather than borrowing the current global
default. A failed strict native resume reads bounded history only on that
failure path and hands it over once to a fresh session on the same engine.

**Decision**: Runtime assembles its own sessions (automation runs in `execute.ts`,
digital-human chat in `app-chat.ts`) rather than routing through the space chat's
`sendMessage()` — but it builds on the same engine layer, not a copy of it.

**What is shared** (from `services/agent`):
- Credentials: `getApiCredentialsForSelection` (helpers) over the app's
  `userOverrides` — its own account, or the global one when it has none or its
  account was removed — then `resolveCredentialsForSdk`.
- Options: `buildUserSessionSdkOptions` (sdk-config). It reads the user's global AI
  settings (`maxTurns`, `disabledTools`, digital-humans switch) and
  the config directory itself, so a run or a chat turn follows them without passing
  anything. Never pass these from here, and never build options by hand.
- Prompt: `buildSystemPrompt` (system-prompt) supplies one engine-independent Halo
  product context. Digital-human builders add their own context; adapters retain
  each engine's native guidance.
- Tools: `buildBaseToolset` (`toolsets/base.ts`) — web search, Halo documentation and,
  while digital humans are enabled, `halo-apps`. Each entry starts from it and states
  its exclusions where it builds (automation: no `halo-apps`; a disposable team
  member: no `halo-apps`; web search switched off by the owner: no `web-search` and
  the engine's `WebSearch` denied, via `web-search-switch.ts`, before any capability
  policy narrows the turn — opening a given page and the AI browser are separate
  capabilities and stay). Everything else an entry mounts — notify, report,
  team, browser, terminal, OCR, email, Halo API, person context, IM file send — is
  its own, granted by app permission and caller.
- Session engine: chat acquires an `acquireV2Session` lease with a `TurnSink`
  (2.12a); fresh automation runs use `createSession`, while follow-ups acquire a
  lease without a consumer. Automation drives its own stream (2.10).
  The manager protects each leased instance before handing it to its caller, so
  asynchronous thinking/memory preparation cannot be interrupted by credential
  invalidation or another source's acquisition. Chat dispatch transfers that
  protection to awaiting-init/the consumer only after awaited SDK acceptance;
  a rejected send reports through the lease's instance-owned synchronous failure
  callback, closes only its owned instance and cancels its round. A retired
  rejection reaches the original caller without publishing into its replacement;
  preparation and round failures check the lease's current instance before reporting.
  The public chat wrapper reports setup errors only, never repeats an inner report.
  On retirement or a thrown stream, the consumer supplies the acknowledged turn's
  authoritative partial snapshot synchronously. The chat sink writes one
  `turn_snapshot` checkpoint, preserving open streaming blocks without per-token
  JSONL writes; replay replaces the current turn's aggregates with that checkpoint
  rather than duplicating them. Partial retirement still rejects the waiting round,
  never delivers it as a successful reply. Each preparation hold binds to its
  acquired lease's native liveness. Retirement releases that exact hold and its
  mailbox reservation before any blocked preparation finishes; a per-dispatch
  release token prevents the old `finally` from releasing a successor. The next
  admission probes a hold whose transport died without an exit notification.
  Abandoned live preparation still releases in `finally`.
  A manager-owned follow-up sets `streamOwner: 'caller'` and holds its lease and
  active session until all accepted input has been processed. Sending does
  not transfer ownership to a chat consumer or leave an unacknowledged-init marker.
  The caller then closes its own instance and releases
  before unregistering. Its cleanup cannot close a successor; transient runs close directly.

**What is Runtime's own**: session lifecycle and persistence (the run JSONL, not the
conversation store), the per-entry tool list, the capability policy for callers who
are not the owner, and error handling.

**Rationale**: `sendMessage()` is coupled to the space conversation store and its UI
events, which neither surface has. But the settings, base tools and prompt were
duplicated per entry and drifted (a tool the user disabled still worked in a digital
human; automation shipped without the documentation). What is the same for every
entry now lives once below the entries; what varies stays flat in each entry, and
`tests/unit/services/agent/entry-capability-matrix.test.ts` compares them.

**Trade-off**: Some code duplication in stream processing. Acceptable because the
runtime's stream processing is much simpler (no thought accumulation, no UI events).

### 2.2 Stateless Runs (No Cross-Run Session Persistence)

**Decision**: Independent runs create fresh V2 sessions. Every execution closes
its live session when it ends; follow-ups restore the original recorded engine
session rather than keeping its process alive between executions.

**Rationale**:
- Conversation sessions benefit from reuse (user expects continuity within a chat).
- Automation runs are independent executions. Each should start clean.
- Keeping sessions alive for 24h (escalation wait) wastes resources and is fragile.
- The memory system provides continuity: AI reads memory at start, writes at end.
- Escalation responses durably queue a continuation of the original run and SDK
  session. Missing original context is a recoverable failure, never a silent fresh run.

### 2.3 Escalation as Run Boundary

**Decision**: When AI calls `report_to_user(type="escalation")`, the current run
records the escalation and releases execution resources. A user response resumes
the original work after its answer and continuation have been committed together.

**Rationale**:
- Holding a Claude Code subprocess alive for hours is resource-wasteful and fragile.
- The AI can write important context to memory before escalating.
- The resumed session receives the questions beside their corresponding answers.
- A persistent continuation survives a process exit without retaining a live subprocess.
- An unavailable original session is shown as a continuation failure with the answer retained.

**The ending is enforced by the runtime, not requested of the model.** The tool result used
to ask the model to stop; it frequently kept working, acting on the very decision it had
just said it could not make alone. `escalation-cut.ts` now ends the turn for it, and both
consumers apply the same rule — `execute.ts` reading the SDK stream, `app-chat-sink.ts`
observing it for chat and team turns. The cut waits for every tool call the turn issued to
have its result: a call left without one is a transcript some engines refuse to resume,
which would strand the conversation the answer is meant to return to. What the model
produced after asking is discarded.

The cut is how the turn was meant to end, never its failure. Whatever error the engine
reports while that stop lands, the chat sink settles a turn it cut after the question as
finished; otherwise the member's team (on whichever computer ran the turn) records a failed
turn and the lead reads "stopped with an error" for a member that only asked its owner. That
includes a request failing at the same moment: it belongs to the output the cut discards,
the question has already gone out, and a failure that lasts shows again on the turn the
answer starts. Only the sink's own cut is read this way. A turn that failed before its
question had a result is still a failure, and one a person had already stopped keeps the
usual reading.

The two cases differ only in what follows, and the tool result says so: a solo run is
genuinely suspended on the answer, while a team member keeps being woken by teammates and
periodic checks, so it is told the answer will arrive as its own wake quoting the question.

**One escalation may ask for several decisions.** `content.questions` carries them, and
`summary` then frames why they are being asked; a single-decision escalation normally leaves
`questions` empty and carries its question in `summary` as before, though models do send a
one-element `questions` and that is equally valid. Because the run ends at
the escalation, splitting decisions across calls would interrupt the user once per
question and cost a round trip each — the array is what makes "ask for everything you need
first" possible. Read the shape through `getEscalationQuestions`, read answers through
`getEscalationAnswers` (a single decision may be answered flat or as a one-element list),
and render them through `formatEscalationAnswer` (all in `shared/apps/app-types`, shared
with the renderer); no caller — including answer validation — should branch on which shape
was written, and the legacy `content.question` field only exists for entries written before
it moved into `summary`.

The answer transaction validates runtime input before any write: answer objects and
string fields, the exact question count, and a nonblank answer for each question.
A nonblank `choice` must exactly match that question's offered choice; `text` remains
a free-form answer even when choices exist, and may accompany a choice. Unfilled
templates are rejected. Invalid input leaves both the answer and continuation untouched,
so the same invitation can submit a correction. `EscalationAnswerValidationError` is
exported so transports can return this already-logged refusal without duplicating it.

**An app may hold several unanswered questions.** Because the escalating run ends, the app
is idle from the executor's point of view, and a further trigger can produce a second
question before the first is answered. Each is an independent `activity_entries` row keyed
by its own run, and each is answerable in any order; answering one resumes only its own run.
Two consequences follow:
- **Automatic triggers stand down while any question is open** (`admitAutomaticRun`). The app
  asking is the app declaring it cannot proceed alone, so starting the next scheduled or
  event-driven run would route around the person it just asked. Manual triggers are
  unaffected — that is the user acting, not the app acting around the user.
- **Pending questions are resolved by query, never from the app record.** `waiting_user` and
  `pendingEscalationId` are caches of the same fact and can be stale or absent; the store is
  the authority (`hasPendingSoloEscalation`). Open questions are
  closed only by their own deadline or explicit task closure, never by a person-level status change.

**A question reaches IM, and the owner answers in ordinary words** (`im-escalation.ts`).
When `report-tool` saves a question, it hands it to `deliverEscalationToIm` for bots
serving that digital human or fronting its team:
- The full question goes only to owners' direct chats, matched by `contactId` (or
  `chatId` for older records). With permission control off, only direct chats chosen
  to receive results are asked. Without a known owner chat the question stays in Halo.
- Only the group the team's work came from receives a waiting notice. Groups chosen
  to receive results receive neither the question nor a notice about it.
- A successful private push records an action description in the relay spool. The
  destination key is the chat's actual conversation, including a team-backed chat's
  member session. Inbound messages and private questions share `im-team-session` to
  resolve the current conversation rather than trust a cached, possibly cleared one.
  The registry is refreshed without counting an inbound message, and the human-readable
  push record pins that same destination across its asynchronous write. No credential
  is persisted in the spool.
- On the owner's next turn, `relay-actions` resolves that question and supplies its
  choices and an executable request. It asks the injected HTTP grant issuer for an
  exact-method, exact-path credential; bootstrap provides this dependency through
  `InitAppRuntimeDeps`, so runtime never imports HTTP to obtain it. This is an
  explicit runtime public-contract extension, not a new engine capability or tool.
- The recipient gate precedes issuance. Guests, group chats and unselected private
  contacts receive no action and cannot consume it. `receivesImQuestions` is shared
  by delivery and inbound dispatch. Grants are registered only in process memory,
  last at most 24 hours and permit retries and clarification turns. Every use rechecks
  the sender's ownership, the current bot/app/team binding, the private session and
  its recipient eligibility, as well as whether the decision is answered, closed or
  expired. Removing the session or, without permission control, disabling its result
  subscription also invalidates the action. The existing answer transaction still
  decides races and resumes only the original run.
- Listener startup is awaited only for actionable relays. Dispatch holds the chat's
  existing turn-start lease through that wait so later messages buffer and stop/clear
  can cancel preparation. Ordinary turns start no listener and carry no action guide.
- The model submits only the owner's actual answer, asks back when the meaning or
  target is unclear, and confirms success in ordinary words. No question numbers are
  generated or looked up; legacy JSON fields need no migration. If this turn cannot
  execute the supplied HTTP request, it asks the owner to answer in Halo, never to
  enable another capability or to assume submission succeeded.
- A groups-only bot accepts an owner's private message while it or its team has an
  open question. With permission control off, this exception is limited to current
  private result recipients. The owner can still stop/clear that active private turn
  after the question closes; otherwise the configured reply scope is unchanged.
- Delivery logs say where a question went and why it could not be sent. Grant refusals
  say why without logging the credential or the owner's answer.

### 2.4 report_to_user as SDK MCP Server

**Decision**: `report_to_user` is implemented as an SDK MCP server using
`tool()` + `createSdkMcpServer()`, same pattern as
`services/ai-browser/sdk-mcp-server.ts`. Memory uses native file tools, not an MCP server.

A server report may link an existing readable file inside the turn's working directory. Team turns also apply their live file-export restrictions before saving a report. A denied or missing file leaves the report unsaved; the tool never copies host files into a workspace. The desktop retains its local file links.

**Rationale**:
- Consistent with existing Halo patterns for injecting custom tools.
- SDK MCP servers are first-class citizens in V2 sessions.
- The tool handler has direct access to the Activity store (closure capture).

### 2.5 Activity Layer in SQLite

`automation_runs` belong to installed Apps. Activity entries and session
environments belong to execution actors: an installed App, or a temporary
participant bound to one team and work context. Installed actors retain the
App deletion cascade; temporary actor cleanup shares the work-deletion transaction.
All actor types use the same activity and durable decision tables.

### 2.6 Concurrency: Simple Counting Semaphore

**Decision**: Module-level counting semaphore with configurable `maxConcurrent`.
Default: 10 concurrent runs. Each digital human has one serial standalone execution
lane; accepted answer continuations take the next free opportunity before new triggers.

**Rationale**:
- Each run spawns a Claude Code subprocess (significant resource usage).
- Simple acquire/release pattern. Callers that can't acquire are queued.
- No priority system in V1 (FIFO queue).
- The AI Browser lane (maxConcurrentAIBrowserRuns) is deferred to V2.

### 2.6a Session Budget: Resident Engine Sessions Are Budgeted Here

**Decision**: every resident chat session (space chat, digital-human chat, IM,
team member) keeps one engine process alive between turns, so their number is
the first resource to run out as digital humans multiply. `session-budget.ts`
owns the policy: limit = `agent.maxResidentSessions` (Settings → Advanced,
clamped 2–50, default 20 — `shared/constants/session-budget.ts`), halved while
system memory pressure (`platform/background/memory-pressure`) is above normal
(20 → 10 with the default).
Renderer-only pressure does not lower the engine budget. The
limit is pushed down to the engine (`setResidentSessionLimit`), which enforces it
before creating any NEW session by closing least-recently-used idle ones; the
policy re-pushes on config and pressure changes and trims immediately when the
limit drops. Fresh automation runs create transient sessions outside that path,
so `execute.ts` calls `admitTransientSession()` first. Resumed follow-ups use the
manager and its resident admission path instead. An epoch seal releases that
epoch's idle member sessions (`releaseTeamEpochSessions`).

**Never refuses**: a busy session is never evicted; if all are busy the new one
goes over budget (warned once per crossing). An evicted conversation resumes from
its stored session id on its next turn — the same path as the idle sweep.

**Runs in flight** are indexed by app (`running-runs.ts`) — status queries are
O(1), not a prefix scan — and each app with a run in flight holds a keep-alive
reason (`automation-run:<appId>`), so a manual run of an inactive app survives
the window closing.

**File subscriptions hold their space's watcher**: watchers are reference-counted
(`services/watcher-host`), so activation retains the App's space
(`AppRuntimeDeps.fileWatch`, holder `automation:<appId>`) while it has a `file`
subscription and releases it on deactivate or when the subscription goes away.

### 2.7 Activation Lifecycle

**Decision**: `activate(appId)` is idempotent. It reads the App's subscriptions,
creates scheduler jobs (for schedule-type) and event-bus subscriptions (for other
types), and registers a keep-alive reason.

`deactivate(appId)` removes scheduler jobs and event-bus subscriptions and unregisters
the keep-alive reason. It does not stop running work. Pause also removes queued
automatic work immediately; shutdown and explicit task closure abort their own work.

**State tracking**: An internal `Map<appId, ActivationState>` tracks the
scheduler job IDs, event-bus unsubscribe functions, and keep-alive disposer for
each activated App.

**Startup settles runs a previous process abandoned.** A run leaves `'running'`
only from inside the process executing it, so a crash or a forced quit strands
the row claiming to be live — invisible to pruning, and read by the UI as
neither live nor finished, which leaves the user with no way back into it.
`activateAll` therefore fails every `'running'` row not backed by a live
execution and writes it a `run_error` entry, which both restores it to the
timeline and makes it resumable through `continueFailedRun`. The live-execution
filter is what keeps the sweep safe if it is ever reached outside startup.

### 2.8 Trigger Context in Initial Message

**Decision**: The initial message sent to the Agent includes structured trigger
context (what triggered this run, when, user config values).

**Rationale**:
- The AI needs to know WHY it was triggered to decide what to do.
- For schedule triggers: `Scheduled run for "<name>" — subscription "morning-report" (cron: 0 9 * * *). Time: <ISO time>`
- For event triggers: `Triggered by event "<type>" for "<name>" — subscription "inbox-files". Time: <ISO time>`
- For escalation follow-ups: includes the original question + user's response
- User config values are included so the AI can use them (e.g., product URLs).

**Which subscription.** A person may have several schedules or event
subscriptions doing different work. The trigger names the one that fired: its
`subscriptions[].id`, or `subscription #N` (its place in the list, from 1) when
it has none, so a prompt can say what each one is for instead of guessing from
the time. There is no per-subscription prompt field.

**Not included: IM chats.** A scheduled or manual run starts from its trigger
and the digital human's own memory. Excerpts of every IM chat used to be pasted
in; with hundreds of chats that cost hundreds of thousands of tokens per run,
read every chat file at start, and crowded the task out. What a chat taught that
is worth keeping belongs in memory, written during the chat.

### 2.9 No IPC/HTTP Routes in This Module

**Decision**: Runtime module exposes only a TypeScript service interface.
IPC handlers and HTTP routes are a separate concern (Phase 3 task ⑫).

**Rationale**:
- Keeps the module focused on business logic.
- IPC/HTTP layer is thin routing that delegates to the service.
- Can be added independently without modifying runtime internals.

### 2.10 Stream Processing: Headless Run + JSONL Transcript (Observed by Read)

> A run is a **headless execution that produces a transcript**, not an
> interactive session. "Watching" a run is therefore a *read* over that
> transcript, not a live event subscription. This is the deliberate boundary:
> rendering and data model are unified with chat (same `MessageList` shell, same
> `Message[]`), but the live-update transport follows each surface's nature —
> chat pushes events (a user is present), a run is observed by reading its JSONL.
>
> History: an interim phase routed runs through the shared stream processor so
> they emitted `agent:*` events like chat. That coupled a headless batch process
> to the interactive real-time pipeline and made every unwatched run (up to
> `maxConcurrent` at once) push events to a renderer nobody was looking at — then
> needed viewer-gating to undo that cost. Reverted in favour of the model below.

**Decision**: `execute.ts` consumes each turn with its own **headless loop**
(`processStream`). The loop:
- appends each aggregate `assistant` / `user` message to the run JSONL
  (`session-store`) — the run-detail view reads it back via `app:get-session`;
- tracks engine results and failures independently of any reports (§2.11);
- collects final text, token usage, and the CC `session_id` (for resume);
- emits **no** `agent:*` renderer events.

`includePartialMessages` is **false**: with no live event consumer there is no
reason to stream token frames; only aggregate block-level messages arrive, one
JSONL append per completed block.

**Run-detail view** (`SessionDetailView`): renders through the shared
`MessageList` shell, fed by the run JSONL. While the run is live (authoritative
from the app runtime status — `running` + `runningRunId === runId`, broadcast via
`app:status_changed`) it **polls** `app:get-session` every 2s so new blocks/steps
appear incrementally; on live→idle it does one final reload. The poll exists only
while the view is open AND the run is live, so unwatched and finished runs incur
zero cost. Each read after the first passes the previous answer's cursor
(`since`) and receives only what changed (`readSessionUpdate`, §2.18): a long
run's earlier steps are neither transferred nor re-rendered again. Without
`since` the route answers with the whole message list, as before.

**Mid-run injection**: while a run is live it registers an `ActiveRunHandle` in
`active-runs.ts` (keyed by `runId`, holding its execution's session handle + JSONL
writer; input accepted through that handle is counted by the execution). The
run-detail input box sends a supplement through `app:inject-run` →
`service.injectIntoRun` → `injectIntoActiveRun`, which persists it to the run
JSONL and pushes it into the live SDK session (absorbed at the next tool
boundary, same mechanism as `agent/inject-message.ts`). The handle is
unregistered in `executeRun`'s `finally`, so only genuinely live runs are
injectable. Injection is independent of the (absent) event path: the injected
turn shows up on the next JSONL poll.

**Rationale**:
- Respects the headless-vs-interactive boundary; no batch process is forced
  through the real-time event pipeline, so there is nothing to viewer-gate.
- Unifies what is genuinely shared (the `MessageList` shell, `Message[]`, the
  JSONL storage adapter) without unifying the live transport, which differs by
  nature. This is the same "shell shared, source pluggable" boundary the chat
  surfaces use (space = conversation.service, digital-human = JSONL).
- Decouples runs from the chat agent pipeline → changes to chat streaming cannot
  regress the automation mainline, and vice-versa (smaller blast radius).
- Cost: an unwatched run touches the renderer **not at all**; a watched run costs
  one 2s file read. Per-run renderer/IPC/WS event cost is zero.
- Trade-off accepted: the watcher sees block/step-level updates at ~2s latency,
  not token-level typewriter. Sufficient for observing a run's progress. If
  sub-second smoothness for the rare watcher is ever wanted, push JSONL diffs via
  a file-watch while the view is open — still no events for unwatched runs.

### Automation-run collaboration

Automation uses the same host-owned collaboration tools and participant executor
as chat, across engines. A run is the source of its temporary collaborators, not
a new chat or an installed team member. Its source address is the full run sender
key; engine session keys and other runs cannot receive its reports. The temporary
collaboration outlives the run's turn so a continue or escalation follow-up can
reuse it; it is dissolved when the run record is retired by transcript retention
(§2.23) or the digital human is uninstalled.

**The run does not manage collaborators or its engine's stop; its agent execution
does.** `executeRun` opens an `AgentExecution` (`services/agent/execution`, see its
DESIGN section) with the run's principal, model and the external abort signal,
mounts `execution.tools`, binds the engine session (with the engine's interrupt and
close, which only the run owns), `submit`s each message and `close`s it once. What
delegation means — when the run may finish, how reports re-enter the session, the
stop order (admission, the engine turn, the members), the members' usage — lives
there and in the team runtime's host (`team/run-work.ts`);
`execute.ts` imports nothing of the team runtime (guarded by
`tests/unit/architecture/agent-execution-boundary.guard.test.ts`). What stays here
is the automation's own business: the JSONL transcript, `report_to_user`, the
escalation cut, run outcome and Activity entries.

`report_to_user` refuses a final report while `canComplete()` is false
(owned work unfinished or input unread). Saving a report does not end the
execution or discharge later input. Collaborator replies retain
teammate provenance in the run transcript, join the next model step while the
source is running, or continue the same session between turns; they never become
human authorization. The ordinary cross-conversation run source remains one-way.
Global and digital-human tool denials still gate creation. A run that never
delegates creates no member, request, subscription or model call.

An external stop is the execution's `stop()`: it closes admission, interrupts the
engine turn being read (the session is closed if it does not end within the grace
period) and cancels the run's descendants. A failure or an escalation closes the
execution without interrupting the engine — an escalation ends the run at a
complete transcript point, and the answer resumes it from there. The run's tokens
(its turns plus its members') are read only after that, so the last usage of a
stopped member is not lost and is never counted twice. Old reports cannot enter a later execution or
continuation. Participants retain their ordinary isolated identity, memory
protection and inherited tool/permission floor.

### 2.11 Run completion and optional reports

**Decision**: the engine result determines whether a run finished. A normal
result is `ok` even without a `report_to_user` call. An engine failure, a stream
ending without a result, or an external stop is `error`, even if a report was
already saved. An unanswered decision still puts the run in `waiting_user`
(§2.3); cutting the turn to wait for an answer is not an external stop.

One submission can yield several turns. The execution drains accepted input and
owned work before settling, but never submits a reminder just because no report
was filed. Repeating a finished task could repeat its side effects.

**Delivery**: the run transcript keeps the reply. Only an explicit report adds
a report to the activity timeline; Halo does not turn a successful reply into a
`run_complete` or `run_skipped` entry. `autoSyncRunResult` still sends nonempty
final text from successful runs to the IM chats the owner selected. With desktop
notifications set to `all`, completion still notifies the owner without duplicating
a completion or output notification already sent by the report tool.

**User-initiated continue** (`trigger_type = 'continue_followup'`):
- Triggered by the "Continue" button on `run_error` activity entries that offer
  it (`content.resumeAvailable`: the run has a session to resume, is not closed
  and holds no unanswered decision).
- Uses the same session restore pattern as `escalation_followup`:
  `getOrCreateV2Session(resumeSessionId)` preserves full conversation history.
- Same `runId` is reopened (`store.reopenRun()` resets status `error → running`)
  so the Activity Thread entry updates in-place (no duplicate entry).
- Sends only `"Continue."` as the initial message (no reminder — the user's
  intent is clear and context is already in the session). Memory instructions
  retain the original run's author tag and trigger origin; no new History heading
  or opening snapshot is inserted for a continuation.
- The resumed run uses the same completion rules and the user's `agent.maxTurns`
  limit, defaulting to `DEFAULT_MAX_TURNS` (`shared/constants/agent-limits.ts`).

### 2.12 App Chat Prompt Layering (Three-Layer Assembler)

**Decision**: `prompt/chat.ts` composes the digital-human chat context from
already authorized, stable facts. It does not select an engine, read runtime
state or change permission policy. Every engine receives the same Halo-owned
text: product context, App Instructions, memory and configuration, Digital human
and place, Teams, Team work, Team communication, Channel, Rules. Engine adapters
only map that text to their native instruction channel and retain native agent
guidance. Channel-specific text stays with the IM or team module; the final
assembler only joins pre-rendered fragments.

Standing membership is either available (including a verified empty list) or
not supplied. Withheld or unavailable membership never becomes a claim that the
digital human has no teams. A verified empty list adds no team-specific paragraph
to an ordinary chat; omission is not evidence of empty membership. System-generated
memory and team/IM guidance use compact structural contracts, not illustrative
facts or duplicate delivery rules. Owner-authored persona, goals and duties remain
intact. Team-specific IM responsibilities precede Channel; reply transport and
sender identity stay in Channel, with permission constraints in Rules.
Temporary collaborators have their own work identity,
not a lasting digital-human identity or memory. Scheduled runs retain their
separate reporting context and do not acquire standing-team awareness.

```
src/main/apps/runtime/
├── prompt/
│   ├── chat.ts             — buildDigitalHumanChatPrompt() — engine-independent scene composition
│   ├── assembler.ts        — assembleAppChatPrompt(fragments) — joins layers
│   ├── identity.ts         — buildIdentityFragments() — base + spec + memory + config + capability awareness
│   ├── self-identity.ts    — digital-human instance and place; temporary work identity
│   ├── team-guidance.ts    — authorized standing memberships and reads of other conversations
│   ├── capabilities.ts     — disabled + awaiting-setup capability guidance (Identity layer)
│   └── entry-native.ts     — NATIVE_CHAT_ENTRY — native UI entry (reply orientation only)
└── im-channels/
    └── im-prompt.ts        — buildImEntry / buildImConstraints / ImSessionContext
```

**Layer responsibilities**:

| Layer | Answers | Examples |
|---|---|---|
| Identity | Who am I, where am I, which teams do I serve | Halo product context, App Instructions, memory, configuration and capability awareness; one instance-and-place paragraph followed by authorized standing membership. App Instructions remain the persona, not a second runtime identity. |
| Entry | What work is this conversation for, how do replies arrive | Current team work and communication, then the native or IM channel. The shared SDK collaboration guide appears once where collaboration tools are mounted. |
| Constraint | What boundaries apply | One Rules section containing applicable team and IM constraints; executable permission enforcement remains separate. |

**Rationale**:
- The previous flat builder kept growing channel-specific text every time a
  new entry point was added (IM bot, then native UI, then group vs direct
  variants). The file became a god-file that knew every channel.
- The assembler now only accepts pre-rendered string fragments and joins
  them with `\n\n---\n\n`. It never branches on channel.
- Adding a new entry channel (Feishu, Slack, voice, ...) requires one new
  builder file plus a one-line branch at the assembler call site in
  `app-chat.ts`. The assembler itself stays untouched.
- IM-specific knowledge lives in `im-channels/im-prompt.ts`, sibling to other
  IM concerns (provider impls, session registry, file-send MCP). Matches the
  hard rule "IM specifics live in im-channels".

**Single call site**: `app-chat.ts` resolves authorized scene facts and actual
capability availability, then calls `buildDigitalHumanChatPrompt`. The composer
selects existing entry and constraint renderers without reading application state.
IM identity rules do not impose a separate blanket guest policy. They direct
the model to the current turn's actual capability grants. Notification guidance
also requires the guest notification grant as well as the app's configured
tool availability; withdrawing that grant removes the usage instructions.

Temporary collaboration from an IM conversation keeps a private source binding
per human request. It captures that request's caller and permission terms, the
exact app/channel/chat address and the session context incarnation; it never
reads the group's latest sender as the authority of a delayed result. The
binding contains no message body and is absent from office replication.
`team/source-delivery` routes the result through the same app-chat mailbox as
ordinary input. Same-authority work can join a running turn; other authority
waits. Mailbox admission is acknowledged independently of the model's ending,
so a collaborator does not wait for the coordinator's full reply to finish its
own send. Only the source AI's reviewed reply is pushed to the original IM chat.

The IM adapter revalidates the binding before admission, deferred execution,
file sending and final reply. Channel or app authority changes revoke exactly
the captured request IDs durably, even when settings are restored afterwards;
they do not stop unrelated new input in that conversation. Clearing or changing
the IM recipient replaces its persisted context incarnation. Source stop uses
the shared request-cancellation fence. IM results never fall back to generic
cross-conversation delivery when their private binding is unavailable.
The assembler call itself is one line:

```ts
const systemPrompt = assembleAppChatPrompt({ identity, entry, constraints })
```

**Trade-off**: One extra layer of indirection between `app-chat.ts` and the
final string. Acceptable: it caps the assembler's blast radius and prevents
the file from re-acquiring channel knowledge over time.

### 2.12a App Chat Runs on the Shared Consumer (Turn Sink)

**Problem**: app chat used to read the SDK stream once per user message
(`processStream` per `sendAppChatMessage`). Between messages nobody was in
`stream()`, so a turn CC produced on its own — a `run_in_background` task
finishing, a team agent reporting — stayed queued in the pipe. The next message
consumed that queued turn as its own answer, and from then on every reply lagged
one turn behind. Space chat was immune because its persistent consumer
(`services/agent/session-consumer.ts`) never leaves the stream.

**Decision**: app chat uses that same consumer. The surface-specific half is a
`TurnSink` (`services/agent/turn-sink.ts`) implemented by `app-chat-sink.ts`;
`sendAppChatMessage` no longer consumes anything, it only assembles the session
inputs and dispatches.

```
sendAppChatMessage
  ├── app-chat-delivery → permission-aware platform/turn-gate admission
  │                       (live additions do not create another round)
  ├── beginAppChatTurnStart(conversationId)   → holds the conversation, before any await
  │                                             (or adopts request.turnStart, a hold its caller took)
  ├── who the turn answers to (request.imPermission, or the chat's last sender), fixed now
  ├── prompt / MCP / permission envelope   (unchanged)
  ├── acquireV2Session(..., { displayModel, sink })   → protected lease + consumer
  ├── prepare thinking / memory, sink.writeUserMessage(text) → run JSONL
  ├── stopped on the way? → send nothing, end
  ├── sink.beginRound({ onProgress, onReply, onMessageAccepted }); start.end()
  ├── await lease.send() → SDK acceptance, awaiting-init/consumer protection
  ├── await round.done
  └── finally: lease.release(); start.end()   (every exit)
```

**A message holds the conversation from the moment it is accepted.** Between
acceptance and `beginRound` lie credentials, tools and a session that may be
cold — seconds — and in that window neither the sink nor the engine knows the
message exists. Read as idle, the conversation let a second IM message start a
turn of its own; the engine folded both inputs into one turn with one result,
the first round claimed it (so the answer looked right), and the second round
waited for a turn that never came — failing much later, at session teardown or
the start deadline, with an error about a message that had in fact been answered,
and in between shifting every later pairing by one. `beginAppChatTurnStart`
(`app-chat-live-turn.ts`) closes the window inside the one predicate every entry
already asks, so IM buffering, the team bus, conversation interop, the status
endpoints and the browser reaper all see it without a change of their own. The
hold ends when the round is queued — the round answers from there — and on every
other exit. A caller that decides a turn before it can start it takes the hold
itself and passes it in (`request.turnStart`): a team wake queued for a
concurrency slot (team/DESIGN.md, "Team as an IM backend").

**Whatever waits on a conversation is woken by its changes, not by a clock.**
`app-chat-live-turn` announces every moment a conversation may have moved
between starting, queued, running and idle — a start ended, a stop was asked
for, and through the sink (`onAppChatRoundChange`) a turn began or a round
settled or was dropped — to its own waiters and to `onAppChatConversationChange`
listeners. IM supplements use the shared permission-aware mailbox. The engine's
`agent:turn-start` signal releases compatible startup arrivals immediately;
conversation changes release a separate merged turn when the prior authority
finishes. A failed start, stopped start or autonomous completion cannot strand
accepted input. A separate IM batch starts in the same synchronous admission
step and does not repeat the owner-claim attempt its messages already made.

Stopping reaches a message on its way (`abortAppChatTurn`): it is marked, keeps
holding the conversation until it unwinds — so nothing starts beside a turn that
is still building its session — and at the last point before `beginRound` it
sends nothing, disposes its IM stream ("stop means send nothing") and ends like a
stopped turn. If the setup it is still doing fails first, that is logged, not
reported: the stop already answered, and an error after "Generation stopped."
would report a failure of work the person halted.

A person adding to their own turn waits for a starting one to begin
(`injectIntoAppChatWhenLive`) instead of being told "nothing to add to", which
used to send the text as a second turn the engine folded into the first. The
wait has no deadline of its own: it ends when the turn begins (`delivered`), when
nothing is in flight any more (`no_turn` — the text becomes a turn of its own),
or when a stop is asked for (`stopped` — the composer gets the text back rather
than restarting the work just halted). A start always ends and a queued round is
bounded by the sink's own deadline, so the wait is bounded by theirs; a clock of
its own would answer "nothing in flight" while something still is.

**Turn ownership**: the SDK stream carries no correlation between a `send()` and
the turn it causes, so ownership is decided by order. `beginRound` enqueues
immediately before `send()`; a turn claims the queue head at its `system:init`.
Consequences that matter:

- A turn that starts with an empty queue is **autonomous**. It is persisted like
  any other turn and, for IM sessions, pushed to the originating chat (the user
  asked for that work — its completion belongs in the conversation). Native and
  HTTP sessions need no push: the `agent:*` events already reached the client and
  the chat page re-reads the transcript when the turn completes and settles it in
  place (see `renderer/stores/chat/DESIGN.md`).
- A round enqueued while a turn is already running cannot be claimed by it, so
  the residual race is only the instant between enqueue and `system:init`. The
  shared mailbox closes even that: `isAppChatConversationGenerating` counts an
  autonomous turn and accepted native continuations as busy. Compatible input
  joins the engine without queuing a second round; different authority waits.
- A round that can never be answered is settled, not left hanging:
  `onConsumerStopped` rejects outstanding rounds synchronously at consumer
  retirement (or once on natural exit). The sink outlives its SDK sessions, so a
  stopped predecessor cannot call it again when its stream finally exits or emit
  late turn hooks into a successor's rounds. A started turn's completion event is
  emitted during retirement, before replacement, so other clients and turn-end
  listeners also settle. Before `system:init`, acquisitions register an instance-owned
  failure callback: unexpected termination checkpoints the user message and failure,
  emits error/completion synchronously, then discards delayed predecessor failures.
  An empty interrupted/errored turn rejects rather than leaving an IM stream open.
  An inbound IM request opts into a reply even if the model finishes normally
  without text. The channel closes its reply with a notice once; this neither
  replays work nor writes placeholder content into model history. An explicit
  stop, a question already delivered or a quiet end does not need that notice.
- **A turn that stopped short says so** (`turn-ending.ts`). Reaching the step
  limit, or being cut off other than by the person's own stop, leaves the answer
  unfinished. The round hands its caller the ending with whatever was written
  (`onReply(content, ending)`), and the step limit with nothing written still
  answers the round — a silent resolve used to leave an IM chat's message
  spinning. A cut with nothing written fails the round as
  `AppChatTurnInterrupted`, so a team still records a failure while the IM exit
  can tell it from a model error. Every IM exit — the person's reply
  (`dispatch-inbound`), a teammate-woken front-desk turn (`team/index.ts`), a
  reminder, an autonomous turn's push — adds the same note after the text it
  wrote (`imTurnReply`, over `withTurnEndingNote`), naming the step limit the
  person can raise.
  Where somebody waits on the answer (all but the autonomous push) the note also
  comes alone when nothing was written, and a cut-off or a failure is told
  (`imErrorReply`, below); an autonomous turn that wrote nothing pushes nothing,
  having no round to answer. The number is
  the one the engine reported (`StreamResult.maxTurnsLimit`): the session was
  built with it, and the setting may have changed since; an engine that names
  none gets the note without a number. Halo's chat page needs nothing of this:
  the stream processor's `agent:error` (`interrupted`) notice covers the step
  limit with or without text. A reply cut at the output-token ceiling is not
  the step limit and gets no note on any engine (services/agent DESIGN §3).
- **A failed turn is told without this computer** (`im-error-reply.ts`). Every
  IM path where somebody waits on the answer — the person's message
  (`dispatch-inbound`), a front-desk turn woken by a teammate (`team/index.ts`;
  the team still gets the failure), a reminder (`reminders/delivery`) — tells the
  chat of a failure with `imErrorReply`: the cut-off note for
  `AppChatTurnInterrupted`; for a working
  folder that is missing or was changed while the message was prepared (by the
  error's name, services/agent `working-dir`), what can be done — the owner
  sees to it in Halo, or the message is sent again — never the folder; for a
  local connection security software refused (`isRefusedLocalConnection`), that
  it happened and that the owner sees to it in Halo, without the program to allow;
  otherwise `⚠️ Error: …` with this computer's paths replaced by `<local path>`
  (POSIX roots, drives, network shares, file URLs — never a web address's path),
  then cut to 200 characters. An IM group may hold people from outside.
- **A failed model request is the turn's failure, never its answer.** Claude
  Code and the Halo SDK tell one as an `assistant` frame carrying `error`
  (services/agent DESIGN, per-turn output contract; Codex and dsh do not yet).
  The reply accumulator skips it: a turn that wrote nothing fails its round
  with the turn's error, so every exit above tells a failure (a team records
  one; an autonomous turn pushes nothing). Text written before the failure is
  still the round's one reply, ending `failed` (`turn-ending.ts`): an IM chat
  gets it with the error after it, as `imErrorReply` words it alone
  (`imTurnReply`; a last paragraph that is the reason itself, as Codex writes
  it, is said once), and its team records a failure all the same — the turn-end
  report and the woken turn's result alike. The transcript reads the frame's
  text as the turn's `error`, so the chat shows a failure card, under any text,
  as a space conversation does; a run records it as its error, not its output
  (`execute.ts`). A sub-agent's notice stays with the result of the tool that
  ran it.
- Those cover a session that *reports* its death. A session that simply never
  produces a turn — a resume against a transcript a crashed process left broken,
  an engine that failed to launch — reports nothing, and the caller would await a
  reply that can no longer arrive. `TURN_START_TIMEOUT_MS` bounds that wait, and
  what it measures is the one thing that distinguishes the two cases: **whether
  the engine is producing anything at all**. The clock runs only while no turn is
  running and something is queued; it is cleared for the whole duration of any
  turn, including one the digital human started itself, which claims no round but
  is proof of liveness all the same. Keying it on "a round is claimed" instead
  was a real defect — a message sent during background work was failed while the
  engine was plainly alive.
- On expiry the sink stops waiting; it does **not** declare the message
  undelivered. Acceptance is not observable from here, and a wrongly-confident
  "not delivered, send it again" invites duplicated work — the worse failure of
  the two. Supplements injected into a running turn never create a round, so
  this deadline does not apply to them at all.
- **Giving up the wait must not give up the queue slot.** The round is settled
  but stays in the queue, because the turn it was dispatched for may still
  arrive and ownership here is decided purely by order — removing it shifts
  every later pairing by one, which is precisely the one-turn-behind defect this
  module was built to eliminate. The abandoned slot is a marker nobody awaits:
  when its turn lands it claims that slot and is delivered as an unsolicited
  reply (so a late answer still reaches the user), and `hasActiveRound` excludes
  settled slots so the conversation does not read as permanently busy. Contrast
  `cancel()`, which *does* remove the round — it means the send itself threw, so
  nothing reached the engine and no turn is owed.

**Generating state moved off `activeSessions`**. App chat no longer registers
there; `isAppChatConversationGenerating` is the single predicate (message still
starting OR queued round OR consumer mid-turn) and every caller — stop, clear,
restart, supplement buffering — goes through it.

**Reading `activeSessions` for an app chat is always wrong, and it fails
silently.** App chat never registers there; the map protects only headless
manager-owned run continuations. Every app-chat `activeSessions.has(...)` therefore
answers a confident, permanent `false` — worse than an obvious break, because each
caller reads a plausible answer and none can tell it is a constant. Two probes were left on it and both are now
moved (`bootstrap/extended.ts`): the authority reconciler's owner-busy check,
where a streaming member read idle and had its in-progress task reassigned out
from under it on authority handover, and the session-feed's, where a turn's
provisional trailing message was published to other nodes as final. Anything
that reaches for that map again is to be read the same way until proven
otherwise.

**Which replacement depends on the question**, and the two are not
interchangeable. `bus.isSessionOccupied` answers "can this session take work" —
a streaming turn OR a slot reserved for one that has not started — and belongs
to scheduling decisions. `isAppChatConversationGenerating` answers "is text
being produced right now" and belongs to anything withholding provisional
output; a slot reserved for a turn that has not begun has nothing provisional
to withhold.

Session invalidation for app chat now takes the consumer path
(`pendingConsumerRebuilds`) instead of the legacy `pendingInvalidations` path,
which is also what makes stop/team-agent handling in `control.ts` apply to
digital humans for free.

Automation runs (`execute.ts`) are untouched: a headless run has no turn gaps to
lose, and its own `processStream` must remain the only reader of that stream.

### 2.13 Native Multi-Sessions (Local Channel + Session Fork)

**Decision**: A digital human's native client chat supports multiple named
sessions, modeled as a new `'local'` session **source** in the existing
`ImSessionRegistry` rather than a parallel store. The legacy single native
session (`app-chat:{appId}`, runId `chat`) is untouched and remains the
default; extra sessions are keyed `app-chat:{appId}:local:direct:{uuid}`.

`inspectOrganizationSources` checks the application ID embedded in the native
key, the installation's current space and the exact registry entry. It reads no
transcript. Team references use the team store's exact sidebar projection and
unanswered local decisions. `listOrganizationTaskWindows` uses that same access
check to count visible category, source and hidden rows. It returns the union of
those windows, pins, pending decisions and filed failure or completion candidates;
only the client knows which completions it already read.
`pendingOrganizationTasks` supplies candidates only:
recheck each organizing space before restoring a hidden task. Register
`watchOrganizationSources` before the manager prunes old installations, and
dispose it at shutdown. A source becoming inaccessible is not proof of deletion.

**Why reuse the IM session plumbing**:
- The app-chat send path (`sendAppChatMessage`) already accepts an arbitrary
  `conversationId`; IM sessions proved the multi-conversation model in
  production. A `'local'` session is just another conversationId that flows
  through the same `parseAppChatKey` → `deriveRunId` → JSONL / V2-session path.
- `classifySessionSource` gains a `'local'` branch so local sessions are
  **exempt from HTTP eviction bounds** (a user's chat must never be auto-pruned)
  and are **excluded from pushable/proactive** results (no channel adapter).
- Listing and renaming reuse the generic `im-sessions` RPC
  (`getAllSessions` / `setCustomName`); only create / fork / delete need
  dedicated lifecycle (`createNativeChatSession` / `forkNativeChatSession` /
  `deleteNativeChatSession` in `app-chat.ts`).
- A default or local session is titled once, by the owner's first message that
  names something (`isPersonRequest`), under the space-conversation rule
  (`shared/conversation-title`), worked out only at that moment. Messages from
  other conversations or teammates and later messages change only
  `lastMessage`; `customName` still wins; clearing the chat drops the title.
  `title` is `''` while untitled and absent only until a message is registered
  after creation or clearing, so a record from before titles were kept (absent,
  with a preview, count kept or not) takes the preview it was listed under on
  its next message. A digital human's "Chat" in the renderer reopens the most
  recently active of these, read from the records the conversation lists
  already hold; when no read of them has succeeded it starts a new one, as Chat
  did before; only "new conversation" always creates one.

**Session fork ("continue in client")**: forking an IM/other session into a
local one copies the source JSONL transcript (immediate history) and records
the source SDK sessionId as `pendingResumeSessionId` on the new record. On the
new session's **first** message, `sendAppChatMessage` resumes that source
context with `sdkOptions.forkSession = true`, so the SDK branches to a **new**
sessionId — the two windows evolve independently and the source is never
polluted. The pending marker is peeked (not consumed) at send start and cleared
only after the new forked sessionId is captured, so a failed first attempt can
retry. A new destination also copies any existing engine binding or explicit
instruction-reload intent. A reloaded legacy ID stays unbound, so continuing it
in the client cannot restore old CC instructions or pin a different engine.
State-copy failure refuses the fork before its registry record is exposed.
Fork requires the engine's `sessionFork` capability (CC / Halo SDK: true; Codex
`thread/resume` cannot branch: false); the UI gates the affordance on it.

**Layer split in the renderer**: the default and local sessions render in the
main chat page — the same `ChatView` as space conversations, with the chat
store's digital-human source behind it (`renderer/stores/chat/DESIGN.md`);
IM/HTTP sessions stay read-only in `ImChatView`, reached through
`ImSessionDetailView`.

### 2.14 Cross-Session Relay (Pending Relay Spool)

**Problem**: `notify_bot` pushes are pure SDK transport. The target session's
AI context records nothing — when the recipient later replies ("approved"),
the AI has no idea what it is a reply to, and cannot re-address the origin
contact. Cross-session workflows (employee requests → admin approves →
report back to employee) were structurally impossible.

**Decision**: A persistent spool (`pending-relays.ts`) records successful
`notify_bot` pushes and private owner questions against their **target** sessionKey.
Automatic run-result pushes do not enter this spool. On the target's next inbound message,
`dispatch-inbound` **appends** a `<relay-context>` block to the message text —
the only engine-agnostic route into an engine's history (a string on a real
inbound message; rides into whatever history the engine keeps).

**Key properties**:
- **Deferred, not history writes**: engines own their history (anthropic /
  halo / codex via resolved-sdk); no engine interface changes. Between push
  and next inbound there is no live run, so nothing can consume the context
  earlier anyway.
- **Appended, never prefixed**: position 0 belongs to `<msg-sender>` — the IM
  identity rules define authority by position — and a prefix would also break
  an owner's slash commands and skills, which must start the message. (A
  borrowed turn's message never runs as a command at all; see "Skills on a
  borrowed turn".)
- **Never to the chat being answered**: a turn's reply reaches the chat it
  answers anyway, so `notify_bot` refuses that chat (`relay.contact`) and tells
  the model to write the message as its reply; a push there was a second copy.
  The IM entry says which text is the reply — what follows the turn's last tool
  call — so finishing work comes before the answer, not after it; so does the
  bridge a team member serving an IM chat reads (`team/team-prompt.buildTeamImBridge`).
- **Sender side needs nothing**: the notify_bot call + result already live in
  the calling session's history.
- **Peek/commit, not drain**: events are removed only when the engine accepts
  the message (`onMessageAccepted`, fired on the first SDK message). Render
  errors, session-creation failures, model errors and crashes all leave the
  events queued, so relay context cannot be lost by a failed run. The reverse
  failure (accepted but not committed) re-delivers, which the model tolerates.
- **Event shape**: a `push` variant `{ id, at, source{key,appId,runId,label},
  subject?, originContact?, sourceOwner, message?, file?, quote?, action? }` and a
  `collapsed` variant `{ id, at, count }` for bound overflow — deliberately
  attribution-free, since a collapsed range has no single origin.
  `source.key` reuses the conversationId system (no new ID namespace).
  `originContact` is the exact `instanceId:chatId` the recipient AI needs to
  report an outcome back.
- **Invited actions**: a question relay optionally carries
  `action: {kind: 'answer-question', appId, entryId}`. The current private-recipient
  gate precedes rendering and issuance. `relay-actions` resolves the question and
  attaches instructions only to this relay, not the standing prompt. Bootstrap
  supplies the HTTP dependency; the generic self-API grant knows only method, exact
  path and an optional validity callback. The grant registry is memory-only, adds
  no MCP tool and does not enable ordinary self-API access. Listener or grant failures
  produce a per-question instruction to answer in Halo, keeping the question and other
  notifications in the turn. The listener is attempted once per batch. These fallback
  notes are consumed only on engine acceptance, just like successful instructions;
  later unrelated messages do not retry them. Question-store failures use the already
  delivered question text as fallback. Revoked authorization instead aborts the
  not-yet-started turn and retains pending events. Grants capture memory-only session
  and channel-authorization generations: deleting/clearing a session, changing its
  recipient identity or selection, or changing a bot's binding/owner policy cannot
  revive an old grant by restoring the previous values. The registry and channel
  manager own these generations; they are not persisted or mirrored in HTTP.
  Version 2 is retained: the
  optional description is additive, old records mean no action, and validation rejects
  malformed actions; no existing field changes meaning and no migration is needed.
- **Human record versus model input**: IM dispatch captures the sender's message before
  relay append and supplies it as `AppChatRequest.recorded.content`. Sender attribution,
  attachments and merged supplements remain, but relay instructions and credentials
  are not written as the user's words. `recorded.provenance` is optional: an IM message
  is not a cross-conversation delivery. The model still receives the full relay, and
  its own engine history may persist the executable request.
- **Paths are never persisted**: transcript locations resolve at render time
  via `session-store.resolveTranscriptPath`, so directory rules stay private
  to session-store and stale keys cannot outlive a layout change.
- **Two-tier disclosure**: delivered content (`<pushed>`) always renders — it
  was already sent to that chat. Origin facts (`from_session`, `subject_*`,
  `reply_to`, `<quote>`) require the recipient to be an owner, matching the
  trust model that already governs tool access. Transcript paths additionally
  require an **explicitly configured** owner roster, not the permissive
  default where every sender counts as an owner: a path grants bulk read
  access to another session's history, so it is opt-in. Its absence costs
  nothing structural — subject and quote carry the working context.
- **Tag namespace is runtime-owned**: `sanitizeRuntimeTags` escapes runtime
  tag openings (including `<msg-sender>`) out of inbound bodies and relayed
  content, so no user or relayed text can forge or close a system tag.
- **Contract lives in the prompt layers**: `<relay-context>` semantics are
  declared in the IM Entry layer and its authority limits in the Constraint
  layer (§2.12), not in the injected message text — instructions in message
  text would compete with user input and repeat in history on every injection.
- **Quote**: captured by the runtime from the **raw inbound body** (assembled
  text carries runtime tags and, after a relay was consumed, the previous
  hop's block), never copied by the AI.
- **No per-event TTL**: staleness is conveyed by the `at` timestamp and judged
  by the model. Ordinary pushes have a per-target cap (10) with oldest-event
  collapse. Question actions are exempt: later notifications must not discard
  the address needed to answer a question already delivered to the owner. They
  remain proportional to questions not yet handed to an accepted owner turn.
  A target whose newest event is older than 90 days is dropped (logged) — the
  number of targets is otherwise unbounded (chats that never speak again).
- **Durability**: `~/.halo/im-pending-relays.json`, versioned (unknown
  versions rejected, never guessed), write-behind (im-session-registry
  pattern) plus a synchronous flush at shutdown. Survives restarts —
  notification-style pushes to idle or incompatible conversations may wait weeks
  for consumption.
- **Lifecycle**: cleared on `/halo-clear` (the conversation it belonged to is
  gone) and cascaded on session removal. Removal clears both the ordinary chat key
  and the exact team-member session recorded on that chat, never another chat's
  relays or the underlying business question. Re-registering that chat cannot inherit
  its removed conversation's pending invitations.
- **Self-target skip**: pushes to the invoking session itself are not spooled
  (already in that session's tool history).

**Live delivery**: a successful notification or private question also offers its
context to the target's ongoing work. Source authority is captured at send time,
not reconstructed from a later turn of the source. Compatible input is accepted
through the shared gate and committed from the spool only afterward. Private
question actions recheck the current owner and destination before and after
asynchronous grant preparation. Idle targets are not awakened, and declined
input stays in the durable spool for the next eligible inbound message. Deep
history beyond the quote still uses the existing Read/Grep tools.

### 2.14a A Push Is in the Record of the Chat It Went To

**Problem**: a message a digital human sends to an IM chat outside that chat's
turns — a `notify_bot` message, a run's result for the chats that receive results
(`im-auto-sync`), a question for the owner (`im-escalation`) — went out on the
platform and nowhere else. Its owner, reading the chat in Halo, saw the person's
reply to it with nothing before it.

**Decision**: each successful send is noted with `chat-push.recordChatPush`
(loaded on use, never throws) and written by `chat-record.writeChatPush` into the
chat's record as a `push` line (`SessionWriter.writePush`) saying what sent it
(`message` | `result` | `question`). It reads as an assistant message with
`source: 'push'` (§2.18), labelled in the chat as sent proactively, and the chat
moves to the top of the session list (`ImSessionRegistry.notePush`, then
`app:im-session-updated`).

- **One writer, one place**: the line goes through the chat's sink
  (`getAppChatSink`), the record's one writer, in the space the chat's session was
  pinned to (`chat-record.chatRecordPath`, which `app-chat` reads from as well). A
  chat a team fronts is recorded in the team's conversation with it. `notify_bot`
  and private questions resolve this destination from the live session and current
  bot binding through `im-team-session`, not a tool-directory snapshot. The record
  and relay share the captured destination even when a file send awaits; successful
  delivery updates the registry without inventing an inbound message. If the session
  or authorization generation changed while sending, only the delivered record is
  retained at that captured destination: an old send must neither restore the registry
  address nor repopulate pending context after a clear, removal or rebinding. The
  deferred record writer checks the captured session generation before updating the
  session-list summary; a delivered record can outlive the session it was sent to.
  Team clear likewise resets activity only for the generation it started clearing,
  never a successor created while the old member sessions were closing.
- **Who sent it**: a digital human linked to another one's chat (`pushLinks`)
  pushes into that chat's record, since the chat's replies go to the chat's own
  digital human. The line then names the sender (`_pushedBy`: its id and its name
  at the time, read as `metadata.pushedByAppId` / `pushedByName`), the label says
  "Sent proactively by …", and the session list shows it as the last sender. A
  push by the chat's own digital human carries no `_pushedBy`.
- **Seen at arrival**: the sink writes a push immediately, even during another
  turn, and emits the original display record through `agent:input-arrived`.
  The record retains its `push` source, sender label and timestamp; action
  wrappers injected into the AI are never included in this display event.
- **Tools across an arrival**: the transcript codec splits visible reply
  segments at a push or user record, but keeps the native tool-id map until the
  result/init boundary, so a tool started before the arrival keeps its result.
  A teammate's or another conversation's message read mid-turn
  (`_metadata.inputMode: 'live'`) does not split the reply: it is emitted right
  after the reply segment it arrived in, naming it in `inputReplyId`. The page
  also names the first message of a native turn still running (`openTurnFrom`).
  Native result fallbacks do not duplicate a reply flushed just before a push;
  terminal partial snapshots replace that native turn's assistant segments while
  retaining its original input/push records. Paging continues to use existing
  file-line IDs, with no storage format or whole-history read added.
- **The AI is not told here**: these record writes never enter engine history.
  Only `notify_bot` messages and private owner questions separately enter the relay
  spool (§2.14). Automatic run-result pushes are for the person reading Halo only.
- **What a record means**: the platform accepted the message for sending. A file
  `notify_bot` sent is named (`📎 name`), not stored.

### 2.15 Knowledge Base Injection Mirrored Across Both Prompt Builders

**Decision**: `prompt.ts`'s `buildAppSystemPrompt()` (automation/headless
runs) and `prompt/identity.ts`'s `buildIdentityFragments()` (app-chat runs)
each independently call `getKBReferencesForApp(appId)` and render the same
`# Knowledge` section. There is no shared "add KB context" helper between
them.

**Rationale**: The two builders already have separate call signatures and
separate `promptCtx` shapes (§2.12 vs the headless template in `prompt.ts`)
by design — collapsing them into one shared entry point was rejected when
that layering was established, to keep the headless path free of app-chat's
channel/session concerns. Duplicating the three-line KB lookup + render is
cheaper than reintroducing coupling between the two paths for one shared
concern. Both call sites read the same `kb.appIds` binding
(`services/tlon`), so the two prompts never disagree about *which* KBs are
bound — only how the surrounding prompt is assembled.

**Trap for future readers**: any test that fully replaces (not
`importOriginal`-partial-mocks) `foundation/config.service` and then invokes
the real (unmocked) `buildAppSystemPrompt` must include a `getHaloDir` mock,
since `getKBReferencesForApp` resolves the KB index path through it. Omitting
it throws `No "getHaloDir" export is defined on the ... mock` the moment a
KB-aware code path runs, even in tests that never touch knowledge bases
directly.

### 2.16 Two Manual-Trigger Entries (Blocking vs Admission)

**Decision**: `triggerManually` resolves when the run finishes; `startManually`
resolves when the run is *admitted* and leaves it executing in the background.
Both share `admitManualRun()`, so they reject an unrunnable or already-busy app
identically before anything starts. Transport picks the one matching its
consumer:

| Consumer | Entry | Why |
|---|---|---|
| UI (`app:trigger`) / HTTP | `triggerManually` | The panel shows live progress from `app:status_changed` + the activity thread, so the pending call costs the user nothing. |
| `trigger_automation_app` MCP tool | `startManually` | The call sits inside a user's conversation. A run takes minutes; blocking it froze the conversation with no output, indistinguishable from a hang. |

**Why the conversation must not wait**: the run keeps its own transcript and
handles subscribed delivery and explicit reports (§2.11). Keeping the initiating
conversation open would block it for the duration of the task.
`get_automation_status` can check the run later; a successful run need not have
a report on the activity timeline.

**Admission signal**: `startManually` settles on the first of — `onQueued` (no
global slot free), `onStarted` (the run row exists, fired from `executeRun`'s
`onRunStarted`), or the run's own settlement. That last fallback is what
guarantees the caller is never left waiting on an admission that already
happened, e.g. when the run fails before inserting its row.

### 2.17 A Stop Is Work for the Owner, Not a Status

**Decision**: when the runtime stops a person — consecutive failures hitting the
threshold, an expired sign-in — that is reported as an item waiting on the
owner, not only as a status. `app-state.ts` derives `AutomationAppState.blocked`
from the persisted status; `getPendingInbox` returns the same people beside the
unanswered questions and counts them in its total.

**Rationale**: a stop and an unanswered question are the same thing to the
owner — work that will not move until they act — and they end the same way, with
`resume()`. Carrying the stop only as a status produced a person marked as
needing the owner whose request list, which holds questions and nothing else,
was legitimately empty. A surface that claims someone needs the owner has to
carry the way out of it.

**`error` is a state, not a default**. It used to be the fall-through of the
status ladder in both derivations, so an unmapped status was indistinguishable
from a person the runtime had stopped — an uninstalled person read as one that
had failed. Every status is now mapped explicitly and the ladder exists once.

**A failed run always says why.** Every run `executeRun` records as `error`
leaves a `run_error` entry with its reason — including one that called
`report_to_user` before the engine failed, whose report alone reads as success.
The pause after `MAX_CONSECUTIVE_ERRORS` failed runs records `Auto-disabled
after N consecutive failed runs. Latest: <reason>` as the person's error
message, which the stop's card, the inbox and the task panel show.

### 2.18 Transcript Read Model (Stable Ids, Pages, On-Demand Thoughts)

**Decision**: a digital-human session is read into the same message shape as a
space conversation — `TranscriptMessage` / `TranscriptPage`
(`shared/types/transcript.ts`, helpers in `shared/transcript.ts`) — and the
JSONL storage is unchanged (append-only, written by `session-store`).

- **Message id = `session-msg-<N>`**, `N` the physical 1-based file line of the
  message's first event: the user event, or for an assistant turn the first event
  that put a thought or text into it (a `result` envelope counts). The file only
  grows, so the id never changes while the turn is in flight, and never depends
  on how many messages precede it — which is what lets a reader parse or page
  anywhere in the file. Blank and malformed lines still count as lines. (The
  earlier `session-msg-<count>` did not drift on append-only reads; it was
  replaced because it tied identity to the parse, not to the file.)
- **Pages come from the newest backwards.** `readSessionTranscript(…, {before?, limit?})`
  returns `{messages, hasMoreBefore, cursor, total}`; `cursor` is the id of the
  oldest message in the page and is passed back as `before`. A `before` that no
  longer exists (history cleared) yields an empty page, never a restart from the
  newest. Limit defaults to 50, max 200.
- **Thoughts are not in a page.** Messages with a thought process carry
  `thoughts: null` + `thoughtsSummary`; `readSessionMessageThoughts` returns one
  message's thoughts (tool output included). The full read
  (`readSessionMessages`, used by IM, team-member and run-detail views) is
  unchanged. On a 13–16 MB team-member transcript the first 50-message page is
  ~0.13 MB over IPC versus 2–5 MB for the full read.
- **Parse cache** (`platform/file-cache`, `createStampedLru`): the parsed
  events and converted messages of a file are kept while its stamp (size +
  mtime + inode) is unchanged, LRU bounded to 8 files / 32 MB of file bytes (the
  parsed form costs 2–3x that on the heap). An append changes the stamp, and the
  next read parses only the bytes appended since (the cache hands the previous
  parse to the reader) before re-converting. Files are read in 1 MB chunks —
  never as one string. Callers get a copy of the array; the message objects in
  it are shared with the cache and must be treated as read-only.
- **Large files** (> 32 MB, `FULL_PARSE_MAX_BYTES`) are never parsed whole for
  paged reads and never cached whole (the cache refuses an entry heavier than its
  budget). A sparse line index (`session-file-reader.ts`: a checkpoint per MB,
  persisted as `<run>.lineidx.json` and extended only by appended bytes) maps a
  message id (`session-msg-<line>`) to its byte offset, so a page reads one
  8 MB window: the newest window for the first page, the window ending at
  `before` for older ones (its first message may be a partial turn and is
  dropped; the next older window reads it whole), and a thought load reads from
  the message's own line. Message ids equal a whole parse; `total` then counts
  the window, and thought ids are per read. A whole-transcript caller should pass
  `limit` (newest N from the last window); an unlimited whole read of a large file
  still works but is uncached and logged once.
- **Codec** (`session-transcript.ts`): the event → message conversion is pure
  and lives apart from the file I/O and the cache in `session-store.ts`.
- **Reading only what changed.** A conversion asked to `track` records, for
  every message and thought, the line of the last event that changed it (a
  thought also changes when it stops being the reply text and joins the
  process). The cache keeps those lines only once a reader has asked
  `readSessionUpdate(…, since)`, which answers a reader holding an earlier read
  with the messages from the first one changed and, in each, only the changed
  thoughts placed by index (`shared/transcript-update.ts`, applied by
  `applyTranscriptUpdate`); a cursor names the history it belongs to, so a
  rewritten or re-parsed file answers whole. A file above 32 MB is converted
  from the remembered turn start at or before the cursor (below), so a watcher
  of a long run receives what the run added there too. Equality with a whole
  read is held by randomized tests over every cut of generated logs, on both
  sides of the 32 MB limit.
- **Reading from a message on.** At a native turn's start (`system` init) and
  after a stopped turn's `turn_snapshot` the conversion state is small
  (`TranscriptSeed`: thought id count, the provenance replies inherit, an open
  turn, stopped inputs), and nothing before can change except a stop marking a
  person's earlier input (`input_outcome`). A `result` is not such a boundary:
  what follows a turn's result may still revise its reply. `readSessionMessagesFrom(…, from)`
  equals `readSessionMessages(…).slice(from)`; for a file above 32 MB it
  remembers the newest boundaries it saw (a file that shrank or changed before
  one forgets them) and parses only from the last one at or before `from`, never
  the whole file again. An incremental read whose events mark an input recorded
  before its starting boundary answers whole. The federation serializer reads a
  member's tail this way; the same equality tests cover every boundary.
- **Tool images.** A tool result's images are written to `<runId>.images/`
  beside the transcript and referenced from the line
  (`services/agent/tool-result-images.ts`). The writer derives the folder from
  its own file; the chat entry hands the same folder (`transcriptImagesDir`) to
  the live stream, so the step on screen and the line name one file. The
  folder goes with its transcript: `deleteRunTranscript` (run retention)
  removes it, clearing a chat removes it (and fails like the transcript's own
  clear when it cannot), `copySessionJsonl` gives the copy its own names for the
  files (hard links; a copy where links are unavailable), and app data
  relocation moves it with the `runs/` folder. References are read
  relative to the transcript's current folder, so a copy shows its own files
  and a moved record still finds them. The codec keeps a result with
  references as its blocks' JSON so the step shows the image. Older lines with
  inline images read as before (text only).
- **Provenance.** A user-side record may carry `_source`
  (`injection` | `cross-conversation` | `cross-conversation-notice` |
  `team-message`) and `_metadata` (the flat fields space conversations persist:
  `fromConversationId/Title`, `summary`, `correlationId`, `forwardDepth`, team
  fields). The reader maps `_source` to `source` and to the role
  (`roleForTranscriptSource`: cross-conversation, its notice and team messages
  are `system`; injection is `user`); unknown sources and fields are ignored.
  Writers use `SessionWriter.writeTrigger(content, images, teamOrigin, provenance)`
  / `TurnSink.writeUserMessage(...)`, and write the text to *show*, not the
  framed text the model received.
- **Reply endings.** When a turn ends before its answer was done (stopped,
  cut off, or at the step limit — `services/agent` `replyEndingOf`, the same
  decision as the end-of-turn notice), the chat sink appends a `reply_ending`
  line and the reader sets `metadata.ending` on that turn's last reply, so the
  chat still says so after a reload. The line also carries the text the reply
  had shown (`content`): text cut off mid-block never reaches a complete
  `assistant` line, so the reader makes those words the reply's (a reply
  started for them when the turn wrote none; earlier saved words stay among
  its steps). The line ends the native turn, so a later turn that fails before
  it starts cannot take this reply as its own draft. A turn that showed and
  wrote nothing marks nothing; a failure stays the reply's `error`. Automation
  runs keep this on the run's own status instead. Office viewers receive the
  ending with the member's serialized transcript (`ending`, the only metadata
  that crosses), and accept only the values they know. Known limit: when a
  large transcript is read a page at a time and a person's addition lies
  between a reply and its `reply_ending` line exactly at the page boundary,
  the earlier page shows that reply without its ending.
- **Pushes.** A `push` line (§2.14a) reads as an assistant message with
  `source: 'push'`, `metadata.pushVia`, and the sender when it is not the chat's
  own digital human (`pushedByAppId` / `pushedByName`). Its writer never puts one among a
  turn's lines, so like a user event it ends any turn left open before it (one
  cut off without its end), and messages stay in the order of their lines.
- **Surface**: `app:chat-transcript` / `app:chat-message-thoughts` (IPC, contract in
  `shared/rpc/contracts/app.contract.ts`) and
  `GET /api/apps/:appId/chat/transcript`, `GET /api/apps/:appId/chat/messages/:messageId/thoughts`
  (HTTP, same `resolveAppChatTarget` trust boundary as the other chat routes).
  Address authorization is independent of permission to start more work:
  `resolveAppChatSendTarget` additionally refuses new sends/injections to legacy
  teams awaiting repair and read-only source collaborations, including unsealed
  source tasks retained by a repaired team. History, state and
  stopping an existing turn remain accessible through the address-only check.
  `app:chat-messages` keeps its full-array contract. Main-side loaders:
  `loadChatTranscriptForConversation`, `loadChatMessageThoughts`.
- **Jumping to a message.** `through: <messageId>` returns the newest page widened
  back to that message (plus a few above it, capped at 2000 messages), so a search
  hit older than the newest page can be revealed without walking cursors.
- **Global search** (`services/search.service.ts`) reads space conversations from
  their files (never `{id}.thoughts.json`; the query is matched literally) and
  digital-human sessions through the registered conversation sources — default and
  local sessions only, the same directory cross-conversation reads use — so a result
  carries the session key and the stable message id it navigates to. Transcripts
  are searched one at a time with a yield between them; a digital-human session
  costs one parse of its JSONL unless the parse cache still holds it.
- **What is shared, and what is not.** Only the message format and the paging
  rules (`pageTranscript`, `through`, the list-view projection) are shared. There is
  no unified reader: space conversations are still read whole through
  `conversation.service` (`getConversation` / `getMessageThoughts`), digital-human
  sessions through `session-store` as above.

### 2.19 Chat Browser Contexts (Resident vs Per-Turn, Live View)

**Decision**: each chat's AI browser context lives in `app-chat-browser.ts`, not
in a map inside `app-chat.ts`, and who is chatting decides both who can watch
its pages and how long they live:

| Session | Live view | Page lifetime |
|---|---|---|
| default (`app-chat:{appId}`) and local (`…:local:direct:{uuid}`) | **yes** — pages in the main window, announced under the chat's key | **resident** — survive the turn, so the next message continues on the same page and the user can open the live view between turns |
| IM, HTTP, team | **no** — pages in the hidden host, nothing announced, like an automation run | **per-turn** — closed in `runAppChatTurn`'s `finally`; they can be minted without limit |

**The context outlives its pages: it lives with the engine session.** A chat's
V2 session (one engine process, reused between messages for up to 30 minutes)
is built with an `ai-browser` tool server that closes over the `BrowserContext`
of the turn that built it, and every later turn on that session reaches that
same object — the `mcpServers` a reusing turn assembles are never applied.
So `runAppChatTurn` binds the context to the session it acquired
(`bindChatBrowserSession`, right after `acquireV2Session`), the turn's end
only closes pages (`ctx.closePages()`, which keeps the context usable), and the
context is disposed (`ctx.destroy()`, after which every call fails with
"Browser context was released") only when that session is retired — any
`cleanupSession` reason: idle timeout, rebuild, config change, process death —
unless a turn is in flight (it re-binds or ends it) or a native chat still
holds pages (left for the user, as after any session restart; the next session
is built around the same context). A per-turn context no session took — the
turn was refused while being set up, or its session was retired under it — is
disposed when that turn ends, since nothing can reach it; one whose turn never
reported back is reclaimed by the sweep. Before this, a per-turn context was
destroyed with its turn: the
second message within 30 minutes of an IM chat found the session's tools bound
to a dead context and every browser call failed until the session idled out —
which a chat answering every few minutes never let happen (IM patrol chat, 2026-10-16).

**A reset under a message on its way closes the session that message acquires.**
The three resets (clear — the IM clear command included —, manual "Restart
agent", a team session closed) stop a starting message
(`abortAppChatTurn(id, 'internal')` marks its start `reset`), close the chat's
session and destroy its browser context. The message's turn does not stop at
once: it may be inside `acquireV2Session`, a cold engine start of seconds to a
minute, and `closeV2Session` cannot reach a session still being created. The
session it then holds was built on what the reset removed — its browser tools
close over the destroyed context, its consumer keeps the dropped sink (a reused
session never takes a new one) — and, left registered, the next message would
reuse it: the browser failing with "Browser context was released", replies
published nowhere, until the session idled out. So at the turn's stopped exits
(`endStoppedOnTheWay`) a turn whose start was `reset` closes the session it
still holds (`sessionLease.close()`); a session the reset itself closed is no
longer current there, and a person's stop sets no `reset`, so its warm session
stays. The one cost falls in the race: the next message pays a cold start —
what every message after a reset pays.

Only a native chat's context is created with
`createScopedBrowserContext({ liveView: { conversationId, spaceId } })`, which is
what makes `services/ai-browser` host its pages in the main window and announce
them under that conversation (see that module's DESIGN, "Context Model"). The
renderer's "view live feed" button and tray rows for a digital-human chat depend
on this and on nothing else here. IM, HTTP and team turns mostly run while
nobody is at the computer, when the main window has been seen to fail every new
page; their surfaces never offered a live view anyway. A native chat woken then
(a reminder, a patrol) is covered by `services/ai-browser`: a page the main
window cannot attach in time opens in the hidden host, unwatchable, rather than
failing the step.

**Resident is bounded**, because every page is a Chromium renderer and local
sessions are unbounded (`MAX_RESIDENT_BROWSER_CONTEXTS`, `RESIDENT_BROWSER_IDLE_MS`):
- pages idle for 30 minutes are closed; cookies live in the shared
  `persist:browser` session, so only tabs and scroll state are lost;
- at most 6 chats may hold pages; a new one closes the pages of the least
  recently used idle one;
- never mid-turn (asked of `isAppChatConversationGenerating`) nor while a turn is
  starting — acquired and not yet ended, trusted for `TURN_TRUST_MS` (5 minutes)
  so a slow engine start is covered, after which only the live-turn answer
  counts, so a turn that died before reporting back cannot pin pages — and
  never while the user is watching one of its tabs (`ctx.hasRevealedView()`);
  over the cap rather than kill a live turn.
- a per-turn chat idle past `TURN_TRUST_MS` has its pages closed by the same
  sweep (its turn never reported back); its context stays for its session.
- the sweep's closes, like a turn's end, close pages only when a session holds
  the context (`closePagesOrDispose`) and dispose a context no session bound;
  the cap only ever closes pages (`evictOverCap` → `closePages`) — an unbound
  context it empties is disposed by the idle sweep.

**Teardown paths** (each one goes through `destroyChatBrowserContext`, which logs
the reason and closes the pages; a native chat's page destruction announces
`view-gone`, a per-turn chat's says nothing):
its session retired (`bindChatBrowserSession`, above), session cleared/deleted
(`clearSessionByConversationId`), team session closed, manual "Restart agent"
(`restartAppChat` with `interruptActive`; automatic config-change restarts
deliberately leave a native chat's pages), app uninstalled (`onAppUninstalled`
in `service.ts`), runtime shutdown, the AI-browser permission revoked (next
turn), and the sweep's `app-removed` check — deleting a space hard-deletes its
apps without an uninstall event, so a context of an app that no longer exists
is noticed on the next sweep (≤ 60 s) instead of being leaked.

Logging: one line per create/destroy and per page close (`reason`, view
count) and a state line every 5 minutes while any context exists
(`[AppChatBrowser] State: contexts=…`).

### 2.20 Digital-Human Chats as Cross-Conversation Sources

`conversation_read` / `conversation_send` (`services/conversation-interop`)
address every conversation of a space through registered *sources*. The space's
own conversations are built in; this module registers the digital-human source
(`conversation-source.ts`) from `bootstrap/extended.ts`, right after
`initAppRuntime` — the interop module declares the slot and never imports this
tier (the same downward-registration shape as `app-bridge`). The source reads the
app manager and session registry lazily, so registration order against
`initConversationInterop` does not matter.

**What is exposed.** Only the sessions the desktop user holds with a digital
human: the default session (once it holds a conversation) and the local sessions
of the digital humans installed in the caller's space. IM, HTTP and team sessions
are neither listed, resolvable, readable nor deliverable to — `getMeta` returns
null for their keys, so even a guessed id or hashed handle finds nothing.
Uninstalled digital humans and `enableDigitalHumans: false` expose nothing.
Titles: the default session is the digital human's name, a local one
`Name: <custom name | first message | New chat>`. Counts come from the session
registry, which counts inbound turns, not stored messages.

**References.** `[#Title](conv:<8hex>)`: a space conversation keeps its uuid
prefix, a digital-human chat carries the first 8 hex of SHA-1 of its
conversation key (`shared/conversation-reference.ts`, a pure implementation so
the composer and the resolver derive the same handle). Collisions go through the
resolver's ambiguity answer with full ids; existing references stay valid.

**Reading.** `readTranscript` maps the session's parsed messages
(`loadChatMessagesForConversation`, served from the parse cache while the file is
unchanged) to clean lines in one pass, carrying no thoughts; interop applies its
own paging and 8000 character budget on top, identical for every source. The
parse of the file is the real cost and a tail read would pay it too, so the
source contract stays "the whole clean transcript" rather than growing a window.

**Delivering.** `dispatch` runs an ordinary `sendAppChatMessage` for the target's
conversation key, so the turn is assembled exactly like one the user typed. Two
things differ: the model reads the framed text (`message`), while
`AppChatRequest.recorded` makes the sink write the sender's own words with
`_source: 'cross-conversation'` and the provenance metadata; and dispatch
resolves when the engine *accepts* the message (`onMessageAccepted`), not when
the turn ends — a failure before that rejects (the sender sees `unreachable`), a
failure after it is only logged. Exclusivity is interop's turn gate, keyed by the
conversation key; `isBusy` is `isAppChatConversationGenerating` (it already
includes a queued round). The turn-end signal is the public
`agent:complete` / `agent:error` stream filtered to app-chat keys, and
`hasLiveSession` is `v2Sessions.has || hasActiveAppChatRound`, which is what lets
interop tell a still-starting turn from a leaked reservation.

**Sender side.** The rate-limit notice interop leaves in the *sender's*
conversation goes through `writeNotice`: a `_source: 'cross-conversation-notice'`
line appended through the sender's live sink (skipped with a warning when none is
open). A scheduled run acts under its own sender key (`app-run:{appId}:{runId}`,
`run-conversation-source.ts`), never the default chat: what it sends is a
one-way notice, a reply to it is refused, and only a `waitForReply` it is blocked
in gets an answer back.

**Collaboration switch on the target side.** The source reads
`isConversationCollabEnabled` on every call and marks a switched-off digital
human's chats `unavailable`; it does not hide them. The directory's admission
(`services/conversation-interop/admission.ts`) is what keeps other conversations'
AI from listing, reading or delivering to them — including a delivery queued
before the switch went off — and tells a caller naming one why. The user's own
features, global search included, still see them. The composer still shows its
chats in the # picker, greyed and labelled, not selectable.

**Who gets the tools** (`conversation-collab.ts`, one decision for `app-chat.ts`
and `execute.ts`): the owner's per-digital-human switch
`conversation-collab` (`isConversationCollabEnabled`, **off by default**, one
switch for read and send, settings → Capabilities), AND the caller is the owner
(an IM guest or a teammate's borrowed turn never gets them, switch or not — the
capability-policy tables do not list `halo-conversations`, so an applied policy
strips it too, and this gate holds where none is applied), AND the turn is not in
a team channel, AND the session is the digital human's default or a local one
(an owner's IM or HTTP session is not in the conversation directory, so replies to
it could not route back), AND the global `enableConversationInterop` master switch is not
off (`enableConversationSend: false` narrows to read-only). The tools load the
interop module on first use, so the turns that never mount them do not pay for
the engine session layer at load. Toggling the switch changes the session's
server set, which its inputs fingerprint already covers, so it takes effect on
the next message. `entry-capability-matrix.test.ts` pins every row.

### 2.21 An Author's Upgrade Reaches the Running Digital Human Here

An author's new version is merged over the user's edits by the manager
(`apps/manager/DESIGN.md` §2.13). Every upgrade path — the store's automatic
and manual updates, the bundled loader — ends in `upgradeSpec`, and the runtime
subscribes to its `onAppSpecUpgraded`, so an upgrade's effect on the running
digital human is decided once:

- **Reschedule**: `syncAppSubscriptions`. The paths themselves do not.
- **Note**: when fields kept the user's version, a `milestone` entry carrying
  `content.upgrade` (the outcome) and `source.kind: 'upgrade'`. It belongs to no
  run (sentinel run id `upgrade`, like chat reports), so run pruning never
  removes it; the app's deletion does. The renderer draws it from
  `content.upgrade` in the user's language; `summary` is an English fallback.
  The wording says the fields differ from the author's new version, never that
  the user changed them, since an upgrade with no earlier original cannot know.
- **Switching back**: `adoptAuthorVersion(appId, entryId, fields)` (IPC
  `app:adopt-author-version`, HTTP `POST /api/apps/:appId/activity/:entryId/adopt-author-version`)
  switches only fields the note kept, through the manager; reschedules when the
  run times switched; records them as `content.upgrade.adopted`; and publishes
  the note again. Both transports are user-only: whether an upgrade overrides
  the user's own edit is the user's call.

### 2.22 A Stop Reaches the Engine; What a Long Run Held Up Is Shown

A run has no time limit and no idle detection, and nothing reruns it: a long run
is left to run until it ends or the user stops it. Pause keeps its meaning
(§2.7) — it stops scheduling, not the run in progress.

- **Stop**: every stop from outside a run — "Stop this execution" (`stopRun`),
  closing the task (`closeRun`), removing the person (`abortApp`), quitting
  (`abortAll`) — aborts the execution's controller. The stream loop sees an
  abort only when the engine's next message arrives, so `execute.ts` also hands
  it to `engine-stop.ts`, which stops the engine the way a chat's Stop does: the
  turn is interrupted, and the session is closed (through its lease when it has
  one, and only once) when the run is still going 3 s later or the engine cannot
  interrupt. Closing ends the stream, so a run whose engine went silent (a hung
  tool, MCP server or model request) still ends within about 10 s. A run stopped
  while its engine was starting sends no turn at all. An external stop ends the
  run as `error` regardless of earlier reports. Waiting for an unanswered
  decision is a separate state (§2.11).
- **Schedule after a stop**: the scheduler handler reports a stopped or closed
  run as `noop`, so the scheduler neither backs off the next time nor counts the
  stop toward disabling the job. The runtime's own consecutive-error count
  already ignores such runs.
- **Skipped times**: one execution per person (§2.6) means scheduled times that
  come due while it is queued or running are skipped (`admitAutomaticRun`; the
  job that started the run is not even dispatched meanwhile), which leaves no
  trace. When the execution ends, `noteSkippedSchedules` counts them from the
  schedules (`scheduler.countDueTimes` over the activation's jobs since the
  person became busy) and adds the count to the run's latest entry as
  `content.skippedSchedules` — one line on the timeline, not an entry per time.
  A job removed mid-run (pause) contributes nothing.
- **While it runs**: `AutomationAppState.runningAtMs` is the execution's own
  start, kept in memory by run id, because a continued run keeps its first start
  in the database. The activity thread shows it with the running time.

### 2.23 Run Transcripts Are Kept for a Person's Newest 200 Runs

Every run writes the transcript "View process" reads
(`{spacePath}/.halo/apps/{appId}/runs/{runId}.jsonl`), and the engine stores its
own session so the run can be continued. Neither was ever deleted, so a person
running every few minutes piled up a gigabyte within weeks, mostly younger than
any age limit would reach. `run-retention.ts` keeps both for the newest 200 runs
of each person:

- **When**: at the end of each of the person's executions, after the skipped
  count (§2.22), at most 50 runs per pass, so a backlog drains over the next
  runs instead of in one pause. Nothing scans at startup; there is no setting.
- **Which**: `listRunsPastTranscriptRetention` — runs past the newest 200 that
  still have a transcript, through the partial index
  `idx_runs_transcript_kept`, so a pass reads about 200 rows however long the
  history. Skipped runs never had a transcript and do not count. Never a run
  still going, waiting on a question or holding a queued, running or failed
  continuation (the same protections as `pruneOldData`).
- **What**: the run's own transcript and line index, by exact run id
  (`deleteRunTranscript`) — never a pattern, since the same folder holds the
  person's chat transcripts — in the space its environment names, or the
  person's current space for a run older than environments. Then, best effort,
  the engine's stored session through `services/agent`'s `deleteStoredSession`
  (the default engine's; the engine that ran it is not recorded, and the other
  engines' sessions are not covered — see that module).
- **After**: `markTranscriptCleared` sets `transcript_cleared_at`, drops the
  run's session id and the `resumeAvailable` of its failure entries. The
  timeline keeps its entries (the one-year `pruneOldData` still removes them).
  Reading the process answers `RunProcessClearedError` (code
  `RUN_PROCESS_CLEARED` over IPC and HTTP), and `continueFailedRun` and
  `injectIntoRun` refuse the run: nothing is left to continue it from.

### 2.24 A Run Short of a Declared Connection Does Not Start

An independent run hands the model only the declared connections (`requires.mcps`)
that are running in its space. One that is not installed, turned off, waiting
for sign-in or failing used to be skipped with a log line, so the run started
without tools it was built around and failed with no visible reason.
`executeRun` — the one entry of scheduled, manual, event and continued runs —
now checks `missingConnections` after the environment checks and before
credentials or a session exist, so nothing reaches a model. A gap throws
`MissingConnectionsError`, which ends the run like any failure: `error`, counted
toward the consecutive-failure pause, and a `run_error` entry carrying
`content.missingConnections` (`{ id, name, state }`) that the timeline renders in
the user's language with the way to Tools & Resources. A dependency the owner
switched off for this person is a choice, not a gap; built-in capability ids are
not installable connections. Chat keeps inheriting its workspace's connections.

### 2.25 A Run Shows the Tokens It Used

`tokens_used` on a run is each turn's `input + output`, without cache reads and
writes — on cached runs a fraction of what the model processed, which is what a
usage quota usually counts. The run's execution keeps one ledger: every turn's
`result` frame (its `cumulative_usage ?? usage`), plus a collaborator's own turn
from the same `resultUsage` a member's `agent:complete` carries — never the
per-call context gauge. `executeRun` reports the ledger as
`AppRunResult.tokenUsage`, and the runtime adds it to the run's latest entry as
`content.tokenUsage` (§2.22's moment). This is an entry summary, not a run total:
continuations can leave their usage on different entries. The process view reads
`run:<runId>` from the local usage ledger across all executions. Neither a page
of entries nor an entry summary can establish that total. `tokens_used` keeps
its meaning for analytics and memory summaries.

This run-card summary is not another billable event. The usage ledger observes
individual local executions and their own requests. `app-input-profile.ts` keeps
optional input ranges local through mailbox joins and IM framing, and passes
only the ranges for the dispatched text through the engine's submission contract.
They are not transcript metadata. In `usage-identity.ts`, `usageApp` and
`runUsageName` mark names local-only unless `verifiedAppName` confirms the
current identity and exact label from a host-attested catalog installation or
an explicit owner rename. Chat, periodic checks and reminders share the same
rule for temporary participants, inherited labels and older records without
provenance. Export and telemetry still apply their own permissions.

### 2.26 Working-Days-Only Schedules Are Decided at the Due Time

A schedule subscription with `workday_calendar: true` runs only on mainland China
working days, holidays and make-up workdays included. The scheduler keeps
firing on the schedule's own times — written for every day, since a `1-5` cron
never fires on a make-up Saturday — and the `onJobDue('app')` handler asks
`services/workday-calendar` about today before admission:

- `workday` → admitted as usual;
- `day_off` → `'skipped'`: no run row, no entry, no model;
- `not_covered` (the calendar has not published the year, could never be
  downloaded, or the build provides none) → `'skipped'` too, never read as a
  workday, and once per person per day a `run_skipped` entry with
  `content.workdayCalendarGap` that the timeline renders in the user's
  language, so a silent month of skipped runs cannot happen.

A year counts as published only once it has marked days between February and
November: January and December can hold just the edges of a neighbouring New
Year holiday, and reading such a year as covered would run through its Spring
Festival. A failing calendar check reads as `not_covered`, never as a failing
schedule, and a person who would not be admitted anyway gets no calendar note.

The calendar is downloaded when such a person is activated or its schedule
synced, then at most daily, each request bounded to 30 s; only a machine that
has never had it waits for the first download (bounded) at a due time. Team
periodic checks do not take the option.

### 2.27 A Reminder Set in a Conversation Returns to It

"Remind me in an hour" used to have one tool to land on — creating a resident
digital human. Every non-team chat turn (default, local, IM and HTTP sessions)
now mounts `halo-reminders`, bound to its conversation: `set_reminder` (once by
`after_minutes` / local `at`, repeating by `every` / `cron`), and
`list_reminders` / `cancel_reminder` scoped to that conversation, so a group
never sees the owner's private reminders. `create_automation_app` says not to
create a digital human for a reminder.

- **The scheduler job is the reminder.** Kind `app_reminder`; its metadata
  carries the app, conversation, text and who asked — the sender of the turn it
  was set in, even if someone else has written in the chat since. No table of its own: the
  scheduler's restart recovery brings reminders back and a one-off is disabled
  once due. At the next start the sweep drops fired one-offs and reminders
  whose digital human or conversation is gone (the session registry is asked;
  the default chat always exists) — never inside their own handler, since the
  run log follows it. Bounds: 20 per conversation, 100 per digital human,
  repeats at least 5 minutes apart, at most a year ahead.
- **Delivery** (`reminders/delivery.ts`) starts a turn of the same
  conversation through the shared mailbox. Matching authority joins ongoing work;
  a different authority waits for a separate turn. Repeated due times use the
  reminder id as their coalescing key, so only the latest waiting notice remains.
  Before delivery, the reminder is checked to still be set and its destination
  and sender standing are resolved again. The text says it is the digital
  human's own reminder, who asked, when it was set and due, and whether it is
  late. An IM chat gets the framing and file sending dispatch-inbound gives it,
  the asker's `<msg-sender>` in a group (and as the subject of any push), the
  asker's standing re-resolved under the channel's current settings
  (`im-sender-standing.ts`), and the reply pushed to the chat. A turn that
  fails is told to the chat as a failed turn of its own is (`imErrorReply`,
  §2.12a); nobody waits on it, so a push the chat does not take is logged, not
  retried. A chat where the channel would refuse a message now — outside its
  reply scope, or a group while permission control has no owner bound — gets
  no turn: the same rules dispatch-inbound applies (`instanceTakesChat`). As
  when its channel is not running, that coming-due is skipped: a one-off is not
  delivered, a repeating one tries again when next due. A one-off still waiting
  when Halo quits is not delivered: the scheduler disabled it when it came due.
- **Guests do not get it.** The server is not in the capability toggle table,
  and the guest filter keeps no server an owner was never offered a switch for:
  a guest may only query, and every reminder is a future turn someone pays for.
- **It belongs to the conversation**: it goes with a removed or evicted chat
  (the session registry cascades, as for pending relays) or an uninstalled digital human,
  and is not stopped by "Pause automatic tasks" — the paused digital human
  still answers its chats, and a reminder it promised must not fall silent.
  Its page lists every reminder (Trigger group) with a cancel. Conversation list
  rows request only counts (`app:reminder-counts`, `POST /api/apps/reminder-counts`)
  in batches of visible digital humans. Rows share their digital human’s nonzero
  conversation counts until a session update or cancellation refreshes them.
  Only the open chat or settings reads bodies.
- **Stopping or clearing a chat leaves its reminders.** `/stop` stops the turn
  that is running, not a reminder: one that came due and was waiting for the
  chat starts its turn as soon as the stopped turn has wound down — it is due,
  and nobody cancelled it. When only due reminders open a native chat turn after
  a stop, they may delegate under a fresh request. The old request stays cancelled.
  Joining a live turn or a batch with other inputs never renews work this way.
  `/clear` and "Clear all conversations" empty the
  chat's history and keep its reminders (cancelled on the page, or by asking in
  the chat). The clear holds the chat from its abort to its last step, so one
  that was waiting, like one coming due later, starts in the fresh
  conversation once the clear is complete, its text saying on its own what it
  is about.

### 2.28 Pinned Environments Follow a Space's Working Directory

Pinned environments keep a session or run in the space it began in, but the
space's folder itself can be changed (its folder was moved or deleted). When it
is, `repointSpaceEnvironments` rewrites `workDir` in every environment pinned
in that space — chat sessions, team seats and runs that can be continued — so
they follow the space instead of failing on the old folder; `spacePath` and
`memoryDir` are Halo's and stay. The orchestration (stored sessions first,
then the record, the pins, resident sessions and the file panel) is
`controllers/space.controller.ts`; see ARCHITECTURE "Space Path Architecture".

A pinned folder that is gone fails `validateExecutionEnvironment` with
`WorkingDirectoryUnavailableError`, which carries the folder and space in its
fields (and the log) but not in its message — the message also reaches a team
lead's report and a run's memory summary. A chat reports it as
`errorType: 'working_dir_unavailable'` so the person can change the folder
there; an IM chat is told only that the folder needs its owner in Halo. Missing
history or memory keeps its plain error.

Whatever is written to the old folder after its sessions are copied would be
missing from the next resume in the new folder, so the change only goes
through if nothing could have written there:
- refused while anything in the space runs — a chat turn, a run, background
  work (services/agent `isSpaceBusy`);
- refused if any session of the space was asked for while the sessions were
  copied (`countSessionAcquisitions` read before and after), even by a turn
  that has finished again; every turn, run and warm-up asks first. The owner
  tries again; nobody who wrote meanwhile is turned away;
- from that check to the last step nothing awaits, and afterwards a turn that
  read the old folder but had not yet asked for its session is refused when it
  does (`WorkingDirectoryChangedError`, "send it again"). A scheduled run
  refused this way counts as a failed run; it takes a run that read the folder
  in the instant of the change.

---

### 2.29 Messages Addressed to Ongoing Work

`platform/turn-gate` owns the decision to join a live turn or start a separate one.
Each delivery carries an opaque authority identity. The running chat reads its
identity from the sink's assembled turn context, never from the IM registry's
latest sender. Owner input, a teammate's delegated work, external team work, and
guest policies are distinct; unknown authority cannot join anything. Only a change
to who may do what (app permissions, space-memory access, IM owners or guest
policy, a teammate's delegated policy) makes the live context unavailable for
additions; a model, reasoning-effort or notification edit does not. One turn
delivers one reply to its chat, however many queued or live messages it answered;
every message it answered learns that reply (`onResult`), while only one caller
delivers it (`onReply`).

**Stops.** Every stop caller states who stopped (`abortAppChatTurn(id, reason)`).
A person (`'user'`: the Stop button, `/stop`, an IM session stop, stopping a team
member here or from another machine, a run's Stop or Close) stops everything:
- the person's own words not yet read are void — never executed, kept in the
  record with `inputOutcome: 'stopped'` (an `input_outcome` line naming the
  trigger's `_inputId`) and announced on `agent:input-stopped`. That covers
  additions the engine withdrew, messages still waiting in a mailbox, and a
  message stopped on its way to the engine;
- what others sent and the AI had not read (teammates, reminders, other
  conversations, events, guests, other machines) is taken back into its mailbox
  (`turn-gate.park` / `putBack`), with records written once (`inputRecorded`).
  Receiver-local `recordedInputIds` travel with those queued inputs and are
  excluded by exact identity from an engine-handoff snapshot before they are
  delivered again. The persistent transcript is unchanged; identical text in
  another record remains history. These identities never cross the federation
  wire and cannot be supplied through the public chat HTTP/IPC request.
  The queued message waits: it neither joins the stopping turn nor starts one, and is released
  when the conversation's next turn starts or something arrives after the stop.
  A caller awaiting its answer is settled at once with an empty one (the sink
  handle's `cancel`), because the stopped turn's reply answered a different
  message; a team decision it carried is settled by the turn that reads it.
  A message stopped on its way to the engine is handed to its sender through
  `AppChatRequest.onHeldBack` (with the records written so far); chat delivery,
  IM dispatch and the team session layer each void their person's words and
  put the rest back, and no turn-end report is made for a turn that never ran.
An engine-handoff reader also excludes receiver-local inputs still held in any
mailbox for that conversation. An owner's new turn can switch engines before a
guest's held message is delivered separately or injected into the new turn; that
message must not arrive first through historical context. `app-chat` owns the
aggregation: it passes a lazy reader to `engine-selection`, which reads existing
chat, IM, team and cross-conversation queues only when building a handoff. Queue
owners project stable IDs from their current jobs; consumed or discarded jobs
stop contributing immediately. No pending-ID mirror or extra persistent state is
maintained, and healthy native resume does not inspect history or these queues.

The system (`'internal'`: an escalation cut, clear, restart, closing a task,
shutdown) keeps the earlier behavior: unread input runs after the stop, and a
clear still keeps waiting reminders and teammates' messages. A system stop of a
message still on its way also marks its start `reset` (whoever stopped it
first): the conversation's session, browser context and sink were replaced
under it, so the turn closes the session it acquired instead of leaving it for
the next message (§2.19).

`app-chat-delivery` handles direct API and UI messages. IM supplements, team mail
and cross-conversation sources use the same gate contract with their own original
records and transport callbacks. A live addition creates no native round slot:
callers awaiting its answer observe the consuming turn, including an immediate
native continuation when the previous final response was already underway. The
original round and its appended observers never shift a later user's reply into
the wrong request. An engine-owned continuation remains busy until its accepted
input is consumed; retirement and shutdown release pending callers explicitly.

Message preparation remains tied to the running envelope. The sink retains a
synchronous preparer using the turn's actual model capabilities and work directory.
Non-vision images use the same image-to-file fallback as an ordinary message.
Restricted live input is inert command text. Input needing new restricted file
grants waits for fresh session assembly instead of extending the old permission
set. Original messages keep their own transcript rows and provenance even when
the model receives one ordered batch. When input profiling is enabled, IM
assembly records UTF-16 ranges as it joins the text: sender tags and channel
framing belong to the channel, bodies to the sender, file listings to
attachments and separate relay notes to collaboration. Both live delivery and
queued redispatch carry those ranges locally, never in the displayed transcript
or incoming message. The SDK may retain their categories and offsets in its
private journal when recording is enabled. Team input uses each rendered delivery, including redeliveries
omitted from the transcript write. Checks, run starts, ending reports and mixed
decision context keep distinct sources. The mailbox never infers the batch's
source from its first record or the permission identity. Missing ranges for a
mixed batch stay coarse.

File and event automation arrivals use owner-authority mailboxes and join the
active run. Startup arrivals flush after its initial SDK send. Scheduled ticks
and manual restarts retain their existing admission rules. A decision answer
joins only its original live run and settles with that execution; a different
active run leaves its durable continuation pending. A run-detail follow-up joins
its run while that run is live; once the run has ended, a follow-up sent while the
app is busy is refused with the busy error, and otherwise resumes that same run.
Headless consumption drains accepted engine continuations before closing live
input and finalizing storage.

Only pending notices can be replaced by a coalescing key. Input already accepted
by a native engine cannot be retracted; a later notice remains an ordered update.
No periodic polling or per-token logging is added to make delivery work. Existing
readiness/completion events drive the mailboxes, with bounded recovery timers for
missed lifecycle notifications.

### Adding to a turn that serves someone else, and withdrawing it

`injectIntoAppChatWhenLive` answers `delivered`, `no_turn`, `stopped`, `refused` or
`after_turn`. `after_turn` means the running turn serves another person (a
colleague's or a guest's request, `appChatTurnServesOther`): the owner's words are
never folded into it, so the caller sends them as the owner's next message, queued
behind that turn, and the renderer says so (`WaitingAfterTurn`). Such a queued
message can be taken back while it still waits: `app:chat-withdraw` /
`POST /api/apps/:appId/chat/withdraw` asks `app-chat-delivery.withdraw`, which drops
it from the buffer if it has not been dispatched and answers `false` once it has.
Withdrawal uses the host-assigned correlation ID (text only for legacy clients).
For a queued send with `trackInput`, `app:chat-receipt` returns just that ID,
conversation and status to the desktop or authenticated web clients. A record or
live acceptance settles it independently of the reply; only failure before both
allows restoring the input. The renderer subscribes before submission, retaining
unsent inputs across member changes until recovery without replacing newer drafts.
Remote clients reconnecting with unresolved sends query `POST /api/apps/chat/receipts`
by conversation and host-issued correlation ID after WebSocket authentication.
Only the last 1,024 remote outcomes are available for up to 15 minutes in memory;
no input content is retained there. While a tracked Web input is in flight, its
ID and conversation distinguish pending work from an expired outcome. A missing
receipt alone never settles an input. When withdrawal also finds neither a queued
nor an in-flight input and no record confirms it, the person can restore the
unconfirmed input into an empty composer. This never resends it. A late receipt
or matching record still settles the item until it is restored.
An accepted live addition marks the run's first human participation through the
same epoch publication as a normal send, without reopening work or starting a turn.
A refusal while the owner's own turn is live
(`refused`) hands the draft back to the composer rather than starting a new turn;
this differs from a space conversation, whose late refusal starts the next turn.

## 3. SQLite Schema

```sql
-- Each App execution run
CREATE TABLE automation_runs (
  run_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  trigger_type TEXT NOT NULL,
  trigger_data_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  tokens_used INTEGER,
  error_message TEXT,
  -- later migrations: session_id, environment_json, stopped_at, transcript_cleared_at
  FOREIGN KEY (app_id) REFERENCES installed_apps(id) ON DELETE CASCADE
);
CREATE INDEX idx_runs_app ON automation_runs(app_id, started_at DESC);
-- Runs that still have their process transcript (§2.23)
CREATE INDEX idx_runs_transcript_kept ON automation_runs(app_id, started_at DESC)
  WHERE transcript_cleared_at IS NULL AND status != 'skipped';

-- Activity Thread entries (user-facing)
CREATE TABLE activity_entries (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  ts INTEGER NOT NULL,
  session_key TEXT,
  content_json TEXT NOT NULL,
  user_response_json TEXT,
  FOREIGN KEY (app_id) REFERENCES runtime_execution_actors(id) ON DELETE CASCADE
);
CREATE INDEX idx_entries_app ON activity_entries(app_id, ts DESC);
```

---

## 4. File Structure

```
src/main/apps/runtime/
  DESIGN.md                  -- This file
  types.ts                   -- AppRuntimeService, AppRunResult, AutomationAppState, ActivityEntry
  errors.ts                  -- Runtime-specific error types
  migrations.ts              -- Schema for automation_runs + activity_entries
  store.ts                   -- ActivityStore (CRUD for runs and entries)
  app-state.ts               -- persisted AppStatus + live execution facts -> AutomationAppState (status, blocked, automaticEnabled). Shared by getAppState and the directory page; two copies of this ladder is how they came to disagree
  people-directory.ts        -- bounded directory page projection
  prompt.ts                  -- buildAppSystemPrompt() for automation (headless) sessions
  report-tool.ts             -- report_to_user SDK MCP tool
  im-escalation.ts           -- Private owner questions, originating-group notices and relay records (§2.3)
  relay-actions.ts           -- Owner-only action instructions and injected, state-bound HTTP grant access (§2.14)
  escalation-cut.ts          -- when a turn that asked the user may be ended (§2.3); applied by execute.ts and app-chat-sink.ts
  notify-tool.ts             -- halo-notify SDK MCP tool (notify_channel + notify_bot)
  notify-availability.ts     -- resolveNotifyAvailability() — single source of truth for whether notify tools are actually loaded (mirrors notify-tool injection rules; consumed by chat + automation prompts)
  mail-accounts.ts           -- The mailboxes the email tools may use: the person's own settings and the mailbox an organization sign-in brings (owner turns only), whether the calendar tools come along, and the client-password actions of the settings screen (exported from index.ts for IPC). The sign-in's password is tried one connection at a time until its server accepts it
  space-toolsets.ts          -- Registers email as a space-chat toolset with the agent's toolset broker, offered only in a build whose organization sign-in brings a mailbox, so the broker keeps depending downward
  concurrency.ts              -- Counting semaphore
  execute.ts                 -- executeRun() core logic for automation runs
  engine-stop.ts             -- makes a stop reach a run's engine: interrupt, then close after a grace period (§2.22)
  run-retention.ts           -- keeps run transcripts and engine sessions for a person's newest 200 runs (§2.23)
  service.ts                 -- AppRuntimeService implementation
  index.ts                   -- initAppRuntime(), shutdownAppRuntime(), re-exports

  -- Interactive chat with an App (separate from automation runs):
  app-chat.ts                -- sendAppChatMessage() and chat session lifecycle
  app-chat-sink.ts           -- TurnSink for chat: run JSONL + round/autonomous delivery (§2.12a); the record's one writer, announcing accepted inputs and pushes at arrival (§2.14a)
  turn-ending.ts             -- A turn that stopped short (step limit, cut off, failed request): how it is recognized and the note an IM chat gets (§2.12a)
  im-error-reply.ts          -- What an IM chat is told when its turn failed: no path or program of this computer goes out (§2.12a)
  turn-skills.ts             -- Which skills a borrowed turn may load, what a granted skill may not bring with it, and why its message never runs as a command ("Skills on a borrowed turn")
  app-chat-browser.ts        -- The AI browser context each chat drives: resident for native chats, per-turn for IM/HTTP/team, idle/cap reaping, teardown by reason (§2.19)
  conversation-source.ts     -- The digital-human `ConversationSource` registered with services/conversation-interop (default + local sessions only; §2.20)
  run-conversation-source.ts -- A scheduled run's one-way sender identity for cross-conversation messages (§2.20)
  local-time.ts              -- Local time as `YYYY-MM-DD HH:mm` for times written into text the model and the person read (run titles, reminders)
  conversation-collab.ts     -- Who gets `halo-conversations` (owner's `conversation-collab` switch, owner-only, no team channel, global master switch) and the lazy server factory shared by app-chat.ts and execute.ts (§2.20)
  app-chat-delivery.ts       -- Permission-aware admission and grouped direct-message delivery (§2.29)
  pending-relay-delivery.ts  -- Offers durable relay context to compatible ongoing work (§2.14)
  app-chat-live-turn.ts      -- The turn a chat is running RIGHT NOW: whether there is one (`isAppChatConversationGenerating` — the only truthful busy probe, counting a message still on its way to the engine (`beginAppChatTurnStart`, §2.12a) as well as a queued round and a live turn; app chat never writes the engine's legacy `activeSessions` map) and how to add a message to it (`injectIntoAppChat` for the team bus; `injectIntoAppChatWhenLive`, which waits for a starting turn to begin and answers delivered / no_turn / stopped, for the user adding to their own turn through `app:chat-inject` / `POST /chat/inject` — that path passes `{ source: 'injection' }`, which the transcript reader shows as an annotation on the reply), plus the change announcements everything waiting on a conversation is woken by (`onAppChatConversationChange`, §2.12a). Its own leaf module because the team layer asks both synchronously, and app-chat.ts imports the team runtime accessor — a static edge back would close that cycle
  config-defaults.ts         -- Merge App config_schema defaults into userConfig
  dispatch-inbound.ts        -- Route IM inbound messages into app-chat
  im-team-session.ts         -- Resolve the current team chat for inbound turns and private questions
  chat-reset.ts              -- Clear all of a digital human's chats at once (default, local, IM), each as /clear does; API sessions, team chats, memory and reminders untouched; nothing posted into chats
  im-permission-registry.ts  -- The IM chat's last sender and their standing, read only as a turn with no sender of its own begins (a message's own turn carries its sender in `AppChatRequest.imPermission`; a tool asks app-chat for its turn's sender)
  im-sender-standing.ts      -- Under an instance's current settings: owner or guest (resolveImPermission), and which chats it answers (isOwnerUnbound, replyScopeCovers, instanceTakesChat); shared by inbound messages and reminders
  reminders/                 -- Reminders a digital human sets in a conversation (§2.27)
    index.ts                 -- the scheduler-backed service (set / list / cancel / sweep / cascades) and the turn text
    tool.ts                  -- halo-reminders MCP server, bound to one conversation
    delivery.ts              -- a due reminder as a turn of its conversation (IM framing, standing, reply push)
    view.ts                  -- the page's list and cancel
  im-session-registry.ts     -- Persistent IM session list (per app + channel + chatId)
  pending-relays.ts          -- Cross-session relay spool + <relay-from> rendering (§2.14)
  chat-push.ts               -- How a sender notes a push it sent to an IM chat; loads chat-record on use (§2.14a)
  chat-record.ts             -- Where a chat's record is kept (`chatRecordPath`), and a push written into it and the session list (§2.14a)
  progress-formatter.ts      -- Format streaming progress events for IM transports
  session-store.ts           -- JSONL persistence for chat history + SDK session IDs; transcript reads, paging and the parse cache (§2.18)
  session-transcript.ts      -- Pure codec: stored SDK events → `TranscriptMessage` (ids, thoughts, provenance; §2.18)
  file-export-gate.ts        -- Filesystem boundary for AI-attached file delivery

  -- App chat system prompt (Identity / Entry / Constraint layers) — see §2.12:
  prompt/
    assembler.ts             -- assembleAppChatPrompt() — channel-agnostic joiner
    identity.ts              -- buildIdentityFragments() — identity layer
    capabilities.ts          -- disabled + awaiting-setup capability guidance
    entry-native.ts          -- NATIVE_CHAT_ENTRY — native UI entry fragment

  -- IM channel providers and IM-specific prompt content:
  im-channels/
    index.ts                 -- ImChannelManager + provider registration
    manager.ts               -- Generic channel lifecycle (provider-agnostic)
    instance-settings.ts     -- Settings-page writes (field patch / add / remove)
                                applied onto the stored instance list
    binding.ts               -- Bind/unbind/create with target + duplicate-bot checks
    owner-claim.ts           -- First direct-message sender becomes the owner
    im-prompt.ts             -- IM entry/constraint builders + ImSessionContext
    file-send-mcp.ts         -- send_file_to_chat MCP tool (pre-bound to session)
    file-send-resolve.ts     -- binds that capability to one chat, behind the export
                                gate. Shared: every dispatch path into a chat must
                                resolve it identically or the session is rebuilt
                                mid-turn (see runtime/team/DESIGN.md)
    identity-resolve.ts      -- Channel-agnostic opaque-chatId -> real-name resolution
                                (opt-in via ImChannelInstance.identityCapability)
    wecom-identity-resolve.ts -- WeCom-specific identityCapability implementation
                                (message_aibot_sessions_list over MCP Streamable HTTP)
    message-parts.ts         -- A text longer than one platform message as ordered
                                `(i/n)` parts; the limit is each provider's (§4.2)
    link-supervisor.ts       -- Keeps one instance's long-lived link up: attempt
                                deadline, backoff, wake/route redials, halt (§4.5)
    link-route.ts            -- Where IM traffic goes (proxy chain or direct per
                                `network.imUseProxy`), per-dial abortable routes
    link-signals.ts          -- Process-wide resume / address-change / route-change
                                signals and the 30 s tick, held while links run
    *.provider.ts            -- Brand-specific provider implementations
                                (wecom-bot.provider.ts, weixin-ilink.provider.ts, ...)
```

IM status reads return a per-provider `ordinal` derived from the full config order,
not a filtered UI list, and the currently bound `appName`. Runtime passes a name
resolver to the manager at construction; the manager deduplicates name lookups
within each list read and retains no name cache or numbering state. IPC and HTTP
both consume these status reads. `setInstanceApp` accepts an optional
`expectedAppId`; a mismatched current binding returns `BINDING_CHANGED` without
writing or reconnecting, so a stale UI confirmation cannot transfer another
person's newly rebound bot.

Clients never write the instance list back whole. Main writes instance fields of
its own (owner-claim, the WeChat token), so a settings page's copy goes stale and
writing it back undoes them — the owner of a claimed bot vanished on the next
settings save. The settings page sends `ImChannelInstancePatch` (only the changed
fields, `null` removes; `config` per key, a masked `***` value ignored) or an
add/remove, `instance-settings.ts` applies it onto the stored list, and the
answer is that list, which the page shows in place of its copy (HTTP masks its
secrets). The page also re-reads the list when it opens.

### 4.1 identityCapability pattern

Optional per-instance capability (same shape as `fileCapability`) letting a
channel resolve opaque platform-side chat IDs to real display names via a
separately-authorized directory lookup. Motivating case: WeCom anonymizes
sender IDs for bots created after its April 2026 change; a member-authorized
"message" permission can recover names for chats that have recently
interacted with the bot.

- `shared/types/im-channel.ts` — `ImIdentityCapability`, `ImIdentityAuthExpiredError`,
  `ImChannelInstance.identityCapability` / `.updateConfig()`,
  `ImChannelProvider.hotUpdatableConfigKeys`, `ImSessionRecord.resolvedName`,
  `ImChannelInstanceStatus.identityResolution`, `getImSessionDisplayName()`
  (single source of truth for the customName > resolvedName > displayName >
  chatId priority chain — main and renderer both import it).
- `im-channels/identity-resolve.ts` — throttled, coalesced, channel-agnostic
  resolution + status tracking. Takes the capability as a parameter from the
  caller rather than looking it up itself, to avoid a circular import back
  through `manager.ts` (which imports this file for status reporting).
- `dispatch-inbound.ts` — triggers resolution on inbound messages,
  fire-and-forget (never awaited — see the "no await between the busy check
  and generation start" invariant in that file). resolvedName only feeds
  sender identity for **direct** chats: a resolved chat_id/chat_name pair is
  session-level, so applying it to an individual sender inside a group would
  mislabel every member with the group's own name.
- `notify-tool.ts`, `prompt.ts` — the AI-facing contact directory and
  auto-sync awareness fragment also resolve through `getImSessionDisplayName()`.

A provider whose config carries a credential unrelated to its live
connection (WeCom's `nameResolveUrl`) should declare it in
`hotUpdatableConfigKeys` so `ImChannelManager.applyConfig` calls
`instance.updateConfig()` instead of a stop+recreate — otherwise every
change resets whatever connection-scoped state (WS session, reply-window
caches, ...) a full recreate would wipe.

WeCom and Feishu keep the downloaded attachment unchanged in the existing
staging area and the original image bytes in the chat record and OCR input.
`im-channels/inbound-image.ts` associates smaller copies with their source
objects only in memory. `app-chat.ts` selects them only for vision input,
including live additions and merged messages. Staging cleanup does not affect
chat images. Unsupported transformations and decode failures keep the original.

### 4.2 How long one message can be is the provider's

Generic code hands a reply, a push or a stream's final answer to the channel
whole (`ReplyHandle.send`, `StreamingHandle.finish`, `pushToChat` take any
length) — a run's result pushed to the chats that receive results
(`im-auto-sync`) included. It used to cut every IM reply to 4000 characters
first, silently: the rest of a long answer was lost on every channel, while
WeCom's own `(i/n)` splitting never triggered.

Each provider knows its platform's cap and states it once, in the unit that
platform counts — WeCom 20000 bytes (its stream frames, markdown replies and
markdown pushes are each limited to 20480), Feishu 3500 characters (the size
its SDK already splits markdown into, kept in step through `textChunkLimit`),
WeChat 4000 characters (what the platform's own bot plugin sends per message).
`im-channels/message-parts.ts` does the splitting for all of them, so a long
text reads the same everywhere: ordered parts labeled `(i/n)`, each sent once
the one before it settled, cut at a paragraph or line break near the cap and
never inside a character or an emoji sequence, a code block (backtick or tilde
fence) closed and reopened across a cut, no part that is only whitespace.

What a chat gets is bounded the same way for every channel. At most
`MAX_PARTS` (10) parts: past that a chat is the wrong place to read it, and the
strictest burst limit (WeCom, 30 messages a minute per chat) stays clear of it
— so the last part sent says the rest is in Halo. A part that does not go out
stops the rest: a reply with a hole in it reads as whole, so the remaining
parts are held back and the chat is told, best effort, that part k failed and
the whole reply is in Halo. Two replies to one chat (an answer and a notify
push, say) go out one after the other, never interleaved: each provider names
the chat (`MessageRoute.chat`) and the parts of the second wait for the first.

A WeCom stream that outgrows one message is closed on what fits plus a notice,
rather than sending a frame the server rejects — which left the stream stuck
mid-answer — and the whole answer follows as `(i/n)` pushes.

### 4.3 Mentions and commands in group chats

A group delivers the bot only messages that mention it, so a group message
arrives as "@Halo AI Team @Alice please follow up" and a command as "@Halo AI
Team /stop". The text reaches the digital human as written: who else a message
addresses is part of it. (Feishu's SDK already removes the bot's own mention from the
structured mention list; WeCom names nobody, and where a bot name ends cannot
be told from the text, since names may contain spaces.) Commands are
recognized in `dispatch-inbound.ts`: exact in a direct chat; in a group also
when the command ends a message that starts with a mention. Only conversation
controls (stop and clear) are parsed as commands. Answers to questions are ordinary
messages interpreted by the digital human with the owner's relay action (§2.3).
There is no "bot name" setting, and none is needed.

### 4.4 The processing notice

A stream shows at once, in the reply itself, that a message is being worked on.
A reply sent as one message (streaming off, or stripped in a group without quote
reply) has nothing to show until it is done, so `dispatch-inbound` sends
"✅ 已收到，正在处理…" first — but only once the answer has taken
`PROCESSING_NOTICE_DELAY_MS` (5 s): a quick answer needs nothing before it, and a
notice on every message is noise in a group. The timer is cleared by the reply,
by a failure and when the dispatch ends, and taken back by `/stop` or `/clear`
in the same chat — a stopped turn can take a while to wind down, and a notice
after "Generation stopped." reads as the work starting again. Owners can turn the notice off per
instance (`ImChannelInstanceConfig.processingNotice`, on unless `false`; the
settings card greys it out while streaming is on).

### 4.5 Keeping a link up

A bot's long-lived link (WeCom WebSocket, Feishu long connection, WeChat
long-poll) is kept up by `im-channels/link-supervisor.ts`, one per instance. The
provider owns the protocol — how to dial, what "up" means, what a platform
error says — and reports `connected()` / `lost(reason)` / `dropped(reason)`
(the transport is reconnecting by itself) / `halt(reason)`. The supervisor owns
that a link which is not up is always either being dialled under the
provider's attempt deadline or waiting for a redial (1 s doubling to 30 s,
jittered), never stuck: before it, a proxy that accepted the TCP connection and
then said nothing held four WeCom bots "connecting" for an hour, and Feishu
waited out the server's 120 s reconnect pace on the agent it was built with.
Only a halt stops retrying until the user reconnects, changes the credentials
or restarts Halo: an expired WeChat session, or WeCom / Feishu credentials the
platform rejected five times, the first a minute or more before (Feishu by the
platform's own codes, never a network error). The rejections are counted by
`CredentialRejectionBudget` since the start, the last connection or the user's
reconnect; network failures in between neither count nor reset them, and the
minute lets a bot created moments ago come up before the platform knows it.
Pacing a caller owns (WeCom slot arbitration, `connection-arbiter.ts`) goes
through `redialIn`, so the supervisor stays the one timer; wake signals leave
such a redial alone.

Each redial is a fresh `dial()`: a new SDK client (WeCom, with the SDK's own
reconnect at 0 so it never redials behind the supervisor), a rebuilt channel
(Feishu, whose `disconnect()` skips a channel that never finished its handshake
— so teardown also closes its raw WebSocket client, which would otherwise keep
redialling and take a share of the app's event deliveries with no handler), or
a new poll session (WeChat). The dial resolves its route through
`im-channels/link-route.ts`: the app's proxy chain unless the user turned
"Message channels use the proxy" (`network.imUseProxy`) off — a failing proxy is
never bypassed on the channel's own initiative; the settings card offers a
one-click switch instead. A dial's route has a private agent whose sockets die
with it (`resolveProxyDialAgent`), including one to a proxy that never answered
CONNECT; a pooled agent cannot reach those. Feishu keeps a replaced channel's
route open for its in-flight API calls (10 min at most). One-off requests (media,
lookups, the WeChat QR flow) use `linkFetch` / `resolveLinkAgent` on the same
route.

`im-channels/link-signals.ts` holds, for the whole process and only while a link
is supervised, the moments that redial everything at once: system resume (+5 s),
a change of the machine's external IPv4 addresses (checked on a 30 s tick, which
also catches a link reported up whose transport is down), and a route change
(debounced 1 s). State goes out as `getConnectionState()` (`reconnecting` = was
up since start) and `getLinkStatus()` (failed attempts, next retry, last error,
via proxy, drops); the manager forwards it, the settings cards show it, and the
diagnostic report lists it through the app bridge.

Tests live in `tests/unit/apps/runtime/` mirroring the source layout.

---

## 5. Dependency Map

```
apps/runtime depends on:
├── apps/manager          getApp(), updateStatus(), updateLastRun(), onAppStatusChange()
├── apps/spec             AppSpec type (via manager)
├── platform/scheduler    addJob(), removeJob(), onJobDue(), getJob()
├── platform/event        on(), emit()
├── platform/memory       layouts, snapshot + section, getPromptInstructions(), write guard
├── services/memory-consolidation  requestConsolidation() after runs and chat turns; consolidateNow()/status for settings (memory-control.ts)
├── platform/background   registerKeepAliveReason()
├── platform/store        DatabaseManager (for migrations + activity store)
├── services/agent        getApiCredentialsForSelection (helpers), resolveCredentialsForSdk,
│                         buildUserSessionSdkOptions, getHeadlessElectronPath (sdk-config),
│                         buildBaseToolset (toolsets/base)
├── services/conversation-interop   ConversationSource type (registered from bootstrap), createConversationInteropMcpServer (lazy, when collaboration is on)
├── services/workday-calendar       workdayStatusOn(), refreshWorkdayCalendar() for working-days-only schedules (§2.26)
├── services/config       getConfig()
└── services/space        getSpace()
```

---

## 6. Interface Contract

```typescript
interface AppRuntimeService {
  activate(appId: string): Promise<void>
  deactivate(appId: string): Promise<void>
  triggerManually(appId: string): Promise<AppRunResult>      // resolves at run end
  startManually(appId: string): Promise<AppRunStartInfo>      // resolves at run start (§2.16)
  getAppState(appId: string): AutomationAppState
  respondToEscalation(appId: string, entryId: string, response: EscalationResponse): Promise<ActivityEntry>
  getActivityEntries(appId: string, options?: ActivityQueryOptions): ActivityEntry[]
  getEntriesForRun(runId: string): ActivityEntry[]
  getRun(runId: string): AutomationRun | null
  getRunsForApp(appId: string, limit?: number): AutomationRun[]
  activateAll(): Promise<void>
  deactivateAll(): Promise<void>
}
```


### Durable decisions, provenance and environment references

Migration 7 retains the pre-migration activity content and responses in
`runtime_decision_migration_backup`, then creates the continuation outbox,
legacy deadline policy and session-environment tables. Migrations run inside the
platform store transaction: a failure leaves the previous schema/data intact.
The backup is an audit/recovery source, not another live activity store. A rollback
requires restoring a pre-upgrade database copy before launching an older binary;
never lower the migration version on a live upgraded database.

Migration 9 introduces `runtime_execution_actors`. Installed actors reference
`installed_apps`; an insertion trigger and migration backfill cover new and
existing Apps. Temporary actors hold only identity, display name and exact
team/epoch scope, never an App installation or copied execution configuration.
The activity-parent rebuild first preserves and removes the continuation leaf,
then restores every continuation row against the new parent within the same
migration transaction. Session environments change to the same actor FK.

App-chat registers an already resolved participant before it can report. A repeat
registration with unchanged identity/name writes nothing. Temporary reports must
name the actor's original team and epoch. Their decision answers use the existing
outbox, resolve the participant from that exact scope, and retain current source
permission checks. An unavailable source leaves an accepted answer failed and
retryable; it does not silently choose another task or block other continuations.
The owner inbox includes temporary questions without listing them as installed
people. Participant execution environments stay in their private execution profile.

`TeamStore.setWorkRemovedHandler` connects actual work deletion to
`ActivityStore.deleteParticipantActors` after both stores initialize. The callback
runs inside the deletion transaction and must propagate failures; deleting a team
or leaving a joined office cannot leave its activity behind after partial cleanup.
Stops, idle eviction, archival and saving configuration do not call this cleanup.

An answer and its outbox row commit in one synchronous transaction. Repeating the
same answer returns the stored answer; a conflicting answer fails. Deadlines and
closure are checked against authoritative data in that transaction. Answer time is
server assigned. Multi-question forms must supply every answer in one submission.
The original answer remains visible if execution fails. Retry only requeues the
continuation; it does not write another answer.

Standalone continuations share the standalone execution lane and reuse the original
run/session. Team continuations retain their team, epoch and member. Busy team
sessions leave answers in the persistent outbox rather than the bounded in-memory
mailbox. The team runtime signals actual start and settlement; stable decision
correlation IDs suppress duplicate in-process delivery. Startup recovers interrupted
continuations. This is at-least-once recovery with deduplication, not an exactly-once
promise for external side effects such as email or file changes.

New installations have no implicit decision deadline. Explicit template deadlines
remain supported. Existing installations retain their prior configured/default
24-hour policy. Already-overdue unanswered historical requests retain their original
deadline plus `deadlineReviewRequired`; they require an explicit new deadline or
no-deadline choice before an answer. Other deadlines keep expiring normally.
Expiration writes a system resolution, never user-response text, and affects only
the corresponding request. Exact legacy system-shaped responses are reclassified with `attribution: unverified`
and retained verbatim in the resolution audit plus the migration backup. The old
schema has no actor evidence; matching reserved text does not prove who wrote it. No historical
closed work is restarted.

`ActivityStore.insertEntry` supplies trusted provenance for every producer. Team
reports of all kinds carry team/epoch/member attribution and an idempotent shared
activity with the same entry reference. Historical provenance is backfilled only
from a team context or an actual run record; otherwise it remains unknown.
Question summaries included in a model's report-tool result are scoped to the
current team task or standalone run, never another team's private question.

Run and chat environments record their storage, working directory and connection
identities. A workspace move rewrites every environment of the digital human in
the same SQLite transaction as its installation location; it is not a new-work-only
default change. Legacy `data_path` installations are repaired before app data
admission, subscriptions and IM routing. Unchanged installations need no filesystem
scan. An interrupted journal is recovered first, and an unrecovered app cannot
write into a partially restored directory.

Missing pinned Halo storage reconnects to the person's current workspace and
persists that repair. A missing user-selected project directory still produces the
change-folder error; stored history remains readable independently of that cwd.
Connection identity and availability remain distinct: pausing an instance does
not change its identity, while replacement, removal or authorization changes update
the binding to currently authorized instances without adding a conversation
notice. Older connection notices do not appear in the transcript. Independent
runs still enforce declared connection prerequisites. Deletion-related relocation
and missing-workspace recovery retain a per-conversation workspace notice. It is written as a system
record in the timeline, not an IM reply, and supplied with the next model input.
Recording and engine acceptance are separate checkpoints: failed preparation keeps
the model context pending without rewriting the timeline notice; a slash command
keeps it pending for the next ordinary turn. Explicit moves add no notice. A missing
location does not prove that its data was deleted. Public runtime activity/state
types re-export the shared renderer-safe contract.

`getAppState` is a projection: automatic enablement, active execution, pending
questions and accepted continuations coexist. Manual execution and answering do
not enable automatic schedules. The legacy status field no longer closes questions
or overwrites the user's pause intent when an execution asks for a decision.
`status` describes the person's own runs only; a team turn it is serving is the
separate `teamWorking` flag (from the team runtime's member status), so
"independent execution in progress" surfaces never mistake team work for a run.
Team turn edges republish the state through `onMemberWorkChanged` →
`refreshAppState`, coalesced per member; person-level labels fold the two
(`personRuntimeStatus` in the renderer).


### Team guidance

`prompt/team-guidance.ts` describes authorized standing membership and reads of
other team conversations. A standing team is a lasting group of digital humans;
the same person may serve in several. Collaboration tools act only in this
conversation. Their shared guide is owned by the SDK collaboration entry and
consumed unchanged through `conversation-mcp/team-mcp.ts`, not copied into Halo's
standing-team text. A message to a teammate here uses `team_send`; operations on
another standing-team conversation use Operate Halo and name that conversation.

A digital human that holds Operate Halo and serves on standing teams also gets
the teams by name, id and role (ten at most), which conversation this chat is,
and three read-only Operate Halo calls (list a team's conversations, read one's
board, read a member's messages) as ready-to-run commands to pick from, not a
procedure. Messaging a member in another conversation is left to the Operate
Halo manual, whose route notes carry its rules (name the conversation, ask before
reopening a completed one). Current teammates use `team_send`. Instance and place
come from `prompt/self-identity.ts`; there is no tool for reading one's own
identity or memberships. Only stable facts are in the section, so every turn of a session
carries the same words whether a person or a teammate started it — a fragment
that followed the trigger would rebuild the warm session and drop its prompt
cache each time the two alternate. Joining, leaving or renaming a team changes
it once, and the next turn of each warm chat rebuilds. Guests and requests from
outside get none of it, because they hold no Operate Halo. Every one of those
calls names its conversation: the team routes refuse a member message,
transcript read or stop without `epochId` and list recent conversations
instead, because choosing one for the caller once filed a reply into an
unrelated task. A work request is done by the digital human itself; an agent
team costs tokens and loses detail at each handoff, so it is started only when a
part can be briefed in writing and separating it buys isolation, parallel work
or teammates working together. The guide states that criterion, not a list of
cases, and leaves the decision to the model. A standing team is turned to only
when the person names it, asks about its work, or asks to hand it a job.

Workspace mutations are serialized by `workspace-mutations`. A digital human move
holds admission for the person and local descendants, suspends memory consolidation,
stops queued/running executions and chat preparation, and waits through their full
cleanup. Retired sinks cannot write into their previous path; delivered push records
wait for the move and resolve their destination again. Engine history is copied for
this person's native session IDs, never moved from a project shared with others.
Manager journals the data merge and commits location plus all runtime/team
environments atomically; failed staging or database writes restore the original
files. Pending decisions, configuration, identity and knowledge bindings remain.

Deletion uses the same relocation path before removing workspace files. Residents,
including uninstalled people, move to Halo Workspace; legacy dependencies of people
living elsewhere reconnect to their current workspace. Ordinary space work and
questions stop through the scoped engine maintenance contract. Source-only temporary
collaborations are closed without deleting installed members; standing teams retain
their global scratch data. User project files are outside an app move's ownership.
Deletion impact is computed only on an explicit detail request with
`includeDeletionImpact`, never for list/page decoration.


### Activity write contract and recovery

All activity producers pass through `ActivityStore.insertEntry`. `report-tool.ts`
creates standalone and team reports/requests with explicit source snapshots;
ordinary native/IM chat does not mount this reporting tool. `execute.ts` records
run failures as `run_error`; successful runs without a report leave no synthetic
activity entry (§2.11). `service.ts`
records admission skips, interrupted startup runs and continuation state changes.
The store resolves standalone source only through an existing run, team source
through trusted team context, and otherwise uses `unknown`. Team reports retain
team/task names as display snapshots and stable IDs for navigation; the board
references the same activity ID rather than inventing another decision.

Canonical entries returned after answer acceptance and emitted activity upserts
include the durable continuation status. A stopped attempt may expose
`resumeAvailable` only when the original session exists and no unresolved or
expired authorization blocks it. Task closure remains terminal and distinct from
stopping an attempt.

After an unexpected shutdown, startup settles interrupted attempts and requeues
persisted running continuations. Queued decisions remain durable if dependencies
are unavailable; failed continuations retain the accepted answer for explicit
retry. Operators should preserve the complete database plus transcript/storage
paths before upgrade or rollback. The migration backup preserves changed decision
records but is not a full database backup. Restoring only its rows into an active
newer database can disconnect outbox and task state and is not a supported rollback.

Capability inventory is a runtime facade over the manager's pure scope projection.
It adds retained session and unfinished-run instance bindings in one on-demand store
query, skips closed/completed work and metadata anchors, and applies current MCP
revocations before reporting consumers. The manager never reads runtime state.
Retained consumers are labelled as potential use, distinct from current default
workspace inheritance; no history content or connection secret enters this result.

Queued executions reload the installed person after obtaining their resource slot,
so permissions revoked during the wait apply before SDK creation. Continuations
without their original run/thread/engine-session identity fail explicitly; the
executor never substitutes a fresh conversation. Disk-reopen and competing-WAL
connection tests cover answer/outbox durability and close-versus-answer ordering,
and migration fault injection verifies schema, audit and row rollback together.

The people-directory facade combines the manager's bounded SQL projection with a
single membership query, grouped decision/continuation counts, one indexed recent
run query capped at five records per page item, and an in-memory runtime snapshot.
It does not call getAppState once per card or retrieve prompts/configuration. Page
size is capped at 100; stable installed-time/id ordering supports offset seeking.
The complete InstalledApp contract remains reserved for existing full-data flows
and on-demand detail hydration.

Legacy environment retention runs for paused and error-state people as well as
active ones, before continuation dispatch. An existing run without a retained
environment is blocked rather than resolved against its current default. Reopening
a run occurs only after resource admission; failures before SDK setup settle the
original run and preserve its accepted answer. The repeated-error circuit breaker
only disables enabled automatic work and never overwrites an explicit pause.

The desktop and remote Run once action uses `startManually` through `app:start-run`
and `POST /api/apps/:appId/runs/start`. It acknowledges admission without waiting
for model completion, so the automatic-task switch remains usable while work is
running. The existing public `/trigger` endpoint retains its completion response
for external integrations. Both paths share admission and concurrency checks.
Only the desktop's `app:start-run` marks the run `watchable`: the user is at the
screen, so its browser context is announced under the run key and its pages open
in the main window, listed in the live-session tray as "digital human · page".
Remote, tool-started and scheduled runs keep their pages in the hidden host.


## Memory and file boundaries of a digital human

Native Halo turns mark the SDK's client `ToolSearch` as metadata discovery in
`ActiveDelegation`. It reads only the MCP catalog already narrowed by capability
policy and tool prohibitions, so it does not require a separate business-tool
grant. The flag is captured per turn and is absent for external engines and
explicit XML/JSON calling. An explicit SDK `disallowedTools` entry still removes
the search tool or refuses an incompatible deferred configuration. `CallTool`
has no delegation exemption: the SDK restores the real target before permission
checks, file guards, execution and audit records.

- Its own memory: read and written by every turn (owner, team, IM guest), under
  the memory lock; off entirely when the owner turns memory off
  (`userOverrides.memory`).
- Its space's topics: offered read-only when `spaceMemoryAccess` is on and the
  space has memory on. Writes are refused by the write guard.
- A restricted turn (an IM guest — of the digital human's own chat or of a chat
  it fronts for a team — or a team turn serving a request from outside that its
  delegated policy restricts) is held to `turn-file-access.ts`, enforced by a
  pre-tool hook and the delegation gate alike. The owner's own digital humans
  working for each other are not restricted at all (team DESIGN "Where a request
  came from").
  - memory content (memory.md + topics; the space's topics per the rule above)
    and the files handed to the turn (IM attachments, persisted images) — always,
    even for a chat-only guest (`keepFileTools` keeps the file tools in the pool);
  - Read/Glob/Grep, when granted, only inside the workspace; Write/Edit, when
    granted, only inside the workspace. Path arguments are read as the engines
    read them (`foundation/path-containment`: `~` is the home folder);
  - the space's `.halo/` stays closed except for the memory above. Both engines
    get read-deny rules for it (`closedFolderDenyRules`, `Read(//…)` in
    `disallowedTools`) and apply them while walking, before the result window
    is filled. An attachment folder stays closed unless it contains a file handed
    to this turn. The hook checks individual results without enumerating previous
    attachments. `searchPathRewrite` resolves links before the search runs so the
    engine prints paths under the root that was checked. `filterSearchOutput`
    leaves the engine's response intact unless it removes a closed path. It then
    reports the exclusion once, even on a wholly filtered page, without listing
    the removed paths or contents. Grep continuation uses the engine's offset,
    not the number of visible rows. The Halo SDK withholds unchecked search pages
    when the output filter fails or is interrupted;
  - a file in the closed folder cannot be sent out either (`turnFileExportRefusal`,
    checked by the notify tool's export gate, the IM file-send tool and email
    attachments).
  - the folder of each skill the turn may load is readable, read only, whatever
    the reading switches say: a skill reads its own instructions and references
    as it runs, and a global skill lives outside the workspace.
  - the extracted text of a bound knowledge base is readable the same way, read
    only, but only when its owner turned on "Let guests read its documents"
    (`allowGuestRead`, off by default, set through the internal
    `PUT /api/tlon/:kbId/guest-read`, which the model cannot call); without it
    the grant adds no read access; the prompt may still include names and
    short excerpts. The file grant is captured at the start of a restricted
    turn. Changes affect subsequent turns, not work already in progress or
    content already delivered. A borrowed turn does
    not carry this digital human's grant: it reads what its lender could.
  - a file tool (Write, Edit, MultiEdit, NotebookEdit) never writes what an
    engine, or git that it runs, reads as settings, hooks or standing
    instructions, granted Write or not, memory included: `.claude/`,
    `.agents/`, `.codex/` and `.git` anywhere below the workspace, the engines'
    configuration folder under whatever name it has (it can sit inside a
    workspace), and `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
    `AGENTS.override.md` and `.mcp.json` by name anywhere
    (`ENGINE_CONTROL_FOLDERS` / `ENGINE_CONTROL_FILES` in
    `shared/engine-control-files.ts`, each entry with what reads it, and
    `engineConfigDirs`). A name is read the way Windows writes it: a
    `:stream` suffix and trailing dots or spaces name the same file. A write
    there would outlive the turn and act with the owner's authority — settings,
    hooks and git's config run commands (Claude Code runs git as every session
    starts), instructions speak into every later session, a skill's files are
    reloaded while a turn runs. This holds for the file tools; what else can
    write is held as the next lines say.
  - the AI browser, when granted, is held to the same decision
    (`BROWSER_GUARDED_TOOLS`, in the pre-tool hook and the gate): a
    snapshot's or screenshot's `filePath` is judged as a write, an upload's
    `filePath` and `browser_run`'s `file` as a read, each an absolute path
    without `..`. An old skill path is judged at the script's current location.
    The script tool rechecks the active turn's read permission on the final
    physical file immediately before reading it.
    `browser_navigate` and `browser_tab` `new` open `http:`, `https:` and
    `about:blank` only. A download is never saved under an engine instruction
    file name, in any turn (`services/ai-browser`).
  - Bash and the terminal cannot be held to paths; they follow the policy only.
  - Codex runs no restricted turn at all (it cannot enforce a policy).
- TodoWrite is available to every caller (`ALWAYS_AVAILABLE_BUILTIN_TOOLS`).
- Memory's shared annotated format, mature example, recording policy, paths and current
  author tag are standing system instructions; opening memory data is bounded and
  injected only for a fresh run or chat. Resumed chats and forks still receive the
  destination author's tag in session configuration, without repeating the data.
- Authors come from runtime-owned origins (`chat`, `im`, `im-guest`, `team`, or the
  run's trigger) and a stable session/run digest, never a caller's display name.
  Owner/guest transitions update the tag and session inputs together.
- No per-turn running-instance roster or memory-status MCP tool is injected.
  Stop/reset enumeration still includes idle resident consumers. Automatic
  consolidation's busy probe counts queued rounds, active generation/subagents and
  active runs, not idle sessions; its existing repeated-deferral limit and the
  manual "consolidate now" override remain unchanged.


## Skills on a borrowed turn

An owner allows skills one by one (`CapabilityPolicy.allowedSkills`, canonical
command names). Old grants using `toSkillDirName(command)` remain valid aliases,
such as `Ledger_App` for `Ledger App`; the stored grant itself is never normalized.
Runtime accepts an alias only when it identifies one distinct available command;
an exact command grant does not extend to another command sharing its old alias.
Aliases affect policy matching, not the names the engine accepts for invocation.
A restricted caller gets none until listed; a colleague whose member
grants everything — or was never configured — is not restricted at all. The panel offers one switch per skill the digital human can load
(`skill-discovery`, global + space), next to the tool switches. The skill tool
itself has no switch: it exists for a caller exactly when some skill does.

- **Every call is decided by name** (`turn-skills.decideSkillCall`), by a
  pre-tool hook on `Skill` (`createSkillGateHooks`) and by the per-call gate
  alike. The hook is the one that matters: the engine loads a skill that brings
  no pre-approvals of its own without asking the gate. A name resolves as the
  engine resolves it — folder or frontmatter name, a leading "/" ignored — and
  every skill it could mean must be allowed. A skill Halo does not list (built
  into the engine, from a plugin) has no switch, so no restricted caller may load
  one.
- **Halo's command-line tool skills follow the shell, not the skill list.**
  A skill Halo installed for a command-line tool only tells how to run a
  command, so it loads whenever the turn may run commands (Bash not withheld),
  listed or not; the skill tool stays mounted for it alone when the policy
  grants no skill. Only a folder App Manager still manages with exactly the
  files it wrote counts (`listManagedToolSkillFolders`); a customized or
  moved copy is an ordinary skill. A name that an ungranted skill also
  answers to does not load. Granting the skill grants nothing else: every
  command and file access is judged as usual.
- **The owner's organization identity is never lent.** A delegation lends
  Halo's capabilities; the organization sign-in (its tool credentials, its
  mailbox, its session variables) stays with turns serving the owner, however
  wide the delegation. On a turn serving anyone else — a restricted one or a
  colleague with full reach — the skill of a tool bound to the sign-in's
  credential (`getToolCredentialBindings`) never loads (`withheldSkills`,
  checked first by the skill gate), and a message opening with its name is not
  run as a command. Every recorded session carries the skill gate for this,
  full reach included. A turn that may run any command still runs as the
  owner's system user, which the guest command setting says.
- **A skill grants nothing beyond itself.** Each tool call it makes is judged by
  the policy like any other. What the engine lets a loaded skill do without
  asking — run the tools its `allowed-tools` pre-approve for the rest of the
  turn (and in its inline `!` commands), run its own hooks, run itself as a
  sub-agent — is measured against what the turn already settles without the
  gate: the session's auto-allow rules, its withheld tools (a withheld tool
  stays withheld whatever a skill pre-approves), and the tools a hook judges on
  every call (the file tools of a strict turn). A skill reaching past that does
  not load, and the refusal says what it reached for. Hooks need "any
  command"; running as a sub-agent needs the sub-agent switch. A frontmatter is
  read as the engine reads it, its second reading included; one that cannot be
  read does not load.
- **A borrowed turn's message never runs as a command.** The engine runs a
  message starting with "/" as the command it names — any skill, with its
  pre-approvals and no call anything could judge — and an IM guest's direct
  message reaches the engine as typed. Such a message gets a line in front
  (`inertCommandText`); a granted skill is still reached through the skill tool.
  Words from outside this machine get the same treatment when they would join a
  running turn (`team/orchestration.renderMidTurnEnvelope`), though the bus keeps
  them out of one in the first place.
- **Every copy of a name is checked.** A global and a space skill may share a
  folder name, and which one the engine loads for it is the engine's own order;
  the check runs over every copy (`skill-discovery.listLoadableSkillCopies`), and
  a name with any copy that may not load does not load and opens no folder.
  A skill built into the engine that shares a name with the owner's is the one
  the engine loads; those bring only read tools, or tools a strict turn already
  withholds, so they reach no further than the policy.
- **The sub-agent switch covers both names** the engine knows the tool by
  (`Agent`, and the older `Task` a rule still acts on). `Task` used to stay in a
  strict turn's withheld list with no switch of its own, which took the tool away
  whatever the owner chose. Aliases live in `shared/apps/capability-policy`, so
  the withheld list is exactly the tools no switch offers.


### Engine bindings and handoff reads

`session-store` keeps legacy `_session-ids.json` string rows unchanged during ordinary use. A fresh run first records `{ version: 1, engineId }` before SDK creation, without claiming native context exists. Native acknowledgement replaces it with a versioned `{ engineId, sessionId }` binding in that same row; replacing it uses an expected-state comparison and atomic rename after session preparation. There is no per-engine native-ID cache. Legacy session-ID callbacks cannot overwrite routing records or a different bound session. Run retention removes the corresponding row with its transcript.

A manual digital-human restart also reloads saved instructions without discarding history. Before stopping resident sessions it visits only that person's recorded history locations, deduplicated from existing pinned environments, and atomically marks existing CC chat bindings with `useCurrentInstructions: true`. Legacy string IDs gain an app-private `{ version: 1, legacySessionId, useCurrentInstructions: true }` wrapper without selecting an engine. These app-owned extensions do not change the shared engine identity contract. Routing-only entries, automation runs, other engines and new conversations remain unchanged. Ordinary resumes, startup and automatic rebuilds do not add this marker or scan retained conversations.

A marked CC resume sends `systemPromptSnapshot: false` in the existing initialize request, preserving native guidance, tool permissions and recorded messages while using the currently rendered prompt and tool definitions. No help process or capability query is added. The marker survives subsequent resumes because CC does not replace a stored snapshot when bypassing it. App-level expected-state comparisons include the marker, so a retiring consumer cannot clear a newly saved reload request. A successful binding remains marked only on the same CC continuation; changing engine or clearing history removes it. The session-input fingerprint includes the explicit override, preventing a process created before a reload from being reused afterwards. Snapshot handling belongs to the CC adapter; reload intent remains in the digital-human runtime.

A map that is not a JSON object can only be a torn write from an older release, which truncated before writing. It is renamed to `_session-ids.json.corrupt-<time>` (never deleted) and read as empty, so one bad file cannot stop every chat, IM reply and run of a digital human; each chat then continues from its own transcript (`prepareAppEngineSession` flags an answered chat with no recorded session as a lost record, and the chat shows the continuity notice). A read that fails for another reason (locked, permission) fails that turn and leaves the file alone. A single malformed row is still refused.

`readChatHandoffHistory` reads a bounded JSONL tail for a deliberate engine change or after native history cannot be restored, without building a whole-file index. Its message IDs use byte positions for audit, not UI pagination. It excludes reasoning, keeps completed tool observations, reports omitted or malformed records explicitly, and supplies the full transcript path. Missing history rejects the continuation instead of silently starting empty. Historical automatic CC sessions try Halo's compatible native resume first; successful native resume does not read neutral history.
