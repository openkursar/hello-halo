# Session transcript journal

The Rust owners are `crates/halo-core/src/history/` and the session execution
modules in `crates/halo-core/src/core/`. Node history helpers in
`bindings/node/native/history.ts` delegate to native operations; public transcript
types live in `bindings/node/contracts/core/transcript.ts`. Paths here are
SDK-relative. The format below is shared by direct and Worker sessions.

A transcript is an append-only JSONL journal. The main session and each collaborator
have separate files. Conversation messages preserve UUID and parent UUID links
in write order; metadata annotations point to the preceding message without
advancing this conversation chain.

Completed assistant blocks are appended before their tools become eligible to
execute. Each block keeps the UUID exposed by the live stream. Blocks belonging
to one local response attempt share `responseUuid`; provider message IDs are not
used for grouping because providers may reuse them. Execution checkpoints reject
on append failure. Completed tool results are recorded independently of public
iterator consumption, including cancellation cleanup.

A failed append cannot advance the parent UUID. If a tool-result write fails,
the live session and public stream retain the known business results, and the
turn ends with an explicit storage error. These results have no durable resume
anchor. Uncommitted search results become errors and grant no new tool access.
Restoration can only report the recorded call's unknown outcome; it cannot infer
an external effect whose result was never saved.

Streamed `assistant` records contain block content but omit `message.usage`.
Finalization appends one `assistant_metadata` record with the same `responseUuid`
and the final response ID, model, usage, stop reason and stop sequence. This record
has no content. It avoids copying the entire response and prevents cumulative
usage snapshots from being counted once per block. Metadata writes are advisory:
failure is logged, but does not prevent the tool results from being recorded.
Legacy whole-response assistant records retain their existing format and usage.

History restoration joins consecutive assistant blocks only when their local
response and agent scope match. Metadata does not enter model history. Resuming
at a public block UUID stops at that exact block. Paginated transcript reads count
only visible messages and merge final metadata into the last included assistant
block for its response; they do not produce an empty metadata bubble. Readers may
look past the end of a page through non-message metadata, within the existing byte
budget, but stop before the next visible message. A page ending before a response's
last block does not inherit that response's usage.

Local commands (`/help`, a `/compact` with nothing to reduce, host local commands)
add no conversation record, but their events carry the session ID. When one is
consumed while live history is empty and no journal file exists, the writer first
appends one `empty_history` record: session metadata and a UUID, without a message
or tool-context prefix, so readers that predate it skip it. A journal whose only
conversation evidence is this record restores as an empty history, including under
strict resume, with the tool-context format a new session adopts;
`readSessionToolContextMode` reports `deferred`. Any later user, assistant,
checkpoint or compaction-boundary record, readable or not, or an unparseable line
ends that status, and a missing journal or one without the record is still refused.
Like any saved session it is listed, can be forked, and is chosen by `continue`
when it is the newest. Sessions without input, with history or without persistence
write nothing; a failed write is logged and marks the journal incomplete.

A top-level `mediaVersion` field marks a newer image representation. This reader
supports no version of that representation. Resume (including non-strict resume),
message pages and forks that encounter it fail with `UNSUPPORTED_MEDIA_VERSION`.
Hosts must request an upgrade rather than retry with a fresh session. Writers
using that representation put the marker first on every subsequent journal
record, so a bounded tail and even a truncated record can identify it.

## Optional input origins

With input observation enabled, a user or result record may carry `inputOrigin`
alongside `message`. Checkpoints may carry `inputOrigins`, a sparse list of
`[messageIndex, origin]` pairs outside `messages`. Version 1 origins describe
UTF-16 host ranges without references, result block categories, a summary or
skill kind, or the recovery layout (directory and definition byte lengths plus
the estimated share of embedded guides). They contain no extra message text,
tool names, host references or runtime handles. The reader accepts at most 64
host ranges or 1,024 result positions per record, within a retained budget of
8,192 origin parts. Up to 1 MiB of ordinary origin fields is budgeted separately
from retained conversation bytes, regardless of the current observation setting.
Physical line, checkpoint and tail limits are unchanged. Grouping remaps result
positions. Missing, incompatible or
invalid metadata cannot invalidate conversation history or authorize tools;
changed or ambiguous positions lose their attribution. Disabled observation
builds no origin index. Public pages and model messages omit these fields.

