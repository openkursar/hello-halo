import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ResultNotice } from '../../../src/renderer/components/settings/ResultNotice'

const render = (props: { valid: boolean; message?: string; detail?: string }) => renderToStaticMarkup(createElement(ResultNotice, props))

describe('ResultNotice', () => {
  it('shows a failed connection test with the gateway\'s own words under the category', () => {
    const html = render({ valid: false, message: 'Access denied - check API key permissions', detail: 'ip blacklist denied: not served here' })
    expect(html).toContain('role="alert"')
    expect(html).toMatch(/>Access denied - check API key permissions<[\s\S]*>ip blacklist denied: not served here</)
    expect(html).toContain('select-text')
  })

  it('does not repeat a gateway text that says the same as the category', () => {
    const html = render({ valid: false, message: 'Invalid API key', detail: ' Invalid API key ' })
    expect(html.match(/Invalid API key/g)).toHaveLength(1)
  })

  it('shows a success as a status without detail', () => {
    const html = render({ valid: true, message: 'Connection successful' })
    expect(html).toContain('role="status"')
    expect(html).toContain('Connection successful')
  })
})
