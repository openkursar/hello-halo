import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicProvider, createSession, createSdkMcpServer, tool, OpenAiCompatProvider, queryLoop, estimateTokens } from '../../index.js';
import { createNativeRuntime } from '../../native/index.js';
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

  it('estimates direct work once from assembled blocks, independently of profiling and wire correlation', async () => {
    const content = '中ab😀'.repeat(40);
    const thinking = 'reasoning fragment';
    const fixture = await providerHttpFixture(() => kind === 'anthropic' ? sse(
      { type: 'message_start', message: { id: 'fixture' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking, signature: 'A'.repeat(1000) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      ...Array.from(content, text => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })),
      { type: 'content_block_stop', index: 1 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
    ) : sse(
      { choices: [{ delta: { reasoning_content: thinking } }] },
      ...Array.from(content, text => ({ choices: [{ delta: { content: text } }] })),
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ));
    close.push(() => fixture.close());
    const send = async (options: Partial<QueryConfig>) => {
      const frames = await run(provider(fixture.baseUrl), options);
      expect(frames.at(-1)).toMatchObject({ is_error: false, result: content, usage: { input_tokens: 0, output_tokens: 0 } });
      const rows = attempts(frames);
      expect(rows).toHaveLength(1);
      expect(rows[0].usage_raw).toEqual({});
      return rows[0].usage_estimate;
    };
    const direct = await send({ usageEvents: true });
    expect(direct?.input).toBeGreaterThan(0);
    expect(direct?.output).toBe(estimateTokens(content) + estimateTokens(thinking));
    expect(await send({ usageEvents: true, inputProfile: true })).toEqual(direct);
    expect(await send({ inputProfile: true })).toBeUndefined();
    const usageCorrelation = { sessionKey: 'fixture', trustedOrigin: fixture.baseUrl };
    expect(await send({ usageEvents: true, usageCorrelation })).toBeUndefined();
    expect(await send({ usageEvents: true, usageCorrelation: { ...usageCorrelation, trustedOrigin: 'http://127.0.0.1:1' } })).toEqual(direct);
  });

  it('counts a fragmented tool name and arguments once, separately from the following reply', async () => {
    let calls = 0;
    const input = JSON.stringify({ query: 'search 中'.repeat(5) });
    const fixture = await providerHttpFixture(() => {
      if (calls++ > 0) return kind === 'anthropic' ? anthropic() : openai();
      return kind === 'anthropic' ? sse(
        { type: 'message_start', message: { id: 'fixture' } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'Lookup', input: {} } },
        ...Array.from(input, partial_json => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' },
      ) : sse(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'Look' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'up' } }] } }] },
        ...Array.from(input, part => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] })),
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      );
    });
    close.push(() => fixture.close());
    const frames: SDKMessage[] = [];
    const received: unknown[] = [];
    for await (const frame of queryLoop(config({ usageEvents: true }), provider(fixture.baseUrl), [{
      name: 'Lookup', description: 'Look up', inputSchema: { type: 'object' }, permissionLevel: 'none',
      async execute(args) { received.push(args); return { content: 'Found it.', isError: false }; },
    }], 'hi')) frames.push(frame);
    expect(received).toEqual([JSON.parse(input)]);
    expect(attempts(frames).map(row => row.usage_estimate)).toEqual([
      { input: expect.any(Number), output: estimateTokens('Lookup') + estimateTokens(input) }, undefined,
    ]);
  });

  it('respects explicit zeros, totals, cache-only reports and refusals', async () => {
    let usage: object = {};
    let refusal = false;
    const fixture = await providerHttpFixture(() => kind === 'anthropic' ? sse(
      { type: 'message_start', message: { id: 'fixture' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'answer' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: refusal ? 'refusal' : 'end_turn' }, usage }, { type: 'message_stop' },
    ) : sse({ choices: [{ delta: { content: 'answer' }, finish_reason: refusal ? 'content_filter' : 'stop' }] }, { choices: [], usage }));
    close.push(() => fixture.close());
    const read = async (report: object) => {
      usage = report;
      return attempts(await run(provider(fixture.baseUrl), { usageEvents: true }))[0].usage_estimate;
    };
    expect(await read({ input_tokens: 0 })).toEqual({ output: 2 });
    expect(await read({ output_tokens: 0 })).toEqual({ input: expect.any(Number) });
    expect(await read({ total_tokens: 0 })).toBeUndefined();
    expect(await read({ total_tokens: 34 })).toBeUndefined();
    expect(await read({ cache_read_input_tokens: 90 })).toEqual({ output: 2 });
    expect(await read({ cache_creation_input_tokens: 90 })).toEqual({ output: 2 });
    refusal = true;
    expect(await read({})).toBeUndefined();
  });

  it('keeps only valid top-level counters on an HTTP rejection without attributing echoed content', async () => {
    const fixture = await providerHttpFixture(() => new Response(JSON.stringify({
      model: 'echoed-model', id: 'echoed-id', choices: [{ message: { content: 'echoed' }, finish_reason: 'stop' }],
      error: { message: 'Request refused', usage: { input_tokens: 900, prompt_tokens: 900, total_tokens: 1234 } },
      usage: { input_tokens: 0, prompt_tokens: 0, output_tokens: -1, completion_tokens: '5', total_tokens: 2 ** 53 },
    }), { status: 400 }));
    close.push(() => fixture.close());
    const frames = await run(provider(fixture.baseUrl), { usageEvents: true });
    const recorded = attempts(frames);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ outcome: 'failed', http_status: 400, response_model: null,
      provider_request_id: null, first_token_at: null, stop_reason: null });
    expect(recorded[0].usage_raw).toEqual({ input: 0 });
    expect(recorded[0].usage_estimate).toBeUndefined();
    expect(JSON.stringify(frames.find(frame => frame.type === 'result'))).toContain('Request refused');
  });

  it('keeps the exact provider body and supports independent profile and correlation switches', async () => {
    const wire: RequestInit[] = [];
    const fixture = await providerHttpFixture((_url, request) => {
      wire.push(request);
      return kind === 'anthropic' ? anthropic() : openai();
    });
    close.push(() => fixture.close());
    const usageCorrelation = { sessionKey: 'fixture', trustedOrigin: fixture.baseUrl, includeSource: true };
    const plain = attempts(await run(provider(fixture.baseUrl), { usageEvents: true }))[0];
    const local = attempts(await run(provider(fixture.baseUrl), { inputProfile: true, usageCorrelation }))[0];
    const both = attempts(await run(provider(fixture.baseUrl), { inputProfile: true, usageEvents: true, usageCorrelation }))[0];
    expect(plain.input_profile).toBeUndefined();
    expect(local.input_profile).toEqual(both.input_profile);
    expect(local.input_profile).toMatchObject({ version: 1, estimatorVersion: 1, basis: kind });
    expect(local.usage_raw).toEqual(plain.usage_raw);
    expect(wire[1].body).toBe(wire[0].body);
    expect(wire[2].body).toBe(wire[0].body);
    expect(new Headers(wire[1].headers).has('x-halo-usage-request')).toBe(false);
    expect(new Headers(wire[2].headers).get('x-halo-usage-request')).toBe(`${both.request_id};1;${both.source_run};1`);
    expect(local.source_run).not.toBe(both.source_run);
  });

  it('observes the converted history, including prefix and media gaps', async () => {
    const wire: string[] = [];
    const fixture = await providerHttpFixture((_url, request) => {
      wire.push(String(request.body));
      return kind === 'anthropic' ? anthropic() : openai();
    });
    close.push(() => fixture.close());
    const model = kind === 'anthropic' ? new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl,
      requestIdentity: { systemPrefix: () => ({ type: 'text', text: 'X'.repeat(100) }) } }) : provider(fixture.baseUrl);
    for (const inputProfile of [false, true]) {
      const frames: SDKMessage[] = [];
      for await (const frame of queryLoop(config({ inputProfile, usageEvents: true }), model, [], [
        { role: 'user', content: 'start' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning', signature: 'signed' }, { type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }] },
      ])) frames.push(frame);
      if (!inputProfile) continue;
      const profile = attempts(frames)[0].input_profile!;
      expect(profile.coverage).toBe('partial');
      expect(profile.flags).toContain('media');
      const parts = Object.fromEntries(profile.categories);
      expect(parts.system).toBe(kind === 'anthropic' ? 33 : 3);
      if (kind === 'anthropic') expect(parts.thinking).toBeGreaterThan(0);
      else expect(parts.thinking).toBeUndefined();
      expect(JSON.stringify(profile)).not.toContain('private reasoning');
    }
    expect(wire[1]).toBe(wire[0]);
  });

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
  { name: 'contradictory cache evidence without changing protocol', usage: { prompt_tokens: 3, cache_read_input_tokens: 12, cache_creation_input_tokens: 5, prompt_cache_hit_tokens: 2 }, raw: { input: 3, cache_read: 12, cache_creation: 5 }, inclusive: true },
  { name: 'only a reported total', usage: { total_tokens: 17 }, raw: { total: 17 }, inclusive: true },
  { name: 'null aliases with zero output', usage: { prompt_tokens: null, input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 0 } }, raw: { input: 10, output: 0, cache_read: 10, reasoning: 0 }, inclusive: true },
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