## Compaction checkpoints

Main-session results are recorded once per batch. The public stream emits one
result per user frame, all sharing the durable batch UUID; individual results
are identified by `tool_use_id`. That UUID anchors the whole committed batch. Forking at a
completed search result therefore includes its committed discovery; the preceding
assistant-call checkpoint does not. A fork or explicit resume boundary saves its
inherited history in a strict checkpoint before new work, so reopening the branch
does not depend on the source session's later records. The same strict initialization
checkpoint transfers nonempty in-memory retirement history to a newly durable
owner before preparation succeeds. A failed write refuses preparation without
requesting model work; ordinary journal-backed continuation adds no full-history
checkpoint.

Clearing a discovery-format session uses the same strict checkpoint ordering:
save a fresh baseline first, then replace live history and discovery state. A
failed reset keeps the previous state. The original journal is never deleted,
and a reset requires no model request.

Compaction appends a private `compact_checkpoint` record with `checkpointVersion: 1` for legacy history,
`uuid`, `summary` and `messages` (the complete reduced model history). The usual
session, timestamp, sidechain and parent UUID fields remain present. The checkpoint
annotates the preceding conversation record without advancing its UUID chain.
Original messages are never removed or rewritten. Public transcript pages, even
with system messages enabled, do not expose checkpoints or count them as chat.
Compaction context (local collaboration state and `PreCompact` hook text) carries
private `compactionContext: 1` metadata alongside `isMeta: true`. It survives the
checkpoint for replacement at the next compaction but is removed from provider
requests. Text that merely resembles a reminder is not treated as compaction context.

Tool-discovery history uses `checkpointVersion: 2`. Its messages include a
self-contained, versioned tool-context baseline followed by any retained discovery
deltas and original call wrappers. Definitions are verified before installation;
missing or invalid tool state cannot downgrade a new checkpoint to legacy history.
Legacy version 1 remains readable and cannot carry tool-context metadata.

Ordinary messages carry private `toolContext` fields for baselines, committed
discoveries, presentations and call origins. Presentation references identify
complete definitions and guides actually delivered by a successful search,
including an explicit re-display that creates no new discovery. They never grant
tool access. A direct-call marker preserves an eager call's original form if a
later configuration makes that tool deferred. Once a writer enters this mode, its JSONL records
start with `toolContextVersion: 1` for the legacy representation or `2` for
object-argument calls and format recovery receipts; `toolContextRecord` distinguishes records
that require private metadata from ordinary work messages. A resumed owner marks
the writer before appending, without rereading the file. This keeps the mode
detectable in a bounded tail even when the original baseline is no longer there,
and losing a required private field cannot resemble a legacy record.
The reader accepts both record versions. Version 2 call origins retain the original
argument envelope and, when local format recovery was used, its raw input and
normalization steps. Restoration decodes that receipt through the same bounded
admission decoder and checks it against the recorded target and execution input.
Version 1 origins keep their strict legacy JSON-string contract. Existing files
are not rewritten; older SDKs that do not recognize version 2 must refuse these
records rather than treating them as legacy history.
Tool-context metadata is limited to 8 MiB per grouped record, using the same
validation for live retention and restoration. Completed assistant blocks reserve
that budget before checkpointing or tool admission. A refused later block cannot
replay completed tools or discard their known results. Invalid result metadata
withholds uncommitted discoveries while retaining completed business results.

Reader grouping merges private fields alongside completed blocks and tool
results, respecting each public message UUID. Public transcript pages omit the
private fields and internal directory notices. Final response-accounting records
do not repeat call origins.

