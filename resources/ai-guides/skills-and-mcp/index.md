# Skills & MCP — Installing, Scoping, and Authoring

Last updated: 2026-12-26

Read this whenever the user wants to install/write a skill or MCP server, asks why a skill/tool
isn't showing up in a conversation or digital human, or confuses "skill" with "MCP server". This
topic has no companion documents — everything is in this file. For how a digital human *declares*
a dependency on a skill/MCP inside its own App Spec, see `create-digital-human/spec-reference.md`
(companion of `create-digital-human/SKILL.md`) — this document covers the install/scope mechanism
itself, that one covers the spec syntax.

## 1. Concept: two different kinds of installed thing, one scope model

- **Skill** — a `SKILL.md` file (+ optional companion files) that becomes part of an agent's
  instructions/context. `AppTypeSchema` includes `'skill'` as one of four app types
  (`src/main/apps/spec/schema.ts:66`). A skill has no runtime process — it's read as text.
- **MCP server** — an external tool-providing process/endpoint (`stdio`, `sse`, or
  `streamable-http`) that gets spawned/connected and exposes callable tools. Schema:
  `McpServerConfigSchema` (`schema.ts:270-283`): `transport`, `command`, `args`, `env`,
  `headers`, `cwd`. There is no `url` field — for `sse`/`streamable-http` the server URL goes in
  `command` (`src/main/services/agent/helpers.ts:398-400`). Installed MCP servers live in Halo's
  app database, not in `config.json`.

Both use the same scope identifiers: `spaceId: null` means global; a workspace ID selects
one space. A space MCP server overrides a global one with the same identifier.

For skills with the same command name, Halo SDK prefers an enabled space copy over a
global one, then a personal copy over a managed one within that scope. Equal-priority
conflicts load neither copy. Disabling one copy keeps its files and can reveal another.
Other engines may read files directly and resolve names or availability differently.

