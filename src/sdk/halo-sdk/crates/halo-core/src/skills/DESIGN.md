# Skill resolution

`crates/halo-core/src/skills/` owns skill discovery, source precedence, metadata
and instruction loading. The Rust Skill tool, command registry and prompt catalog
consume that owner; none searches the filesystem independently. Node-facing types
and declarations live in `bindings/node/contracts/skills/`, while
`bindings/node/native/` adapts public calls to Rust. There is no second Node skill
resolver. Paths are SDK-relative. The module has no session registry, background
work or dependency on the host application.

Resolution preserves the configured order: each project agent directory's
`commands` then `skills`, the user configuration's `skills`, then each home
agent directory's `commands` and `skills`. Within one directory a flat Markdown
file wins over the same name's `SKILL.md`. Resolved directories and files are
deduplicated. Name matching is case-insensitive, as it is for slash commands;
an optional `.md` suffix is normalized consistently. Bundled `commit` and `pull-request` skills are last-resort entries;
a disk skill with either name replaces the bundled entry. Host slash commands
are still applied after skill commands by the command registry.

A catalog entry contains metadata and a source reference, never an instruction
body. Each query or session creates one immutable catalog shared by prompt
rendering, tool contexts and slash commands. Custom Skill wrappers remain intact;
they receive the same catalog through ToolContext. Direct low-level consumers
can share it through SkillContext.skillCatalog.

Both the SDK root and `/worker` export `getBuiltinSkillDefinitions()` and
`BuiltinSkillDefinition`. The pure getter returns frozen metadata and instruction
strings from the same bundled definitions used by invocation. It performs no I/O,
starts no workers and installs nothing. Hosts may materialize these definitions in
their own inventory; enablement, deletion and update policy remain host concerns.
Calling the getter never adds entries to an explicit catalog.

Public `Options.skillCatalog` accepts a serializable `SkillCatalog` of entries
with `name`, `description`, optional `whenToUse`/`argumentHint`, and a source:
`{ kind: 'file', path: absolutePath }` or `{ kind: 'builtin', name }`.
These types are exported from the SDK root. An explicit empty array provides no
skills, including no bundled defaults. Omission preserves standalone discovery.
Option resolution validates names, duplicate normalized names, metadata types,
absolute file paths and known builtin sources, then copies and freezes the
metadata. A file source may declare `scope` for opt-in usage observation;
unknown or omitted scopes are not attributed to an application-specific inventory.
Invalid input rejects setup rather than recovering via discovery;
validation does not read files or load bodies. The host owns source selection,
conflict resolution and enablement; the SDK knows no host storage or product state.

Queries, sessions, commands, tool contexts and grouped workers share this
catalog. Collaborators inherit the source's pinned catalog even when using
another working directory; tool restrictions can hide Skill entirely but never
cause rediscovery. Catalog visibility grants no extra tool permissions
and is not a filesystem sandbox. New session instances receive new catalogs;
existing instances retain sources and read current bodies on invocation.

Metadata reads use at most 16 KiB per file. Invocation reads the selected
source only, with a 1 MiB limit, removes frontmatter and expands arguments in one
pass. For file-backed invocations, the Skill result and slash expansion include
one resource-base line before the body. Catalogs and in-memory built-ins do not
include a base directory. The SDK loader does not interpret execution directives
such as `context: fork`; it returns instructions to the existing caller and starts no alternate
executor. A missing or unreadable selected source fails rather than switching to a
different workflow. Bundled definitions come from the Rust Harness catalogs and
resources; the build also emits JavaScript baseline assets for synchronous
constants. Direct and Worker invocation use the same native definitions without
requiring a source checkout.

Descriptions are how the model chooses a skill, so within the result limit the
prompt catalog and `Skill(list)` never cut one. Their text budget (`listing.rs`) is 2% of the
session's context window at about four characters per token, and never less
than 16,000 characters: 16,000 up to 200K, 80,000 at 1M. Every name stays
visible; each entry whose description still fits is shown whole, in catalog
order, so one oversized description does not hide the ones after it. The rest
are listed by name with a note on how to read them, and only names that cannot
fit become a count. `Skill(list)` lays itself out within that budget and skips
generic tool-result truncation; an explicit `toolResultBudget` narrows it.
`args` filters list entries by name. Exact names are listed first and whole; one
longer than the larger of the budget and `toolResultBudget` is cut with a notice
that the description exceeds the result limit.
A disabled Skill tool also disables its catalog and generated slash
commands. A slash invocation expands the actual instructions directly into the
user message; it does not ask the model to invoke the Skill tool again.

After history rewriting, the prompt layer can retain the names of the three
most recently loaded skills. This bounded reminder tells the model to reload
instructions that are no longer in view. It contains neither instruction bodies
nor arguments, does not authorize actions, and is recoverable from its own
message after another compaction. Reloading uses the live session's pinned source,
but reads its current instructions. A missing source fails closed rather than
falling back to a lower-priority workflow. A newly created or resumed session
instance discovers a new catalog. Successful Skill call/result pairs and explicit
slash expansion markers are its only activation sources. It introduces no
module-level session state to clean up.

Missing optional search directories are normal. Unexpected discovery, metadata
or loading failures log one warning at the owning operation; instruction bodies
and invocation arguments are never logged. Successful tool calls do not log.
