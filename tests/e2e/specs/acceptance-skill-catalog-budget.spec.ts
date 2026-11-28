import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test as base, expect } from '@playwright/test'
import type { ContentBlock, LlmProvider, Options, ProviderRequest, SDKMessage, StreamEvent } from '@hello-halo/agent-sdk'

type Sdk = typeof import('@hello-halo/agent-sdk')
const test = base.extend<{ sdk: Sdk; profile: string }>({
  sdk: async ({}, use) => { await use(await import('@hello-halo/agent-sdk')) },
  profile: async ({}, use) => {
    const profile = await mkdtemp(join(tmpdir(), 'halo-skill-catalog-acceptance-'))
    try { await use(profile) } finally { await rm(profile, { recursive: true, force: true }) }
  },
})
test.setTimeout(30000)

const binding = (caseId: string, variant: Record<string, string>) => ({
  annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'integration', mode: 'scripted', variant }) },
})

// About 9,600 characters each: one fits the smallest catalog whole, two do not.
const description = (name: string) => `${name} guidance: ${'Prepare the workbook, check every sheet and report the totals. '.repeat(150).trim()}`
const skills = ['ledger-review', 'payroll-review']

function scripted(replies: ContentBlock[][]) {
  const requests: ProviderRequest[] = []
  const provider: LlmProvider = {
    id: 'local-skill-catalog-script', name: 'Local skill catalog script',
    capabilities: () => ({ streaming: true, toolCalling: true, thinking: false, imageInput: false, pdfInput: false,
      audioInput: false, videoInput: false, caching: false, systemPromptStyle: 'top_level' }),
    createMessage: async request => ({ id: randomUUID(), model: request.model, content: [{ type: 'text', text: 'Summary.' }],
      stopReason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } }),
    async *createMessageStream(request): AsyncGenerator<StreamEvent> {
      const content = replies[requests.length] ?? [{ type: 'text', text: 'Done.' }]
      requests.push(structuredClone({ ...request, providerOptions: undefined }))
      yield { type: 'message_start', id: randomUUID(), model: request.model, usage: { input_tokens: 0, output_tokens: 0 } }
      for (const [index, block] of content.entries()) {
        yield { type: 'content_block_start', index, content_block: block.type === 'tool_use' ? { ...block, input: {} } : block }
        if (block.type === 'tool_use') yield { type: 'input_json_delta', index, partialJson: JSON.stringify(block.input) }
        yield { type: 'content_block_stop', index }
      }
      yield { type: 'message_delta', stopReason: content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn' }
      yield { type: 'message_stop' }
    },
  }
  return { provider, requests }
}

/** Everything the model could read in a request: instructions, messages and tool results. */
function readable(request: ProviderRequest): string {
  const parts: string[] = [typeof request.systemPrompt === 'string' ? request.systemPrompt : JSON.stringify(request.systemPrompt)]
  for (const message of request.messages) {
    if (typeof message.content === 'string') { parts.push(message.content); continue }
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
      else if (block.type === 'tool_result') parts.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content))
    }
  }
  return parts.join('\n')
}

for (const window of ['small', 'large'] as const) {
  test(`a long skill description in a ${window} context window is shown whole or listed by name and still readable`,
    binding('capabilities.skill-runtime.catalog-budget', { window }), async ({ sdk, profile }, info) => {
      for (const name of skills) {
        await mkdir(join(profile, '.claude', 'skills', name), { recursive: true })
        await writeFile(join(profile, '.claude', 'skills', name, 'SKILL.md'), `---\ndescription: "${description(name)}"\n---\nInstructions for ${name}.\n`, 'utf8')
      }
      const [first, second] = skills
      const script = scripted(window === 'small'
        ? [[{ type: 'tool_use', id: 'read-description', name: 'Skill', input: { skill: 'list', args: second } }], [{ type: 'text', text: 'Done.' }]]
        : [[{ type: 'text', text: 'Done.' }]])
      const options: Options = {
        model: 'skill-catalog-fixture', provider: script.provider, cwd: profile, settingSources: ['project'],
        env: { HOME: profile, USERPROFILE: profile, CLAUDE_CONFIG_DIR: join(profile, 'sdk-state') },
        systemPrompt: 'Use the available skills when they fit the request.', thinking: { type: 'disabled' },
        maxOutputTokens: 1024, contextWindow: window === 'small' ? 32_000 : 1_000_000, maxTurns: 4,
        permissionMode: 'bypassPermissions',
      }
      const events: SDKMessage[] = []
      for await (const event of sdk.query({ prompt: 'Which skill reviews the payroll workbook?', options })) {
        events.push(event)
        if (event.type === 'result') break
      }
      expect(events.at(-1)).toMatchObject({ type: 'result', is_error: false })

      const catalog = readable(script.requests[0])
      for (const name of skills) expect(catalog).toContain(name)
      expect(catalog).toContain(description(first))
      if (window === 'large') {
        expect(catalog).toContain(description(second))
        expect(script.requests).toHaveLength(1)
      } else {
        // Left out whole rather than cut: no prefix of it beyond its opening words reaches the catalog.
        expect(catalog).not.toContain(description(second).slice(0, 200))
        expect(script.requests).toHaveLength(2)
        const listed = script.requests[1].messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(block => block.type === 'tool_result' && block.tool_use_id === 'read-description')
        expect(listed?.type).toBe('tool_result')
        const text = listed?.type === 'tool_result' ? (typeof listed.content === 'string' ? listed.content : JSON.stringify(listed.content)) : ''
        expect(listed?.type === 'tool_result' && listed.is_error).toBeFalsy()
        expect(text).toContain(description(second))
      }
      await info.attach('skill-catalog', { body: JSON.stringify({ window, requests: script.requests.length,
        firstWhole: catalog.includes(description(first)), secondWhole: catalog.includes(description(second)) }), contentType: 'application/json' })
    })
}
