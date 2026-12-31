import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSession, ProviderError, type SDKSession } from '../../index.js';
import { getTranscriptPath, transcriptLocation } from './session-history.fixture.js';
import type { Options } from '../../types/config.js';
import type { Message } from '../../types/provider.js';

async function readHistory(path: string, anchor?: string): Promise<Message[]> {
  const { basename } = await import('node:path');
  const { cwd, options } = transcriptLocation(path);
  let retained: Message[] = [];
  const reader = await createSession({ ...options, cwd, resume: basename(path, '.jsonl'),
    resumeSessionAt: anchor, persistSession: false, tools: [], systemPrompt: 'Inspect retained history.',
    provider: provider(async function* (request) {
      retained = structuredClone(request.messages.slice(0, -1));
      yield* textResponse();
    }) });
  try {
    await reader.send('Inspect retained history.');
    await drain(reader);
    return retained;
  } finally {
    reader.close();
    await reader.flush();
  }
}
import type { SDKMessage } from '../../contracts/core/query-types.js';
import type { LlmProvider, ProviderRequest, StreamEvent } from '../../types/provider.js';
import type { Tool } from '../../types/tool.js';

const directories: string[] = [];
const sessions: SDKSession[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions) session.close();
  await Promise.all(sessions.splice(0).map(session => session.flush()));
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function provider(stream: (request: ProviderRequest) => AsyncGenerator<StreamEvent, void, undefined>): LlmProvider {
  return { id: 'mock', name: 'mock', capabilities: () => ({ streaming: true, toolCalling: true,
    thinking: false, imageInput: false, pdfInput: false, audioInput: false, videoInput: false,
    caching: false, systemPromptStyle: 'top_level' }),
    async createMessage() { throw new Error('stream only'); }, createMessageStream: stream };
}

async function* textResponse(): AsyncGenerator<StreamEvent, void, undefined> {
  yield { type: 'message_start', id: 'reused-id', model: 'test', usage: { input_tokens: 10, output_tokens: 2 } };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'done' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', stopReason: 'end_turn' };
  yield { type: 'message_stop' };
}

async function* toolResponse(): AsyncGenerator<StreamEvent, void, undefined> {
  yield { type: 'message_start', id: 'reused-id', model: 'test', usage: { input_tokens: 10, output_tokens: 2 } };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'working' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call-one', name: 'Work', input: {} } };
  yield { type: 'content_block_stop', index: 1 };
}

async function fixture(source: LlmProvider, execute: Tool['execute'], overrides: Partial<Options> = {}, create = createSession) {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-session-stream-'));
  directories.push(directory);
  const options = { model: 'test', cwd: directory, tools: [] as string[], systemPrompt: 'Test assistant.', maxTurns: 4,
    permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true,
    env: { SDK_STATE: join(directory, 'state'), HOME: directory }, conventions: { configDirEnv: 'SDK_STATE' },
    customTools: [{ name: 'Work', description: 'Test work', inputSchema: { type: 'object' }, permissionLevel: 'readonly' as const,
      execute }], ...overrides };
  const session = await create({ ...options, provider: source });
  sessions.push(session);
  const resume = async (source: LlmProvider) => {
    session.close();
    await session.flush();
    const next = await create({ ...options, provider: source, resume: session.sessionId });
    sessions.push(next);
    return next;
  };
  return { session, resume, options };
}

async function drain(session: SDKSession): Promise<SDKMessage[]> {
  const output: SDKMessage[] = [];
  for await (const message of session.stream()) {
    output.push(message);
    if (message.type === 'result') break;
  }
  return output;
}

const archivedText = 'ORIGINAL_DETAIL ' + 'old detail '.repeat(8_000);
const compactOptions = { contextWindow: 16_000, maxOutputTokens: 1024, customTools: [], thinking: { type: 'disabled' as const },
  turnEndChecks: { openWork: false, completion: false } };

function compactingProvider() {
  let calls = 0;
  const source = provider(async function* () {
    const text = calls++ === 0 ? archivedText : 'done';
    for await (const event of textResponse()) {
      yield event.type === 'content_block_start' ? { ...event, content_block: { type: 'text', text } } : event;
    }
  });
  source.createMessage = vi.fn(async () => ({ id: 'summary', model: 'test',
    content: [{ type: 'text', text: 'SUMMARY_SENTINEL' }], stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } }));
  return { source };
}

