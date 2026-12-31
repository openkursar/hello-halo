# Core execution and history

The core owns model turns, tool admission, execution and conversation history.
Session owners supply persistence callbacks; core does
not import their state. These modules are internal collaborators, not separate
public entry points.

The execution implementation is in `crates/halo-core/src/core/` (all paths
in this document are SDK-relative unless only a filename is given).
`engine.rs` composes a session owner with the shared `loop_runtime.rs`;
`public_loop.rs` supplies the low-level generator's external owner through
`loop_owner.rs`. There is one Rust execution owner, not a parallel Node model
loop. `bindings/node/native/` adapts JavaScript capabilities and public objects;
`bindings/node/contracts/` holds Node-facing contracts. The remaining
`bindings/node/core/` files coordinate host search and read policy, not execution.
Implementation filenames below refer to Rust modules.

## Preset instructions

`Options.ultraEffort` defaults to false. It adds two instructions to `How you work`:
fullest effort and recovery from failed attempts. Both modes share the same
identity, request scope, verification and communication guidance.
UltraEffort encourages fullest effort, varied approaches and useful parallel
collaboration with at most four active agents including the source agent. This is
prompt guidance, not a new runtime concurrency limit.

The option is independent of provider reasoning `effort`, prompt profiles,
permissions, budgets and completion checks. It stays in the stable system prefix
across model switches and is inherited by child sessions. Complete custom
system-prompt strings are not rewritten. The native Harness catalog is the text
source for these instructions. Communication and design guidance are shared by
both modes.

## Streaming and scheduling

`streaming.rs` assembles provider events into immutable completed blocks. Only
complete JSON objects are eligible for execution. Malformed arguments produce
an error result. Duplicate tool IDs, restarted messages and mutations of closed
blocks terminate the attempt. Interleaved blocks wait for earlier blocks to
complete before admission; newly introduced block indices must be increasing.
Legacy custom providers without block-stop events are admitted only after their
iterator finishes successfully.

The owner records each completed block before its tool can start. Public frame
UUIDs remain the transcript checkpoint UUIDs. A separate local response UUID
groups one attempt, independently of provider IDs, which providers may reuse.
Text-only failed content is discarded while reported usage is retained.
Successful text-only responses use the
same journal at completion.

`tool_execution.rs` separates preparation from execution. Preparation applies
hooks, permission decisions and schema validation to a copy of model arguments.
`tool_scheduler.rs` prepares the queue head, checks concurrency against the
effective input, then starts eligible work. Safe calls overlap up to the per-turn
limit. An unsafe call waits for earlier work and blocks later work. No scheduler
state is shared across sessions. When tool hooks are configured, only explicitly
read-only, noninteractive, concurrency-safe calls with no matching tool hooks
can overlap. An ordinary host permission callback does not disable parallel
safe execution.

The session inbox publishes whether accepted live input remains unread. Its
signal belongs to the session, not the shell checkpoint. The scheduler checks
before preparation and execution checks again after asynchronous preparation
and progress delivery. Superseded calls retain paired non-execution results;
dispatched work settles normally. A host answer already authorized for the
built-in AskUserQuestion is an outcome to retain, not a new action to defer.
Only the native TaskOutput wait also observes
that signal, returning the current task snapshot without stopping the process.
The existing input drain owns consumption, ordering, hooks and withdrawal.

Background launch feedback names only the built-in controls available to the
session. A custom tool with the same name is not a task control. Optional hints
must fit alongside the receipt. File hints are omitted when path restrictions
would require a filesystem lookup. Standalone calls and completion notices do
not assume a particular session tool set.

The built-in shell evaluates conditional rules against the effective command
rather than the model's tool name alone. A bounded syntax analysis identifies
command spans and literal file targets without running the shell. Rule matches
and file-target permissions are separate: a matching command rule does not
remove a file restriction. Explicit denials take precedence over automatic or
host approval, and a host rewrite is checked again. Shell commands that need
filesystem checks use the current shell directory; validation and invocation
are serialized with other built-in shell commands. This permission layer is
not an OS sandbox for the admitted process or its children.

