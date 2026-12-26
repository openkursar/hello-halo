/**
 * Unit tests for the V2Session (createSession).
 *
 * Uses scripted providers and a loopback HTTP fixture.
 * Validates the multi-turn lifecycle, message accumulation,
 * SDKMessage shapes, and session control methods.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSession } from '../../index.js';
import type { SDKSession } from '../../contracts/core/session.js';
import type { SDKMessage } from '../../contracts/core/query-types.js';
import type {
  LlmProvider,
  ProviderRequest,
  ProviderResponse,
  StreamEvent,
  ProviderCapabilities,
  UsageInfo,
} from '../../types/provider.js';
import { ProviderError } from '../../utils/errors.js';
import { providerHttpFixture } from '../llm/test-http.fixture.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUsage(input = 10, output = 20): UsageInfo {
  return { input_tokens: input, output_tokens: output };
}

let testConfigDir: string;
const sessions = new Set<SDKSession>();

beforeEach(() => {
  testConfigDir = mkdtempSync(join(tmpdir(), 'sdk-session-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', testConfigDir);
});

afterEach(async () => {
  try {
    await Promise.all(Array.from(sessions, session => session[Symbol.asyncDispose]()));
  } finally {
    sessions.clear();
    vi.unstubAllEnvs();
    await rm(testConfigDir, { recursive: true, force: true });
  }
});

const TEST_CAPS: ProviderCapabilities = {
  streaming: true,
  toolCalling: true,
  thinking: false,
  imageInput: false,
  pdfInput: false,
  audioInput: false,
  videoInput: false,
  caching: false,
  systemPromptStyle: 'top_level',
};

/** Build a mock provider that returns fixed text responses. */
function makeMockProvider(responses: string[]): LlmProvider {
  let callIndex = 0;

  return {
    id: 'mock',
    name: 'Mock',
    capabilities: () => TEST_CAPS,
    async createMessage(_req: ProviderRequest): Promise<ProviderResponse> {
      const text = responses[Math.min(callIndex++, responses.length - 1)];
      return {
        id: `msg_${randomUUID()}`,
        content: [{ type: 'text', text }],
        stopReason: 'end_turn',
        usage: makeUsage(),
        model: 'test-model',
      };
    },
    async *createMessageStream(
      _req: ProviderRequest,
    ): AsyncGenerator<StreamEvent, void, undefined> {
      const text = responses[Math.min(callIndex++, responses.length - 1)];
      yield { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      yield { type: 'text_delta', index: 0, text };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', stopReason: 'end_turn', usage: makeUsage() };
      yield { type: 'message_stop' };
    },
  };
}

/** Create a minimal session for testing. */
async function makeSession(
  provider: LlmProvider,
  overrides: Record<string, unknown> = {},
  create = createSession,
): Promise<SDKSession> {
  const session = await create({
    provider,
    model: 'test-model',
    maxTurns: 5,
    cwd: tmpdir(),
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    systemPrompt: 'Test assistant.',
    ...overrides,
  } as Parameters<typeof createSession>[0]);
  sessions.add(session);
  return session;
}

/** Drain one turn from session.stream() until result message. */
async function drainTurn(session: SDKSession): Promise<SDKMessage[]> {
  const messages: SDKMessage[] = [];
  for await (const msg of session.stream()) {
    messages.push(msg);
    if (msg.type === 'result') break;
    if (messages.length > 200) throw new Error('A session turn exceeded 200 messages');
  }
  expect(messages.at(-1)?.type, 'session ended without a result').toBe('result');
  return messages;
}

/** Find first message of given type+subtype. */
function findFirst(msgs: SDKMessage[], type: string, subtype?: string): SDKMessage | undefined {
  return msgs.find((m) => {
    if (m.type !== type) return false;
    if (subtype !== undefined) {
      return (m as unknown as Record<string, unknown>).subtype === subtype;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

describe('createSession — basic send/stream flow', () => {
  it('offers scoped collaboration without a configurable execution catalog', async () => {
    const provider = makeMockProvider(['Tools received.']);
    const stream = vi.spyOn(provider, 'createMessageStream');
    const session = await makeSession(provider, { persistSession: false });
    try {
      await session.send('Inspect the requested changes.');
      const messages = await drainTurn(session);
      expect(findFirst(messages, 'result')).toMatchObject({ is_error: false });
      expect(findFirst(messages, 'system', 'init')).not.toHaveProperty('agents');
      const request = stream.mock.calls[0][0];
      expect(request.tools?.find(tool => tool.name === 'Agent')).toBeUndefined();
      const spawn = request.tools?.find(tool => tool.name === 'mcp__halo-team__spawn_agent');
      expect(spawn).toBeDefined();
      expect(spawn!.input_schema).toMatchObject({ required: ['prompt'] });
      expect(Object.keys(spawn!.input_schema.properties ?? {})).not.toContain('model');
    } finally {
      session.close();
      await session.flush();
    }
  });

  it('keeps empty history unchanged when manual compaction has nothing to summarize', async () => {
    const provider = makeMockProvider(['unused']);
    const stream = vi.spyOn(provider, 'createMessageStream');
    const session = await makeSession(provider, { persistSession: false });
    try {
      await session.send('/compact');
      const messages = await drainTurn(session);
      expect(findFirst(messages, 'result')).toMatchObject({
        is_error: false,
        subtype: 'success',
        num_turns: 0,
        result: expect.stringContaining('kept unchanged'),
      });
      expect(stream).not.toHaveBeenCalled();
      expect(messages.some(message => message.type === 'system' && message.subtype === 'compact_boundary')).toBe(false);
    } finally {
      session.close();
    }
  });

  it('emits system:init on first turn', async () => {
    const session = await makeSession(makeMockProvider(['hello']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const init = findFirst(msgs, 'system', 'init');
      expect(init, 'system:init must be emitted').toBeDefined();
    } finally {
      session.close();
    }
  });

  it('emits result message after response', async () => {
    const session = await makeSession(makeMockProvider(['hello']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const result = findFirst(msgs, 'result');
      expect(result).toBeDefined();
      const r = result as unknown as Record<string, unknown>;
      expect(r.is_error).toBe(false);
      expect(typeof r.session_id).toBe('string');
      expect(typeof r.result).toBe('string');
    } finally {
      session.close();
    }
  });

  it('emits session_state_changed:idle after result', async () => {
    const session = await makeSession(makeMockProvider(['hello']));
    try {
      await session.send('hi');
      const boundaries = [];
      for await (const msg of session.stream()) {
        if (msg.type === 'result') boundaries.push(msg.subtype);
        if (msg.type === 'system' && msg.subtype === 'session_state_changed') boundaries.push(msg.state);
      }
      expect(boundaries).toEqual(['running', 'success', 'idle']);
    } finally {
      session.close();
    }
  });

  it('session_id is a stable UUID', async () => {
    const session = await makeSession(makeMockProvider(['hi']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const result = findFirst(msgs, 'result') as unknown as Record<string, unknown> | undefined;
      const sessionId = result?.session_id as string | undefined;
      expect(typeof sessionId).toBe('string');
      expect(sessionId!.length).toBeGreaterThan(0);
      // All messages share the same session_id
      for (const msg of msgs) {
        const m = msg as unknown as Record<string, unknown>;
        if (m.session_id !== undefined) {
          expect(m.session_id).toBe(sessionId);
        }
      }
    } finally {
      session.close();
    }
  });

  it('all messages have a uuid field', async () => {
    const session = await makeSession(makeMockProvider(['hi']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      for (const msg of msgs) {
        const m = msg as unknown as Record<string, unknown>;
        expect(typeof m.uuid, `${msg.type} message missing uuid`).toBe('string');
      }
    } finally {
      session.close();
    }
  });

  it('init message has required init fields', async () => {
    const session = await makeSession(makeMockProvider(['hello']));
    try {
      await session.send('ping');
      const msgs = await drainTurn(session);
      const init = findFirst(msgs, 'system', 'init') as unknown as Record<string, unknown> | undefined;
      expect(init).toBeDefined();
      expect(typeof init!.cwd).toBe('string');
      expect(typeof init!.model).toBe('string');
      expect(Array.isArray(init!.tools)).toBe(true);
      expect(init!.permissionMode).toBe('bypassPermissions');
      expect(Array.isArray(init!.mcp_servers)).toBe(true);
    } finally {
      session.close();
    }
  });
});

describe('createSession — multi-turn state', () => {
  it('emits system:init on every turn', async () => {
    const session = await makeSession(makeMockProvider(['turn1', 'turn2']));
    try {
      await session.send('a');
      const t1 = await drainTurn(session);
      expect(findFirst(t1, 'system', 'init')).toBeDefined();

      await session.send('b');
      const t2 = await drainTurn(session);
      expect(findFirst(t2, 'system', 'init'), 'system:init must appear on turn 2').toBeDefined();
    } finally {
      session.close();
    }
  });

  it('session_id is consistent across turns', async () => {
    const session = await makeSession(makeMockProvider(['r1', 'r2']));
    try {
      await session.send('x');
      const t1 = await drainTurn(session);
      const sid1 = (findFirst(t1, 'result') as unknown as Record<string, unknown>)?.session_id as string;

      await session.send('y');
      const t2 = await drainTurn(session);
      const sid2 = (findFirst(t2, 'result') as unknown as Record<string, unknown>)?.session_id as string;

      expect(sid1).toBe(session.sessionId);
      expect(sid1).toBe(sid2);
    } finally {
      session.close();
    }
  });

  it('accumulates message history across turns (provider sees prior context)', async () => {
    const requestHistory: ProviderRequest[] = [];
    const provider: LlmProvider = {
      id: 'spy',
      name: 'Spy',
      capabilities: () => TEST_CAPS,
      async createMessage(req: ProviderRequest): Promise<ProviderResponse> {
        requestHistory.push(req);
        return {
          id: `msg_${randomUUID()}`,
          content: [{ type: 'text', text: `ok-${requestHistory.length}` }],
          stopReason: 'end_turn',
          usage: makeUsage(),
          model: 'test-model',
        };
      },
      async *createMessageStream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
        requestHistory.push(req);
        yield { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() };
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        yield { type: 'text_delta', index: 0, text: `ok-${requestHistory.length}` };
        yield { type: 'content_block_stop', index: 0 };
        yield { type: 'message_delta', stopReason: 'end_turn', usage: makeUsage() };
        yield { type: 'message_stop' };
      },
    };

    const session = await makeSession(provider);
    try {
      await session.send('first message');
      await drainTurn(session);

      await session.send('second message');
      await drainTurn(session);

      expect(requestHistory).toHaveLength(2);
      expect(requestHistory[1].messages.slice(-3)).toMatchObject([
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok-1' }] },
        { role: 'user', content: 'second message' },
      ]);
    } finally {
      session.close();
    }
  });

  it('reports error_max_turns instead of starting a second request after the last allowed tool', async () => {
    const provider = makeMockProvider(['unexpected continuation']);
    const stream = vi.spyOn(provider, 'createMessageStream').mockImplementationOnce(async function* () {
      yield { type: 'message_start', id: 'first', model: 'test-model', usage: makeUsage() };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'check', name: 'Check', input: {} } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', stopReason: 'tool_use', usage: makeUsage() };
      yield { type: 'message_stop' };
    });
    const execute = vi.fn(async () => ({ content: 'checked', isError: false }));
    const session = await makeSession(provider, { maxTurns: 1, tools: [], persistSession: false,
      customTools: [{ name: 'Check', description: 'Check status', inputSchema: { type: 'object' }, permissionLevel: 'readonly', execute }],
    });
    try {
      await session.send('check');
      const messages = await drainTurn(session);
      expect(execute).toHaveBeenCalledOnce();
      expect(stream).toHaveBeenCalledOnce();
      expect(messages.find(m => m.type === 'user')?.message.content).toMatchObject([
        { type: 'tool_result', tool_use_id: 'check', content: 'checked' },
      ]);
      expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 1 });
    } finally {
      await session[Symbol.asyncDispose]();
    }
  });
});

describe('createSession — send() input shapes', () => {
  it.each([
    { shape: 'plain string', input: 'ping', expected: 'ping' },
    { shape: 'direct message', input: { role: 'user', content: 'direct message' }, expected: 'direct message' },
    { shape: 'text envelope', input: { type: 'user', message: { role: 'user', content: 'envelope content' } }, expected: 'envelope content' },
    { shape: 'block envelope', input: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'block content' }] } },
      expected: [{ type: 'text', text: 'block content' }] },
  ])('forwards the $shape as user content', async ({ input, expected }) => {
    const provider = makeMockProvider(['pong']);
    const stream = vi.spyOn(provider, 'createMessageStream');
    const session = await makeSession(provider, { persistSession: false });
    try {
      await session.send(input);
      const messages = await drainTurn(session);
      expect(stream).toHaveBeenCalledOnce();
      expect(stream.mock.calls[0][0].messages.at(-1)).toMatchObject({ role: 'user', content: expected });
      expect(messages.at(-1)).toMatchObject({ is_error: false, result: 'pong' });
    } finally {
      await session[Symbol.asyncDispose]();
    }
  });
});

describe('createSession — session control', () => {
  it('setModel() updates model for subsequent turns', async () => {
    const requestHistory: string[] = [];
    const provider: LlmProvider = {
      id: 'spy',
      name: 'Spy',
      capabilities: () => TEST_CAPS,
      async createMessage(req: ProviderRequest): Promise<ProviderResponse> {
        requestHistory.push(req.model);
        return {
          id: `msg_${randomUUID()}`,
          content: [{ type: 'text', text: 'ok' }],
          stopReason: 'end_turn',
          usage: makeUsage(),
          model: req.model,
        };
      },
      async *createMessageStream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
        requestHistory.push(req.model);
        yield { type: 'message_start', id: `msg_${randomUUID()}`, model: req.model, usage: makeUsage() };
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        yield { type: 'text_delta', index: 0, text: 'ok' };
        yield { type: 'content_block_stop', index: 0 };
        yield { type: 'message_delta', stopReason: 'end_turn', usage: makeUsage() };
        yield { type: 'message_stop' };
      },
    };

    const session = await makeSession(provider, { model: 'model-a' });
    try {
      await session.send('hi');
      await drainTurn(session);

      await session.setModel('model-b');
      await session.send('hi');
      await drainTurn(session);

      expect(requestHistory).toEqual(['model-a', 'model-b']);
    } finally {
      session.close();
    }
  });

  it('selects the built-in Bash wording for the exact model and restores it after switching back', async () => {
    const provider = makeMockProvider(['ok']);
    const stream = vi.spyOn(provider, 'createMessageStream');
    const model = 'deepseek-v4.1-flash';
    const session = await makeSession(provider, { model, persistSession: false, tools: ['Read', 'Bash'] });
    try {
      for (const next of [model, `${model}-fast`, 'glm-5.3-flash', model]) {
        if (stream.mock.calls.length) await session.setModel(next);
        await session.send('Hello');
        expect(findFirst(await drainTurn(session), 'result')).toMatchObject({ is_error: false });
        expect(stream.mock.calls.at(-1)?.[0].model).toBe(next);
      }
      const [initial, fast, glm, restored] = stream.mock.calls.map(([request]) => request.tools!);
      expect(fast).toEqual(glm);
      expect(restored).toEqual(initial);
      const wording = initial.find(tool => tool.name === 'Bash')!.description;
      expect(wording).toContain('Grep for text (including context)');
      expect(fast.find(tool => tool.name === 'Bash')!.description).not.toEqual(wording);
      expect(initial).toEqual(fast.map(tool => tool.name === 'Bash' ? { ...tool, description: wording } : tool));
    } finally {
      session.close();
      await session.flush();
    }
  });

  it('interrupt() during idle stream exits cleanly', async () => {
    const session = await makeSession(makeMockProvider(['done']));
    try {
      // Complete one full turn
      await session.send('hi');
      await drainTurn(session);

      const pending = session.stream().next();
      await session.interrupt();
      await expect(pending).resolves.toMatchObject({ done: true });
      expect(session.hasPendingInput()).toBe(false);
    } finally {
      session.close();
    }
  });

  it('close() stops the session: send() throws, stream() exits immediately', async () => {
    const session = await makeSession(makeMockProvider(['bye']));
    session.close();

    await expect(session.send('hi')).rejects.toThrow(/session is closed/i);
    await expect(session.stream().next()).rejects.toThrow(/session is closed/i);
    expect(session.sendIntoLiveTurn('too late')).toBe(false);
    await session.flush();
  });

  it('setPermissionMode() updates the config', async () => {
    const session = await makeSession(makeMockProvider(['ok']), { persistSession: false });
    try {
      for (const permissionMode of ['default', 'bypassPermissions'] as const) {
        await session.setPermissionMode(permissionMode);
        await session.send('hi');
        const msgs = await drainTurn(session);
        expect(findFirst(msgs, 'system', 'init')).toMatchObject({ permissionMode });
        expect(msgs.at(-1)).toMatchObject({ is_error: false });
      }
    } finally {
      await session[Symbol.asyncDispose]();
    }
  });

  it('[Symbol.asyncDispose] calls close()', async () => {
    const session = await makeSession(makeMockProvider(['ok']));
    await session[Symbol.asyncDispose]();
    await expect(session.send('hi')).rejects.toThrow(/session is closed/i);
    await expect(session.stream().next()).rejects.toThrow(/session is closed/i);
  });
});