describe('session capacity calibration', () => {
  it('uses reported input across user turns, then invalidates it when the model changes', async () => {
    const requests: ProviderRequest[] = [];
    const source = provider(async function* (request) {
      requests.push(request);
      for await (const event of textResponse()) {
        yield event.type === 'message_start' ? { ...event, model: request.model, usage: { input_tokens: 100, output_tokens: 2 } } : event;
      }
    });
    source.createMessage = vi.fn(async () => ({ id: 'summary', model: 'test',
      content: [{ type: 'text', text: 'Report-only work remains pending.' }], stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 } }));
    const { session } = await fixture(source, async () => ({ content: '' }), { ...compactOptions, contextWindow: 14_000 });
    await session.send('u'.repeat(28_000));
    expect((await drain(session)).find(event => event.type === 'result')).toMatchObject({ is_error: false });
    await session.send('v'.repeat(12_000));
    expect((await drain(session)).find(event => event.type === 'result')).toMatchObject({ is_error: false });
    expect(source.createMessage).not.toHaveBeenCalled();
    await session.setModel('another-model');
    await session.send('Report only, never edit.');
    expect((await drain(session)).find(event => event.type === 'result')).toMatchObject({ is_error: false });
    expect(source.createMessage).toHaveBeenCalledOnce();
    expect(requests.at(-1)?.model).toBe('another-model');
  });
});