`loop_runtime.rs` drains model frames, tool progress and tool-owned messages
through one backpressured channel. Tool execution must not wait for the provider
to finish before its messages can be consumed. The API duration stops when the
model iterator finishes, before the remaining tool execution tail is drained.

JavaScript-facing Read, Write and Edit calls enter the canonical-path queue
before asynchronous dispatch. Write and Edit retain the caller's read record
at admission, so an earlier operation cannot grant a queued call a newer read.
Independent paths can overlap; model-loop scheduling remains a separate boundary.

Read and directory traversal use bounded blocking work with a five-second queue
limit and a 120-second inactivity limit, not a deadline for an advancing scan.
Search can use at most ten of the sixteen slots. Cancellation releases the caller;
a blocked system call retains its slot until it actually returns. A late result
cannot update the session's read state. This does not cover synchronous admission
or writes. External content search has a separate 120-second execution deadline
and bounded process cleanup. An incomplete search is not a negative result.
Grep skips the requested prefix while streaming, then fits consecutive output
rows and paging feedback into one UTF-16 budget. A preview of an oversized row
is not a complete match; a skip offset moves past it. Separate searches do not
share a snapshot or guarantee the same order across files. A host filter may
shorten a page. Larger replacements still follow the ordinary result cap. For
an intact or reduced page, each host context addition is capped separately;
neither hook context nor a repeat reminder cuts rows out of the page.

Whole-file Write does not require a prior or complete Read. Reading is a task
choice, not write authorization. Existing read records still detect changed files;
permission checks, canonical-path coordination and pre-write snapshot checks remain
in effect. A queued Write also rejects changes made by another SDK write while it
waited, even without a read record; a later independently admitted Write remains
allowed. Edit retains its read-before-edit requirement. Read assembles a token-bounded
line range before recording delivery completeness, including external read maps;
a truncated or partial view never records a complete delivery. Large text files
are scanned only up to the delivered range. Read text, Grep pages, loaded skill instructions,
and foreground Bash or WebFetch results that already apply their own output
budget carry a private delivery kind, so the ordinary tool-result budget does not
truncate them a second time. Oversized foreground Bash and WebFetch text is saved
under the session sidecar with an explicit completeness state; the feedback never
claims a larger result than was delivered.

## End-of-turn reminders

End-of-turn checks append transient reminders to the same model loop. Responses
before and after a check follow the ordinary stream, checkpoint, history and
owner-callback paths, including text-only continuations. The final result uses
the last response's nonempty text, with the existing pre-check answer fallback
when that response is empty; it does not combine or rank responses.

Goal and TodoWrite use ordinary tool execution and result feedback. Their state
or invocation count does not create an additional termination path. Normal
completion still runs Stop hooks and checks incoming input and user goal changes.

`turn_end.rs` holds the last checked state in `LoopContext` and counts quiet
requests for todo reminders. This memory is not persisted in the transcript.
Only a valid, uncancelled work response to a request carrying the check acknowledges
it. A rejected argument schema, a summary or a reply after compaction removed
the notice cannot acknowledge it. An executed tool need not have succeeded.
Unchanged state is not checked twice within a turn or on a plain follow-up. A later
turn using a tool other than Goal or TodoWrite can retry an unanswered check or
recheck an active goal, but does not reopen an acknowledged unchanged checklist.
Changed unfinished state and quiet-interval reminders remain independent.

## Failure and cancellation

