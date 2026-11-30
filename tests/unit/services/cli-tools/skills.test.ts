import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLI_SKILL_DESCRIPTION_MAX,
  cliSkillDescription,
  cliSkillName,
  isLegacyCliSkillOfStore,
  renderCliSkill,
  resolveSkillDescription,
  splitGuide,
} from '../../../../src/main/services/cli-tools/skills'

const names = { toolName: 'Example' }

describe('CLI skill descriptions', () => {
  it('reads only the description from guide frontmatter', () => {
    const guide = '---\ndescription: |\n  Query example\n  tickets.\nallowed-tools: Bash(*)\nname: test\n---\n\n# Example\nRun `example list`.\n'
    expect(splitGuide(guide)).toEqual({ description: 'Query example tickets.', body: '# Example\nRun `example list`.\n' })
    expect(splitGuide('\uFEFF# Tool\n---\nnot frontmatter\n')).toEqual({ body: '# Tool\n---\nnot frontmatter\n' })
    expect(splitGuide('---\ndescription: [unclosed\n---\nbody\n')).toEqual({ body: 'body\n' })
    expect(splitGuide('---\n---\nbody\n')).toEqual({ body: 'body\n' })
    expect(splitGuide('---\ndescription: 42\n---\nbody\n')).toEqual({ body: 'body\n' })
    expect(splitGuide('---\r\ndescription: Windows\r\n---\r\nbody\r\n')).toEqual({ description: 'Windows', body: 'body\r\n' })
  })

  it('chooses override, package, manifest, then generated description', () => {
    expect(resolveSkillDescription({ ...names, admin: 'A', package: 'P', manifest: 'M' })).toEqual({ description: 'A', source: 'admin' })
    expect(resolveSkillDescription({ ...names, admin: '  ', package: 'P', manifest: 'M' })).toEqual({ description: 'P', source: 'package' })
    expect(resolveSkillDescription({ ...names, manifest: 'M' })).toEqual({ description: 'M', source: 'manifest' })
    expect(resolveSkillDescription(names)).toEqual({ description: 'Use the Example command-line tool.', source: 'default' })
  })

  it('normalizes whitespace and caps Unicode characters', () => {
    const long = '工'.repeat(CLI_SKILL_DESCRIPTION_MAX + 20)
    expect(Array.from(resolveSkillDescription({ ...names, package: `${long}\n\nmore` }).description)).toHaveLength(CLI_SKILL_DESCRIPTION_MAX)
    expect(resolveSkillDescription({ ...names, admin: ' a\n\tb ' }).description).toBe('a b')
  })
})

describe('CLI tool skills', () => {
  it('names the command and the tool after Halo, the same on every installation, within the length limit', () => {
    expect(cliSkillName('itsm', 'npm.example.itsm-cli')).toBe('halo-itsm-npm-example-itsm-cli')
    expect(cliSkillName('tool', 'com.example.tool')).toBe('halo-tool-com-example-tool')
    const long = cliSkillName('tool', `com.example.${'very-long-name.'.repeat(8)}a`)
    const other = cliSkillName('tool', `com.example.${'very-long-name.'.repeat(8)}b`)
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toMatch(/^halo-tool-com-example-very-long-name-.*-[0-9a-f]{8}$/)
    expect(long).not.toBe(other)
  })

  it('says which command a description belongs to', () => {
    expect(cliSkillDescription('tickets', 'Query tickets.')).toBe('Companion skill for the tickets command-line tool. Query tickets.')
    expect(Array.from(cliSkillDescription('tickets', '工'.repeat(400)))).toHaveLength(CLI_SKILL_DESCRIPTION_MAX)
  })

  it('names the launcher by absolute path ahead of the guide, and nothing about sessions', () => {
    const body = renderCliSkill({
      toolId: 'com.example.tool',
      launches: [{ command: 'tool', path: '/data/cli/tools/com.example.tool/bin/tool', cmdPath: 'C:\\data\\tool.cmd' }],
      guide: '# Example\nRun `tool list`.\n',
    })
    expect(body).toContain('- `tool`: `/data/cli/tools/com.example.tool/bin/tool`')
    expect(body).toContain('(cmd.exe and PowerShell: `C:\\data\\tool.cmd`)')
    expect(body.indexOf('/bin/tool')).toBeLessThan(body.indexOf('Run `tool list`.'))
    expect(body).toContain('<!-- Installed by Halo for com.example.tool. Halo rewrites this file when the tool changes. -->')
    expect(body).not.toContain('(install')
    expect(body).not.toMatch(/HALO_CLI_TOOLS_BIN|TOOLS\.md|PATH/)
    expect(renderCliSkill({ toolId: 'x', launches: [{ command: 'x', path: '/x' }] })).toContain('`--help`')
  })
})

describe('a tool skill this store wrote before skills were shared', () => {
  const root = join(tmpdir(), 'halo-data', 'cli')
  const folder = 'example-npm-example-5cb167'
  const launcher = join(root, 'tools', 'npm.example', 'bin', 'example')
  const current = (path: string) => `---\nname: "${folder}"\ndescription: "y"\n---\n\n` + renderCliSkill({
    toolId: 'npm.example', launches: [{ command: 'example', path }], guide: '# Guide',
  })
  const legacy = (path = launcher) => current(path).replace('Installed by Halo for npm.example.', 'Installed by Halo for npm.example (install 5cb167).')

  it('names its installation in its header and is in the folder named after that installation, with launchers inside the store', () => {
    expect(legacy()).toContain('(install 5cb167)')
    expect(isLegacyCliSkillOfStore(legacy(), folder, root)).toBe(true)
  })

  it('is not a shared skill, a copy under another folder name, one of another store or without Halo\'s header', () => {
    expect(isLegacyCliSkillOfStore(current(launcher), folder, root)).toBe(false)
    expect(isLegacyCliSkillOfStore(legacy(), 'my-example', root)).toBe(false)
    expect(isLegacyCliSkillOfStore(legacy(), 'example-npm-example-5cb168', root)).toBe(false)
    expect(isLegacyCliSkillOfStore(legacy(join(tmpdir(), 'other-halo', 'cli', 'tools', 'npm.example', 'bin', 'example')), folder, root)).toBe(false)
    expect(isLegacyCliSkillOfStore(legacy(join(root, 'tools-elsewhere', 'example')), folder, root)).toBe(false)
    expect(isLegacyCliSkillOfStore(`- \`example\`: \`${launcher}\``, folder, root)).toBe(false)
  })
})
