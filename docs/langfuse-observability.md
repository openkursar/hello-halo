# Langfuse / OTLP Observability

Halo can export every AI turn — prompt, reply, tool calls, token usage — to an
observability backend. The export targets are **Langfuse v4** (OTLP, default),
a **generic OTLP/HTTP collector**, and **LangSmith**; exactly one target is
active at a time (the setting selects the destination, not parallel channels).
The legacy Langfuse v3 JSON ingestion API was retired upstream in Nov 2026 and
is not implemented.

> Privacy: enabling this sends the full content of conversations and tool
> calls — including code, file contents, and any secrets they mention — to the
> configured third-party service. The settings UI asks for confirmation on
> every enable; there is no usage-only mode yet.

## Settings

**Settings → Advanced → Observability (Langfuse / OTLP)**

| Field | Meaning |
|---|---|
| Enable | Master switch, default off. Applies to new turns. |
| Base URL | Langfuse host (e.g. `https://cloud.langfuse.com` or a self-hosted installation) or an OTLP host (e.g. `https://api.smith.langchain.com`). |
| Public Key | Required for Langfuse (`pk-lf-...`). For the LangSmith target it is the project name (sent as the `Langsmith-Project` header). The generic OTLP target sends no auth headers. |
| Secret Key | Langfuse `sk-lf-...` or LangSmith `lsv2_...`. Not used by the generic OTLP target (a collector may not use authentication). Encrypted at rest (`gmcred:v2:`) when `credentialAtRestSafe` is on; masked to `***` on remote-output paths (HTTP), while the desktop renderer reads it back in plaintext per the existing credential convention so it stays editable; never logged. Changing the destination (target or host) clears the stored key rather than forwarding it across vendors/hosts. |
| Export target | `Langfuse` (v4 OTLP, default), `Generic OTLP / HTTP collector`, or `LangSmith`. |

**Scope**: digital-human override > global > off — a digital human set to
**On keeps exporting even when the global switch reads off** (the section
copy states this explicitly). Each digital human can follow the global
switch, force reporting on, or force it off (its settings → Advanced).
Connection fields are global only; a digital-human On validates them first
and refuses with an inline hint when they are missing. Every effective
false→true transition asks the same privacy confirmation the global switch
asks on every enable (there is deliberately no persisted acknowledgement —
each off→on re-confirms), including Off → Follow global while the global
switch is on. The enable toggle and Save are guarded: without a Base URL,
Secret Key (and Public Key for the Langfuse target; plain `http://` is
refused off-loopback) they refuse with an inline hint instead of silently
skipping every turn. A destination change (target or host) clears the stored
Secret Key rather than forwarding it to the new vendor/host.

## Architecture

```
engine adapters (already normalized to CC frames)
  → observability/observer.ts      (engine-agnostic; one implementation)
  → observability/model.ts         (normalized trace/generation/tool-call)
  → observability/exporter.ts      (factory; one target active at a time)
      ├─ langfuse-exporter.ts      (Langfuse v4 OTLP)
      ├─ otlp-exporter.ts          (generic OTLP/HTTP, or the LangSmith variant)
      └─ queued-exporter.ts        (shared bounded retry queue)
```

