import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createNativeSkillPolicy } from '../../../../src/main/services/agent/cc/skill-policy'
import { CcSession } from '../../../../src/main/services/agent/cc/session'
import * as skills from '../../../../src/main/services/skills'

const directories: string[] = []
const sessions: CcSession[] = []
afterEach(async () => {
  for (const session of sessions.splice(0)) { session.close(); await session.flush() }
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'halo-cc-skill-policy-'))
  directories.push(cwd)
  const policy = createNativeSkillPolicy({ cwd, settingSources: ['project'] })
  const source = (file: string, fork = false) => {
    const path = join(cwd, '.claude', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `---\ndescription: Fixture workflow\n${fork ? 'context: fork\n' : ''}---\nFixture instructions.\n`)
  }
  return { cwd, policy, source }
}

function createCatalogSession(cwd: string, commands: Array<{ name: string; aliases?: string[] }>, plugins: object[] = []) {
  const entry = join(cwd, 'runtime.cjs')
  writeFileSync(entry, `
const readline = require('node:readline');
const commands = ${JSON.stringify(commands)};
const write = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands, agents: ['native'] } } });
  } else if (frame.type === 'user') {
    write({ type: 'system', subtype: 'init', session_id: 'catalog-session', agents: ['native'], plugins: ${JSON.stringify(plugins)},
      ...(commands.length ? { slash_commands: [...commands.map(command => command.name), 'spend'], skills: commands.slice(1).map(command => command.name) } : {}) });
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
    write({ type: 'result', subtype: 'success', session_id: 'catalog-session', result: 'done' });
  }
});
`)
  const session = new CcSession({ cwd, settingSources: ['project'], env: process.env }, {
    command: process.execPath, argsPrefix: [entry], env: { ELECTRON_RUN_AS_NODE: '1', CLAUDE_CONFIG_DIR: join(cwd, '.claude') }, path: entry, kind: 'javascript', version: '2.1.89',
  })
  sessions.push(session)
  return session
}

