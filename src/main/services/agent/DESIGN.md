# services/agent — Agent Engine

> The largest single subsystem in the main process. Wraps a Claude Code-compatible SDK protocol into a session-oriented, stream-driven, MCP-aware engine that drives every conversation in Halo. Halo SDK is the default engine. The shared session/event contract retains Claude Code-compatible shapes; optional engines adapt at their own boundary instead of changing the main flow.
>
> Read this file before touching anything under `src/main/services/agent/`.

## 1) Core Responsibilities

| Responsibility | Primary file(s) | Notes |
|---|---|---|
| Session lifecycle (create / reuse / destroy / batch-invalidate on config change) | `session-manager.ts` | Largest file. V2 Session model. Registers callback on `config.service.ts` to auto-clean when API config changes. |
| SDK stream → Thought[] translation | `stream-processor.ts`, `delta-coalescer.ts` | Second largest. Incremental push, partial tool calls, interruption recovery. Token deltas are published through the coalescer (see §3). |
| Model-call telemetry | `model-call-telemetry.ts` | Shared observer fed raw frames by both stream consumers (chat and headless runs); emits one `llm.invocation` per call with the engine. Calls settle per message id at turn end, so interleaved sub-agent frames are ordinary calls; synthetic frames are skipped. `modelName` is the call's `message.model` when present, else the session display model. A consumer never emits this event itself. |
| SDK invocation & configuration | `sdk-config.ts`, `resolved-sdk.ts`, `cc/`, `codex/`, `dsh/`, `halo/` | Provider selection, model resolution, SDK option assembly through two named entries (`buildUserSessionSdkOptions`, `buildInternalTaskSdkOptions`; see §11). Alternate SDK engines are loaded only through `resolved-sdk.ts`; engine-specific translation is isolated under `cc/`, `codex/`, `dsh/` and `halo/`. |
| User AI settings | `user-agent-settings.ts` | The one reader of the user's global AI settings for a session (`maxTurns`, `disabledTools`, digital-humans switch). Entries never pass them. See §11. |
| Thinking depth → engine options | `reasoning-effort.ts` | Combines a picked level (conversation / digital human / API send), the per-request thinking flag and the per-model effort level into `effort` / `maxThinkingTokens` / Codex `model_reasoning_effort` / the router's picked level. Every SDK call site goes through `applyReasoningEffort`. See §9. |
| Engine availability probe | `engine-availability.ts` | Detects runnable engines (Halo manifest + entry file, a selected external CC installation, selected external Codex installation, interpreter version for dsh). Bundled packages are cached per process; external launch checks use the runtime service's file-stamped cache. Startup checks only the requested external engine, never discovers installations, and preserves unavailable external preferences. Settings asks for all descriptors (`agent:get-engine-availability`); Codex uses bounded known status there without launching a probe. |
| System prompt composition | `system-prompt.ts` | Space context, conversation context, tool availability injection. `buildKnowledgeSection` is exported separately for creation-time append. Every engine retains its own native guidance: `buildSystemPrompt` yields the same Halo product context, and user-facing session prompts wrap it with `toEngineSystemPrompt` into `{ type: 'preset', preset: 'default', append }`. Explicit raw strings remain complete replacements for internal tasks. Code that later extends or reads the prompt goes through `appendToSystemPrompt` / `hostSystemPromptText`, never assumes a string. A digital human with its own instructions passes `ownIdentity`: the one identity line ("You are Halo, …") becomes "You run in Halo.", so asked who it is it answers as its instructions say; everything else stays Halo's. In server mode it tells the AI to place deliverables under the working directory so the remote user can open them. |
| Knowledge context resolution | `knowledge-context.ts` | Conversation `knowledgeBaseIds` → injectable `KBReference[]` (agent→tlon dependency collector). Cheap id-only variant feeds the session knowledge fingerprint. |
| Space memory | `space-memory.ts` | Space chat's shared memory (platform/memory, scope `space`, per-space settings): the shared compact format, recording policy, file paths and conversation author tag appended to the Halo system prompt, plus the write guard at session setup, the bounded memory block on a new conversation's first message. Whether memory was on is passed as `SessionGates.creationContext`, so a session warmed before the setting flipped is rebuilt. Every concern that watches tool calls adds its hooks with `addSdkHooks` (sdk-config) — never by assigning `hooks`. Consolidation is not here — `services/memory-consolidation` listens for turn ends. |
| Tool-owned messages | `tool-message-handler.ts` | Nested tool records and external background-command progress. |
| Permission gating | `permission-handler.ts` | AskUserQuestion, and the optional `ToolGate` a caller supplies for calls the engine left undecided. Knows nothing about what a policy says — only whom to ask. |
| MCP server routing | `mcp-manager.ts` | Registration, discovery, per-session MCP bindings. Owns the shared status cache (`agent:mcp-status` broadcast). |
| MCP connection probe | `mcp-probe.ts` | Native initialize+tools/list handshake via `@modelcontextprotocol/sdk` — no agent session, no token cost. Classifies failures (401→needs-auth, refused/timeout→failed + `errorDetail`). Triggered by app lifecycle events (install/resume/spec-update, wired in `apps/runtime`), by SDK-reported `failed`/`needs-auth` (stream-processor follow-up), and manually via `agent:probe-mcp` IPC. A probe that connects also clears the server's CC auth record, and lets sessions that reported the server failed rebuild (see §2). |
| Stored session removal and carry-over | `stored-session.ts` | Deletes what the default engine stored for one session — `<config dir>/projects/<project dir>/<id>.jsonl` and its `<id>/` folder — for a session that will never be resumed (apps/runtime's run transcript retention); and, when a space's working directory changes, copies a folder's stored sessions to the new folder's project dir (the engine's own name: resolved, NFC, cut at 200 with its Node hash), a newer file winning (staged beside it and renamed over it, so a cut-off copy never stands), folders merged, nothing moved. Only the configured config dir is looked in. The Halo SDK also uses the session's configured directory. Codex and dsh store sessions elsewhere and are not covered. |
| Engine or account that cannot run here | `engine-error.ts` | `engineErrorDetail` adds `errorType: 'engine_unavailable'` to a chat's error event when Claude Code is missing or a Claude Code login account meets another engine; the chat's `EngineRecoveryNotice` then offers setting up Claude Code, moving the conversation or digital human to an engine that can run, or another account. `isEngineSetupError` lets an IM reply say only "try later" (`apps/runtime/im-error-reply.ts`). |
| Missing or left working directory | `working-dir.ts` | `WorkingDirectoryUnavailableError` (folder + space in its fields, never in its message, which travels to team leads and memory summaries), thrown by the spawn check in `sdk-config.ts` and by apps/runtime's environment check; `workingDirErrorDetail` turns it into the chat error event's `errorType: 'working_dir_unavailable'` + `workDirIssue`, which the chat shows with a change-folder button. The space controller changes a folder only when `session-manager.ts` reports nothing in the space running (`isSpaceBusy`) and no session of it asked for while the old folder's sessions were copied (`countSessionAcquisitions`, counted on every acquisition); then `retireWorkingDirs`, after which session acquisition refuses that space's sessions in the folders it left with `WorkingDirectoryChangedError` — a turn that read the old folder just before the change is sent again rather than run where nothing will read it. In memory only — after a restart no such turn exists. Deleting a space goes the same way: refused while `isSpaceBusy`, then `closeSpaceSessions` closes the space's idle sessions and waits (bounded) for their engine processes to exit, read from the engine-neutral `V2SDKSession.pid`, because Windows will not remove a folder a live process works in. |
| Refused local connections | `local-connection.ts` | Engines reach every model through the router on 127.0.0.1; security software that filters per program can refuse the engine's process while the app gets through. `explainEngineError` turns the engine's bare EACCES/EPERM (Claude Code, Node, and the halo engine's `fetch failed (EACCES)`) into what happened and the program to allow — applied to every turn error (stream-processor) and run error (apps/runtime `execute.ts`); every engine reports a failed model call as an error result, never as a thrown exception, so those two places see them all. The program path is local: a surface outside this computer (IM) tests the text with `isRefusedLocalConnection` and says it without the path. `checkChildLocalConnection` makes that connection from a child process for Run diagnostics. |
| CC MCP auth state | `mcp-auth-state.ts` | Removes stale OAuth records CC persists under `CLAUDE_CONFIG_DIR` after any 4xx from a URL-based MCP server. Such a record has no expiry and makes CC skip the server entirely, so it is cleared before session creation and after a successful probe. Mirrors CC-internal formats; a mismatch degrades to a no-op. |
| MCP for out-of-process engines | `mcp/` | Engine-neutral. `partition.ts` splits `mcpServers` into in-process instances and external records, normalizing the latter; `sdk-bridge.ts` publishes the in-process ones on loopback so a child can dial them. Each engine keeps only a renderer from the normalized shape into its own dialect — `codex/mcp-config.ts`, `dsh/runtime/mcp-plugins.ts`. Do NOT add a second bridge. |
| Skill delivery | `skill-availability.ts`, `engine-skill-links.ts`, `halo/index.ts`, `skills.ts` + `services/app-bridge` | Every skill, whatever its origin, is a file in the shared `.agents/skills` folders (older `.claude` folders are read too). At actual session creation Apps supplies the effective file catalog once. Halo SDK receives it explicitly: it waits up to 10 seconds for registration, cancellable with preparation; a missing or unreadable catalog becomes explicit empty, never autonomous disk discovery, and one generic `catalog-unavailable` system notice accompanies the first turn. Other engines never wait for the catalog. Codex reads the shared folders itself; dsh is handed the same roots by `skills.ts`; Claude Code reads only `.claude`, so the catalog entries outside its native roots (derived from the session's setting sources and config directory) are linked into one Halo-owned directory, `<Halo data>/skill-links/<hash>`, and passed as an extra directory. That directory is content-addressed by the linked set and shared by sessions; views no session has used for two weeks are pruned once per run, before this run hands any out, so a long session keeps its skills. Expired and incomplete views use the same cleanup: validate the fixed layout, unlink only links and Windows command copies, then remove empty directories without traversing skill targets. Unexpected entries are retained. Before first reuse of a stale view rejected for its layout, check the expected skill slots without following redirected containers. If a real directory occupies a skill link slot, preserve the entire view under `.retained-<uuid>` outside automatic cleanup and rebuild from the current catalog. Failed recovery omits the extra directory and retries on the next request. The view only names where each skill really lives; no file of the user's project or Claude configuration is written, and a build failure logs and starts the session without those skills. No notice names an engine. Command-line tool skills are ordinary static files delivered through these same paths. The pinned launcher view is not a skill root: its `TOOLS.md` describes the actual commands and guides available to that session. Known gaps: an engine that reads the folder itself ignores Halo's enable switch, and Codex does not see skills kept only in `.claude`. The notice travels as a `system/skill_notice` frame through the existing thought event and transcript paths, and its fixed code survives unloaded thought summaries. `apps/skills` owns resolution, `services/skills` owns files. |
| External message injection | `inject-message.ts` | Entry point for IM inbound / programmatic triggers to push messages into a session. |
| Session control | `control.ts` | Interrupt / pause / switch-model mid-session. |
| Conversation goal | `goal/` | Reads/sets the engine session's goal on the user's behalf (engines with `features.goal`; halo only). The engine owns and persists it; `goal/index.ts` routes to the live session (starting it like a conversation switch), `goal/draft.ts` holds the goal of a conversation with no recorded engine session id and `session-manager` seeds it into each fresh session (`goal` option). Model-side changes arrive as `system`/`goal_updated` frames, forwarded by `stream-processor` as `agent:goal-updated`. `agent:goal-set` starts no turn; a `goal` on the send request (space chat only) is set on the session right before that message is sent. |
| Outbound message composition | `send-message.ts`, `message-utils.ts` | User message assembly, attachment handling, token counting. |
| References and built-in tasks | `references.ts`, `prompt-text.ts` | A user message's `metadata.references` (places the user pointed at) and `metadata.task` (a code review started from the changes view) stay records in the transcript; the model reads them as the `<halo_references>` / `<halo_task>` blocks built here, between the canvas context and the image fallback. Every entry builds them through `formatTurnAttachments` / `formatReferencesBlock` (space chat, injection, digital-human chat and injection, run follow-ups), so a reference reads the same everywhere; a person's message to a team member crosses the team bus as text, so its block is written after the words before it leaves (`controllers/team-member-message.controller.ts`). A task's instructions are its owner's (`services/code-review` writes a review's and passes them as `AgentRequest.taskInstructions`, in-process only); the engine only frames them and knows nothing about what they ask. Text that is not the user's own (file names, terminal and conversation titles) passes `prompt-text.ts`, exported for those owners too, so it cannot end its line or block. No transport carries a task. |
| Non-vision image fallback | `image-attachments.ts` | For models without vision: persists pasted images into the space's `attachments/` dir (content-addressed, mirrors the conversation-dir layout) and replaces the outbound image blocks with a `<halo_attachments>` path block for the `ocr_image` tool. Vision models bypass it entirely. Broker-free by design — ensuring ocr_image is present is the caller's concern: `send-message.ts` auto-opens the OCR toolset (opener `system`, before session creation so the rebuild seeds the same turn); app chat (`apps/runtime/app-chat.ts`) seeds the OCR MCP server unconditionally. |
| Tool-result images as files | `tool-result-images.ts` | A tool result's images (Read of a picture, a screenshot) stay base64 for the engine; Halo's display copy — the Thought (`parseSDKMessage`, tool-owned messages) and the transcript line (`apps/runtime/session-store` writer) — gets each image written once by content and an `image_file` reference (`shared/tool-result-images.ts`) in its place, so events, memory and saves no longer carry it. The folder belongs to the record it serves: `<conversation>.images/` beside a space conversation (deleted with it; `stream-processor` derives it), and for digital-human, team and automation transcripts the folder beside the transcript, which `apps/runtime` owns and the chat entry passes down as `toolImagesDir` (consumer → `processStream`) so the step on screen and the stored line name one file — this module never derives an `apps/runtime` path. Inputs are never changed (the SDK message is shared); a folder that cannot be written keeps the image inline. `stream-processor` resolves the folder on the first image only. Older records keep their base64 and display as before. |
| Polling a running turn | `live-thought-changes.ts` | `getSessionState(id, { since })` answers a polling reader (the team workbench) with only the thoughts changed since its previous read, placed by index (`thoughtsDelta`). Changes are marked from the `agent:thought` / `agent:thought-delta` events the live view already depends on, from a reader's first incremental read on; the one change made without an event (a tool result drained after a stop) is marked by its writer. Without `since` the answer is unchanged. |
| Session consumption loop | `session-consumer.ts` | Persistent per-session loop over SDK turns; dispatches into stream-processor. Surface-agnostic — see §3.1. |
| Agent execution | `execution/` | The one way an entry gives a session collaboration tools (automation runs, digital-human chat and team-member turns): the work the session delegates, the input that reaches it, when it may finish, how it is stopped and the usage of all of it. Engine-neutral; the application layer supplies delegated work through `app-bridge`. A person's space conversation mounts its team server from the capability broker instead. See §4. |
| Model-request retries | `api-retry.ts` | Parses the engine's `system`/`api_retry` frame (same shape on Claude Code and the Halo SDK) into `shared/types/api-retry`, keeps the one pending retry on `SessionState.apiRetry`, and emits `agent:api-retry` (payload `retry`, `null` once a resent request answers or the turn ends). `stream-processor` drives it and voids the open blocks of an attempt the engine abandoned; `control.getSessionState` returns the pending retry with its remaining wait so a client arriving mid-wait shows the countdown. Never persisted. |
| Turn destination | `turn-sink.ts`, `conversation-sink.ts` | `TurnSink` is where a consumed turn goes (persistence + delivery). `conversation-sink.ts` is the space-chat implementation; `apps/runtime/app-chat-sink.ts` is the digital-human one. Both record a reply that ended before its answer was done as `metadata.ending` (`reply-ending.ts`, the same decision as the stream's end-of-turn notice). |
| Top-level orchestration | `agents.ts`, `index.ts` | Public surface; wires everything together. |
| Constants & shared types | `constants.ts`, `types.ts`, `events.ts`, `helpers.ts` | — |

`mcp/sdk-server.ts` preserves each tool's complete Zod contract through the MCP
SDK's JSON Schema converter, including nested array items and object fields.
Calls are validated against that same schema before reaching a handler; parsed
defaults and transforms are retained. Invalid input returns an MCP tool error
with its field paths, so the model can correct the request before domain writes.
Service descriptions and instructions are declared by the capability module and
retained on both the shared descriptor and instance. Worker serialization keeps
them; external engines receive standard `serverInfo.description` and `instructions`
in MCP initialization. Optional metadata never grants access or changes handlers.

Codex tool identities also have to survive the model protocol boundary.
`openai-compat-router/server/codex-responses-handler.ts` flattens a tool's
namespace and name for upstream providers, then restores the exact registered
pair on returning function calls. This applies to both Chat Completions and
native Responses streams: forwarding a Responses stream unchanged loses the
namespace and makes Codex reject the call before MCP dispatch. The return map
preserves the original namespace, including whether it ends in `__`; plain
built-in tool names stay plain. Native Responses rewriting changes only known
tool identities in streamed items and the completed response's output, preserving
reasoning, encrypted content and other event fields.

Conversation `engineId` remains its origin label. New records carry
`engineRoutingVersion: 1`, making that initial engine a reliable route even if
the first creation fails before a native ID exists. Old origin labels alone are
not reliable native ownership: prior releases overwrote a single session ID when
the global engine changed. Existing unbound sessions use the legacy default
baseline; the first live default change records it without scanning or rewriting
old conversations. `engineOverride` is an explicit future choice, while the
versioned `engineBinding` identifies the current native session. The generic
conversation update API cannot overwrite native ownership fields.

`engine-routing.ts` resolves and freezes each space conversation's engine before
credentials and prompts are prepared. A busy session keeps its engine through
its existing lease/input/team-task boundaries. `apps/runtime/engine-selection.ts`
applies the same rule to digital humans, IM and automation followups. Source,
engine and effective session-input fingerprints prevent unrelated in-flight
creations from sharing a session.

`shared/engine-source.ts` is the pure engine/account compatibility rule used by
settings and execution. Delegated CLI accounts require Claude Code. Codex accepts
only the OpenAI Chat Completions and Responses protocols supported by Halo's
Responses router; Anthropic and other protocols are refused before MCP setup or
process creation. Model identifiers are preserved, including Claude-named models
behind an OpenAI-compatible gateway. Every Codex request uses the selected
router descriptor; inherited vendor credentials and endpoint overrides are
removed. `source-compatibility.ts` reads source/provider descriptors for save-time
checks without refreshing credentials. A stored selection whose account was removed
is checked as the current account it runs on (the per-conversation selection rule
below); only an account chosen in the same save must still exist. API-key connection validation explicitly
uses Halo, independently of the default conversation engine.
For an explicitly declared Chat Completions or Responses backend, source capture
preserves its model identifier even if Anthropic has retired a model by that
name. Anthropic-protocol sources retain their existing retirement migration.

`engine-handoff.ts` plans native resume versus a fresh session with bounded,
engine-neutral history. The latter carries visible user/assistant text, completed
tool results, goals and file references as quoted user-level data. It never
replays tool actions or promotes a transcript to system instructions. Truncation
is explicit and names readable complete records. There is only one current
native binding, not a reusable old ID per engine; returning from B to A therefore
uses the latest Halo record. Binding commits compare the preparation snapshot
and are idempotent, so a late old consumer cannot replace its successor.

The session manager holds pending handoff text weakly by session. The first
actual input uses its own latest prepared snapshot, not an earlier warm-up
snapshot, and consumes it once. Strict native restore failure prepares history
lazily and retries one fresh session; a warm recovery refreshes that history
under the first send's lease. Strict CC/Halo bindings require the current native
file and never recover an obsolete legacy copy. Failed preparation leaves the
previous binding and visible history intact. Consumer result identity is bound
at creation and propagated to persistence and session-info events.

`initialization.ts` preserves the first default-engine readiness barrier. Desktop
creates its window and essential handlers before resolving that default, and
extended services retain their existing startup order. `resolved-sdk.ts` maintains
at most four lazily loaded engine entries. `resolveDefaultEngine()` returns the
currently usable default, including fallback; an explicitly supplied `engineId`
is checked and never silently changed. Sessions and one-shot queries capture that
id before asynchronous preparation. Configuration changes affect future routing,
not resources already borrowed by another conversation.

Each session/query borrows its engine runtime. A session releases its borrow only
after close and persistence flush; a query releases in its generator's finally.
The default runtime keeps its existing prewarm behavior. A non-default shared
runtime closes after the last borrow, while its registry entry remains reusable;
creation arriving during close waits and creates a fresh runtime. Switching the
default cannot close a borrowed engine. Application shutdown aborts outstanding
borrows and closes all loaded shared runtimes. Public MCP tool/server descriptions
are engine-neutral executable objects, preserving schemas, handlers, annotations,
metadata and handler cancellation signals.

Startup never discovers CC. Old `sdkEngine`, origin labels and automatic bindings
are not user intent: `engine-migration.ts` routes historical CC to Halo unless
`ccRuntime.selectionOrigin` records `user` or the current source is the `claude-cli`
delegated account created after Halo's delegated login. Other source types and
unselected delegated accounts do not establish intent. Old selected paths are ambiguous because
the removed startup migration wrote the same field as manual selection. They remain
stored but are not activated until the user selects them again. Explicit conversation
and digital-human overrides still take precedence. A recorded user CC default checks
only its selected installation and fails if unavailable, without switching engines.
Ordinary CC history attempts Halo's compatible native resume on demand; only a failed
resume reads bounded neutral history. If both sources fail, continuation fails without
starting an empty session or changing the previous binding.

## Delegated model execution

`delegated-model.ts` captures the direct parent's resolved model and normalized
reasoning separately from its tool grants. Every newly created local participant
stores `inheritedReasoning`, even without model profiles; older records without
that field retain their legacy restoration behavior. Space sessions keep their
latest successfully applied reasoning in a session-keyed weak snapshot, so a
warmed broker does not delegate with an earlier turn's thinking settings.
Routed snapshots use the router's public `resolveOpenAIReasoning` mapping:
engine settings are not necessarily the final upstream effort. Codex's thread
level and dsh's fixed Messages defaults remain unchanged for ordinary parent
sessions. Frozen router-supported levels and off controls are applied to child
requests through their captured adapter options, including after configuration
changes; unsupported native modes are refused rather than approximated.

`subagent-models.ts` consumes the SDK collaboration catalog, plan and finalize
contract. Its optional endpoint captures the policy revision and lazily retains
one bounded native catalog view per local configuration revision and engine.
Profile metadata is projected by `subagent-model-catalog.ts`. The Halo endpoint
takes no listing arguments and returns every configured profile in one text result.
Available entries have view-scoped short IDs that resolve back to the SDK’s
versioned references; unavailable entries give a reason and no ID. Results that
exceed the text limit are refused, not truncated. It does not return credentials,
configuration revisions or reasoning controls. Unconfigured settings register no
new tools or guidance. Policy changes enter the existing session-input
fingerprint and therefore take effect at the existing safe rebuild boundary.

Model preparation precedes workspace allocation. The caller, cancellation,
profile revision, policy and logical account identity are checked again after
asynchronous credential preparation. A finalized binding is local-only participant
data; restoration uses strict account/group resolution and the SDK's restore
validator against current capabilities. It never substitutes the global account.
The ordinary conversation resolver retains its deleted-account fallback.

Assignments do not choose engines or expand grants. `subagent-model-metadata.ts`
checks the inherited engine against the target protocol and prepares current
capacity and modalities. Selecting a profile changes the target, not the parent’s
reasoning preference. The host adapts that preference to the new target through
the ordinary reasoning mapper and stores the resolved form for exact execution
and restoration. A same-target delegation keeps the captured execution settings. Codex requires a single
OpenAI-compatible account; groups are unavailable to it, and delegated CLI
accounts require Claude Code. Group restoration rechecks the current common
capabilities, not a frozen member list. A removed profile does not revoke an
existing binding, but removing its account/group or revoking execution authority
can make that binding unusable. Owner-authorized local work may query the
assignment catalog; guest and external-colleague work retain permitted inheritance
without profile selection. Safe catalog projection excludes local
account identifiers and connection details from model results and public records.

## 2) Single Source of Truth Contract

- **Session state (thoughts, tool calls, token usage) is authoritative in the main process.** The renderer consumes events and must not persist agent state independently.
- **API config changes rebuild only affected sources.** `config.service.ts` exposes `onApiConfigChange(callback)` with an optional `{ sourceIds, selectionChanged }` payload. V2 source configuration, account-routing and capability changes advance only those sources' versions; the global epoch advances only for legacy `api` changes (an undefined callback payload invalidates all sessions). Sessions carry the non-secret `sourceId`, resolved from `HALO_AI_SOURCE_ID` or their encoded backend descriptor. Changing one account never invalidates another account's sessions. An OAuth token rotation (refresh, same-account reauthentication) changes no version at all: the router swaps each request's credential for the account's current one (`openai-compat-router` `setRequestCredentialResolver`, implemented by `AISourceManager.resolveRequestCredentials`), so neither the source signature nor `computeCredentialsFingerprint` includes a sourced account's token or credential headers. Rebuilds destroy and recreate sessions at safe boundaries; session options are never mutated in place.
- **Model selection is per-conversation.** A conversation pins its own `{ modelSourceId, modelId }`, stamped at creation from the active global selection and resolved at send/warm time by `helpers.ts getApiCredentialsForSelection` — the one resolver for every stored selection, a digital human's `userOverrides` included (app-chat, execute, memory consolidation). A selection with no source, or one whose account no longer exists, uses the global selection: signing out removes the account and signing in again creates a new one, so every conversation and digital human pinned to the old account would otherwise be stuck forever (`shared/types/ai-sources.ts resolveModelSelection` shows the same answer in the UI). An account that still exists but is unconfigured or unauthenticated fails rather than substituting another account. Credential resolution captures a source id before refreshing OAuth, then re-reads that same source through the manager's public `getSourceConfig`; a concurrent change to `currentId` cannot redirect the request. A pin change is detected by the per-conversation `credentialsFingerprint` and rebuilds that conversation's session. The desktop `ModelSelector` also updates the global selection — the last-used seed for new conversations and non-chat surfaces (apps use their own `userOverrides`). A selection-only change invalidates only legacy sessions without a source marker; managed unpinned sends re-resolve the selection and reconcile through their fingerprint. Concurrent creation never shares a different source's session, and a source switch while busy refuses (`SessionOptionsStaleError`, reason `source-switch`) rather than running on the previous account.
- **A load-balancing group is a stored selection like an account.** `getApiCredentialsForSelection` asks `getGroup(modelSourceId)` first and returns the stand-in from `group-credentials.ts`: a placeholder endpoint and key that are never sent, `model: GROUP_MODEL_ID`, the group's name as `displayModel`, `isGroup: true`, and the smallest context window and output limit its usable members declare (image input only if all accept it). The engine starts one session whose limits hold whichever member answers; the router picks the member per request (`openai-compat-router/balancing/DESIGN.md`). Editing a group's order, strategy, name or a member's key rebuilds nothing — `getAiSourcesChange` names the group only when that capability envelope changes. `source-compatibility.ts` refuses a group for Codex. The engine prices every reply by the one session model, so a group conversation's dollar figures are left out of the UI.
- **Session identity & rebuild triggers.** A conversation's live session is keyed by `conversationId` and rebuilt when its captured `credentialsGeneration` (global legacy epoch plus source id and source epoch), `credentialsFingerprint` (model/env, account identity headers — plus the key and credential headers only for descriptors without a source — profile ARN, selected-model Codex capabilities and a digest of the organization sign-in's session variables `orgSessionEnv`, so signing in or out rebuilds an idle session), `knowledgeFingerprint` (the RESOLVED knowledge-base set + workDir), or `inputsFingerprint` differs. For digital humans and automations that is eager (prompt, MCP server names, permission rules, and a digest of the settings an in-process server keeps for the session's life — `markMcpServerSettings`, e.g. the email tools). A space conversation builds its servers lazily, so it compares the delegated model policy plus `toolsets/broker.ts automaticToolsetsKey()` — the available context-managed toolsets with their `variant` — and a toolset that became available meanwhile (a calendar set up while the conversation is open) arrives at its next turn; the key costs each definition's in-memory check per acquisition (space-chat email, only in a build with an organization mailbox: one `stat` of the settings file, a read only after it changed). Generations travel with the credential snapshot through asynchronous SDK preparation and are captured before asynchronous creation work for legacy callers, never after it, so a racing config change cannot bless stale credentials. Source epoch storage is bounded by configured sources; deletion removes an epoch and re-adding the id receives a fresh epoch. Volatile request ids and catalog fetch timestamps do not churn fingerprints. Knowledge ids are computed cheaply per send via `knowledge-context.ts resolveConversationKnowledgeBaseIds`; resolved-not-declared so a KB whose indexing finishes after creation triggers a rebuild, and workDir so KB-chat vs normal turns never share a mis-rooted session. Rebuild requests converge on `pendingConsumerRebuilds` and are applied at safe points only: turn end (consumer), idle reuse (`hasConsumablePendingRebuild`), or immediately when safely idle. Busy windows that defer a rebuild: a caller-held session lease, an active turn, running team agents, in-flight creation, and a dispatched-but-unacknowledged turn (`turnsAwaitingInit`, cleared at `system:init`). Sending entries use `acquireV2Session`: the manager establishes its lease before resolving the acquisition, including callers sharing a warm-up's creation. A caller arriving after that creation was invalidated waits for it to settle and re-evaluates the pending rebuild before acquiring a lease; a stale warm-up cannot consume its first message on the old tool catalog. The lease protects asynchronous thinking/memory preparation and SDK send acceptance. Both chat entries await `lease.send()`: dispatch marks awaiting-init before sending, retains the lease until the SDK's synchronous or asynchronous send settles, and closes only the owned instance on rejection before releasing in `finally`. Successful dispatch transfers protection to awaiting-init/the consumer; abandoned preparation releases in `finally`. Lease cleanup is instance-owned and never closes a successor under the same conversation id. Dispatch failure reporting runs through the lease's synchronous `onFailure` callback while that instance is still current, before cleanup; obsolete rejections still reach their original caller but cannot publish events or mutate conversation state. Preparation errors check `lease.isCurrent` before reporting. Neither check depends on a reservation surviving successful dispatch. Headless follow-ups acquire with `streamOwner: 'caller'`: sends retain the lease, do not register a consumer-owned awaiting-init marker, and remain valid while the execution drains unread input. The caller closes its exact instance and releases in `finally`, so later work cannot reuse its old permissions. Warm-up uses the unleased `getOrCreateV2Session`.
- **Project MCP is a desktop opt-in for ordinary Halo SDK space chat.** The first eligible session creation reads the project's bounded root `.mcp.json`; the host pins the resulting configuration (including absence) to the conversation while the app runs. Session rebuilds reuse the snapshot, resolving installed and built-in name precedence at assembly. Existing sessions are not rebuilt on file edits or preference changes. Project mounts do not enter the shared connection status or Claude Code OAuth cleanup. Remote and assistant callers cannot use a project-mounted session; local input and Stop use the standard chat flow.
- **An MCP server that failed to connect is retried by rebuilding the session.** Engines connect MCP servers when a session starts and go on without one that failed (CC and the halo engine alike). A chat consumer hands each turn's `mcp_servers` report to `noteSessionMcpStatus`, which records the failed servers on the session and calls `requestSessionRebuild` — the deferral a toolset toggle gets, so a running turn finishes first and the next message starts on a fresh session. A tool result saying a server is not connected counts as the same failure: CC (2.1.89) can drop a server mid-session for good while its reports still say connected. A server seen connecting again afterwards (`onMcpServerRecovered` in `mcp-manager.ts`: a probe, a connection test or another session) rebuilds the sessions that reported it failed once more. Both rebuilds are spent per conversation and server; the budget outlives only the rebuild it asked for and is dropped when a session connects the server (a failure found by a tool call only after five minutes, so a server that connects but cannot serve calls rebuilds at most once in that time), when any other teardown ends the conversation's session (closed, evicted, idle cleanup, a credential rebuild), or when MCP configuration changes, so a server that passes Halo's probe but never connects in the engine cannot rebuild a session at every report. Codex reports every configured server as connected and dsh never reports a failure, so neither takes this path.

- **Creation-time assembly is deferred and owned by the creation path.** `getOrCreateV2Session` deduplicates concurrent calls per conversation (in-flight promise map — a warm-up racing a send must never spawn two CC processes). Expensive/stateful inputs are passed as thunks and materialized only when a session is actually created, after any cleanup of the previous one: `buildMcpServers` (in-process MCP instances bind to exactly one session transport; a pre-built record could carry instances still bound to a torn-down session, whose connect failure the SDK swallows — tools silently vanish) and `resolveKnowledgeBases` (index.md reads + `# Knowledge` prompt section; deferred for cost — a reused session throws the resolution away).

- **Engine credentials are a captured snapshot.** `resolveCredentialsForSdk` retains the selected `ApiCredentials` with its source generation; both SDK option builders pass that snapshot as `apiCredentials`. Codex and dsh read it through `getSdkApiCredentials`, never resolve the global source again. API validation and MCP connection tests construct options directly and attach their own captured credentials too; both take the engine environment from `buildSdkEnv` (the MCP test resolves its credentials through `resolveCredentialsForSdk` first), so a test runs with the config directory, delegated login and proxy policy a conversation gets. Standalone options can supply an encoded backend or direct Anthropic env without a stored source. Missing or delegated credentials are refused by these adapters, not replaced with another account.

- **CC and Halo history remains resumable.** Both consume the same user/assistant/tool JSONL records. `stored-session.prepareStoredSession` resolves canonical, NFC and legacy project directories, then atomically carries the transcript and its sidecar into the active engine's directory convention. A newer alias within the same config store wins so switching back retains subsequent turns; a legacy config store never replaces an existing destination. This matters for symlinks: CC stores the resolved cwd while Halo uses the given cwd. A real external CC → Halo test verifies user, assistant and tool-result context reaches the next model request. This restores recorded context, not a terminated process's running tools.

- **Codex is an optional external runtime.** `services/external-runtime` owns executable selection and compatibility. The adapter captures its public launch descriptor before asynchronous session preparation and never searches bundled packages, cwd or PATH. Helpers are added only to the child PATH. Explicit Codex defaults and bindings fail with the shared setup recovery error when unavailable; preference and history remain intact. Codex is not an automatic fallback candidate. Its account routing and Halo-owned `CODEX_HOME` remain independent of the executable's installation. Settings reads bounded known compatibility; actual execution revalidates the selected installation through the runtime owner's stamped cache.

- **CC is an optional external runtime.** `services/cc-runtime` owns discovery, compatibility checks, selection and managed installation; `agent/cc` consumes only its public launch descriptor. No Claude Agent SDK or CC CLI is bundled. Native CC executes directly; legacy JavaScript entries use the supplied interpreter. Halo options never resolve a CC file. Historical automatic CC choices route to Halo; a missing explicitly selected CC fails without erasing the user’s preference or substituting another engine. The CC adapter owns stream-json control requests, hooks, permissions and per-turn streams, and reuses `mcp/sdk-server` plus `mcp/sdk-bridge` for in-process tools. A selected local CC is never updated or patched by Halo; its child disables automatic updating.

- **Explicit CC prompt reload stays in the existing initialization exchange.** The adapter forwards an explicitly supplied `systemPromptSnapshot: false` without a CLI flag or compatibility probe. Its caller owns when a saved context must be reloaded; ordinary session creation and resume omit the field. Disabling the native snapshot uses the prompt and tool definitions CC already renders, rather than replacing native guidance or replaying history through a new session. The override is part of the session-input fingerprint; no extra model request, startup process, filesystem watcher or per-turn query is introduced.

- **CC task tracking keeps Halo's TodoWrite contract.** The CC adapter sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=true` and `CLAUDE_CODE_ENABLE_TASKS=false` in its child environment. Newer external CC versions otherwise omit task tools for unrecognized models or substitute the incompatible Task CRUD tools. Explicit tool restrictions still apply; no user settings or other engine environments are changed. Real-runtime regressions cover discovery, execution and explicit denial with non-Claude model IDs.

- **Windows process visibility.** Halo-owned launches set `windowsHide: true`. CC is external and never patched; visibility of programs that it launches internally belongs to that CC version. Compatibility validation must not assume a host spawn flag propagates into nested launches.

- **Compaction collaboration context.** `compaction-context.ts` associates a scoped, read-only text provider with a trusted mounted team server through a WeakMap. The Halo adapter appends a `PreCompact` hook (five-second timeout) that returns the provider's text as `additionalContext`, keeping any existing hooks; it never reads state during preparation, changes another engine's tools, or imports Apps internals. Apps writes the text from the same authorized board fields as team tools, separating the current board from the caller's private collaborators. Compaction performs no archive export, digest advancement, message read or new collaborator creation.

- **SDK protocol boundary.** Halo SDK is the default engine; the host owns its internal stream/session contract. `@hello-halo/agent-sdk`, the Codex adapter, `@deepseek-ai/dsh`, and future engines must expose the same `tool` / `createSdkMcpServer` / `createSession` / `query` surface through `resolved-sdk.ts`. Native engine events must be normalized before they reach `session-consumer.ts` or `stream-processor.ts`.

  | Engine (`config.agent.sdkEngine`) | Runtime | Adapter |
  |---|---|---|
  | `anthropic` | selected native or JavaScript CC, stream-json child process | `cc/` |
  | `halo` (default) | `@hello-halo/agent-sdk/native`, same-process Rust execution | `halo/` (host lifecycle and identity) |
  | `codex` | selected external `codex app-server` child process | `codex/` |
  | `dsh` | prebuilt single-file runtime, child process, stdio JSON-RPC | `dsh/` |
  | `pi` | the user's local pi install, child process, stdio JSON records (`pi --mode rpc`) | `pi/` |

  A missing bundled engine degrades to an available bundled entry of `FALLBACK_ORDER` rather than aborting startup. Explicit external CC, Codex and Pi defaults never degrade; their missing installation is recoverable without changing the preference. `dsh` is deliberately absent from that order: it is opt-in and most builds do not carry it, so it is only ever loaded when named, never as someone else's fallback. The dsh protocol has no cancel method and never sends a request back to Halo, so interrupt is a process kill and there is no approval prompt. That missing reverse channel does NOT rule out Halo's in-process MCP tools: the bridge in `mcp/sdk-bridge.ts` inverts the direction, and the runtime's own MCP client dials in. Everything the model can do is a plugin `dsh/runtime/cordis-config.ts` composes — including the MCP client and the skill provider — so that file, not the protocol, is where a dsh capability is granted or withheld. The limits that remain are declared in `dsh/capabilities.ts` and surfaced in Settings.

  **dsh is the one engine Halo compiles itself, and it lives outside the app's dependency graph.** Upstream publishes it as ~400 npm packages; they are declared in `runtimes/dsh/package.json` (own lockfile, same shape as `runtimes/office/`), never in the app's `package.json`, and `runtimes/dsh/build.mjs` bundles them into `resources/dsh-runtime/`, registering each cordis plugin as a loader builtin so nothing resolves from disk. Everything the bundle cannot inline — node-pty, koffi, ripgrep, sharp, @xterm/headless — is planted beside it as a private copy with per-platform native companions (`runtimes/dsh/manifest.cjs`), and `afterPack.cjs` keeps the target's alone; the runtime never resolves an app package. Two consequences bind the code: `cordis-config.ts` must name plugins `cordis:<id>` rather than by package, and every plugin it can mount must be listed in the manifest (`tests/unit/services/agent/dsh/runtime-manifest.test.ts` enforces both). Because Halo compiles the bundle, it can also add its own plugins (`HALO_PLUGINS`, sources under `runtimes/dsh/plugins/`, run inside the child only): `assistant-stream.ts` relays the live token stream, which the SDK protocol does not carry since session format V3. The runtime needs Node >= 22.19; an Electron whose bundled Node is older falls back to a `node` on PATH (or `HALO_DSH_NODE`), and without one Settings shows the engine as unavailable. Upgrading dsh = bump the pins in `runtimes/dsh/`, rebuild, re-record `dsh/__fixtures__/runtime-notifications.jsonl` with `DSH_E2E=1 DSH_E2E_CAPTURE=1` (`tests/unit/services/agent/dsh/runtime-e2e.test.ts`), and re-read the composition against upstream's `sdk-minimal` bundle.

  **Experimental engines are attachments, not main line.** The main line (CC, the halo engine) must build, start and run identically whether an experimental engine (today dsh) builds, ships, fails or is deleted. Four rules keep that true, and a new experimental engine follows the same ones:
  1. *Single entry.* Outside its adapter directory the engine is reached only at its registration points — `capabilities.ts` (descriptor), `resolved-sdk.ts` (loader) and `engine-availability.ts` (probe) — and the last two load it with a dynamic `import()`. Any other need goes through the capability descriptor or the engine interface, never an import of `<engine>/**`. For dsh this is enforced by `tests/unit/services/agent/dsh/boundary.test.ts`.
  2. *Opt-in cost.* Nothing it does runs unless it is selected or Settings lists it: it is absent from `FALLBACK_ORDER`, and startup does not probe it.
  3. *Optional build.* Its build is not on the path of `npm run dev`, and the app build runs it with `--optional`: a failure removes its output and the artifact ships without it (Settings shows it unavailable). `afterPack.cjs` and `tests/check/binaries.mjs` treat its absence as normal.
  4. *Removable.* Its footprint outside its own directories is listed below and kept current, so removing it is a checklist, not an investigation.

  dsh footprint. Owned (delete wholesale): `services/agent/dsh/`, `runtimes/dsh/`, `tests/unit/services/agent/dsh/`, `resources/dsh-runtime/` (build output). Registrations (remove the dsh entry): `EngineId` and `defaultCapabilitiesFor` in `capabilities.ts`; `ENGINE_LABELS`, `normalizeEngineId`, `loadEngine` in `resolved-sdk.ts`; `ALL_ENGINE_IDS` and `probeDsh` in `engine-availability.ts`; the `sdkEngine` / `engineId` unions in `foundation/config.service.ts`, `services/conversation.service.ts`, `renderer/types/index.ts`; `AdvancedSection.tsx` (`ENGINE_IDS`, `ENGINE_COPY`) ; build glue in `package.json` (`runtime:dsh`, `prebuild`), `electron-builder.cjs` (asarUnpack), `scripts/afterPack.cjs` (dsh private externals, node-pty prune, bundle check), `scripts/engine-runtimes.cjs`, `scripts/typecheck-changed.mjs` + `tsconfig.node.json` (`runtimes/*/plugins`, drop only if no runtime has plugins left), `.gitignore`, `runtimes/README.md`. Keep on removal — shared with other engines: `mcp/` (Codex uses it), `skills.ts`, `clampModelRuntimeLimits`.

  Codex predates these rules and is shipped, so it is a known exception rather than a model: `ipc/agent.ts` imports `./codex` statically (pending-question routing), `openai-compat-router/` carries its Responses handler and model table, and `shared/constants/codex-models.ts` holds engine constants. Bring it under the same rules as a separate change; do not copy its pattern.

  **A dsh session lives exactly as long as its runtime process.** The SDK protocol can create a session but never resume one, so Halo composes no session persistence: a persisted log could never be read back, and a second process meeting the same id would refuse it as already existing. A replayed conversation id therefore starts an empty runtime session — `sessionResume: false` — while Halo keeps the transcript. The runtime's home (`DSH_HOME`: credential store, anonymous id, upload index) is Halo's data directory, never the user's `~/.dsh`.

  **Pi runs the desktop owner's local installation.** The Settings card offers an explicit scan (the optional `HALO_PI_PATH`, absolute PATH entries and known installation directories) and manual path entry. Only Connect runs a bounded `--version` check. Desktop-owner IPC records the selected path, version and file metadata in `agent.piRuntime`. General config updates cannot supply this record. Connect wraps `saveConfig` and re-reads config from disk after it, throwing `PiConnectionPersistError` on skipped writes or write/rename exceptions (`EACCES`/`ENOSPC`); IPC maps that to `code: 'persist'` and the panel distinguishes a save error (and a post-save refresh error, which asks the user to reopen settings) from a bad executable path while keeping the typed path on failed connects. Availability and launch check the saved file, never rediscover or run a different binary. Reconnect a moved or changed installation without restarting. Connecting leaves the default unchanged. An explicit Pi default never falls back. Both availability transports report the configured preference as `defaultEngine` separately from the running `activeEngine` (`null` while Pi cannot run), alongside runnable alternatives, sharing one request-local `getConfig()` snapshot across `defaultEngine` and engine probes (fresh per report call). Internal background `query()` tasks on Pi (team member suggestions with `allowedTools: []`, memory consolidation with `mcpServers`) first run `assertQueryTaskCapabilities` and decline before module load or child launch rather than switching engines; non-Pi engines keep their existing `query` dispatch (an empty auto-allow list is not a universal prohibition there), and interactive sessions go through `createSession` unaffected.

  The first send starts `pi --mode rpc`; speculative warm-up never launches Pi. A temporary provider extension registers the selected model against Halo's Anthropic Messages loopback endpoint. The transport gives the extension the backend descriptor once over stdin in response to a session-specific startup challenge. The extension supplies it only in request headers, never through the tool environment, files or argv. An isolated agent directory sets steering to `all` without changing standalone preferences; the native session directory stays separate. The extension stops the run after the configured number of tool batches. Halo appends its prompt by file and routes reasoning effort through the descriptor: frozen `inheritedReasoning` when present, else `pickedReasoningEffort` (or the resolved `reasoningEffort` when nothing was explicitly picked), copied into the router key so a pick is never applied twice by Pi itself. Native Anthropic accounts (bare Messages base URL, no `apiType`) and explicit passthrough sources are normalized to `anthropic_passthrough` (`.../v1/messages`) in the descriptor as on dsh, so they never fall into OpenAI conversion. The extension declares `reasoning: true`. For unpicked groups and vendor-specific depth values, Pi keeps thinking enabled so the router can honor each model's settings. For a picked level the router reshapes the disabled wire block on both wires: adaptive profiles become adaptive thinking at the level, budget-only Anthropic profiles map a non-Off level to a supported `budget_tokens` block, and OpenAI conversion maps `pickedReasoningEffort` directly. The child is closed with its whole process group even if the direct parent exited first, and transport logs never include raw stderr or unparseable protocol lines (only per-stage byte/char summaries). `get_state` must confirm the requested provider and model before sending. Resume passes `--session-id <savedId>` straight to Pi (excluded from Claude session-file migration in `session-manager`); Pi reopens its stored session natively, and `get_state.messageCount === 0` on a resume means Pi created an empty session for a missing record, throwing `NativeSessionResumeError` so `session-manager` recovers from Halo's transcript only in that case. A turn spans `agent_start` through `agent_settled`, including retries after `agent_end`; `abortController.signal` (and module `close()`) closes the child at any point in startup or streaming and unblocks `stream()` without waiting for another frame.

  `--no-approve` keeps project settings from replacing the steering mode or adding a shell command prefix. Only the explicitly supplied extension loads. Pi registers the session's MCP tools and enabled Halo skills through that extension. Host calls use the same stdio pipe; in-process tools retain their validated handlers, and external clients share transport configuration with MCP probes. Only the built-in API reference plus a host-issued session grant can supply local API access. Pi accepts explicit owner sessions, not guest or externally delegated turns. The extension checks required tools and native exclusions before the credential handshake. This narrower capability does not grant restricted internal queries, permission rules or memory write hooks.

  Pi footprint: `services/agent/pi/` and its two test directories, the engine IDs and configuration types, capability/availability/loader registrations, desktop setup IPC and Settings, and selector labels. No bundled binary, download provider or new dependency. The boundary test limits adapter imports to the three registration points.

  **Whether an engine's MCP tools exist when its runtime first answers depends on how the servers were handed over.** Codex passes them as `thread/start` parameters, so the request it already awaits does not return until they are connected. dsh loads them out of band — its cordis plugin loader is still activating while `initialize` is being answered — so a session handed out at that moment accepts a prompt the model answers without them. `SdkMcpBridge.whenDialled()` closes that specific gap and only `dsh/session-adapter.ts` awaits it; do not read it as a rule every adapter owes. A future engine needs it only if its runtime reports ready before its MCP client has dialled. Servers an engine connects to directly are outside the signal either way.

  Per-turn output contract (REQUIRED of every engine adapter, not just Claude). Adapters that emit only token-level `stream_event` frames silently break consumers that key off top-level envelopes (apps/runtime `execute.ts`, app-chat `lastAssistantText`, session-store JSONL replay):

  | Frame | When | Carries |
  |---|---|---|
  | `system.init` | Once at turn start | session_id, model, tools, mcp_servers |
  | `stream_event` (message_start / content_block_* / message_delta / message_stop) | Token-level | UI streaming deltas; `message_start.message.id` + `message_delta.usage` are also the per-call token accounting an adapter MUST carry when its provider reports usage only at stream end (see `context-usage.ts extractStreamDeltaUsage`) |
  | `assistant` (aggregate) | At each block boundary | One content block in final form. **For `tool_use` blocks this MUST precede the corresponding `user.tool_result`** so id-based linking works during JSONL replay. |
  | `user` (tool_result) | When a tool item completes | `tool_use_id`, content, is_error |
  | `assistant` (failure notice) | When a model request fails for good, before the error `result` | One text block with the reason, `error` set (e.g. `authentication_failed`), model `<synthetic>` — Claude Code's API error message and Halo SDK's alike. Consumers show it as the turn's error, never as its answer (apps/runtime transcript, reply and run output). Not every engine sends it yet: Codex's `emitTerminalError` sends plain text without `error`, and dsh only the error `result`, so a digital-human chat on dsh keeps no failure in its record. |
  | `result` | Once at turn end | stop_reason, cumulative usage |

  Adding a new engine = implement an adapter under `services/agent/<engine>/` that produces this exact frame sequence. Do NOT add engine-specific branches in consumers; if a consumer needs engine awareness, the adapter contract is wrong.

- **Native guidance belongs to each engine; Halo product context is identical across engines.** `system-prompt.ts` owns one compact product context, without a copied Claude Code template, engine-specific tool policy or environment clone. `toEngineSystemPrompt` always expresses host context as a default-preset append. Adapters preserve native guidance and append that text; explicit raw strings remain replacement prompts for internal tasks. Knowledge bases, optional toolset guides and a digital human's instructions remain host-owned session bindings. `ownIdentity: 'app-instructions'` retains the exact runs-on-Halo identity line referencing App Instructions. `ownIdentity: 'runtime'` omits that reference when the caller supplies a runtime identity without an instruction section. Omission retains Halo's identity. Prompt composition adds no startup work, resident state or discovery.
- **How big the model is, is Halo's answer.** Output cap and context window come from the resolved capabilities on the credential (preset merged with the user's per-model override in Settings), bounded by the hard limits in `shared/constants/model-runtime-limits.ts` — CC through `sdk-config.ts`, dsh through `clampModelRuntimeLimits` there, named as the `initialize` output cap plus `DSH_CONTEXT_WINDOW` (`dsh/options.ts`). An engine SDK's own model defaults must be suppressed rather than inherited: dsh shipped for a while on its SDK's DeepSeek numbers (256K output, 1M window), which only DeepSeek's endpoint accepts.
- **No engine addresses a provider itself.** An AI source is not a URL and a key — it is also custom headers, a provider adapter, a wire format and a proxy policy, and `openai-compat-router` is the only code that turns that descriptor into an HTTP request. Every engine is therefore pointed at the loopback router and handed `encodeBackendConfig(credentialsToBackendConfig(...))` as its credential: CC and Codex as `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY` (`sdk-config.ts`), dsh as `DEEPSEEK_BASE_URL` + `DEEPSEEK_API_KEY` (`dsh/options.ts`), each reaching the route that matches the dialect its runtime speaks (`/v1/messages` for CC and dsh, `/v1/responses` for Codex). dsh's own transport identity (the harness `User-Agent` and `x-deepseek-harness-*` ids) is removed inside its runtime before a request reaches the router, so the router needs no dsh-specific rule. An engine given the provider's own URL loses every part of the descriptor it cannot express: dsh shipped that way and sent the DeepSeek harness's hardcoded `User-Agent` to a provider gateway that checks it, which answered `HTTP 500 request illegal` — with the source's OAuth headers, its adapter and its error body all missing from the request and from the logs. A runtime whose transport cannot be configured is exactly the case that makes this mandatory, not the exception to it.
- **A guarded account never leaves directly.** Providers whose accounts are region-sensitive (Claude, ChatGPT) mark their backend config `proxyGuard`; the flag rides `ApiCredentials` → `credentialsToBackendConfig` into the encoded config, and the router and the provider's own requests call `proxyFetch(..., { guarded: true })`. Whether a proxy is *required* is `config.network.requireProxyForOAuth`, read live by `proxy-fetch` on every request, so toggling it needs no session rebuild. A guarded request that would be direct (no proxy, system answer DIRECT or a failed lookup, host on the bypass list, proxy unreachable) throws `ProxyRequiredError`; the router answers it 503 with `x-should-retry: false` and a `[proxy-required:<reason>]` marker the renderer localizes, and a load-balancing group treats it as `blocked` evidence (no rest, no blame). A new provider that needs the guard sets `proxyGuard` and sends its own requests guarded.
- **BrowserWindow safety.** Always check `!mainWindow.isDestroyed()` before sending events in async callbacks. Stream processing is full of async callbacks; violations will crash on window close.

- **Resident session limit.** Resident sessions retain engine resources (a child process for CC/Codex/dsh, shared Rust execution resources for Halo SDK), so their count is bounded by a number the budget policy owner pushes down: `setResidentSessionLimit(limit | null)` (set by `apps/runtime/session-budget.ts`; null = unlimited). Before a NEW session is created — never on reuse — the manager evicts least-recently-used idle sessions through `cleanupSession` until one more fits; busy, awaiting-init and in-creation sessions are never evicted, and if all are busy the new session is created over the limit (one warn per crossing, never refused). An evicted conversation resumes from its stored session id on its next turn, the same path as the 30-minute idle sweep. `listResidentSessions()` / `evictIdleSession(id, reason)` expose the same stats and safety check to callers that manage transient sessions (automation runs). The engine holds no memory logic; the limit is policy from above.

History lookup uses the session's `env.CLAUDE_CONFIG_DIR` for Claude Code and
Halo SDK. If missing there, legacy history in Halo's isolated directory or
`~/.claude` is copied into that selected directory without overwriting an
existing transcript. Codex and dsh keep their own resumption behavior.

### Halo SDK adapter

`halo/index.ts` consumes the independent SDK's public `/native` entry and exposes
the common engine interface. The SDK loads a platform-qualified Node-API library;
its host-independent Rust core owns model execution and history on one shared
asynchronous runtime. Halo supplies permissions, hooks, tools and captured routing
configuration through the public callback bridge. Native load failures are explicit,
with no fallback runtime. Runtime scheduling belongs to the SDK.
The space-chat input path keeps a leading slash command ahead of automatic canvas
context for the Halo engine. The SDK owns local command dispatch and manual
compaction; ordinary messages and the other engine inputs retain canvas context.

For Halo sessions routed through the local Messages endpoint, `sdk-config.ts`
passes the parser's uncompressed JSON limit as `anthropicMaxRequestBytes`.
The SDK fits the outgoing request before loopback transmission. A vision route
must not apply a second aggregate image allowance: attachment bytes are not
visual tokens. Non-vision routes still filter images. A transport 413 must
reach the sender as 413, distinct from a model context-window rejection.

`tool-discovery.ts` owns Halo's MCP context-loading policy. The installed-app
conversion tags each server object with its stable installation identity and
effective context preference in a WeakMap; transport records, process environment
and external-engine inputs carry none of that policy. On-demand loading applies
only when `usesOnDemandToolLoading` holds: Halo engine, native tool calling and a
selected model on the on-demand list (`onDemandToolLoading` families with a
minimum version in `shared/data/model-capabilities.json`, matched fail-closed by
`shared/constants/model-tool-loading.ts`). Models not proven to use the search
and call wrapper reliably get every tool declared directly, and installed
services' loading preferences do not apply to them; there is no user setting.
The selected model is the captured `apiCredentials.model`, the plain wire id
every entry already carries. Session preparation, the session-input fingerprint,
the restricted-turn `ToolSearch` allowance and preference-change rebuilds all
read that one predicate; a model change already rebuilds at the existing safe
boundary. An in-flight Halo creation is shared only when both the selected model
and the organization environment digest (`orgSessionEnv`) match. The predicate
is the requested mode. The resumed SDK session keeps its recorded history valid
rather than switching outright: history recorded on
demand keeps `ToolSearch`/`CallTool` beside the now-direct declarations when the
option is omitted, and history recorded with every tool declared stays fully
declared when the option appears (such a session may still be rebuilt by a
preference change it does not apply). When the predicate
holds, the Halo adapter prepares the public SDK `toolDiscovery` option from the
final mounted server set, after entry permissions and lazy server creation; when
it does not, the option is omitted. Installed MCP defaults to eager unless the
user opts in to on-demand loading. The in-process `ai-terminal`, `canvas`,
`halo-apps` and `halo-email` servers are
deferred. AI Browser, core documentation, Halo API, collaboration and other
services retain the SDK's eager default. Browser/terminal summaries and
cross-tool instructions come from the owning modules through MCP metadata,
not duplicated policy strings.
The SDK returns complete definitions and necessary instructions on first search;
ordinary discoveries do not change fixed declarations or reconnect services.
Explicit XML/JSON calling does not get this option. Full-mode SDK sessions retain
eager instructions, while external engines consume standard MCP initialization.
The SDK owns discovery, request representation and retained tool definitions.

Effective preferences participate in Halo's eager session-input fingerprint.
Space chat's lazy assembly instead follows the MCP `context` change event: only
on-demand Halo sessions that mounted the exact changed installation rebuild at the
existing safe boundary. Installed dependency IDs come from the final server
objects' provenance, after permission filtering and space overrides, not from
normalized server names. Eager in-flight preparation knows that set immediately;
lazy preparation publishes it synchronously before starting the native session.
Only a not-yet-materialized lazy native creation may conservatively defer a
rebuild. Explicit XML/JSON, models off the list, unrelated installations and
external engines are unaffected. These changes do not retry MCP connections.
Context preferences never add a server to the caller's allowed set.

Space toolset assembly and its guides are prepared together. Supported core
capabilities, including Operate Halo and its scoped runtime credentials, are
always available without a human enablement step. Capability availability is
independent of native history representation; only the SDK decides how legacy
or versioned discovery history is replayed. Menus and capability preparation do
not inspect native transcripts. Explicit tool restrictions and caller-scoped
execution policies remain with their existing owners.

`resolved-sdk.createSession` accepts an optional host preparation callback with
only an abort signal and the captured adapter's context-inspection operation.
The same engine borrow covers inspection, tool preparation and session creation;
an inactive non-default engine cannot close its runtime between those steps. The
callback remains host-owned, and its inspection capability
expires when it returns. Cancellation and preparation failure release the borrow
without creating a session. Native transcript parsing runs on the shared Rust runtime,
not on Electron's main thread.

Bootstrap initializes the runtime after the first screen and awaits its shutdown
before releasing host tools. An in-process native session never registers the main
process PID as a killable engine process.

Grep in the halo engine runs the ripgrep Halo ships for it (the per-platform
`@vscode/ripgrep-*` package, unpacked; `scripts/lib/ripgrep.cjs` for packaging,
`halo/ripgrep.ts` at runtime), passed as `AGENT_RIPGREP_PATH` in the session env.
Most machines have no `rg` of their own. It is the engine's own copy, separate
from the ones Codex and dsh carry.

Request identity uses a pure Node setup module consuming the router's public
identity surface. Its callback receives only the first user text needed by that
identity contract; full model history stays in Rust. Packaging unpacks the native
library and this setup module for Node loading; JavaScript facades remain in asar.
The build manifest and loaded library identify the same SDK source build.

### Scoped workspace maintenance

`beginSpaceMaintenance(spaceId)` synchronously fences engine admission for one
space and returns its captured `activeWorkCount`, `stopAndDrain()` and `release()`.
`countSpaceWorkspaceWork(spaceId, { ordinaryOnly: true })` supplies ordinary
space-chat work only, so a preview may add runtime-owned app chat/run counts
without double counting manager-owned app sessions. Selective
`copyStoredSessions(from, to, configDir, sessionIds)` carries only the supplied
native transcript IDs and their exact sidecar folders, never another app's or
space conversation's sessions sharing that project directory. Selective copies
publish both canonical Claude Code and supplied-cwd Halo paths (deduplicated when
equivalent), preserving source timestamps so copied aliases cannot outdate later
real writes. Ordinary whole-workspace carry-over retains its previous semantics.
The controller holds the fence across filesystem/record changes and rollback,
releasing it in `finally`. Runtime first cancels and drains its own app-chat
preparation and transient runs; those are not engine-manager-owned executions.
Then the engine drain cancels that space's pending questions and preparation,
retires its resident consumers and waits for every captured attempt, native
creation, persistence flush and child-process exit. Failure is explicit and
bounded; callers must preserve the source files. Failed cleanup remains retryable
so another maintenance attempt cannot forget an old writer removed from the live
session map. The host main process PID is never probed or terminated.

`space-maintenance.ts` owns admission and full-attempt bookkeeping. Space sends,
warm-ups and goal operations register before preparation, record writes or file
creation. New work waits outside the captured drain until release and revalidates
that its space still exists, rather than falling back to temporary storage.
Cancelled preparation checks its signal after asynchronous boundaries and cannot
publish a session or dispatch after the fence. `SessionGates.maintenanceSignal`
carries caller cancellation into acquisition, including runtime-owned preparation,
so an already cancelled caller never parks behind the fence it is helping drain.
The registry is empty when unused, with O(1) admission lookups and no idle timers,
startup scans or per-space polling. Process-exit polling exists only during an
explicit bounded drain. Live-input acceptance refuses while the space is fenced.

`closeSessionAndWait(conversationId, reason)` is the strict public close for
runtime-owned app maintenance. It closes the exact manager instance and waits for
its flush and process exit, retaining incomplete cleanup for retry. The older
`closeSpaceSessions` remains an idle-only compatibility helper; its warning-only
PID timeout is not a deletion barrier. Caller-owned transient sessions use the
public `waitForSessionCleanup(session, capturedPid)` after abort/close; their
runtime owner retains cleanup failures and must not report a drained execution
until persistence and process exit have actually settled.

## 3) Stream Processing Model

```
SDK stream event
  → session-consumer (iterator loop)
  → stream-processor (SDK event → Thought)
  → appended to session Thought[]
  → emitted to renderer via agent:thought event
  → optional: trigger permission-handler / tool-message-handler / inject side-effects
```

Key invariants:
- Thoughts are **append-only** during a turn. A turn ends when SDK emits `result` or `error`.
- Streamed deltas (reply text, thinking) are merged per target and published at most once per `DELTA_INTERVAL_MS` (`delta-coalescer.ts`), whatever the provider's token rate. A tool call's input JSON is not published while it streams — no client shows partial input — only as the parsed input at its block stop. Ordering is kept by flushing: any frame other than a `content_block_delta` flushes before it is handled, so block starts/stops, tool calls, results and errors never overtake a delta streamed before them; the turn's end flushes before `agent:complete` / `agent:error`; a stop flushes at once; a retired stream drops what is pending instead.
- Tool calls go through three states: `pending` → `running` → `completed`/`failed`. Each state transition is a separate thought event.
- `requiresApproval: true` tool calls **block** the stream until permission-handler resolves.
- How a turn ended is read from the `result` frame's `subtype`, not from `is_error`. The step limit is `error_max_turns`, which Claude Code and Halo SDK both flag `is_error`; it is a limit the turn ran into, not a failure: no error thought, the engine's error text is neither the answer nor an error, the limit it names becomes `StreamResult.maxTurnsLimit`, and the stream processor's own notice says why the turn stopped. A reply cut at the output-token ceiling ends as `success` with `stop_reason: 'max_tokens'` once the engine's own recovery runs out — an adapter mapping its own vocabulary gives it that shape, never `error_max_turns`.
- A stop is acknowledged with an `error_during_execution` result that both engines flag `is_error`: Halo SDK's names the abort ("Operation was aborted"), Claude Code's carries `terminal_reason` `aborted_streaming` / `aborted_tools` and no text. It is the stop, not a failure — no error thought, nothing for the stopped turn's record — read by one rule, `constants.ts isStopAcknowledgement`, live (the stream processor's drain) and on replay (apps/runtime `session-transcript`). A provider failure that races the stop has neither mark and stays the turn's error.

### 3.1) One consumption model, pluggable destinations

CC is a REPL: it produces turns from any input, not just user messages — a
background task finishing or a team agent reporting yields a turn with nobody
waiting for it. The consumer therefore **never leaves the stream**: it re-enters
`stream()` immediately after each turn, so such output is read as it appears.

A surface that instead read the stream once per user message would leave that
turn queued in the pipe, and the next message would consume it as its own answer
— every later reply then lagging one turn behind, permanently. Digital-human
chat had exactly this shape before it was moved onto the consumer.

What differs per surface is not consumption but **destination**, which is the
`TurnSink` contract (`turn-sink.ts`):

```
session-consumer (one loop per V2 session, surface-agnostic)
  ├── onTurnStart      — CC acknowledged a turn (system:init)
  ├── onRawMessage     — every SDK message of the turn
  ├── onTurnComplete   — the turn's StreamResult
  ├── acceptsQuietEnd  — may a turn that wrote nothing simply end?
  ├── onTurnError      — the turn threw
  └── onConsumerStopped — no further turn will arrive

  implementations:
    conversation-sink.ts            — conversation.service + chat UI (space chat)
    apps/runtime/app-chat-sink.ts   — run JSONL + reply delivery (digital humans)
```

**A turn may end without a word when nobody asked for its answer.** A model can
finish normally having written nothing, e.g. after a message from another
conversation that says no reply is needed. The stream processor reports that as an empty
response only when the sink does not accept it (`acceptsQuietEnd`). The space-chat
sink accepts it when no person's message belongs to the turn (since the previous
reply, or added during it), and then leaves no blank reply behind. The
digital-human sink does not answer yet, so its chats still show the error.

A sink is supplied through `getOrCreateV2Session`'s `consumer` argument; its
presence is what starts a consumer at all. Automation runs
(`apps/runtime/execute.ts`) pass none and read the stream through their agent
execution (§4) — a headless batch execution has no turn gaps to lose, and two
readers would fight over one stream. Manager-owned resumed runs register an active session for the
whole execution, including additional input, so account invalidation cannot close a
live stream. Their `finally` releases the manager-owned session and active state;
fresh transient runs remain outside the resident-session registry.

**Consumer retirement is synchronous and instance-owned.** `processStream` supplies
one lazy snapshot reader per turn, backed by its authoritative stream state rather
than a mirrored accumulator. On retirement or a thrown stream, the consumer passes
the acknowledged turn's partial snapshot to `onConsumerStopped` or `onTurnError`
before releasing it. A completed turn clears that reader before invoking its sink,
so reentrant retirement cannot persist it twice. `stop()` settles the sink once
before the manager can publish a replacement; eventual loop exit cannot settle it again. An acknowledged turn owes one `agent:complete`, emitted during
retirement before replacement rather than on delayed stream exit, so every client
and turn-end subscriber settles. An idle consumer owes no completion. A separate
`ProcessStreamParams.sessionSignal` ends retired session consumption before any
late frame or stream-end side effects and is rechecked after caller hooks. It is
not the per-turn abort: normal interruption still drains the result and persists
the partial turn. A retired consumer never clears a successor's awaiting-init/rebuild
state, persists its result, or emits a late completion into that conversation.

**A lease exposes native liveness and retirement.** `isUsable` checks both the
acquired instance and its transport; `onRetired` runs only after that exact
instance has been fully removed. A runtime can then retire a stale preparation
and release its own mailbox reservation without waiting for an outstanding
configuration or memory await. It unsubscribes when its request finishes; late
cleanup cannot release a successor.

**Messages before acknowledgement have instance-owned failure settlement.** Chat acquisitions register `onFailureBeforeInit` before handoff. Its pending record survives successful send acceptance until `system:init`, and is removed when unused preparation is released. Unexpected process exit, a dead transport discovered on acquisition/sweep, or a pre-init consumer failure settles those callers synchronously before replacement. Each entry persists the failed message and emits error/completion once; subsequent stale preparation or send rejection remains suppressed. Deliberate close and idle retirement do not invent failed requests. A task CC runs in the background (a shell, agent or workflow) does not hold any gate: Halo cannot reliably tell when one has ended (CC 2.1.89 reports nothing for a background shell the model stops with TaskStop), so a rebuild, eviction or space close may stop it, as before v3.

**Adding a chat entry point = writing a sink.** The consumer must never learn
about a surface; a branch on conversation kind inside this loop is the smell
that the sink boundary is being bypassed.

## 4) Collaboration ownership and the agent execution

Collaboration belongs to the application runtime and reaches every engine as
scoped MCP tools. This engine layer starts ordinary sessions and transports
messages; it does not create a second member registry or native team lifecycle.
Nested tool records and legacy transcript relationships remain readable through
`tool-message-handler.ts` and the normal transcript renderer.

What the engine layer does own is the lifecycle of delegated work around one
execution, because it is the same for every engine and every entry. Three things
are kept apart:

| Level | Meaning |
|---|---|
| Session | The reusable, resumable context (`session-manager`). |
| Engine turn | The engine processes input and ends with a `result` frame. |
| An execution's work | Everything one request started: the session's turns, the work it delegated, the input accepted meanwhile. It can span many turns, and the main agent does not hold the engine while it waits. |

A turn ending is not the work ending, and the work not having ended does not mean
the engine is occupied. `agent:complete`, chat replies and team turn-end notices
therefore keep marking engine turns; only an execution reads the whole.

**One contract for every entry.** `execution/` (`openAgentExecution`) is the only
way an entry gives a session collaboration tools. The entry describes its context
in typed shared vocabulary and never touches the machinery:

| Describes | Field | Examples |
|---|---|---|
| Who the work is for | `principal` | the digital human (app, permissions, environment, its own opt-outs) |
| Who asked | `requester` | origin (guest / colleague), what the caller may make the principal do (`delegation`), the file boundary collaborators inherit, what may not be published |
| Where results go | `source` | `run`: back into the execution's own session; `conversation`: the conversation is the inbox (an IM chat's sender authority travels with it); `member`: a team member's turn |
| What the session holds | `grants()` | the tool grants collaborators inherit, read when work is first delegated |
| Stop from outside | `signal` | aborting it stops the execution |

Who opens one today: an automation run (`apps/runtime/execute.ts`, `source: run`)
and a digital human's chat, IM and team-member turns (`apps/runtime/app-chat.ts`,
`conversation` / `member`). What differs between them is `source` and what the
entry does with the execution, not how it reaches the work:

- **Headless entries** (a run has no consumer of its own) `bind` their engine
  session and `submit` messages; the execution reads the engine until the turn has
  ended and nothing is unfinished or unread. Each stream must yield its own result
  unless explicitly stopped. `canComplete()` guards premature final reports;
  sending a report does not end the execution.
- **Conversation entries** never `submit`: the session consumer already reads the
  engine (§3.1), a turn needs no waiting, and a collaborator's report resumes the
  conversation through its mailbox. What they hold differs by entry: a digital
  human's chat, IM or team-member turn mounts `tools` and `close()`s that turn's
  execution when the turn ends, which releases only the endpoint the turn mounted;
  a person's space conversation is not an execution at all: the capability broker
  mounts the same server for it, and that server's lifetime is the engine
  session's toolset (it is rebuilt with the session). Neither stops a conversation's
  collaborators — that is the conversation's own stop (below). Nothing about the
  turn's reply, its permission mailbox or its end event changes.

The execution does the following; no entry does any of it:

- **Finishing** (headless). Unread live input continues reading at once, owned work
  still running is waited for event-driven (no polling; a change notice is a
  reason to re-read, never a completion claim), and an engine failure stops the
  waiting. A reader that returns `'stop'` ends the execution: nothing more is
  admitted.
- **Input.** Results the host authorized arrive on `ExecutionInputPort`, are
  serialized, join the running turn or continue the session, are recorded once,
  and are re-authorized when they reach the front of the queue. Input an entry's
  own users send in goes through the execution's session handle, so every
  accepted input is counted; after the execution has ended the handle takes none.
- **Stopping.** `stop()` (what aborting `signal` does) closes admission, interrupts
  the engine turn being read — through the `engine` control the entry bound, with
  the grace period before the session is closed — and ends what the execution owns;
  it resolves once the read has ended and everything is stopped ("stop requested"
  and "stopped" are different moments). `close()` is for an execution that is
  over: it retires what the execution holds, awaits in-flight input and settles
  usage, without interrupting the engine or waiting for a read. Both are
  idempotent, begin synchronously, and a stop after `close()` does nothing.
- **Policy.** `mayDelegate()` is the one place the user's opt-out, the digital
  human's own opt-out and the requester's grant are combined; the default is on
  and an explicit refusal is never overridden.
- **Usage.** One ledger of every turn's `result` usage and the owned work's.

The application layer supplies what delegated work means as an `ExecutionWorkHost`
registered on `app-bridge` (the seam exists because the team runtime lives above
this layer): `open(request)` returns `OwnedWork` — the tools to mount, their
guidance, whether anything is pending, a change subscription, `end()` and the
usage. `end()` is the host's meaning of "this execution is over": a run's
collaborators belong to the run and are stopped, a conversation's belong to the
conversation and keep running. The team runtime implements the host
(`apps/runtime/team/execution-work.ts`) and keeps members, request identity,
sender authority and descendants; this layer never imports it. Nothing is created
for an execution that never delegates.

**A conversation's collaborators are stopped by the conversation, and that boundary
is this layer's.** A conversation can be stopped while no turn is running — a member
may still be thinking — so the per-turn execution (`source: conversation`, the tools
that turn mounted) is not its owner. `execution/conversation-lifecycle.ts` binds the
agent service's own `onUserStop` and `onHumanRequest` to a `ConversationWorkHost`
(implemented by `apps/runtime/team/conversation-work.ts`, passed in when bootstrap
binds the lifecycle):
a user's stop asks the host what stopping that conversation's work means — cancel
its request, its queued deliveries and its collaborators, descendants included —
and rebuilds a reused engine session at its next turn so the endpoint it still
holds is retired with the request; a person's request starts the request the work
will belong to. What a turn does remains its own: mounting the tools and calling
`close()` releases the turn's endpoint (`OwnedWork.end()`), which never stops a
conversation's collaborators. No application module listens to these events itself,
and no new object, queue or registry is introduced: the host is the team runtime's
existing participant service.

## 5) External Injection (Mid-Turn Delivery)

`live-turn.ts` is the persistence-free entry for all surfaces. Callers decide
which permission identity may join a turn before calling it. A rebuild requested
while a turn runs (configuration, toolset or MCP change, MCP recovery) is deferred
to the turn end and never refuses live input: the running turn keeps what it
started with, and the next turn starts on the rebuilt session. A send that needs
a rebuilt session takes the existing one or the existing explicit busy error; it
never parks waiting for background work. `inject-message.ts` wraps
it for a space user's concurrent message, preserving references, original images
and the existing injection source. Image preparation reads the running session's
captured model capabilities and OCR availability, not a newly selected model.
A non-vision turn without OCR returns the whole draft rather than dropping images
or restarting the turn. An OCR connection failure at startup or during a call
makes it unavailable until the session is rebuilt. Only an explicit `no_turn`
permits normal-send fallback with the original attachments. The host publishes an
opaque input turn id at space turn start and on session recovery. A natural end
retains it on the resident session; Stop invalidates it before withdrawal. Both
an addition and its fallback must match any supplied id. It grants no authority.
During the interval between dispatch and `system:init`, a space session snapshot
reports `awaitingTurnStart` separately from active work so reconnect cannot treat
an unacknowledged send as a completed reply.
An unconfirmed response returns the draft for verification and never triggers an
automatic resend.

Every stop states its reason (`stopGeneration(id, { reason })`). A person's stop
(`'user'`: the Stop button, a review stop, and whatever the surfaces classify so)
means stop everything: `onUserStop` fires first so delivery gates can hold what
they still buffer, then every live input the engine accepted but has not read is
withdrawn and never runs, and only then is the turn interrupted (or the process
closed); `onUserStopSettled` follows, because a withdrawn continuation that had
not started produces no turn end. The sender's `onWithdrawn` decides what becomes of its input; a person's
own space-chat addition is marked `inputOutcome: 'stopped'` and announced through
detail-only `agent:input-stopped`. A system stop (`'internal'`) keeps the older
behavior: whatever the turn had not read is handled right after, as a turn of its
own. dsh has no cancel, so any stop closes its session.

`sendIntoLiveTurn(conversationId, text, images, { onWithdrawn })` transfers ownership synchronously.
True means the engine accepted the input for the next model step after the current
tool returns, or for an immediate continuation when the current turn is already
ending. False means nothing was enqueued, and the caller retains its fallback.
Every engine implements the synchronous SDK `sendIntoLiveTurn(message, options)`
primitive and `withdrawUnreadInput()`, which takes back the live input accepted
before the call that the engine has not read; a promise from ordinary `send` is
never treated as proof of live acceptance.
After synchronous acceptance, `resolved-sdk` wakes only the waiting operations
of that session's built-in terminal server. `mcp/tool-waits` also checks for
unread input when a wait begins. Neither signal carries a message or owns its
delivery. Tool cancellation and a wake-up end observation, not the shared PTY.
Accepted records are announced through detail-only `agent:input-arrived` batches.
This carries the original transcript record, never the model's framed input;
source ownership stays with the space store or app sink. The UI positions each
arrival within the active work without a per-message transcript reload.

The SDK's `hasPendingInput()` reports accepted input awaiting consumption or an
immediate continuation. It remains true across a final-result / next-init gap,
and becomes false before the result that finishes that input, or at once when a
person's stop withdraws it (no further result follows). Session reuse,
cleanup, rebuilds, and surface completion observers honor this signal.
`hasPendingSessionInput(id)` exposes it for manager-owned sessions. Headless runs
own their SDK session directly and keep reading `stream()` until its pending
input is consumed. `agent:turn-start` follows the consumer's active-state update,
so delivery mailboxes can flush messages that arrived during session startup.

- **Pi:** a live prompt can fail after synchronous acceptance, even after
  `agent_settled`. The optional `onDeliveryFailed` callback reports `rejected`
  for an explicit refusal or `unconfirmed` for an uncertain delivery. Neither
  is resubmitted automatically. Space chat records the outcome on that input
  and publishes it through the same detail-only event as a stop. Without a
  callback the stream reports the failure. Only a confirmed removal from
  `clear_queue` invokes `onWithdrawn`. Pi reads FIFO, so each returned text
  matches one occurrence, starting with the newest eligible copy.
- **Claude Code:** `cc/session` implements synchronous live-input ownership with
  UUIDs and `--replay-user-messages` consumption acknowledgments. A pending input
  consumed as a local command without replay stops counting at the second result.
  Withdrawal removes unsent messages and sends `cancel_async_message` for written
  ones; `cancelled:false` means native code already read it. A two-second timeout
  reports uncertainty without blocking stop; a later confirmation still invokes
  the withdrawal callback once. Echoed control responses not belonging to a host
  request and ordinary replayed user bodies are skipped before JSON parsing.
  The same adapter drives both native executables and JavaScript CLI entries.
  `tests/unit/services/agent/cc-live-input.test.ts` covers the transport and ownership
  protocol, while `cc-live-input-e2e.test.ts` (`CC_E2E=1`, `CC_TEST_CLI=<path>`)
  verifies tool-boundary delivery and cancellation against an external CLI.
- **Halo SDK:** accepted messages remain ordered in the session inbox. The query
  loop drains one combined user message before each model step and checks again
  before its final result. `UserPromptSubmit` hooks execute in input order when
  that batch is consumed. Pending messages and image blocks survive a late result.
  Withdrawal removes live entries the loop has not drained.
- **Codex:** one serialized dispatcher sends `turn/steer` with `expectedTurnId`
  while a turn is active, never resets that turn's normalizer, and retains rejected
  steering for one combined `turn/start` after completion. Its protocol subset is
  checked against the bundled binary's generated schema; turn ids come from
  `turn.id`, including the start response. Steering the server accepted is read;
  withdrawal waits out a request in flight and removes live input still queued.
- **dsh:** Halo's runtime JSON-RPC plugin adds `session/steer` using the public
  agent registry and `agent.steer`. The runtime rechecks steering before committing
  a turn end and wakes an idle agent itself. The adapter handles receipts racing
  idle and combines rejected steering into its next prompt. The extension remains
  entirely inside the experimental engine boundary. Input is read once its inbox
  splice receipt arrives; the runtime cannot give accepted input back, so
  withdrawing it ends the runtime, as its stop does anyway.

### 5.1) Delivery parity does not expand native permissions

This change preserves the existing capability boundary. Claude Code and Halo SDK
advertise `features.permissionRules: true`; Codex and dsh advertise false. Those
flags and the app-chat refusal when `applyCapabilityPolicy(...).enforced` is true
already existed before the live-delivery change. A native sandbox or a reduced
MCP list is not a substitute for the tool/file/skill rules the caller relies on.

| Admitted work | Claude Code | Halo SDK | Codex | dsh |
|---|---|---|---|---|
| Owner/local unrestricted work, including compatible live additions | Supported | Supported | Supported | Supported |
| IM guest work (`strict` policy) | Supported with policy enforcement | Supported with policy enforcement | Refused before native acquisition/send | Refused before native acquisition/send |
| Borrowed external/remote team work (`strict` policy) | Supported with policy enforcement | Supported with policy enforcement | Refused before native acquisition/send | Refused before native acquisition/send |
| Local teammate work with an explicitly restrictive delegated policy | Supported with policy enforcement | Supported with policy enforcement | Refused before native acquisition/send | Refused before native acquisition/send |

`strict` always requires enforcement, even if individual grants look broad.
Local owner conversation and locally initiated teammate work with no restrictions
retain their existing unrestricted path. A guest or external input is never
reclassified as owner merely because its selected engine cannot enforce policy.
Space coordinators accept only the owner-authorized local collaboration path.

Live delivery may join only an already admitted compatible execution. On Codex
and dsh there can therefore be no legitimately admitted restricted guest/external
turn to join. Input isolated behind an owner turn is tried as its own batch after
that turn, then receives the same capability refusal; it is not silently run with
owner permissions. The low-level native live-input primitive remains permission
agnostic: the registered source/mailbox must establish sender authority first.

A capability refusal is final for that admitted batch. The app-chat delivery
wrapper rejects its waiting callers and releases its generation-owned reservation;
it does not throw the asynchronous run failure back into the generic inbox retry
path. Team orchestration converts that rejection to an error completion and
releases the member slot. These failure settlements are distinct from retaining a
message after a native live handoff refuses ownership.

Explicit cancellation and process failure still settle through the existing
session error/stop lifecycle. Pending input is never mistaken for an idle session
that may be safely rebuilt.

## 6) Integration Points

- **IPC / transport**: `src/main/ipc/agent.ts` (user-facing commands) and `src/main/ipc/conversation.ts` (session ↔ conversation binding).
- **Preload / renderer**: `src/preload/index.ts` `agent:*` events; `src/renderer/api/transport.ts` methodMap; `src/renderer/stores/chat.store.ts` consumes events.
- **MCP servers**: `services/email-mcp/`, `services/web-search/`, and any user-installed MCP are routed via `mcp-manager.ts`.
- **Permissions UI**: `pulse/`, `components/chat/` surface approvals raised by `permission-handler.ts`.

## 7) Editing Guidance

| If you need to... | Start here |
|---|---|
| Change how the SDK is invoked or configured | `sdk-config.ts` / `resolved-sdk.ts` |
| Add or change a user-level AI setting every session must obey | `user-agent-settings.ts` (read it in the layer that consumes it, never thread it through entries) — see §11 |
| Add a server every user-facing session should have | `toolsets/base.ts` — see §11 |
| Change when an execution may finish, what input it accepts, how it stops, who may delegate, or what its delegated work costs | `execution/` — see §4 (never in an entry) |
| Change what identity the host puts on outgoing requests | `request-identity-factory.ts` (see §10) |
| Change how hard a model thinks | `reasoning-effort.ts` (never set `effort` / `maxThinkingTokens` at a call site) |
| Add an engine, or change engine selection / fallback | `capabilities.ts` (`EngineId`), `resolved-sdk.ts` (loader, `ENGINE_LABELS`, `FALLBACK_ORDER`), `engine-availability.ts`, `scripts/engine-runtimes.cjs` |
| Change what an engine claims it can do | `<engine>/capabilities.ts` — never by sniffing tool names or engine ids in consumers |
| Tell an out-of-process engine how large the active model is | `shared/constants/model-runtime-limits.ts` (`clampModelRuntimeLimits`), then name the result in that engine's options module — never an engine-local default |
| Change shared Halo product context | `system-prompt.ts`; native guidance stays in each engine |
| Change how SDK events become thoughts | `stream-processor.ts` |
| Change model-call telemetry, or add a consumer that reads session frames | `model-call-telemetry.ts`; feed it frames, never emit `llm.invocation` at the consumer |
| Change session lifecycle or invalidation rules | `session-manager.ts` |
| Add a new field to the system prompt | `system-prompt.ts` |
| Add a new tool-approval flow | `permission-handler.ts` |
| Let a non-user trigger push a message | `inject-message.ts` (do NOT invent a new injection path) |
| Interrupt / pause / switch mid-turn | `control.ts` |
| Change nested tool rendering | `tool-message-handler.ts` |
| Register a new MCP server source | `mcp-manager.ts` |
| Give a new out-of-process engine MCP or skills | `mcp/partition.ts` + `mcp/sdk-bridge.ts` (reuse as-is) and `skills.ts`; write only the engine's own config renderer |
| Change MCP connectivity checks / failure classification | `mcp-probe.ts` |
| Touch CC's credential store / MCP auth records | `mcp-auth-state.ts` (never inline elsewhere) |
| Change how an engine resolves a file tool's path argument (`~`, env vars, drive letters) or prints search results | also `foundation/path-containment.ts` `resolveToolPath` and `apps/runtime/turn-file-access.ts` `filterSearchOutput`, which mirror it for file boundaries |

## 8) Hard Rules

1. **No state duplication in renderer.** Renderer stores mirror authoritative main-process state via events only.
2. **Never re-implement injection paths.** All external triggers go through `inject-message.ts`.
3. **Never bypass `stream-processor`** when translating SDK events — tool-message-handler and permission-handler compose with it, not around it.
4. **Do not weaken the config-change invalidation contract.** Partial in-place session updates are forbidden; batch destroy + recreate is the only supported path.
5. **Mirrors of CC-internal formats stay in one module and fail closed.** `mcp-auth-state.ts` reproduces CC's entry-key derivation and keychain naming; a CC upgrade that changes either must make the lookup miss, never make it match the wrong record. Revalidate when updating the recommended CC range.
6. **Guard every `mainWindow` access** in async callbacks with `!mainWindow.isDestroyed()`.
7. **Every engine clamps the effort ladder to its own enum.** See §9.
8. **An option a caller relies on as a restriction must be honoured or refused, never ignored.**
   `features.permissionRules` states whether an engine enforces `allowedTools` /
   `disallowedTools` / `canUseTool` at all (Codex does not: `thread/start` takes
   no tool lists and routes no call through the gate). A caller restricting a
   turn on someone else's behalf must check it and refuse — a restriction the
   engine accepts and ignores reads as protection while the request runs with
   everything. Adding an engine means answering this flag honestly.
9. **Session reuse must not outlive the options a caller depends on.**
   `computeSessionInputsFingerprint` covers `allowedTools` as well as
   `disallowedTools` / `permissionMode` / the skip-permissions flag, because the
   auto-allow rules decide which calls the engine settles by itself. Reuse
   normally DEFERS a rebuild while the session is busy and returns the existing
   session — correct for a model or knowledge change, wrong when the options are
   a restriction. `SessionGates.requireFreshInputs` makes that case throw
   (`SessionOptionsStaleError`) instead — only when the inputs fingerprint itself
   differs; a credential or model change on the same source still defers: the
   request is reported as not started rather than run with the previous caller's
   permissions. The gate also covers
   the in-flight sharing point: a concurrent creation is shared with a gated
   caller only when its inputs fingerprint matches; otherwise the caller waits
   the creation out and re-evaluates against the finished session, where the
   same stale check applies.
10. **Bash rule matching is the engine's semantics, never re-derived in Halo.**
    A `Bash(...)` whitelist rule handed over via `allowedTools` is evaluated
    entirely inside the Claude Code engine, which splits a compound command
    (`&&`, `;`, `|`, `$()`, backticks, newlines, wrappers like `bash -c`) on
    every shell separator and requires each part to match a rule on its own.
    This is an EXTERNAL assumption: the matcher lives in the selected CC
    installation, not in Halo. Real-CLI regression tests must recheck it when
    changing the verified version list. Halo deliberately runs no pattern test of
    its own — a second matcher would drift from the engine's and clear what it
    refused. The dependence is fail-closed by construction: any call the
    engine's rules do not auto-allow reaches the per-call gate
    (`apps/runtime/delegation-gate.ts`), which under a whitelist refuses
    unconditionally. An engine build that stopped splitting compound commands
    would therefore degrade the whitelist to whole-string matching — narrower
    than intended, never wider, never full access. Revalidate the splitting
    behavior when updating the verified CC versions (same as hard rule 5).
11. **A model call is reported through `model-call-telemetry.ts`, never by a
    consumer.** A new consumer that reads session frames feeds the shared
    observer; it does not emit `llm.invocation` itself. Both the chat consumer
    and the headless run consumer are peers of the same session stream, so a
    per-consumer emitter leaves the other path invisible and the two counts
    drift.

## 9) Reasoning Effort

Two inputs decide how hard a model thinks, and they are orthogonal:

- **Whether** — `thinkingEnabled`, per request. The composer always sends
  true (its slider's `'off'` is a picked level instead); IM and automation
  runs always think; only an HTTP caller can send false.
- **How hard** — `reasoningEffort` on the model's user override
  (Settings > Provider > Model Config), per model.

The composer's thinking slider adds a picked level that wins over both, `'off'`
included: a space conversation's own `reasoningEffort` (on the conversation,
like its model pin), a digital human's `userOverrides.chatReasoningEffort` (one
level for the digital human on every entry — its chats in Halo, IM and over
HTTP, team turns, and automation runs, which pass it to `resolveCredentialsForSdk`
and `applyReasoningEffort` the same way chat does), else a level an HTTP caller
put on the send. `pickReasoningEffort`
takes the first ladder level in that order, so a bad stored value falls
through; both stored fields are also validated where they are written. The
renderer's last-used level only seeds a new conversation — passed to
`createConversation`, so the warm-up that follows spawns at it — and never
rides on a send, so a conversation without its own level runs at the model
config.