it.each(['message_stop', 'error'])('retains top-level Anthropic %s counters without reading nested error data', async type => {
  let calls = 0;
  const fixture = await providerHttpFixture(() => {
    calls++;
    const usage = { input_tokens: 37, output_tokens: 2, total_tokens: 39 };
    const terminal = type === 'error'
      ? { type, usage, error: { type: 'invalid_request_error', message: 'Refused.', usage: { total_tokens: 999, cache_read_input_tokens: 100 } } }
      : { type, usage };
    return sse({ type: 'message_start', message: { id: 'fixture' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'answer' } },
      { type: 'content_block_stop', index: 0 }, terminal);
  });
  close.push(() => fixture.close());
  const frames = await run(new AnthropicProvider({ apiKey: 'fixture', baseUrl: fixture.baseUrl }), { usageEvents: true });
  expect(calls).toBe(1);
  const recorded = attempts(frames);
  expect(recorded).toHaveLength(1);
  expect(recorded[0].outcome).toBe(type === 'error' ? 'failed' : 'succeeded');
  expect(recorded[0].usage_raw).toEqual({ input: 37, output: 2, total: 39 });
  expect(recorded[0].usage_estimate).toBeUndefined();
  expect(frames.at(-1)).toMatchObject(type === 'error' ? { is_error: true } : { result: 'answer', is_error: false });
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
  const recorded = attempts(await run(new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }), {
    usageEvents: true, inputProfile: true, systemPromptSegments: [{ start: 0, end: 7, category: 'system', ref: 17 }],
  }));
  expect(calls).toBe(3);
  expect(recorded.map(attempt => attempt.source_seq)).toEqual([1, 1, 1]);
  expect(recorded.map(attempt => attempt.input_profile!.sources[0])).toEqual([
    ['system', 17, 3, 0, 3, 0], ['system', 17, 3, 3, 0, 0], ['system', 17, 3, 3, 0, 0],
  ]);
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
  expect(recorded[0].usage_estimate).toBeUndefined();
  expect(recorded[1].usage_estimate).toEqual({ input: expect.any(Number) });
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

