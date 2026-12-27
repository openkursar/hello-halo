# Halo Architecture

## Remote access boundaries

- Optional distribution `relayTrust` binds one HTTPS control URL to runtime and system roots, or exclusively to one public root when `caPem` is supplied. `providers.ts` selects the product policy; `relay-tls.ts` validates it and scopes trust to control requests and the same host’s reverse TLS connection. Never change global trust or move saved credentials to a new endpoint. Relay can terminate control TLS directly using its tunnel key pair.

- Desktop-only `remote:client-count` carries the current WebSocket count, not identities or a full status snapshot. It counts connections, not distinct authenticated users, and invalidates the local roster on authentication changes. Only the desktop settings panel reads `remote:connections` over IPC; never include its authenticated remote-control rows in HTTP status or WS broadcasts. The bridge passes display-only Relay identity through a one-use, process-local reference.

- The main entry registers the HTTP host adapter with `services/remote` before desktop and server startup. HTTP consumes only the transport-facing `services/remote/access.ts` entry for session checks and connection descriptions; it never loads the coordinator through that entry. The Desktop Remote Server owns HTTP and `/ws` application behavior. `src/main/services/remote/providers.ts` selects Cloudflare or Halo under the tunnel policy. A tunnel failure must not stop LAN access or switch providers silently.
- `relay-client.ts` handles enrollment and reconnect; `reverse-http2.ts` accepts only Halo API streams and fixed WebSocket upgrades over outbound TLS. The matching Go module is `relay/`: `tunnel` owns transport, `binding` owns durable grants, `device` composes directory snapshots, `web` verifies local assets and `relay` wires the reference handlers. See [wire contract](../../../relay/PROTOCOL.md).
- `npm run build:web` produces `dist-web/` independently of Desktop and Capacitor. `DeviceManagerPage` uses the [same-origin directory](../../../src/shared/remote-device-directory/PROTOCOL.md). Official browser sessions require separate metadata. Do not copy native server credentials into the browser or fetch renderer bundles from connected desktops.

> For AI developers: Read this file to understand the project's complete technical architecture.
> Primary source of truth for structure, conventions, and contracts.

## 1) Layer Model

Tiers are ordered bottom-up; each tier may depend only on the tiers **below** it.

```
Renderer (src/renderer)
  - pages/components/stores; desktop UI and remote web UI

Transport (src/main/ipc, src/main/http, src/preload)
  - thin request/response + event plumbing; NO business logic
  - http/routes is split per domain (config/space/agent/artifact/apps/store/im/...)

Apps Layer (src/main/apps)
  - spec            : App YAML parse + validate
  - manager         : install/config/status persistence + skill lifecycle
  - skills          : scoped skill inventory, effective copies, file-oriented management and legacy migration
  - runtime         : activation/execution/activity/escalation
                      + im-channels/ (IM provider plugins)
                      + sources/ (file-watcher, schedule-bridge, webhook event sources)
                      + dispatch-inbound (IM → app-chat/prompt-chat)
                      + registers services/app-bridge at init (see §2)
  - conversation-mcp: in-process MCP server for app management tools
                      (documentation reading is NOT here — see services/official-docs-mcp)

Services Layer (src/main/services)
  - domain services: agent, ai-browser, ai-sources, space, conversation,
    artifact, analytics, remote, git, etc.
  - skills         : bounded file discovery, canonical identities, per-file preferences and safe package operations
  - app-bridge.ts   : DI seam so services reach Apps data, the effective skill catalog and the host of an
                      agent execution's delegated work without importing up
  - memory-consolidation: background agent that reorganises an oversized memory
                    (digital human or space) into topics; space turns reach it
                    via the onAgentEvent turn-end signal, never from services/agent
  - openai-compat-router (src/main/openai-compat-router) sits in this tier:
    services/agent starts it and encodes backend configs through its index;
    it depends on services only through the standalone proxy-fetch utility,
    never through a domain service. Its runtime seams are the request
    credential resolver, which gives each proxied request its account's
    current token, and the group plan resolver (`setGroupPlanResolver`), which
    names the members of a load-balancing group; ai-sources registers both at
    bootstrap. It owns the Claude Code identity sent
    upstream (utils/claude-code-identity), which services/agent reads
    through the router's index.

Platform Layer (src/main/platform)
  - store       : SQLite manager + migrations foundation
  - scheduler   : persistent job engine
  - event       : event routing/filter/dedup
  - memory      : memory.md + topic wiki per owner (digital human, space): layouts,
                  turn rendering, write lock + engine-hook write guard, file side
                  of consolidation; standing conventions shared across owners
  - background  : keep-alive + tray + daemon browser
  - turn-gate   : generic exclusive turn reservation + permission-aware mailbox
                  (public facade over the engine-independent SDK `/collaboration`
                  library; importing it starts no engine or background work)
                  (shared by team, conversation interop, app chat, IM and automation;
                  batches matching authority, isolates different/unknown authority,
                  flushes startup arrivals on readiness; see its DESIGN.md)
  - file-cache  : caches of values derived from files, valid while the file's
                  stamp (size + mtime + inode) is unchanged (`createStampedLru`)
  - refresh     : the one background-refresh mechanism — RefreshSchedule
                  (freshness, backoff, one run at a time), app signals (window
                  focus, wake) and a jittered backstop timer; callers own the
                  request (model catalogs, CLI catalog). See its DESIGN.md

Foundation Layer (src/main/foundation)  ← bedrock, zero upward deps
  - config.service, config-encryption, crypto-envelope, credential-safety
  - secure-storage, window, protocol, logging/, product-config
  - path-containment (how file-tool path arguments resolve; containment checks)
```

## 2) Dependency Direction (Must Hold)

- Dependencies flow **downward only**:
  `renderer -> transport -> apps -> services -> platform -> foundation`.
- **foundation** is the bedrock: it imports only Electron/Node/`shared` — never
  `platform/services/apps/http`. Anything config/log/window/crypto/product-config
  belongs here. A foundation file importing an upper tier is always a bug.
- File-picker calls use `foundation/file-dialog` to retain their last successful
  directory across launches. The lazy, bounded native-dialog state lives in
  Electron userData; explicit caller paths retain precedence.
- `apps/runtime` is the orchestration boundary; do not push runtime orchestration
  into transport layers.
- `platform/*` stay generic infrastructure (not renderer-specific, not UI-coupled),
  and must not import `services/apps`. (Two legacy exceptions remain and are
  tracked as debt: `platform/background/daemon-browser` reuses `services/stealth`
  + `services/ai-browser/download-utils` — daemon-browser is browser-domain code
  co-located in background for lifecycle reasons.)
- **Dependency inversion seams** keep the direction clean where a lower tier needs
  a higher tier's behavior at runtime:
  - `services/app-bridge.ts` — the agent engine and space service reach the App
    manager / `halo-apps` MCP server / MCP-change events, and the host that runs
    the work an agent execution delegates (`agent/execution`), through this seam;
    `apps/runtime` registers the concrete impls at startup (`registerAppBridge`).
  - `services/conversation-interop/source.ts` — the conversation directory behind
    `conversation_read`/`conversation_send` is a set of registered
    `ConversationSource`s; the space's own conversations are built in and
    `apps/runtime` registers the digital-human source from `bootstrap/extended.ts`
    (`registerConversationSource`). No ordering constraint; see the module DESIGN §9.
  - Pattern mirrors `apps/runtime/im-channels`'s `setActiveImChannelManager`.
  - Type-only imports across a boundary are erased at runtime and are allowed.
- Shared renderer-safe types belong in `src/shared/*`.

## 3) Engineering Baseline (Non-Negotiable)

- **Modularity and boundary clarity are mandatory.**
- **Preserve quality and maintainability; assess performance before implementation** under the `product-principles` §1 human-approval gate.
- Essential startup path remains minimal; heavy work stays in extended/lazy flows.

## 4) Directory Structure

