# Native SDK boundary

The SDK root is a Rust workspace. `crates/halo-core` contains the single
host-independent execution implementation and its owner tests. It has no
Electron, Halo application, Node or Node-API dependency. Language bindings depend
on this core; the core never depends on a binding or consumer application.

`bindings/node` contains the Node package's TypeScript contracts, callback and
object adapters, Worker transport and browser-safe collaboration protocol.
`bindings/node/native` is a Node-API facade, not another Agent implementation.
`bindings/node/crate` converts those calls into core operations. The package's
existing public entry names and compiled `dist` layout remain stable.

A new language binding supplies host capabilities, callback delivery, event
consumption and cancellation through the core's existing `HostBridge`,
`EventSink`, `HostServices`, session and callback-channel interfaces. It must not
copy the model loop, tool implementations, transcript journal or Harness.
JavaScript-specific identity and UTF-16 compatibility remain binding concerns;
ordinary model messages and tool arguments keep their existing JSON contract.
No speculative Java, Python, Go or network transport is required by this layout.
Browser consumers of collaboration protocol helpers do not load a native binding.

The default package entry routes execution and computational helpers through this
facade. The optional Worker entry runs the same core in its worker's JavaScript
environment; it does not select another execution implementation. Public runtime
exports retain their existing signatures, and the `module-sync` and `import`
conditions resolve to the same module instance.

`NativeRuntime` accepts standard `providerConfig` on sessions and one-shot
queries. It constructs that provider before the optional setup module, matching
the Worker runtime's preparation order. An explicit configuration overrides the
legacy Anthropic credential path; an incomplete configuration fails before
session creation instead of selecting ambient credentials.

Providers preserve the caller's image payload by default. Hosts own compression
and can opt into `anthropicMaxRequestBytes` on sessions using the built-in
Anthropic transport. Only the outbound copy is reduced, at the serialized JSON
boundary, including on bounded pre-output HTTP 413 recovery. History and other
providers are unaffected. Image format validation and bounded tool-result
ingestion remain separate concerns.

The JavaScript facade owns JavaScript callbacks and public iterator objects.
Pure redaction helpers use an explicit versioned wire document into `JsValue` and
`JsText`, preserving lone UTF-16 code units and non-finite truncation limits.
Header values remain caller-owned references; only header names and reference
indices cross this boundary. JavaScript retains ordinary property enumeration
and assignment semantics, while the core owns masking and truncation decisions.

Scalar token estimation, tool-result truncation and cache-boundary splitting use
direct Node-API UTF-16 strings. Their core algorithms share borrowed UTF-8 and
UTF-16 views; ordinary internal UTF-8 calls do not first copy the entire input
into code-unit arrays. This boundary preserves lone units and embedded NULs. It
returns UTF-16 ranges for cache-boundary splitting so the facade can retain slices
of the original prompt without copying both results through Node-API. It does not
change the separate message, tool-payload or history transport contracts.

The public XML tool-call parser uses the shared UTF-8/UTF-16 JSON grammar and
returns typed text and values. Parameter own properties and the resulting
prototype travel in separate, explicit control fields; JavaScript restores the
object shape without interpreting model-supplied keys as transport markers.
The existing model-message parser still projects own properties into its JSON
domain and rejects text that this boundary cannot represent. That projection
does not establish lossless message, tool or history transport.

Model arguments and retained transcript messages use plain JSON semantics.
Literal business keys matching private transport markers remain ordinary data
through policy callbacks, execution, provider history and resume. Model JSON
parsing preserves JavaScript numeric semantics within that domain and rejects
unrepresentable values; model argument JSON has a bounded nesting depth. Encoded
configuration options and public scalar helpers retain their separate contracts.

`HostBridge::call_data` declares a lossless callback boundary separately from the
legacy JSON callback path. Hosts must implement it explicitly; unsupported hosts
return an error instead of narrowing data to JSON. Operation IDs and callback
methods belong to the private control envelope. Payload keys cannot create
callbacks or signals. Host errors can retain a typed data payload alongside the
metadata used for retry and error-reference routing. This capability alone does
not make legacy session or history callers lossless.

Public MCP clients retain caller-owned arguments, tool definitions and response
objects in JavaScript; only protocol metadata and operation-scoped reference
receipts cross the typed boundary.