it('keeps category evidence through resume without changing the request or reusing old source handles', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-profile-resume-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const requests: string[] = [];
  const fixture = await providerHttpFixture((_url, request) => { requests.push(String(request.body)); return anthropic(); });
  close.push(() => fixture.close());
  const options = { model: 'fixture', provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }),
    cwd, env: { HOME: cwd, USERPROFILE: cwd, SDK_STATE: join(cwd, 'state') }, conventions: { configDirEnv: 'SDK_STATE' },
    tools: [], settingSources: [], systemPrompt: 'Role.', usageEvents: true };
  const message = '协作报告😀' + 'fixture task '.repeat(200);
  for (const recorded of [false, true]) {
    const session = await createSession({ ...options, inputProfile: recorded });
    try {
      await session.send(message, { inputSegments: [
        { start: 0, end: 6, category: 'collaboration', ref: 71 },
        { start: 6, end: message.length, category: 'automation', ref: 72 },
      ] });
      for await (const frame of session.stream()) if (frame.type === 'result') break;
    } finally { session.close(); await session.flush(); }
    const resumed = await createSession({ ...options, resume: session.sessionId, strictResume: true, inputProfile: true });
    const frames: SDKMessage[] = [];
    try {
      await resumed.send('next', { inputSegments: [{ start: 0, end: 4, category: 'environment', ref: 71 }] });
      for await (const frame of resumed.stream()) frames.push(frame);
    } finally { resumed.close(); await resumed.flush(); }
    const [attempt] = attempts(frames);
    expect(attempt.usage_raw).toEqual({ input: 0, output: 3 });
    const profile = attempt.input_profile!;
    const amounts = Object.fromEntries(profile.categories);
    expect(amounts.protocol).toBeGreaterThan(0);
    expect(amounts.host).toBeUndefined();
    expect(profile.sources).toEqual([['environment', 71, estimateTokens('next'), 0, estimateTokens('next'), 0]]);
    if (recorded) {
      expect(amounts.collaboration).toBe(estimateTokens(message.slice(0, 6)));
      expect(amounts.automation).toBe(estimateTokens(message.slice(6)));
    } else {
      expect(amounts.history).toBe(estimateTokens(message));
      expect(profile.coverage).toBe('partial');
      expect(profile.flags).toContain('history');
    }
  }
  expect(requests).toHaveLength(4);
  expect(requests[1]).toContain(message);
  expect(requests.slice(2)).toEqual(requests.slice(0, 2));
});