**A real asymmetry between the two once scope is resolved:** access to *user-installed* MCP
servers is least-privilege and declared for scheduled/triggered automation runs (only the ones
listed in the app's own `requires.mcps` are injected, §3). This does **not** apply to Halo's
built-in capabilities (such as the browser, terminal, email, web search and OCR), which
have their own availability rules independent of `requires.mcps`. Don't tell a user their
automation "has no browser/terminal/email tools because it's not declared in `requires.mcps`" —
that's only true for third-party MCP servers the user installed; built-in capabilities are a
separate mechanism. `create-digital-human/spec-reference.md` is the authoritative reference for
this built-in-vs-MCP distinction.

`requires.skills` declares dependencies for installation and sharing, not a runtime
allowlist. Declare each non-built-in skill the digital human relies on by folder name.
Skip Halo's built-in `docx`, `pdf`, `pptx` and `xlsx` skills. Undeclared dependencies
may work locally but will not travel with the package. Guest and cross-machine turns
can have additional restrictions on which skills they can load.

**Don't confuse skill invocation with Halo's built-in commands.** `/skill-name` invokes
an available skill by its command name.
Separately, Halo has hardcoded IM-only control commands (`/halo-stop`, `/halo-clear` and
aliases) implemented as literal string matching in `src/main/apps/runtime/dispatch-inbound.ts`
— those are a different mechanism entirely, valid only in IM-channel messages, not in native
Halo chat. See `create-digital-human/im-triggers.md` for those.

### Where skills physically live

- Space (default): `<space-working-dir>/.agents/skills/<name>/SKILL.md`.
- Global (only when requested): `~/.agents/skills/<name>/SKILL.md`.

Use the skill roots advertised by the running client. Older versions may use the agent
configuration directory for global skills and `.claude/skills` for project skills.
Current versions also discover existing `.claude/skills` folders. Edit the intended copy
rather than creating a duplicate. Refresh an open library to see external changes;
a new Halo SDK session picks up the current catalog.

### The Registry — where store installs come from

`src/main/store/registry.service.ts` defines 5 built-in registries (`BUILTIN_REGISTRIES`, lines
53-91): `official` (Halo's own Digital Human Protocol store, default), `mcp-official` (the public
MCP registry, queried live/proxy-style), `smithery`, `claude-skills`, `skillhub`. Some are
"mirror" sources (synced into local SQLite, browsable offline) and some are "proxy" sources
(queried live per request) — this distinction only matters for store-browsing latency, not for
install behavior. Adding a **custom** registry is blocked for loopback/private/link-local/cloud
metadata hosts as an SSRF defense (`isBlockedRegistryHost()`, `registry.service.ts:1373-1391`).

## 2. Configuration — installing a skill or MCP server

### From a conversation (agent-driven)

Create a personal skill with the file tools: write `SKILL.md` with `name` and `description`
in YAML front matter, followed by the instructions. For edits, read the file and replace
only the requested passage. No separate registration is needed.

For inventory, store installation, package import, availability, moves and removal, consult
`halo_api_ref` group `store` when available. Pass the current workspace explicitly unless
the user requests another scope. Check the exact copy and preview moves. Before moving,
replacing or deleting, explain the scope and impact on companion files and obtain consent.
On older builds, use the management operations the client actually provides. If access
is unavailable, guide the user through the capability library below. Never work around a
permission denial by editing files.

### From the Settings/Apps UI (human-driven)

The **Digital Humans · Extensions** (数字人 · 扩展) page has three tabs: **My Digital Humans**
(我的数字人), **Teams** (团队) and **Capability library** (能力库). Within the library, **Skills**
(技能) and **MCP connections** (MCP 连接) each come
with its own buttons — there is no single combined "add skill/MCP" entry point:

- **Skills** tab: **Manual Add Skill** (手动添加技能) opens **Add Skill** (添加技能)
  (`SkillInstallDialog.tsx`): drop a single `.md` file, a skill folder (with `SKILL.md` at its
  root) or a `.zip`, then pick the scope, including **Global (all spaces)** (全局（所有空间）).
  **Install from Marketplace** (从市场安装) opens the Store (`SkillCardWall.tsx:182-185`).
- **MCP connections** tab: **Manual Add MCP** (手动添加MCP) opens **Add MCP Server**
  (添加MCP服务器) (`ManualAddDialog.tsx`) with a **Visual** (可视化) form or **JSON**. The
  visual form's transports are **Command line (stdio)** (命令行(stdio)), **SSE (Server-Sent
  Events)** and **HTTP (Streamable)**; for the last two the field becomes **URL**. Pasted JSON
  may be Cursor/Claude-Desktop style `{"mcpServers": {...}}`, which is unwrapped, and several
  servers in one paste are installed under their own names (`src/renderer/utils/mcpConfigCompat.ts`).
  **Install from Marketplace** opens the Store (`McpCardWall.tsx:161-164`).
- Importing from a standalone Claude Code CLI is not on this page: **Settings › Advanced ›
  Claude Code compatibility** (设置 › 高级 › Claude Code 兼容性) has **Migrate Skills from Claude CLI**
  (从 Claude CLI 迁移技能, reads `~/.claude/skills/`) and **Migrate MCP Servers from Claude CLI**
  (从 Claude CLI 迁移 MCP 服务器, reads `~/.claude.json`) (`CLIConfigSection.tsx:345,464`; see
  `getting-started/index.md` §6).

### An automation app declaring a dependency (`requires`)

```yaml
requires:
  mcps:
    - id: some-mcp-server-id
      enabled: true   # per-app switch; false disables it for THIS app only, never globally
  skills:
    - some-skill-id                       # shorthand
    - id: another-skill-id
      bundled: true
      files: ["SKILL.md", "script.js"]    # required when bundled: true
```
(`RequiresSchema`, `schema.ts:330-335`; `McpDependencySchema` lines 243-258;
`SkillDependencySchema` lines 315-324.) When such an app is installed via
`installFromStore()`, its `requires.skills` are auto-installed too
(`installRequiredSkills()`, `registry.service.ts:643-744`) — bundled entries come from the
parent package, non-bundled entries are separately fetched from the store.

