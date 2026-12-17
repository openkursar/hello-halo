import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicProvider, createSession, OpenAiCompatProvider, queryLoop } from '../../index.js';
import type { SDKBackgroundTask, SDKMessage } from '../../index.js';
import { createWorkerRuntime } from '../../worker/index.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { QueryConfig } from '../../types/config.js';
import { providerHttpFixture } from './test-http.fixture.js';

const close: Array<() => Promise<void>> = [];
afterEach(async () => { for (const release of close.splice(0)) await release(); });

function config(options: Partial<QueryConfig> = {}): QueryConfig {
  return {
    model: 'fixture', maxTokens: 64, contextWindow: 200_000, maxTurns: 5, cwd: '/tmp', env: {},
    permissionMode: 'bypassPermissions', systemPrompt: 'Answer.', thinking: { type: 'disabled' },
    abortSignal: new AbortController().signal, ...options,
  } as QueryConfig;
}

function sse(...events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function anthropic(stop = 'end_turn', usage: object = { output_tokens: 3 }, identity: object = { id: 'reported-id' }): Response {
  return sse(
    { type: 'message_start', message: { ...identity, model: 'reported-model', usage: { input_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'answer' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop }, usage },
    { type: 'message_stop' },
  );
}

function openai(usage: object = { prompt_tokens: 0, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } }): Response {
  return sse(
    { id: 'reported-id', model: 'reported-model', choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
    { choices: [], usage },
  );
}

async function run(provider: AnthropicProvider | OpenAiCompatProvider, options: Partial<QueryConfig>): Promise<SDKMessage[]> {
  const frames: SDKMessage[] = [];
  for await (const frame of queryLoop(config(options), provider, [], 'hi')) frames.push(frame);
  return frames;
}

function toolTurn(...calls: Array<{ id: string; name: string; input: object }>): Response {
  return sse(
    { type: 'message_start', message: { id: 'tool-fixture', model: 'reported-model' } },
    ...calls.flatMap((call, index) => [
      { type: 'content_block_start', index, content_block: { type: 'tool_use', ...call } },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  );
}

function attempts(frames: SDKMessage[]) {
  return frames.filter(frame => frame.type === 'system' && frame.subtype === 'request_attempt');
}

describe.each(['anthropic', 'openai'] as const)('%s usage events', kind => {
  const provider = (baseUrl: string) => kind === 'anthropic'
    ? new AnthropicProvider({ apiKey: 'fixture', baseUrl })
    : new OpenAiCompatProvider({ id: 'fixture', name: 'Fixture', apiKey: 'fixture', baseUrl });

  it('counts actual sends, retains missing versus zero and never adds headers by default', async () => {
    const requests: Headers[] = [];
    const fixture = await providerHttpFixture((_url, options) => {
      requests.push(new Headers(options.headers));
      if (requests.length === 1) return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { 'retry-after': '1' } });
      return kind === 'anthropic' ? anthropic() : openai();
    });
    close.push(() => fixture.close());
    const correlation = { sessionKey: 'fixture-session', trustedOrigin: fixture.baseUrl };
    const frames = await run(provider(fixture.baseUrl), { usageEvents: true, usageCorrelation: correlation });
    const recorded = attempts(frames);
    expect(recorded).toHaveLength(2);
    const requestId = recorded[0].request_id;
    expect(requestId).toMatch(/^rq_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(recorded).toMatchObject([
      { v: 1, request_id: requestId, attempt: 1, purpose: 'main', outcome: 'failed', http_status: 503, retry_reason: null, usage_raw: {} },
      { v: 1, request_id: requestId, attempt: 2, purpose: 'main', outcome: 'succeeded', http_status: 200, retry_reason: 'server_error', retry_layer: 'transport', response_model: 'reported-model', provider_request_id: 'reported-id' },
    ]);
    expect(recorded[1].usage_raw).toEqual(kind === 'anthropic' ? { input: 0, output: 3 } : { input: 0, output: 3, reasoning: 2 });
    expect(recorded[1].usage_inclusive_input).toBe(kind === 'openai');
    expect(frames.find(frame => frame.type === 'system' && frame.subtype === 'api_retry')).toMatchObject({ request_id: requestId, retry_layer: 'transport', attempt: 1 });
    expect(requests.map(headers => headers.get('x-halo-usage-request'))).toEqual([`${requestId};1`, `${requestId};2`]);
    expect(requests.map(headers => headers.get('x-halo-usage-session'))).toEqual(['fixture-session', 'fixture-session']);

    expect(attempts(await run(provider(fixture.baseUrl), { usageCorrelation: correlation }))).toEqual([]);
    expect(attempts(await run(provider(fixture.baseUrl), { usageEvents: true }))).toHaveLength(1);
    expect(attempts(await run(provider(fixture.baseUrl), { usageEvents: true, usageCorrelation: { ...correlation, trustedOrigin: 'http://127.0.0.1:1' } }))).toHaveLength(1);
    for (const headers of requests.slice(2)) {
      expect(headers.has('x-halo-usage-request')).toBe(false);
      expect(headers.has('x-halo-usage-session')).toBe(false);
    }
  }, 10_000);

  it('does not forward correlation through redirects', async () => {
    let redirected = 0;
    const other = await providerHttpFixture(() => { redirected++; return kind === 'anthropic' ? anthropic() : openai(); });
    close.push(() => other.close());
    const router = await providerHttpFixture(() => new Response(null, { status: 307, headers: { location: `${other.baseUrl}/redirected` } }));
    close.push(() => router.close());
    const frames = await run(provider(router.baseUrl), { usageEvents: true, usageCorrelation: { sessionKey: 'fixture', trustedOrigin: router.baseUrl } });
    expect(redirected).toBe(0);
    expect(attempts(frames)).toMatchObject([{ outcome: 'failed', http_status: 307 }]);
  });
});

it.each([
  { name: 'Anthropic cache fields', usage: { prompt_tokens: 3, cache_read_input_tokens: 12, cache_creation_input_tokens: 5, prompt_cache_hit_tokens: 2 }, raw: { input: 3, cache_read: 12, cache_creation: 5 }, inclusive: false },
  { name: 'reported zero over a cache alias', usage: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 12, cache_creation_input_tokens: 0 }, raw: { input: 0, cache_read: 0, cache_creation: 0 }, inclusive: true },
  { name: 'legacy cache hits without a prompt count', usage: { prompt_cache_hit_tokens: 12 }, raw: { cache_read: 12 }, inclusive: true },
])('retains direct OpenAI usage for $name', async ({ usage, raw, inclusive }) => {
  const fixture = await providerHttpFixture(() => openai(usage));
  close.push(() => fixture.close());
  const provider = new OpenAiCompatProvider({ id: 'fixture', name: 'Fixture', apiKey: 'fixture', baseUrl: fixture.baseUrl });
  const recorded = attempts(await run(provider, { usageEvents: true }));
  expect(recorded).toHaveLength(1);
  expect(recorded[0].outcome).toBe('succeeded');
  expect(recorded[0].usage_raw).toEqual(raw);
  expect(recorded[0].usage_inclusive_input).toBe(inclusive);
});

it('distinguishes a reported provider placeholder from a missing ID without exposing it', async () => {
  const replies = [
    () => anthropic('end_turn', { output_tokens: 3 }, {}),
    () => anthropic('end_turn', { output_tokens: 3 }, { id: 'req_1234567890' }),
    () => { const response = anthropic(); response.headers.set('request-id', 'unknown'); return response; },
  ];
  const fixture = await providerHttpFixture(() => replies.shift()!());
  close.push(() => fixture.close());
  const provider = new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl });
  const recorded = [];
  for (let index = 0; index < 3; index++) recorded.push(...attempts(await run(provider, { usageEvents: true })));
  expect(recorded.map(frame => [frame.provider_request_id, frame.provider_request_id_placeholder])).toEqual([
    [null, undefined], [null, true], ['reported-id', true],
  ]);
  expect(JSON.stringify(recorded)).not.toContain('req_1234567890');
});