describe('CC native skill policy', () => {
  it.each(['/Users/example/project review it', '/Volumes/data/project', '/tmp', '/tmp is full', '/etc/hosts', '//comment', '/'])('leaves ordinary path text %j alone', text => {
    const { policy } = fixture()
    expect(() => policy.checkInput(text)).not.toThrow()
    expect(() => policy.checkInput({ message: { content: [{ type: 'text', text }] } })).not.toThrow()
  })

  it('keeps later command queries in sync with the process after it reports its plugin directory', async () => {
    const { cwd, source } = fixture()
    const config = join(cwd, '.claude')
    const path = join(config, 'plugins/marketplaces/store/sample')
    source('plugins/marketplaces/store/sample/skills/brief/SKILL.md')
    mkdirSync(join(path, '.claude-plugin'))
    writeFileSync(join(path, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'sample' }))
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sample@store': true } }))
    const commands = [{ name: 'cost' }, { name: 'sample:brief' }]
    const session = createCatalogSession(cwd, commands, [{ name: 'sample', source: 'sample@store', path }])
    expect(await session.query.supportedCommands()).toEqual(commands.slice(0, 1))
    await expect(session.send('/sample:brief notes')).rejects.toThrow('regular message')
    await session.send('start')
    for await (const frame of session.stream()) {
      if (frame.subtype === 'init') expect(frame).toMatchObject({ slash_commands: ['cost', 'sample:brief'], skills: ['sample:brief'] })
    }
    expect(await session.query.supportedCommands()).toEqual(commands)
    await expect(session.send('/sample:brief notes')).resolves.toBeUndefined()
  })

  it('uses the loaded plugin version for menus, slash input and Skill calls, then rechecks the selected source', async () => {
    const { cwd, source } = fixture()
    const config = join(cwd, '.claude')
    const policy = createNativeSkillPolicy({ env: { CLAUDE_CONFIG_DIR: config } })
    const name = 'sample:brief'
    const call = () => policy.hook.hooks[0]({ tool_input: { skill: name } })
    const direct = () => policy.checkInput(`/${name} notes`)
    const plugin = (version: string, fork: boolean) => {
      const root = `plugins/cache/store/sample/${version}`
      source(`${root}/skills/brief/SKILL.md`, fork)
      const path = join(config, root)
      mkdirSync(join(path, '.claude-plugin'))
      writeFileSync(join(path, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'sample' }))
      return { name: 'sample', source: 'sample@store', path }
    }
    const first = plugin('1', false)
    const next = plugin('2', true)
    const settings = (enabled: boolean) => writeFileSync(join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sample@store': enabled } }))
    settings(true)
    source('skills/brief/SKILL.md')
    policy.setCommands([{ name }])
    expect(policy.filterCommands([name])).toEqual([])
    expect(direct).toThrow('regular message')
    source('skills/brief/SKILL.md', true)
    const init = (plugins: typeof first[]) => policy.filterInit({ plugins, slash_commands: [name], skills: [name] })
    init([first])
    expect(policy.filterCommands([name])).toEqual([name])
    expect(direct).not.toThrow()
    expect(await call()).toEqual({})
    source('commands/sample/report.md')
    const frame = { plugins: [first], slash_commands: [name, 'sample:report'], skills: [name] }
    policy.filterInit(frame)
    expect(frame.slash_commands).toEqual([name, 'sample:report'])
    expect(() => policy.checkInput('/sample:report')).not.toThrow()
    expect(await policy.hook.hooks[0]({ tool_input: { skill: 'sample:report' } })).toEqual({})
    const restricted = createNativeSkillPolicy({ env: { CLAUDE_CONFIG_DIR: config }, omitClaudePluginSkills: true })
    restricted.filterInit(frame)
    expect(frame.slash_commands).toEqual(['sample:report'])
    expect(() => restricted.checkInput('/sample:report')).not.toThrow()
    expect(() => restricted.checkInput('/sample:brief')).toThrow()
    settings(false)
    expect(() => policy.checkInput('/sample:report')).not.toThrow()
    expect(await policy.hook.hooks[0]({ tool_input: { skill: 'sample:report' } })).toEqual({})
    expect(direct).toThrow('could not be verified')
    init([first])
    expect(policy.filterCommands([name])).toEqual([])
    expect(await call()).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny')
    settings(true)
    init([next])
    expect(policy.filterCommands([name])).toEqual([])
    expect(direct).toThrow('native fork')
    init([first, { ...next, source: 'sample@other' }])
    expect(direct).toThrow()
    init([first])
    source('plugins/cache/store/sample/1/commands/brief.md')
    expect(direct).toThrow('More than one source')
    expect(await call()).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny')
  })

  it('checks plugin execution fields as YAML keys, not words in descriptions or instructions', () => {
    const { cwd, source } = fixture()
    const path = join(cwd, '.claude/sample')
    source('sample/skills/brief/SKILL.md')
    mkdirSync(join(path, '.claude-plugin'))
    writeFileSync(join(path, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'sample' }))
    const policy = createNativeSkillPolicy({ cwd, settingSources: [], plugins: [{ type: 'local', path }] })
    const direct = () => policy.checkInput('/sample:brief')
    const header = (fields: string) => writeFileSync(join(path, 'skills/brief/SKILL.md'), `---\n${fields}\n---\nInstructions\nagent: label`)
    for (const fields of ['"hooks": {}', '{agent: example}', 'context: []']) {
      header(fields)
      expect(direct).toThrow('could not be verified')
    }
    header('description: |\n  agent: example')
    expect(direct).not.toThrow()
  })

  it('distinguishes unexplained warm-up duplicates from two inspectable ordinary commands', async () => {
    const { cwd, source } = fixture()
    const config = join(cwd, 'user')
    const name = 'sample:brief'
    const commands = [{ name }, { name }]
    source('commands/sample/brief.md')
    const options = { cwd, env: { CLAUDE_CONFIG_DIR: config }, additionalDirectories: [cwd] }
    const ambiguous = createNativeSkillPolicy(options)
    ambiguous.setCommands(commands)
    expect(ambiguous.filterCommands(commands)).toEqual([])
    expect(() => ambiguous.checkInput('/sample:brief')).toThrow('name conflict')
    expect(await ambiguous.hook.hooks[0]({ tool_input: { skill: name } })).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny')

    mkdirSync(join(config, 'commands/sample'), { recursive: true })
    writeFileSync(join(config, 'commands/sample/brief.md'), 'Ordinary user command')
    const ordinary = createNativeSkillPolicy(options)
    ordinary.setCommands(commands)
    expect(ordinary.filterCommands(commands)).toEqual(commands)
    expect(() => ordinary.checkInput('/sample:brief')).not.toThrow()
    expect(await ordinary.hook.hooks[0]({ tool_input: { skill: name } })).toEqual({})
  })

  it('accepts nested command namespaces through direct input and the Skill hook', async () => {
    const { policy, source } = fixture()
    source('commands/frontend/test.md')
    expect(() => policy.checkInput('/frontend:test inspect')).not.toThrow()
    expect(await policy.hook.hooks[0]({ tool_input: { skill: 'frontend:test' } })).toEqual({})
  })

  it('checks the nested source even when an inline leaf namesake exists', async () => {
    const { policy, source } = fixture()
    source('commands/test.md')
    source('commands/frontend/test.md', true)
    expect(() => policy.checkInput('/frontend:test')).toThrow('native fork')
    expect(await policy.hook.hooks[0]({ tool_input: { skill: 'frontend:test' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it.each(['../test', '..:test', 'frontend:..:test', ':test', 'frontend::test'])('refuses unsafe skill identity %j', async skill => {
    const { policy, source } = fixture()
    source('commands/test.md')
    expect(await policy.hook.hooks[0]({ tool_input: { skill } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('does not let a root-directory name hide an installed fork skill', () => {
    const { policy, source } = fixture()
    source('skills/tmp/SKILL.md', true)
    expect(() => policy.checkInput('/tmp')).toThrow('native fork')
  })

  it('keeps unknown commands, native agents and fork skills refused', async () => {
    const { policy, source } = fixture()
    source('skills/forked/SKILL.md', true)
    source('skills/inline/SKILL.md')
    expect(() => policy.checkInput('/unknown')).toThrow('no inspectable source')
    expect(() => policy.checkInput('/agents')).toThrow('Native agent management')
    expect(() => policy.checkInput('/forked')).toThrow('native fork')
    expect(() => policy.checkInput('  /forked')).toThrow('native fork')
    expect(() => policy.checkInput('/inline')).not.toThrow()
    expect(await policy.hook.hooks[0]({ tool_input: { skill: 'forked' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('filters both catalog shapes using execution policy rather than a builtin-name blacklist', () => {
    const { policy, source } = fixture()
    source('skills/inline/SKILL.md')
    source('skills/forked/SKILL.md', true)
    source('commands/frontend/test.md')
    source('skills/tmp/SKILL.md', true)
    source('skills/model/SKILL.md', true)
    const commands = [
      { name: 'cost', aliases: ['spend'] }, { name: 'inline' }, { name: 'frontend:test' },
      ...['agents', 'forked', 'tmp', 'model', 'security-review', 'code-review', 'simplify'].map(name => ({ name })),
    ]
    policy.setCommands(commands)
    expect(policy.filterCommands(commands)).toEqual(commands.slice(0, 3))
    expect(policy.filterCommands([...commands.map(command => command.name), 'spend']))
      .toEqual(['cost', 'inline', 'frontend:test', 'spend'])
    for (const command of commands.slice(3)) expect(() => policy.checkInput(`/${command.name}`)).toThrow()
    expect(() => policy.checkInput('/spend')).not.toThrow()
    source('commands/security-review.md')
    source('skills/simplify/SKILL.md')
    expect(policy.filterCommands(['security-review', 'simplify'])).toEqual(['security-review', 'simplify'])
    expect(() => policy.checkInput('/security-review')).not.toThrow()
    expect(() => policy.checkInput('/simplify')).not.toThrow()
  })

  it('preserves only executable aliases without trusting an unknown command catalog', () => {
    const { policy, source } = fixture()
    source('skills/inline/SKILL.md')
    source('commands/shortcut.md')
    const commands = [{ name: 'inline', aliases: ['shortcut', 'uninspectable'] }, { name: 'unknown', aliases: ['untrusted'] }]
    policy.setCommands(commands)
    expect(policy.filterCommands(commands)).toEqual([{ name: 'inline', aliases: ['shortcut'] }])
    expect(commands[0].aliases).toEqual(['shortcut', 'uninspectable'])
    expect(() => policy.checkInput('/shortcut')).not.toThrow()
    expect(() => policy.checkInput('/untrusted')).toThrow('no inspectable source')
  })

  it('hides invalid and uninspectable sources with the same refusal as direct execution', () => {
    const { cwd, policy, source } = fixture()
    source('skills/broken/SKILL.md')
    writeFileSync(join(cwd, '.claude/skills/broken/SKILL.md'), '---\ncontext: [\n---\nBroken header.\n')
    mkdirSync(join(cwd, '.claude/skills/unreadable/SKILL.md'), { recursive: true })
    expect(policy.filterCommands(['broken', 'unreadable'])).toEqual([])
    expect(() => policy.checkInput('/broken')).toThrow('header cannot be verified')
    expect(() => policy.checkInput('/unreadable')).toThrow('source could not be inspected')
  })

  it('filters an unchanged catalog once and reuses the answer on later turns', () => {
    const { policy, source } = fixture()
    source('skills/inline/SKILL.md')
    source('skills/forked/SKILL.md', true)
    const metadata = vi.spyOn(skills, 'readSkillMetadata')
    const commands = ['cost', 'inline', 'forked']
    expect(policy.filterCommands(commands)).toEqual(['cost', 'inline'])
    const reads = metadata.mock.calls.length
    expect(reads).toBeGreaterThan(0)
    expect(policy.filterCommands(commands)).toEqual(['cost', 'inline'])
    expect(metadata).toHaveBeenCalledTimes(reads)
    // A changed catalog is a new question and is re-evaluated.
    expect(policy.filterCommands([...commands, 'unknown'])).toEqual(['cost', 'inline'])
    expect(metadata.mock.calls.length).toBeGreaterThan(reads)
  })

  it('re-evaluates a cached catalog after session commands change', () => {
    const { policy } = fixture()
    expect(policy.filterCommands(['spend'])).toEqual([])
    policy.setCommands([{ name: 'cost', aliases: ['spend'] }])
    expect(policy.filterCommands(['spend'])).toEqual(['spend'])
  })

  it('does no metadata reads for ordinary messages or unrelated protocol frames', async () => {
    const { policy, cwd } = fixture()
    const metadata = vi.spyOn(skills, 'readSkillMetadata')
    const session = createCatalogSession(cwd, [])
    await session.ready()
    metadata.mockClear()
    policy.checkInput('ordinary text')
    await session.send('start')
    for await (const frame of session.stream()) expect(frame).toBeDefined()
    expect(metadata).not.toHaveBeenCalled()
  })

  it('filters warm-up supportedCommands and both init catalogs before downstream consumers see them', async () => {
    const { cwd, source } = fixture()
    source('skills/inline/SKILL.md')
    source('skills/forked/SKILL.md', true)
    source('commands/frontend/test.md')
    const commands = [
      { name: 'cost', aliases: ['spend'] }, { name: 'inline' }, { name: 'frontend:test' },
      ...['agents', 'forked', 'unknown', 'security-review', 'code-review', 'simplify'].map(name => ({ name })),
    ]
    const session = createCatalogSession(cwd, commands)
    await session.ready()
    expect(await session.query.supportedCommands()).toEqual(commands.slice(0, 3))
    expect(await session.query.initializationResult()).not.toHaveProperty('agents')
    await session.send('/spend')
    const frames = []
    for await (const frame of session.stream()) frames.push(frame)
    expect(frames[0]).toMatchObject({ slash_commands: ['cost', 'inline', 'frontend:test', 'spend'], skills: ['inline', 'frontend:test'] })
    expect(frames[0]).not.toHaveProperty('agents')
    await expect(session.send('/unknown')).rejects.toThrow('no inspectable source')
    await expect(session.send('/forked')).rejects.toThrow('native fork')
    await expect(session.send('/agents')).rejects.toThrow('Native agent management')
  })

  it('only trusts aliases of supported session commands', () => {
    const { policy } = fixture()
    policy.setCommands([{ name: 'cost', aliases: ['spend'] }, { name: 'unknown', aliases: ['shortcut'] }])
    expect(() => policy.checkInput('/cost')).not.toThrow()
    expect(() => policy.checkInput('/spend')).not.toThrow()
    expect(() => policy.checkInput('/shortcut')).toThrow('no inspectable source')
  })
})
