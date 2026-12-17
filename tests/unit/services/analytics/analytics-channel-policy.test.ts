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

  it('keeps existing run identifiers but withholds private telemetry dimensions from product channels', () => {
    const ga = new GAProvider({ measurementId: 'G-TEST', apiSecret: 'secret' })
    const baidu = new BaiduProvider({ siteId: 'site' })
    const properties = { appId: 'app-1', runId: 'run-1' }
    for (const channel of [ga, baidu]) {
      expect(channel.project!({ name: 'app.run.started', properties: {
        ...properties, specId: 'name', eventId: 'receipt', activityId: 'activity', startedAt: 10,
      }, timestamp: 1 })).toEqual({ name: 'app.run.started', properties, timestamp: 1 })
      expect(channel.project!({ name: 'mcp.connect', properties: { scene: 'probe' } })).toBeNull()
      expect(channel.project!({ name: 'mcp.connect', properties: { scene: 'test', status: 'connected', mcpId: 'private' } })?.properties)
        .toEqual({ status: 'connected' })
    }
  })
})
