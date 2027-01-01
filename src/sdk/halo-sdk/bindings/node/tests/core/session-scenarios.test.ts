/**
 * Session-level scenario tests driving a real createSession with a
 * scripted LlmProvider. Each scenario exercises the Read/Write/Edit
 * read-state contract, the image pathway, and the Read truncation
 * contract across one or more `send()` turns.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSession, getSessionMessages, type SDKSession } from '../../index.js';
import type { SDKMessage } from '../../contracts/core/query-types.js';
import type {
  LlmProvider,
  ProviderRequest,
  ProviderResponse,
  StreamEvent,
  ProviderCapabilities,
  UsageInfo,
} from '../../types/provider.js';

// ---------------------------------------------------------------------------
// Scripted provider
// ---------------------------------------------------------------------------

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

function makeUsage(input = 10, output = 20): UsageInfo {
  return { input_tokens: input, output_tokens: output };
}

function textStream(text: string): StreamEvent[] {
  return [
    { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'text_delta', index: 0, text },
    { type: 'content_block_stop', index: 0 },
  ];
}

function toolUseStream(
  toolName: string,
  input: Record<string, unknown>,
  toolUseId = `toolu_${randomUUID().slice(0, 8)}`,
): StreamEvent[] {
  return [
    { type: 'message_start', id: `msg_${randomUUID()}`, model: 'test-model', usage: makeUsage() },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: toolUseId, name: toolName, input: {} },
    },
    { type: 'input_json_delta', index: 0, partialJson: JSON.stringify(input) },
    { type: 'content_block_stop', index: 0 },
  ];
}

interface Reply {
  events: StreamEvent[];
  stop?: 'end_turn' | 'tool_use';
}

/**
 * Provider that plays the given replies in order (repeating the last one)
 * and records every ProviderRequest it receives.
 */
function makeScriptedProvider(
  replies: Reply[],
  caps: ProviderCapabilities = TEST_CAPS,
): { provider: LlmProvider; requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let callIndex = 0;
  const provider: LlmProvider = {
    id: 'scripted',
    name: 'Scripted',
    capabilities: () => caps,
    async createMessage(_req: ProviderRequest): Promise<ProviderResponse> {
      return {
        id: `msg_${randomUUID()}`,
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        usage: makeUsage(),
        model: 'test-model',
      };
    },
    async *createMessageStream(
      req: ProviderRequest,
    ): AsyncGenerator<StreamEvent, void, undefined> {
      requests.push(req);
      const reply = replies[Math.min(callIndex, replies.length - 1)];
      callIndex++;
      yield* reply.events;
      yield { type: 'message_delta', stopReason: reply.stop ?? 'end_turn', usage: makeUsage() };
      yield { type: 'message_stop' };
    },
  };
  return { provider, requests };
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

async function makeSession(
  provider: LlmProvider,
  cwd: string,
  extra: Record<string, unknown> = {},
): Promise<SDKSession> {
  return createSession({
    ...extra,
    provider,
    cwd,
    env: { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
    settingSources: [],
    model: 'test-model',
    permissionMode: 'bypassPermissions',
    persistSession: false,
    tools: extra.tools ?? ['Read', 'Write', 'Edit'],
    maxTurns: 10,
    systemPrompt: 'Test assistant.',
  } as Parameters<typeof createSession>[0]);
}

interface ToolResultBlock {
  tool_use_id: string;
  content: unknown;
}

/** Drive one turn: collect messages until the session goes idle. */
async function driveTurn(session: SDKSession): Promise<{
  messages: SDKMessage[];
  toolResults: ToolResultBlock[];
}> {
  const messages: SDKMessage[] = [];
  const toolResults: ToolResultBlock[] = [];
  for await (const msg of session.stream()) {
    messages.push(msg);
    if (msg.type === 'user') {
      const content = (msg.message as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type === 'tool_result') {
            toolResults.push({
              tool_use_id: block.tool_use_id as string,
              content: block.content,
            });
          }
        }
      }
    }
    if (
      msg.type === 'system' &&
      (msg as unknown as Record<string, unknown>).subtype === 'session_state_changed' &&
      (msg as unknown as Record<string, unknown>).state === 'idle'
    ) {
      break;
    }
    if (messages.length > 500) throw new Error('turn did not reach idle');
  }
  return { messages, toolResults };
}

