import { describe, expect, it } from 'vitest'
import { redactApiKey, replyAsText, sanitizeGatewayText } from '../../../src/shared/gateway-error-text'

const GATEWAY_REFUSAL = 'ip blacklist denied: source IP 192.0.2.44 is blocked on this gateway. The test gateway does not serve office or development networks; use a key issued for the office gateway at http://198.51.100.7:8080/ instead, or contact the gateway administrator.'

const TOMCAT_404 = '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title>'
  + '<style type="text/css">body {font-family:Tahoma,Arial,sans-serif;} h1 {color:white;background-color:#525D76;}</style></head>'
  + '<body><h1>HTTP Status 404 – Not Found</h1><hr class="line" /><p><b>Type</b> Status Report</p><p><b>Message</b> Not found</p>'
  + '<p><b>Description</b> The origin server did not find a current representation for the target resource or is not willing to disclose that one exists.</p>'
  + '<hr class="line" /><h3>Apache Tomcat/9.0.65</h3></body></html>'

const KEY = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
/** No run of four or more characters of the key's start may remain. */
const keyFragment = /sk-A|sk-AB|ABCD/

describe('redactApiKey', () => {
  it('replaces every whole occurrence', () => {
    expect(redactApiKey(`a ${KEY} b ${KEY}`, KEY)).toBe('a [REDACTED] b [REDACTED]')
  })

  it('replaces the start of the key where the text was cut short', () => {
    expect(redactApiKey(`your key ${KEY.slice(0, 12)}`, KEY)).toBe('your key [REDACTED]')
    expect(redactApiKey(`your key ${KEY.slice(0, KEY.length - 1)}`, KEY)).toBe('your key [REDACTED]')
    expect(redactApiKey(`ends with ${KEY} and then ${KEY.slice(0, 5)}`, KEY)).toBe('ends with [REDACTED] and then [REDACTED]')
  })

  it.each(['…', '...', ' (truncated)', '\n', ' \n…', '... (truncated)\n'])('finds the cut key before the marks a cut leaves behind (%j)', (marks) => {
    expect(redactApiKey(`your key ${KEY.slice(0, 12)}${marks}`, KEY)).toBe(`your key [REDACTED]${marks}`)
  })

  it('does not take words after a partial key for the end of the text', () => {
    expect(redactApiKey(`${KEY.slice(0, 12)} is the start of the key`, KEY)).toBe(`${KEY.slice(0, 12)} is the start of the key`)
  })

  it('finds the cut key after a long run of the marks a cut leaves behind', () => {
    expect(redactApiKey(`key ${KEY.slice(0, 10)}${' '.repeat(50_000)}`, KEY)).toBe(`key [REDACTED]${' '.repeat(50_000)}`)
    expect(redactApiKey(`key ${KEY.slice(0, 10)}${'…'.repeat(50_000)}`, KEY)).toBe(`key [REDACTED]${'…'.repeat(50_000)}`)
    expect(redactApiKey(`text${' '.repeat(50_000)}x`, KEY)).toBe(`text${' '.repeat(50_000)}x`)
  })

  it('leaves a trailing few characters that give nothing away, and text that merely contains the start', () => {
    expect(redactApiKey('prefix sk-', KEY)).toBe('prefix sk-')
    expect(redactApiKey(`${KEY.slice(0, 8)} is in the middle`, KEY)).toBe(`${KEY.slice(0, 8)} is in the middle`)
  })

  it('does nothing without a key', () => {
    expect(redactApiKey('anything sk-AB', '')).toBe('anything sk-AB')
  })
})