Completed end-turn responses may contain no blocks, only whitespace or only
thinking. They retain normal output, history and accounting behavior and run the
ordinary Stop hooks, checks and pending-input handling without retrying solely
because no answer text was produced. A content-free provider iterator must still
report a stop reason or message-stop event; an iterator with neither content nor
completion is an incomplete response, not an empty success. Legacy custom providers
with content retain their successful-iterator completion behavior.
An empty completion-check response retains the preceding usable answer. A tool-use
finish without an actual call still retries
the retained request at most twice, then reports an error. Each response's reported
usage and elapsed turn count toward the ordinary budgets.
Usage already reported by an interrupted attempt is accounted and finalized once
before retry reset, even when no tool was admitted. Transport retries check the
execution budget before another request; missing usage is never estimated as billing.
Discarded responses retain private accounting metadata without invoking the public
completed-assistant callback or adding failed content to model history.
An empty refusal, stop-sequence or other terminal response reports its stop reason
without resubmission. A refusal keeps the provider's `stop_details` (policy
category and explanation), and its error carries that explanation, so the host can
say why the model declined instead of quoting the reason alone. After an explicit
Anthropic refusal delta, a missing or damaged stream tail cannot trigger a resend:
the delivered content and reported usage stand. Empty output after
the existing truncation or unreadable-call recovery budget is exhausted is an
error, never empty success. Explicit refusal text remains an ordinary visible
response.

Complete provider responses also retain reported usage when tool arguments are
unreadable. They expose an optional diagnostic and withhold executable calls from
that batch; summary validation can therefore repair the response without losing
its accounting. Prompt-based tool modes use the same bounded unreadable-call
recovery and report an error after exhaustion. Valid JSON data without a tool-call
envelope remains an ordinary answer. Supplied scalar or array arguments and XML
values outside the message JSON domain are never replaced with empty objects or
internal transport markers for execution. Missing or null argument envelopes
retain compatibility with parameterless calls. Existing public parser helpers
retain their separate compatibility contracts.

Both HTTP model adapters share a bounded UTF-8 SSE decoder. It accepts fragmented
bytes, CR/LF/CRLF, an initial BOM and multiline JSON data. Complete single-line
JSON records retain compatibility with servers omitting blank separators. Invalid
JSON, invalid UTF-8 and non-object data fail the attempt rather than silently
dropping content. Undecoded data is limited to 32 MiB. Existing retry admission
rules still prevent replay after a tool checkpoint; a damaged usage tail cannot
invalidate or replay an already finished OpenAI response.
OpenAI tool names are assembled before announcing their argument stream, so a
fragment cannot select another tool sharing its prefix. Earlier tool identities
retain announcement order. Late IDs keep buffered arguments; structured argument
values are serialized without dropping fields. Identity changes, name changes
after announcement and conflicting structured/string argument fragments fail the
attempt before admission rather than changing the selected action.

Provider retry/fallback remains available before a tool checkpoint. Switching an
Anthropic request from streaming to non-streaming preserves its request body,
including output and thinking budgets; only the transport mode changes. After
admission, the attempt is never automatically replayed: tools may already have
changed external state. Stop queued work, cancel active operations, retain known
results and report a terminal error. Missing results explicitly describe an
interruption and require checking effects before repeating an action.

Each turn derives a cancellation signal without aborting the host's controller.
An execution failure notifies cancellation immediately, before waiting for
sibling tasks to settle. Closing the public iterator follows the same cleanup
path. Operations that ignore cancellation may still finish externally; core
observes their rejected promises but does not invent an exactly-once guarantee.

Completed effects are retained before output hooks. A failing or interrupted
output hook cannot erase a completed write. Native Grep pages with output hooks
are eligible for history only after the hooks complete. With read exclusions and
a matching output hook, a failed search must not expose raw matches or path
diagnostics through the failure channel. An interrupted or failed filter must not
fall back to the unfiltered page.
Compaction runs after tools settle and their result message has been recorded,
never across an active exchange.

Public result events contain one tool result each, in admission order. Model
history and the owner's durable result callback retain the complete batch once.
The individual events share that batch's UUID, which identifies the existing
journal record for resume and fork; event consumers correlate individual outcomes
by `tool_use_id`. A later provider retry cannot discard completed outcomes.

Foreground Bash commands have a default execution deadline. Background commands
have a deadline only when explicitly requested; otherwise the session owns their
lifetime. Waiting through TaskOutput does not change that deadline. Both forms
retain bounded captured output when an execution deadline is reached. External
session cancellation, explicit interruption and session close must stop managed
background processes, including between model turns. Services expected to outlive
the session need an independently managed lifecycle.