The tap lives in `processStream` (`stream-processor.ts`), the single point
where every engine's normalized frames and the chat surfaces (space chat,
digital-human chat) already converge; automation runs read the engine
headlessly, so `apps/runtime/execute.ts` wires the same observer at its read
loop with the owning app id and the `automation` channel. **No engine-specific
reporting code exists, by design**: a new engine needs zero changes here — its
adapter's normalized frames flow through the pipeline unchanged. Engine-native
telemetry (e.g. Claude Code's OTEL) remains a possible future acceleration
channel, never the primary path.

### Normalized model

- **Trace** — one user turn: name (answer's first line, else the question's),
  start/end, input, output, session id, metadata.
- **Generation** — one model call: model, start/end, output, thinking (when the
  engine exposes it), usage `{input, output, total, cacheRead?, cacheCreation?}`.
- **ToolCall** — one tool execution, parented to its generation: name, input,
  output, duration, error flag.
- Traces carry `engine` and `spaceId` in metadata on every export, plus
  `status` (`ok` / `aborted` / `interrupted` / `quiet`) recording how the turn
  ended; `engineVersion`, `appId` and `channel` are added when known. The
  `engine` field is the key filter for triage.

Missing information is left absent, never fabricated (code comments carry the
same contract): no usage reported → no `usage` field (never zeros); no tool
input → name and status only; engines that only produce whole-turn output get
exactly one generation covering the turn.

### Delivery contract

- One OTLP trace per turn; 2xx on the POST is "accepted". No destination
  offers a reliable immediate read-back (v4 ingestion is asynchronous), so
  none is attempted — a read-after-write 404 would spuriously drop accepted
  traces. (The retired v3 ingestion batching rules — 40-event/400 KB chunks,
  `trace-create` ordering, write-after-read — do not apply to this exporter
  and are not implemented.)
- Failures retry with later exports, up to 3 attempts in total, then the
  trace is dropped with a warning. Disabling the switch or changing the
  destination discards the pending queue — full-content traces never keep
  draining to a destination the user left.
- The in-memory queue is bounded two ways: at most 50 traces AND 64 MB of
  retained content (original records plus prepared payloads). A stalled
  receiver with large results therefore cannot grow memory without limit.
  The in-flight entry is never evicted; when it alone blocks admission, new
  arrivals are dropped with a warning. An entry larger than the whole budget
  is admitted alone, attempted up to 3 times, and counted from admission.
- Requests carry a timeout (`AbortSignal.timeout`, 10s). Shutdown starts the
  flush concurrently with unrelated teardown and only races it at the end
  (3s bound) — a stalled receiver never serializes cleanup inside the ~5s
  quit budget.
- A single turn over the 4 MB request budget has its content fields
  budgeted per field (1 MB each for input/output/thinking) with a marker,
  then omitted entirely if still too large; identity, status and usage
  attributes are never touched. Payloads are prepared once before queueing
  so retries never repeat the work.

## Per-engine capability matrix

What the normalized stream currently carries per engine:

| Information | Claude Code | Codex | Halo SDK | DeepSeek (dsh) |
|---|---|---|---|---|
| Message deltas & final text | yes (token stream) | yes (item stream) | yes | yes (chunk stream) |
| Tool name + input + output | yes | yes (some via synthetic mapping) | yes | yes |
| Token usage (in/out/cache) | yes (read + creation cache) | yes (read cache; creation = 0) | yes (read + creation) | yes (read + write cache) |
| Model identifier | yes | yes | yes | yes |
| Native OTEL | yes (not used as the primary path) | experimental, not exposed | no | no |

New engines (e.g. pi) appear here with whatever their normalized frames carry;
no adapter change is needed for reporting.

## Export targets

- **Langfuse v4 (default)**: `POST {baseUrl}/api/public/otel/v1/traces` with
  `x-langfuse-ingestion-version: 4`; `Authorization: Basic base64(publicKey:secretKey)`
  (project derived from the key pair) or `Bearer <secretKey>` when only a
  secret key is set. Generation spans carry the `gen_ai.*` core attributes
  v4 surfaces as generations; cache detail rides `usage.cache_read` / `usage.cache_creation` alongside `usage.input/output/total`.
- **Generic OTLP / HTTP**: `POST {baseUrl}/v1/traces`, no vendor headers —
  any OTLP/HTTP collector.
- **LangSmith**: `POST {baseUrl}/otel/v1/traces`, headers `x-api-key: <secretKey>`
  and `Langsmith-Project: <publicKey or "default">`. Verified (2026-12):
  first delivery answers 200, an identical redelivery **409** — the ingest
  layer's proof the trace stored. On current LangSmith, OTLP spans are not
  returned by the classic runs REST API; visual confirmation is in the UI.
- Live smoke tests ship at
  `tests/unit/services/agent/observability/langfuse-live.test.ts` and
  `langsmith-live.test.ts`, skipped unless `OBSERVABILITY_LIVE=1`;
  credentials come from the environment only.

## What leaves Halo (worked example)

For one user turn — "fix the flaky login test" on Claude Code — the target
receives one OTLP trace with two generations and one tool span (synthetic
numbers). `trace.input` (prompt text) is populated **when the stream exposes
it**: either as `user` message text blocks or via the caller's `messageContent`.
Resident consumer sessions do not pass `messageContent`, and adapters that
drop prompt echoes (Codex drops `userMessage` items by design) leave
`trace.input` **absent** — prompt echoes from chat history are never
backfilled, so repeated turns never duplicate a previous prompt:

| Object | Fields sent | Example |
|---|---|---|
| trace | name, times, `input` (prompt text **when present in frames**), **full reply text**, session id, metadata | input `fix the flaky login test` (or omitted when prompt echo is dropped), output `Fixed — the session fixture was sharing state…`, metadata `{engine: 'anthropic', status: 'ok', spaceId: '…'}` |
| generation ×2 | model, times, reply text of that call, thinking (when exposed), usage | call 1: `claude-x`, usage `{input: 6400, output: 210, cache_creation: 5100}`; call 2: usage `{input: 9100, output: 480, cache_read: 5100, cache_creation: 1050}` |
| tool span | name, times, **tool args JSON**, **result text**, error flag | `Bash`, input `{command: "npm test -- login"}`, output `3 passed` |

So today **replies and tool contents always leave Halo when the switch is
on, and prompts whenever the stream exposes them** (Claude Code and Halo SDK
emit user frames; Codex's consumer path drops prompt echoes so its traces omit
`input`). There is no usage-only mode. One is easy to add (a redaction
setting that drops input/output fields and keeps usage + timing + model +
tool name/status) but does not exist yet.

### Relationship to Halo's own usage telemetry

The existing `llm.invocation` analytics events and the local token-usage
display read the same normalized frames but are separate pipelines to
separate destinations: enabling observability changes nothing about them, and
nothing is double-reported inside Halo. For the turn above: both paths count
**2 model calls** — a retried API request that fails before generating (e.g.
a 429) consumes no tokens anywhere and is not a generation in either path;
a retry that succeeds is a billed call and counts as one call in both. The
one gap: `llm.invocation` carries only input/output tokens, while the
observability generations also carry cache-read/cache-creation — both derive
from the same per-call usage frames, so a future refactor can source both
from one normalized usage record.

## Troubleshooting

- **401 on Langfuse ingestion**: almost always an organization-level API key
  used where a **project** key (pk-lf-... / sk-lf-...) was required. Create
  project keys in Langfuse → Project → Settings → API Keys.
- **Nothing exported**: check the `[Observability]` log lines — the switch
  resolves per turn (digital-human override > global > off), missing
  connection fields degrade to off with a warning, and failed deliveries
  retry up to 3 attempts before dropping with a warning.
- **Nothing exported at all**: the switch resolves per turn — digital-human
  override > global > off — and a missing baseUrl/secret degrades to off with a
  warning instead of breaking turns. Check `[Observability]` log lines.

## Rollback

Disable the switch (globally or per digital human). No session rebuilds, no
engine protocol changes — the observer becomes a no-op when disabled. To remove
entirely, revert the PR; the only persisted state is the `observability` config
section and the per-digital-human override, both inert without the code.
