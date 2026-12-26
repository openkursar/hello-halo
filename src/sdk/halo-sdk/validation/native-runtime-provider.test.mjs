import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const compiled = process.env.SDK_BEHAVIOR_TEST_ROOT ?? fileURLToPath(new URL('../dist', import.meta.url));
const entry = pathToFileURL(join(compiled, 'native/index.js')).href;
const { createNativeRuntime, getSessionMessages } = await import(entry);

async function endpoint() {
  const requests = [], payloads = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString());
    payloads.push({ body, bytes: raw.length });
    requests.push({ path: request.url, key: request.headers.authorization ?? request.headers['x-api-key'], model: body.model });
    if (request.url.startsWith('/reject-once/') && payloads.length === 1) {
      response.writeHead(413);
      response.end('Request body too large');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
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
  const results = [];
  for await (const event of events) if (event.type === 'result') results.push(event);
  assert.equal(results.length, 1);
  assert.equal(results[0].is_error, false);
  assert.equal(results[0].result, 'Fixture reply.');
}

for (const [contextWindow, count] of [[256000, 14], [16000, 12], [32000, 24]]) {
  test(`unavailable audio does not displace images or trigger summaries at ${contextWindow}`, { timeout: 30000 }, async () => {
    await fixture(async ({ runtime, options, root, selected }) => {
      const directory = join(root, 'state', 'projects', root.replace(/[^a-z0-9]/gi, '-'));
      await mkdir(directory, { recursive: true });
      const file = join(directory, 'switch.jsonl');
      const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } };
      const audio = { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'A'.repeat(count === 14 ? 3840060 : 128) } };
      const rows = [image, image, ...Array(count).fill(audio)].map((part, index) => JSON.stringify({
        mediaVersion: 1, type: 'user', uuid: `sample-${index}`, message: { role: 'user', content: [part] },
      }) + '\n');
      await writeFile(file, rows);
      const config = { ...options, resume: 'switch', strictResume: true, contextWindow, maxTokens: 1024, persistSession: true,
        apiKey: 'fixture', anthropicBaseUrl: selected.url, boundActiveMedia: true, anthropicMaxRequestBytes: 50 * 1024 * 1024 };
      const send = async settings => {
        const session = await runtime.createSession(settings);
        try { await session.send('Compare.'); await consume(session.stream()); }
        finally { await session[Symbol.asyncDispose](); }
        return selected.payloads.at(-1).body.messages.flatMap(message => message.content);
      };
      const visual = await send(config);
      assert.equal(selected.requests.length, 1);
      assert.equal(visual.filter(block => block.type === 'image').length, 2);
      assert.equal(visual.filter(block => block.type === 'audio').length, 0);
      const audible = await send({ ...config, contextWindow: 256000, anthropicLoopbackAudio: true });
      assert.ok(audible.some(block => block.type === 'audio' && block.source.data === audio.source.data));
      assert.ok(selected.payloads.every(item => item.bytes <= config.anthropicMaxRequestBytes));
      assert.ok((await readFile(file, 'utf8')).startsWith(rows.join('')));
    });
  });
}

test('a newer media journal refuses fallback, anchored writes and session ID reuse before model work', async () => {
  const { isResumeHistoryError } = await import(entry);
  await fixture(async ({ runtime, options, root, ambient }) => {
    const directory = join(root, 'state', 'projects', root.replace(/[^a-z0-9]/gi, '-'));
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'review.jsonl');
    const saved = [
      { type: 'user', uuid: 'before', message: { role: 'user', content: 'Hello' } },
      { mediaVersion: 2, type: 'assistant', message: { role: 'assistant', content: 'Hello' } },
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

test('native media clones are exclusive, session-local and independent of journal replay', { timeout: 10_000 }, async () => {
  await fixture(async ({ runtime, options, root, selected }) => {
    const config = { ...options, persistSession: true, apiKey: 'fixture', anthropicBaseUrl: selected.url };
    const session = await runtime.createSession(config);
    const other = await runtime.createSession(config);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } };
    const destination = join(root, 'display.png');
    const afterClose = join(root, 'closed.png');
    try {
      await session.send({ role: 'user', content: [image, { type: 'text', text: 'Describe.' }] });
      await consume(session.stream());
      await other.send('Reply.');
      await consume(other.stream());
      assert.notEqual(session.sessionId, other.sessionId);
      assert.equal(other.tryCloneMedia(digest, bytes.length, destination), false);
      assert.equal(session.tryCloneMedia(digest, bytes.length + 1, destination), false);
      await assert.rejects(readFile(destination), { code: 'ENOENT' });
      assert.equal(session.tryCloneMedia(digest, bytes.length, destination), process.platform === 'darwin');
      if (process.platform === 'darwin') {
        assert.deepEqual(await readFile(destination), bytes);
        await writeFile(destination, 'edited');
        assert.equal(session.tryCloneMedia(digest, bytes.length, destination), false);
        assert.equal(await readFile(destination, 'utf8'), 'edited');
      } else {
        await assert.rejects(readFile(destination), { code: 'ENOENT' });
      }
    } finally {
      await Promise.all([session[Symbol.asyncDispose](), other[Symbol.asyncDispose]()]);
    }
    assert.equal(session.tryCloneMedia(digest, bytes.length, afterClose), false);
    await assert.rejects(readFile(afterClose), { code: 'ENOENT' });
    const history = await getSessionMessages(session.sessionId, { cwd: options.cwd, env: options.env });
    assert.equal(history[0].message.content.find(block => block.type === 'image').source.data, image.source.data);
  });
});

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
    const latest = { type: 'image', source: { ...image.source, data: 'B'.repeat(8192) } };
    const message = { role: 'user', content: [image, latest, { type: 'text', text: 'Describe the last image.' }] };
    const original = structuredClone(message);
    const connection = { ...options, apiKey: 'fixture', anthropicBaseUrl: `${selected.url}/reject-once` };
    const retry = await runtime.createSession({ ...connection, anthropicMaxRequestBytes: 32768 });
    try {
      await retry.send(message);
      await consume(retry.stream());
    } finally { await retry[Symbol.asyncDispose](); }
    assert.equal(selected.payloads.length, 2);
    assert.ok(selected.payloads[1].bytes < selected.payloads[0].bytes);
    const [first, retried] = selected.payloads.map(({ body }) => body.messages.flatMap(item => item.content));
    const images = blocks => blocks.filter(block => block.type === 'image').map(block => block.source.data);
    assert.deepEqual(images(first), ['A'.repeat(8192), 'B'.repeat(8192)]);
    assert.deepEqual(images(retried), ['B'.repeat(8192)]);
    assert.equal(retried.filter(block => block.text === '[Image omitted to fit the request size limit.]').length, 1);
    assert.ok(retried.some(block => block.text === 'Describe the last image.'));
    assert.deepEqual(message, original);
    const refused = await runtime.createSession({ ...connection, anthropicMaxRequestBytes: 4096 });
    try {
      await refused.send({ role: 'user', content: [image] });
      const results = [];
      for await (const event of refused.stream()) if (event.type === 'result') results.push(event);
      assert.equal(results.length, 1);
      assert.equal(results[0].is_error, true);
      assert.match(results[0].result, /4096-byte limit/);
    } finally { await refused[Symbol.asyncDispose](); }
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
