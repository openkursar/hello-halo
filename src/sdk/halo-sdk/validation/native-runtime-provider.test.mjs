import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const compiled = process.env.SDK_BEHAVIOR_TEST_ROOT ?? fileURLToPath(new URL('../dist', import.meta.url));
const entry = pathToFileURL(join(compiled, 'native/index.js')).href;
const { createNativeRuntime } = await import(entry);

async function endpoint() {
  const requests = [], payloads = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString());
    payloads.push({ body, bytes: raw.length });
    requests.push({ path: request.url, key: request.headers.authorization ?? request.headers['x-api-key'], model: body.model });
    if (request.url.startsWith('/busy-once/') && payloads.length === 1) {
      const usage = request.url.endsWith('/messages')
        ? { input_tokens: 32, output_tokens: 5, total_tokens: 37 }
        : { prompt_tokens: 32, completion_tokens: 5, total_tokens: 37 };
      response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
      response.end(JSON.stringify({ error: { message: 'busy' }, usage }));
      return;
    }
    if (request.url.startsWith('/reject-once/') && payloads.length === 1) {
      response.writeHead(413);
      response.end('Request body too large');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = value => {
      if (request.url.startsWith('/unmetered/')) {
        delete value.usage;
        if (value.message) delete value.message.usage;
      }
      response.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    if (request.url.endsWith('/messages')) {
      for (const event of [
        { type: 'message_start', message: { id: 'fixture', model: body.model, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fixture reply.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) emit(event);
    } else {
      emit({ id: 'fixture', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Fixture reply.' } }] });
      emit({ id: 'fixture', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      response.write('data: [DONE]\n\n');
    }
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, payloads, url: `http://127.0.0.1:${server.address().port}`,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'halo-runtime-provider-'));
  const ambient = await endpoint(), selected = await endpoint();
  const environment = new Map(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'].map(name => [name, process.env[name]]));
  process.env.ANTHROPIC_API_KEY = 'synthetic-ambient-key';
  process.env.ANTHROPIC_BASE_URL = ambient.url;
  const runtime = createNativeRuntime();
  const options = { model: 'configured-model', cwd: root, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'state') },
    tools: [], skillCatalog: [], settingSources: [], collaboration: false, persistSession: false,
    systemPrompt: 'Fixture.', thinking: { type: 'disabled' }, maxTurns: 1 };
  try { await run({ runtime, options, root, ambient, selected }); }
  finally {
    await runtime.close();
    for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await Promise.all([ambient.close(), selected.close()]);
    await rm(root, { recursive: true, force: true });
  }
}

async function consume(events) {
  let result;
  for await (const event of events) if (event.type === 'result') result = event;
  assert.equal(result?.is_error, false);
  assert.equal(result?.result, 'Fixture reply.');
}

test('a newer image journal refuses fallback, anchored writes and session ID reuse before model work', async () => {
  const { isResumeHistoryError } = await import(entry);
  await fixture(async ({ runtime, options, root, ambient }) => {
    const directory = join(root, 'state', 'projects', root.replace(/[^a-z0-9]/gi, '-'));
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'review.jsonl');
    const saved = [
      { type: 'user', uuid: 'before', message: { role: 'user', content: 'Hello' } },
      { mediaVersion: 1, type: 'assistant', message: { role: 'assistant', content: 'Hello' } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n';
    await writeFile(file, saved);
    for (const target of [{ sessionId: 'review' }, { resume: 'review', resumeSessionAt: 'before' },
      { resume: 'review' }, { resume: 'review', strictResume: true }]) {
      await assert.rejects(runtime.createSession({ ...options, ...target, persistSession: true }), error => {
        assert.equal(isResumeHistoryError(error), false);
        assert.equal(error.code, 'UNSUPPORTED_MEDIA_VERSION');
        assert.match(error.message, /Upgrade/);
        return true;
      });
      assert.equal(await readFile(file, 'utf8'), saved);
    }
    assert.equal(ambient.requests.length, 0);
  });
});

test('native runtime sessions and queries honor explicit provider configuration over ambient credentials', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, ambient, selected }) => {
    for (const type of ['openai-compat', 'anthropic']) {
      const providerConfig = { type, apiKey: `synthetic-${type}-key`, baseUrl: type === 'anthropic' ? selected.url : `${selected.url}/v1` };
      const configured = { ...options, apiKey: 'synthetic-legacy-key', anthropicBaseUrl: ambient.url, providerConfig };
      const session = await runtime.createSession(configured);
      try { await session.send('Reply.'); await consume(session.stream()); }
      finally { await session[Symbol.asyncDispose](); }
      await consume(runtime.query({ prompt: 'Reply.', options: configured }));
    }
    assert.equal(ambient.requests.length, 0);
    assert.deepEqual(selected.requests, ['openai-compat', 'anthropic'].flatMap(type => Array.from({ length: 2 }, () => ({
      path: type === 'anthropic' ? '/v1/messages' : '/v1/chat/completions',
      key: type === 'anthropic' ? `synthetic-${type}-key` : `Bearer synthetic-${type}-key`, model: 'configured-model',
    }))));
  });
});

for (const type of ['anthropic', 'openai-compat']) {
  test(`${type} estimates only the receipt for direct calls without usage`, { timeout: 10_000 }, async () => {
    await fixture(async ({ runtime, options, selected }) => {
      const providerConfig = { type, apiKey: 'fixture', baseUrl: `${selected.url}/unmetered` };
      const events = [];
      for await (const event of runtime.query({ prompt: 'Reply.', options: { ...options, providerConfig, usageEvents: true } })) events.push(event);
      assert.equal(selected.requests.length, 1);
      const attempts = events.filter(event => event.subtype === 'request_attempt');
      assert.equal(attempts.length, 1);
      assert.deepEqual(attempts[0].usage_raw, {});
      assert.ok(attempts[0].usage_estimate.input > 0);
      assert.equal(attempts[0].usage_estimate.output, 5);
      const result = events.find(event => event.type === 'result');
      assert.equal(result.result, 'Fixture reply.');
      assert.equal(result.usage.input_tokens, 0);
      assert.equal(result.usage.output_tokens, 0);
      assert.equal(JSON.stringify(selected.payloads).includes('usage_estimate'), false);
    });
  });

  test(`${type} retains rejection counters on the failed send, not the successful retry`, { timeout: 10_000 }, async () => {
    await fixture(async ({ runtime, options, selected }) => {
      const providerConfig = { type, apiKey: 'fixture', baseUrl: `${selected.url}/busy-once` };
      const events = [];
      for await (const event of runtime.query({ prompt: 'Reply.', options: { ...options, providerConfig, usageEvents: true } })) events.push(event);
      assert.equal(selected.requests.length, 2);
      assert.equal(events.find(event => event.type === 'result')?.result, 'Fixture reply.');
      const attempts = events.filter(event => event.subtype === 'request_attempt');
      assert.deepEqual(attempts.map(event => [event.attempt, event.http_status, event.outcome, event.retry_reason, event.usage_raw]), [
        [1, 503, 'failed', null, { input: 32, output: 5, total: 37 }],
        [2, 200, 'succeeded', 'server_error', { input: 1, output: 1 }],
      ]);
      assert.equal(attempts[1].request_id, attempts[0].request_id);
      assert.equal(attempts[0].usage_inclusive_input, type === 'openai-compat');
    });
  });
}

test('native and worker sessions enforce the optional Anthropic byte limit on the wire', { timeout: 20_000 }, async () => {
  const { createWorkerRuntime } = await import(pathToFileURL(join(compiled, 'worker/index.js')).href);
  await fixture(async ({ runtime, options, selected }) => {
    const worker = createWorkerRuntime();
    const image = value => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: value.repeat(32768) } });
    const message = { role: 'user', content: [image('A'), image('B'), { type: 'text', text: 'Compare.' }] };
    const limit = 49152;
    try {
      for (const backend of [runtime, worker]) {
        const connection = backend === runtime ? { apiKey: 'fixture', anthropicBaseUrl: selected.url }
          : { providerConfig: { type: 'anthropic', apiKey: 'fixture', baseUrl: selected.url } };
        const session = await backend.createSession({ ...options, ...connection, anthropicMaxRequestBytes: limit });
        try { await session.send(message); await consume(session.stream()); }
        finally { await session.close(); }
        const { body, bytes } = selected.payloads.at(-1);
        assert.ok(bytes <= limit);
        const blocks = body.messages.flatMap(item => item.content);
        assert.deepEqual(blocks.filter(block => block.type === 'image').map(block => block.source.data), ['B'.repeat(32768)]);
        assert.ok(blocks.some(block => block.text === '[Image omitted to fit the request size limit.]'));
        assert.equal(message.content[0].source.data, 'A'.repeat(32768));
      }
      assert.equal(selected.payloads.length, 2);
    } finally { await worker.close(); }
  });
});

