import { describe, expect, it, vi } from 'vitest';
import { StreamWriter } from '../../worker/stream.js';
import type { SDKMessage } from '../../contracts/core/query-types.js';

describe('worker stream budgets', () => {
  it('refuses an oversized event before posting any part to the host', async () => {
    const send = vi.fn();
    const stream = new StreamWriter('session', 'stream', send);
    const event = { type: 'assistant', message: { content: 'x'.repeat(32 * 1024 * 1024) } } as unknown as SDKMessage;
    await expect(stream.push(event)).rejects.toThrow('transport limit');
    expect(send).not.toHaveBeenCalled();
    stream.stop();
  });

  it('never waits for acknowledgements on optional receipts and carries pressure gaps forward', async () => {
    const batches: any[] = [];
    const stream = new StreamWriter('session', 'stream', batch => batches.push(batch));
    const event = { type: 'assistant' } as SDKMessage;
    const receipt = { type: 'system', subtype: 'request_attempt' } as SDKMessage;
    for (let i = 0; i < 64; i++) await stream.push(event);
    for (let i = 0; i < 58; i++) await stream.push({ ...receipt });
    expect(batches).toHaveLength(1);
    stream.ack(batches[0].sequence);
    for (let i = 0; i < 16; i++) await stream.push(event);
    expect(batches[1].messages).toHaveLength(64);
    expect(batches[1].messages.slice(48)).toEqual(Array(16).fill(event));
    const next = { ...receipt };
    await stream.push(next);
    expect(next).toMatchObject({ usage_dropped: 10 });
    stream.stop();
  });

  it('bounds oversized optional fields without serializing the receipt', async () => {
    const stream = new StreamWriter('session', 'stream', vi.fn());
    const receipt = { type: 'system', subtype: 'request_attempt', provider: 'x'.repeat(100_000),
      usage_dropped: 2, toJSON() { throw new Error('unexpected serialization'); } } as unknown as SDKMessage;
    await stream.push(receipt);
    const next = { type: 'system', subtype: 'skill_load' } as SDKMessage;
    await stream.push(next);
    expect(next).toMatchObject({ usage_dropped: 3 });
    stream.stop();
  });

  it('backpressures the producer until the previous batch is acknowledged', async () => {
    const batches: any[] = [];
    const stream = new StreamWriter('session', 'stream', batch => batches.push(batch));
    const event = { type: 'system', subtype: 'fixture' } as unknown as SDKMessage;
    for (let i = 0; i < 64; i++) await stream.push(event);
    let advanced = false;
    const pending = stream.push(event).then(() => { advanced = true; });
    await Promise.resolve();
    expect(batches).toHaveLength(1);
    expect(advanced).toBe(false);
    stream.ack(batches[0].sequence);
    await pending;
    expect(advanced).toBe(true);
    stream.stop();
  });
});