describe('sanitizeGatewayText', () => {
  it('keeps a whole gateway sentence, Chinese included', () => {
    expect(sanitizeGatewayText(GATEWAY_REFUSAL, 'sk-key')).toBe(GATEWAY_REFUSAL)
  })

  it('redacts the key, wherever it falls', () => {
    expect(sanitizeGatewayText('bad key sk-secret-123 for sk-secret-123', 'sk-secret-123'))
      .toBe('bad key [REDACTED] for [REDACTED]')
    const straddling = `${'x'.repeat(395)}sk-secret-123${'y'.repeat(50)}`
    expect(sanitizeGatewayText(straddling, 'sk-secret-123')).not.toContain('sk-')
  })

  it('keeps no part of the key at the length limit or at the end of a cut reply', () => {
    for (const offset of [380, 390, 395, 399, 400, 405]) {
      const text = sanitizeGatewayText(`${'x'.repeat(offset)}${KEY}${'y'.repeat(50)}`, KEY)!
      expect(text).not.toMatch(keyFragment)
    }
    expect(sanitizeGatewayText(`${'x'.repeat(60)} the key is ${KEY.slice(0, 10)}`, KEY)).toBe(`${'x'.repeat(60)} the key is [REDACTED]`)
  })

  it('collapses whitespace and drops control characters', () => {
    expect(sanitizeGatewayText('  line one\r\n\tline\u0000 two\u009f three  ', '')).toBe('line one line two three')
  })

  it('bounds the length in characters, not UTF-16 units', () => {
    const text = sanitizeGatewayText('😀'.repeat(500), '')!
    expect(Array.from(text)).toHaveLength(400)
    expect(text.endsWith('…')).toBe(true)
    expect(sanitizeGatewayText('a'.repeat(50), '', 10)).toBe(`${'a'.repeat(9)}…`)
  })

  it('has nothing to show for a non-string or blank value', () => {
    for (const value of [undefined, null, 42, {}, '', ' \n\t ']) expect(sanitizeGatewayText(value, 'k')).toBeUndefined()
  })
})

describe('sanitizeGatewayText drops how a server failed and keeps what it says', () => {
  const clean = (text: string) => sanitizeGatewayText(text, KEY)

  it('drops the stack frames after a reason', () => {
    expect(clean('Account is disabled.\n    at Object.verify (/srv/gateway/auth.js:12:7)\n    at async handle (/srv/gateway/server.js:88:3)'))
      .toBe('Account is disabled.')
    expect(clean('Account is disabled.\n\tat com.acme.gateway.Auth.verify(Auth.java:42)\n\tat com.acme.gateway.Server.handle(Server.java:88)\n\tat java.base/java.lang.Thread.run(Native Method)\n\t... 12 more'))
      .toBe('Account is disabled.')
    expect(clean('Account is disabled.\nTraceback (most recent call last):\n  File "/srv/gateway/auth.py", line 12, in verify\n    raise Disabled()'))
      .toBe('Account is disabled. raise Disabled()')
  })

  it('drops frames a gateway has already put on one line, and a trace with no reason at all', () => {
    expect(clean('Account is disabled. at Object.verify (/srv/gateway/auth.js:12:7) at async handle (/srv/gateway/server.js:88:3) at /srv/gateway/main.mjs:5:1'))
      .toBe('Account is disabled.')
    expect(clean('    at Object.verify (/srv/gateway/auth.js:12:7)\n    at new Foo (<anonymous>)')).toBeUndefined()
  })

  it('keeps a cause named after the frames, and an explanation that comes after them', () => {
    expect(clean('Request failed\n    at a.b (/srv/x.js:1:1)\nCaused by: Account is disabled.')).toBe('Request failed Caused by: Account is disabled.')
  })

  it('leaves ordinary sentences that happen to say "at"', () => {
    for (const sentence of [
      'The gateway was reached at 10:30:15 today',
      'Cannot connect at example.com:8080',
      'Look at config (see the documentation)',
      'Rate limit hit at 60 requests per minute (rpm)',
    ]) expect(clean(sentence)).toBe(sentence)
  })

  it('keeps a whole Chinese reason and the URLs in it', () => {
    const reason = '该账号已被停用，请联系管理员处理，详见 http://198.51.100.7:8080/help?page=2 说明。'
    expect(clean(`${reason}\n    at Object.verify (/srv/gateway/auth.js:12:7)`)).toBe(reason)
  })

  it('drops the credential in header-like fields and keeps the sentence', () => {
    expect(clean('Rejected. Authorization: Bearer abc.def.ghi was not accepted')).toBe('Rejected. Authorization: [REDACTED] was not accepted')
    expect(clean('Sent x-api-key: abc123 and api-key=xyz789; retry')).toBe('Sent x-api-key: [REDACTED] and api-key=[REDACTED]; retry')
    expect(clean('Proxy-Authorization: Basic dXNlcjpwdw== denied')).toBe('Proxy-Authorization: [REDACTED] denied')
    expect(clean('Request had Cookie: session=abc; theme=dark')).toBe('Request had Cookie: [REDACTED]')
  })

  it.each([
    '"Authorization": "Bearer fixture-secret"',
    'authorization="Bearer fixture-secret"',
    'Authorization: Bearer "fixture-secret"',
    String.raw`Authorization: "Bearer escaped\"fixture-secret"`,
    "'X-Api-Key': 'fixture-secret'",
    'copilot-session-token: "fixture-secret"',
    '"Cookie": "a=fixture-secret; b=second-secret"',
  ])('hides the entire quoted credential in %s', (diagnostic) => {
    const result = clean(`Account suspended. ${diagnostic} See https://help.example/guide`)
    expect(result).not.toMatch(/fixture-secret|second-secret/)
    expect(result).toContain('[REDACTED]')
    expect(result).toContain('See https://help.example/guide')
    expect(clean(result!)).toBe(result)
  })

  it('drops user info and credential-shaped parameters from a URL and keeps the rest of it', () => {
    expect(clean('Use https://user:secret@gateway.example:8443/v1/models instead')).toBe('Use https://gateway.example:8443/v1/models instead')
    expect(clean('Called https://gateway.example/v1/models?page=2&api_key=abc123&token=def456 and failed'))
      .toBe('Called https://gateway.example/v1/models?page=2&api_key=[REDACTED]&token=[REDACTED] and failed')
    expect(clean('See https://help.example/docs?page=2#usage')).toBe('See https://help.example/docs?page=2#usage')
    expect(clean('Reach us at support@example.com or http://198.51.100.7:8080/')).toBe('Reach us at support@example.com or http://198.51.100.7:8080/')
  })

  it('reads a long dotted run once: user info is found only after a short scheme', () => {
    const dotted = 'a.'.repeat(8_000)
    expect(dotted.startsWith(clean(dotted)!.replace(/…$/, ''))).toBe(true)
    // A scheme is at most 32 characters, which is what keeps the scan linear on such runs.
    const overlong = `${'a'.repeat(40)}://user:secret@gateway.example/`
    expect(clean(overlong)).toBe(overlong)
    for (const scheme of ['https', 'git+ssh', 's3', 'x-custom.v2']) {
      expect(clean(`see ${scheme}://user:secret@gateway.example/path`)).toBe(`see ${scheme}://gateway.example/path`)
    }
  })

  it('leaves a sentence that merely mentions authorization', () => {
    for (const sentence of ['Authorization failed for this route', 'The key has no authorization for this model', 'Invalid Authentication']) {
      expect(clean(sentence)).toBe(sentence)
    }
  })

  it('still redacts the key first, and bounds what is left', () => {
    expect(clean(`Reason ${KEY} given\n    at a.b (/srv/x.js:1:1)`)).toBe('Reason [REDACTED] given')
    const long = clean(`${'word '.repeat(300)}\n    at a.b (/srv/x.js:1:1)`)!
    expect(Array.from(long)).toHaveLength(400)
  })
})