Shell launch preparation is shared by foreground and background execution through
`tools/shell.rs` and `tools/shell_platform.rs`: bounded executable-path discovery, one command's wrapper
and spawn arguments, and a fresh spawn-time environment. Cached entries contain
no session environment or command state. Foreground and background execution keep
their distinct deadlines, output handling and cleanup; preparation does not own
a child process or change tool-result text.

## Owner callbacks

- `onAssistantBlock(message, responseUuid)` records an incremental checkpoint.
  It must finish before that block can execute. SDK owners use strict append
  errors here. Checkpoints contain only new content, avoiding quadratic logs.
- `onAssistantMessage(message)` finalizes the response represented by
  `message.uuid`. Owners merge it with existing checkpoints, without duplicating
  content. Interrupted attempts finalize only their retained completed blocks.
- `onToolResultMessage(message)` records tool results independently of iterator
  delivery. Owners must not append them again when the public frame arrives.
  It also runs when the consumer closes before ordinary result delivery.
- `onHistoryCompacted(messages)` replaces the owner's retained model history.

The shared history recorder and transcript reader merge explicit local response
groups. Final usage is recorded once in a compact metadata record; see [the journal format](TRANSCRIPT.md). Legacy records remain readable. Resume at a public block UUID stops at
that checkpoint. Strict writes establish successful append ordering; they do
not imply filesystem fsync or transactional atomicity with external tool effects.

## Manual compaction

A standalone `/compact [instructions]` is intercepted before user input enters
model history. A single text-only input envelope is equivalent to a string;
multimodal, batched and in-flight additions retain their ordinary input semantics.
Manual and automatic compaction use the same request assembly, summary, usage,
discovery reconciliation and strict checkpoint path. The manual command uses
`manual` hook and boundary triggers and reports maintenance usage without starting
a work-model turn. It repairs images in the summary input, and a confirmed request
rejection can retry the affected summary without unsigned thinking blocks, or
with notices replacing rejected images. Signed reasoning and tool exchanges are
kept intact. Each repair is attempted at most once per command, without rerunning
the hooks or modifying live history. A repaired summary is budgeted against the
request that actually goes out. A failed summary or checkpoint retains live
history; a committed checkpoint is installed even when cancellation arrived
during its write. Cancellation keeps
the session available for the next input. No safe reduction is reported as an
unchanged context, without a successful compact boundary. In a session with no
history yet, that outcome records an empty history so the session stays resumable;
see [the journal contract](TRANSCRIPT.md).

## Optional input observation

`input_profile` owns only session-local numeric estimates, bounded source handles
and content origins. The inbox owns host ranges until consumption or withdrawal.
Assembly supplies injection and prompt boundaries; the normal projection and
budget passes expose the effective messages. Immutable history reuses its running
contributions. A history rewrite invalidates affected projections, preserving
only proven origins. Compaction observes the filtered request, never a proposed
checkpoint, and transfers retained origins only after checkpoint success.
Recovery uses the rendered directory, missing definitions and service guides,
not the full discovery snapshot. Image repair invalidates projected totals, not
submission evidence for unchanged text. A text notice in a former tool image
slot has unknown repetition, independent of neighboring text.

`llm/usage` freezes a bounded snapshot at transport submission (custom providers:
callback entry). Only a submission advances repetition evidence. A retry is an
orthogonal flag, not additional input. The estimator uses the local UTF-16/CJK
weights without budget padding, calibration, image allowances or billing data.
Source selection favors continuity and category representation with bounded
work; overflow affects identified details, not category estimates. Controls and
accounting never depend on these estimates. Disabled observation holds no history
index. Re-enabling after work began leaves the next system prefix's repetition
unknown without affecting newly authored input, even for a shared source. Prompt
tool adapters account for the rendered wrapper separately from the result body
and reuse both estimates for unchanged history.
The journal restores bounded categorical origins while grouping records;
only unchanged user messages carry those origins through pairing repair. The
observer does not search prose for sources or treat restored content as newly
authored. References and repetition evidence never cross the journal boundary.

