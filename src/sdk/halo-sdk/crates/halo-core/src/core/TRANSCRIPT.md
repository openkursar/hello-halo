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

## Session media

The writer stores canonical base64 image and audio content as immutable binary
files under `<session-id>/media/<sha256 of bytes>` before appending a reference.
The first such record and subsequent journal entries start with `mediaVersion: 1`.
Only direct media blocks and media in tool results are eligible. A private
`journal_asset` source holds the digest, decoded byte length and media type;
callers cannot supply references. Text, ordering, duplicate frames and cache
markers stay in the journal. Legacy inline content remains readable; a storage
failure falls back to inline data only within the record size limits.

With `boundActiveMedia` and `anthropicMaxRequestBytes`, persistent sessions can
release older media from live context beyond the transport ceiling before request
assembly. The latest image and audio remain eligible. Unpersisted and failed
journals cannot use this optimization. The original records remain pageable.

Tool-mode inspection needs no media I/O. Resume selects the checkpoint and tail
before loading assets, newest first within a separate 64 MiB encoded replay
window. Missing or damaged bytes become explicit notices, never newer versions
of files at the same path. Public pages load only selected media, subject to
page limits. `getSessionMessages` and `getArchivedRecordMessages` accept
`mediaBlock: 'omit' | number` with `limit: 1` and the message's `offset`. Only this
mode adds `SessionMessage.mediaBlockCount`. Use `'omit'` for text and the count,
then a zero-based index to restore one image or audio block in direct and nested
tool-result order. Other media sources become `{type: 'omitted', media_type?}`.
A single oversized message reports `HISTORY_MESSAGE_RANGE`; a page exceeding the
aggregate limit reports `HISTORY_PAGE_RANGE`. Invalid version-1 references report
incomplete history during resume and mode inspection. External input cannot
supply private references.

Resume, mode inspection, message and archive pages, and forks refuse an unknown
top-level `mediaVersion` with `UNSUPPORTED_MEDIA_VERSION`, including on skipped
rows and metadata they encounter. The leading marker identifies the version even
on truncated or oversized rows. Hosts must request an upgrade rather than start
an empty session. Nested fields with the same name are ordinary message data.

Forks publish their journal after copying the referenced assets;
copy or delete the session directory together with its journal.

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

Compaction writes at most 4,096 messages. Inherited history at a fork, explicit
anchor or owner handoff may contain more messages; every checkpoint must fit
both 16 MiB of encoded JSON (including metadata) and the 64 MiB structure budget.
A selected journal boundary that cannot fit reports incomplete history before
appending. Durable forks and anchored resumes preserve original media references
and store inherited inline media before the active replay window is applied.
Only selected inline records are reread and verified against their original bytes.
An unpublished fork rolls back only its own exclusively created media directory.
The compaction message count does not cap the number of ordinary records. Replay charges the
retained message tree, grouping keys and record storage against a 64 MiB budget;
the single-line limit is 32 MiB. Legacy inline audio and images use the separate
64 MiB media window. Older samples are released while streaming and replaced by
explicit notices, not by dropping their containing messages or tool results.

Unanchored recovery inspects at most the last 256 MiB plus a small scope prefix.
For large journals it searches backwards over just the newest 4 MiB for a complete
SDK checkpoint header and validates the candidate before skipping prior records.
A checkpoint outside this probe is still applied during forward replay.
If the candidate is damaged or belongs to another scope, forward replay of the
bounded window preserves the earlier readable history and reports the damage.
Explicit UUID reads still start at the beginning and stop at the requested record.
Strict resume and tool-mode inspection reject an omitted prefix as incomplete
unless a subsequent self-contained checkpoint supersedes it. Non-strict legacy
resume retains the bounded tail with an explicit omission notice.

Append completion is not an fsync or an exactly-once transaction with external
tool side effects. A process or machine failure between a tool effect and its
result record can still leave an unknown outcome; history repair must not invent
success or silently replay it.
