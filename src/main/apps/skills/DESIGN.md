# Skill management

This module owns the product's effective skill inventory, file-oriented personal
skill management and safe conversion of legacy installations. It consumes App
Manager's public contract and `services/skills`; transports forward requests only.
It does not create engine sessions or own digital-human execution.

## Sources and authority

Ordinary skills are files in the user's `.agents/skills` of their scope, with
existing `.claude/skills` and command-file compatibility. Only preferences and
references are retained for those discovered files, not their instruction bodies. Store, bundled and built-in skill records keep their
package in App Manager and are written to the same folders, named by command
name, and never over a skill that already stands there. Their `spec.name` is a
command identity, not an ownership proof. Records found under the retired
private roots (`<Halo data>/skills`, `<space>/.halo/skills`) move into the shared
folder when their scope is read; an occupied destination leaves the skill working
where it is.

Installation metadata is an internal versioned `skill` entry in user overrides,
not a package field. It records the installed file path, customization state,
provenance and completed migration. Personal external-file preferences use a
small versioned per-file store in `services/skills`, shared with manager entry
points so workspaces sharing a project share availability. No watcher or
all-space disk scan is needed to maintain either.

### Claude Code plugin instructions

A desktop owner may opt in to read static instructions from supported, enabled
Claude Code user plugins. The first Halo SDK initialization for each conversation
captures the available instructions; the skill library shows the latest discovery.
No scan runs for disabled sources or when browsing the library. Local copies are
content-addressed: later discoveries reuse unchanged files and never replace files
used by earlier conversations. Plugin integration code and supporting files are
not imported. Plugin skills are read-only, Halo SDK-only and excluded from guest
and borrowed contexts.

## Public operations

The shared `skills` RPC contract provides scoped list/detail, import, save, enable,
move preview/move, copy, trash, export and legacy recovery. File mutations accept
opaque discovered IDs and optimistic revisions, resolve them against allowed
roots again, and never accept arbitrary write paths from a renderer. Per-scope
lists include global entries and disclose truncation and unreadable roots.

Space beats global, then personal beats installed within one scope. Equal-priority
conflicts are visible and load neither candidate; canonical aliases are one copy.
Disabling one copy can reveal a lower-priority copy and the UI must say so.

## Engine boundary

The existing App bridge gains an optional effective-catalog provider, declared in
services using renderer-safe shared entry types. Apps registers its implementation
at runtime bootstrap. SDK preparation requests the catalog once when creating an
engine session, not once per model/tool step. Halo SDK receives the explicit list
(including an explicit empty list); independent SDK callers retain discovery.
Other engines read the same shared folders: Codex and dsh find them directly, and
Claude Code, which only reads `.claude`, gets a Halo-owned directory of links
(`services/agent/engine-skill-links.ts`) passed as an extra directory, so no project
setting or user file is changed and no working directory is copied. An engine that
reads the folders itself ignores the library's enable switch.

## Digital-human dependencies

`apps/skill-discovery` reads this inventory for digital humans: the availability
list, and the skill folders a `requires.skills` entry can name, be packaged from
or be found undeclared in a prompt. It keeps no disk scanner of its own, so a
skill that does not load here is not a dependency there. Single-file command
skills have no folder to name or package and are not offered.

## Lifecycle

All old App Manager skill entry points use the same file authority: pause does not
remove files, resume does not restore stale personal content, and personal edits
never resynchronize a stored body. Bundled skills are not cascade-deleted when a
digital human is removed. Deleting a workspace preserves external personal files.
User deletion retains only the tombstone needed to prevent automatic bundled
reinstallation; it does not expose a new soft-delete workflow.

Migration is lazy and scope-bounded. Before file authority is established, the old
installation record is the authoritative package: a missing generated directory
is not a deletion decision. Migration reads that record through the manager's
stored-skill accessor, materializes it without overwriting existing files, verifies
the package and only then records the file reference. It also repairs the earlier
missing-directory marker while the original package is still retained. After a
successful migration, missing personal files are never regenerated from old data.
Old uninstalled-only content stays recoverable, not reenabled or pruned. Legacy
disk modifications are preserved; conflicts and unreadable sources remain local
to the affected skill. Successful preservation is not a library-wide warning.

### Installed CLI tools

Bootstrap subscribes to the usable CLI set once the tool store is prepared
and App Manager is ready; no session or terminal waits for it. Each tool's skill
is installed with the tool, names its launchers by absolute path and carries
its guide (see `services/cli-tools/DESIGN.md`). After each reconciliation the
file App Manager manages for the tool, or none, is recorded in the tool's
installation. The first check in a process reads only
a fixed-size stamp header for an unchanged revision; later requests for a
reconciled revision do not read it again. A changed revision compares per-tool
fingerprints before updating managed skills. An interrupted pass leaves the
stamp pending; one failed tool does not block other withdrawals or updates.
The next pass reconciles actual managed records. The stamp is
bookkeeping, not a second skill store.

Tool skills live in the ordinary global `.agents/skills` root, with every file
the delivery bundle carried beside SKILL.md. They receive no special catalog
priority. A restricted turn may load an unchanged one without listing it, as
long as it may run commands (see `apps/runtime/DESIGN.md`). App Manager can
replace or remove only its own unchanged copy when the CLI is its sole owner;
shared, customized and colliding personal files are preserved.

A tool skill belongs to its tool, which the user manages under Command-line
tools: the library list (and so the Skills wall, its switcher and the
`skill_manage` list) leaves out every copy with a CLI owner, and the library
refuses to enable, disable, move or delete one. The effective catalog checks
CLI ownership against the current installation in memory before resolving names,
without waiting for asynchronous withdrawal. An installation being published or
withdrawn supplies no skill. A shared guide left for another installation must
not reappear as a personal skill here. A
copy the user changed has lost its CLI owner and is an ordinary skill again.
Each stamp version passes every tool skill through once; version 3 lifts a
pause set on a tool skill while the library still offered that switch, but only
if the complete package still matches the managed copy.

## Verification

The acceptance catalog is the product contract. Tests must check actual files and
engine requests as well as UI state; old tests asserting that pause deletes files
are obsolete. No production directories or user credentials are test fixtures.
