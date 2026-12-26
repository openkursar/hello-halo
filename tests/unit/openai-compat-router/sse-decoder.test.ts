import { describe, expect, it } from 'vitest'
import { SSEDecoder, SSEDecodeError, type SSEFrame } from '../../../src/main/openai-compat-router/stream/sse-decoder'

function decode(chunks: Uint8Array[]): SSEFrame[] {
  const decoder = new SSEDecoder()
  const frames: SSEFrame[] = []
  for (const chunk of chunks) frames.push(...decoder.push(chunk))
  frames.push(...decoder.finish())
  return frames
}

describe('SSEDecoder', () => {
  it.each(['\r\n', '\n', '\r'])('preserves UTF-8 and event scope at every byte boundary with %j', newline => {
    const data = { arguments: '{"text":"中文🙂"}', marker: '\uFEFF' }
    const raw = JSON.stringify(data)
    const wire = Buffer.from([
      '\uFEFF: heartbeat', 'event: ignored', '', 'event: delta', 'id: 5', 'retry: 10',
      'data:', `data:${raw}`, 'data: {}', 'data: [DONE]'
    ].join(newline))
    const expected = [
      { kind: 'comment' }, { kind: 'data', data, event: 'delta', raw },
      { kind: 'data', data: {}, raw: '{}' }, { kind: 'done' }
    ]
    for (let cut = 0; cut <= wire.length; cut++) {
      expect(decode([wire.subarray(0, cut), wire.subarray(cut)])).toEqual(expected)
    }
    expect(decode(Array.from(wire, byte => Uint8Array.of(byte)))).toEqual(expected)
  })

  it('keeps two adjacent events separate across mixed line endings and split CRLF', () => {
    const source = Buffer.from('event: first\r\ndata: {"n":1}\n\revent: second\rdata: {"n":2}\r\n\r\nevent: ping\ndata: ping\n\ndata: [DONE]\n\n')
    for (let i = 1; i < source.length; i++) {
      expect(decode([source.subarray(0, i), source.subarray(i)])).toEqual([
        { kind: 'data', data: { n: 1 }, event: 'first', raw: '{"n":1}' },
        { kind: 'data', data: { n: 2 }, event: 'second', raw: '{"n":2}' },
        { kind: 'comment' }, { kind: 'done' }
      ])
    }
  })

  it('delivers complete lines immediately, with or without a blank separator', () => {
    const decoder = new SSEDecoder()
    expect([...decoder.push(Buffer.from('event: first\rdata: {}\r'))]).toEqual([
      { kind: 'data', data: {}, event: 'first', raw: '{}' }
    ])
    expect([...decoder.push(Buffer.from('\ndata: [DONE]\ndata: {"last":true}'))]).toEqual([{ kind: 'done' }])
    expect([...decoder.finish()]).toEqual([{ kind: 'data', data: { last: true }, raw: '{"last":true}' }])
  })

  it('joins pretty-printed data without mistaking escaped quotes or nested braces for boundaries', () => {
    const data = { type: 'delta', value: [{ text: '"} {\\', n: 1 }, { text: '\\"}' }] }
    const lines = JSON.stringify(data, null, 2).split('\n')
    const wire = ['event: update', ...lines.map(line => `data: ${line}`), 'data: {}']
    wire.splice(3, 0, ': heartbeat', 'data:   ')
    expect(decode([Buffer.from(wire.join('\r\n'))])).toEqual([
      { kind: 'comment' }, { kind: 'data', data, event: 'update', raw: lines.map(line => line.trim()).join('\n') },
      { kind: 'data', data: {}, raw: '{}' }
    ])
  })

  it('isolates two concurrent streams, including a growing line and an unfinished object', () => {
    const left = new SSEDecoder()
    const right = new SSEDecoder()
    const data = { text: '界'.repeat(4096) }
    const raw = JSON.stringify(data)
    const wire = Buffer.from(`event: left\ndata: ${raw}`)
    expect([...right.push(Buffer.from('event: right\rdata: {\r'))]).toEqual([])
    for (let i = 0; i < wire.length; i += 17) {
      expect([...left.push(wire.subarray(i, i + 17))]).toEqual([])
    }
    expect([...right.push(Buffer.from('\ndata: }\r'))]).toEqual([
      { kind: 'data', data: {}, event: 'right', raw: '{\n}' }
    ])
    expect([...left.finish()]).toEqual([{ kind: 'data', data, event: 'left', raw }])
  })

  it.each([
    ['invalid_json', Buffer.from('data: {private text}\n\n')],
    ['invalid_json', Buffer.from('data: {"private text":\ndata: }\n\n')],
    ['invalid_utf8', Buffer.concat([Buffer.from('data: {"private text":"'), Buffer.of(255), Buffer.from('"}\n\n')])],
    ['invalid_object', Buffer.from('data: ["private text"]\n\n')]
  ] as const)('keeps the same valid prefix and fails privately on %s (case %#), even in one read', (code, corrupt) => {
    const wire = Buffer.concat([Buffer.from('data: {"n":1}\n'), corrupt, Buffer.from('data: {"n":2}\n')])
    for (const chunks of [[wire], Array.from(wire, byte => Uint8Array.of(byte))]) {
      const decoder = new SSEDecoder()
      const seen: SSEFrame[] = []
      let failure: unknown
      try {
        for (const chunk of chunks) {
          for (const frame of decoder.push(chunk)) seen.push(frame)
        }
        seen.push(...decoder.finish())
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(SSEDecodeError)
      expect(failure).toMatchObject({ code, message: code })
      expect((failure as Error).cause).toBeUndefined()
      expect(seen).toEqual([{ kind: 'data', data: { n: 1 }, raw: '{"n":1}' }])
    }
  })

  it.each([
    'data: {', 'data: {\r\rdata: {}', 'data: {\ndata: [DONE]\n', 'data: {\ndata: {}\n',
    'data: {"text":"part\ndata: two"}\n', 'data: {} garbage\n', 'data: not JSON'
  ])('rejects malformed or unfinished data %j', text => {
    expect(() => decode([Buffer.from(text)])).toThrow('invalid_json')
  })

  it('rejects an incomplete UTF-8 sequence at EOF', () => {
    expect(() => decode([Buffer.from('data: {"text":"'), Buffer.of(0xf0, 0x9f)])).toThrow('invalid_utf8')
  })

  it('bounds the unfinished event, including an unterminated line, in bytes', () => {
    const decoder = new SSEDecoder()
    const firstLine = 'data: {'
    const secondLine = 'data: "文字":"'
    expect([...decoder.push(Buffer.from(`${firstLine}\n${secondLine}`))]).toEqual([])
    const tail = new Uint8Array(32 * 1024 * 1024 - Buffer.byteLength(firstLine + secondLine) + 1)
    expect(() => decoder.push(tail).next()).toThrow('event_too_large')
  })
})