it.each(['native', 'worker'] as const)('keeps the %s file count without inventing line totals beyond the diff budget', async kind => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-file-usage-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const large = join(cwd, 'large.txt'), small = join(cwd, 'small.txt');
  await writeFile(large, 'before\n'.repeat(600));
  let calls = 0;
  const fixture = await providerHttpFixture(() => calls++ === 0 ? toolTurn(
    { id: 'large', name: 'Write', input: { file_path: large, content: 'after\n'.repeat(600) } },
    { id: 'small', name: 'Write', input: { file_path: small, content: 'exact\n' } },
  ) : anthropic());
  close.push(() => fixture.close());
  const runtime = kind === 'native' ? createNativeRuntime() : createWorkerRuntime({ maxWorkers: 1, workerUrl: new URL('../../../../dist/worker/entry.js', import.meta.url) });
  close.unshift(() => runtime.close());
  const frames: SDKMessage[] = [];
  for await (const frame of runtime.query({ prompt: 'Write.', options: {
    model: 'fixture', providerConfig: { type: 'anthropic', apiKey: 'fixture', baseUrl: fixture.baseUrl },
    cwd, env: { HOME: cwd }, tools: ['Write'], permissionMode: 'bypassPermissions', settingSources: [],
    persistSession: false, usageEvents: true, systemPrompt: 'Fixture.',
  } })) frames.push(frame);
  expect(await readFile(large, 'utf8')).toBe('after\n'.repeat(600));
  expect(await readFile(small, 'utf8')).toBe('exact\n');
  const common = { type: 'system', v: 1, request_id: attempts(frames)[0].request_id, attempt: 1, operation_index: 0, method: 'write' };
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype.startsWith('file_change'))).toEqual([
    { ...common, subtype: 'file_change_identity', tool_use_id: 'large', path: large },
    { ...common, subtype: 'file_change', tool_use_id: 'small', path: small, added: 1, removed: 0 },
  ]);
});