describe('createSession — options forwarding', () => {
  it('custom sessionId is reflected in result message', async () => {
    const myId = randomUUID();
    const session = await makeSession(makeMockProvider(['ok']), { sessionId: myId });
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const result = findFirst(msgs, 'result') as unknown as Record<string, unknown> | undefined;
      expect(result?.session_id).toBe(myId);
    } finally {
      session.close();
    }
  });

  it('resolves provider from env.ANTHROPIC_API_KEY + env.ANTHROPIC_BASE_URL', async () => {
    const requests: Array<{ url: string; key: string | null; model: string }> = [];
    const fixture = await providerHttpFixture((url, options) => {
      requests.push({ url, key: new Headers(options.headers).get('x-api-key'), model: JSON.parse(String(options.body)).model });
      const events = [
        { type: 'message_start', message: { id: 'fixture', model: 'test-model', usage: makeUsage() } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'loopback response' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    try {
      const session = await createSession({
        model: 'test-model', cwd: tmpdir(), persistSession: false, settingSources: [], tools: [], collaboration: false,
        env: { ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: fixture.baseUrl },
      });
      try {
        await session.send('hi');
        const messages = await drainTurn(session);
        expect(messages.at(-1)).toMatchObject({ is_error: false, result: 'loopback response' });
        expect(requests).toEqual([{ url: `${fixture.baseUrl}/v1/messages`, key: 'fixture-key', model: 'test-model' }]);
      } finally {
        await session[Symbol.asyncDispose]();
      }
    } finally {
      await fixture.close();
    }
  });

  it('init message tools field contains built-in tool names', async () => {
    const session = await makeSession(makeMockProvider(['ok']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const init = findFirst(msgs, 'system', 'init') as unknown as Record<string, unknown> | undefined;
      // tools field in init message is string[] (tool names per SDK contract)
      const tools = init?.tools as string[] | undefined;
      expect(Array.isArray(tools)).toBe(true);
      // Built-in tools must be present
      expect(tools!.some((n) => ['Bash', 'Read', 'Write', 'Glob', 'Grep'].includes(n))).toBe(true);
    } finally {
      session.close();
    }
  });

  it('init message skills field is auto-discovered from disk when options.skills omitted', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'session-skills-'));
    mkdirSync(join(cwd, '.agents', 'skills'), { recursive: true });
    writeFileSync(join(cwd, '.agents', 'skills', 'disk-skill.md'), 'Do the thing.\n');
    const session = await makeSession(makeMockProvider(['ok']), { cwd });
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const init = findFirst(msgs, 'system', 'init') as unknown as Record<string, unknown> | undefined;
      expect(init).toBeDefined();
      expect(init?.skills).toContain('disk-skill');
    } finally {
      session.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('init message skills field uses explicit options.skills when provided', async () => {
    const session = await makeSession(makeMockProvider(['ok']), {
      skills: ['my-custom-skill', 'another-skill'],
    });
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const init = findFirst(msgs, 'system', 'init') as unknown as Record<string, unknown> | undefined;
      const skills = init?.skills as string[] | undefined;
      expect(skills).toEqual(['my-custom-skill', 'another-skill']);
    } finally {
      session.close();
    }
  });
});

describe('createSession — result message shape (SDK contract)', () => {
  it('success result has required fields', async () => {
    const session = await makeSession(makeMockProvider(['result text']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const result = findFirst(msgs, 'result') as unknown as Record<string, unknown> | undefined;
      expect(result).toBeDefined();
      expect(result!.is_error).toBe(false);
      expect(typeof result!.result).toBe('string');
      expect(typeof result!.session_id).toBe('string');
      expect(typeof result!.num_turns).toBe('number');
      expect(typeof result!.duration_ms).toBe('number');
    } finally {
      session.close();
    }
  });

  it('result has usage / cost fields', async () => {
    const session = await makeSession(makeMockProvider(['ok']));
    try {
      await session.send('hi');
      const msgs = await drainTurn(session);
      const result = findFirst(msgs, 'result') as unknown as Record<string, unknown> | undefined;
      expect(result).toMatchObject({
        is_error: false, usage: makeUsage(), total_cost_usd: 0,
        modelUsage: { 'test-model': { ...makeUsage(), total_cost_usd: 0 } },
      });
    } finally {
      session.close();
    }
  });
});

describe('createSession — concurrent stream guard', () => {
  it('hands pending input to the replacement reader exactly once without deadlocking', async () => {
    const provider = makeMockProvider(['hello']);
    const stream = vi.spyOn(provider, 'createMessageStream');
    const session = await makeSession(provider, { persistSession: false });
    try {
      await session.send('hi');
      const first = session.stream();
      const pending = first.next();
      const replacement = drainTurn(session);
      const [initial, messages] = await Promise.all([pending, replacement]);
      expect(initial.value?.type).not.toBe('result');
      await expect(first.next()).resolves.toMatchObject({ done: true });
      expect(stream).toHaveBeenCalledOnce();
      expect(stream.mock.calls[0][0].messages.at(-1)).toMatchObject({ role: 'user', content: 'hi' });
      expect(messages.at(-1)).toMatchObject({ subtype: 'success', result: 'hello', session_id: session.sessionId });
      expect(session.hasPendingInput()).toBe(false);
    } finally {
      await session[Symbol.asyncDispose]();
    }
  }, 5000);
});

describe('createSession — transcript persistence', () => {
  const testCwd = join(tmpdir(), `sdk-project-${randomUUID()}`);

  it('persists and resumes using only the session environment override', async () => {
    const { transcriptExists } = await import('./session-history.fixture.js');
    const env = { CLAUDE_CONFIG_DIR: join(testConfigDir, 'isolated') };
    const provider = makeMockProvider(['first answer', 'second answer']);
    const calls = vi.spyOn(provider, 'createMessageStream');
    const first = await makeSession(provider, { cwd: testCwd, env });
    await first.send('unique persisted history');
    await drainTurn(first);
    first.close();
    await first.flush();
    expect(transcriptExists(first.sessionId, testCwd, { env })).toBe(true);
    expect(transcriptExists(first.sessionId, testCwd)).toBe(false);
    const resumed = await makeSession(provider, { cwd: testCwd, env, resume: first.sessionId });
    try {
      await resumed.send('continue');
      await drainTurn(resumed);
      expect(JSON.stringify(calls.mock.calls.at(-1)?.[0].messages)).toContain('unique persisted history');
    } finally {
      resumed.close();
      await resumed.flush();
    }
  });

  it('shows a failed request to the host but never sends or resumes it as the model\'s reply', async () => {
    const env = { CLAUDE_CONFIG_DIR: join(testConfigDir, 'isolated') };
    const reason = 'Anthropic API error (403): OAuth authentication is currently not allowed for this organization.';
    const provider = makeMockProvider(['recovered answer']);
    const answer = provider.createMessageStream.bind(provider);
    const requests: ProviderRequest[] = [];
    let failing = true;
    provider.createMessageStream = async function* (req: ProviderRequest): AsyncGenerator<StreamEvent> {
      requests.push(req);
      if (failing) throw new ProviderError(reason, { statusCode: 403 });
      yield* answer(req);
    };
    const first = await makeSession(provider, { cwd: testCwd, env });
    await first.send('question before the failure');
    const failed = await drainTurn(first);
    expect(failed.find((m) => m.type === 'assistant')).toMatchObject({
      error: 'authentication_failed',
      message: { model: '<synthetic>', content: [{ type: 'text', text: reason }] },
    });

    failing = false;
    await first.send('question after recovery');
    await drainTurn(first);
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain(reason);
    first.close();
    await first.flush();

    const resumed = await makeSession(provider, { cwd: testCwd, env, resume: first.sessionId });
    try {
      await resumed.send('question after resume');
      await drainTurn(resumed);
      const resumedHistory = JSON.stringify(requests.at(-1)?.messages);
      expect(resumedHistory).toContain('question before the failure');
      expect(resumedHistory).not.toContain(reason);
    } finally {
      resumed.close();
      await resumed.flush();
    }
  });

  it('transcript is written after a turn', async () => {
    const { transcriptExists } = await import('./session-history.fixture.js');
    const sessionId = randomUUID();
    const session = await makeSession(makeMockProvider(['hello']), {
      sessionId,
      cwd: testCwd,
    });
    try {
      await session.send('write me');
      await drainTurn(session);
      await session.flush();
      expect(transcriptExists(sessionId, testCwd)).toBe(true);
      const { getTranscriptPath } = await import('./session-history.fixture.js');
      const records = (await readFile(getTranscriptPath(sessionId, testCwd), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(records.filter(record => record.type === 'user')).toMatchObject([{ message: { content: 'write me' } }]);
      expect(records.filter(record => record.type === 'assistant')).toMatchObject([
        { message: { content: [{ type: 'text', text: 'hello' }] } },
      ]);
    } finally {
      session.close();
    }
  });

  it('resume loads prior history', async () => {
    const { appendToTranscript, getTranscriptPath } = await import('./session-history.fixture.js');
    const sessionId = randomUUID();
    const { mkdir } = await import('node:fs/promises');
    const transcriptPath = getTranscriptPath(sessionId, testCwd);
    await mkdir(transcriptPath.slice(0, transcriptPath.lastIndexOf('/')), { recursive: true });

    // Pre-seed a transcript with one user+assistant turn.
    // appendToTranscript signature: (transcriptPath, entry) — not (sessionId, cwd, entry)
    await appendToTranscript(transcriptPath, {
      type: 'user',
      message: { role: 'user', content: 'seed question' },
      uuid: randomUUID(),
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
    } as Parameters<typeof appendToTranscript>[1]);
    await appendToTranscript(transcriptPath, {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'seed answer' }] },
      uuid: randomUUID(),
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
    } as Parameters<typeof appendToTranscript>[1]);

    const requestHistory: ProviderRequest[] = [];
    const spyProvider: LlmProvider = {
      id: 'spy',
      name: 'Spy',
      capabilities: () => TEST_CAPS,
      async createMessage(req: ProviderRequest): Promise<ProviderResponse> {
        requestHistory.push(req);
        return {
          id: `msg_${randomUUID()}`,
          content: [{ type: 'text', text: 'resumed' }],
          stopReason: 'end_turn',
          usage: makeUsage(),
          model: 'test-model',
        };
      },
      async *createMessageStream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
        requestHistory.push(req);
        yield { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() };
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        yield { type: 'text_delta', index: 0, text: 'resumed' };
        yield { type: 'content_block_stop', index: 0 };
        yield { type: 'message_delta', stopReason: 'end_turn', usage: makeUsage() };
        yield { type: 'message_stop' };
      },
    };

    const session = await createSession({
      provider: spyProvider,
      model: 'test-model',
      maxTurns: 5,
      cwd: testCwd,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      systemPrompt: 'test',
      resume: sessionId,
    } as Parameters<typeof createSession>[0]);

    try {
      await session.send('new question');
      await drainTurn(session);

      expect(requestHistory).toHaveLength(1);
      expect(requestHistory[0].messages.slice(-3)).toMatchObject([
        { role: 'user', content: 'seed question' },
        { role: 'assistant', content: [{ type: 'text', text: 'seed answer' }] },
        { role: 'user', content: 'new question' },
      ]);
    } finally {
      session.close();
    }
  });
});

describe('createSession — bypassPermissions / allowDangerouslySkipPermissions are independent', () => {
  it('does not throw when permissionMode is bypassPermissions alone', async () => {
    const session = await createSession({
      provider: makeMockProvider(['ok']),
      model: 'test-model',
      cwd: tmpdir(),
      permissionMode: 'bypassPermissions',
      // allowDangerouslySkipPermissions intentionally omitted — should be accepted
    } as Parameters<typeof createSession>[0]);
    session.close();
  });

  it('does not throw when permissionMode is bypassPermissions with allowDangerouslySkipPermissions: true', async () => {
    const session = await createSession({
      provider: makeMockProvider(['ok']),
      model: 'test-model',
      cwd: tmpdir(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    } as Parameters<typeof createSession>[0]);
    session.close();
  });

  it('does not throw for other permission modes without allowDangerouslySkipPermissions', async () => {
    const session = await createSession({
      provider: makeMockProvider(['ok']),
      model: 'test-model',
      cwd: tmpdir(),
      permissionMode: 'default',
    } as Parameters<typeof createSession>[0]);
    session.close();
  });
});

describe('createSession — persistSession: false', () => {
  const testCwd = join(tmpdir(), `sdk-persist-project-${randomUUID()}`);

  it('does not create transcript file when persistSession is false', async () => {
    const { transcriptExists } = await import('./session-history.fixture.js');
    const sessionId = randomUUID();
    const session = await makeSession(makeMockProvider(['hello']), {
      sessionId,
      cwd: testCwd,
      persistSession: false,
    });
    try {
      await session.send('write me');
      await drainTurn(session);
      await session[Symbol.asyncDispose]();
      const exists = transcriptExists(sessionId, testCwd);
      expect(exists).toBe(false);
    } finally {
      session.close();
    }
  });

  it('creates transcript file when persistSession is true (default)', async () => {
    const { transcriptExists } = await import('./session-history.fixture.js');
    const sessionId = randomUUID();
    const session = await makeSession(makeMockProvider(['hello']), {
      sessionId,
      cwd: testCwd,
    });
    try {
      await session.send('write me');
      await drainTurn(session);
      await session.flush();
      const exists = transcriptExists(sessionId, testCwd);
      expect(exists).toBe(true);
    } finally {
      session.close();
    }
  });
});

describe('createSession — forkSession + resume session ID behaviour', () => {
  const testCwd = join(tmpdir(), `sdk-fork-project-${randomUUID()}`);

  async function seedTranscript(sessionId: string): Promise<void> {
    const { appendToTranscript, getTranscriptPath } = await import('./session-history.fixture.js');
    const { mkdir } = await import('node:fs/promises');
    const transcriptPath = getTranscriptPath(sessionId, testCwd);
    await mkdir(transcriptPath.slice(0, transcriptPath.lastIndexOf('/')), { recursive: true });
    await appendToTranscript(transcriptPath, {
      type: 'user',
      message: { role: 'user', content: 'seed question' },
      uuid: randomUUID(),
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
    } as Parameters<typeof appendToTranscript>[1]);
  }

  it('resume without forkSession uses original session ID', async () => {
    const { getTranscriptPath } = await import('./session-history.fixture.js');
    const originalSessionId = randomUUID();
    await seedTranscript(originalSessionId);
    const path = getTranscriptPath(originalSessionId, testCwd);
    const original = await readFile(path, 'utf8');

    const session = await makeSession(makeMockProvider(['ok']), {
      cwd: testCwd,
      resume: originalSessionId,
      // forkSession intentionally omitted
    });
    try {
      expect(session.sessionId).toBe(originalSessionId);
      await session.send('continue this');
      await drainTurn(session);
      await session.flush();
      const continued = await readFile(path, 'utf8');
      expect(continued.startsWith(original)).toBe(true);
      const appended = continued.slice(original.length).trim().split('\n').map(line => JSON.parse(line));
      expect(appended.filter(record => record.type === 'user')).toMatchObject([
        { sessionId: originalSessionId, message: { content: 'continue this' } },
      ]);
    } finally {
      session.close();
    }
  });

  it('forkSession: true with resume generates a new session ID', async () => {
    const originalSessionId = randomUUID();
    await seedTranscript(originalSessionId);

    const session = await makeSession(makeMockProvider(['ok']), {
      cwd: testCwd,
      resume: originalSessionId,
      forkSession: true,
    });
    try {
      // Should have a different session ID than the original
      expect(session.sessionId).not.toBe(originalSessionId);
      expect(typeof session.sessionId).toBe('string');
      expect(session.sessionId.length).toBeGreaterThan(0);
    } finally {
      session.close();
    }
  });
});

describe('createSession — continue option', () => {
  const testCwd = join(tmpdir(), `sdk-continue-project-${randomUUID()}`);

  it('continue: true resumes the most recent session in cwd', async () => {
    const { appendToTranscript, getTranscriptPath } = await import('./session-history.fixture.js');
    const { mkdir } = await import('node:fs/promises');
    const recentSessionId = randomUUID();
    const transcriptPath = getTranscriptPath(recentSessionId, testCwd);
    await mkdir(transcriptPath.slice(0, transcriptPath.lastIndexOf('/')), { recursive: true });
    await appendToTranscript(transcriptPath, {
      type: 'user',
      message: { role: 'user', content: 'most recent session message' },
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: recentSessionId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
    } as Parameters<typeof appendToTranscript>[1]);

    const requestHistory: ProviderRequest[] = [];
    const spyProvider: LlmProvider = {
      id: 'spy',
      name: 'Spy',
      capabilities: () => TEST_CAPS,
      async createMessage(req: ProviderRequest): Promise<ProviderResponse> {
        requestHistory.push(req);
        return {
          id: `msg_${randomUUID()}`,
          content: [{ type: 'text', text: 'continued' }],
          stopReason: 'end_turn',
          usage: makeUsage(),
          model: 'test-model',
        };
      },
      async *createMessageStream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
        requestHistory.push(req);
        yield { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() };
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        yield { type: 'text_delta', index: 0, text: 'continued' };
        yield { type: 'content_block_stop', index: 0 };
        yield { type: 'message_delta', stopReason: 'end_turn', usage: makeUsage() };
        yield { type: 'message_stop' };
      },
    };

    const session = await createSession({
      provider: spyProvider,
      model: 'test-model',
      maxTurns: 5,
      cwd: testCwd,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      continue: true,
    } as Parameters<typeof createSession>[0]);

    try {
      // Session should have resumed the recent session ID
      expect(session.sessionId).toBe(recentSessionId);
      await session.send('follow up');
      await drainTurn(session);
      // Provider should have received seeded history in context
      expect(requestHistory.length).toBeGreaterThan(0);
      const hasHistory = requestHistory[0].messages.some(
        (m) => typeof m.content === 'string'
          ? m.content.includes('most recent')
          : Array.isArray(m.content) && m.content.some(
              (b) => typeof b === 'object' && b !== null && 'text' in b &&
                typeof (b as { text: unknown }).text === 'string' &&
                (b as { text: string }).text.includes('most recent'),
            ),
      );
      expect(hasHistory, 'continue: true must include seeded history').toBe(true);
    } finally {
      await session[Symbol.asyncDispose]();
    }
  });

  it('continue: true with no existing sessions starts fresh', async () => {
    const session = await makeSession(makeMockProvider(['ok']), {
      cwd: testCwd,
      continue: true,
    });
    try {
      // Should not throw — just start a fresh session
      await session.send('hi');
      const msgs = await drainTurn(session);
      expect(findFirst(msgs, 'result')).toBeDefined();
    } finally {
      session.close();
    }
  });
});

describe('createSession — goal', () => {

  /** Provider that records every request and answers with fixed text. */
  function makeRecordingProvider(): { provider: LlmProvider; requests: ProviderRequest[] } {
    const requests: ProviderRequest[] = [];
    const inner = makeMockProvider(['ok']);
    return {
      requests,
      provider: {
        ...inner,
        async *createMessageStream(req: ProviderRequest) {
          requests.push(req);
          yield* inner.createMessageStream(req);
        },
      },
    };
  }

  it('starts with the goal from Options and tells the model on the first turn', async () => {
    const { provider, requests } = makeRecordingProvider();
    const session = await makeSession(provider, {
      goal: { objective: 'Launch copy ready', doneWhen: ['Headline written'] },
      persistSession: false,
    });
    try {
      expect(session.getGoal()).toMatchObject({ objective: 'Launch copy ready', status: 'active', updatedBy: 'user' });

      await session.send('go');
      const msgs = await drainTurn(session);

      const event = findFirst(msgs, 'system', 'goal_updated') as Record<string, unknown> | undefined;
      expect(event?.source).toBe('user');
      expect(JSON.stringify(requests[0].messages)).toContain('The user set a goal for this work.');
    } finally {
      session.close();
    }
  });

  it('does not overwrite the persisted goal of a resumed session', async () => {
    const sessionId = randomUUID();
    const first = await makeSession(makeMockProvider(['ok']), { sessionId, persistSession: true });
    first.setGoal({ objective: 'Edited by the user' });
    await first[Symbol.asyncDispose]();

    const resumed = await makeSession(makeMockProvider(['ok']), {
      sessionId,
      persistSession: true,
      goal: { objective: 'Initial goal' },
    });
    try {
      expect(resumed.getGoal()?.objective).toBe('Edited by the user');
    } finally {
      await resumed[Symbol.asyncDispose]();
    }
  });

  it('delivers a host edit on the next turn, once', async () => {
    const { provider, requests } = makeRecordingProvider();
    const session = await makeSession(provider, { persistSession: false });
    try {
      await session.send('first');
      await drainTurn(session);

      session.setGoal({ objective: 'Reconcile all invoices', doneWhen: ['Every invoice marked'] });
      await session.send('second');
      const second = await drainTurn(session);
      expect(findFirst(second, 'system', 'goal_updated')).toBeDefined();
      expect(JSON.stringify(requests[1].messages)).toContain('Objective: Reconcile all invoices');

      await session.send('third');
      const third = await drainTurn(session);
      expect(findFirst(third, 'system', 'goal_updated')).toBeUndefined();
    } finally {
      session.close();
    }
  });

  it('clears the goal with null', async () => {
    const session = await makeSession(makeMockProvider(['ok']), {
      goal: { objective: 'Ship' },
      persistSession: false,
    });
    try {
      expect(session.setGoal(null)).toBeNull();
      expect(session.getGoal()).toBeNull();
    } finally {
      session.close();
    }
  });
});

describe('live input ownership', () => {
  it('consumes ordered input during a final response before completing the turn', async () => {
    const requests: ProviderRequest[] = [];
    const base = makeMockProvider(['first answer', 'updated answer']);
    let session!: SDKSession;
    const provider: LlmProvider = {
      ...base,
      async *createMessageStream(request) {
        requests.push(structuredClone(request));
        if (requests.length === 1) {
          expect(session.sendIntoLiveTurn('first update')).toBe(true);
          expect(session.sendIntoLiveTurn('second update')).toBe(true);
          expect(session.hasPendingInput()).toBe(true);
        }
        yield* base.createMessageStream(request);
      },
    };
    session = await makeSession(provider);
    await session.send('start');
    const messages = await drainTurn(session);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).toContain('first update\\n\\nsecond update');
    expect(messages.filter(message => message.type === 'result')).toHaveLength(1);
    expect(session.hasPendingInput()).toBe(false);
    session.close();
    expect(session.sendIntoLiveTurn('after close')).toBe(false);
  });

  it('delivers a goal edit made during the final response before ending', async () => {
    const requests: ProviderRequest[] = [];
    const base = makeMockProvider(['first answer', 'updated answer']);
    let session!: SDKSession;
    const provider: LlmProvider = {
      ...base,
      async *createMessageStream(request) {
        requests.push(structuredClone(request));
        if (requests.length === 1) session.setGoal({ objective: 'Use the newly selected objective' });
        yield* base.createMessageStream(request);
      },
    };
    session = await makeSession(provider, { turnEndChecks: { openWork: false } });
    await session.send('start');
    const messages = await drainTurn(session);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).toContain('Use the newly selected objective');
    expect(messages.filter(message => message.type === 'system' && message.subtype === 'goal_updated')).toHaveLength(1);
    session.close();
  });

  it('retains a message sent after the terminal result for the next stream', async () => {
    const session = await makeSession(makeMockProvider(['first', 'second']));
    await session.send('start');
    await drainTurn(session);
    expect(session.sendIntoLiveTurn('late message')).toBe(true);
    expect(session.hasPendingInput()).toBe(true);
    const next = await drainTurn(session);
    expect(next.some(message => message.type === 'result')).toBe(true);
    expect(session.hasPendingInput()).toBe(false);
    session.close();
  });
});