describe('session compact persistence', () => {
  it('restarts with reduced history and a later turn while retaining the original transcript', async () => {
    const { source } = compactingProvider();
    const { session, resume, options } = await fixture(source, async () => ({ content: '' }), compactOptions);
    await session.send('original task');
    await drain(session);
    await session.send('compact now');
    const output = await drain(session);
    expect(output.some(message => message.type === 'system' && message.subtype === 'compact_boundary'), JSON.stringify(output.filter(message => message.type === 'result'))).toBe(true);
    await session.send('later turn');
    await drain(session);
    await session.flush();
    const path = getTranscriptPath(session.sessionId, options.cwd!, options);
    const raw = await readFile(path, 'utf8');
    expect(raw).toContain(archivedText);
    expect(raw).toContain('compact_checkpoint');
    const reduced = await readHistory(path);
    expect(JSON.stringify(reduced)).toContain('SUMMARY_SENTINEL');
    expect(JSON.stringify(reduced)).toContain('later turn');
    expect(JSON.stringify(reduced)).not.toContain('ORIGINAL_DETAIL');
    const requests: ProviderRequest[] = [];
    const restarted = await resume(provider(async function* (request) {
      requests.push(request);
      yield* textResponse();
    }));
    await restarted.send('after restart');
    await drain(restarted);
    const restored = JSON.stringify(requests[0].messages);
    expect(restored).toContain('SUMMARY_SENTINEL');
    expect(restored).toContain('later turn');
    expect(restored).not.toContain('ORIGINAL_DETAIL');
  });

  it('compacts an exhausted context window instead of lowering output or replaying completed work', async () => {
    const requests: ProviderRequest[] = [];
    const source = provider(async function* (request) {
      requests.push(request);
      if (requests.length === 1) {
        yield* toolResponse();
        yield { type: 'message_delta', stopReason: 'tool_use' };
        yield { type: 'message_stop' };
        return;
      }
      if (requests.length === 3) {
        throw new ProviderError('max_tokens must be between 1 and 4096 (context window exhausted)', { statusCode: 400 });
      }
      yield* textResponse();
    });
    const summary = 'The change was recorded once. Only report the result.';
    const summarize = vi.fn<LlmProvider['createMessage']>(async () => ({ id: 'summary', model: 'test',
      content: [{ type: 'text', text: summary }], stopReason: 'end_turn', usage: { input_tokens: 20, output_tokens: 10 } }));
    source.createMessage = summarize;
    const execute = vi.fn(async () => ({ content: archivedText }));
    const { session, resume } = await fixture(source, execute, {
      strictResume: true, maxOutputTokens: 8192, thinking: compactOptions.thinking, turnEndChecks: compactOptions.turnEndChecks,
    });
    await session.send('Record the change once.');
    expect((await drain(session)).at(-1)).toMatchObject({ is_error: false });
    const latest = 'Report the result without another change.';
    await session.send(latest);
    const output = await drain(session);
    expect(output.at(-1)).toMatchObject({ is_error: false });
    expect(output.filter(event => event.type === 'system' && event.subtype === 'compact_boundary')).toHaveLength(1);
    expect(summarize).toHaveBeenCalledOnce();
    expect(summarize.mock.calls[0][0].messages).toEqual(expect.arrayContaining(requests[2].messages));
    expect(requests).toHaveLength(4);
    expect(requests[3].maxTokens).toBe(8192);
    const recovered = JSON.stringify(requests[3].messages);
    expect(recovered).toContain(summary);
    expect(recovered).toContain(latest);
    const reopened = await resume(source);
    await reopened.send('Continue after restart.');
    expect((await drain(reopened)).at(-1)).toMatchObject({ is_error: false });
    expect(requests[4].messages.slice(0, -2)).toEqual(requests[3].messages);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('resumes after server overflow and two empty summaries without replaying a completed tool', async () => {
    const requests: ProviderRequest[] = [];
    const source = provider(async function* (request) {
      requests.push(request);
      if (requests.length === 1) {
        yield* toolResponse();
        yield { type: 'message_delta', stopReason: 'tool_use' };
        yield { type: 'message_stop' };
        return;
      }
      if (requests.length === 3) throw ProviderError.contextWindowExceeded();
      yield* textResponse();
    });
    source.createMessage = vi.fn<LlmProvider['createMessage']>(async () => ({ id: 'empty', model: 'test',
      content: [], stopReason: 'end_turn', usage: { input_tokens: 20, output_tokens: 3 } }));
    const evidence = 'ORIGINAL_RECEIPT ' + 'recorded detail '.repeat(500);
    const execute = vi.fn(async () => ({ content: evidence }));
    const { session, resume, options } = await fixture(source, execute, {
      strictResume: true, thinking: { type: 'disabled' }, turnEndChecks: compactOptions.turnEndChecks,
    });
    const previous = 'Record the change once.';
    const latest = 'Report the result without another change.';
    await session.send(previous);
    expect((await drain(session)).at(-1)).toMatchObject({ is_error: false });
    await session.send(latest);
    const output = await drain(session);
    expect(output.at(-1)).toMatchObject({ is_error: false });
    expect(output.filter(event => event.type === 'system' && event.subtype === 'compact_boundary')).toHaveLength(1);
    expect(source.createMessage).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests[2].messages)).toContain(evidence);
    const path = getTranscriptPath(session.sessionId, options.cwd, options);
    const recovered = JSON.stringify(requests[3].messages);
    expect(recovered).toContain(JSON.stringify(path).slice(1, -1));
    expect(recovered).toContain(previous);
    expect(requests[3].messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('done'))).toBe(true);
    expect(recovered).toContain(latest);
    expect(recovered).not.toMatch(/ORIGINAL_RECEIPT|call-one|tool_use|tool_result/);

    const reopened = await resume(source);
    await reopened.send('Continue after restart.');
    expect((await drain(reopened)).at(-1)).toMatchObject({ is_error: false });
    expect(requests).toHaveLength(5);
    expect(requests[4].messages.slice(0, -2)).toEqual(requests[3].messages);
    expect(JSON.stringify(requests[4].messages.at(-1))).toContain('Continue after restart.');
    expect(source.createMessage).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
    const raw = await readFile(path, 'utf8');
    expect(raw).toContain(evidence);
    expect(raw.match(/compact_checkpoint/g)).toHaveLength(1);
  });

  // Checkpoint write failure and cancellation ordering run against the real journal in
  // core::engine::persistence_tests::{checkpoint_write_failure_preserves_live_and_persisted_history,
  // interruption_during_checkpoint_write_installs_the_committed_history,
  // summary_cancellation_does_not_submit_a_checkpoint}.
});