test('an upstream 413 can recover, but a local limit never silently drops the only image', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, selected }) => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(8192) } };
    const connection = { ...options, apiKey: 'fixture', anthropicBaseUrl: `${selected.url}/reject-once`, usageEvents: true, inputProfile: true };
    const retry = await runtime.createSession({ ...connection, anthropicMaxRequestBytes: 32768 });
    try {
      await retry.send({ role: 'user', content: [image, image] });
      const events = [];
      for await (const event of retry.stream()) events.push(event);
      const result = events.find(event => event.type === 'result');
      assert.equal(result?.is_error, false);
      assert.equal(result?.result, 'Fixture reply.');
      const attempts = events.filter(event => event.subtype === 'request_attempt');
      assert.deepEqual(attempts.map(event => [event.attempt, event.http_status, event.outcome, event.retry_reason]), [
        [1, 413, 'failed', null], [2, 200, 'succeeded', 'image_input'],
      ]);
      assert.equal(attempts[1].request_id, attempts[0].request_id);
      assert.equal(attempts[1].source_run, attempts[0].source_run);
      assert.deepEqual(attempts.map(attempt => attempt.source_seq), [1, 1]);
      const protocol = attempts.map(attempt => Object.fromEntries(attempt.input_profile.categories).protocol);
      assert.ok(protocol[1] > protocol[0]);
      assert.deepEqual(attempts[1].usage_raw, { input: 1, output: 1 });
    } finally { await retry.close(); }
    assert.equal(selected.payloads.length, 2);
    assert.ok(selected.payloads[1].bytes < selected.payloads[0].bytes);
    const refused = await runtime.createSession({ ...connection, anthropicMaxRequestBytes: 4096 });
    try {
      await refused.send({ role: 'user', content: [image] });
      let result;
      for await (const event of refused.stream()) {
        assert.notEqual(event.subtype, 'request_attempt');
        if (event.type === 'result') result = event;
      }
      assert.equal(result?.is_error, true);
      assert.match(JSON.stringify(result), /4096-byte limit/);
    } finally { await refused.close(); }
    assert.equal(selected.payloads.length, 2);
  });
});