## 3. Verification

- **Skill installed and visible?** Check **Capability library › Skills** for the installed
  copy and its enabled state. Use the normal skill invocation to check session availability.
  If a global edit has no effect in one workspace, check for a same-name workspace copy (§1).
- **MCP server connected?** The Settings UI runs a manual connection test
  (`testMcpConnections()`/`runMcpConnectionTest()`, `src/main/services/agent/mcp-manager.ts:247-387`)
  that spins up a throwaway session and reports per-server status, cached and broadcast over IPC
  as `agent:mcp-status`. A live conversation's own MCP status always outranks a stale probe
  result, and a `'pending'` session status never overrides a completed probe
  (`deriveStatus()`, `mcp-manager.ts:122`).
- **Which MCP servers does a specific automation actually get at runtime?** Only those in its own
  `requires.mcps` — this is enforced by `getMcpServersForRequires()`
  (`src/main/services/agent/helpers.ts:488-527`), the least-privilege entry point used by
  `src/main/apps/runtime/execute.ts:529`. This is different from interactive chat, which uses
  `getDbMcpServers()` (`helpers.ts:443-459`) — **all** effective MCP servers for the space, minus
  any the app's `requires.mcps` marks `enabled: false` (`app-chat.ts:816-822`). Don't assume an
  automation app has access to every MCP server just because the space does.
- **No restart is needed after installing/changing an MCP server.** MCP servers are resolved
  fresh at session-build time, not cached at app launch. Installing, uninstalling, pausing,
  resuming, or updating an MCP app fires `emitMcpChange()`
  (`src/main/apps/manager/service.ts:93`, fired from install/uninstall/pause/resume at lines
  564-803), which invalidates affected sessions
  (`invalidateAllSessions()`/`invalidateSessionsForSpace()`,
  `src/main/services/agent/session-manager.ts:1658-1697,1711-1746`) — a session with a turn in
  flight is marked for rebuild and picks up the new MCP set on its very next message; an idle
  session rebuilds immediately. If a user says a newly-added MCP tool "isn't showing up," send a
  new message before assuming anything is broken — don't tell them to restart Halo.

## 4. Diagnostics

