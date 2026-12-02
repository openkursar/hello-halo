/**
 * Script Execution Tools (1 tool)
 *
 * Execute pre-built JavaScript files in the browser page context.
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import { relocatedSkillFile } from '../../skills'
import { canonicalPath, isCanonicalWithin } from '../../../foundation/path-containment'
import type { BrowserContext } from '../context'
import { textResult, withTimeout } from './helpers'

/** Max timeout for browser_run scripts (ms). */
const BROWSER_RUN_MAX_TIMEOUT = 120_000
/** Default timeout for browser_run scripts (ms). */
const BROWSER_RUN_DEFAULT_TIMEOUT = 60_000

/**
 * Check whether `filePath` is inside a `.agents/skills/` or `.claude/skills/`
 * directory that is rooted at an ancestor of `workDir` (or at $HOME).
 *
 * This prevents arbitrary paths like `/tmp/.agents/skills/evil.js` from
 * passing the whitelist while still allowing skill folders at any ancestor of
 * the project root.
 */
function isUnderSkillsDir(filePath: string, workDir: string, home: string): boolean {
  return ['.agents', '.claude'].some(agentDir => {
    const idx = filePath.indexOf(`${path.sep}${agentDir}${path.sep}skills${path.sep}`)
    if (idx < 0) return false

    const root = filePath.substring(0, idx) || path.parse(filePath).root
    return root === home || isCanonicalWithin(workDir, root)
  })
}

export type ScriptReadRefusal = (physicalFile: string) => string | undefined

export function buildScriptTools(ctx: BrowserContext, scriptReadRefusal?: ScriptReadRefusal) {

const browser_run = tool(
  'browser_run',
  `Execute a pre-built JavaScript file in the current browser page context. The file must contain a single async arrow function: \`async (params) => { ... return result }\`. The tool reads the file from disk, injects it into the page, and returns the JSON result.

The page must already be navigated to the target URL (use browser_navigate first). Scripts run in the page's own JS context with full DOM and Web API access — same execution environment as browser_evaluate.

Use this for repeatable, tested browser automation scripts instead of writing inline code with browser_evaluate. Ideal for skills that package reusable browser automation logic.

Script file format:
  async (params) => {
    const items = document.querySelectorAll(params.selector)
    return Array.from(items).map(el => el.innerText)
  }

Allowed script locations:
  - Skill directories: .agents/skills/ or .claude/skills/ at or above the working directory, or in the home folder
  - Working directory: files within the current space's working directory

Examples:
  Run a scraping script:  { file: "/path/.claude/skills/search/scrape.js", params: { keyword: "coffee" } }
  Run with timeout:       { file: "./scripts/auto-fill.js", params: { user: "test" }, timeout: 30000 }
  Run without params:     { file: "/path/.claude/skills/comment/post.js" }`,
  {
    file: z.string().describe(
      'Absolute path to the .js file to execute. The file must contain a single async arrow function: `async (params) => { ... return result }`'
    ),
    params: z.record(z.unknown()).optional().describe(
      'Parameters object passed as the first argument to the script function'
    ),
    timeout: z.number().optional().describe(
      `Execution timeout in ms. Default: ${BROWSER_RUN_DEFAULT_TIMEOUT}. Max: ${BROWSER_RUN_MAX_TIMEOUT}.`
    ),
  },
  async (args) => {
    // 1. Validate active page
    if (!ctx.getActiveViewId()) {
      return textResult('No active browser page. Use browser_navigate first.', true)
    }

    // 2. Resolve and validate file path.
    //    Relative paths are resolved against ctx.workDir (the space's working
    //    directory, set at MCP server creation), matching the cwd that the
    //    Claude SDK session itself uses.  Absolute paths are used as-is.
    const baseDir = ctx.workDir ?? process.cwd()
    const requested = path.isAbsolute(args.file)
      ? path.normalize(args.file)
      : path.resolve(baseDir, args.file)
    if (!requested.endsWith('.js')) {
      return textResult(`Invalid file type: expected .js file, got "${path.extname(requested) || '(no extension)'}".`, true)
    }

    const pathDenied = () => {
      console.warn('[browser_run] Script refused outside the workspace and permitted skill directories')
      return textResult(`Path not allowed: "${requested}". Scripts must be within a .agents/skills/ or .claude/skills/ directory or the space working directory.`, true)
    }
    if (!isCanonicalWithin(requested, baseDir) && !isUnderSkillsDir(requested, baseDir, os.homedir())) return pathDenied()

    let scriptContent: string
    try {
      const physical = fs.realpathSync.native(relocatedSkillFile(requested) ?? requested)
      const target = canonicalPath(physical)
      const workspace = canonicalPath(baseDir)
      if (!isCanonicalWithin(target, workspace) && !isUnderSkillsDir(target, workspace, canonicalPath(os.homedir()))) return pathDenied()
      const refusal = scriptReadRefusal?.(physical)
      if (refusal) return textResult(refusal, true)
      scriptContent = fs.readFileSync(physical, 'utf-8').trim()
      // Strip trailing semicolons — the file is wrapped as (script)(args) by
      // evaluateScript, so a trailing `;` would produce `(...;)(args)` which
      // is a SyntaxError.  This is a common AI-generation mistake.
      scriptContent = scriptContent.replace(/;+\s*$/, '')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      console.warn('[browser_run] Could not read the requested script', { code })
      if (code === 'ENOENT' || code === 'ENOTDIR') return textResult(`File not found: "${requested}".`, true)
      return textResult(`Failed to read file: ${(error as Error).message}`, true)
    }

    if (!scriptContent) {
      return textResult(`File is empty: "${requested}".`, true)
    }

    // 4. Execute in browser page context
    const timeout = Math.min(
      Math.max(args.timeout ?? BROWSER_RUN_DEFAULT_TIMEOUT, 1000),
      BROWSER_RUN_MAX_TIMEOUT
    )
    console.log(`[browser_run] executing script, length=${scriptContent.length}, timeout=${timeout}ms`)

    try {
      const result = await withTimeout(
        ctx.evaluateScript(scriptContent, [args.params ?? {}], timeout),
        timeout,
        'browser_run'
      )
      console.log(`[browser_run] script completed, result type=${typeof result}`)
      const resultStr = typeof result === 'object'
        ? JSON.stringify(result, null, 2)
        : String(result)

      return textResult(`Script executed successfully.\n\`\`\`json\n${resultStr}\n\`\`\``)
    } catch (error) {
      return textResult(`Script execution failed: ${(error as Error).message}`, true)
    }
  }
)

return [
  browser_run
]

} // end buildScriptTools
