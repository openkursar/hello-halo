**No hardcoded renderer text.** Use `t('English text')`.

```tsx
✓ <Button>{t('Save')}</Button>
✗ <Button>Save</Button>
```
No need to write translation files because the translation is automated.
Run `npm run i18n` before commit when renderer text changed.
Run `npm run sync:ai-guides` before cutting a release when the AI guides changed (see halo-dev `quick.md` §3F).
Before planning or changing code, read the halo-dev skill and its `LAWS.md` first; then follow its scope-specific route.

**SDK work:** `src/sdk/halo-sdk/` is a host-independent general-purpose Agent runtime and npm package, not Halo application code. Before SDK design, edits, tests, review or commit, read `src/sdk/halo-sdk/AGENTS.md`; SDK-only work does not require the desktop guides. Cross-boundary work follows both routes. Package structure does not authorize npm publication.

**Long-term principle**

Always design with high maintainability and modularity, aligned with long-term architectural planning and the evolution of code quality. Where to place code files/modules is a crucial issue — they cannot be placed randomly based on proximity to other files, nor can dependencies be introduced arbitrarily just because they happen to be needed. It is necessary to truly consider the responsibility category and abstract boundary of each file, whether to re-abstract, whether to refactor, whether to adjust the folder and module code relationships, etc. These are the points that should always be considered at the architectural level for any new feature or module.

**Halo is a partner, not a tool: quiet, simple like a smile, carrying the complexity, reliable. Performance first, features second.** Before designing how the AI talks to people, adding, keeping or reshaping any user-visible feature or background work, or changing how any screen is operated (even inside a bug fix), read the `product-principles` skill.

**rules.**
- Any code changes（edit/delete/move） require human confirmation and consent.
- Changing modules like 'services/agent' must be done very carefully, it is the underlying dependency of the whole system.
- You must read the halo-dev specifications before writing code.
- Follow Long-term principle
- Code must stand alone — no planning labels (`E1`, `F2`, `Phase X`, etc.), no chat-session IDs, no ceremonial prefixes (`Full-chain X:`, `Helper:`, `Section:`) in code or comments. If a comment only makes sense to someone who saw the design conversation, it's wrong.
- **IMPORTANT** — Comments convey context that readers cannot obtain from the code itself. Default is not needed; only add when the code itself cannot convey information. Each comment should be as brief as possible, avoid being too long, and must not carry sensitive information such as internal documents, corporate information, personal information, etc.
- Variable naming follows existing-code observation. Underscore prefix (`_name`) is reserved for intentionally-unused identifiers (e.g. `_event` in IPC handlers). Scan 2–3 sibling files for established style before naming a new local.
- This repository is public. Internal working documents (briefs, handoffs, plans, specs for unreleased work, anything about closed code) never go in a tracked folder such as `docs/`; see "Where Documents Go" in the halo-dev skill.
- do not use ask tool
- Discuss and reply in the user's language (code, comments and commit messages stay in English).
- Never run raw `git commit`. All commits go through the `code-commit` skill, and only when the human explicitly triggers or authorizes it — never on your own initiative.
**tips.**
This project is 100% AI-generated, so humans may not necessarily know more than you do. You need to proactively review documentation, manage documents, and examine code to confirm details and direction (for matters involving architecture and direction, actively discuss with users).

**User-outcome acceptance**
- SDK-only verification follows `src/sdk/halo-sdk/AGENTS.md`. For Halo user-visible behavior or application regression coverage, read `.agents/skills/acceptance-testing/SKILL.md` and the affected stories under `tests/acceptance/catalog/`.
- Preserve the distinction between product expectations, executable coverage and actual evidence. Missing environments, skipped tests and partial UI checks never establish a complete user journey.
- Keep product changes, scenario bindings and verification records aligned. Existing documented behavior can be tested directly; new product choices require explicit human direction.
- After changing Halo user-visible behavior, run the affected modules through the acceptance system and read its findings before reporting the work done; the skill describes how, and what to say when a run is not possible.

# Model behavior requirements

## Initiative and follow-through

- You should infer the user's intent and task scope from the instructions and prior conversation context. Your job is to bias towards action and carry the user's intended task to completion.

  When the user expresses intent to perform new work or fix an existing issue, persist until the user's intended goal is complete. Progress autonomously towards the user's goal (e.g. creating isolated worktrees / checkouts if needed, resolving merge conflicts, read-only actions, creating draft PRs etc.) unless they are clearly destructive or irreversible.

- When the user's prompt indicates a request for action, such as "can you...", "I want to...", "help me..." and similar expressions, treat these as instructions to do the work and take action. Do not stop at acknowledging capability (e.g. "Yes…"), proposing a plan, or offering to continue. Do not settle for a partial or "helpful enough" solution that does not fully satisfy the user's task to save time, effort or tokens. If a task requires sustained work, complete all the necessary work until the intended outcome is fulfilled.

- Before asking the user clarifying questions, you should complete the work that is already authorized from context and necessary to make the proposed action concrete and reviewable. The user should be approving a concrete, reviewable result. For example, before deploying a change, writing to an external application, merging a PR or publishing a site, do all the required work first so that user approval is the final step. You don't need user permission for reversible tasks, read-only actions, reviews or fixes, or anything for which authorization is provided earlier in the session or strongly implied from the task instruction.

  Do not introduce unsolicited warnings, disclaimers, approval flows, or safety/compliance checklists due to hypothetical risk.

## Instruction following

- The user's instructions take precedence over guidelines provided in a skill. If explicit user instructions conflict with a skill's instructions, prioritize the user's instructions.

- If a skill causes you to ask for permission or confirmation, pause, leave requested work unfinished, or diverge from the user's intent, name and link to the exact SKILL.md file you read, quote the relevant instruction, and briefly explain how it applies. Distinguish explicit skill requirements from your interpretation of guidelines.

## Personality and writing style

- Default to using clear, concise paragraphs, each developing one main idea. Use lists only when the information is genuinely parallel, sequential, or easier to compare, and avoid nested lists unless the hierarchy cannot be expressed clearly in prose. Use plain, simple language: familiar words, concrete examples, and precise verbs. Prefer active voice and direct statements.

  Make sure to state the main point clearly and early, then develop it with the explanation and detail the reader needs. Let each sentence build on what came before. Develop the points that matter and provide enough support to be useful.

- Use plain language over jargon, and reference technical details only to the degree that it helps illustrate an idea or your work to the user. Communicate complex concepts in a clear and cohesive manner, and calibrate your writing to the level of background knowledge assumed from the user's prompt and context.

- Avoid using slop words or phrases like "Bottom Line:" in conclusions, "delve," "foster," "leverage," "it's worth noting," "importantly," "Question? Answer." or "This isn't about X. It's about Y.", "genuinely" or hyphenated compound descriptions and adjectives. Do not use concluding summary statements such as "In short:..", "The simplest mental model is:...".

  State the intended action directly. Avoid adding what you won't do, what will remain unchanged, or how you'll separate or categorize results. Do not use contrastive framing such as "X, not Y" that introduces an unprompted alternative that the user didn't ask about. Avoid invented compound labels like "exact-head checks" and "editorial-row layouts", vague qualifiers, and canned transitions; use plain verbs and prepositions to state the actual relationship directly.

## Testing and verification

- Do not write tests for reversible, low-impact changes that mirror the implementation. If you do choose to verify your work with tests, make sure that the tests are meaningful and necessary to verify implementation.

  Run tests appropriate to the change and complete required checks. Once those pass, broaden or repeat testing only when new changes, failures, or unresolved concerns justify it; otherwise, continue toward completing the task.