## Context capacity and caching

The loop's normal history is append-only. Per-result truncation happens at tool
settlement, not by repeatedly clearing old evidence. The loop never calls the
explicit `microCompact` or `apiCompact` utilities. One `TokenBudget` estimates
the complete effective request, including system, tools and injected messages;
valid input usage calibrates it, while missing usage leaves estimates active.
A session retains calibration across user turns, scoped to its provider, model,
thinking mode and unchanged request prefix. History rewrites reset it; closing
or clearing the session releases it. Resumed sessions estimate until fresh usage.
The user output ceiling is not an input reservation. Working input reserves at
most 20000 output tokens or one quarter of the window, unless explicit thinking
needs more room; it never reserves more than the work ceiling. Explicit thinking
retains the budget the provider could send under that ceiling, plus up to 1024
answer tokens. Actual work output is bounded by the user ceiling and remaining
estimated context, not by the smaller reservation. The pre-request summary trigger
is 90%, with a preferred size of 55%. This target allocates summary output and
recent-history space; it never rejects a useful handover solely for missing that size.

A summary reuses the effective model, system, tools, history and thinking mode,
then appends a handover instruction. No tool executor is attached. Session summaries
use the configured work output ceiling, including thinking, subject to available
context and explicit provider limits. The preferred handover size guides the
prompt and recent-history retention; it is not an API output ceiling. The low-level
compaction helpers retain their 20000-token default only when no explicit budget
is supplied. Available context can lower the allowance without lowering effective
thinking. A recovery
envelope already beyond the local working window is submitted to the provider;
only an actual input rejection starts ordered segmentation. Transient failures
retry the affected summary segment through the ordinary backoff budget, respecting
provider-exhausted retries and cancellation. Empty, truncated or tool-calling
responses permit one changed handover request. Summary usage counts before
validation and before any subsequent request; estimates never enter billing.

An explicit 400/422 output-parameter range rejection may lower the allowance once
per provider/model run, before any work content starts. It changes neither the
saved user ceiling nor the request history. The same evidence bounds subsequent
work and summaries in that run; switching models discards it. Ambiguous errors,
context overflows and limits incompatible with effective thinking are not output
corrections. Collected summaries require the provider's explicit pre-stream HTTP
rejection marker; an error from a response stream is not proof that content never
started. Validation and repair use the actual sent output allowance. No provider
catalog is guessed or probed by the loop.

When the provider rejects a summary's input, recovery first supplies only the
head being replaced. If that is still oversized, ordered tool-paired groups are
summarized and merged without silently dropping records. An oversized merge first
reduces its output reservation without reducing the effective thinking budget,
then shortens both ordered handovers if necessary. Each shortening must make
progress; every request shares the same 16-call budget. Truncation repair cannot
raise a reservation that overflow recovery already reduced. At most 16 summary
requests run per compaction, excluding bounded transport retries.

For automatic compaction, a complete handover that saves no space or leaves the
request too large gets a local rebuild instead of another model call. It keeps
current input and corrections, plus the previous text exchange if it fits. If
work cannot proceed and no handover fits, `compact/recovery.rs` keeps recent
conversation within budget, without tool payloads or reasoning. A reminder
identifies missing information and directs the model to verify past effects.
The same attachment reconciliation, size checks and durable checkpoint apply.
Refusal, budget, authentication, cancellation and storage errors are not reasons
to drop evidence. Manual and standalone compaction do not use this summary-failure fallback.

A persistent session also checks the encoded checkpoint independently of tokens.
Only a pre-append size refusal permits local fitting: omit earlier copies of
identical inline images first, then older images only as needed. Tool-result
images keep their call and result wrappers. If images cannot make enough room,
reuse the local rebuild with the completed handover and current inputs. There
is no additional model, tool or hook execution. Journal-backed forks and anchored
resumes apply the same byte check before accepting work, retaining the last
answer as well as the request when rebuilding. A reduced inheritance emits one
automatic compaction notice with its first work turn. Callback-owned checkpoints
remain strict; an external error cannot authorize retrying a write.