Space input metadata keeps the request's thinking flag and any API-picked level.
Automatic continuations inherit the latest non-withdrawn human input's settings;
peer and system records cannot change them. The conversation's current picked
level still wins. This preserves explicit off after an idle session is reclaimed.

`reasoning-effort.ts` is the only place they combine. Call sites pass them to
`applyReasoningEffort(sdkOptions, thinkingEnabled, capabilities, requestedEffort)`
and never set a thinking option themselves; it writes the names the downstream
consumers read:

| Option | Read by | Ladder |
|---|---|---|
| `effort` | Claude Agent SDK (`--effort`) | `low` `medium` `high` `max` |
| `maxThinkingTokens` | Claude Agent SDK (`--max-thinking-tokens`) | token budget |
| `reasoningEffort` | `codex/options.ts` → `model_reasoning_effort` | `minimal` `low` `medium` `high` `xhigh` |
| `pickedReasoningEffort` | `codex/options.ts` → router key | the picked level alone |

Neither engine carries a picked level to the wire on its own. Codex's effort
reaches the router only as "thinking on". Claude Code's V2 session drops
`--effort`, and it decides a request's thinking shape from a model list frozen
at its release, so a Claude model newer than that list gets a legacy
`budget_tokens` block and no effort at all. Every Claude Code engine request is
routed through the local router (`PROXY_ANTHROPIC`, delegated auth, and the
OpenAI-compat providers alike), so the router is where the level is applied.
The pick travels in the router key (`BackendRequestConfig.pickedReasoningEffort`)
next to the Model Config value. The Claude path encodes the key before SDK
options exist, so each call site computes the pick once and hands the same
value to both `resolveCredentialsForSdk` and `applyReasoningEffort`; Codex
encodes its key from `sdkOptions.pickedReasoningEffort`.

