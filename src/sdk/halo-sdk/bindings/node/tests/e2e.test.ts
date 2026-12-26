/**
 * Live OpenAI-compatible provider checks require SDK_TEST_API_KEY, SDK_TEST_API_URL
 * and SDK_TEST_MODEL. The loopback cases run without credentials.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createProvider, createSdkMcpServer, query, tool, unstable_v2_createSession, unstable_v2_resumeSession,
  type Options, type SDKMessage, type SDKSession, type ToolUseBlock,
} from '../index.js';
import { providerHttpFixture } from './llm/test-http.fixture.js';

const apiKey = process.env.SDK_TEST_API_KEY ?? '';
const baseUrl = (process.env.SDK_TEST_API_URL ?? '').replace(/\/chat\/completions\/?$/, '');
const model = process.env.SDK_TEST_MODEL ?? '';
const offline = !apiKey || !baseUrl || !model;
let cwd: string;

beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'sdk-e2e-')); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

function options(overrides: Partial<Options> = {}): Options {
  return {
    model, provider: createProvider({ type: 'openai-compat', apiKey, baseUrl, defaultModel: model }),
    cwd, env: { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
    settingSources: [], collaboration: false, persistSession: false, tools: [], maxTurns: 1,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<SDKMessage>) {
  const messages: SDKMessage[] = [];
  for await (const message of stream) messages.push(message);
  return messages;
}

function successfulResult(messages: SDKMessage[]) {
  const results = messages.filter(message => message.type === 'result');
  expect(results).toHaveLength(1);
  const [result] = results;
  expect(result).toMatchObject({
    subtype: 'success', is_error: false, session_id: expect.stringMatching(/\S/), uuid: expect.stringMatching(/\S/),
    result: expect.any(String), total_cost_usd: expect.any(Number), num_turns: expect.any(Number),
    modelUsage: expect.any(Object),
  });
  return result;
}

function assertInit(messages: SDKMessage[]) {
  const init = messages.find(message => message.type === 'system' && message.subtype === 'init');
  expect(init).toMatchObject({
    type: 'system', subtype: 'init', model, cwd, session_id: expect.stringMatching(/\S/), uuid: expect.stringMatching(/\S/),
    mcp_servers: expect.any(Array), slash_commands: expect.any(Array), skills: expect.any(Array),
  });
  expect(init).not.toHaveProperty('agents');
  if (init?.type !== 'system' || init.subtype !== 'init') throw new Error('Missing initialization');
  for (const command of init.slash_commands) expect(command).toBeTypeOf('string');
  return init;
}

function successfulTool(messages: SDKMessage[], name: string, after = -1) {
  const calls = new Map<string, ToolUseBlock>();
  for (const [index, message] of messages.entries()) {
    if (index <= after || (message.type !== 'assistant' && message.type !== 'user')) continue;
    for (const block of message.message.content) {
      if (message.type === 'assistant' && block.type === 'tool_use' && block.name === name) {
        expect(block.id).toMatch(/\S/);
        calls.set(block.id, block);
      }
      if (message.type !== 'user' || block.type !== 'tool_result') continue;
      const call = calls.get(block.tool_use_id);
      if (!call || block.is_error) continue;
      const text = typeof block.content === 'string' ? block.content
        : block.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      return { input: call.input, text, index };
    }
  }
  throw new Error(`No successful ${name} result paired with its call`);
}

async function run(prompt: string, overrides: Partial<Options> = {}) {
  const messages = await collect(query({ prompt, options: options(overrides) }));
  const result = successfulResult(messages);
  return { messages, result };
}

async function turn(session: SDKSession, input: string | Record<string, unknown>) {
  await session.send(input);
  const messages = await collect(session.stream());
  const result = successfulResult(messages);
  expect(result.session_id).toBe(session.sessionId);
  return { messages, result };
}

function rejectedProvider(url: string, selectedModel: string) {
  return createProvider({ type: 'openai-compat', apiKey: 'invalid-key', baseUrl: url, defaultModel: selectedModel });
}

async function authFailure(mode: 'query' | 'session', config: Options) {
  if (mode === 'query') return collect(query({ prompt: 'hi', options: config }));
  const session = await unstable_v2_createSession(config);
  try {
    await session.send('hi');
    return await collect(session.stream());
  } finally { await session[Symbol.asyncDispose](); }
}

function assertAuthFailure(messages: SDKMessage[]) {
  expect(messages.find(m => m.type === 'system' && m.subtype === 'init')).toBeDefined();
  expect(messages.filter(m => m.type === 'result')).toMatchObject([{
    is_error: true, subtype: 'error_during_execution', errors: [expect.stringMatching(/\S/)],
  }]);
  expect(messages.find(m => m.type === 'assistant')).toMatchObject({ error: 'authentication_failed' });
  expect(messages.some(m => m.type === 'system' && m.subtype === 'api_retry')).toBe(false);
}

describe('loopback provider contracts', () => {
  it('distinguishes the real file read from a failed call and a misleading final answer', async () => {
    const path = join(cwd, 'note.txt');
    await writeFile(path, 'only on disk');
    const requests: Array<{ messages: Array<{ role: string; tool_call_id?: string; content: string }> }> = [];
    const fixture = await providerHttpFixture((_url, options) => {
      requests.push(JSON.parse(String(options.body)));
      const first = requests.length === 1;
      const delta = first ? { role: 'assistant', tool_calls: [
        { index: 0, id: 'denied', type: 'function', function: { name: 'Write', arguments: JSON.stringify({ file_path: path, content: 'bad' }) } },
        { index: 1, id: 'read', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: path }) } },
      ] } : { role: 'assistant', content: 'I wrote the file.' };
      const events = [
        { id: `turn-${requests.length}`, model: 'fixture', choices: [{ index: 0, delta }] },
        { choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    try {
      const messages = await collect(query({ prompt: 'Read the note.', options: {
        model: 'fixture', cwd, env: { HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
        provider: createProvider({ type: 'openai-compat', apiKey: 'fixture', baseUrl: `${fixture.baseUrl}/v1`, defaultModel: 'fixture' }),
        tools: ['Read', 'Write'], maxTurns: 2, persistSession: false, collaboration: false, settingSources: [], includePartialMessages: true,
        canUseTool: async name => name === 'Read' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Read only.' },
      } }));
      expect(successfulResult(messages).result).toBe('I wrote the file.');
      expect(successfulTool(messages, 'Read').text).toContain('only on disk');
      expect(() => successfulTool(messages, 'Write')).toThrow('No successful Write result');
      expect(await readFile(path, 'utf8')).toBe('only on disk');
      expect(requests).toHaveLength(2);
      expect(requests[1].messages.filter(item => item.role === 'tool')).toMatchObject([
        { tool_call_id: 'denied', content: expect.stringContaining('Read only.') },
        { tool_call_id: 'read', content: expect.stringContaining('only on disk') },
      ]);
    } finally { await fixture.close(); }
  });

  it.each(['query', 'session'] as const)('reports a terminal 401 without retrying or throwing (%s)', async mode => {
    const calls: string[] = [];
    const fixture = await providerHttpFixture((_url, request) => {
      calls.push(new Headers(request.headers).get('authorization') ?? '');
      return Response.json({ error: { message: 'Fixture credential refused' } }, { status: 401 });
    });
    try {
      const messages = await authFailure(mode, {
        provider: rejectedProvider(`${fixture.baseUrl}/v1`, 'fixture'), model: 'fixture',
        cwd, env: { HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
        maxTurns: 1, persistSession: false, tools: [], collaboration: false, settingSources: [],
      });
      assertAuthFailure(messages);
      expect(calls).toEqual(['Bearer invalid-key']);
      expect(messages.find(m => m.type === 'result')?.result).toContain('Fixture credential refused');
    } finally { await fixture.close(); }
  });
});

describe.skipIf(offline)('live provider — public message contracts', () => {
  it('emits system:init, an assistant response and a terminal result in order', async () => {
    const { messages, result } = await run('Say "hello" and nothing else.');
    const init = assertInit(messages);
    expect(messages[0]).toBe(init);
    expect(messages.at(-1)).toBe(result);
    expect(result.session_id).toBe(init.session_id);
    expect(messages.some(m => m.type === 'assistant')).toBe(true);
    expect(result.result.trim()).not.toBe('');
  }, 60_000);

  it('emits valid assistant messages', async () => {
    const { messages } = await run('What is 1 + 1? Answer with just the number.');
    const replies = messages.filter(message => message.type === 'assistant');
    expect(replies.length).toBeGreaterThan(0);
    for (const reply of replies) {
      expect(reply).toMatchObject({ uuid: expect.any(String), message: { role: 'assistant', content: expect.any(Array) } });
      if (reply.message.usage !== undefined) {
        expect(reply.message.usage).toMatchObject({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
      }
    }
  }, 60_000);

  it('assigns a uuid to each emitted message', async () => {
    const { messages } = await run('hi');
    for (const message of messages) expect(message.uuid, message.type).toMatch(/\S/);
  }, 60_000);

  it('emits the public success subtype for a completed request', async () => {
    const { result } = await run('hi');
    expect(result.subtype).toBe('success');
    expect(result.num_turns).toBe(1);
  }, 60_000);

  it('returns the result of the custom date tool', async () => {
    let calls = 0;
    const { messages } = await run("What is today's date? Use the get_date tool.", {
      maxTurns: 5,
      customTools: [{ name: 'get_date', description: 'Get the current date.', inputSchema: { type: 'object', properties: {} },
        permissionLevel: 'readonly', async execute() { calls++; return { content: '2026-04-09', isError: false }; } }],
    });
    expect(calls).toBeGreaterThan(0);
    expect(successfulTool(messages, 'get_date').text).toBe('2026-04-09');
  }, 90_000);

  it('emits system:init for every stream', async () => {
    const session = await unstable_v2_createSession(options({ maxTurns: 2 }));
    try {
      for (const prompt of ['Say "turn1" and nothing else.', 'Now say "turn2" and nothing else.']) {
        const { messages } = await turn(session, prompt);
        expect(assertInit(messages).session_id).toBe(session.sessionId);
        expect(messages.filter(m => m.type === 'system' && m.subtype === 'init')).toHaveLength(1);
      }
    } finally { await session[Symbol.asyncDispose](); }
  }, 120_000);

  it('keeps session_id consistent across turns', async () => {
    const session = await unstable_v2_createSession(options({ maxTurns: 2 }));
    try {
      const first = await turn(session, 'Hi');
      const second = await turn(session, 'How are you?');
      expect(second.result.session_id).toBe(first.result.session_id);
      expect(second.result.uuid).not.toBe(first.result.uuid);
    } finally { await session[Symbol.asyncDispose](); }
  }, 120_000);

  it('interrupt wakes an idle stream without emitting another result', async () => {
    const session = await unstable_v2_createSession(options({ maxTurns: 2 }));
    try {
      await turn(session, 'Hi');
      const pending = session.stream().next();
      await session.interrupt();
      await expect(pending).resolves.toMatchObject({ done: true });
    } finally { await session[Symbol.asyncDispose](); }
  }, 60_000);

  it('accepts a message envelope with text blocks', async () => {
    const session = await unstable_v2_createSession(options());
    try {
      const { result } = await turn(session, {
        type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Say hello.' }] },
      });
      expect(result.result.trim()).not.toBe('');
    } finally { await session[Symbol.asyncDispose](); }
  }, 60_000);

  it('delivers text deltas in the public stream event envelope', async () => {
    const { messages } = await run('Write one sentence.', { includePartialMessages: true });
    const events = messages.filter(m => m.type === 'stream_event').map(m => m.event);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event.type).toBeTypeOf('string');
    expect(events).toContainEqual(expect.objectContaining({ type: 'content_block_delta',
      delta: expect.objectContaining({ type: 'text_delta', text: expect.any(String) }),
    }));
  }, 60_000);

  it('delivers message_start with the nested API message', async () => {
    const { messages } = await run('hi', { includePartialMessages: true });
    expect(messages.find(m => m.type === 'stream_event' && m.event.type === 'message_start')).toMatchObject({
      event: { message: { id: expect.stringMatching(/\S/), role: 'assistant', content: [] } },
    });
  }, 60_000);

  it.each(['query', 'session'] as const)('reports invalid API credentials without throwing (%s)', async mode => {
    const messages = await authFailure(mode, options({ provider: rejectedProvider(baseUrl, model) }));
    assertAuthFailure(messages);
  }, 30_000);
});

function fileOptions(path: string, tools: string[]): Partial<Options> {
  return {
    tools, maxTurns: 5,
    canUseTool: async (name, input) => tools.includes(name) && (input.file_path === path || input.file_path === basename(path))
      ? { behavior: 'allow', updatedInput: { file_path: path } }
      : { behavior: 'deny', message: 'Only the requested fixture file is available.' },
  };
}

function searchOptions(tool: 'Grep' | 'Glob', pattern: string): Partial<Options> {
  return {
    tools: [tool], maxTurns: 5,
    canUseTool: async (name, input) => name === tool && input.pattern === pattern
      && (input.path === undefined || input.path === '.' || input.path === cwd)
      ? { behavior: 'allow', updatedInput: { path: cwd } }
      : { behavior: 'deny', message: 'Use the requested pattern in the fixture directory.' },
  };
}

describe.skipIf(offline)('live provider — tool effects and history', () => {
  it('Read returns the actual file content and the model reports it', async () => {
    const file = join(cwd, 'hello.txt');
    const text = `Hello from e2e test! ${randomUUID()}`;
    await writeFile(file, text);
    const { messages, result } = await run(`Read the file at path "${file}" and tell me its content verbatim.`, fileOptions(file, ['Read']));
    expect(successfulTool(messages, 'Read').text).toContain(text);
    expect(result.result).toContain(text);
  }, 90_000);

  it('Write creates the requested file with exactly the requested bytes', async () => {
    const path = join(cwd, 'output.txt');
    const { messages } = await run(`Create a new file at "${path}" containing exactly the text: "sdk-write-test". Do not add a newline or other text.`,
      fileOptions(path, ['Write']));
    expect(successfulTool(messages, 'Write').input.content).toBe('sdk-write-test');
    expect(await readFile(path, 'utf8')).toBe('sdk-write-test');
  }, 120_000);

  it('Bash returns the output of the requested command', async () => {
    const command = 'echo "bash-e2e-ok"';
    const { messages } = await run(`Run the shell command: ${command} and return its output verbatim.`, {
      tools: ['Bash'], maxTurns: 5,
      canUseTool: async (name, input) => name === 'Bash' && input.command === command && !input.run_in_background
        ? { behavior: 'allow' } : { behavior: 'deny', message: 'Only the fixture echo command is allowed.' },
    });
    expect(successfulTool(messages, 'Bash').text).toContain('bash-e2e-ok');
  }, 90_000);

  it('Grep finds the matching file and excludes the decoy', async () => {
    await writeFile(join(cwd, 'alpha.txt'), 'grep-marker found here\nline two');
    await writeFile(join(cwd, 'beta.txt'), 'no match in this file');
    const { messages } = await run(`Use the Grep tool to search for the pattern "grep-marker" in "${cwd}" and tell me the name of the matching file.`,
      searchOptions('Grep', 'grep-marker'));
    const { text } = successfulTool(messages, 'Grep');
    expect(text).toContain('alpha.txt');
    expect(text).not.toContain('beta.txt');
  }, 90_000);

  it('Glob lists both files matching the requested pattern', async () => {
    await writeFile(join(cwd, 'gamma.sdk-e2e'), 'file for glob test');
    await writeFile(join(cwd, 'delta.sdk-e2e'), 'another glob file');
    const { messages } = await run(`Use Glob to find all files matching "*.sdk-e2e" in "${cwd}". List the file names.`,
      searchOptions('Glob', '*.sdk-e2e'));
    const { text } = successfulTool(messages, 'Glob');
    expect(text).toContain('gamma.sdk-e2e');
    expect(text).toContain('delta.sdk-e2e');
  }, 90_000);

  it('Edit replaces only the target text', async () => {
    const path = join(cwd, 'edit-target.txt');
    await writeFile(path, 'before\nPLACEHOLDER_TOKEN\nafter\n');
    const { messages } = await run(`Edit the file at "${path}". Use Edit with old_string="PLACEHOLDER_TOKEN" and new_string="REPLACED_VALUE".`,
      fileOptions(path, ['Read', 'Edit']));
    expect(successfulTool(messages, 'Edit').input).toMatchObject({ old_string: 'PLACEHOLDER_TOKEN', new_string: 'REPLACED_VALUE' });
    expect(await readFile(path, 'utf8')).toBe('before\nREPLACED_VALUE\nafter\n');
  }, 90_000);

  it('reads the current version before requesting the edit', async () => {
    const path = join(cwd, 'chain-target.txt');
    await writeFile(path, 'version=1');
    const { messages } = await run(`Read "${path}" first, then use Edit to replace "version=1" with "version=2".`,
      { ...fileOptions(path, ['Read', 'Edit']), maxTurns: 8 });
    const read = successfulTool(messages, 'Read');
    expect(read.text).toContain('version=1');
    expect(successfulTool(messages, 'Edit', read.index).input).toMatchObject({ old_string: 'version=1', new_string: 'version=2' });
    expect(await readFile(path, 'utf8')).toBe('version=2');
  }, 120_000);

  it('TodoWrite returns the requested task as pending', async () => {
    const item = { content: 'Buy milk', status: 'pending', activeForm: 'Buying milk' };
    const { messages } = await run(`Use TodoWrite to set exactly one item: ${JSON.stringify(item)}. Leave it pending and confirm.`, {
      maxTurns: 5, tools: ['TodoWrite'],
    });
    const todo = successfulTool(messages, 'TodoWrite');
    expect(todo.input.todos).toEqual([item]);
    expect(todo.text).toContain('[ ] Buy milk');
  }, 90_000);

  it('invokes the in-process MCP handler and delivers its result', async () => {
    const calls: unknown[] = [];
    const echo = tool('EchoMessage', 'Echo back the provided message verbatim.', {
      type: 'object', properties: { message: { type: 'string' } }, required: ['message'],
    }, async (args: Record<string, unknown>) => {
      calls.push(args.message);
      return { content: [{ type: 'text', text: `ECHO_RESULT:${args.message}` }] };
    });
    const { messages } = await run('Use EchoMessage with message "sdk-e2e-custom-tool". Then report what it returned.', {
      maxTurns: 5, mcpServers: { 'echo-server': createSdkMcpServer({ name: 'echo-server', version: '1.0.0', tools: [echo] }) },
    });
    expect(calls).toContain('sdk-e2e-custom-tool');
    expect(successfulTool(messages, 'mcp__echo-server__EchoMessage').text).toContain('ECHO_RESULT:sdk-e2e-custom-tool');
  }, 90_000);

  it('WebFetch retrieves the page and reports its title', async () => {
    const { messages, result } = await run('Use WebFetch to fetch https://example.com and tell me the page title.', {
      maxTurns: 5, tools: ['WebFetch'],
      canUseTool: async (_name, input) => /^https:\/\/example\.com\/?$/.test(String(input.url)) ? { behavior: 'allow' } : { behavior: 'deny' },
    });
    expect(successfulTool(messages, 'WebFetch').text).toMatch(/Example Domain/i);
    expect(result.result).toMatch(/Example Domain/i);
  }, 90_000);

  it('recalls a unique token from a flushed session without using tools', async () => {
    const token = `sdk-resume-${randomUUID()}`;
    const settings = { maxTurns: 3, persistSession: true, strictResume: true };
    const first = await unstable_v2_createSession(options(settings));
    try { await turn(first, `Remember this unique token for later: "${token}". Just acknowledge it.`); }
    finally { await first[Symbol.asyncDispose](); }
    const resumed = await unstable_v2_resumeSession(first.sessionId, options(settings));
    try {
      const { result } = await turn(resumed, 'What unique token did I ask you to remember earlier?');
      expect(result.session_id).toBe(first.sessionId);
      expect(result.result).toContain(token);
    } finally { await resumed[Symbol.asyncDispose](); }
  }, 180_000);

  it('loads and follows the local skill', async () => {
    const directory = join(cwd, '.claude', 'commands');
    await mkdir(directory, { recursive: true });
    const marker = `SKILL_OUTPUT_OK_${randomUUID()}`;
    await writeFile(join(directory, 'greet-sdk-e2e.md'), `Say exactly: ${marker}\n`);
    const { messages, result } = await run('Use Skill with skill="greet-sdk-e2e" to retrieve and follow its instructions.', {
      maxTurns: 5, tools: ['Skill'], settingSources: ['project'],
    });
    const skill = successfulTool(messages, 'Skill');
    expect(skill.input.skill).toBe('greet-sdk-e2e');
    expect(skill.text).toContain(marker);
    expect(result.result).toContain(marker);
  }, 90_000);
});