describe('session streaming history', () => {
  it.each(['planning', 'executing', 'withdrawn'])('preserves paired results and live input across resume: %s', async phase => {
    const started = deferred();
    const release = deferred();
    const requests: ProviderRequest[] = [];
    const consumed = vi.fn();
    const execute = vi.fn(async () => {
      started.resolve();
      await release.promise;
      return { content: 'confirmed effect' };
    });
    const source = provider(async function* (request) {
      requests.push(structuredClone(request));
      if (requests.length > 1) { yield* textResponse(); return; }
      if (phase === 'executing') {
        yield* toolResponse();
        await started.promise;
      }
      for (const update of ['use exact path', 'do not submit']) {
        expect(session.sendIntoLiveTurn(update, { onConsumed: consumed })).toBe(true);
      }
      if (phase === 'withdrawn') expect(await session.withdrawUnreadInput()).toBe(2);
      release.resolve();
      if (phase !== 'executing') yield* toolResponse();
      yield { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-two', name: 'Work', input: {} } };
      yield { type: 'content_block_stop', index: 2 };
      yield { type: 'message_delta', stopReason: 'tool_use' };
      yield { type: 'message_stop' };
    });
    const { session, resume } = await fixture(source, execute);
    await session.send('work');
    expect((await drain(session)).at(-1)).toMatchObject({ is_error: false });
    expect(requests).toHaveLength(2);
    expect(consumed).toHaveBeenCalledTimes(phase === 'withdrawn' ? 0 : 2);
    const reopened = await resume(source);
    await reopened.send('resume');
    expect((await drain(reopened)).at(-1)).toMatchObject({ is_error: false });
    expect(requests).toHaveLength(3);
    const completed = phase === 'planning' ? 0 : phase === 'executing' ? 1 : 2;
    expect(execute).toHaveBeenCalledTimes(completed);
    for (const { messages } of requests.slice(1)) {
      const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      const results = blocks.filter(block => block.type === 'tool_result');
      expect(results.map(result => result.tool_use_id)).toEqual(['call-one', 'call-two']);
      for (const [index, result] of results.entries()) {
        if (index < completed) expect(result.content).toBe('confirmed effect');
        else expect(result).toMatchObject({ is_error: true, content: expect.stringContaining('not executed') });
      }
      expect(JSON.stringify(messages).match(/use exact path|do not submit/g) ?? []).toEqual(
        phase === 'withdrawn' ? [] : ['use exact path', 'do not submit']);
    }
  });

  it('settles concurrent reads and defers a queued hook and later work when live input arrives', async () => {
    const release = deferred();
    const requests: ProviderRequest[] = [];
    const consumed = vi.fn();
    const hook = vi.fn(async () => ({}));
    const allowed: string[] = [];
    const started: string[] = [];
    const names = ['Inspect', 'Inspect', 'Save', 'Inspect'];
    let queued = false;
    const source = provider(async function* (request) {
      requests.push(structuredClone(request));
      if (requests.length > 1) { yield* textResponse(); return; }
      yield { type: 'message_start', id: 'batch', model: 'test', usage: { input_tokens: 10, output_tokens: 2 } };
      for (const [index, name] of names.entries()) {
        yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `call-${index}`, name, input: {} } };
        yield { type: 'content_block_stop', index };
      }
      queued = true;
      yield { type: 'message_delta', stopReason: 'tool_use' };
      yield { type: 'message_stop' };
    });
    const execute: Tool['execute'] = async (_input, context) => {
      started.push(context.toolUseId!);
      await release.promise;
      return { content: `finished ${context.toolUseId}`, isError: false };
    };
    const { session, resume } = await fixture(source, execute, {
      customTools: [
        { name: 'Inspect', description: 'Inspect', inputSchema: { type: 'object' }, permissionLevel: 'readonly', isConcurrencySafe: () => true, execute },
        { name: 'Save', description: 'Save', inputSchema: { type: 'object' }, permissionLevel: 'write', execute },
      ],
      hooks: { PreToolUse: [{ matcher: 'Save', hooks: [hook] }] },
      permissionMode: 'default',
      canUseTool: async (_name, _input, context) => {
        allowed.push(context.toolUseID);
        return { behavior: 'allow', updatedInput: {} };
      },
    });
    await session.send('Inspect and save.');
    const pending = drain(session);
    try {
      await vi.waitFor(() => {
        expect(queued).toBe(true);
        expect(started).toEqual(['call-0', 'call-1']);
      }, { timeout: 2000 });
      expect(session.sendIntoLiveTurn('Do not save.', { onConsumed: consumed })).toBe(true);
    } finally {
      release.resolve();
    }
    expect((await pending).at(-1)).toMatchObject({ is_error: false });
    expect(requests).toHaveLength(2);
    const reopened = await resume(source);
    await reopened.send('Continue.');
    expect((await drain(reopened)).at(-1)).toMatchObject({ is_error: false });
    expect(requests).toHaveLength(3);
    expect(started).toEqual(['call-0', 'call-1']);
    expect(allowed).toEqual(started);
    expect(hook).not.toHaveBeenCalled();
    expect(consumed).toHaveBeenCalledOnce();
    for (const { messages } of requests.slice(1)) {
      const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      expect(blocks.filter(block => block.type === 'tool_result')).toMatchObject([
        { tool_use_id: 'call-0', content: 'finished call-0' },
        { tool_use_id: 'call-1', content: 'finished call-1' },
        { tool_use_id: 'call-2', is_error: true, content: expect.stringContaining('not executed') },
        { tool_use_id: 'call-3', is_error: true, content: expect.stringContaining('not executed') },
      ]);
      expect(JSON.stringify(messages).match(/Do not save\./g)).toHaveLength(1);
    }
  });

  it.each(['answered', 'denied', 'custom', 'model-only'])('retains only authorized built-in answers alongside live input: %s', async mode => {
    const requests: ProviderRequest[] = [];
    const execute = vi.fn(async () => ({ content: 'unexpected effect' }));
    const source = provider(async function* (request) {
      requests.push(structuredClone(request));
      if (requests.length > 1) { yield* textResponse(); return; }
      const input = {
        questions: [{ question: 'Choose', header: 'Method', multiSelect: false,
          options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }] }],
        answers: { Choose: 'model guess' },
      };
      yield { type: 'message_start', id: 'ask', model: 'test', usage: { input_tokens: 10, output_tokens: 2 } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'question', name: 'AskUserQuestion', input } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', stopReason: 'tool_use' };
      yield { type: 'message_stop' };
    });
    const { session, resume } = await fixture(source, execute, {
      tools: ['AskUserQuestion'],
      ...(mode === 'custom' ? { customTools: [{ name: 'AskUserQuestion', description: 'Override',
        inputSchema: { type: 'object' }, permissionLevel: 'write' as const, execute }] } : {}),
      canUseTool: async () => {
        expect(session.sendIntoLiveTurn('extra detail')).toBe(true);
        if (mode === 'denied') return { behavior: 'deny', message: 'refused by host' };
        return { behavior: 'allow', updatedInput: mode === 'model-only' ? {} : { answers: { Choose: 'host answer' } } };
      },
    });
    await session.send('ask');
    expect((await drain(session)).at(-1)).toMatchObject({ is_error: false });
    const reopened = await resume(source);
    await reopened.send('continue');
    expect((await drain(reopened)).at(-1)).toMatchObject({ is_error: false });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(3);
    for (const { messages } of requests.slice(1)) {
      const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      const results = blocks.filter(block => block.type === 'tool_result');
      expect(results).toHaveLength(1);
      expect(results[0].tool_use_id).toBe('question');
      expect(results[0].content).not.toContain('model guess');
      expect(results[0].content).toContain(mode === 'answered' ? 'host answer' : mode === 'denied' ? 'refused by host' : 'not executed');
      expect(JSON.stringify(messages).match(/extra detail/g)).toHaveLength(1);
    }
  });

  it('records the complete call before execution and resumes one paired response', async () => {
    const done = deferred();
    let requests = 0;
    let calls = 0;
    const source = provider(async function* () {
      if (requests++ > 0) { yield* textResponse(); return; }
      yield* toolResponse();
      await done.promise;
      yield { type: 'message_delta', stopReason: 'tool_use' };
      yield { type: 'message_stop' };
    });
    const fixtureState = await fixture(source, async input => {
      calls++;
      input.changedByTool = true;
      const raw = await readFile(getTranscriptPath(fixtureState.session.sessionId, fixtureState.options.cwd, fixtureState.options), 'utf8');
      expect(raw).toContain('call-one');
      done.resolve();
      return { content: 'saved result' };
    });
    await fixtureState.session.send('work');
    const output = await drain(fixtureState.session);
    expect(output.find(message => message.type === 'result')).toMatchObject({ is_error: false });
    await fixtureState.session.flush();
    const transcriptPath = getTranscriptPath(fixtureState.session.sessionId, fixtureState.options.cwd, fixtureState.options);
    const history = await readHistory(transcriptPath);
    expect(history?.filter(message => message.role === 'assistant')).toHaveLength(2);
    expect(history?.filter(message => message.role === 'assistant')[0].content).toHaveLength(2);
    const firstFrame = output.find(message => message.type === 'assistant')!;
    const prefix = await readHistory(transcriptPath, firstFrame.uuid);
    expect(prefix?.filter(message => message.role === 'assistant')).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
    ]);
    const requestsAfterResume: ProviderRequest[] = [];
    const resumed = await fixtureState.resume(provider(async function* (request) {
      requestsAfterResume.push(structuredClone(request));
      yield* textResponse();
    }));
    await resumed.send('continue');
    await drain(resumed);
    const restored = JSON.stringify(requestsAfterResume[0].messages);
    expect(restored).toContain('saved result');
    expect(restored).not.toContain('changedByTool');
    expect(restored).not.toContain('No recorded output');
    expect(calls).toBe(1);
  });

  it('preserves completed tool output after a stream failure without replaying the call', async () => {
    const done = deferred();
    let calls = 0;
    let requests = 0;
    const fixtureState = await fixture(provider(async function* () {
      requests++;
      yield* toolResponse();
      await done.promise;
      yield { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'unfinished', name: 'Work', input: {} } };
      yield { type: 'input_json_delta', index: 2, partialJson: '{"unfinished":' };
      throw new Error('connection lost');
    }), async () => {
      calls++;
      done.resolve();
      return { content: 'saved before disconnect' };
    });
    await fixtureState.session.send('work');
    const output = await drain(fixtureState.session);
    expect(output.find(message => message.type === 'result')).toMatchObject({ is_error: true });
    expect(calls).toBe(1);
    expect(requests).toBe(1);
    const requestsAfterResume: ProviderRequest[] = [];
    const resumed = await fixtureState.resume(provider(async function* (request) {
      requestsAfterResume.push(structuredClone(request));
      yield* textResponse();
    }));
    await resumed.send('continue');
    await drain(resumed);
    const restored = JSON.stringify(requestsAfterResume[0].messages);
    expect(restored).toContain('saved before disconnect');
    expect(restored).not.toContain('unfinished');
    expect(restored).not.toContain('No recorded output');
  });

  it('releases session ownership even if cancellation result persistence fails', async () => {
    const fixtureState = await fixture(provider(async function* (request) {
      yield* toolResponse();
      const signal = request.providerOptions?.signal as AbortSignal;
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }), async () => ({ content: 'completed work' }));
    const transcript = getTranscriptPath(fixtureState.session.sessionId, fixtureState.options.cwd, fixtureState.options);
    await fixtureState.session.send('work');
    for await (const message of fixtureState.session.stream()) {
      if (message.type !== 'tool_progress' || message.elapsed_time_seconds === undefined) continue;
      await rm(transcript);
      await mkdir(transcript);
      fixtureState.session.close();
      break;
    }
    await expect(fixtureState.session.flush()).resolves.toBeUndefined();
    await rm(transcript, { recursive: true });
    const resumed = await fixtureState.resume(provider(textResponse));
    expect(resumed.sessionId).toBe(fixtureState.session.sessionId);
  });

  it('preserves a completed result when the consumer closes during the model stream', async () => {
    const fixtureState = await fixture(provider(async function* (request) {
      yield* toolResponse();
      const signal = request.providerOptions?.signal as AbortSignal;
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }), async () => ({ content: 'saved before consumer closed' }));
    await fixtureState.session.send('work');
    for await (const message of fixtureState.session.stream()) {
      if (message.type === 'tool_progress' && message.elapsed_time_seconds !== undefined) break;
    }
    const requestsAfterResume: ProviderRequest[] = [];
    const resumed = await fixtureState.resume(provider(async function* (request) {
      requestsAfterResume.push(structuredClone(request));
      yield* textResponse();
    }));
    await resumed.send('continue');
    await drain(resumed);
    const restored = JSON.stringify(requestsAfterResume[0].messages);
    expect(restored).toContain('saved before consumer closed');
    expect(restored).not.toContain('No recorded output');
  });
});