The router reads both wires from one table,
`shared/constants/reasoning-effort-profiles.ts`. Its default is to forward a
picked level as is — upstreams that serve Claude Code or Codex already map
that ladder — and an entry exists only for a model where forwarding is known
to fail or do nothing: levels it rejects, an off switch it lacks (off then runs
at its lowest level), or an off switch in another field (`thinking.type` for
DeepSeek and GLM, `between_tools` for Sonnet 5.5). Precedence on both wires:
the pick, then the Model Config value verbatim, then a level inferred from the
request (held to `low`..`high` where the model has no profile ladder).

- OpenAI wire — `converters/reasoning-effort.ts` (`resolveReasoning`) yields
  `reasoning_effort` / `reasoning.effort` and, for a toggle model switched off,
  `thinking: {type: 'disabled'}`. The ChatGPT Codex adapter then holds the
  effort to the levels the account's model catalog lists
  (`supported_reasoning_levels`), else to the Codex CLI enum.
- Anthropic wire — `utils/normalize-anthropic-reasoning.ts` reshapes
  passthrough requests that carry a thinking block (Claude Code's auxiliary
  calls carry none and are left alone): an adaptive Claude model gets `thinking: {type: 'adaptive',
  display: 'summarized'}` plus `output_config.effort`; a budget model keeps the
  engine-sized budget. With no pick and no Model Config value it only repairs a
  block the model would reject (a legacy budget on an adaptive model becomes
  adaptive at the level the budget encodes).

