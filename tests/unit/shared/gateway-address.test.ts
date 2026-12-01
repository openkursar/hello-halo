import { describe, expect, it } from 'vitest'
import { gatewayBaseUrl, sameGatewayAddress } from '../../../src/shared/gateway-address'

describe('gatewayBaseUrl', () => {
  it.each([
    ['http://192.0.2.10/public', 'http://192.0.2.10/public'],
    [' \u200Bhttp://192.0.2.10/public/\u00A0', 'http://192.0.2.10/public'],
    ['http://192.0.2.10/public/chat/completions', 'http://192.0.2.10/public'],
    ['http://198.51.100.7:8080/llm-gw/v1/chat/completions/', 'http://198.51.100.7:8080/llm-gw/v1'],
    ['https://api.example.com/v1/completions', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/responses', 'https://api.example.com/v1'],
    ['http://198.51.100.7:8080/llm-gw/v1/chat', 'http://198.51.100.7:8080/llm-gw/v1'],
    ['https://api.example.com/chat', 'https://api.example.com/chat'],
    ['gateway.example/v1', 'http://gateway.example/v1'],
    ['', ''],
    [' \u200B ', '']
  ])('reads %j as %j', (url, expected) => {
    expect(gatewayBaseUrl(url)).toBe(expected)
  })

  it('reads a missing address as none', () => {
    expect(gatewayBaseUrl(undefined)).toBe('')
  })
})

describe('sameGatewayAddress', () => {
  it.each([
    ['a base under a path and the chat endpoint a connection test stores', 'http://192.0.2.10/public', 'http://192.0.2.10/public/chat/completions'],
    ['an intranet base and its chat endpoint', 'http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8080/llm-gw/v1/chat/completions'],
    ['a chat endpoint cut short after its version', 'http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8080/llm-gw/v1/chat'],
    ['a trailing slash', 'http://192.0.2.10/public/', 'http://192.0.2.10/public'],
    ['pasted padding', ' http://192.0.2.10/public\u00A0', 'http://192.0.2.10/public']
  ])('names one gateway for %s', (_label, a, b) => {
    expect(sameGatewayAddress(a, b)).toBe(true)
    expect(sameGatewayAddress(b, a)).toBe(true)
  })

  it.each([
    ['another path', 'http://192.0.2.10/public', 'http://192.0.2.10/other'],
    ['another host', 'http://192.0.2.10/public', 'http://192.0.2.11/public'],
    ['another version', 'http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8080/llm-gw/v2'],
    ['another port', 'http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8081/llm-gw/v1']
  ])('names two gateways for %s', (_label, a, b) => {
    expect(sameGatewayAddress(a, b)).toBe(false)
  })

  it('never matches an empty address, not even another empty one', () => {
    expect(sameGatewayAddress('', '')).toBe(false)
    expect(sameGatewayAddress(undefined, 'http://192.0.2.10/public')).toBe(false)
  })
})
