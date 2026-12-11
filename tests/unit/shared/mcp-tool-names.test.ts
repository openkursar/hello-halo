import { describe, expect, it } from 'vitest'
import { projectMcpToolChoices, updateMcpToolChoices } from '../../../src/shared/apps/mcp-tool-names'

const names = ['record.lookup', 'record_lookup', 'export']

describe('MCP tool choices', () => {
  it('writes the selected original name, even if it looks like an old alias', () => {
    const next = updateMcpToolChoices(names, [], [], ['record_lookup'])
    expect(next).toEqual({ disabledTools: ['record_lookup'], legacyDisabledTools: [] })
    expect(projectMcpToolChoices(names, next.disabledTools, next.legacyDisabledTools).disabled).toEqual(['record_lookup'])
  })

  it('preserves ambiguous or unobserved old choices on unrelated edits', () => {
    const old = ['record_lookup', 'missing_tool']
    expect(projectMcpToolChoices(names, [], old)).toEqual({ disabled: ['record.lookup', 'record_lookup'], unresolved: ['missing_tool'] })
    expect(updateMcpToolChoices(names, [], old, [...names, 'missing_tool'])).toEqual({ disabledTools: ['export'], legacyDisabledTools: old })
  })

  it('keeps the other known tool off when the user explicitly enables one legacy match', () => {
    expect(updateMcpToolChoices(names, [], ['record_lookup'], ['record_lookup'])).toEqual({
      disabledTools: ['record_lookup'], legacyDisabledTools: [],
    })
  })
})