describe('live input withdrawal', () => {
  it('withdraws live input no model step has read, so it never runs', async () => {
    const requests: ProviderRequest[] = [];
    const base = makeMockProvider(['first answer', 'must not run']);
    const onWithdrawn = vi.fn();
    let withdrawn = -1;
    let session!: SDKSession;
    const provider: LlmProvider = {
      ...base,
      async *createMessageStream(request) {
        requests.push(structuredClone(request));
        if (requests.length === 1) {
          expect(session.sendIntoLiveTurn('stopped addition', { onWithdrawn })).toBe(true);
          withdrawn = await session.withdrawUnreadInput();
        }
        yield* base.createMessageStream(request);
      },
    };
    session = await makeSession(provider);
    await session.send('start');
    const messages = await drainTurn(session);
    expect(withdrawn).toBe(1);
    expect(onWithdrawn).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain('stopped addition');
    expect(messages.filter(message => message.type === 'result')).toHaveLength(1);
    expect(session.hasPendingInput()).toBe(false);
    expect(await session.withdrawUnreadInput()).toBe(0);
    expect(onWithdrawn).toHaveBeenCalledTimes(1);
    session.close();
  });

  it('does not withdraw live input a model step already read', async () => {
    const requests: ProviderRequest[] = [];
    const base = makeMockProvider(['first answer', 'updated answer']);
    const onWithdrawn = vi.fn();
    let withdrawnDuringSecond = -1;
    let session!: SDKSession;
    const provider: LlmProvider = {
      ...base,
      async *createMessageStream(request) {
        requests.push(structuredClone(request));
        if (requests.length === 1) session.sendIntoLiveTurn('read addition', { onWithdrawn });
        if (requests.length === 2) withdrawnDuringSecond = await session.withdrawUnreadInput();
        yield* base.createMessageStream(request);
      },
    };
    session = await makeSession(provider);
    await session.send('start');
    await drainTurn(session);
    expect(JSON.stringify(requests[1].messages)).toContain('read addition');
    expect(withdrawnDuringSecond).toBe(0);
    expect(onWithdrawn).not.toHaveBeenCalled();
    session.close();
  });

  it('leaves ordinary sends alone', async () => {
    const session = await makeSession(makeMockProvider(['first', 'second']));
    await session.send('start');
    await drainTurn(session);
    await session.send('next turn');
    expect(await session.withdrawUnreadInput()).toBe(0);
    expect(session.hasPendingInput()).toBe(true);
    session.close();
  });

  it('starts no turn when everything that woke the stream was withdrawn', async () => {
    const requests: ProviderRequest[] = [];
    const base = makeMockProvider(['first', 'must not run']);
    const provider: LlmProvider = {
      ...base,
      async *createMessageStream(request) {
        requests.push(structuredClone(request));
        yield* base.createMessageStream(request);
      },
    };
    const session = await makeSession(provider);
    await session.send('start');
    await drainTurn(session);
    const onWithdrawn = vi.fn();
    session.sendIntoLiveTurn('late addition', { onWithdrawn });
    const stream = session.stream()[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    expect(await session.withdrawUnreadInput()).toBe(1);
    const rest: SDKMessage[] = [];
    for (let next = await stream.next(); !next.done; next = await stream.next()) rest.push(next.value);
    expect(rest.map(message => message.type)).toEqual(['system']);
    expect(requests).toHaveLength(1);
    expect(onWithdrawn).toHaveBeenCalledTimes(1);
    session.close();
  });
});
