/**
 * computeSessionInputsFingerprint: detects a changed tool set or system prompt
 * so a live app-chat / automation session is rebuilt on the next send instead of
 * silently reusing a subprocess wired with the old capabilities.
 *
 * Regression context: MCP servers and the system prompt are frozen at session
 * creation and are NOT part of the credentials/knowledge fingerprints. Toggling a
 * digital human's AI Browser permission changes both the injected MCP set and the
 * prompt, but the reuse check ignored them — so the change only "took effect" if a
 * fire-and-forget restart happened to win a race (the flaky behavior users saw).
 */

import { describe, expect, it, vi } from 'vitest'

// Newly reachable via ai-sources/manager.ts or mcp-manager.ts pulling in
// analytics.service.ts (which statically imports providers/baidu.ts's
// `BrowserWindow` from 'electron') — mock it out like every other test that
// touches this transitive chain, so this file's own module graph controls
// what it needs rather than the real telemetry provider stack.
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() }
}))

import { computeSessionInputsFingerprint, markMcpServerSettings } from '../../../../src/main/services/agent/sdk-config'
import { generatePromptInstructions } from '../../../../src/main/platform/memory/prompt'
import { markInstalledMcpContext } from '../../../../src/main/services/agent/tool-discovery'
import type { InstalledApp } from '../../../../src/shared/apps/app-types'

