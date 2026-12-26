/**
 * @module tools/mcp/image-result.test
 * Image handling through the public SDK MCP bridge.
 */

import { describe, it, expect } from 'vitest';
import { bridgeSdkMcpTools } from '../../../native/mcp-bridge.js';
import type { ToolContext } from '../../../types/tool.js';

async function format(content: unknown[], isError?: boolean) {
  const [tool] = bridgeSdkMcpTools({ name: 'images', instance: {
    listTools: () => [{ name: 'result', description: '', inputSchema: {} }],
    callTool: async () => ({ content, isError }),
  } });
  return tool.execute({}, { abortSignal: new AbortController().signal } as ToolContext);
}

const fiveMb = 5 * 1024 * 1024;

describe('SDK MCP result image formatting', () => {
  it('keeps text-only results as plain strings', async () => {
    const result = await format([{ type: 'text', text: 'hello' }], false);
    expect(result.content).toBe('hello');
    expect(result.images).toBeUndefined();
    expect(result.isError).toBe(false);
  });

  it('collects image blocks into images with a text placeholder', async () => {
    const result = await format([
      { type: 'text', text: 'chart below' },
      { type: 'image', mimeType: 'image/png', data: 'aGk=' },
    ]);

    expect(result.content).toContain('chart below');
    expect(result.content).toContain('[Image: image/png]');
    expect(result.images).toEqual([{ mimeType: 'image/png', data: 'aGk=' }]);
  });

  it('keeps captions adjacent and rejects malformed or unsupported binary payloads without stringifying them', async () => {
    const data = 'YWJj';
    const result = await format([
      { type: 'text', text: 'first' }, { type: 'audio', mimeType: 'audio/mpeg', data },
      { type: 'text', text: 'second' }, { type: 'image', mimeType: 'image/png', data },
      { type: 'audio', mimeType: 'audio/unknown', data }, { type: 'audio', mimeType: 'audio/wav', data: 'invalid!' },
      { type: 'video', data }, { type: 'resource', resource: { blob: data } },
    ], true);
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain(data);
    expect(result.content).not.toContain('invalid!');
    expect(result.contentBlocks?.slice(0, 4)).toEqual([
      { type: 'text', text: 'first' }, { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data } },
      { type: 'text', text: 'second' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
    ]);
    expect(result.contentBlocks?.slice(4)).toHaveLength(4);
    expect(result.contentBlocks?.slice(4).every(part => part.type === 'text' && part.text.includes('omitted'))).toBe(true);
  });

  it('bounds the combined decoded size of audio clips', async () => {
    const clip = { type: 'audio', mimeType: 'audio/wav', data: Buffer.alloc(3 * 1024 * 1024).toString('base64') };
    const result = await format([clip, clip, { ...clip, data: 'YQ==' }]);
    expect(result.contentBlocks?.map(part => part.type)).toEqual(['audio', 'audio', 'text']);
    expect(result.content).toContain('6 MiB');
    expect(result.images).toBeUndefined();
  });

  it('drops an image over 5 MB with an explanatory note', async () => {
    const result = await format([
      { type: 'image', mimeType: 'image/png', data: Buffer.alloc(fiveMb + 1).toString('base64') },
    ]);

    expect(result.images).toBeUndefined();
    expect(result.content).toContain('exceeds 5 MB');
  });

  it('accepts the same decoded 5 MB limit as Read without a recursive regex', async () => {
    const data = Buffer.alloc(fiveMb).toString('base64');
    const result = await format([{ type: 'image', mimeType: 'image/png', data }]);
    expect(result.images?.[0].data).toBe(data);
  });

  it('drops images beyond 5 in one result', async () => {
    const blocks = Array.from({ length: 7 }, (_, i) => ({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from(String(i)).toString('base64'),
    }));
    const result = await format(blocks);

    expect(result.images).toHaveLength(5);
    expect(result.content).toContain('more than 5 images');
  });

  it.each([undefined, 'image/svg+xml', 'application/pdf', '', 42])('rejects missing or unsupported MIME %s', async (mimeType) => {
    const result = await format([{ type: 'image', mimeType, data: 'aGk=' }]);
    expect(result.images).toBeUndefined();
    expect(result.content).toContain('unsupported or missing MIME type');
  });

  it('rejects missing image data without serializing the block', async () => {
    const result = await format([{ type: 'image', mimeType: 'image/png' }]);
    expect(result.images).toBeUndefined();
    expect(result.content).toContain('invalid or missing image data');
  });

  it('rejects malformed base64 with an explicit note', async () => {
    const result = await format([{ type: 'image', mimeType: 'image/png', data: 'not-base64!' }]);
    expect(result.images).toBeUndefined();
    expect(result.content).toContain('invalid base64');
  });
});