Depth is frozen when the engine spawns: `--effort` is a launch argument and
Codex reads `model_reasoning_effort` at thread start, while the SDK's only
runtime setter is `setMaxThinkingTokens`. The resolved level
(`sdkOptions.reasoningEffort`) and the pick (`sdkOptions.pickedReasoningEffort`)
are therefore part of `computeCredentialsFingerprint`: a changed level rebuilds the session like a
changed model, and the renderer re-warms right after saving a conversation's
level so the rebuild happens off the send path. `ensureSessionWarm` applies the
conversation's own level through `applySessionReasoningEffort` — it must
resolve the same level the first send will, or the warmed session is rebuilt
on that send; and a session warmed without a level can never acquire one.

Switching thinking off is enforced by the router, not the engine: with no
`thinking` option set, a model whose default is adaptive keeps reasoning, and
`setMaxThinkingTokens(null)` clears the limit rather than stopping it. A picked
`'off'` reaches the router in the key, which sends each model the off switch
its profile names. An HTTP send with `thinkingEnabled: false` and no picked
level still only lowers the budget.

The native engine ladders overlap but neither contains the other, so local
launch/thread values are clamped to their engine's accepted enum. This does not
limit the separate picked level carried to the router: for example, a routed
`max` selection is not made unavailable merely because Codex's thread enum has
no `max`. The router applies the target's declared mapping and reports upstream
errors through the existing path. Frozen child reasoning is validated against
target capabilities before execution and encoded separately from native engine
launch defaults; unsupported modes are refused, not silently approximated.