test('native setup receives the configured provider before applying its own override', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, root, ambient, selected }) => {
    const setup = join(root, 'setup.mjs');
    await writeFile(setup, `export async function setup(options, data) {
      if (Object.hasOwn(options, 'providerConfig') || options.provider?.id !== 'configured-fixture') throw new Error('Provider configuration was not prepared before setup');
      const { createProvider } = await import(data.entry);
      return { ...options, provider: createProvider(data.providerConfig) };
    }`);
    const session = await runtime.createSession({ ...options,
      providerConfig: { type: 'openai-compat', providerId: 'configured-fixture', apiKey: 'synthetic-initial-key', baseUrl: `${selected.url}/v1` },
    }, { setup: { module: pathToFileURL(setup).href, data: { entry,
      providerConfig: { type: 'anthropic', apiKey: 'synthetic-setup-key', baseUrl: selected.url },
    } } });
    try { await session.send('Reply.'); await consume(session.stream()); }
    finally { await session[Symbol.asyncDispose](); }
    assert.equal(ambient.requests.length, 0);
    assert.deepEqual(selected.requests, [{ path: '/v1/messages', key: 'synthetic-setup-key', model: 'configured-model' }]);
  });
});

test('native runtime rejects incomplete explicit configuration without falling back to environment', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, ambient, selected }) => {
    await assert.rejects(runtime.createSession({ ...options,
      providerConfig: { type: 'openai-compat', baseUrl: `${selected.url}/v1` },
    }), /providerConfig.*apiKey/);
    assert.equal(ambient.requests.length, 0);
    assert.equal(selected.requests.length, 0);
  });
});

test('native runtime refuses missing provider credentials and keeps the explicit legacy path', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, ambient, selected }) => {
    process.env.ANTHROPIC_API_KEY = '';
    await assert.rejects(runtime.createSession(options), /requires options\.provider/);
    assert.equal(ambient.requests.length, 0);
    assert.equal(selected.requests.length, 0);
    const session = await runtime.createSession({ ...options, apiKey: 'synthetic-legacy-key', anthropicBaseUrl: selected.url });
    try { await session.send('Reply.'); await consume(session.stream()); }
    finally { await session[Symbol.asyncDispose](); }
    assert.deepEqual(selected.requests, [{ path: '/v1/messages', key: 'synthetic-legacy-key', model: 'configured-model' }]);
    assert.equal(ambient.requests.length, 0);
  });
});