it('allocates a separate request for max-token continuation', async () => {
  let calls = 0;
  const fixture = await providerHttpFixture(() => anthropic(calls++ === 0 ? 'max_tokens' : 'end_turn'));
  close.push(() => fixture.close());
  const recorded = attempts(await run(new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), { usageEvents: true }));
  expect(recorded.map(frame => [frame.purpose, frame.attempt])).toEqual([['main', 1], ['max_tokens_continuation', 1]]);
  expect(new Set(recorded.map(frame => frame.request_id)).size).toBe(2);
});

it('uses one monotonic sequence across an in-stream retry and loop-level empty-tool recovery', async () => {
  let calls = 0;
  const fixture = await providerHttpFixture(() => {
    calls++;
    if (calls === 1) return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { 'retry-after': '1' } });
    if (calls === 2) return toolTurn();
    return anthropic();
  });
  close.push(() => fixture.close());
  const recorded = attempts(await run(new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), { usageEvents: true }));
  expect(calls).toBe(3);
  expect(recorded.map(frame => [frame.request_id, frame.attempt, frame.retry_reason, frame.retry_layer])).toEqual([
    [recorded[0].request_id, 1, null, null],
    [recorded[0].request_id, 2, 'server_error', 'transport'],
    [recorded[0].request_id, 3, 'empty_response', 'loop'],
  ]);
}, 10_000);

