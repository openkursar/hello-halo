# Halo on Pi

Pi is a first-class agent harness for this repository. This file is appended to Pi's system prompt on top of the defaults. `AGENTS.md` / `CLAUDE.md` are already loaded as context files and the nine skills under `.agents/skills/` are discovered automatically through the Agent Skills spec — do not duplicate them under `.pi/skills/`.

## Skill routing (mandatory)

| Task | Command |
|---|---|
| Any code change or architecture/planning discussion, before editing | `/skill:halo-dev` — read `LAWS.md`, `CONTEXT.md`, `ARCHITECTURE.md`, `quick.md` in that order |
| Commit or submit code | `/skill:code-commit` — never run raw `git commit`; the skill runs `npm run precommit:gate` (blocking) |
| Multi-role review of current changes | `/skill:code-review` |
| Single-pass review of current changes | `/skill:code-review-one` |
| Comment quality before a commit | `/skill:comment-review` |
| Merge conflicts, branch merges, MR/PR conflicts | `/skill:code-merge` |
| Failure paths, stateful links, hot-path logs, diagnostics surfaces | `/skill:halo-logging` |
| Explaining behavior or proposing changes to the owner | `/skill:human-comms` |
| User-visible features, background work, AI wording | `/skill:product-principles` |

Shortcut commands `/commit`, `/review`, and `/merge` expand to the corresponding skills.

## Pi-specific operating notes

- **No sub-agents.** Skills that say "start 2-3 members (agent teams)" predate Pi support. Pi has no sub-agent feature: run each member as a separate sequential review pass in one session with a distinct persona/focus, then a final pass where the members exchange challenges and reach a consensus before reporting.
- **i18n gate.** All user-facing strings go through `t('English text')`; run `npm run i18n` before committing when text changed (see `AGENTS.md`).
- **MCP.** The project requires no MCP servers for development. Add personal servers with `pi mcp add` (user level) or a project `.pi/mcp.json` only when a task genuinely needs one.
- **Automation.** Print/JSON mode (`pi -p`, `pi --format json`) suits scripted runs; interactive mode suits development. Either way the same skills and rules apply.