The public in-process MCP bridge likewise keeps schemas, arguments and raw
results in JavaScript. An asynchronous call returns an explicit reference receipt;
its synchronous Node formatter borrows the original values only for that call.
Core chooses content branches, feedback and image limits, while Node performs the
selected property accesses, coercions and `JSON.stringify`. Borrowed values and
their JavaScript environment never cross an asynchronous boundary.

The core owns execution history, accepted input, tool working state and task
cancellation. A callback request identifies one session-owned operation; its
cancellation travels back to JavaScript so stopping Rust's wait also stops the
host operation. Public stream envelopes and callback control envelopes cross a
bounded channel. Neither layer holds a second authoritative conversation history.

Live input is accepted synchronously under the core inbox lock. The acceptance
receipt establishes ownership before JavaScript returns. Consumption and
withdrawal receipts release the corresponding callback records exactly once.
Closing refuses new input before cancelling execution, and disposal waits for
resource and transcript cleanup.

Native execution uses a shared asynchronous runtime, not a process or thread
pool per session. Tool and collaboration state is session-owned. File lock
coordination may span sessions, but does not hold conversation content or policy.

`HostServices` carries environment-scoped search and HTTP trust capabilities;
execution resource activity remains separate. Node owns one trust-material store
per environment, and collaborator owners capture that capability when created.
Retiring a parent cannot select another trust source for its children. HTTP clients,
credentials and request state remain with their execution or provider owners.
Node updates certificate material on its own thread before HTTP work; a changed
trust generation affects later client preparation. This adds no JavaScript
constructor parameter. Where Node cannot enumerate its default CAs, the existing
native trust source remains in use, and verification must state that compatibility
limit explicitly.

The build script emits a platform-qualified `.node` library and a manifest with
its source identity. Native loading errors are explicit; the loader has no
fallback runtime.

TypeScript source tests load the SDK's `dist/native` library only after its build
identity matches the current native sources. The source loader and builder share
one fingerprint implementation. Compiled package loading reads the manifest and
library identity without scanning source files.

The package build retains the JavaScript dependency closure of every declared
runtime entry and the Worker dispatcher. Retired executable JavaScript and its
source maps are removed; declarations remain available for the public contracts.
The native manifest, platform libraries and license notices are explicit assets.
Unclassified dynamic module loads stop the build before pruning. Host setup
modules remain absolute file URLs supplied by the embedding host, and the
collaboration protocol entry is checked independently for browser compatibility.


The session actor and the public low-level generator share `core/loop_runtime`.
`LoopOwner` supplies input, accounting observations and persistence callbacks;
the loop does not fabricate a session or journal for an external owner. Completed
blocks cross the owner's checkpoint before their tools start. A consumer closing
its iterator still allows completed effects to reach the owner's result callback.
The low-level generator acknowledges each yielded frame on the next pull, so a
caller returning after initialization cannot accidentally start a model request.

Shared JavaScript contexts refer to narrow Rust cost and file-read stores. A
cost store belongs to one loop run; file-read state belongs to its execution owner.
Retaining a context after a tool finishes does not redirect it to another tool or
a later run. Caller-supplied maps and services keep their JavaScript ownership.

Skill catalog views use the execution instance's initial identity and effective
Harness scope. Rust selects and retains each metadata snapshot; JavaScript keeps
one immutable array, entry and source view until that owner retires. Session
release notifications reuse its activity callback, including for retired children;
loop and standalone callback scopes release their views when closed. These views
retain no session, callback transport or conversation history.

`HostServices` groups environment-owned capabilities supplied before execution:
the search pool and immutable HTTP trust material selected by that host. Node
creates this capability scope independently for each JavaScript environment;
children inherit their owner's scope. Session resource activity remains separate,
and HTTP clients, credentials, requests and cancellation remain execution-owned.
Host trust is supplied as data, never added to model options or conversation
history. A host's explicit empty trust set is distinct from an absent capability.

Public compaction operations return private origin receipts for retained history,
attachments and callback-created messages. The JavaScript facade uses those
receipts to preserve caller object and array references. It retains references
only for the operation, without another authored history payload. Internal
compaction uses the same origins to track retained replies across index changes;
a checkpoint transformation that clones messages clears their prior identity.

