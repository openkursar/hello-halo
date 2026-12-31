import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../src/main/services/agent', async () => {
  const prompt = await import('../../../../src/main/services/agent/system-prompt')
  return { buildSystemPrompt: prompt.buildSystemPrompt, buildSystemPromptWithAIBrowser: prompt.buildSystemPromptWithAIBrowser }
})
vi.mock('../../../../src/main/services/tlon', () => ({
  getKBReferencesForApp: () => [{ id: 'kb-fixture', name: 'Support handbook', indexContent: 'handbook-document-marker' }],
}))
vi.mock('../../../../src/main/services/ai-browser', () => ({ AI_BROWSER_SYSTEM_PROMPT: 'browser-guide-marker' }))
vi.mock('../../../../src/main/services/api-ref', () => ({ HALO_API_USAGE_GUIDE: 'operate-halo-guide-marker' }))

import { buildDigitalHumanChatPrompt, type DigitalHumanChatPromptInput } from '../../../../src/main/apps/runtime/prompt/chat'
import { buildAppSystemPrompt, buildInitialMessage } from '../../../../src/main/apps/runtime/prompt'
import { inputProfile } from '../../../../src/main/services/agent/input-profile'
import { refreshUsageConfig } from '../../../../src/main/foundation/usage-config'
import { toEngineSystemPrompt, hostSystemPromptText } from '../../../../src/main/services/agent/system-prompt'
import { COLLABORATION_GUIDANCE as TEAM_TOOLSET_GUIDE } from '@hello-halo/agent-sdk/collaboration'
import type { TeamPromptContext } from '../../../../src/main/apps/runtime/team/team-prompt'

const spec = { type: 'automation' as const, name: 'Scout', system_prompt: 'Persona marker: support specialist with a calm voice.' }
const membership = { teamId: 'team-support', name: 'Support', role: 'Specialist', isLead: false, hostedElsewhere: false }
const im = { channel: 'wecom-bot', chatType: 'direct' as const, displayName: 'Owner', sessionId: 'bot:owner', senderIdentity: { id: 'owner-control', name: 'Owner' } }
const team: TeamPromptContext = {
  teamName: 'Support', goal: 'Resolve the customer question.\n## Full owner instructions\nPreserve every line.',
  collabMode: 'free', escalationRouting: 'lead', selfMemberName: 'Scout', selfRole: 'Specialist',
  selfDuty: 'Own-duty-marker: answer support requests.', selfIsLead: false, selfIsDisposable: false,
  roster: [
    { appId: 'app-scout', memberName: 'Scout', role: 'Specialist', duty: 'Own-duty-marker: answer support requests.', isLead: false, contactable: true },
    { appId: 'app-lead', memberName: 'Lead', role: 'Lead', duty: 'Lead-duty-marker', isLead: true, contactable: true },
  ],
  teamFolder: null, chatKey: null,
}
const base: DigitalHumanChatPromptInput = {
  appId: 'app-scout', appName: 'Scout', appSpec: spec as DigitalHumanChatPromptInput['appSpec'],
  memoryInstructions: '## Memory\nMemory-instructions-marker', userConfig: { region: 'config-region-marker' },
  workDir: '/tmp/prompt-workspace', standingTeams: [], includeAppId: true,
  usesAIBrowser: true, usesHaloApi: true, reportToUserAvailable: true,
}
const current = { teamId: membership.teamId, teamName: team.teamName, epochId: 'conversation-support', viaIm: false }

function ordered(prompt: string, markers: string[]): void {
  let previous = -1
  for (const marker of markers) {
    const index = prompt.indexOf(marker)
    expect(index, `missing or out of order: ${marker}`).toBeGreaterThan(previous)
    previous = index
  }
}

function once(prompt: string, marker: string): void {
  expect(prompt.split(marker), marker).toHaveLength(2)
}

const scenes = [
  { name: 'no-team native chat', input: { ...base, collaborationGuide: TEAM_TOOLSET_GUIDE } },
  { name: 'member own native chat', input: { ...base, standingTeams: [membership], collaborationGuide: TEAM_TOOLSET_GUIDE } },
  { name: 'member own IM chat', input: { ...base, standingTeams: [membership], imSession: im, ownerIds: ['owner-control'], collaborationGuide: TEAM_TOOLSET_GUIDE } },
  { name: 'standing-team member chat', input: { ...base, standingTeams: [membership], team: { context: team, conversation: current } } },
  { name: 'standing-team member IM chat', input: { ...base, standingTeams: [membership], imSession: im, ownerIds: ['owner-control'], team: { context: team, conversation: { ...current, viaIm: true } } } },
] satisfies Array<{ name: string; input: DigitalHumanChatPromptInput }>