it.each(['native', 'worker'] as const)('keeps input segments atomic through %s queue, withdrawal and toggles', async kind => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-input-profile-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const requests: string[] = [];
  const fixture = await providerHttpFixture((_url, request) => { requests.push(String(request.body)); return anthropic(); });
  close.push(() => fixture.close());
  const runtime = kind === 'native' ? createNativeRuntime() : createWorkerRuntime({ maxWorkers: 1, workerUrl: new URL('../../../../dist/worker/entry.js', import.meta.url) });
  close.unshift(() => runtime.close());
  const options = { model: 'fixture', providerConfig: { type: 'anthropic' as const, apiKey: 'k', baseUrl: fixture.baseUrl },
    cwd, env: { HOME: cwd }, tools: [], settingSources: [], persistSession: false, usageEvents: true,
    systemPrompt: 'ROLE', systemPromptSegments: [{ start: 0, end: 4, category: 'system' as const, ref: 10 }] };
  const session = await runtime.createSession(options);
  close.unshift(async () => { session.close(); await session.flush(); });
  const drain = async (stream = session.stream()) => {
    const frames: SDKMessage[] = [];
    for await (const frame of stream) frames.push(frame);
    return attempts(frames)[0];
  };
  await session.setInputProfile(true);
  session.sendIntoLiveTurn('withdrawn', { inputSegments: [{ start: 0, end: 9, category: 'knowledge', ref: 88 }] });
  expect(await session.withdrawUnreadInput()).toBe(1);
  await session.send('😀rules', { inputSegments: [{ start: 2, end: 7, category: 'memory', ref: 42 }] });
  await session.send('来信', { inputSegments: [{ start: 0, end: 2, category: 'collaboration', ref: 27 }] });
  const first = await drain();
  expect(first.input_profile?.sources).toEqual(expect.arrayContaining([
    ['memory', 42, 2, 0, 2, 0], ['system', 10, 2, 0, 2, 0], ['collaboration', 27, 2, 0, 2, 0],
  ]));
  expect(requests[0]).not.toContain('withdrawn');
  expect(requests[0]).not.toContain('inputSegments');
  expect(requests[0]).not.toContain('systemPromptSegments');
  await session.send('😀rules', { inputSegments: [{ start: 2, end: 7, category: 'memory', ref: 42 }] });
  const second = await drain();
  expect(second.input_profile?.sources).toContainEqual(['memory', 42, 4, 2, 2, 0]);
  expect(second.source_run).toBe(first.source_run);
  expect(second.source_seq).toBe(2);
  await session.send('😀rules', { inputSegments: [{ start: 1, end: 7, category: 'attachment', ref: 43 }] });
  const invalid = await drain();
  expect(invalid.input_profile?.flags).toContain('invalid_segments');
  expect(invalid.input_profile?.sources.some(row => row[1] === 43)).toBe(false);
  await session.setInputProfile(false);
  await session.send('disabled');
  expect((await drain()).input_profile).toBeUndefined();
  await session.setInputProfile(true);
  await session.send('resumed', { inputSegments: [{ start: 0, end: 7, category: 'user', ref: 11 }] });
  const resumed = await drain();
  expect(resumed.input_profile?.sources).toEqual(expect.arrayContaining([
    ['system', 10, 2, 0, 0, 2], ['user', 11, 3, 0, 3, 0],
  ]));
  await session.send('again');
  expect((await drain()).input_profile?.sources).toContainEqual(['system', 10, 2, 2, 0, 0]);
  expect(requests.map(request => JSON.parse(request).system)).toEqual(Array(6).fill(JSON.parse(requests[0]).system));
  const query = runtime.query({ prompt: 'independent', options });
  await query.setInputProfile(true);
  const separate = await drain(query);
  expect(separate.source_run).not.toBe(first.source_run);
  expect(separate.input_profile?.sources).toEqual([['system', 10, 2, 0, 2, 0]]);
}, 10_000);