Low-level loop discovery handles share Rust state with their execution owner.
A catalog change creates replacement state, so a handle retained from an earlier
callback continues to refer to that earlier catalog. An unchanged catalog reuses
its existing handle. The JavaScript facade supplies public object identities and
the caller's tool references; discovery decisions remain in the core.

Harness templates and resources are classified under `halo-core/src/harness`.
Each execution resolves immutable shared templates for its current model; cached
source data and pending errors retain their provenance rather than another model's
rendered feedback. Build-generated JavaScript baseline assets serve synchronous
constants and error classes without loading a native library or maintaining a
second authored text source. Native model execution uses the resolved Rust catalog.
Catalog paragraphs may supply exact-model wording. The build assembles these
variants from shared paragraphs, so changes to shared guidance reach every model.
Caller overrides take precedence over both model-specific and generic SDK defaults.
The public text catalog continues to expose the generic wording.
Skill invocation and recovery envelopes, and MCP wire feedback, use fixed
protocol resources borrowed from the immutable baseline. Model wording overrides
cannot change those parsed structures; wrappers consumed only by the model remain
templates.

Ordinary sessions acknowledge the `running` and `init` admission boundaries when
the iterator advances. Input remains queued until the running boundary is consumed,
and a model request cannot start while the consumer is paused at initialization.
Tool progress and tool-authored messages use the same consumption acknowledgements;
returning at a tool announcement cancels its pending execution. Token stream events
continue through bounded asynchronous queues without a synchronous acknowledgement
for every token. Replacing or returning a session iterator drains its cancelled
boundary before another reader can observe a later turn.
Replacement cancels the old turn before waiting for a pending JavaScript read to
return. Concurrent replacement requests admit only the latest reader. Rust claims
queued input and updates stream/running state under the same inbox lock; an
interruption observes the old state before cancellation can finish that actor.
This prevents a second terminal boundary from ending the replacement reader.

Node liveness combines execution and owned-resource activity independently. An
idle listener holds neither reference. Preparation, interruption and closing keep
short delivery receipts until their observable boundaries reach the JavaScript
owner. Resource cleanup finishing does not release the final error or closed
delivery prematurely. Forced environment shutdown cancels these receipts directly.
Background output pipes and persistent transports retain their own resource
leases; a model turn becoming idle cannot release another resource's reference.

Session closure and physical process retirement have distinct completion points.
Logical closure stops admission, marks background tasks stopped and flushes the
session. An opaque retirement handle owns only process registries and transport
close jobs, so natural cleanup does not retain conversation history. Node retains
that handle until cleanup finishes and aborts it when its environment exits.
The Worker and host runtime force and await their own handles after flushing,
within their existing shutdown deadline. Native process counts remain separate
from JavaScript child-process handles; only the Rust owner may signal or reap its
processes. Public raw MCP transports retain their original close grace period.

Session tool-result frames await consumer advancement before the next model
step consumes live input. A live input remains withdrawable while the consumer
handles that frame. Ordinary sessions do not emit another user replay frame for
these host-owned inputs; low-level query owners retain their replay contract.

## Execution usage events

`usageEvents: true` adds versioned system frames to the existing execution
stream. Receipts do not enter model history or the journal and are not an
accounting replacement for the existing turn result. Receipts use spare output
capacity without waiting for consumption. Under backpressure a receipt can be
dropped rather than delaying tool completion, callbacks or cancellation. No frame or correlation
header is generated by default. Native HTTP adapters record provider-reported
usage before normalizing missing fields. A non-2xx JSON response contributes only
its top-level `usage` counters to that attempt, not fields from the embedded error.
Custom providers expose only what they report at their SDK boundary, not any
internal HTTP traffic or retries.

With `usageEvents: true`, a successful direct request may also carry
`usage_estimate` for missing input or output. These positive local estimates are
separate from `usage_raw`, result usage, pricing and context calibration. A
reported zero is authoritative; a reported total suppresses both estimates, and
positive cache counters suppress an input estimate. A correlated transport leaves
estimation to the receiving proxy. Failed, cancelled and refused requests retain
only reported counts.