History installation follows net-size reduction and the owner's asynchronous
`onCompact` checkpoint. Invalid or ineffective summaries cannot replace history.
Owners may reconcile private recovery state through `prepareCandidate` before
fixed-state budgeting and final progress checks. The returned candidate is the
one measured and persisted; recovery normalization must not mutate live history.
Failed writes and cancellation before checkpoint submission retain the old history.
A successful checkpoint write is installed even if cancellation arrived during
writing, so live state and restoration agree. Failed proactive summarization may
continue with intact history below estimated capacity. Without substantial new
work, another proactive summary is deferred, not treated as a task failure.
Reaching input capacity permits one further reduction; an actual provider overflow
permits one distinct recovery even immediately after a proactive summary. A second
rejection permits only a strictly smaller local checkpoint with current input and
required state. If that cannot fit or is rejected, work stops without looping.
Goal, todos, active skill references, tool ownership and arrivals survive replacement.
Recovery refers to the original transcript rather than repeating recorded side effects.
Callback-owned loops only name an archive supplied by their host. Turn-local notices
and blocking hook feedback are not checkpoint data: until a work request succeeds,
the loop reserves their input cost and reattaches them after each replacement.
Summary calls and rejected work requests do not count as delivery.

Compaction context travels with one compacted history. Two sources supply it,
both read when compaction starts: local collaboration state, and the
`additionalContext` returned by `PreCompact` hooks (joined in registration order;
a failed, timed-out or blank hook adds nothing). Each becomes a `<system-reminder>`
after the summary, is checkpointed with the candidate history, is replaced by the
next compaction and is never sent to the summarizer. Failed compaction installs
none of it and leaves live history unchanged. Normal request prompts, tool
definitions and execution ownership are unaffected.

Local collaboration state is plain language, not structured data: every other
member by name and status, every unfinished task with owner, note and result
reference, then the newest finished tasks, findings and activity. Names are shown
exactly as recorded because the model passes them back to team tools, and a
rejected task says so with its reason rather than reading like a completed one.
The SDK sets no size limit on compaction context, its own or a hook's; a host that
needs one applies it to the text it supplies. The read is cancellable, has a five-second
deadline and performs no model or tool call. No collaboration adds nothing; a
failed read adds a recovery notice, never an empty-board claim. Hosts that own
collaboration supply their own text through `PreCompact`.

## Client tool context

`crates/halo-core/src/core/tool_context/` owns the presentation of MCP tools for native tool calling.
The session owns one mutable discovery state; one-shot queries and child
collaborator sessions create independent instances. Host policy enters through
`Options.toolDiscovery`, after the ordinary tool pool and deny filters. The
module knows no application accounts, workspaces or installation database.

The execution pool remains separate from the fixed provider declarations. Native
model steps retain typed tool selections: a declaration and its MCP connection
owner, configuration revision and definition fingerprint are captured together.
Only the declaration reaches the provider.
The fixed `CallTool` declaration takes an argument object. A bounded decoder at
the completed-call admission boundary also accepts legacy encoded objects and
unambiguous formatting repairs. It preserves the original envelope and repair
receipt in private history; target selection, discovery, permissions and execution
remain in their existing modules. Search results present `invoke_via`, `targets`
and `arguments_schema`, independently of private definition fingerprints.
Plain assistant text is never an execution request in native tool mode. Replacing a service with an identically
named and shaped service cannot redirect a call already admitted for the old owner.
A local ToolSearch returns whole definitions as ordinary results. Only successful,
unchanged results acquire SDK-authored journal metadata, and discovery becomes
usable after strict result persistence. Completed CallTool blocks normalize to
real calls before checkpoints, hooks, permission checks and scheduling. Their
private origin metadata retains the exact wrapper for provider history; public
events expose real tool names. Ordinary calls keep streaming as before.