describe('replyAsText', () => {
  it('leaves a plain-text reply exactly as it came', () => {
    expect(replyAsText(GATEWAY_REFUSAL)).toBe(GATEWAY_REFUSAL)
    expect(replyAsText('')).toBe('')
    expect(replyAsText('a < b and c > d')).toBe('a < b and c > d')
  })

  it("reduces a server's stock page to its title", () => {
    expect(replyAsText(TOMCAT_404)).toBe('HTTP Status 404 – Not Found')
  })

  it('keeps the words of a short page that has no title', () => {
    expect(replyAsText('<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>'))
      .toBe('403 Forbidden Request forbidden by administrative rules.')
  })

  it('prefers a short page body over a bare title', () => {
    expect(replyAsText('<html><head><title>Error</title></head><body>Request forbidden by administrative rules.</body></html>'))
      .toBe('Request forbidden by administrative rules.')
  })

  describe('with the key the page may echo', () => {
    const page = (padding: number) => `<html><body><p>${'x'.repeat(padding)} your key ${KEY} is invalid</p></body></html>`

    it.each([150, 170, 180, 190, 195, 199, 200, 210])('keeps no part of the key when the summary cuts at 200 characters (key at %i)', (padding) => {
      const summary = replyAsText(page(padding), KEY)!
      expect(summary).not.toMatch(keyFragment)
      expect(sanitizeGatewayText(summary, KEY)).not.toMatch(keyFragment)
    })

    it('strips a diagnostic frame before the HTML summary can cut its closing parenthesis', () => {
      const reason = 'Account suspended. '
      const summary = replyAsText(`<p>${reason}at verify (/srv/private/check.js:12:${'3'.repeat(180)})</p>`, KEY)
      expect(summary).toBe(reason.trim())
    })

    it('shows the key as redacted when it falls inside the summary', () => {
      expect(replyAsText('<html><body>Invalid key ' + KEY + ' for this route</body></html>', KEY)).toBe('Invalid key [REDACTED] for this route')
    })

    it('redacts a key that is only whole once entities are decoded', () => {
      const encoded = KEY.replace('-', '&#45;')
      const summary = replyAsText(`<p>${'x'.repeat(185)} key ${encoded} is invalid</p>`, KEY)!
      expect(summary).not.toMatch(keyFragment)
    })

    it('keeps no part of the key at the end of the page the summary reads', () => {
      for (const padding of [7900, 7960, 7975, 7990, 7999]) {
        const summary = replyAsText(`<p>${'<b></b>'.repeat(Math.floor(padding / 7))}${KEY}</p>${'y'.repeat(100)}`, KEY) ?? ''
        expect(summary).not.toMatch(keyFragment)
      }
    })
  })

  it('decodes entities and never returns markup characters', () => {
    expect(replyAsText('<p>Quota &amp; billing: &quot;limit&quot; &#26080;&#x6548; &lt;b&gt;bold&lt;/b&gt; &nbsp;done</p>'))
      .toBe('Quota & billing: "limit" 无效 b bold /b done')
  })

  it('ignores scripts, styles and comments', () => {
    expect(replyAsText('<html><!-- hidden --><script>var x = "<b>"</script><style>p{}</style><body>Down for maintenance</body></html>'))
      .toBe('Down for maintenance')
  })

  it('cuts a long untitled page and survives an unterminated tag', () => {
    const long = replyAsText(`<div>${'word '.repeat(200)}</div>`)!
    expect(Array.from(long)).toHaveLength(200)
    expect(long.endsWith('…')).toBe(true)
    expect(replyAsText('<p>Gateway down</p><div class="x')).toBe('Gateway down')
  })

  it('has no words for a page with no text', () => {
    expect(replyAsText('<html><head></head><body><img src="x"></body></html>')).toBeUndefined()
  })

  describe('reads a page once, from first character to last', () => {
    const summary = (page: string) => replyAsText(page, KEY)

    it('reads only the first part of a page', () => {
      const early = `<title>Early</title><p>${'x'.repeat(9_000)}</p>`
      expect(summary(early)).toBe('Early')
      const late = `<p>${'x'.repeat(8_100)}</p><title>Late</title>`
      expect(summary(late)).toBe(`${'x'.repeat(199)}…`)
      // A title the cut falls inside is never closed, so it is only a tag.
      expect(summary(`<title>${'x'.repeat(8_100)}</title>`)).toBe(`${'x'.repeat(199)}…`)
    })

    it('treats a title, comment, style or script the page never closes as the page ends', () => {
      expect(summary('<html><title>Not closed<body>Real words</body>')).toBe('Not closed Real words')
      expect(summary('<p>Before</p><!-- never closed <p>after</p>')).toBe('Before')
      expect(summary('<p>Seen</p><style>p{color:red} never closed <p>hidden</p>')).toBe('Seen')
      expect(summary('<p>Seen</p><script>var x = "<p>hidden</p>" never closed')).toBe('Seen')
    })

    it('copes with tags that are cut off, repeated or not tags at all', () => {
      expect(summary(`${'<title '.repeat(5_000)}`)).toBeUndefined()
      expect(summary(`${'<title>'.repeat(500)}Words`)).toBe('Words')
      expect(summary(`${'<!--'.repeat(2_000)}`)).toBeUndefined()
      expect(summary(`<head>${'<style '.repeat(2_000)}`)).toBeUndefined()
      expect(summary('<p>5 < 6 and 7 > 3</p>')).toBe('5 6 and 7 3')
      expect(summary('<p>Seen</p><b class="x')).toBe('Seen')
    })

    it('skips declarations and instructions', () => {
      expect(summary('<?xml version="1.0"?><!DOCTYPE error><error>Service down</error>')).toBe('Service down')
    })

    it('reads tags in any case and closing tags with spaces', () => {
      expect(summary(`<HTML><HEAD><TITLE >Upper</TITLE ></HEAD><BODY>${'word '.repeat(60)}</BODY></HTML>`)).toBe('Upper')
      expect(summary('<HTML><HEAD><TITLE>Upper</TITLE></HEAD><BODY>x</BODY></HTML>')).toBe('x')
    })

    it('takes the first title as the page\'s and leaves any other out of its words', () => {
      expect(summary('<head><title>First</title></head><body><svg><title>Second</title></svg>Words here</body>')).toBe('Words here')
      expect(summary(`<head><title>First</title></head><body><title>Second</title>${'word '.repeat(60)}</body>`)).toBe('First')
    })

    it('shows nothing of a head beyond its title', () => {
      expect(summary('<head><meta charset="utf-8">stray text<title>Title</title></head>')).toBe('Title')
    })
  })
})
