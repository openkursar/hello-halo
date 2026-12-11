import { describe, expect, it } from 'vitest'
import { GAProvider } from '../../../../src/main/services/analytics/providers/ga'
import { BaiduProvider } from '../../../../src/main/services/analytics/providers/baidu'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'

describe('analytics channel policy', () => {
  it('keeps product and diagnostic destinations separate', () => {
    const ga = new GAProvider({ measurementId: 'G-TEST', apiSecret: 'secret' })
    const baidu = new BaiduProvider({ siteId: 'site' })
    const telemetry = new TelemetryProvider({ endpoint: 'https://example.test', apiKey: 'k' })

    expect(ga.purposes).toEqual(['product'])
    expect(baidu.purposes).toEqual(['product'])
    expect(telemetry.purposes).toEqual(['product', 'diagnostic'])
  })

  it('leaves existing product events untouched', () => {
    const ga = new GAProvider({ measurementId: 'G-TEST', apiSecret: 'secret' })
    const event = { name: 'app.run.started', properties: { appId: 'app-1', runId: 'run-1' }, timestamp: 1 }
    expect(ga.project!(event)).toBe(event)
  })
})