| Symptom (exact string) | Cause | Source |
|---|---|---|
| `App '${specId}' is already installed in space '${spaceId}'` / `'global scope'` | Name/spec collision — same skill or MCP already installed at that scope | `src/main/apps/manager/errors.ts` (`AppAlreadyInstalledError`) |
| `App not found: ${appId}` | Stale/wrong id passed to uninstall or update | `manager/errors.ts` (`AppNotFoundError`) |
| `Built-in app '${specId}' (${appId}) cannot be ${operation}d...` | Attempted hard-delete of a bundled built-in skill/app | `manager/errors.ts` (`BuiltinAppProtectedError`) — use uninstall (disable) instead, not delete |
| `MCP server command '${command}' is blocked by security policy` | Command matched a security blacklist (deliberately generic, doesn't reveal the list). **Only reachable when the build declares a non-empty `security.mcpCommandBlacklist`** — `isMcpCommandBlocked()` returns false on an empty list (`src/main/services/security-policy.ts:242-255`) and the open-source template declares none, which is why `helpers.ts:403-413` describes itself as a no-op there. Don't offer this as a likely cause unless you know the build configures one | `manager/errors.ts` (`McpCommandBlockedError`); enforced at install and at runtime injection (`helpers.ts:403-413`) |
| "The MCP server failed to connect." | Live probe or session reported a connection failure | UI string, driven by `mcp-manager.ts` status tracking |
| "The MCP server is disabled globally, so this digital human will not inject its tools at runtime." | The MCP *app itself* is disabled at Apps level (different from an app's own `enabled: false` in `requires.mcps`, which only affects that one app) | UI string |
| `Required MCP "${id}" disabled for this digital human (spaceId=${spaceId})` | This automation set `enabled: false` on that dependency in its own `requires.mcps` | `helpers.ts:488-527` (log) |
| Work activity: `Did not run: a connection it declares is unavailable: "<name>" (not installed / turned off / waiting for sign-in / failing)` | A server in `requires.mcps` (not `enabled: false`) is unusable, so the run is refused before any model call. In chat the server is just left out (log: `Required MCP "${id}" not found or not active`, `helpers.ts:488-527`) | `runtime/execute.ts:320-323`, `runtime/errors.ts:102-122` — install or turn it on in the digital human's **Tools & Resources** (工具与资源), or switch the entry off there |
| `{{count}} declared MCP dependency is not installed in this space.` | Same as above, surfaced in the app's dependency panel | `AppMcpDepsSection.tsx` |
| `Skill dependency not found: {{ids}}. Install it first...` | Sharing/importing a package whose declared skill deps aren't present | `ShareToStoreDialog.tsx` |
| `SKILL.md not found. A skill package must contain SKILL.md at its root, or inside a single top-level folder.` | Malformed skill ZIP/folder import | `src/renderer/components/apps/skill-import-utils.ts:134` |
| `Could not extract ZIP...` / `ZIP archive is empty.` | Corrupt or empty ZIP on skill import | `skill-import-utils.ts:168,181` |
| Skill missing or unavailable | Check the selected workspace, command name, conflicts, disabled state and file readability before reinstalling. | Capability library › Skills |
| `Configuration must be an object` / `Invalid format: requires command (stdio) or type + url (http/sse)` | Pasted MCP JSON is malformed | `src/renderer/utils/mcpConfigCompat.ts:77,93` |
| `Configuration contains multiple servers. Paste a single server config here.` | Pasted a multi-server `{"mcpServers": {...}}` block into a single-server edit form | `mcpConfigCompat.ts:267` |
| (no name error) | Halo 3.0.4 checks an MCP server name only for being non-empty: `validateMcpServerName` in `src/renderer/utils/mcpValidation.ts` has no caller, so its "Name can only include…" / "Name already exists" messages never appear. A duplicate in the same scope fails with the `already installed` error above; a workspace server named like a global one replaces it in that workspace (`listEffectiveByType`, `manager/service.ts:356-369`). Still suggest letters, digits and `. @ / _ -`, since the name becomes part of tool names | — |
| YAML/spec parse or validation errors (`APP_SPEC_PARSE_ERROR`, `APP_SPEC_VALIDATION_ERROR`) | Malformed skill/app spec YAML or a field that fails the Zod schema | `src/main/apps/spec/errors.ts`, `src/main/apps/spec/validate.ts` |

## 5. Never ask the user

- **Don't ask which scope to use by default.** Create personal skills in the current space.
  Use global scope only if the user wants the skill shared across spaces.
- **Don't offer `feishu`/`dingtalk`-style "not yet real" MCP transports or invented transport
  types.** The only valid `transport` values are `stdio` (default), `sse`, `streamable-http`
  (`McpServerConfigSchema`, `schema.ts:270-283`) — nothing else parses.
- **Don't ask for credentials to store inside an MCP server's spec-level config for well-known
  first-party integrations** (email, IM, etc.) — those are configured once globally in Settings,
  not per MCP server; only ask for `env`/`headers` values a genuinely custom third-party MCP
  server needs.
- **Don't assume direct file creation generates a unique command name.** Choose an unused
  ASCII folder name and matching command name. Check the intended scope before writing;
  installation-time name conversion and collision handling do not run for file edits.
- **Don't assume a scheduled/triggered automation's access to *user-installed MCP servers*
  mirrors the space's full MCP list.** That path is least-privilege (`requires.mcps` only, §3) —
  always check the app's own `requires` before telling a user "it should already have that
  tool." This applies only to user-installed MCP servers, not to built-in capabilities
  (ai-browser/ai-terminal/email/etc.), which are permission-flag gated and unrelated to
  `requires.mcps` — don't conflate the two when explaining why a tool is or isn't available.
- **Don't tell a user to restart Halo after adding/changing an MCP server.** That's not required
  (§3) — live session invalidation handles it on the next message.