The MCP manager publishes a bounded revision signal for real definition or
availability changes. Owners refresh their filtered tool pool only at the next
model boundary; children filter that pool independently. Held MCP tools reject
changed or removed definitions before execution and after reconnection. Ordinary
discoveries never rebuild the catalog, change provider declarations or reconnect
a service. MCP tools can be excluded by configured server key and original tool
name (`disabledMcpTools`). A host restoring old normalized names can use
`disabledMcpToolAliases` under the same configured keys, without affecting
other connections. Children inherit both exclusions. Name-based denials
still recognize old aliases if a reconnect changes which tools are offered.
Model names are bounded independently of the original names used for MCP calls.

Compaction reconciles one self-contained snapshot before candidate size and
net-progress checks. Full definitions already carried by retained, verified
search results are not rendered twice. Call origins and inert presentation refs
may require old definitions in private checkpoint metadata; those versions grant
no current execution access. Baseline carriers retain their user or summary text.
The journal reader validates metadata independently of visible prose and refuses
damaged new-format state. See [the journal contract](TRANSCRIPT.md).

An omitted option preserves full declarations; explicit XML/JSON modes do too.
Preset prompts include service instructions once per service represented by the
current filtered eager pool, including full-declaration modes. Labels and guides
are JSON-encoded untrusted usage reference, not permission or action authorization;
existing instructions and safeguards retain precedence. Deferred guides
remain in verified search results rather than the initial system prompt. Catalog
refresh invalidates eager instructions along with definitions; ordinary discovery
does not change the system prefix. An explicit system-prompt string remains a
complete replacement and receives no automatic service instructions.
Previously recorded histories without a new-format baseline remain full, even
when the host now supplies discovery policy. A configured new native session
with no deferred tools records only private format metadata on its first input,
with no additional model message or discovery entry points. The public
`readSessionToolContextMode` helper lets a host inspect this distinction during
actual preparation without reading private records itself.

## Verification

Deterministic tests hold the provider open until tools execute, proving real
overlap rather than earlier UI notifications. They cover modified permission
inputs, exclusive barriers, concurrency limits, interrupted streams, duplicate
IDs, backpressure, consumer closure, retained write results and actual session
resume. The offline streaming benchmark isolates overlap using identical
scripted provider events and a buffered control; it is not a model-quality or
Terminal-Bench score measurement.

## Idle execution retirement

`collaboration_adapter.rs` and the session owner transfer settled conversation and tool working state
between local execution objects. It is internal ownership plumbing, not a model
tool. Identity and workspace must match. A healthy persisted transcript owns
history; an in-memory session or a failed append retains messages in its
checkpoint. Re-enabling persistence writes a self-contained history checkpoint
before executing more work. Permission and tool configuration are rebuilt from
the host rather than copied from the old executor.

Local model selection captures the direct parent's effective reasoning independently
of optional profile registration. Registered selections persist only safe binding
identity and normalized reasoning; provider objects and credentials remain in an
execution-owned callback lease. Work requests and summaries encode that same
normalized setting without provider-specific effort clamping. Target input
modalities and context/output ceilings replace the parent's model capabilities,
and target pricing is owned by the binding rather than looked up by a model
string returned in the response.

Resident collaborators retain their prepared binding until the existing retirement
or source-policy rebuild boundary. Reuse compares policy, exact saved binding and
reasoning; capabilities are revalidated when the binding is prepared again. Hosts
must retire or rebuild execution at their normal safe boundary when a live binding's
capabilities or authorization change; this adapter does not poll providers or
refresh credentials on every model request.

Tool working memory uses the session's configured storage directory and obeys
`persistSession: false`. Shell cwd/environment, todos, goal state and file-read
checks survive retirement. Background shell resources can be borrowed from the
collaboration owner so retiring an SDK execution object does not kill a command
or lose its output. Explicit interruption still stops those resources; final
host disposal releases them.