```
src/
├── main/                              # Electron Main Process
│   ├── index.ts                       # Main entry, app lifecycle
│   ├── bootstrap/                     # essential.ts (sync) + extended.ts (async)
│   ├── foundation/                    # Bedrock tier (zero upward deps): config.service,
│   │                                  #   config-encryption, crypto-envelope,
│   │                                  #   credential-safety, secure-storage, window,
│   │                                  #   protocol, logging/, product-config,
│   │                                  #   path-containment (file-tool path boundaries)
│   ├── controllers/                   # Business logic shared by IPC & HTTP
│   ├── http/                          # Remote Access: Express + WebSocket
│   │   ├── routes/                    #   Per-domain route modules (*.routes.ts) +
│   │   │                              #   _shared.ts (imports/helpers barrel) +
│   │   │                              #   _path-guard.ts (which paths a remote client may
│   │   │                              #   read/write; validateFilePath) +
│   │   │                              #   index.ts (thin aggregator). NO business logic.
│   │   │                              #   *.routes.meta.ts declare each route's AI exposure
│   │   │                              #   (ai/wrapped/internal); _meta-types.ts + _meta-groups.ts
│   │   │                              #   are their contract. Build-time input only — never
│   │   │                              #   imported by a handler.
│   │   └── self-api/                  #   Second, loopback-only Express listener the agent
│   │                                  #   drives with curl. Same registerApiRoutes handlers
│   │                                  #   behind its own token, allow-list and response
│   │                                  #   redaction. See services/api-ref.
│   ├── ipc/                           # IPC handlers (one module per domain)
│   │   └── rpc.ts                     #   registerRpcHandlers() — typed-RPC registrar
│   ├── apps/                          # Apps Layer (spec, manager, runtime, conversation-mcp,
│   │                                  #   team, federation). runtime/ also hosts sub-runtimes:
│   │                                  #   runtime/team (coordination kernel: message-bus,
│   │                                  #   blackboard, orchestration), runtime/federation
│   │                                  #   (cross-node offices: coordinator, manager, feed
│   │                                  #   substrate log/, ctrl-feed, session-feed, authority/),
│   │                                  #   runtime/im-channels (IM providers)
│   ├── platform/                      # Platform Layer (store, scheduler, event, memory, background, refresh, ...)
│   ├── openai-compat-router/          # Anthropic <-> OpenAI bridge; identity.ts is its pure Node identity surface
│   └── services/                      # Domain services — grouped by role:
│       ├── agent/                     # Agent engine — largest subsystem. See agent/DESIGN.md
│       │   │                          #   One persistent consumer per session; per-surface
│       │   │                          #   destinations behind TurnSink (agent/DESIGN.md §3.1)
│       │   └── toolsets/              #   Toolset Broker — on-demand in-process MCP loading. See toolsets/DESIGN.md
│       ├── ai-browser/                # AI Browser + tools/
│       ├── ai-terminal/              # AI Terminal (pty + xterm headless + MCP tools). See ai-terminal/DESIGN.md
│       ├── ai-sources/                # Multi-provider auth + providers/
│       ├── browser-live/              # Live AI browser for remote owners. See browser-live/DESIGN.md
│       ├── cli-tools/                 # Pure JS on the bundled runtime or platform-specific
│       │                              #   native partner tools from the catalog: `.hcli`
│       │                              #   import transaction, immutable content-addressed versions,
│       │                              #   launchers at a fixed path and a skill per usable tool. Pure
│       │                              #   Node. host.ts imports bundled tools (resources/cli-preset) in
│       │                              #   an idle task; sessions and terminals get no PATH change.
│       │                              #   Catalog delivery lives in store/backend. See cli-tools/DESIGN.md
│       ├── enterprise-identity/       # Optional company sign-in (QR or browser) from a build-supplied provider;
│       │                              #   hands short-lived per-audience credentials to bound
│       │                              #   CLI tools' processes only, and optional browser
│       │                              #   cookies to the built-in browser. See enterprise-identity/DESIGN.md
│       ├── browser-program-host/      # Loopback WebCLI host protocol v1: programs a session runs
│       │                              #   use that session's AI Browser context. See its DESIGN.md
│       ├── analytics/                 # Usage analytics
│       ├── api-ref/                   # `halo_api_ref` toolset — the manual for Halo's own
│       │                              #   HTTP API, generated at build time into
│       │                              #   resources/api-ref/ by scripts/gen-api-ref.mjs.
│       │                              #   Reads generated files only: the coupling to the
│       │                              #   transport layer is build-time, never runtime.
│       ├── canvas-show/               # `canvas_show`: the AI brings its page, a terminal or a file in front
│       │                              #   of the user. Main asks every client (canvas:show-request) and takes
│       │                              #   the best answer; clients decide whether the screen moves. Mounted
│       │                              #   for space chat (broker) and a digital human's own chat only
│       ├── code-review/               # The changes view's review buttons: snapshot, background review
│       │                              #   conversation, built-in review task, latest review per
│       │                              #   repository. See code-review/DESIGN.md
│       ├── email-mcp/                 # Email-as-MCP tool server over the mailboxes the caller lists per call
│       │                              #   (own settings + a sign-in's mailbox, composed in apps/runtime/mail-accounts);
│       │                              #   message ids name mailbox, folder and UID
│       ├── git/                       # git CLI for a space's repositories (remembered paths + shallow/opened-file discovery):
│       │                              #   status, change lists for four compare scopes, file sides,
│       │                              #   working-tree snapshots, stage/discard/commit/sync. Reads take
│       │                              #   no index lock. No agent/conversation deps. See git/DESIGN.md
│       ├── git-bash/                   # Windows bash env for Claude Code CLI (detection + installer + mock fallback)
│       ├── health/                    # Diagnostics & recovery
│       ├── logging/                   # Logging subsystem: controller (Developer Mode toggle)
│       │                              #   + transports (http-raw.log, halo-sdk.log) + redact utils.
│       │                              #   Single subscriber for config.agent.developerMode;
│       │                              #   transports expose setLevel/setEnabled only.
│       ├── media-reader/              # Timed frames and sound from an authorized file descriptor; analysis/
│       │                              #   streams low-resolution changes in a one-shot worker outside ASAR
│       ├── media-runtime/             # Resolves the packaged decoder without a system PATH lookup
│       ├── notify-channels/           # Outbound notification channels (Email/WeCom/DingTalk/Feishu/Webhook)
│       ├── ocr/                       # On-device OCR (tesseract.js engine + ocr_image MCP server);
│       │                              #   shared by tlon ingest, chat toolset, digital-human runtime
│       ├── official-docs-mcp/         # `read_halo_doc` — Halo's own documentation as a tool.
│       │                              #   Always-on at all three chat entry points; see §17.2
│       ├── perf/                      # Performance monitoring
│       ├── remote/                     # Remote Access: HTTP-server + Cloudflare tunnel coordination (service + tunnel + issuer-client)
│       ├── stealth/                   # Anti-detection evasions
│       ├── web-search/                # Web search MCP server
│       ├── workday-calendar/          # Mainland China holiday calendar for "working days only"
│       │                              #   schedules: downloaded (product.json `workdayCalendarUrl`)
│       │                              #   at most daily via proxy-fetch, kept in the Halo dir,
│       │                              #   each day decided locally; apps/runtime consults it
│       ├── updater/                   # Auto-update. Two paths behind one surface:
│       │                              #   electron-updater (mac/linux/win installer) and
│       │                              #   the Windows staged path (background unpack +
│       │                              #   directory swap). See updater/DESIGN.md
│       └── *.service.ts + utilities   # Domain singletons: config, conversation, space,
│                                      #   artifact, artifact-cache, search,
│                                      #   window, onboarding, notification,
│                                      #   announcement (static-feed poll → toast; the only
│                                      #     server→client push that is not version-coupled),
│                                      #   protocol, api-validator, model-capabilities,
│                                      #   secure-storage, browser-view, browser-policy,
│                                      #   browser-popup, browser-compatibility,
│                                      #   watcher-host
│                                      #   (+ utilities: browser-login-pages, proxy-fetch,
│                                      #    proxy-policy — the one place proxy and NO_PROXY
│                                      #    decisions are made, for fetch, browser and child envs;
│                                      #    child-env — edit a child env's PATH only through
│                                      #    updateEnvPath: a Windows copy of process.env keeps `Path`)
│
├── worker/                            # Utility processes (file-watcher)
├── shared/                            # Cross-process types, constants, protocols
│   ├── types/                         # ai-sources, artifact, health, notification-channels
│   ├── apps/                          # app-types, spec-types, team-types, im-keys,
│   │                                  #   capability-policy (what a non-owner caller may
│   │                                  #   make a digital human do — shared by IM guests
│   │                                  #   and teammates; enforced in apps/runtime/capability-policy)
│   └── constants/                     # providers, ignore-patterns, display-scale,
│                                      #   model-capabilities (wire-id → capability
│                                      #   inference), model-pricing (wire-id → list
│                                      #   price; data in shared/data), model-runtime-limits,
│                                      #   reasoning-effort
│
├── preload/
│   └── index.ts                       # Exposes HaloAPI to renderer (source of truth for IPC)
│
└── renderer/                          # React Frontend
    ├── App.tsx, main.tsx
    ├── api/                           # Unified API adapter (IPC or HTTP transport)
    ├── pages/                         # **All full-screen views** (one file per renderView case):
    │   │                              #   Convention: every case in App.tsx renderView()
    │   │                              #   must correspond to a file in pages/.
    │   ├── SpacePage.tsx              #   Space/project view
    │   ├── SpacesPage.tsx             #   Workspace management (cards; rename/delete/reorder)
    │   ├── SettingsPage.tsx           #   App settings
    │   ├── AppsPage.tsx              #   Digital humans management
    │   ├── StorePage.tsx              #   Marketplace browse/detail
    │   ├── TlonPage.tsx               #   Knowledge base management
    │   ├── SetupPage.tsx              #   First-time login flow
    │   ├── GitBashSetupPage.tsx       #   Windows Git Bash installer
    │   ├── ServerConnectPage.tsx      #   Capacitor: add/connect to server
    │   └── ServerListPage.tsx         #   Capacitor: multi-server list
    ├── components/                    # UI sub-components by domain (NOT full-screen views):
    │   ├── apps/                      #   Apps management
    │   ├── canvas/                    #   Content Canvas + viewers/
    │   ├── chat/                      #   Chat stream + tool-result/ + transcript/ (native
    │   │                              #   transcript scrolling for every chat surface — no
    │   │                              #   list virtualization; see transcript/DESIGN.md)
    │   │                              #   + work-history/ (a reply's folded work: words first,
    │   │                              #   operations on request; see work-history/DESIGN.md)
    │   ├── ai-config/                 #   Model/source controls: ModelSelector + thinking
    │   │                              #   slider, quota ring, provider picker
    │   ├── layout/                    #   Header, NavRail, SpaceSelector, TaskPanel, etc.
    │   ├── settings/                  #   Settings sections
    │   ├── setup/                     #   Sub-components: LoginSelector, SetupProviderConfig, ServerConnect
    │   ├── store/                     #   App Store UI
    │   ├── ui/                        #   Cross-domain interaction primitives (ConfirmDialog,
    │   │                              #   ContextMenu, RichText, ...). Not shadcn-generated,
    │   │                              #   but follows the same theme-token pattern. Home for
    │   │                              #   any future generic primitive (Popover, Tooltip, ...)
    │   │                              #   RichText renders server-authored copy under a hard
    │   │                              #   element whitelist — never enable raw HTML in it
    │   ├── capability/                #   Capability-policy editor shared by the IM guest
    │   │                              #   settings and the team member settings
    │   ├── brand/, icons/, tool/, updater/, notification/
    │   ├── team/                      #   Digital team / office UI (board, member chat, join)
    │   ├── references/                #   Unified references: content → the composer beside
    │   │                              #   the canvas and back. One public surface (index.ts):
    │   │                              #   adapters (CodeMirror incl. merge sides — comments as
    │   │                              #   cards under their lines —, rendered text, xterm), the
    │   │                              #   page's ReferenceLayer (floating bar, comment box,
    │   │                              #   comment markers, floating comment card), chips with
    │   │                              #   their lists, reveal (going back), `path:line` links.
    │   │                              #   References wait in stores/composer-references.store.ts
    │   │                              #   (memory only; comments being written in
    │   │                              #   comment-edits.ts) and travel on the user message's
    │   │                              #   metadata.references
    │   ├── diff/, search/, pulse/, onboarding/, artifact/
    │   └── ErrorBoundary.tsx
    ├── stores/                        # Zustand stores (one per domain: app, chat, space, canvas,
    │   │                              # search, apps, apps-page, ai-browser, notification,
    │   │                              # onboarding, perf, server, team). The chat store serves
    │   │                              # space AND digital-human conversations through one page
    │   │                              # (ChatView) — `chat/backend/` dispatches by conversation id;
    │   │                              # see stores/chat/DESIGN.md before touching either
    │   └── server.store.ts            # Multi-server list for Capacitor (ServerEntry[])
    ├── hooks/                         # useIsMobile, useCanvasLifecycle, useLayoutPreferences,
    │                                  # useConfirmDialog, useFileOperations, useRemoteSubscription,
    │                                  # useMigration, useSmartScroll, useAsyncHighlight,
    │                                  # useAutoResize, useDataContent, useLazyVisible,
    │                                  # useSearchShortcuts
    ├── types/index.ts                 # All shared renderer types
    ├── lib/                           # utils (cn()), codemirror, highlight, perf, boot-splash
    ├── boot/                          # Inline boot scripts (run before the app bundle; see §16)
    ├── i18n/                          # Internationalization (locale.ts: language choice, i18next-free)
    └── assets/styles/                 # globals.css, syntax-theme.css, canvas-tabs.css, browser-task-card.css
```

Outside `src/`: `gateway/` is a standalone Go module (the federation relay gateway —
a dumb frame router for off-LAN offices; see §24), `win-update-helper/` is a standalone
Go module shipping two binaries (the Windows update helper that performs the directory
swap, and the packer that builds update archives — see `services/updater/DESIGN.md`),
`runtimes/` holds the runtimes that ship inside the installer with their own dependency
manifest (`dsh/`, `office/`; one self-contained directory each, output in
`resources/<name>-runtime/`, see its README.md). `runtimes/media/` builds the standalone decoder and its notices for the packaging target; see its README for unpackaged runs. `tests/decentralized/` is the cluster regression tier that boots REAL multi-process
nodes (see its README.md).