it('keeps reported usage on a broken stream before a non-streaming fallback', async () => {
  const modes: boolean[] = [];
  const fixture = await providerHttpFixture((_url, request) => {
    const body = JSON.parse(String(request.body));
    modes.push(body.stream);
    return body.stream
      ? sse({ type: 'message_start', message: { id: 'partial', usage: { input_tokens: 7 } } })
      : Response.json({ id: 'final', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Recovered.' }], usage: { output_tokens: 6 } });
  });
  close.push(() => fixture.close());
  const recorded = attempts(await run(new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), { usageEvents: true }));
  expect(modes).toEqual([true, false]);
  expect(recorded).toMatchObject([
    { request_id: recorded[0].request_id, attempt: 1, outcome: 'failed', usage_raw: { input: 7 } },
    { request_id: recorded[0].request_id, attempt: 2, outcome: 'succeeded', retry_reason: 'non_streaming_fallback', usage_raw: { output: 6 } },
  ]);
  expect(recorded[1].usage_raw).toEqual({ output: 6 });
}, 10_000);

it('cancels after a retry notice without creating a receipt for an unsent attempt', async () => {
  let calls = 0;
  const fixture = await providerHttpFixture(() => {
    calls++;
    return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { 'retry-after': '3' } });
  });
  close.push(() => fixture.close());
  const cancel = new AbortController();
  const provider = new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl });
  const frames: SDKMessage[] = [];
  for await (const frame of queryLoop(config({ usageEvents: true, abortSignal: cancel.signal }), provider, [], 'hi')) {
    frames.push(frame);
    if (frame.type === 'system' && frame.subtype === 'api_retry') cancel.abort();
  }
  expect(calls).toBe(1);
  expect(attempts(frames)).toMatchObject([{ attempt: 1, outcome: 'failed' }]);
});

