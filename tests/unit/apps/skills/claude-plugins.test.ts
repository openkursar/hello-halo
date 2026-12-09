import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClaudePluginSnapshot } from '../../../../src/main/apps/skills/claude-plugins'
import { scanClaudePluginSkills } from '../../../../src/main/services/skills'

let home: string
let settings: string
let registry: string
let root: string
let snapshots: ReturnType<typeof createClaudePluginSnapshot>

async function write(path: string, text: string | object) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof text === 'string' ? text : JSON.stringify(text))
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'plugin-discovery-test-')))
  settings = join(home, '.claude', 'settings.json')
  registry = join(home, '.claude', 'plugins', 'installed_plugins.json')
  root = join(dirname(registry), 'marketplaces', 'fixture-market', 'plugins', 'fixture')
  snapshots = createClaudePluginSnapshot(() => home, () => home)
  await write(settings, { enabledPlugins: { 'fixture@fixture-market': true } })
  await write(registry, { version: 2, plugins: { 'fixture@fixture-market': [{ scope: 'user', installPath: root }] } })
  await write(join(root, '.claude-plugin', 'plugin.json'), { name: 'fixture' })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('recovering Claude Code plugin instructions', () => {
  it('uses only supported instructions, never the plugin path, and preserves the old instruction address', async () => {
    const nested = join(root, 'skills', 'category', 'review', 'SKILL.md')
    const command = join(root, 'commands', 'report.md')
    const original = '---\nname: display\ndescription: report\nhooks: {}\n---\n    text $ARGUMENTS\n'
    await write(nested, '---\nname: review\n---\nReview instructions.')
    await write(command, original)
    await write(join(root, 'commands', 'dynamic.md'), 'Goodbye !`echo ignored`')
    await write(join(root, 'commands', 'file-reference.md'), 'Read ${CLAUDE_PLUGIN_ROOT}/file.md')
    await write(join(root, 'commands', 'restricted.md'), '---\ndisable-model-invocation: true\n---\nDo not expose this as a tool.')
    await write(join(root, 'commands', 'nested', 'not-flat.md'), 'Not a supported command.')
    await write(join(root, 'agents', 'agent.md'), 'Not a skill.')
    expect(snapshots.get()).toBeUndefined()
    const pending = snapshots.refresh()
    expect(snapshots.refresh()).toBe(pending)
    expect(await pending).toMatchObject({ partial: true })
    expect(snapshots.get()?.candidates).toHaveLength(2)
    const selected = snapshots.get()!.candidates.find(candidate => candidate.copy.name === 'fixture:report')!
    expect(selected.copy).toMatchObject({ editable: false, scope: 'global', claudePlugin: { plugin: 'fixture', marketplace: 'fixture-market' } })
    expect(selected.filePath.startsWith(root)).toBe(false)
    expect(await readFile(selected.filePath, 'utf8')).toBe('    text $ARGUMENTS\n')
    expect(await readFile(command, 'utf8')).toBe(original)
    await write(command, 'Updated report instructions')
    await snapshots.refresh()
    const updated = snapshots.get()!.candidates.find(candidate => candidate.copy.name === 'fixture:report')!
    expect(updated.filePath).not.toBe(selected.filePath)
    expect(await readFile(updated.filePath, 'utf8')).toBe('Updated report instructions')
    expect(await readFile(selected.filePath, 'utf8')).toBe('    text $ARGUMENTS\n')
    await write(settings, { enabledPlugins: { 'fixture@fixture-market': false } })
    expect(await snapshots.refresh()).toEqual({ candidates: [], partial: false })
    expect(await readFile(selected.filePath, 'utf8')).toBe('    text $ARGUMENTS\n')
  })

  it('does not follow a link, unregistered marketplace folder or project-only install', async () => {
    const sibling = join(dirname(root), 'unregistered')
    await write(join(sibling, '.claude-plugin', 'plugin.json'), { name: 'unregistered' })
    await write(join(sibling, 'commands', 'secret.md'), 'not selected')
    await write(settings, { enabledPlugins: { 'fixture@fixture-market': true, 'unregistered@fixture-market': true, 'project@fixture-market': true } })
    await write(registry, { version: 2, plugins: {
      'fixture@fixture-market': [{ scope: 'user', installPath: root }],
      'project@fixture-market': [{ scope: 'project', installPath: sibling }],
    } })
    await write(join(root, 'commands', 'safe.md'), 'safe instruction')
    if (process.platform !== 'win32') await symlink(join(sibling, 'commands', 'secret.md'), join(root, 'commands', 'link.md'))
    const result = await scanClaudePluginSkills(home)
    expect(result.skills.map(item => item.name)).toEqual(['fixture:safe'])
    expect(result.partial).toBe(process.platform !== 'win32')
  })

})