## 5) Data Types

**Primary source**: `src/renderer/types/index.ts` + `src/shared/types/`

Key types:

| Type | Description |
|------|-------------|
| `HaloConfig` | App config: `api`, `aiSources`, `permissions`, `appearance`, `system`, `remoteAccess`, `mcpServers`, `notifications`, `notificationChannels`, `agent`, `layout`, `chat` |
| `AISourcesConfig` | Multi-provider v2 format: `version`, `currentId`, `sources[]` |
| `AuthType` | `api-key` \| `oauth` \| `delegated` — see the delegated note below |
| `ConversationMeta` | Lightweight list item (no messages) |
| `Conversation` | Full conversation with `messages`, `sessionId`, `version` |
| `Message` | Contains `content`, `toolCalls`, `thoughts` (null=separated), `images`, `tokenUsage`, `thoughtsSummary`, `metadata.fileChanges`, `metadata.references` / `metadata.task` (user messages), `error` |
| `Thought` | Agent reasoning: `thinking`, `text`, `tool_use`, `tool_result`, `system`, `result`, `error` |
| `ThoughtsSummary` | Lightweight summary: `count`, `types`, `duration` (for collapsed display without loading thoughts) |
| `ToolCall` | Tool invocation: `id`, `name`, `status`, `input`, `output`, `requiresApproval`, `description` |
| `Artifact` / `ArtifactTreeNode` | Files in space |
| `Space` | `id`, `name`, `icon`, `path`, `isTemp`, `workingDir?`, `preferences?` |
| `McpServerConfig` | MCP server: `stdio` / `http` / `sse` types |
| `CanvasContext` | AI awareness of open Canvas tabs |
| `PulseItem` / `TaskStatus` | Pulse panel task status tracking |
| `PendingQuestion` / `Question` | AskUserQuestion types |
| `TokenUsage` | Token usage stats: input/output/cache/cost |
| `CompactInfo` | Context compression notification |
| `FileChangesSummary` | Lightweight file changes in message metadata |
| `ContentReference` | A place the user pointed at and sent with a message (file lines, a diff side, terminal output, a message passage, a local path): location + excerpt as it was + note. The transcript keeps the record; the model reads it expanded as `<halo_references>` (`services/agent/references.ts`) |
| `MessageTask` | A built-in task a user message starts (today: code review from the changes view). Set only in the main process; the model reads it as `<halo_task>` |

**Managed OAuth accounts** are independent `AISource` records, not one record per
provider. Login without a target adds an account (a verified stable account id may
match an existing record, which is how Settings re-signs an account); targeted
reauthentication — main process only, used by the store identity sign-in — preserves
the source id and rejects a known account mismatch. Settings edits an OAuth account's
name and `modelOverrides` only (`OAuthAccountEditor`). An optional provider `getAccountId` verifies a
legacy identity from that source's credential before an id migration; labels never
prove identity. ChatGPT separates user/workspace identity from the provider-owned
`accountId` used by inference and catalog routing; workspace membership alone is
not proof of the same user. Providers receive only the selected source's legacy
config slice. Credentials, temporary provider tokens, catalogs and request
capabilities must never be shared between accounts. Async credential and catalog
writes are single-flight per source and discard obsolete results. Model-bound
credentials are prepared for the same captured effective model used to resolve the
backend descriptor. Every engine receives the same captured account snapshot;
alternate engines never re-read global selection during creation. Source changes
rebuild only sessions using that source, at the existing safe boundaries. A stored
selection (a conversation's pin, a digital human's override) whose account was removed
follows the global selection — the same as no selection; an account that still exists
but cannot be used must fail rather than silently use another account. CLI-delegated credentials remain a single external
slot. Generic client config snapshots preserve live managed source metadata,
credentials and selection; account edits and lifecycle operations use targeted
source APIs, so stale snapshots cannot delete/revive accounts or roll back edits. OAuth tokens are masked at IPC/HTTP
boundaries, and login responses never expose provider token payloads.

**`delegated` auth type** (`claude-cli` source): Halo holds no credential — the
selected external Claude Code CLI authenticates itself from its own store, keyed by
`CLAUDE_CONFIG_DIR`. Consequences for any code touching sources:

- Never gate a delegated source on `apiKey` / `accessToken`; they are absent by design.
- Its SDK env must carry no `ANTHROPIC_API_KEY`; the backend config rides on
  `ANTHROPIC_CUSTOM_HEADERS` (`x-halo-backend`) so the router can still route it.
- Only the `anthropic` engine can run it, and only on platforms listed in the
  provider's `platforms` entry in product.json.

**Three-state `thoughts` field** in Message:
- `undefined` = no thoughts
- `null` = stored separately (not loaded yet)
- `Thought[]` = loaded or inline

## 6) IPC Channels

**Source of truth**: `src/preload/index.ts`. Read it for the complete channel list — it is the authoritative contract.

### Naming Convention

All channels follow `module:action` format. Modules are organized by functional area:

| Area | IPC modules |
|------|-------------|
| Auth & config | `auth`, `config`, `cli-config`, `model-capabilities`, `ai-groups` (+ `ai-sources:group-route` event) |
| Conversation & agent | `conversation`, `agent` (incl. `agent:toolsets-*` + `toolsets:changed` event) |
| Terminal | `terminal` (`terminal:list/create/input/resize/kill/replay` + `terminal:data`/`terminal:lifecycle` events) |
| Space & artifact | `space`, `artifact`, `search`, `git` (the changes view: `git:*` typed-RPC channels, failures carry a `GitErrorCode`; remote twin `POST /api/git/*`), `code-review` (the changes view's review buttons: `code-review:start/get-latest/availability`; remote twin `/api/code-review/*`) |
| Browser | `browser`, `browser-host`, `browser-policy`, `ai-browser` |
| Apps & store | `app`, `store`, `onboarding` |
| IM channels | `im-channels`, `im-sessions`, `wecom-bot`, `weixin-ilink` |
| Digital team | `team` (offices, members + per-team duty/capability policy, blackboard, periodic checks, invites, federation presence) |
| Transport & remote | `remote`, `notification-channels` |
| System & diag | `system`, `perf`, `health`, `git-bash` |

New IM/platform IPC modules should be added under the matching area. See §22 for the IM-specific rule (generic lifecycle vs brand-specific setup).

`agent:input-arrived` carries original accepted input records to retained
conversation views, as a detail-only batch (`shared/types/agent-input.ts`). It is
forwarded through IPC/preload and the same WebSocket event mapping; federation
relays it as a retained milestone. It never triggers a whole-transcript reload.
Renderer live placement uses the existing source styles and a bounded transient
overlay; normal transcript reads reconcile temporary app record IDs. See the
chat-store and app-runtime DESIGN documents for arrival and storage contracts.

Model lists (each AI source's catalog) are kept fresh by main, not by the
renderer: startup, window focus, wake from sleep and a model picker opening
(`ai-sources:refresh-stale-catalogs`) ask `AISourceManager.refreshStaleCatalogs`,
and `services/ai-sources/catalog-schedule.ts` decides which sources are due. A
refresh that changed a stored list emits `ai-sources:catalog-changed` (IPC + WS)
and every client re-reads its AI sources. Do not add renderer-driven refresh loops.

A catalog entry may also carry the vendor's presentation (`ModelPresentation`
in `shared/types/ai-sources.ts`: group, badge, current and usual credit
multiplier). Providers report it per model (`_modelPresentation` at login,
`modelPresentation` on refresh); `services/ai-sources/catalog-models.ts`
validates it before the manager stores it. A catalog write that came from the
vendor (never a fallback list) also records `withdrawnModels` and
`modelReplacement` on the source; nothing else writes them, and setting the
account's model clears the replacement. Every picker renders these through
`renderer/components/ai-config/model-list-parts.tsx`.

**Load-balancing groups** (`aiSources.groups` + `currentGroupId`) are an
ordered list of account × model pairs offered as one choice. The group's id is
the `modelSourceId` of a conversation pin or digital-human override and its one
model id is `GROUP_MODEL_ID` (`halo-auto`); `resolveModelSelection` answers a
third shape, `{ source: null, group }`. A group holds no credential and is not
an `AISource`: the engine is started against a placeholder backend
(`services/agent/group-credentials.ts`, the one agent touch, behind
`getApiCredentialsForSelection`) whose capabilities are the smallest every
member offers, and the router picks the member per request — plan from
`ai-sources/group-plan.ts`, failover and rests from
`openai-compat-router/balancing` (policy: its DESIGN.md) behind
`server/group-dispatch.ts`. Group plans read a memory snapshot seeded at startup;
`foundation/config.service` publishes successful AI-source saves synchronously through
`onAiSourcesConfigChange`, so account/group edits invalidate that snapshot without
request-time disk reads or engine-session invalidation. A session bakes only that capability envelope, so
`getAiSourcesChange` names the group only when the envelope changes: editing
order, strategy, name or a key never rebuilds a session. Groups are written only
through `controllers/ai-groups.controller.ts` (`ai-groups:*` IPC and
`/api/ai-groups*`; whole-config saves can never overwrite them,
`preserveManagedSources`); deleting an account prunes it from every group. The
Codex engine and the CLI-delegated account cannot take part
(`shared/engine-source.ts` `isGroup`). The router reports which member serves
each conversation as `ai-sources:group-route` (IPC + WS, once per change, to
every client); the renderer follows it only while a conversation on a group is
on screen (`stores/ai-group-route.store.ts`). UI lives in
`renderer/components/ai-groups/`: the editor and cards in settings, the model
card in the picker, one quiet line above the composer while a switch is waited
for — nothing is ever added to the chat. Not recorded yet: which model answered
each reply, the dollar figures of a group chat (the engine prices by one fixed
model, so they are left out), and rests across restarts.

Two types:
- **Request/Response** (renderer → main): registered via `ipcMain.handle()`
- **Events** (main → renderer): pushed via `sendToRenderer()` / `broadcastToAll()`

### IPC Sync Checklist (Critical)

When adding a new IPC channel, update these files in sync:

| Action | Files |
|--------|-------|
| **New request API** | main handler (`ipc/*.ts`) + `preload/index.ts` + `renderer/api/index.ts` + HTTP route if remote-capable |
| **New event channel** | emitter in main + `preload/index.ts` listener + `renderer/api/transport.ts` methodMap + `renderer/api/index.ts` |

**Missing any of these will cause events to silently not reach the renderer process.**

## 7) State Flow & Multi-Platform Architecture

### Data Flow

```
Renderer (UI)
  → api adapter (IPC in Electron, HTTP in Web/Capacitor)
  → Main Process (controllers/services)
  → Agent engine (Halo SDK by default; external Claude Code through its adapter)
  → Events (IPC or WebSocket for remote/Capacitor)
  → UI Update
```

### Multi-Platform (Three Modes)

```
┌──────────────────────────────────────────────────────────┐
│                     Electron App                          │
│  ┌──────────┐    ┌──────────┐    ┌──────────────────┐    │
│  │ Renderer │    │   Main   │    │   HTTP Server    │    │
│  │ (React)  │◄──►│ Process  │◄──►│   (Express)      │    │
│  │          │IPC │          │    │ ┌──────────────┐  │    │
│  └──────────┘    └──────────┘    │ │  WebSocket   │  │    │
│                                  │ │  REST API    │  │    │
│                                  └──────────────────┘    │
└──────────────────────────────────────────────────────────┘
                           ▲
                           │ HTTP/WS (data only)
                  ┌────────┴────────┐
                  ▼                 ▼
┌─────────────────────────┐  ┌────────────────────────────┐
│  Remote Web Client      │  │  Capacitor App (Mobile)    │
│  Same React App         │  │  Same React App            │
│  origin = server URL    │  │  Local assets (offline)    │
│  isRemoteClient() = ✓   │  │  Server URL = user config  │
└─────────────────────────┘  │  isCapacitor() = ✓         │
                             │  + Native: Notifications,  │
                             │    Camera, Preferences     │
                             └────────────────────────────┘
```

### Transport Layer (src/renderer/api/transport.ts)

Three-mode detection:

```typescript
isElectron():      'halo' in window                    → IPC
isCapacitor():     Capacitor.isNativePlatform()        → HTTP (configured URL)
isRemoteClient():  neither                             → HTTP (window.origin)
```

Capacitor-specific functions:
- `setServerUrl()` / `getServerUrl()` / `restoreServerUrl()` / `clearServerUrl()` — persist user-configured server address
- 401 handler dispatches `halo:auth-expired` DOM event (no page reload)
- WebSocket uses exponential backoff (1s→2s→4s→...→30s cap)
- `onWsStateChange()` — connection state events for UI reconnection banner

### API Adapter Pattern

```typescript
// src/renderer/api/index.ts
export const api = {
  getConfig: async () => {
    if (isElectron()) return window.halo.getConfig()  // IPC
    return httpRequest('GET', '/api/config')           // HTTP (remote + Capacitor)
  }
}
```

### Authentication (Remote & Capacitor)

1. Server generates 6-digit PIN on start
2. User enters PIN on login page → receives Token
3. Token stored in localStorage
4. All API requests include `Authorization: Bearer <token>`
5. On 401: Remote reloads page; Capacitor dispatches `halo:auth-expired` → server list
6. Download links (remote page, mobile app) carry a two-minute single-file ticket, never the token (`http/auth/download-ticket.ts`). Ordinary files use `POST /api/artifacts/download-ticket`; team outputs use `POST /api/teams/:teamId/artifacts/download-ticket` with the task and published ref, never the listing path.

### Capacitor Mobile App

- **Build**: `vite.config.mobile.ts` → `dist-mobile/` → Capacitor syncs to `android/`
- **Entry point**: Same `src/renderer/` SPA, electron-log stubbed via alias
- **Multi-server management**: `server.store.ts` stores a list of `ServerEntry[]` (id, name, url, token)
  - `ServerListPage` shows all saved servers with online/offline status
  - `ServerConnectPage` handles the add-server flow (URL input + QR scan + access code)
  - Switching servers: disconnect WS → set active → reconnect + reinitialize
- **Notifications**: WebSocket events → `@capacitor/local-notifications` when `document.hidden`
- **Android back button**: navigates back from settings/apps/serverConnect, no-op on home/serverList
- **Scripts**: `npm run build:mobile`, `npm run cap:sync`, `npm run cap:run:android`

### WebSocket Events (Remote & Capacitor)

- Subscribe: `{ type: 'subscribe', payload: { conversationId } }`
- Receive: `{ type: 'event', channel: 'agent:thought', data: {...} }`

### Web/Capacitor Mode Limitations

Some features are disabled in non-Electron modes:
- Open file/folder (cannot access local filesystem)
- Artifact click-to-open → shows "Please open in desktop client" hint
- Browser views / embedded browser (desktop only)
- If a feature supports Web/Capacitor mode, handle the corresponding adapter and interface properly

## 8) Service Inter-Communication

Services use a **callback registration pattern** to avoid circular dependencies:

- `config.service.ts` provides `onApiConfigChange(callback)` registration
- `agent` service registers the callback at module load
- V2 credential/routing/capability changes notify agent with affected source ids; only those sessions rebuild at safe boundaries. Legacy API changes invalidate all sessions.
- User's next message automatically creates a Session with the updated source config

**BrowserWindow lifecycle**: Always check `!mainWindow.isDestroyed()` before accessing `mainWindow`, especially in async callbacks and event listeners (the window may already be destroyed).

## 9) Content Canvas & Layout

### Components

```
ContentCanvas.tsx          # Main container; renders <TabContent key={tab.id}>
├── CanvasTabs.tsx         # Tab bar (VS Code style)
└── viewers/
    ├── CodeViewer.tsx     # CodeMirror 6; also json/text and unknown types
    ├── MarkdownViewer.tsx # Streamdown (static mode)
    ├── HtmlViewer.tsx     # halo-preview:// origin for files in a space; opaque srcdoc otherwise
    ├── ImageViewer.tsx    # Zoom/pan
    ├── CsvViewer.tsx      # Table view
    ├── BrowserViewer.tsx  # Chrome and a presentation anchor for a persistent webview guest
    ├── XlsxViewer.tsx     # SheetJS parse in a Web Worker + virtualized table
    ├── DocxViewer.tsx     # docx-preview (patched: blob URLs revoked on dispose)
    ├── PdfViewer.tsx      # pdfjs-dist; remote/web only (desktop uses Chromium webview)
    ├── PptxViewer.tsx     # Placeholder — no renderer; open externally / download
    ├── TerminalViewer.tsx / TeamViewer.tsx
    ├── changes/           # Code changes read-only as diffs (@codemirror/merge): a space's Git repositories
    │                      # (scopes, staging, commit, AI review) or one AI reply's edits; entry ChangesViewer.tsx
    └── OfficeFallback.tsx # Shared unreadable/unsupported state with escape hatches
```

Viewers are looked up in a registry that is exhaustive over `ContentType` (unknown or
legacy persisted types render as text) and every viewer is mounted by a host that owns the
Suspense + ErrorBoundary and one instance per tab (`key={tab.id}`). The viewer contract —
per-tab disposable resources, no canvas store access, immutable `TabState`, budgets, hidden
= unmounted — is in `src/renderer/components/canvas/DESIGN.md`; the rules that are enforced
by guards are summarized in `references/performance-and-scale.md` §4.

### Two content channels per tab

`TabState` carries either `content` (text, or base64 for images) **or** `bytes`
(`Uint8Array`), never both. `canvas-lifecycle` picks by tab type:

| Channel | Method | Desktop | Remote / web |
|---|---|---|---|
| Text / base64 | `readArtifactContent` | IPC | `GET /api/artifacts/content` (JSON) |
| Raw bytes (xlsx/docx/pdf) | `readArtifactBytes` | IPC — a `Buffer` crosses as a `Uint8Array` via structured clone | `GET /api/artifacts/download`, read incrementally |

The bytes channel exists because base64 is not viable at document sizes: it costs
an encoded string in main, a second copy of it in the IPC clone, and a decode on
the renderer's main thread that has no cheap form — an isolated renderer has no
`Buffer`, and Chromium 122 has no one-shot base64 primitive. Both bytes
transports are native end to end, and both read the same paths the text channel
already reaches, so neither grants the renderer new reach.

Documents are capped at `MAX_PREVIEW_DOCUMENT_SIZE`, well below the generic binary
limit: the viewer parses the whole file before anything paints and holds the bytes
for the life of the tab. Past the cap the viewer's fallback — open externally /
download — is the better answer.

**The two transports enforce that cap in different processes**, which is why the
constant lives in `shared/constants/artifact-preview.ts` rather than beside either
one. Desktop refuses the read in the main process. Remote cannot: it goes through
the generic download route, and that route must keep serving files of any size —
serving a large file is its entire purpose — so the ceiling is the preview
caller's to hold. `readArtifactBytes` therefore rejects on `Content-Length` when
the server declares one, and otherwise reads the body incrementally and aborts
once the budget is spent, because a proxy that re-encodes the response removes
`Content-Length` and `arrayBuffer()` would buffer the whole body first — the exact
thing the cap exists to prevent.

### Layout Modes

- **No Canvas**: Full-width chat
- **With Canvas**: Narrow chat (user-configurable, stored in space preferences) + Canvas + ArtifactRail. The rail steps aside, without changing the user's setting, while the active tab's viewer brings its own file list (`bringsFileList` in the viewer registry) or an open rail would leave the canvas under 480 px; opening it by hand keeps it until the active tab changes or the canvas closes (`hooks/useRailYield`, rules in `utils/rail-yield`)

### Interface Layout

- **Left sidebar**: Conversation list (collapsible). Folded to its icon strip or open is the user's last dragged choice, kept per layout (with / without an open canvas; folded by default only with one) in `stores/conversation-list-prefs.store.ts` — an open canvas does not by itself mean a folded list
- **Center**: Chat Stream (conversation flow)
- **Right**: Content Canvas (content preview) + Artifact Rail (file list)

### Technical Decisions

- **HTML preview**: Uses `<iframe srcdoc>` instead of blob URLs (avoids CSP restrictions)
- **Canvas fullscreen**: Uses renderer layout state to expand the Canvas and hide the composer. Native window maximization/fullscreen is a separate window concern.

## 10) AI Browser Module

AI-controlled embedded browser for web automation. Uses Electron webview guests + main-process CDP. The browser manager owns policy,
identity, page state and ordinary website-child tab creation; `services/browser-host` owns fixed guest attachment. `services/browser-compatibility` supplies bounded, best-effort page-world Chrome API compatibility before website scripts and coordinates descendant targets; `services/browser-popup` preserves native POST/opener/sandbox relationships and delegates only proven independent ordinary GETs to Canvas. AI page owners propagate access and lifecycle to child tabs, while Canvas only borrows their presentation.
Interactive and watchable AI pages share a permanent main-renderer host; pure
automation and search use a minimal hidden host. Viewers only borrow presentation
and may unmount without destroying pages. See `services/browser-host/DESIGN.md`.
A remote client watches rather than hosts the guest: `services/browser-live`
streams paced frames over WebSocket to an authenticated owner who explicitly
asked to watch, on both desktop Remote Access and Server. The local desktop
still displays its own webview.
See `services/browser-live/DESIGN.md`.
`services/browser-input` owns keyboard/text delivery and operation-scoped frame
routing. `BrowserInputOperation` holds the debugger resources and pressed input of
one operation; opaque iframe DOM references select local isolated worlds or owned
child debugger sessions, without URL matching or global target enumeration.

### 14 Browser Tools (consolidated from 28)

| Category | Tools |
|----------|-------|
| Navigation (2) | `browser_navigate` (URL-only; creates the first page automatically), `browser_wait_for` |
| Input (5) | `browser_click` (includes drag via `dragTo` param), `browser_fill` (includes batch via `elements` param), `browser_hover`, `browser_press_key`, `browser_upload_file` |
| Snapshot (3) | `browser_snapshot` (core!), `browser_screenshot`, `browser_evaluate` |
| Tab (1) | `browser_tab` (list/new/select/close actions) |
| Inspect (1) | `browser_inspect` (network + console, target param dispatch) |
| Script (1) | `browser_run` |
| Download (1) | `browser_download` |

Retired tools (code preserved for future extension): `browser_emulate`, `browser_resize`, `browser_perf_*`. See `src/main/services/ai-browser/DESIGN.md` for full architecture.

### Accessibility Tree (Core Innovation)

- Uses CDP `Accessibility.getFullAXTree` for page structure
- Each interactive element gets a unique UID (e.g., `snap_1_42`)
- AI references elements by UID — no CSS selectors needed
- Lower token cost than DOM parsing

## 11) Theme System

CSS variable-based theming. **Do not use hardcoded colors.**

- Follows shadcn/ui design pattern
- Uses CSS variables (`--background`, `--foreground`, `--primary`, etc.)
- Components reference colors via `hsl(var(--xxx))`
- Dark is the `:root` default; `<html class="light">` is set from the theme
  setting (`system`, the default, follows the OS). Tailwind's `dark:` tracks
  only the OS, so it is wrong whenever the user picks a theme explicitly.
- Soft dividers: `border-border-soft` / `border-border-faint` (also `divide-`).
  Light resolves them to `--border` at 0.6 / 0.5; dark uses solid colors,
  because an alpha border vanishes on a dark canvas. Put no `/NN` on
  `border-border` or on these two (older `/20`–`/70` uses still fade in dark).
- Status colors: `text-halo-success` / `text-halo-warning` read
  `--halo-*-text` (tailwind `textColor`), a darker shade in light so small
  text clears 4.5; `bg-` / `border-` and CSS read the fill token
  `--halo-success` / `--halo-warning`. Text on a solid status fill uses a contrasting neutral (e.g.
  `text-background`), never a status token.
- Dark-only tweaks: the `theme-dark:` variant (`.theme-dark &`; in CSS,
  `.theme-dark …`). `applyTheme` in `App.tsx` and the `index.html` anti-flash
  script set `theme-dark` only for the dark theme, so a theme added later is
  never hit. Never scope by "not light" (`:root:not(.light)`): that would
  reach every future theme. `theme-dark:` ties `hover:` / `data-[…]:` on
  specificity and wins by source order, while `group-hover:` outranks it —
  restate each overridden state under `theme-dark:` (e.g.
  `theme-dark:hover:…`). Changing one theme must leave every other identical.

```css
/* Correct */
bg-background, text-foreground, border-border
hsl(var(--primary)), hsl(var(--muted-foreground))

/* NEVER */
#ffffff, rgb(0,0,0), bg-gray-100, text-white (except on explicitly colored backgrounds)
```

Theme switch: `<html>` class toggle in `App.tsx`
Anti-flash: `index.html` inline script reads the theme saved in config, which the
desktop main process passes through the preload (`window.haloBootTheme`), else
`localStorage('halo-theme')` (remote/mobile). Literal copies of the tokens used
before globals.css loads (native window colors, anti-flash, boot splash fallbacks)
are held to globals.css by `tests/unit/architecture/startup-colors.guard.test.ts`.

## 12) CSS Architecture: Tailwind First

**Use Tailwind by default.** Only use CSS files for what Tailwind can't handle:
- `@keyframes` animations
- Complex `::before` / `::after` pseudo-elements
- Nested selectors (`.parent:hover .child`)
- Third-party library overrides (e.g., highlight.js)

```
src/renderer/assets/styles/
├── globals.css           # Theme variables, @keyframes, base styles
├── syntax-theme.css      # highlight.js syntax colors
├── canvas-tabs.css       # VS Code style tab bar
└── browser-task-card.css # AI Browser effects
```

Do not create new CSS files unless the above exceptions apply.

### 12.1) Window Chrome & Top Overlays (Non-Negotiable)

The desktop window is frameless: native controls are painted by the OS compositor
*above* all page content and cannot be covered by z-index. macOS traffic lights
sit above the NavRail; Windows uses right-side `titleBarOverlay` controls. Linux
follows the native control layout, which can place controls on either side.
The title strip also contains the OS drag region.

Any component fixed to the top of the window (headers, and full-width alert/
notification banners such as `CredentialAlertBanner`) **must**:

- **Reserve the actual native-control overlap** so interactive elements never sit
  under OS buttons. Gate desktop handling on `isElectron() && !isCapacitor()`:
  - macOS → the rail reserves traffic-light space; a full-width banner reserves
    its own left inset. A header starting after the rail needs no duplicate inset.
  - Windows → reserve the right-side controls, accounting for display scale.
  - Linux → use `env(titlebar-area-x)` and `env(titlebar-area-width)` to reserve
    left/right overlap; do not assume a right-side control group. The rail also
    accounts for the native title-bar height.
  - remote/browser/Capacitor → no desktop native-control reservation.
- **Declare drag regions explicitly**: put `drag-region` on the container that
  overlaps the title strip, and `no-drag` on every button/link inside it.
  Without `no-drag`, clicks over the drag strip are consumed as window drags.

Use `usePlatform()` (exported from `components/layout/Header.tsx`) for the mac/
non-mac split rather than re-detecting the platform.

## 13) Responsive Design (Mandatory)

**Web mode requires consideration of different platform displays.** This is non-negotiable for all UI changes.

- **Unified mobile breakpoint**: Use Tailwind's `sm:` breakpoint (640px) as the boundary between mobile and desktop
- **Prefer Tailwind responsive classes**: Use `sm:`, `md:`, `lg:`, etc.; minimize JavaScript detection logic
- **Mobile-first adaptation**: Focus on mobile adaptation (< 640px); large screens are not a priority
- **Web and Electron consistency**: Web browser and Electron desktop share the same responsive solution
- **Hook**: `useIsMobile()` hook exists for cases where JS detection is needed (avoid when Tailwind classes suffice)

```tsx
/* Correct: responsive with Tailwind */
<div className="flex flex-col sm:flex-row gap-2 sm:gap-4">
<div className="w-full sm:w-80 sm:min-w-[320px]">
<div className="hidden sm:block">  /* desktop only */
<div className="sm:hidden">         /* mobile only */

/* Wrong: no responsiveness */
<div className="flex flex-row gap-4">
<div className="w-80">
```

## 14) OpenAI Compatible Mode

When `provider = openai`:

```
SDK (Anthropic format)
  → openai-compat-router (localhost)
  → Convert to OpenAI /v1/chat/completions
  → External OpenAI-compatible API
  → Convert response back to Anthropic format
  → SDK receives standard response
```

Location: `src/main/openai-compat-router/`

A request whose backend config names a load-balancing group is served by
`server/group-dispatch.ts`: members are tried in the order `balancing/` gives,
each behind a stand-in response, and the engine only sees the reply that carried
content (contract: `balancing/DESIGN.md`).

## 15) Local Storage Layout

```
~/.halo/
├── config.json                 # Global config (API/permissions/theme/remote access/etc.)
├── spaces-index.json           # Space ID -> path registry (v2 format)
├── temp/                       # Halo temporary space (id: halo-temp)
│   ├── artifacts/
│   └── conversations/
└── spaces/                     # All dedicated spaces (centralized storage)
    └── <uuid>/                 # Space identified by UUID
        └── .halo/
            ├── meta.json       # Space metadata (id/name/icon/timestamps/workingDir)
            └── conversations/
                ├── <id>.json           # Conversation data (lightweight, no thoughts)
                ├── <id>.thoughts.json  # Separated thoughts data (lazy-loaded)
                └── <id>.images/        # Images saved by content: sent images (desktop view) and
                                        #   tool-result images the thoughts refer to; removed with the conversation
```

**Credential master key (enterprise builds only):** when `security.credentialAtRestSafe`
is enabled, a random 32-byte key is persisted at `<userData>/cred.key` (Electron
`app.getPath('userData')`, e.g. `~/Library/Application Support/<App>/cred.key` on
macOS — separate from `~/.halo`). It is the KEK for at-rest credential encryption
(`src/main/http/auth/envelope.ts`). Generated once on first run, never rotated
automatically, and never regenerated if present (regenerating would orphan all
stored ciphertext). Absent/no-op on open-source builds.

### Space Path Architecture

Spaces have two distinct paths:
- **`path`** (data path): Always centralized under `~/.halo/spaces/{uuid}/`. Used for conversations, meta.json, and all persisted data.
- **`workingDir`** (optional): The user's project directory for custom/project-linked spaces. Used as agent cwd, artifact scanning root, and file explorer target.

For default spaces (no custom path), `workingDir` is undefined and `path` serves both purposes.

Changing `workingDir` (Edit Workspace, or the chat's "change working
directory" when a turn cannot start because the folder is gone) goes through
`controllers/space.controller.ts` `changeSpaceWorkingDir`, which only re-points:
the engine's stored sessions are copied to the new folder's project-dir name
first (`services/agent/stored-session.ts`, newer copy wins), then the record
(meta.json before the index, so a failed write changes nothing), the digital
humans' pinned environments (apps/runtime DESIGN §2.28), resident sessions and
the file panel and file triggers (`rerootSpaceWatcher`, `rerootSpaceCache`).
What is written to the old folder after the copy would be lost to the new one,
so the change is refused while anything in the space runs, and again if any
session of the space was asked for during the copy (even one finished by
then); after it, no session of the space starts in a folder it left (apps/runtime
DESIGN §2.28). One change per space at a time. Nothing in either folder is
moved, created or deleted; folders inside Halo's and the engine's own data
cannot be chosen, except the space's own data folder (where a space without a
project folder works), and the default space's folder cannot be changed.

Digital humans change workspace through `apps/runtime/space-change`, which stops
and drains their work, journals a merge of memory and transcripts, and atomically
rewrites all their environments with the installation location. Project files stay.
Workspace deletion uses `workspace-deletion` to preserve resident and legacy-dependent
people first. The engine's scoped maintenance fence covers preparation, native
persistence and process exit; manager remains a data layer, never a runtime caller.
Startup repairs only legacy split layouts before digital-human data admission.

Notes:
- **Legacy custom-path spaces**: Created before centralized storage, `path` points to the project directory with `.halo/` inside it. These continue to work without migration.
- **Lazy-loaded conversations**: `conversation.service.ts` uses `index.json` for fast listing; full conversation data is loaded only when entering a conversation.
- **Thoughts separation**: Thoughts data (~97% of file size) stored in separate `.thoughts.json` files, loaded on-demand when user clicks to expand.

## 16) Startup / Shutdown Lifecycle

### Three-tier startup architecture

| Tier | Phase | Failure impact | Typical tasks |
|------|-------|----------------|---------------|
| **Tier 1 Essential** | Blocks first screen | Fatal | IPC handler registration, window creation |
| **Tier 2 Extended** | After first screen, non-blocking | Feature unavailable | IM connections, scheduler, app activation |
| **Tier 3 Idle** | After Tier 2 completes | Invisible to user | Default app seed, analytics snapshot |

### Startup phases

1. `app.whenReady()` creates window and initializes core app directories.
2. `initializeEssentialServices()` runs synchronously for first-screen features. **(Tier 1)**
3. After `ready-to-show`, `initializeExtendedServices()` registers deferred handlers/services. **(Tier 2)**
4. `initializeExtendedServices()` triggers `initPlatformAndApps()` asynchronously:
   - Phase 0: `initStore()`
   - Phase 1 (parallel): `initScheduler({ db })`, `initEventBus()`, `initMemory()`
   - Source wiring: register `FileWatcherSource` to event-bus
   - Phase 2: `initAppManager({ db })`
   - Phase 3: `initAppRuntime({ db, appManager, scheduler, eventBus, memory, background })`
   - Start loops only after wiring: `scheduler.start()`, `eventBus.start()`
5. After `scheduler.start()`, idle tasks are registered and drained sequentially. **(Tier 3)**
   - Each task yields to the event loop via `setImmediate` between executions.
   - Failures are logged as warnings and never interrupt the queue or the process.
   - Implemented in `src/main/bootstrap/idle-queue.ts` (`registerIdleTask`, `startIdleDrain`).

### The first-screen cue (do not gate deferred work on `ready-to-show` alone)

The window is maximized and shown immediately after creation, before loading
the page. `ready-to-show` fires once the page has laid out content to show (see
"The first frame" below); it starts the deferred tier, not window visibility.
Showing the native window must never announce this cue: deferred services would
compete with the renderer before its first frame.

`createWindow` drives a single `firstScreen` cue off three signals — first
paint, page loaded plus a 1.5 s grace period, and an 8 s deadline — and
`registerFirstScreenListener` is what the deferred tier subscribes to. The
fallbacks keep services reachable when a non-interactive Windows launch (the
installer or updater) does not receive the normal paint signal. Startup logs
record both window display and this cue with elapsed process time and cue reason.

### Code loads with its tier

Deferring when a service starts does not defer its code: everything statically
imported from `src/main/index.ts` is loaded and run before the window is created.
So the tiers are also split in the bundle:

- `bootstrap/index.ts` reaches `extended.ts` only through a dynamic import, which
  makes Extended and every module only it imports a chunk loaded after the first
  screen. `cleanupExtendedServices()` loads it too, because it also cleans up
  first-tier services.
- A first-tier module (the essential IPC handlers, their controllers and services,
  `index.ts`) never statically imports a Tier 2 module such as `apps/runtime` or
  `http/routes`. One such import puts that module and all it imports back in front
  of the window. Import it where it is used, as `ipc/agent.ts` (stop),
  `controllers/space.controller.ts` and `http/server.ts` (routes) do. Still loaded
  before the window, through `http/server.ts` and `http/websocket.ts`: `apps/team`
  and `apps/federation`.
- A package that only a rare path needs loads on first use
  (`openai-compat-router/utils/token-counter.ts`, the Feishu provider's SDK).
- The renderer loads one language at startup: `i18n/index.ts` bundles English (the
  fallback) and loads each other language as its own chunk, and `main.tsx` renders
  once `i18nReady` has resolved. That wait is bounded: when the chunk fails, or has
  not arrived 3 s after the app's modules have run, the app starts in English and
  switches over if the chunk still arrives, unless the user has picked a language
  meanwhile. A language picked later that cannot be loaded leaves the language in
  use and the saved choice as they were; `services/language-switch.ts` tells the
  user. A language picker shows what `hooks/useLanguagePicker.ts` returns, never a
  copy of its own, so it follows a switch the app makes by itself too.
- Nothing calls `t()` while a module loads (a module-scope constant, a store
  initializer): that runs before the language has loaded and stays English.
  Translate where the text is used.
- `tests/unit/architecture/startup-phases.guard.test.ts` and
  `module-scope-translation.guard.test.ts` hold these rules.

### The first frame (boot splash)

The native window is visible before the page loads. Its first layout that counts
as having content supplies the boot splash before the app bundle runs, so whatever
the page draws then stays on screen until the bundle finishes. Three rules keep
it a finished picture:

- **The page draws the splash itself.** `index.html` holds the boot splash, a
  centered logo, as plain markup and CSS; its only script is
  `src/renderer/boot/splash.ts`, inlined at build time by `vite.boot-script.ts`
  (desktop and mobile configs) with just the strings it passes to `t`, taken from
  the locale files. React has no splash view: `App.tsx` renders nothing for
  `'splash'` and takes the splash down once the first real page has rendered inside
  its Suspense boundary; the root ErrorBoundary and the pre-React fatal handler take
  it down too.
- **The splash counts as content.** Electron's `ready-to-show` fires when Blink
  first counts the page as visually non-empty: more than 200 characters of text
  laid out, an image larger than 32×32, any laid-out `<canvas>`, or the document
  fully parsed, which waits for the deferred app bundle to run. The image rule
  holds only at layout zoom 1 (screen scale × display size): at any other zoom Blink
  counts the image as 0×0 before it has loaded, and only once. So `#boot-splash`
  ends with a 0×0 `<canvas>`, which counts at every zoom; under `display:none` it
  is not laid out and does not count. `boot-splash-reveal.guard.test.ts` keeps it in
  place. Without it the first-screen cue waits for the bundle at 125%, 150% or Retina.
- **The first frame is drawn maximized.** The window is maximized and shown
  immediately after creation, before loading the page. Its native background
  matches the boot splash, so the page's first frame fills the window.
  Electron retains the original 1200×800 bounds for native restore behavior;
  `foundation/window-startup.ts` supplies only theme colors.

### Shutdown behavior

- `before-quit` calls `cleanupExtendedServices()` via bootstrap shutdown flow.
- `window-all-closed` keeps process alive when `background.shouldKeepAlive()` is true.
- Cleanup order includes runtime/manager, platform modules, background, and cache cleanup.

### SDK execution isolation

`services/agent/resolved-sdk.ts` owns a bounded lazy registry of available engines.
Every execution entry captures an engine before credentials, prompts and tools are
prepared. Sessions retain that engine and share the existing resident budget;
changing the default never closes another conversation's borrowed runtime.
`shared/types/engine.ts` is the engine identity contract. `engine-session.ts`
defines versioned native ownership. `agent/engine-routing.ts` and
`agent/engine-handoff.ts` own space routing and neutral context handoff;
`apps/runtime/engine-selection.ts` uses the same public agent contracts for
digital humans, IM, teams and automation. No engine switch imports one engine's
private session ID into an incompatible engine. See `agent/DESIGN.md` for the
binding commit, legacy baseline, recovery and resource lifecycle contracts.


Halo SDK (`src/sdk/halo-sdk/`) is a host-independent general-purpose Agent runtime
and npm package; its development entry is `src/sdk/halo-sdk/AGENTS.md`. It must not
import Halo application code or Electron. Halo consumes its public package entries;
host policy and UI stay in the application, connected through explicit SDK contracts.
The adapter uses the public native runtime API and a same-process Rust library; its contract is in
`src/main/services/agent/DESIGN.md`. Package ownership does not imply public npm
publication or an independent repository.

### External runtimes and experimental distribution

`services/external-runtime` owns one bounded management workflow for Claude Code
and Codex: catalogs, discovery, protocol checks, explicit downloads, immutable
installation and selection. Vendor providers own layouts, metadata and protocol
messages; the manager never imports the agent engine. `services/agent/cc` and
`services/agent/codex` consume captured public launch descriptors. The app bundles
neither external executable nor their SDK carriers. Halo SDK remains required and
the default when no user preference exists. The legacy `services/cc-runtime`
entry points delegate to the same manager; they own no second lifecycle.

Claude Code keeps its existing configuration and data directory. Codex records
its explicit installation separately and retains Halo's isolated Codex data and
account routing. A missing selected external runtime preserves its preference,
history and bindings and enters the shared recovery flow, never another engine.
Codex's former bundled default does not inherit the historical CC migration rule.

Startup never discovers CC. A recorded user runtime selection checks only its saved
installation; old defaults and automatically selected paths do not prove intent and
route to Halo without rewriting history. A currently selected `claude-cli` delegated
account also proves intent because Halo records it only after delegated login;
this never authorizes discovery or substitutes another installation. Engine initialization has a shared readiness
promise; the window and essential settings become available before external checks,
and AI entry points await the same selection. An explicitly selected unavailable CC
fails without switching engines or overwriting the user's preference. CC-only delegated accounts retain their credentials and
receive a recovery notice; the app never silently selects a different account.
CC and Halo saved transcripts are reconciled through `agent/stored-session`.

The desktop-only `external-runtime:*` typed RPC contract exposes management
operations; `cc-runtime:*` remains a thin compatibility facade. Remote clients
cannot install or select a host executable. One Settings component/hook serves
both providers. Settings reads known state and initiates scans only on user
action; polling exists only while a visible panel observes an active install.
Bootstrap cancels runtime downloads and probes on shutdown. See
`services/external-runtime/DESIGN.md`.

Production builds and distribution staging reject source maps and development
artifacts. Packaging collects a declared runtime dependency closure in an owned
staging directory, strips only parsed source-map comments, and scans actual ASAR,
unpacked and extra-resource bytes before signing. This never edits shared
`node_modules` or changes the independent SDK's development build policy.

Local Windows packaging follows the selected product. A repository-owned variant
under `halo-local/` can place `build.local.json` beside its product file to choose
its `electronBuilder` overlay and an optional `prepare` npm script declared in
that directory's own `package.json`. Local builds reuse release packaging without
reading `electron-builder.env`, signing the installer, producing signed update
artifacts, or publishing. The shared packaging hook checks the declared
organization sign-in entry; overlays check any additional product files.

Experimental products use their own appId, productName, dataFolderName and
deepLinkScheme. Development data lives in `.<dataFolderName>-dev`; packaged data
and Electron userData use the product identity. An update provider of `disabled`
means no updater timer and no packaged feed. `product:experimental` and
`build:experimental` create this parallel distribution without publishing it or
changing the production version. No production profile is imported automatically.

## 17) Integration Surfaces

- **IPC handlers**: `src/main/ipc/*.ts` (Apps entry: `src/main/ipc/app.ts`, Store entry: `src/main/ipc/store.ts`)
- **HTTP routes**: `src/main/http/routes/index.ts`
- **WebSocket broadcast**: `src/main/http/websocket.ts`
- **Preload bridge**: `src/preload/index.ts` (`window.halo` contract)
- **Renderer unified API**: `src/renderer/api/index.ts`
- **Renderer transport mode switch**: `src/renderer/api/transport.ts`

Desktop mode: renderer -> preload -> IPC -> main.
First-render reads of extended IPC services share `api/bootstrap-ready`'s
bounded Pull+Push barrier. It observes the existing bootstrap status and ready
event once, and releases all concurrent reads when registration is complete.
It does not start domain services or poll for readiness.
Remote mode: renderer -> HTTP/WS -> main.

### MCP HTTP ingress (server mode)

`http/mcp-proxy.ts` optionally forwards one exact `/mcp/<name>` path to a deployment-configured literal loopback HTTP endpoint. `HALO_MCP_PROXY_CONFIG` names a bounded, credential-free JSON file. It is read in server mode only; a desktop sharing Remote Access logs that it is ignored. Absent means no middleware, listener or timer. Invalid configuration refuses HTTP startup. The ingress is attached before body parsers, management authentication and frontend fallbacks; it forwards raw bounded streams, not Agent calls. Host and browser Origin are explicit allowlists, while the upstream validates the caller's Bearer and owns MCP sessions and tool permissions. Halo management credentials are never substituted. HTTP shutdown disposes active forwarding and its state timer. This does not launch or supervise the upstream. Deployment example: `deploy/server/mcp-proxy.example.json`.

### 17.1 Self-API (the agent operating Halo)

A third consumer of the same routes: the agent itself, over a loopback-only
listener (`src/main/http/self-api/`) reached with curl.

- **Capability**: the `halo-api-ref` toolset ("Operate Halo"), a core capability
  of ordinary conversations, listed without a switch in the **+** menu. One decision drives all three halves — the `halo_api_ref` manual tool, the `HALO_API_*`
  credentials (`selfApiAccess` in `sdk-config.ts`), and the usage guide appended
  to the prompt. Never wire one without the others: a session told to use a tool
  it lacks is the failure this design exists to prevent.
- **Digital humans**: **always on, no switch** — it is how a digital human
  perceives its own environment (its teams and their conversations, its
  settings). Decided per caller, not per app: never for an IM guest, a request
  from outside or a disposable team member. A digital human in a team also gets
  a short list of its teams and the calls that read their conversations
  (`apps/runtime/prompt/team-guidance.ts`) wherever it holds Operate Halo.
- **What a session may call** is `resources/api-ref/scope.json`, generated from
  the `expose` field in `*.routes.meta.ts`. That allow-list is the only bound —
  space is not one. The listener once refused any request naming a space other
  than the session's own and injected its own when none was named; both were
  removed. For reads the refusal stopped nothing a read could not already do,
  the agent holding Bash; it did also stop cross-space *writes*, which are now
  permitted deliberately, so a route taking a `spaceId` acts on the one it is
  given and its manual entry has to say so. The injection silently narrowed
  list responses, leaving the agent to under-report against the window the
  user was looking at.
- **An invited action is not a standing capability.** An owner's IM relay note
  may carry a temporary HTTP grant even with `halo-api-ref` off. `http/self-api`
  issues and validates it: one exact method and path, a memory-only grant registry,
  reusable for 24 hours at most, always intersected with `scope.json`. Runtime owns
  the action and its current validity (owner and private-recipient eligibility,
  live session, bot/app/team binding, open question). Opaque in-memory revisions owned
  by the session registry and channel manager prevent revoked grants from reviving
  when a chat or old settings are restored. Bootstrap injects the issuer through
  `InitAppRuntimeDeps.relayActionAccess`. Infrastructure failures leave an
  instruction to answer in Halo without dropping other relay context; revoked
  authorization aborts preparation. The human-readable IM record excludes appended
  relay instructions through `AppChatRequest.recorded`, though engine history may
  retain them. Ordinary turns receive neither a grant nor an action guide, and
  guests never receive either. No engine or MCP surface is added. See apps/runtime
  DESIGN §2.3 and §2.14.
- **Adding a route** means adding its meta entry too — `npm run test:api-ref`
  fails the build when the generated tree and the routes have drifted.
- **A capability group is described in one file and furnished in another.**
  `title`/`covers` live in `services/api-ref/groups.ts` because the tool offers
  them beside its `group` enum, where the choice is actually made; the
  redirects, withheld lists and no-endpoint notes live in
  `routes/_meta-groups.ts` because only a rendered page uses them. The
  generator merges the two and fails the build if they disagree. Neither half
  may be phrased relative to the reader — the same guide is injected into
  digital-human runs, where "your own conversations" means the opposite thing.

### 17.2 Self-knowledge (the agent reading Halo's docs)

`read_halo_doc` (`services/official-docs-mcp`) is mounted unconditionally at
all three chat entry points — `toolsets/broker.ts`, `apps/runtime/app-chat.ts`,
`apps/runtime/execute.ts`. It used to be a tool inside `apps/conversation-mcp`,
which is mounted only where digital-human management is, so a scheduled run —
the one context with no person to ask what a screen looks like — was the one
context without the documentation. Do not re-couple it to a feature switch.

`create_automation_app`'s authoring gate still has to observe reads that now
happen in the other server, so a session takes `{ server, guideConsulted }`
from `createOfficialDocsSession()` and hands the callback to
`createHaloAppsMcpServer`. Session-scoped by closure, never process-wide: one
conversation consulting the guide must not unlock spec authoring in another.

### Browser attachment transport

`browser:host-ready` (snapshot), `browser:host-command` (upsert/remove),
`browser:host-failed` and `browser:host-frame-ready` (frame-lease
acknowledgement) form a desktop-only DOM attachment protocol. It is registered
before the main window loads; the hidden host uses a minimal sandbox-compatible
preload with this protocol alone. Guest attachment is authorized in main; guests
never receive Halo's preload. The `browser:page-gone` event tells the main
renderer that a page was closed or lost, so Canvas can drop or recreate its tab.
`browser:clear-data` is a desktop-only typed request from System Settings. The
public browser service clears storage and HTTP cache only in `persist:browser`,
shares concurrent cleanup requests and propagates failure. Settings confirms the
all-site logout (including digital humans) before requesting cleanup; transport
only forwards the request. No startup cleanup or remote endpoint is registered.
Existing `browser:*` business methods retain their legacy names and response
shapes. The fullscreen chat capsule is ordinary DOM.

## 18) Logging

**Production logging requirements:**
- **Must ensure full-process logging in production** to trace every execution stage
- Log all process stages and execution steps throughout the entire flow
- Include timestamps, context information, and error stack traces
- Use structured logging for easier filtering and analysis
- Keep logging lightweight — avoid any unnecessary computation solely for log output

## 19) Tech Stack

| Layer | Technology |
|-------|------------|
| Framework | Electron 43 (macOS 12+) |
| UI | React 18 + TailwindCSS 3.4 |
| State | Zustand 4.5 |
| i18n | i18next 25.7 |
| Code Editor | CodeMirror 6 |
| Markdown | react-markdown 10 + remark-gfm + rehype-highlight |
| Diff | @codemirror/merge |
| HTTP | Express 5 |
| WebSocket | ws 8 |
| Agent | Halo SDK (default), external Claude Code, Codex and optional dsh adapters |
| Icons | lucide-react |
| Build | electron-vite 2 + Vite 5 |

### Accepted input during ongoing work

The agent surface `sendIntoLiveTurn` is synchronous ownership transfer, backed by
an engine-specific acceptance primitive. A true result owns the input through the
next model step or an immediate continuation after a final response. Pending native
input is part of session liveness; UI, mailbox and run-finalization code must not
interpret the result-to-continuation gap as idle. A configuration or tool change
made during a turn applies from the next turn; it never stops input joining the
running one. Input from a sender with different permissions never joins a turn.

Runtime's app-chat sink owns each running turn's permission identity and input
preparation. Live messages do not create another queued reply slot. The platform
mailbox compares opaque identities supplied by each caller; it does not import app
policies, agent state or transport code. The existing conversation-source registration
supplies live batch delivery and readiness for both space and digital-human chats.

## 20) Known Contract Gaps

See `quick.md §4` for the current list. Keep the two documents in sync when closing or opening gaps.

## 21) Deep-Dive Module Docs

When touching a module, read its design doc first:
- `src/main/services/agent/DESIGN.md` — Agent engine (largest subsystem, read this before any agent-related change)
- `src/main/services/updater/DESIGN.md` — Auto-update: the two apply paths, why staged update descriptions are signed at build time, and the reversal contract with the native helper
- `src/main/services/agent/toolsets/DESIGN.md` — Toolset Broker (on-demand in-process MCP loading; how tool capabilities enter a session, including the self-API switch — see §17.1)
- `src/main/services/ai-terminal/DESIGN.md` — AI Terminal (pty + xterm headless, MCP tools, xterm.js viewer; the AI's terminals as canvas tabs, closing them, "operating" and "a person typed")
- `src/main/services/browser-live/DESIGN.md` — Remote AI browser on desktop and Server: owner-only access, on-demand streaming, frame pacing, and stop reasons
- `src/main/services/git/DESIGN.md` — Git for the changes view: how git is run and located (Windows included), the request gate, compare scopes, snapshots, writes, measured costs
- `src/main/services/cli-tools/DESIGN.md` — CLI tools: the `halo.cli/1` package contract, pure-JS imports and catalog-only native delivery, the import transaction, launchers and skills per usable tool, delivery bundles, and how bundled tools and sessions are wired
- `src/main/services/enterprise-identity/DESIGN.md` — Enterprise identity: the provider contract, the QR flow, the in-memory session, per-audience tool credentials on disk and how bound tools receive them, and the provider's browser cookies in the built-in browser
- `src/main/services/browser-program-host/DESIGN.md` — Browser program host: which sessions' programs may use the session's browser, the loopback endpoint and token, one call at a time without a call id, what the person sees
- `src/main/services/code-review/DESIGN.md` — Starting an AI review of a repository's changes as a background conversation, its built-in task, and the latest review per repository
- `src/main/services/conversation-interop/DESIGN.md` — Cross-conversation read/send/wait: delivery rules, circuit breaker, and the `ConversationSource` contract (space conversations built in, digital-human chats registered by `apps/runtime`)
- `src/main/apps/spec/DESIGN.md`
- `src/main/apps/manager/DESIGN.md`
- `src/main/apps/runtime/DESIGN.md`
- `src/main/apps/spec/PROTOCOL.md`
- `src/main/store/DESIGN.md` — App Store (registry federation, source adapters, backend surfaces)
- `src/main/platform/store/DESIGN.md`
- `src/main/platform/scheduler/DESIGN.md`
- `src/main/platform/memory/DESIGN.md`
- `src/main/platform/background/DESIGN.md`
- `src/main/platform/refresh/DESIGN.md` — Background refresh: when a refresh is due, one at a time, focus/wake signals, the backstop timer
- `src/main/apps/runtime/federation/DESIGN.md` — cross-node office federation (read before any team/federation change)
- `src/main/apps/runtime/federation/log/DESIGN.md` — unified feed substrate (durable outbox / replication)
- `src/renderer/stores/chat/DESIGN.md` — chat store: one page over space and digital-human conversations (conversation sources, active conversation, turn settle, cache)
- `src/renderer/components/chat/transcript/DESIGN.md` — transcript scrolling primitives (no virtualization)

## 22) IM Integration (Plugin Architecture)

### 22.1 Scale Intent

Halo targets **dozens** of IM platforms (WeCom Bot, WeChat ilink, Feishu, DingTalk, Telegram, Discord, Slack, Line, QQ, ...). All IM integrations share a **single plugin-style contract** — there is no "main IM", no brand is architecturally privileged, and the manager knows nothing about any specific IM.

### 22.2 Contracts (src/shared/types/im-channel.ts + inbound-message.ts)

```
ImChannelProvider  — type-level driver (one per IM brand)
  ├── type, displayName, description, direction
  ├── configFields, defaultConfig        # drives settings UI
  ├── hotUpdatableConfigKeys?            # applied without reconnecting
  ├── credentialId?(config) → string     # what makes two instances "the same bot"
  ├── createInstance(id, config) → Instance
  └── validateConfig(config) → string | null

ImChannelInstance  — running connection (N per provider type)
  ├── start() / stop() / reconnect() / isConnected()
  ├── getConnectionState?() / getLinkStatus?()   # online / connecting / reconnecting / standby / offline + why
  ├── pushToChat(chatId, text, chatType)
  ├── onInbound(handler)
  └── fileCapability?                    # opt-in file send

ImChannelManager   — provider-agnostic lifecycle
  ├── registerProvider(provider)
  ├── applyConfig(configs, onInbound)    # diff + hot-reload
  └── zero branches on ImChannelType

InboundMessage / ReplyHandle  — normalized upward protocol
  All providers convert brand-specific payloads to this shape
  before anything reaches dispatch-inbound or runtime.
```

### 22.3 Hard Rules (Non-Negotiable)

1. **Provider is the only extension point.** Adding support for a new IM = create a new `*.provider.ts` implementing `ImChannelProvider`. Do NOT modify `manager.ts`, `dispatch-inbound.ts`, or any existing provider.
2. **Manager must stay provider-agnostic.** `ImChannelManager` must contain zero branches on `ImChannelType`. If you feel the urge to add `if (type === 'xxx')` in manager, the logic belongs in a provider method.
3. **Never bypass the normalized inbound contract.** All inbound messages flow through `InboundMessage` / `ReplyHandle`. Never pass provider-specific payload shapes upward. If a new IM carries data the current contract can't express, extend the shared contract — do not leak provider specifics.
4. **Providers own their resources.** Each provider manages its own temp files / tokens / connection state, and registers cleanup via the standard extension point (`cleanupImChannelTempFiles()` in `runtime/im-channels/index.ts`). Do not hard-code provider paths in bootstrap.
5. **IPC is split by responsibility, not by brand.** `ipc/im-channels.ts` (generic lifecycle) and `ipc/im-sessions.ts` (generic session management) are the provider-agnostic entries. Brand-specific IPC files (`wecom-bot.ts`, `weixin-ilink.ts`) only expose setup/auth flows unique to that brand (e.g., QR login, token refresh). Generic operations MUST use the generic entries.
   - Warning sign: adding a channel-level operation to `wecom-bot.ts` instead of `im-channels.ts` is almost always a violation.

### 22.4 Adding a New IM — Recipe

1. Create `src/main/apps/runtime/im-channels/<brand>.provider.ts` implementing `ImChannelProvider`.
2. Register it in `src/main/apps/runtime/index.ts` via `manager.registerProvider(new XxxProvider())`.
3. Extend the `ImChannelType` union in `src/shared/types/im-channel.ts`.
4. If the brand has unique setup/auth flow (QR, OAuth, token refresh): add `ipc/<brand>.ts` + preload + renderer API + a setup UI component. Keep this file minimal — only brand-unique flows belong here.
5. If the provider writes temp files: add a cleanup call in `cleanupImChannelTempFiles()`.
6. If the platform caps one message: state the cap once in the provider and send text (replies, pushes, a stream's final answer) through `im-channels/message-parts.ts`. Callers hand over text of any length.
7. If the brand holds a long-lived link (WebSocket, long-poll): keep it up with `im-channels/link-supervisor.ts` and dial through `im-channels/link-route.ts` — one fresh attempt per redial, never the SDK's own reconnect on a route resolved once. See `apps/runtime/DESIGN.md` §4.5.
8. Do NOT change `manager.ts`, `dispatch-inbound.ts`, or any other existing provider.

### 22.5 Inter-Module Access

To avoid circular imports between `dispatch-inbound` and `runtime/index`, the manager is exposed via a module-level accessor in `runtime/im-channels/index.ts`:

- `setActiveImChannelManager(manager)` — called by runtime/index after creation
- `getActiveImChannelManager()` — called by dispatch-inbound / any provider that needs cross-instance lookup

Providers needing manager reference MUST use this accessor, not direct import of runtime/index.

## 23) Typed RPC (request/response contracts)

A request/response IPC operation is historically hand-written in up to five
places (ipcMain.handle + preload bridge + renderer transport map + renderer api
adapter + HTTP route), kept in sync by a manual checklist. The typed-RPC layer
collapses the boilerplate: declare each operation **once** as a contract, then
derive the main-side handler registration and the preload invokers from it, so
the surfaces cannot drift.

### 23.1 Pieces

- `src/shared/rpc/define.ts` — `rpcMethod<Args, Result>(channel)` + `RpcContract`,
  `RpcHandlers<C>`, `RpcClient<C>` inference types. Dependency-free, renderer-safe.
- `src/shared/rpc/contracts/*.contract.ts` — one contract per domain; exposed
  method names match the existing `window.halo.*` surface.
- `src/main/ipc/rpc.ts` — `registerRpcHandlers(contract, handlers, logTag)`:
  wraps each impl in the `{ success, data } | { success, error }` envelope.
- `src/preload/index.ts` — `bindRpc(contract)` spreads typed invokers into the
  `halo` object.

### 23.2 Reference migration

`model-capabilities` is the pilot (see `ipc/model-capabilities.ts`,
`shared/rpc/contracts/model-capabilities.contract.ts`). The IPC handler dropped
from ~70 to ~35 lines and the preload entries are now contract-derived.

### 23.3 Migrating another domain

1. Add `src/shared/rpc/contracts/<domain>.contract.ts` with `rpcMethod` entries
   whose keys are the exposed `window.halo.*` names and whose channel strings
   match the existing channels (keep them identical to preserve behavior).
2. Replace the domain's `ipc/<domain>.ts` body with `registerRpcHandlers(...)`.
3. In `preload/index.ts`, spread `...bindRpc(<domain>Rpc)` and delete the manual
   invoke wrappers (keep the `HaloAPI` interface entries — they document the
   surface and are type-checked against the contract).
4. Leave `renderer/api/index.ts` (the IPC/HTTP adapter) and `http/routes/*` as
   they are unless the domain is also being moved onto a generated HTTP binding —
   the renderer↔main round-trip must be validated with the app running, since
   build/tsc verify compilation but not live channel behavior.

## 24) Digital Team & Office Federation (overview + routing)

A digital team is a set of installed apps coordinated by an in-process kernel; an
**office** is a team whose members can live on different machines (federation).
Deep details live in the module docs (§21) — this section only fixes the mental
model and where things are:

| Piece | Location | Role |
|---|---|---|
| Coordination kernel | `apps/runtime/team/` | message-bus (send/wait/turn-complete), blackboard (tasks/findings/activity), board-digest (what a member missed, rendered into its turn input), orchestration, artifact-read (location-transparent `team_read_artifact` for agents, and the opener behind a person clicking a shared file — one resolution for both). **Never imports the federation transport** — cross-node behavior arrives only through bootstrap-injected seams. |
| Team persistence | `apps/team/` | teams/members (incl. per-team duty + delegated capability policy)/edges/epochs/triggers/checks/activity (SQLite, `app_team`) + published-ref semantics SSOT (`artifact-refs.ts`, shared with the federation owner-serve gate) |
| Federation runtime | `apps/runtime/federation/` | join/presence coordinator, per-node manager (host+joiner roles), M2 authority (election/replication/handover), activity relay |
| Feed substrate | `apps/runtime/federation/log/` + `ctrl-feed.ts` + `session-feed.ts` | per-author append-only feeds: durable ctrl outbox (effectively-once wake/turn-complete; per-target to capable peers) + session transcripts held by the authority and by every node that wants them (lazy replication) |
| Federation persistence | `apps/federation/` | office nodes/credentials/authority + FeedStore (`app_federation`) |
| Relay gateway | `gateway/` (repo-root Go module) | dumb frame router for off-LAN offices; never interprets payloads |
| Transport seams | injected by `bootstrap/extended.ts` | federation imports no `http/*`; WS server routes inbound frames via `setFederationInbound` |
| UI | `components/team/`, `stores/team.store.ts` | board, member chat, join dialog; events under `team:*` (see `shared/apps/team-types.ts` TEAM_EVENTS) |

Key invariants (violating these is an architecture bug):
- The blackboard is a RECORD, not a source of truth. What is on it is reliable;
  what is missing proves nothing (a member can do work and not write it down).
  No code, prompt, or UI may turn its silence into a claim that something did not
  happen — the truth about delivery is the mailbox receipt, the truth about work
  is the member. `team_activity` (append-only, office-shared) is what makes the
  record complete enough to be useful: directed messages exist nowhere else.
- A space coordinator's running turn admits only owner-authorized local members.
  External, remotely owned or unknown senders never join it; they run as their own
  turn afterwards, as before live delivery.
- Kernel imports no federation transport (links/frames/routes) — renderer event fan-out
  (`broadcastToAll`/`sendToRenderer`) is UI egress, not the federation link; federation
  reads/writes only through stores + injected deps.
- A published artifact ref belongs to ONE member per epoch. Refs are paths inside
  each producer's own working directory, so two members choosing the same name is
  the default accident, not an edge case: the publish gate refuses a name another
  member already holds, and a ref that still ends up claimed twice is refused as
  ambiguous by every reader (`apps/team/artifact-refs` is the SSOT for both).
  Never reintroduce a "first/newest publisher wins" pick — a model handed the
  wrong file has no way to notice it got one.
- Star topology: joiners talk only to the office authority; joiner↔joiner traffic is relayed/mirror-served by it.
- Directed control messages ride the durable feed outbox (no fire-and-forget). Transcripts are multi-replica as "the office authority + every node that showed them in a panel", not every node. History is guaranteed readable while the authority is online. A copy that is not local is fetched on demand and reads as "unavailable right now", never as "this member said nothing".
- A node receives what it owns, what it shows, and a digest of the rest: streams by subscription, run state as versioned deltas, wakes on its own ctrl feed, transcripts lazily. There is one protocol, gated by `FEDERATION_PROTOCOL_VERSION` (a peer on another version is refused at join; see federation DESIGN "Compatibility policy"). Subscriptions are soft state, re-declared after every (re)join or election.
- Office-shared rows outside the board (member profile, periodic checks) ride the same single-writer log; a member's delegated capability policy never leaves the machine it guards.
- Team/federation changes additionally require the cluster tier: `npm run build` then `npm run test:team -- federation` (never in parallel with other suites).