`file_change` and `file_change_identity` require `usageEvents: true`. When the producing attempt is known,
its `request_id` and `attempt` match the corresponding `tool_outcome`. Use the
request identity with `tool_use_id` and `operation_index` to distinguish writes
when a provider reuses a call ID.

`inputProfile: true` independently opts in to request, tool and skill receipts. It
never enables file receipts or wire headers. `session.setInputProfile(enabled)` changes subsequent
requests without replacing a session. `request_attempt` keeps `v: 1`; optional
`input_profile.version` and `estimatorVersion` evolve independently. Read the
profile only for supported versions. `basis` identifies the SDK handoff (native
Anthropic, OpenAI-compatible, or the custom callback), not a proxy's later send.
Category tuples are `[category, estimate]`; a source tuple is `[category, ref,
estimate, repeated, first, unknown]`. The last three amounts partition that
estimate. After a gap in observation, the next submitted system segment has
unknown repetition; subsequent unchanged submissions count as repeated.
A category minus its named sources is its unattributed balance. Neither
estimate is provider usage. Media without a reliable text equivalent is excluded
and marked partial. `usage_raw.total` is independent evidence, not a new addend.

Hosts may supply `systemPromptSegments` for a replacement string or preset append,
and `inputSegments` in send options. Offsets are half-open UTF-16 ranges within a
text block, sorted by block and offset, at most 64. Positive references belong to
the host; negative references identify tools and skills within this runtime
instance via `source_ref` on their receipts. A lost mapping does not authorize a
name guess. When both observation and persistence are enabled, the journal may
retain bounded category and layout metadata alongside existing records. No source
reference, name mapping, submission history or extra message text is persisted.
The provider never receives observation metadata. On resume, verified categories
survive without their old references. Unattributed prior text is `history` with
partial coverage; a host-declared `history` range is an explicit handoff. Unlabeled
current application input is `unknown`. `protocol` covers message framing and
adapter-added notices, including prompt-mode tool result and error wrappers.
A template that repeats a nonempty result body has partial coverage.
`reminder` covers system notices, and `mcp_directory`
identifies the tool directory separately from declarations and guides.
A tool's `result_tokens` estimates text observed
before the generic result budget and output hooks, not later input contribution.

`source_run` identifies the execution stream instance, `source_seq` its logical
request allocation order. Retries reuse both; gaps do not prove a billable send.
`usage_dropped`, when present, counts intervening unavailable receipts. A stream
that ends under pressure may have no later receipt to carry its final gap.

Each logical model step allocates a new request ID. The native adapter advances
its attempt number only when it submits a request to the transport. Provider
transport retries, model fallback and loop recovery preserve that step's ID.
Compaction uses distinct IDs for distinct summary segments; `compact_boundary`
identifies the final successful segment. A provider response that requires loop
repair is still a successful transport attempt if it was delivered intact. An
Anthropic refusal retains its reported usage and is not retried even if the
stream disconnects before the final message-stop event.

When usage events are enabled, optional wire correlation is limited
to the explicitly configured origin of a literal loopback HTTP(S) address, with
no redirects, proxies or transport-library retries. A standard provider on any
other origin can still emit usage frames without receiving those headers.

Tool outcomes distinguish admission refusal, execution and cancellation. Skill
load frames omit instruction text and arguments. An SDK Write or Edit can emit
an exact `file_change` line delta after a committed change. A comparison beyond
the native work limit emits `file_change_identity` instead, with the same file and
operation identity but no line counts. Zero in `file_change` means a measured
zero. Undecodable text still emits no receipt.
A file frame delivers its path in memory
and leaves sanitizing and storage to the consumer. Background command launch is
an outcome of the tool call, not a verdict on the later process. Native Bash
settlement distinguishes observed exits from unconfirmed starts or stops. A
timeout does not prove that a process stopped. Receipts omit commands and output. TaskOutput references the task only after the registry
resolves it. Host-owned processes do not supply native settlement receipts.

`onBackgroundTask` consumes those receipts instead of the session stream and can
observe them between turns or during orderly close. A fast child can settle before
the consumer sees the launch frame; the task ID joins them without prescribing
arrival order. Delivery is best effort under backpressure or forced teardown and
never holds process cleanup open.