it.each(['xml', 'json'] as const)('counts %s result wrappers once and preserves requests and reported usage', async mode => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-result-profile-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const name = 'mcp__aa__lookup';
  const reply = mode === 'xml' ? `<${name}>\n<param name="key">hi</param>\n</${name}>`
    : '```json\n[{"name":"mcp__aa__lookup","params":{"key":"hi"}}]\n```';
  const runTool = async (inputProfile: boolean, extra: string) => {
    const requests: string[] = [];
    const fixture = await providerHttpFixture((_url, request) => {
      requests.push(String(request.body));
      return requests.length === 1 ? sse(
        { type: 'message_start', message: { id: 'prompt', model: 'fixture', usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ) : anthropic();
    });
    close.push(() => fixture.close());
    const session = await createSession({ model: 'fixture', cwd, provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }),
      env: { HOME: cwd }, settingSources: [], persistSession: false, tools: [], systemPrompt: 'Role.',
      inputProfile, usageEvents: true, toolCallingMode: mode, turnEndChecks: { openWork: false, completion: false },
      harnessText: { templates: { 'providers.history.tool_result': `[Tool Result: {name}]\n${extra}{content}` } },
      canUseTool: async () => ({ behavior: 'allow', updatedInput: { key: 'hi' } }),
      mcpServers: { aa: createSdkMcpServer({ name: 'aa', tools: [tool('lookup', 'Find item.',
        { type: 'object', properties: { key: { type: 'string' } } }, async () => ({ content: [{ type: 'text', text: 'Found.' }] }))] }) },
    });
    close.unshift(async () => { session.close(); await session.flush(); });
    const frames: SDKMessage[] = [];
    for (const message of ['lookup', 'again']) {
      await session.send(message, { inputSegments: [{ start: 0, end: message.length, category: 'user', ref: 7 }] });
      for await (const frame of session.stream()) frames.push(frame);
    }
    expect(frames.filter(frame => frame.type === 'result')).toMatchObject([{ is_error: false }, { is_error: false }]);
    expect(requests).toHaveLength(3);
    const recorded = attempts(frames);
    return { requests, usage: recorded.map(frame => frame.usage_raw), profiles: recorded.map(frame => frame.input_profile) };
  };
  const extra = 'word '.repeat(1000);
  const plain = await runTool(false, extra);
  const base = await runTool(true, '');
  const longer = await runTool(true, extra);
  expect(plain.profiles).toEqual([undefined, undefined, undefined]);
  expect(longer.requests).toEqual(plain.requests);
  expect(longer.usage).toEqual(plain.usage);
  for (const index of [1, 2]) {
    expect(longer.requests[index]).toContain(`${extra}Found.`);
    const parts = Object.fromEntries(base.profiles[index]!.categories);
    expect(parts.mcp_result).toBe(estimateTokens('Found.'));
    expect(longer.profiles[index]?.coverage).toBe('complete');
    expect(Object.fromEntries(longer.profiles[index]!.categories)).toEqual({ ...parts, protocol: parts.protocol + 1500 });
  }
  const duplicated = await runTool(true, '{content}');
  expect(duplicated.requests[1]).toContain('Found.Found.');
  expect(duplicated.profiles.slice(1).map(profile => profile?.coverage)).toEqual(['partial', 'partial']);
});

it.each([true, false])('preserves unchanged text and the producing attempt after image rejection (usageEvents=%s)', async usageEvents => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-image-retry-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'retry.txt');
  const requests: any[] = [];
  const fixture = await providerHttpFixture((_url, request) => {
    requests.push(JSON.parse(String(request.body)));
    if (requests.length === 1) return new Response('{"error":{"message":"invalid image"}}', { status: 400 });
    if (requests.length === 2) return toolTurn({ id: 'write', name: 'Write', input: { file_path: path, content: 'done' } });
    return anthropic();
  });
  close.push(() => fixture.close());
  const session = await createSession({ model: 'fixture', cwd, provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }),
    env: { HOME: cwd }, settingSources: [], persistSession: false, tools: ['Write'], permissionMode: 'bypassPermissions',
    inputProfile: true, usageEvents, systemPrompt: 'ROLE', systemPromptSegments: [{ start: 0, end: 4, category: 'system', ref: 17 }] });
  close.unshift(async () => { session.close(); await session.flush(); });
  await session.send({ role: 'user', content: [{ type: 'text', text: 'notes' },
    { type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }] },
    { inputSegments: [{ start: 0, end: 5, category: 'user', ref: 18 }] });
  const frames: SDKMessage[] = [];
  for await (const frame of session.stream()) frames.push(frame);
  const [failed, retry] = attempts(frames);
  const request_id = failed.request_id;
  expect(failed).toMatchObject({ attempt: 1, http_status: 400, outcome: 'failed' });
  expect(retry).toMatchObject({ request_id, attempt: 2, retry_reason: 'image_input', outcome: 'succeeded' });
  expect(requests[0].system).toEqual(requests[1].system);
  expect(requests[0].messages.at(-1).content[1].type).toBe('image');
  expect(requests[1].messages.at(-1).content[1].type).toBe('text');
  expect(failed.input_profile?.flags).toContain('media');
  expect(retry.input_profile?.flags).not.toContain('media');
  expect(failed.input_profile?.sources).toEqual(expect.arrayContaining([['system', 17, 2, 0, 2, 0], ['user', 18, 2, 0, 2, 0]]));
  expect(retry.input_profile?.sources).toEqual(expect.arrayContaining([['system', 17, 2, 2, 0, 0], ['user', 18, 2, 2, 0, 0]]));
  expect(await readFile(path, 'utf8')).toBe('done');
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype === 'tool_outcome'))
    .toMatchObject([{ request_id, attempt: 2, tool_use_id: 'write', outcome: 'succeeded' }]);
  expect(frames.filter(frame => frame.type === 'system' && frame.subtype === 'file_change')).toEqual(usageEvents
    ? [{ type: 'system', subtype: 'file_change', v: 1, request_id, attempt: 2, tool_use_id: 'write', operation_index: 0, path, added: 1, removed: 0, method: 'write' }]
    : []);
});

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