Host hooks may surround a search payload with ordinary tool-result text. The
execution owner records that envelope only for the internal search instance;
settlement accepts the exact original payload within it, with the complete
result still subject to character and UTF-8 byte limits. Optional presentation
offsets identify the JSON span in UTF-16 code units, allowing checkpoint dedup to
verify definitions without interpreting surrounding host text. Bare payloads
keep their original metadata shape. Replaced or truncated payloads do not commit.

Parallel searches reconcile after their output hooks settle, in result order.
Only the first surviving delivery of a definition emits its discovery delta.
Later ordinary matches become references; explicit re-displays retain the full
schema with presentation metadata alone. Failed or unsettled results cannot own
a discovery or suppress a later successful definition or guide.
Cancellation during a search's output hook records a bounded error instead of
the unaccepted schema text. Completed business-tool results retain their normal
cancellation semantics; discovery is internal readonly state, not an external
effect that must be reported as completed.

Compacted baselines retain prior definition versions privately only while a
retained call origin or presentation references them. These historical definitions are neither
model-visible recovery instructions nor renewed discovery or execution grants.
Rejected calls carry their own record, so a direct call refused by the runtime
does not masquerade as a successful normalized call with missing metadata.

Before candidate size and progress checks, compaction keeps one current baseline
and removes redundant internal baseline attachments. A baseline on a real user
message is stripped without dropping that message's body. Retained old discovery
deltas cannot restore a definition absent from the current snapshot. The recovery
attachment omits schemas already delivered completely in retained search results,
verified against presentation metadata and the exact payload; a missing guide is
restored independently. The private snapshot still holds every current definition,
so a later compaction can restore it after those search results leave the tail.
`baselineAttachment` distinguishes disposable SDK notices from user or summary
messages carrying the same metadata. Only an explicitly marked attachment may
be removed or omitted from public history. Empty recovery state attaches to the
existing summary instead of introducing an empty model message; the summary body
survives later checkpoint reconciliation.

A damaged tool context, or one whose baseline fell outside the bounded history
read, refuses resume even without the optional strict legacy-resume setting.
A later valid, self-contained checkpoint can establish a complete recovery state.

`QueryLoopOptions.onCompact(messages, summary)` is an async durable-checkpoint
callback. The loop awaits it before installing reduced history, invoking the
synchronous `onHistoryCompacted` callback, or emitting `compact_boundary`.
Sessions and collaborators use their existing serialized write queues with strict
error propagation. A failed checkpoint does not install the candidate history;
cancellation before checkpoint submission leaves the original history unchanged.
Once the write succeeds, the loop installs that same checkpoint even if cancellation
arrived during the append, then settles cancellation before another model request.
This keeps disk and live history consistent; original records remain recoverable.
Generic history rewrites still use only `onHistoryCompacted`.

Restoration replaces active history only after a complete, valid checkpoint has
been parsed. Checkpoint messages are already grouped: neither pre-checkpoint
responses nor later responses may merge into them. Subsequent ordinary records
append normally, and an explicit earlier public message UUID still restores the
original prefix. Invalid, unsupported-version or truncated checkpoints count as
damage without clearing the previously readable history. Legacy Claude Code
`system/compact_boundary` followed by summary records remain supported.

Checkpoints are limited to 4,096 messages and 16 MiB of encoded JSON per record,
including the version prefix, metadata and final newline. A size refusal reports
the byte count before any append; it is not a failed disk write. Session compaction
and journal-backed inheritance may submit a smaller candidate. Only the committed
candidate replaces live history. In-memory transfers with no other copy remain
strict. Original records are never trimmed in place. The checkpoint limit is below
the JSONL line limit of 32 MiB and the retained history budget of 64 MiB (which
accounts for two bytes per encoded byte). Normal tens-of-thousands-token summaries
fit within these bounds. Existing tail-read and retained-message limits still
apply; omitted records are reported rather than silently treated as complete.

Append completion is not an fsync or an exactly-once transaction with external
tool side effects. A process or machine failure between a tool effect and its
result record can still leave an unknown outcome; history repair must not invent
success or silently replay it.