it.skipIf(process.platform === 'win32').each(['native', 'worker'] as const)('settles real Bash tasks while %s session is idle and links TaskOutput', async runtime => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-task-usage-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const released = join(cwd, 'release');
  const releaseCommand = `while [ ! -e '${released}' ]; do sleep 0.01; done; printf fixture`;
  let next = toolTurn(
    { id: 'task-ok', name: 'Bash', input: { command: releaseCommand, run_in_background: true } },
    { id: 'task-exit', name: 'Bash', input: { command: 'exit 7', run_in_background: true } },
    { id: 'task-timeout', name: 'Bash', input: { command: 'sleep 30', timeout: 30, run_in_background: true } },
    { id: 'task-stop', name: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
    { id: 'task-close', name: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
  );
  const fixture = await providerHttpFixture(() => { const response = next; next = anthropic(); return response; });
  close.push(() => fixture.close());
  const terminal: SDKBackgroundTask[] = [];
  const options = { model: 'fixture', cwd, env: { HOME: cwd, CLAUDE_CONFIG_DIR: cwd }, settingSources: [] as const,
    persistSession: false, tools: ['Bash', 'TaskOutput'], permissionMode: 'bypassPermissions' as const,
    allowDangerouslySkipPermissions: true, systemPrompt: 'Fixture.', usageEvents: true,
    turnEndChecks: { openWork: false, completion: false }, onBackgroundTask: (frame: SDKBackgroundTask) => { terminal.push(frame); } };
  const provider = { type: 'anthropic' as const, apiKey: 'k', baseUrl: fixture.baseUrl };
  const pool = runtime === 'worker' ? createWorkerRuntime({ maxWorkers: 1, workerUrl: new URL('../../../../dist/worker/entry.js', import.meta.url) }) : undefined;
  if (pool) close.unshift(() => pool.close());
  const session = pool ? await pool.createSession({ ...options, settingSources: [], providerConfig: provider })
    : await createSession({ ...options, settingSources: [], provider: new AnthropicProvider(provider) });
  close.unshift(async () => { session.close(); await session.flush(); });
  const turn = async () => {
    await session.send('Run the fixture.');
    const frames: SDKMessage[] = [];
    for await (const frame of session.stream()) frames.push(frame);
    expect(frames.find(frame => frame.type === 'result')).toMatchObject({ is_error: false });
    expect(frames.some(frame => frame.type === 'system' && frame.subtype === 'background_task')).toBe(false);
    return frames.filter(frame => frame.type === 'system' && frame.subtype === 'tool_outcome');
  };
  const launches = await turn();
  expect(launches).toHaveLength(5);
  expect(launches.every(frame => frame.outcome === 'succeeded' && frame.background_task_id)).toBe(true);
  const ids = new Map(launches.map(frame => [frame.tool_use_id, frame.background_task_id!]));
  await session.query.stopTask(ids.get('task-stop')!);
  await writeFile(released, '');
  for (let tries = 0; tries < 250 && terminal.length < 4; tries++) await delay(10);
  expect(terminal.map(frame => frame.tool_use_id).sort()).toEqual(['task-exit', 'task-ok', 'task-stop', 'task-timeout']);
  const check = (id: string, outcome: SDKBackgroundTask['outcome'], reason: SDKBackgroundTask['stop_reason'], exit: number | null) => {
    const frame = terminal.find(frame => frame.tool_use_id === id);
    expect(frame).toMatchObject({ v: 1, type: 'system', subtype: 'background_task', background_task_id: ids.get(id),
      outcome, stop_reason: reason, exit_code: exit, timed_out: reason === 'timeout' });
    expect(frame!.ended_at).toBeGreaterThanOrEqual(frame!.started_at);
    expect(Object.keys(frame!)).not.toContain('command');
  };
  check('task-ok', 'succeeded', 'exited', 0);
  check('task-exit', 'failed', 'exited', 7);
  check('task-timeout', 'failed', 'timeout', null);
  check('task-stop', 'cancelled', 'stopped', null);
  next = toolTurn(
    { id: 'task-read', name: 'TaskOutput', input: { task_id: ids.get('task-ok'), block: true } },
    { id: 'task-missing', name: 'TaskOutput', input: { task_id: 'not-owned', block: false } },
  );
  expect(await turn()).toMatchObject([
    { tool_use_id: 'task-read', outcome: 'succeeded', background_task_id: ids.get('task-ok') },
    { tool_use_id: 'task-missing', outcome: 'failed', background_task_id: null },
  ]);
  session.close();
  await session.flush();
  expect(terminal).toHaveLength(5);
  check('task-close', 'cancelled', 'stopped', null);
}, 10_000);

it('retains known skill scope when approval is denied and does not read its body', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-skill-usage-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  let requests = 0;
  const fixture = await providerHttpFixture(() => requests++ === 0
    ? toolTurn({ id: 'refused', name: 'Skill', input: { skill: 'FIXTURE' } }) : anthropic());
  close.push(() => fixture.close());
  const session = await createSession({
    model: 'fixture', provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), cwd,
    settingSources: [], persistSession: false, tools: ['Skill'], systemPrompt: 'Fixture.', usageEvents: true,
    canUseTool: async () => ({ behavior: 'deny', decisionClassification: 'user_reject' }),
    skillCatalog: [{ name: 'fixture', description: 'Fixture skill', source: { kind: 'file', path: join(cwd, 'missing.md'), scope: 'space' } }],
  });
  close.unshift(async () => { session.close(); await session.flush(); });
  await session.send('Try the skill.');
  const frames: SDKMessage[] = [];
  for await (const frame of session.stream()) frames.push(frame);
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype === 'tool_outcome')).toMatchObject([
    { tool_use_id: 'refused', outcome: 'rejected', reject_stage: 'permission', decision_source: 'user', wait_ms: expect.any(Number), started_at: null },
  ]);
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype === 'skill_load')).toMatchObject([
    { tool_use_id: 'refused', name: 'fixture', outcome: 'denied', scope: 'space' },
  ]);
});