`reasoningEffort` exists only on `ModelCapabilityOverride`, never on a preset:
a value there is always something the user typed, which is what makes
forwarding an unrecognized one safe. A change to it is part of the aiSources
signature (`config.service.ts`), so it invalidates sessions like any other
credential change — the toggle does not, since it is not config.

## 10) Request Identity (halo engine only)

When the active engine is `halo`, the SDK option builders (`sdk-config.ts`) attach
serializable `haloRequestIdentity` parameters. `halo/worker-setup.ts` builds the
`requestIdentity` through the SDK setup contract. The first-user-text projection
keeps complete histories off the host callback path.
The SDK is identity-agnostic — it has a
`RequestIdentity` seam and forwards whatever it is handed; every
provider-specific constant and algorithm lives host-side in
`request-identity-factory.ts` — except the reported Claude Code version, its
user-agent and its attribution line, which live in
`openai-compat-router/utils/claude-code-identity.ts` (read through the
router's public `identity.ts` surface). The router applies the same
fixed version to every request it forwards on its Anthropic passthrough path,
in both the header and the system prompt.

What the factory produces, per request:

| Field | Effect |
|---|---|
| `headers` | Client identity (`user-agent`, `x-app`, `x-stainless-*`), plus `x-claude-code-session-id` when a session id is supplied |
| `headersForAttempt` | Retry counter |
| `systemPrefix` | A text block prepended to the system array, carrying a per-request fingerprint derived from the first user message |
| `metadata.user_id` | Device id, optionally account uuid and session id |
| `betaQueryParam` | Beta features advertised by query parameter |
| `contextManagement` | Thinking-retention policy for long sessions — see below |

**`contextManagement` is the one field with a behavior effect, not just a wire
effect.** It sends `edits: [{ type: 'clear_thinking_20251015', keep: 'all' }]`,
which sets how much prior thinking is retained as a session grows. This is a
deliberate choice, confirmed by the product owner alongside the identity work
as a whole; it is also why the field is listed here rather than left implicit —
it changes existing long sessions, so it does not belong in a commit that
claims to be identity-only.

**Gated on the captured engine.** The block runs only for a session whose
explicit engine is `halo`; another concurrent engine never inherits it.

**Session id comes from the conversation.** `sdk-config.ts` passes
`conversationId` (a uuid) as `sessionId`, which is what populates both the
session header and `metadata.user_id.session_id`. Dropping it silently halves
the payload — as it did while the parameter went unpassed.

**Failure handling follows the execution boundary.** If the host cannot read its
device identity, it logs the missing identity and omits the setup parameters.
Once parameters reach the runtime, a setup failure rejects session creation and
follows the normal session error path.

**This is deliberate product behavior**, chosen so hallucination-prone gateway
paths see the same shape as a first-party client. It is not an accident of
bundling — it is why the SDK itself carries no provider identity. Do not
"clean it up" out of the host without a product decision.

## 11) User Settings Are Read at the Bottom; Entries Pass Nothing

Every place that starts an agent session — space chat (`send-message.ts`,
`session-manager.ts` warm-up), digital-human chat and automation
(`apps/runtime`), a team member's turn — used to receive the user's global AI
settings as parameters, and each forgot a different one. Digital humans ignored
the user's disabled tools; the prompt kept saying Halo could create digital
humans after the user switched them off.

Now the layers that assemble a session read the settings themselves, through
`user-agent-settings.ts` (`readUserAgentSettings`):

| Setting | Read by | Notes |
|---|---|---|
| `maxTurns`, `disabledTools` | `sdk-config.ts` | Engine-independent. Unset `disabledTools` means the built-in default list; the native team tools are always withheld. |
| Tools turned off on an MCP server's card (`userOverrides.disabledTools` of the MCP app) | `sdk-config.ts` via `helpers.ts getDisabledMcpTools` | Every user session of the space, whoever it runs for: Halo SDK matches `disabledMcpTools` by mounted server key and original tool name. Legacy card values also match earlier normalized tool names via `disabledMcpToolAliases`, scoped to the same server. The card receives original names from the SDK or the native probe and stores new edits separately. Ambiguous legacy choices stay closed only within their original connection. Codex renders the raw names as `disabled_tools`. Claude Code uses the normalized `disallowedTools` names from `mcp/tool-name.ts`. dsh's MCP client has no such filter, so dsh still offers them (logged). |
| `enableDigitalHumans` (tool) | `toolsets/base.ts` | Gates `halo-apps` in the base toolset. |
| `configDirMode`, `customConfigDir` | `sdk-config.ts` `buildSdkEnv` via `resolveClaudeConfigDir()` | Not per-entry: `CLAUDE_CONFIG_DIR` also holds the CLI credential slot, so internal tasks follow it too. |

**Two entries, not a flag.** `buildUserSessionSdkOptions` reads the settings.
`buildInternalTaskSdkOptions` deliberately does not (built-in defaults): a background task the user never asked for by
name — memory consolidation, team member proposals — must not inherit the tool
restrictions or turn cap the user set for their own sessions. Which call site
uses which:

| Call site | Entry | Why |
|---|---|---|
| `send-message.ts`, `session-manager.ts` `ensureSessionWarm` | user session | Space chat. The warm-up must match the send, and now cannot differ: neither passes anything. |
| `apps/runtime/app-chat.ts` | user session | Digital-human chat, IM, team members: a session the user's digital human runs on their behalf. |
| `apps/runtime/execute.ts` | user session | Automation the user installed and configured. |
| `apps/team/service.ts` `proposeMembersViaSdk` | internal task | One-shot, tool-less helper. |
| `services/memory-consolidation/runner.ts` | internal task | Housekeeping; confined to its workspace, replaces the prompt. |

**Organization access follows the same split.** Installed CLI tools add
nothing to a session: each tool's skill names its launcher by absolute path
(see `services/cli-tools/DESIGN.md`). What Halo lends a session's programs
lives in `session-host-env.ts`. `buildUserSessionSdkOptions` adds the
organization session variables (`applyOrgSessionEnv`, for example a sign-in
broker command) to the env of a user session serving the owner
(`organizationAccess`: never one built for an IM guest's or another person's
turn); their digest is part of `computeCredentialsFingerprint`, so signing in
or out, or the next turn serving someone else, rebuilds the session. Once the
MCP set is final, `prepareCreationTools` lends the session's browser
(`browser-program-host`) and records everything lent in `sessionHostEnv`;
dsh builds its child env itself, so `dsh/options.ts` forwards these variables
and, only with the final Operate Halo server, the complete scoped self-API
environment from `buildSdkEnv`. The dsh subprocess layer strips inherited tokens;
Halo's Bash executor supplies only this grant explicitly when starting commands,
leaving token filtering intact for other subprocesses. The credential fingerprint includes that grant
for dsh so a change of access cannot reuse a process with stale credentials.
Internal tasks get neither.

**Organization status reaches the model as a change-only system reminder**
(`org-context.ts`). The text names the sign-in state, the organization tools
ready to use (skill name and display name from `cli-tools`
`peekOrganizationTools`, at most ten: every tool whose current version the
build or the administrator catalog delivered, which is what the sign-in gates),
with a rule to use their skills first for the tasks they cover unless the user
names another tool, missing or expired capabilities, how the user signs in, and the
signed-in owner as `userId` (the login) and `userName` (`shared/org-account-identity.ts`,
read from the sign-in's `account` and from the organization's model account through
`peekOrganizationModelAccounts`, both in memory; never the provider's opaque
subject). The name the sign-in reports is kept. The login is what the sign-in
reports; a stored account never supplies it, since a name does not say whose
the account is and one left from another person would name them. A login too
long or needing a rewrite is left out rather than cut. The line says "owner" because a later turn
serving someone else reads it in the same history. It is wrapped in `<system-reminder>` and put ahead of an owner's turn
(space chat, digital-human chat, automation; every entry declares per turn
whether it serves the owner, and a turn serving anyone else is told nothing,
the hooks below included) only when it differs from what
that conversation (`spaceId` + `conversationId`) was last told; the record is
kept in memory once the engine accepted the turn, so after a restart a
conversation is told once more. On engines that run hooks,
`buildUserSessionSdkOptions` adds a `PostToolUse` hook on the shell tool that
appends the reminder to the tool result when the status changed during a run,
and a `PreCompact` hook: the Halo engine carries the current status forward in
compacted context, other engines are told again at the next turn. Nothing is
sent without organization sign-in or while its state is still loading.

**A policy narrows, never re-opens.** `applyCapabilityPolicy`
(`apps/runtime/capability-policy.ts`) adds its withheld tools to the session's
`disallowedTools` instead of replacing them, so a tool the user disabled stays
out of an IM guest's or a borrowed teammate's turn even where the policy would
have granted it.

**Capability context follows the mounts.** The platform introduction does not
advertise optional digital-human management. Its availability follows the actual
`halo-apps` mount, with the global switch and caller restrictions unchanged.
App Instructions remain the owner's exact text. Browser uses a short host hint;
terminal instructions travel through service metadata rather than a host chapter.
Operate Halo retains a capability entry; its reference result supplies execution
rules before endpoint details.

**Rationale check for digital humans.** The config directory and skills already
reached digital humans before this change (`buildSdkEnv` fell back to the
persisted `configDirMode` for every entry, and project/user setting sources were
always on). What actually changed for them: the user's `disabledTools`
and the digital-humans switch now apply. Release notes must not claim
digital humans newly gain the CC config directory's skills or CLAUDE.md.

A new call site decides the same question: is this the user's session, or work
the system does for itself? Do not add a setting parameter to either entry.

**Base toolset** (`toolsets/base.ts`, `buildBaseToolset`): web search, Halo
documentation (with the authoring gate `halo-apps` shares) and `halo-apps`
(while digital humans are enabled). The space chat broker, digital-human chat
and automation all start from it and remove what does not apply to them at
their own call site, with the reason. Not in the base: conversation
collaboration and everything granted per conversation or per permission.

**Entry x capability matrix**: `tests/unit/services/agent/entry-capability-matrix.test.ts`
runs the real entries and records which servers and which settings each one gets.
Adding a capability or an entry means updating that table; a server that shows up
in a row unlisted fails it.

## Engine bindings and history handoff

`shared/types/engine-session` records the one current `{ version: 1, engineId,
sessionId }` binding. Legacy `sessionId` values remain readable and unchanged until
an entry opts into engine-aware selection. An explicit `engineOverride` is distinct
from the origin badge and from the app-wide default. A completed replacement is
published with compare-and-swap against the state captured before preparation, so
a retired consumer cannot overwrite a newer engine's binding.

`engine-handoff.ts` is the shared, storage-independent boundary. Its pure planner
resumes the current binding, including compatible historical CC records on Halo
when no explicit override or recorded external CC choice applies. Other engine changes receive the
latest Halo transcript as bounded JSON historical data in the first **user** input;
no prior tool call is dispatched and no history is made into a system instruction.
Reasoning is excluded; visible messages, tool results, goals and file references
are retained. A tool result whose images were saved as files hands over its text
and where each image is (`savedImages`), so the next engine can open one; image
data never enters the handoff. Any omission is explicit and names the absolute complete transcript
path. CC/Halo native-format similarities do not authorize resuming an outdated A
session after another engine B has produced newer records.

Conversation and app session stores own their persistence and bounded history
readers. App `_session-ids.json` entries remain strings for legacy runs; an opted-in
run's entry becomes the versioned binding, atomically in the same file. The legacy
read API still returns a session-id string. Preparation/serialization does not
write a binding; the session owner commits only after preparation succeeds.

**When the record cannot be restored as it was.** Whenever a resume has Halo's
transcript to fall back on (`SessionGates.recoverNativeSession`, offered by space
chat, digital-human chat and run follow-ups for every resumed session), a native
record that is missing, unreadable, or would come back with gaps is replaced by
that transcript as handoff context, and the conversation's sink records a
`continuity-notice` line just before the input that carries it
(`TurnSink.onContinuedFromRecord`; shown in Halo, never sent to an IM party).
The halo engine reads the record itself, so the host asks it for `strictResume`;
the SDK then refuses a record it would have to repair (`RESUME_HISTORY_UNAVAILABLE`,
mapped to `NativeSessionResumeError` in `halo/index.ts`). Halo continuation fails
if neither the native record nor the recorded transcript can be restored; it never
starts an empty session in place of that history. Other engines' legacy unbound
resume retains its existing fallback; a bound resume without history fails.
Deliberate engine changes
are handoffs too but are not losses and carry no notice.

Opted-in Codex bindings pass `strictNativeResume: true`. A rejected `thread/resume` raises `NativeSessionResumeError` without starting a fresh thread; the session owner decides how to rebuild from neutral records. Startup failures close the app-server, RPC handlers and MCP bridge before returning. Legacy unbound Codex resume retains its earlier fallback contract.

Dsh has no native resume. A necessary process replacement restores the recorded
context through the same recovery slot before starting a new native session ID;
without a readable record it fails. A resident session keeps its live context.
The adapter also rejects direct resume requests instead of reusing an ID for an
empty runtime.

New space conversations carry `engineRoutingVersion: 1`, which makes their existing
`engineId` the initial routing identity even before the first native session is
ready. Legacy records are not backfilled: their old origin badge cannot identify
current user intent. Historical automatic CC identities still follow the shared
compatibility policy and route to Halo. Generic conversation updates cannot rewrite
this version or initial identity; an explicit change uses `engineOverride` instead.

## Host-owned collaboration

Halo supplies the scoped collaboration MCP server for every engine. Engine-native
Agent/Task and team-management tools are always withheld, independently of a
user's optional tool restrictions. CC receives the deny list at its final CLI
argument boundary. Codex disables both native multi-agent feature generations in
thread configuration. The dsh composition and runtime bundle omit its native
collaboration plugins entirely. The Halo SDK adapter selects hosted mode.

Native execution catalogs are not advertised in engine capabilities or session
initialization. Session liveness follows actual turns, queued input and leases;
old native-team thoughts cannot pin an idle engine or force a different stop path.
Historical transcript fields remain readable. `tool-message-handler.ts` handles
ordinary tool-owned nested messages and external background-command progress,
without owning a collaborator registry or detecting native teams.

CC skill calls are checked at the engine boundary because `context: fork` can
start native execution without calling the disabled Agent tool. The advertised
command catalog is filtered once per session and reused while the advertised
list is unchanged; a changed list (for example after `reload-skills`) is
re-evaluated. The execution check itself reads cached, bounded metadata for the
selected skill only; neither path scans skills at startup or on every turn.
Fork-mode and uninspectable skills are refused, as are direct commands that
cannot be matched to an inspectable inline skill or a supported session command.
Error messages require removing the fork setting before retrying.
