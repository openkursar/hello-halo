/**
 * What the person opened in a reply's work stays where they left it, in a real
 * browser: a step they are reading is not folded away when the next step
 * arrives, a saved reply's work is read once however it is opened, and a
 * command a narrow window cut short is shown whole when opened.
 *
 * Run: node scripts/run-vitest.mjs run --config tests/unit/renderer/work-history.config.ts
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'esbuild'
import { resolve } from 'node:path'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'

const root = resolve(__dirname, '../../..')
let browser: Browser
let page: Page
let script: string
let css: string

/** Modules outside the work history, replaced by what the scenes need of them. */
const STUBS: Record<string, string> = {
  i18n: `export const useTranslation = () => ({ t: (key, values = {}) => key.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name] ?? '') }); export const getCurrentLanguage = () => 'en'; export default { t: key => key };`,
  'chat.store': `export const holdOpenThoughts = () => () => {};`,
  'team-collab': `export const readTeamProvenance = () => null;`,
  ArrivalCard: `export const ArrivalCard = () => null; export const TrailingArrivals = () => null;`,
  references: `export const useFileLinkOptions = () => ({ baseDir: '/repo' });`,
  'tool-result': `import { createElement } from 'react'; export const ToolResultViewer = ({ output }) => createElement('output', null, output);`,
  NestedToolTimeline: `export const NestedToolTimeline = () => null;`,
  MarkdownRenderer: `import { createElement } from 'react'; export const MarkdownRenderer = ({ content }) => createElement('p', null, content);`,
  TodoCard: `export const TodoCard = () => null;`,
  SkillNotice: `export const SkillNotice = () => null;`,
  ErrorContent: `import { createElement } from 'react'; export const ErrorContent = ({ content }) => createElement('p', null, content);`,
}
const STUBBED = new RegExp(`(^|/)(${Object.keys(STUBS).map(name => name.replace('.', '\\.')).join('|')})$`)

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ThoughtProcess } from './src/renderer/components/chat/ThoughtProcess';
      import { LazyCollapsedThoughtProcess } from './src/renderer/components/chat/CollapsedThoughtProcess';
      import { WorkViewMemory, WorkViewMemoryProvider } from './src/renderer/components/chat/work-history/view-memory';
      const at = n => new Date(Date.UTC(2026, 10, 19, 9, 0, n)).toISOString();
      const tool = (id, command, n) => ({ id, type: 'tool_use', toolName: 'Bash', toolInput: { command }, isReady: true, content: '', timestamp: at(n), toolResult: { output: 'output of ' + id, isError: false, timestamp: at(n) } });
      const say = (id, content, n) => ({ id, type: 'text', content, timestamp: at(n) });
      window.reads = 0;
      function Live() {
        const [steps, setSteps] = useState([say('s1', 'Checking the edges.', 1), tool('t1', 'npm run test:architecture', 2)]);
        window.addStep = () => setSteps(current => [...current, tool('t2', 'npm run test:handoff', 3)]);
        return <ThoughtProcess thoughts={steps} isThinking={true} />;
      }
      function LongLive() {
        const [memory] = useState(() => new WorkViewMemory());
        const read = index => ({ ...tool('t' + index, '', index), toolName: 'Read', toolInput: { file_path: 'record-' + index + '.md' } });
        const [steps, setSteps] = useState(() => Array.from({ length: window.readCount }, (_, index) => read(index + 1)));
        window.addStep = () => setSteps(current => [...current, read(current.length + 1)]);
        window.addReasoning = (id = 'r1', content = 'Live reasoning in the viewport') => setSteps(current => [...current, { id, type: 'thinking', content, isStreaming: true, timestamp: at(current.length + 1) }]);
        window.appendReasoning = text => setSteps(current => current.map(step => step.id === 'r1' ? { ...step, content: step.content + text } : step));
        window.finishReasoning = () => setSteps(current => [...current.map(step => step.id === 'r1' ? { ...step, isStreaming: false } : step), read(current.length + 1)]);
        return <WorkViewMemoryProvider memory={memory}><ThoughtProcess workKey="live" thoughts={steps} isThinking={true} /></WorkViewMemoryProvider>;
      }
      function LiveReasoning() {
        const [steps, setSteps] = useState([tool('t1', 'first', 1), tool('t2', 'second', 2), { id: 'r1', type: 'thinking', content: 'First reasoning', isStreaming: true, timestamp: at(3) }]);
        window.updateReasoning = () => setSteps(current => current.map(step => step.id === 'r1' ? { ...step, content: 'Updated reasoning' } : step));
        return <ThoughtProcess thoughts={steps} isThinking={true} />;
      }
      function Saved({ open, empty }) {
        const [memory] = useState(() => { const memory = new WorkViewMemory(); if (open) memory.view('reply-1').open = true; return memory; });
        const load = () => { window.reads++; return new Promise(done => setTimeout(() => done([say('s1', 'Checking the edges.', 1), tool('t1', 'npm test', 2), tool('t2', 'npm run lint', 3)]), 150)); };
        return <WorkViewMemoryProvider memory={memory}>
          <LazyCollapsedThoughtProcess messageId="reply-1" answer="Done." thoughtsSummary={empty ? { count: 1, types: { text: 1 }, duration: 2 } : { count: 3, types: { text: 1, tool_use: 2 }, duration: 2 }} onLoadThoughts={load} />
        </WorkViewMemoryProvider>;
      }
      function Narrow() {
        return <ThoughtProcess isThinking={false} thoughts={[say('s1', 'Checking.', 1), tool('t1', 'grep -rn "handOff" src/main/apps/runtime/x.ts', 2)]} />;
      }
      const scene = window.scene;
      createRoot(document.getElementById('root')).render(scene === 'reasoning' ? <LiveReasoning /> : scene === 'long-live' ? <LongLive /> : scene === 'live' ? <Live /> : scene === 'narrow' ? <Narrow /> : <Saved open={scene === 'reopen' || scene === 'empty-open'} empty={scene === 'empty-open'} />);
    `, resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'work-history-scenes', setup(builder) {
      builder.onResolve({ filter: STUBBED }, args => {
        const name = args.path.split('/').pop()!
        return STUBS[name] ? { path: name, namespace: 'stub' } : undefined
      })
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: STUBS[args.path], loader: 'jsx', resolveDir: root }))
    } }],
  })
  script = bundle.outputFiles[0].text
  css = (await postcss([tailwindcss({ config: resolve(root, 'tailwind.config.cjs'), content: [resolve(root, 'src/renderer/components/chat/**/*.tsx'), resolve(root, 'src/renderer/components/chat/process-line.ts')] })])
    .process('@tailwind base; @tailwind components; @tailwind utilities;', { from: undefined })).css
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
}, 60_000)

async function open(scene: string, width = 1100, readCount = 50) {
  page = await browser.newPage({ viewport: { width, height: 800 } })
  await page.setContent(`<div id="root" style="width:${Math.min(width, 720) - 40}px;margin:20px"></div>`)
  await page.addStyleTag({ content: css })
  await page.evaluate(values => { Object.assign(window, values) }, { scene, readCount })
  await page.addScriptTag({ content: script })
}
afterEach(async () => { await page?.close() })
afterAll(async () => { await browser?.close() })

describe('what the person opened stays open', () => {
  it('shows streaming reasoning in a group and respects folding it', async () => {
    await open('reasoning')
    await page.getByRole('button', { name: /Working/ }).click()
    const reasoning = page.getByRole('button', { name: /^Reasoning/ })
    await page.locator('p', { hasText: 'First reasoning' }).waitFor()
    await page.evaluate(() => (window as any).updateReasoning())
    await page.locator('p', { hasText: 'Updated reasoning' }).waitFor()
    await reasoning.click()
    expect(await page.locator('p', { hasText: 'Updated reasoning' }).count()).toBe(0)
    await page.evaluate(() => (window as any).updateReasoning())
    expect(await page.locator('p', { hasText: 'Updated reasoning' }).count()).toBe(0)
  })
  it('keeps a step they are reading in view when the next step joins it into a stretch', async () => {
    await open('live')
    await page.getByRole('button', { name: /^Executing / }).click()
    await page.getByRole('button', { name: /^Command · npm run test:architecture/ }).click()
    await page.getByText('output of t1').waitFor()
    await page.evaluate(() => (window as any).addStep())
    const stretch = page.getByRole('button', { name: /^Ran 2 commands/ })
    await stretch.waitFor()
    expect(await stretch.getAttribute('aria-expanded')).toBe('true')
    expect(await page.getByText('output of t1').isVisible()).toBe(true)
    // Folding the stretch is still the person's choice.
    await stretch.click()
    expect(await page.getByText('output of t1').count()).toBe(0)
  })

  it('does not move or evict a result as a tool is appended to a full group', async () => {
    await open('long-live')
    await page.getByRole('button', { name: /^Reading / }).click()
    await page.getByRole('button', { name: 'Read 50 files' }).click()
    const list = page.getByRole('group', { name: 'Read 50 files' })
    await list.getByRole('button', { name: 'Read · record-1.md', exact: true }).click()
    const output = list.getByText('output of t1', { exact: true })
    await output.waitFor()
    const top = await output.evaluate(el => el.getBoundingClientRect().top)
    await page.evaluate(() => (window as any).addStep())
    const updated = page.getByRole('group', { name: 'Read 51 files' })
    await updated.getByRole('button', { name: 'Back to latest' }).waitFor({ state: 'attached' })
    expect(await updated.getByText('output of t1', { exact: true }).evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(top, 0)
    await updated.getByRole('button', { name: 'Back to latest' }).click()
    await updated.getByRole('button', { name: 'Read · record-51.md', exact: true }).waitFor()
    expect(await updated.getByRole('button', { name: /^Read · record-/ }).count()).toBe(50)
    expect(await updated.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
  })

  it('reads a saved reply’s work once when it is opened', async () => {
    await open('saved')
    await page.getByRole('button', { name: /^Work process/ }).click()
    await page.getByRole('button', { name: /^Ran 2 commands/ }).waitFor()
    expect(await page.evaluate(() => (window as any).reads)).toBe(1)
  })

  it.each([10, 20, 49, 50, 65].flatMap(count => [1280, 390].map(width => ({ count, width }))))(
    'follows the last reasoning line after $count reads at $width px until the reader scrolls away',
    async ({ count, width }) => {
      await open('long-live', width, count)
      await page.getByRole('button', { name: /^Reading / }).click()
      await page.getByRole('button', { name: `Read ${count} files` }).click()
      await page.evaluate(() => (window as any).addReasoning())
      const list = page.getByRole('group')
      const paragraph = list.locator('p', { hasText: 'Live reasoning' })
      const lastLineVisible = () => paragraph.evaluate(el => {
        const viewport = el.closest('[role="group"]')!.getBoundingClientRect()
        const text = document.createRange()
        text.selectNodeContents(el)
        const lines = text.getClientRects()
        const last = lines[lines.length - 1]
        return last.top >= viewport.top && last.bottom <= viewport.bottom
      })
      const append = async (marker: string) => {
        await page.evaluate(value => (window as any).appendReasoning(value), '\nMore detail'.repeat(24) + '\n' + marker)
        await paragraph.filter({ hasText: marker }).waitFor()
      }
      expect(await lastLineVisible()).toBe(true)
      await append('First update')
      expect(await lastLineVisible()).toBe(true)
      await list.evaluate(el => { el.scrollTop = 30; el.dispatchEvent(new Event('scroll')) })
      await append('While reading above')
      expect(await list.evaluate(el => el.scrollTop)).toBe(30)
      expect(await lastLineVisible()).toBe(false)
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')) })
      await append('Following again')
      expect(await lastLineVisible()).toBe(true)
      const row = list.getByRole('button', { name: /^Reasoning/ })
      await row.click()
      await page.evaluate(() => (window as any).appendReasoning(' More'))
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      expect(await row.getAttribute('aria-expanded')).toBe('false')
      expect(await paragraph.count()).toBe(0)
    }
  )

  it('follows new reasoning at the bottom without moving someone reading earlier steps', async () => {
    await open('long-live')
    await page.getByRole('button', { name: /^Reading / }).click()
    await page.getByRole('button', { name: 'Read 50 files' }).click()
    const list = page.getByRole('group', { name: /Read \d+ files/ })
    await page.evaluate(() => (window as any).addReasoning())
    const reasoning = list.locator('p', { hasText: 'Live reasoning in the viewport' })
    await reasoning.waitFor()
    const visible = async () => reasoning.evaluate(el => {
      const parent = el.closest('[role="group"]')!.getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      return rect.top < parent.bottom && rect.bottom > parent.top
    })
    expect(await visible()).toBe(true)
    await page.evaluate(() => (window as any).finishReasoning())
    await page.getByRole('button', { name: 'Read 51 files' }).waitFor()
    expect(await visible()).toBe(true)
    await list.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')) })
    await page.evaluate(() => (window as any).addStep())
    expect(await list.evaluate(el => el.scrollTop)).toBe(0)
  })

  it('opens the next off-page reasoning independently of the folded previous step', async () => {
    await open('long-live')
    await page.getByRole('button', { name: /^Reading / }).click()
    await page.getByRole('button', { name: 'Read 50 files' }).click()
    const list = page.getByRole('group')
    await page.evaluate(() => (window as any).addReasoning('r1', 'First step'))
    const first = list.getByRole('button', { name: /^Reasoning.*First step/ })
    await first.click()
    expect(await first.getAttribute('aria-expanded')).toBe('false')
    await page.evaluate(() => (window as any).finishReasoning())
    await page.getByRole('button', { name: 'Read 51 files' }).waitFor()
    await page.evaluate(() => (window as any).addReasoning('r2', 'Second step'))
    const second = list.getByRole('button', { name: /^Reasoning.*Second step/ })
    expect(await second.getAttribute('aria-expanded')).toBe('true')
    await list.getByRole('button', { name: 'Back to latest' }).click()
    expect(await first.getAttribute('aria-expanded')).toBe('false')
    expect(await second.getAttribute('aria-expanded')).toBe('true')
  })

  it('does not read work for an answer-only reply even when its view was open', async () => {
    await open('empty-open')
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => (window as any).reads)).toBe(0)
    expect(await page.getByRole('button', { name: /^Work process/ }).count()).toBe(0)
  })

  it('reads work left open once, as soon as it is drawn again', async () => {
    await open('reopen')
    await page.getByRole('button', { name: /^Ran 2 commands/ }).waitFor()
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => (window as any).reads)).toBe(1)
  })

  it('shows a command whole when a narrow window cut its line short', async () => {
    await open('narrow', 390)
    await page.getByRole('button', { name: /^Work process/ }).click()
    await page.getByRole('button', { name: /^Command · grep/ }).click()
    await page.locator('pre', { hasText: 'grep -rn "handOff" src/main/apps/runtime/x.ts' }).waitFor()
  })
})