function resultText(result: ToolResultBlock | undefined): string {
  if (typeof result?.content === 'string') return result.content;
  return JSON.stringify(result?.content ?? null);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'halo-sdk-scenarios-'));
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

describe('Grep delivery to the next model request', () => {
  it.each(['partial', 'diagnostic', 'filter error', 'interrupted', 'filtered'])(
    'keeps unchecked matches and diagnostics out of requests and history: %s', async scenario => {
      const dir = tempDir();
      const env = { HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: join(dir, 'state') };
      const executable = join(dir, process.platform === 'win32' ? 'search.cmd' : 'search');
      const failing = scenario === 'partial' || scenario === 'diagnostic';
      const hit = scenario !== 'diagnostic';
      writeFileSync(executable, process.platform === 'win32'
        ? `@echo off\r\n${hit ? 'echo UNCHECKED_ROW\r\n' : ''}echo PRIVATE_DIAGNOSTIC 1>&2\r\nexit /b ${failing ? 2 : 0}\r\n`
        : `#!/bin/sh\n${hit ? 'echo UNCHECKED_ROW\n' : ''}echo PRIVATE_DIAGNOSTIC >&2\nexit ${failing ? 2 : 0}\n`,
      { mode: 0o755 });
      const { provider, requests } = makeScriptedProvider([
        { events: toolUseStream('Grep', { pattern: 'needle' }), stop: 'tool_use' },
        { events: textStream('done') },
      ]);
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let filterCalls = 0;
      const session = await createSession({
        provider, cwd: dir, env: { ...env, AGENT_RIPGREP_PATH: executable }, model: 'test-model',
        settingSources: [], permissionMode: 'bypassPermissions', tools: ['Grep'], persistSession: true,
        systemPrompt: 'Search.', disallowedTools: ['Read(private)'],
        hooks: { PostToolUse: [{ matcher: 'Grep', hooks: [async () => {
          filterCalls++;
          entered();
          if (scenario === 'interrupted') await pending;
          if (scenario === 'filter error') throw new Error('Filter unavailable');
          return { updatedMCPToolOutput: 'Checked row' };
        }] }] },
      });
      try {
        await session.send('search');
        const draining = driveTurn(session);
        if (scenario === 'interrupted') {
          await Promise.race([started, draining.then(() => { throw new Error('Filter never ran'); })]);
          await session.interrupt();
          release();
        }
        const turn = await draining;
        await session.flush();
        const history = await getSessionMessages(session.sessionId, { cwd: dir, env });
        expect(filterCalls).toBe(failing ? 0 : 1);
        expect(turn.toolResults).toHaveLength(1);
        const text = resultText(turn.toolResults[0]);
        expect(JSON.stringify(history)).toContain(JSON.stringify(text));
        if (scenario !== 'interrupted') {
          expect(requests).toHaveLength(2);
          expect(JSON.stringify(requests[1].messages)).toContain(JSON.stringify(text));
          if (scenario === 'filtered') expect(text).toBe('Checked row');
          else {
            expect(text).toMatch(/^Search incomplete\./);
            expect(JSON.stringify(requests[1].messages)).toContain('"is_error":true');
          }
        }
        expect(JSON.stringify([turn, requests, history])).not.toMatch(/UNCHECKED_ROW|PRIVATE_DIAGNOSTIC/);
      } finally {
        release();
        await session.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 10_000,
  );

  it('keeps whole UTF-16 pages and custom offsets intact alongside the repeated-call reminder', async () => {
    const dir = tempDir();
    const lines = Array.from({ length: 6 }, (_, i) => `needle-${i}-${'🦊界'.repeat(30)}`);
    writeFileSync(join(dir, 'matches.txt'), lines.join('\r\n'));
    const offsets = [0, 0, 0, 2, 4];
    const calls = offsets.map(offset => ({
      events: toolUseStream('Grep', { pattern: 'needle', path: 'matches.txt', output_mode: 'content', offset }),
      stop: 'tool_use' as const,
    }));
    const { provider, requests } = makeScriptedProvider([...calls, { events: textStream('done') }]);
    const session = await makeSession(provider, dir, {
      tools: ['Grep'], toolResultBudget: 240,
      harnessText: { templates: { 'tools.grep.pagination': '\n\n[{first}-{last}/{lower_bound}{total}; offset={last}]' } },
    });
    try {
      await session.send('search');
      const { toolResults, messages } = await driveTurn(session);
      expect(requests).toHaveLength(offsets.length + 1);
      expect(toolResults).toHaveLength(offsets.length);
      expect(JSON.stringify([messages, requests])).not.toContain('__haloSdkNativeOutput');
      for (const [index, result] of toolResults.entries()) {
        const text = resultText(result);
        const start = offsets[index];
        const [page, reminder] = text.split('\n\n<system-reminder>');
        const [body, note] = page.split('\n\n');
        expect(page.length).toBeLessThanOrEqual(240);
        expect(body.split('\n')).toEqual(lines.slice(start, start + 2).map((line, i) => `${start + i + 1}:${line}`));
        if (start < 4) expect(note).toBe(`[${start + 1}-${start + 2}/6; offset=${start + 2}]`);
        else expect(text).not.toContain('offset=');
        if (index === 2) {
          expect(page).toBe(resultText(toolResults[0]));
          expect(reminder).toContain('The Grep tool was called 3 times with identical input');
          expect(text.length).toBeGreaterThan(240);
        } else expect(reminder).toBeUndefined();
        expect(JSON.stringify(requests[index + 1].messages)).toContain(JSON.stringify(text));
      }
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session scenarios — read-state across sends', () => {
  it('1. Write in send#1, Edit in send#2: the edit must succeed', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'a.txt');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Write', { file_path: filePath, content: 'hello world\n' }), stop: 'tool_use' },
      { events: textStream('written') },
      { events: toolUseStream('Edit', { file_path: filePath, old_string: 'hello', new_string: 'goodbye' }), stop: 'tool_use' },
      { events: textStream('edited') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('create the file');
      await driveTurn(session);
      await session.send('now edit it');
      const turn2 = await driveTurn(session);

      const editResult = turn2.toolResults[0];
      expect(editResult, 'Edit tool_result must be present').toBeDefined();
      expect(resultText(editResult)).not.toContain('File has not been read yet');
      expect(readFileSync(filePath, 'utf-8')).toBe('goodbye world\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. full Read in send#1, Edit in send#2: the edit must succeed', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'b.txt');
    writeFileSync(filePath, 'hello world\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
      { events: toolUseStream('Edit', { file_path: filePath, old_string: 'hello', new_string: 'goodbye' }), stop: 'tool_use' },
      { events: textStream('edited') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the file');
      await driveTurn(session);
      await session.send('now edit it');
      const turn2 = await driveTurn(session);

      const editResult = turn2.toolResults[0];
      expect(editResult, 'Edit tool_result must be present').toBeDefined();
      expect(resultText(editResult)).not.toContain('File has not been read yet');
      expect(readFileSync(filePath, 'utf-8')).toBe('goodbye world\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. partial Read (offset/limit) followed by Edit in the same send: the edit must succeed', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'c.txt');
    writeFileSync(filePath, 'line one\nline two\nline three\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath, offset: 1, limit: 2 }), stop: 'tool_use' },
      { events: toolUseStream('Edit', { file_path: filePath, old_string: 'line two', new_string: 'LINE TWO' }), stop: 'tool_use' },
      { events: textStream('done') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read part of the file, then edit it');
      const turn = await driveTurn(session);

      const editResult = turn.toolResults[1];
      expect(editResult, 'Edit tool_result must be present').toBeDefined();
      expect(resultText(editResult)).not.toContain('File has not been read yet');
      expect(readFileSync(filePath, 'utf-8')).toBe('line one\nLINE TWO\nline three\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('full Read in one send authorizes Write in the next send', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'write-across-turns.txt');
    writeFileSync(filePath, 'before\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
      { events: toolUseStream('Write', { file_path: filePath, content: 'after\n' }), stop: 'tool_use' },
      { events: textStream('written') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the file');
      await driveTurn(session);
      await session.send('write the file');
      const turn = await driveTurn(session);
      expect(resultText(turn.toolResults[0])).toContain(`Wrote ${filePath}`);
      expect(readFileSync(filePath, 'utf-8')).toBe('after\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clearing conversation history permits unread Write and records fresh conflict state', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'clear.txt');
    writeFileSync(filePath, 'before\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
      { events: toolUseStream('Write', { file_path: filePath, content: 'blind write\n' }), stop: 'tool_use' },
      { events: textStream('written') },
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read again') },
      { events: toolUseStream('Write', { file_path: filePath, content: 'authorized write\n' }), stop: 'tool_use' },
      { events: textStream('written') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the file');
      await driveTurn(session);
      await session.send('/clear');
      await driveTurn(session);
      await session.send('overwrite without another read');
      const written = await driveTurn(session);
      expect(resultText(written.toolResults[0])).toContain(`Wrote ${filePath}`);
      expect(readFileSync(filePath, 'utf-8')).toBe('blind write\n');

      await session.send('read the file again');
      await driveTurn(session);
      await session.send('overwrite after the new read');
      const allowed = await driveTurn(session);
      expect(resultText(allowed.toolResults[0])).toContain(`Wrote ${filePath}`);
      expect(readFileSync(filePath, 'utf-8')).toBe('authorized write\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('partial Read permits whole-file Write across sends and a subsequent precise Edit', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'partial-write.txt');
    writeFileSync(filePath, 'seen\nunseen important text\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath, limit: 1 }), stop: 'tool_use' },
      { events: textStream('read first line') },
      { events: toolUseStream('Write', { file_path: filePath, content: 'replacement\n' }), stop: 'tool_use' },
      { events: textStream('written') },
      { events: toolUseStream('Edit', { file_path: filePath, old_string: 'replacement\n', new_string: 'REPLACEMENT\n' }), stop: 'tool_use' },
      { events: textStream('edited') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the first line');
      await driveTurn(session);
      await session.send('replace the whole file');
      const written = await driveTurn(session);
      expect(resultText(written.toolResults[0])).toContain(`Wrote ${filePath}`);
      expect(readFileSync(filePath, 'utf-8')).toBe('replacement\n');

      await session.send('edit just the seen text');
      const allowed = await driveTurn(session);
      expect(resultText(allowed.toolResults[0])).toContain('Successfully edited');
      expect(readFileSync(filePath, 'utf-8')).toBe('REPLACEMENT\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('6. mtime freshness check survives across sends (guard)', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'fresh.txt');
    writeFileSync(filePath, 'original content\n');
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
      { events: toolUseStream('Edit', { file_path: filePath, old_string: 'original', new_string: 'changed' }), stop: 'tool_use' },
      { events: textStream('edited') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the file');
      await driveTurn(session);

      // Change the bytes AND push mtime into the future after the read —
      // a spurious mtime bump alone is absorbed by the content-unchanged
      // fallback for full reads.
      writeFileSync(filePath, 'tampered content\n');
      const future = new Date(Date.now() + 60_000);
      utimesSync(filePath, future, future);

      await session.send('now edit it');
      const turn2 = await driveTurn(session);

      const editResult = turn2.toolResults[0];
      expect(editResult, 'Edit tool_result must be present').toBeDefined();
      expect(resultText(editResult)).toContain('The file changed after your last Read');
      expect(readFileSync(filePath, 'utf-8')).toBe('tampered content\n');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session scenarios — Read truncation contract', () => {
  it('4. oversized file read without params: line-window footer, no mid-marker', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'big.txt');
    // 1500 lines x ~100 chars = ~150k chars, under the 2000-line cap but
    // far over the 50k-char tool-result budget.
    const lines = Array.from({ length: 1500 }, (_, i) =>
      `line-${String(i).padStart(4, '0')}-${'x'.repeat(90)}`,
    );
    writeFileSync(filePath, `${lines.join('\n')}\n`);
    const { provider } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
    ]);
    const session = await makeSession(provider, dir);
    try {
      await session.send('read the whole file');
      const turn = await driveTurn(session);

      const readResult = turn.toolResults[0];
      expect(readResult, 'Read tool_result must be present').toBeDefined();
      const text = resultText(readResult);
      expect(text).not.toContain('[Content truncated:');
      expect(text).toContain('30000 estimated-token output limit');
      expect(text).toContain('This is a partial view.');
      expect(text).toContain('offset=');
      expect(text.length).toBeGreaterThan(50_000);
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('6. explicit budget keeps the Read body and still delivers the stagnation reminder', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'explicit-budget.txt');
    const lines = Array.from({ length: 80 }, (_, index) =>
      `line-${String(index).padStart(3, '0')}-${'x'.repeat(40)}`,
    );
    writeFileSync(filePath, `${lines.join('\n')}\n`);
    const read = { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' as const };
    const { provider } = makeScriptedProvider([
      read,
      read,
      read,
      { events: textStream('read three times') },
    ]);
    const session = await makeSession(provider, dir, { toolResultBudget: 500 });
    try {
      await session.send('read the file three times');
      const turn = await driveTurn(session);
      expect(turn.toolResults).toHaveLength(3);
      for (const result of turn.toolResults.slice(0, 2)) {
        const text = resultText(result);
        expect(text).toContain('line-000');
        expect(text).toContain('configured output limit');
        expect(text).not.toContain('Output omitted');
        expect(text.length).toBeLessThanOrEqual(500);
      }
      const repeated = resultText(turn.toolResults[2]);
      expect(repeated).toContain('line-000');
      expect(repeated).toContain('configured output limit');
      expect(repeated).toContain('<system-reminder>');
      expect(repeated).toContain('The Read tool was called 3 times with identical input');
      expect(repeated).not.toContain('[Content truncated:');
      expect(repeated.length).toBeGreaterThan(500);
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('5. a smaller effective window selects the 20,000-token Read budget', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'big-small-window.txt');
    const lines = Array.from({ length: 1500 }, (_, i) =>
      `line-${String(i).padStart(4, '0')}-${'x'.repeat(90)}`,
    );
    writeFileSync(filePath, `${lines.join('\n')}\n`);
    const { provider, requests } = makeScriptedProvider([
      { events: toolUseStream('Read', { file_path: filePath }), stop: 'tool_use' },
      { events: textStream('read') },
    ]);
    const session = await makeSession(provider, dir, { contextWindow: 99_999 });
    try {
      await session.send('read the whole file');
      const turn = await driveTurn(session);
      const text = resultText(turn.toolResults[0]);
      expect(text).toContain('20000 estimated-token output limit');
      expect(text).not.toContain('30000 estimated-token output limit');
      expect(text.length).toBeGreaterThan(40_000);
      const description = (requests[0].tools ?? [])
        .find((tool: Record<string, unknown>) => tool.name === 'Read')?.description;
      expect(description).toContain('20000 estimated-token output limit');
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session scenarios — image pathway', () => {
  it('5. Read of a PNG reaches the provider as an image block in tool_result', async () => {
    const dir = tempDir();
    const filePath = join(dir, 'pixel.png');
    // Minimal valid 1x1 transparent PNG.
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(filePath, pngBytes);
    const readToolUseId = 'toolu_read_image_1';
    const { provider, requests } = makeScriptedProvider(
      [
        { events: toolUseStream('Read', { file_path: filePath }, readToolUseId), stop: 'tool_use' },
        { events: textStream('seen') },
      ],
      { ...TEST_CAPS, imageInput: true },
    );
    const session = await makeSession(provider, dir);
    try {
      await session.send('look at this image');
      await driveTurn(session);

      // Find the tool_result for our Read call in the recorded requests.
      let block: unknown;
      for (const req of requests) {
        for (const msg of req.messages) {
          const content = (msg as { content?: unknown }).content;
          if (!Array.isArray(content)) continue;
          for (const b of content as Array<Record<string, unknown>>) {
            if (b.type === 'tool_result' && b.tool_use_id === readToolUseId) {
              block = b.content;
            }
          }
        }
      }
      expect(block, 'tool_result for the Read call must reach the provider').toBeDefined();
      expect(Array.isArray(block)).toBe(true);
      const blocks = block as Array<Record<string, unknown>>;
      expect(blocks.some((b) => b.type === 'image')).toBe(true);
      expect(blocks).toEqual(expect.arrayContaining([expect.objectContaining({
        type: 'image', source: expect.objectContaining({ media_type: 'image/png', data: pngBytes.toString('base64') }),
      })]));
    } finally {
      session.close();
      await session.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