it('observes tool rejection, an actual write, a skill load and a slash expansion without exposing bodies', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-usage-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const skillPath = join(cwd, 'fixture.md');
  const path = join(cwd, 'actual.txt');
  await writeFile(skillPath, 'Fixture skill instructions never belong in usage.');
  let calls = 0;
  const fixture = await providerHttpFixture(() => {
    if (calls++ !== 0) return anthropic();
    return toolTurn(
      { id: 'u-unknown', name: 'Unavailable', input: {} },
      { id: 'u-new', name: 'Write', input: { file_path: path, content: 'one\ntwo\n' } },
      { id: 'u-skill', name: 'Skill', input: { skill: 'fixture' } },
      { id: 'u-list', name: 'Skill', input: { skill: 'list' } },
      { id: 'u-missing', name: 'Skill', input: { skill: 'missing' } },
    );
  });
  close.push(() => fixture.close());
  const session = await createSession({
    model: 'fixture', provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), cwd,
    env: { HOME: cwd, USERPROFILE: cwd }, settingSources: [], persistSession: false,
    tools: ['Write', 'Skill'], permissionMode: 'bypassPermissions', systemPrompt: 'Fixture.', usageEvents: true,
    skillCatalog: [{ name: 'fixture', description: 'Fixture skill', source: { kind: 'file', path: skillPath, scope: 'space' } }],
  });
  close.unshift(async () => { session.close(); });
  async function turn(text: string): Promise<SDKMessage[]> {
    await session.send(text);
    const frames: SDKMessage[] = [];
    for await (const frame of session.stream()) {
      frames.push(frame);
      if (frame.type === 'result') break;
    }
    return frames;
  }
  const frames = await turn('Run the fixture.');
  expect(await readFile(path, 'utf8')).toBe('one\ntwo\n');
  const tools = frames.filter(frame => frame.type === 'system' && frame.subtype === 'tool_outcome');
  const request_id = attempts(frames)[0].request_id;
  expect(tools).toHaveLength(5);
  expect(tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ request_id, tool_use_id: 'u-unknown', outcome: 'rejected', reject_stage: 'unknown_tool', started_at: null }),
    expect.objectContaining({ request_id, tool_use_id: 'u-new', outcome: 'succeeded', started_at: expect.any(Number) }),
    expect.objectContaining({ request_id, tool_use_id: 'u-missing', outcome: 'failed', error_class: 'tool_error' }),
  ]));
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype === 'file_change')).toEqual([
    { type: 'system', subtype: 'file_change', v: 1, tool_use_id: 'u-new', operation_index: 0, path, added: 2, removed: 0, method: 'write' },
  ]);
  const skills = frames.filter(frame => frame.type === 'system' && frame.subtype === 'skill_load');
  expect(skills).toEqual(expect.arrayContaining([
    { type: 'system', subtype: 'skill_load', v: 1, tool_use_id: 'u-skill', name: 'fixture', scope: 'space', entry_mode: 'agent_tool', outcome: 'loaded' },
    { type: 'system', subtype: 'skill_load', v: 1, tool_use_id: 'u-missing', name: 'missing', scope: 'unknown', entry_mode: 'agent_tool', outcome: 'not_found' },
  ]));
  expect(skills).toHaveLength(2);
  expect((await turn('/fixture')).filter(frame => frame.type === 'system' && frame.subtype === 'skill_load')).toEqual([
    { type: 'system', subtype: 'skill_load', v: 1, tool_use_id: null, name: 'fixture', scope: 'space', entry_mode: 'user_command', outcome: 'loaded' },
  ]);
});