it('links loaded instructions to the consuming request rather than the generating attempt', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sdk-skill-profile-'));
  close.push(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'fixture.md');
  await writeFile(path, 'PRIVATE_INSTRUCTIONS');
  const requests: any[] = [];
  const fixture = await providerHttpFixture((_url, request) => {
    requests.push(JSON.parse(String(request.body)));
    return requests.length === 1 ? toolTurn({ id: 'load', name: 'Skill', input: { skill: 'fixture' } }) : anthropic();
  });
  close.push(() => fixture.close());
  const session = await createSession({ model: 'fixture', cwd, provider: new AnthropicProvider({ apiKey: 'k', baseUrl: fixture.baseUrl }),
    tools: ['Skill'], inputProfile: true, env: { HOME: cwd }, settingSources: [], persistSession: false, systemPrompt: 'Role.',
    permissionMode: 'bypassPermissions', skillCatalog: [{ name: 'fixture', description: 'Fixture description', source: { kind: 'file', path, scope: 'space' } }] });
  close.unshift(async () => { session.close(); await session.flush(); });
  const frames: SDKMessage[] = [];
  for (const input of ['Load a skill.', '/fixture']) {
    await session.send(input);
    for await (const frame of session.stream()) frames.push(frame);
  }
  const [created, carried, slash] = attempts(frames);
  const [skill, command] = frames.filter(frame => frame.type === 'system' && frame.subtype === 'skill_load');
  const [tool] = frames.filter(frame => frame.type === 'system' && frame.subtype === 'tool_outcome');
  const result = requests[1].messages.at(-1).content[0].content;
  expect(result).toContain('PRIVATE_INSTRUCTIONS');
  const tokens = estimateTokens(result);
  expect(tool).toMatchObject({ request_id: created.request_id, attempt: 1, result_tokens: tokens });
  expect(skill).toMatchObject({ request_id: created.request_id, attempt: 1, result_tokens: tokens });
  expect(skill.source_ref).toBeLessThan(0);
  expect(command.source_ref).toBe(skill.source_ref);
  expect(created.input_profile?.categories.some(([name]) => name === 'skill_body')).toBe(false);
  expect(carried.input_profile?.sources).toContainEqual(['skill_body', skill.source_ref, tokens, 0, tokens, 0]);
  expect(slash.input_profile?.sources).toContainEqual(['skill_body', skill.source_ref, tokens + command.result_tokens!, tokens, command.result_tokens, 0]);
  const encoded = JSON.stringify([created, carried, slash, skill, tool, command]);
  expect(encoded).not.toContain('PRIVATE_INSTRUCTIONS');
  expect(encoded).not.toContain(cwd);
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
    { type: 'system', subtype: 'file_change', v: 1, request_id, attempt: 1, tool_use_id: 'u-new', operation_index: 0, path, added: 2, removed: 0, method: 'write' },
  ]);
  const skills = frames.filter(frame => frame.type === 'system' && frame.subtype === 'skill_load');
  expect(skills).toEqual(expect.arrayContaining([
    { type: 'system', subtype: 'skill_load', v: 1, request_id, attempt: 1, tool_use_id: 'u-skill', name: 'fixture', scope: 'space', entry_mode: 'agent_tool', outcome: 'loaded' },
    { type: 'system', subtype: 'skill_load', v: 1, request_id, attempt: 1, tool_use_id: 'u-missing', name: 'missing', scope: 'unknown', entry_mode: 'agent_tool', outcome: 'not_found' },
  ]));
  expect(skills).toHaveLength(2);
  expect((await turn('/fixture')).filter(frame => frame.type === 'system' && frame.subtype === 'skill_load')).toEqual([
    { type: 'system', subtype: 'skill_load', v: 1, tool_use_id: null, name: 'fixture', scope: 'space', entry_mode: 'user_command', outcome: 'loaded' },
  ]);
});