describe('computeSessionInputsFingerprint', () => {
  const withDiscovery = (engineId: string, summary: string, loading: 'eager' | 'deferred' = 'deferred', model = 'claude-sonnet-4-6') => ({
    engineId,
    apiCredentials: { model },
    mcpServers: { customer: markInstalledMcpContext({}, {
      id: 'customer', spec: { type: 'mcp', description: 'Customers' },
      userOverrides: { mcpContext: { loading, summary } },
    } as InstalledApp) },
  })

  it('rebuilds Halo sessions for changed effective discovery preferences', () => {
    const initial = computeSessionInputsFingerprint(withDiscovery('halo', 'Orders'))
    expect(initial).toBe(computeSessionInputsFingerprint(withDiscovery('halo', 'Orders')))
    expect(initial).not.toBe(computeSessionInputsFingerprint(withDiscovery('halo', 'Invoices')))
    expect(initial).not.toBe(computeSessionInputsFingerprint(withDiscovery('halo', 'Orders', 'eager')))
  })

  it.each(['anthropic', 'codex', 'dsh'])('does not change %s inputs for Halo-only preferences', engineId => {
    expect(computeSessionInputsFingerprint(withDiscovery(engineId, 'Orders')))
      .toBe(computeSessionInputsFingerprint(withDiscovery(engineId, 'Invoices', 'eager')))
  })

  it('rebuilds a Halo session whose model crosses the on-demand list, and ignores preferences off it', () => {
    expect(computeSessionInputsFingerprint(withDiscovery('halo', 'Orders')))
      .not.toBe(computeSessionInputsFingerprint(withDiscovery('halo', 'Orders', 'deferred', 'glm-5.3-flash')))
    expect(computeSessionInputsFingerprint(withDiscovery('halo', 'Orders', 'deferred', 'glm-5.3-flash')))
      .toBe(computeSessionInputsFingerprint(withDiscovery('halo', 'Invoices', 'eager', 'kimi-k2.5')))
  })

  it.each(['xml', 'json'])('does not apply discovery preferences to explicit %s tool calling', toolCallingMode => {
    expect(computeSessionInputsFingerprint({ ...withDiscovery('halo', 'Orders'), toolCallingMode }))
      .toBe(computeSessionInputsFingerprint({ ...withDiscovery('halo', 'Invoices', 'eager'), toolCallingMode }))
  })

  it('distinguishes a built-in from a same-name installation without relying on tool discovery', () => {
    const fingerprint = (server: object) => computeSessionInputsFingerprint({ mcpServers: { 'image-gen': server } })
    const installed = (id: string) => markInstalledMcpContext({}, { id, spec: { type: 'mcp' } } as InstalledApp)
    expect(fingerprint(installed('one'))).toBe(fingerprint(installed('one')))
    expect(fingerprint(installed('one'))).not.toBe(fingerprint(installed('two')))
    expect(fingerprint(installed('one'))).not.toBe(fingerprint({ type: 'sdk' }))
  })

  it('is stable for identical inputs', () => {
    const opts = { systemPrompt: 'You are Ada.', mcpServers: { 'web-search': {}, 'halo-docs': {} } }
    expect(computeSessionInputsFingerprint(opts)).toBe(computeSessionInputsFingerprint({ ...opts }))
  })

  it('is order-independent for the MCP server set', () => {
    const a = { systemPrompt: 'p', mcpServers: { 'ai-browser': {}, 'web-search': {} } }
    const b = { systemPrompt: 'p', mcpServers: { 'web-search': {}, 'ai-browser': {} } }
    expect(computeSessionInputsFingerprint(a)).toBe(computeSessionInputsFingerprint(b))
  })

  it('changes when a capability tool is added (browser enabled)', () => {
    const off = { systemPrompt: 'p', mcpServers: { 'web-search': {}, 'halo-docs': {} } }
    const on = { systemPrompt: 'p', mcpServers: { 'web-search': {}, 'halo-docs': {}, 'ai-browser': {} } }
    expect(computeSessionInputsFingerprint(off)).not.toBe(computeSessionInputsFingerprint(on))
  })

  it('changes when a server is removed', () => {
    const before = { mcpServers: { 'web-search': {}, 'halo-docs': {} } }
    const after = { mcpServers: { 'web-search': {} } }
    expect(computeSessionInputsFingerprint(before)).not.toBe(computeSessionInputsFingerprint(after))
  })

  it('keeps memory instructions stable, but refreshes a changed author identity', () => {
    const prompt = (authorTag: string) => ({
      systemPrompt: generatePromptInstructions('session', { authorTag }),
    })
    expect(computeSessionInputsFingerprint(prompt('im#abcd')))
      .toBe(computeSessionInputsFingerprint(prompt('im#abcd')))
    expect(computeSessionInputsFingerprint(prompt('im#abcd')))
      .not.toBe(computeSessionInputsFingerprint(prompt('im-guest#abcd')))
  })

  it('changes when the system prompt changes (prompt/config edit)', () => {
    const before = { systemPrompt: 'You are Ada.', mcpServers: { 'web-search': {} } }
    const after = { systemPrompt: 'You are Ada. Disabled: Email.', mcpServers: { 'web-search': {} } }
    expect(computeSessionInputsFingerprint(before)).not.toBe(computeSessionInputsFingerprint(after))
  })

  it('keeps ordinary fingerprints unchanged and rebuilds only for an explicit snapshot bypass', () => {
    const options = { systemPrompt: 'p', mcpServers: {} }
    const ordinary = computeSessionInputsFingerprint(options)
    expect(computeSessionInputsFingerprint({ ...options, systemPromptSnapshot: undefined })).toBe(ordinary)
    expect(computeSessionInputsFingerprint({ ...options, systemPromptSnapshot: true })).toBe(ordinary)
    expect(computeSessionInputsFingerprint({ ...options, systemPromptSnapshot: false })).not.toBe(ordinary)
  })

  it('changes when the appended context of a preset prompt changes (halo engine)', () => {
    const preset = (append: string) => ({ systemPrompt: { type: 'preset', preset: 'default', append } })
    expect(computeSessionInputsFingerprint(preset('You are Ada.')))
      .toBe(computeSessionInputsFingerprint(preset('You are Ada.')))
    expect(computeSessionInputsFingerprint(preset('You are Ada.')))
      .not.toBe(computeSessionInputsFingerprint(preset('You are Ada. Disabled: Email.')))
  })

  it('ignores in-process server object identity (only names matter)', () => {
    const a = { systemPrompt: 'p', mcpServers: { 'ai-browser': { instance: {} } } }
    const b = { systemPrompt: 'p', mcpServers: { 'ai-browser': { instance: {}, other: 1 } } }
    expect(computeSessionInputsFingerprint(a)).toBe(computeSessionInputsFingerprint(b))
  })

  it('changes when a server keeping the settings it was built from was built from other settings', () => {
    const opts = (settings: unknown) => ({
      systemPrompt: 'p',
      mcpServers: { 'halo-email': markMcpServerSettings({ instance: {} }, settings), 'web-search': {} },
    })
    expect(computeSessionInputsFingerprint(opts({ host: 'a', password: 'x' })))
      .toBe(computeSessionInputsFingerprint(opts({ host: 'a', password: 'x' })))
    expect(computeSessionInputsFingerprint(opts({ host: 'a', password: 'x' })))
      .not.toBe(computeSessionInputsFingerprint(opts({ host: 'a', password: 'y' })))
  })

  it('handles missing mcpServers / systemPrompt without throwing', () => {
    expect(() => computeSessionInputsFingerprint({})).not.toThrow()
    expect(computeSessionInputsFingerprint({})).toBe(computeSessionInputsFingerprint({ mcpServers: {} }))
  })

  it('changes when permissionMode differs (owner bypass vs guest default)', () => {
    const owner = { systemPrompt: 'p', mcpServers: { 'web-search': {} }, permissionMode: 'bypassPermissions' }
    const guest = { systemPrompt: 'p', mcpServers: { 'web-search': {} }, permissionMode: 'default' }
    expect(computeSessionInputsFingerprint(owner)).not.toBe(computeSessionInputsFingerprint(guest))
  })

  it('changes when the guest disallowedTools blacklist differs', () => {
    const a = { systemPrompt: 'p', mcpServers: { 'web-search': {} }, permissionMode: 'default', disallowedTools: ['Bash', 'Write'] }
    const b = { systemPrompt: 'p', mcpServers: { 'web-search': {} }, permissionMode: 'default', disallowedTools: ['Bash'] }
    expect(computeSessionInputsFingerprint(a)).not.toBe(computeSessionInputsFingerprint(b))
  })

  it('is order-independent for the disallowedTools set', () => {
    const a = { systemPrompt: 'p', disallowedTools: ['Bash', 'Write', 'Read'] }
    const b = { systemPrompt: 'p', disallowedTools: ['Read', 'Bash', 'Write'] }
    expect(computeSessionInputsFingerprint(a)).toBe(computeSessionInputsFingerprint(b))
  })

  it('changes when the dangerously-skip-permissions extra arg is dropped (guest)', () => {
    const owner = { systemPrompt: 'p', extraArgs: { 'dangerously-skip-permissions': true } }
    const guest = { systemPrompt: 'p', extraArgs: {} }
    expect(computeSessionInputsFingerprint(owner)).not.toBe(computeSessionInputsFingerprint(guest))
  })

  it('does not collapse a rule containing a comma into two rules', () => {
    // Bash whitelist rules are user-authored text and commas are ordinary
    // command characters; a bare ',' join hashed ['a,b'] and ['a','b'] the
    // same, which reads as "inputs unchanged" and reuses a session built on
    // different rules.
    const one = computeSessionInputsFingerprint({ systemPrompt: 'p', allowedTools: ['a,b'] })
    const two = computeSessionInputsFingerprint({ systemPrompt: 'p', allowedTools: ['a', 'b'] })
    expect(one).not.toBe(two)
  })

  it('keeps element boundaries in disallowedTools as well', () => {
    const one = computeSessionInputsFingerprint({ systemPrompt: 'p', disallowedTools: ['a,b'] })
    const two = computeSessionInputsFingerprint({ systemPrompt: 'p', disallowedTools: ['a', 'b'] })
    expect(one).not.toBe(two)
  })

  it('does not let content shift between adjacent list fields', () => {
    // With bare joins, disallowed=['a','b'] + allowed=['c'] and
    // disallowed=['a'] + allowed=['b','c'] would produce the same material.
    const one = computeSessionInputsFingerprint({
      systemPrompt: 'p', disallowedTools: ['a', 'b'], allowedTools: ['c'],
    })
    const two = computeSessionInputsFingerprint({
      systemPrompt: 'p', disallowedTools: ['a'], allowedTools: ['b', 'c'],
    })
    expect(one).not.toBe(two)
  })

  it('is order-independent for the allowedTools rule set', () => {
    const a = { systemPrompt: 'p', allowedTools: ['Bash(ls)', 'Read'] }
    const b = { systemPrompt: 'p', allowedTools: ['Read', 'Bash(ls)'] }
    expect(computeSessionInputsFingerprint(a)).toBe(computeSessionInputsFingerprint(b))
  })
})