describe('digital-human context composition', () => {
  it.each(scenes)('retains exact text and identifies memory and knowledge for $name', ({ input }) => {
    const plain = buildDigitalHumanChatPrompt(input)
    refreshUsageConfig({ inputProfile: true })
    try {
      const profile = inputProfile('halo')!
      const text = buildDigitalHumanChatPrompt({ ...input, profile })
      expect(text).toBe(plain)
      const segments = profile.result(text)!
      const pieces = segments.map(range => text.slice(range.start, range.end))
      expect(pieces.join('')).toBe(plain)
      expect(pieces[segments.findIndex(item => item.category === 'knowledge')]).toContain('handbook-document-marker')
      expect(pieces[segments.findIndex(item => item.category === 'memory')]).toContain('Memory-instructions-marker')
      expect(pieces[segments.findIndex(item => item.category === 'environment')]).toContain('config-region-marker')
      expect(JSON.stringify(segments)).not.toContain('marker')
    } finally { refreshUsageConfig() }
  })

  it.each(scenes)('retains shared content once and in order in $name', ({ input }) => {
    const prompt = buildDigitalHumanChatPrompt(input)
    for (const marker of ['# Halo\n', spec.system_prompt, 'Memory-instructions-marker', 'config-region-marker', 'handbook-document-marker']) once(prompt, marker)
    ordered(prompt, ['# Halo\n', '## App Instructions', '## Memory', '## User Configuration', '## Digital human and place'])
    for (const marker of ['browser-guide-marker', 'operate-halo-guide-marker']) once(prompt, marker)
    expect(prompt).not.toContain('## AI Terminal')
    expect(prompt).toContain('Your role, voice and duties come from App Instructions.')
    expect(prompt).not.toContain('Current identity')
    expect(prompt).not.toContain('Team Session Context')
    if (input.standingTeams?.length) ordered(prompt, ['## Digital human and place', '## Teams\n', '## Channel'])
    else {
      expect(prompt).not.toContain('## Teams\n')
      expect(prompt).not.toContain('You do not belong to a standing team.')
    }
    if (input.team) {
      ordered(prompt, ['## Teams\n', '## Team work', '## Team communication', '## Channel', '## Rules'])
      once(prompt, 'Own-duty-marker')
      expect(prompt).toContain('> ## Full owner instructions\n> Preserve every line.')
      expect(prompt).toContain('Lead-duty-marker')
      expect(prompt).not.toMatch(/^## Full owner instructions$/m)
    } else expect(prompt).not.toContain('## Team work')
    if (input.collaborationGuide) once(prompt, TEAM_TOOLSET_GUIDE)
  })

  it.each(scenes)('hands the identical Halo context to every engine in $name', ({ input }) => {
    const prompt = buildDigitalHumanChatPrompt(input)
    for (const engine of ['halo', 'anthropic', 'codex', 'dsh'] as const) {
      expect(hostSystemPromptText(toEngineSystemPrompt(prompt, engine))).toBe(prompt)
      expect(toEngineSystemPrompt(prompt, engine)).toEqual({ type: 'preset', preset: 'default', append: prompt })
    }
  })

  it('keeps withheld membership distinct from a verified empty list for an IM guest', () => {
    const prompt = buildDigitalHumanChatPrompt({ ...base, usesHaloApi: false, standingTeams: undefined, includeAppId: false,
      imSession: { ...im, senderIdentity: { id: 'guest-control', name: 'Guest' } }, ownerIds: ['owner-control'] })
    expect(prompt).toContain('This sender is a guest.')
    expect(prompt).toContain('## Digital human and place')
    for (const marker of ['app-scout', membership.teamId, '## Teams\n', 'operate-halo-guide-marker', 'You do not belong to a standing team']) expect(prompt).not.toContain(marker)
  })

  it('does not invent App Instructions or file delivery for unavailable capabilities', () => {
    const prompt = buildDigitalHumanChatPrompt({ ...base, appSpec: { ...spec, system_prompt: '' } as DigitalHumanChatPromptInput['appSpec'], imSession: im,
      usesAIBrowser: false, usesHaloApi: false })
    for (const marker of ['App Instructions', 'browser-guide-marker', 'terminal-guide-marker', 'operate-halo-guide-marker', 'send_file_to_chat']) expect(prompt).not.toContain(marker)
    expect(prompt).not.toContain('You are Halo,')
    expect(prompt).toContain('You run in Halo.')
    const available = buildDigitalHumanChatPrompt({ ...base, imSession: im, notifications: { channelsConfigured: false, notifyBotAvailable: false, fileSendAvailable: true } })
    expect(available).toContain('send_file_to_chat')
  })

  it('gives a temporary collaborator a work identity without permanent membership or memory', () => {
    const prompt = buildDigitalHumanChatPrompt({ ...base, memoryInstructions: '', standingTeams: undefined, usesHaloApi: false,
      team: { context: { ...team, temporaryCollaboration: true, selfIsDisposable: true }, conversation: { ...current, temporary: true } } })
    expect(prompt).toContain('## Collaborator and place')
    expect(prompt).toContain('a temporary collaborator in Halo')
    expect(prompt).toContain('## Team work')
    for (const marker of ['a digital human in Halo', '## Teams\n', 'Memory-instructions-marker', 'operate-halo-guide-marker']) expect(prompt).not.toContain(marker)
  })

  it.each(['lead', 'user'] as const)('only subtracts reporting instructions from a space collaborator prompt (%s routing)', escalationRouting => {
    const input = { ...base, memoryInstructions: '', standingTeams: undefined, usesHaloApi: false,
      team: { context: { ...team, escalationRouting, temporaryCollaboration: true, selfIsDisposable: true }, conversation: { ...current, temporary: true } } }
    const existing = buildDigitalHumanChatPrompt({ ...input, reportToUserAvailable: true })
    const withheld = buildDigitalHumanChatPrompt({ ...input, reportToUserAvailable: false })
    expect(withheld).toBe(existing.split('\n').filter(line =>
      line !== '- Only when you need a HUMAN decision, call' && !line.includes('report_to_user')
    ).join('\n'))
    expect(withheld).not.toContain('report_to_user')
    expect(withheld).not.toContain('Escalation preference')
    expect(withheld).toContain('Send teammate replies/results to the actual requester with `team_send(to, message)`')
    expect(withheld).toContain('No silent failure: send blockers or missing data to the requester with `team_send`')
  })

  it('separates task input from app configuration without changing the initial run message', () => {
    const options = { triggerContext: 'Event 🔔', appName: 'Scout', memorySnapshot: null, userConfig: base.userConfig }
    const original = buildInitialMessage(options)
    refreshUsageConfig({ inputProfile: true })
    try {
      const profile = inputProfile('halo')!
      const text = buildInitialMessage({ ...options, profile })
      expect(text).toBe(original)
      expect(profile.result(text)!.map(range => [range.category, text.slice(range.start, range.end)])).toEqual([
        ['automation', expect.stringContaining('Event 🔔')],
        ['environment', expect.stringContaining('config-region-marker')],
        ['automation', expect.stringContaining('## Instructions')],
      ])
    } finally { refreshUsageConfig() }
  })

  it('keeps scheduled work out of chat and standing-team context', () => {
    const options = { appId: base.appId, appSpec: spec as Parameters<typeof buildAppSystemPrompt>[0]['appSpec'],
      memoryInstructions: base.memoryInstructions, workDir: base.workDir, triggerContext: 'Scheduled fixture' }
    const prompt = buildAppSystemPrompt(options)
    refreshUsageConfig({ inputProfile: true })
    try {
      const profile = inputProfile('halo')!
      expect(buildAppSystemPrompt({ ...options, profile })).toBe(prompt)
      const ranges = profile.result(prompt)!
      expect(ranges.map(item => item.category)).toEqual(['system', 'knowledge', 'system', 'memory', 'system'])
      expect(prompt.slice(ranges[3].start, ranges[3].end)).toContain(base.memoryInstructions)
    } finally { refreshUsageConfig() }
    ordered(prompt, ['## App Instructions', '## Memory', '## Digital human and place', '## Automation Mode', '## Reporting'])
    expect(prompt).toContain('running a scheduled or triggered task')
    once(prompt, '## Digital human and place')
    for (const marker of ['## Teams\n', '## Channel', TEAM_TOOLSET_GUIDE, 'chatting with the person']) expect(prompt).not.toContain(marker)
  })
})
