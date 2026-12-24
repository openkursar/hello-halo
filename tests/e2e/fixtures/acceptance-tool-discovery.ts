import type { ModelRequest, ModelReply, ModelToolCall } from './acceptance-model'

export type ModelToolPlan = { call: ModelToolCall } | { error: string }

export type DiscoveredTool = Record<string, unknown> & { name?: unknown; description?: unknown; input_schema?: unknown; usage_guide?: unknown }

/** The definitions and notice in a ToolSearch result, whichever result shape the SDK uses. */
export function readDiscovery(payload: unknown): { tools: DiscoveredTool[]; notice?: string } | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const value = payload as { tools?: unknown; targets?: unknown; notice?: unknown }
  const notice = typeof value.notice === 'string' ? value.notice : undefined
  if (Array.isArray(value.tools)) return { tools: value.tools as DiscoveredTool[], notice }
  if (!Array.isArray(value.targets)) return undefined
  const tools = value.targets.map(entry => {
    if (!entry || typeof entry !== 'object') return entry as DiscoveredTool
    const target = entry as Record<string, unknown>
    return { ...target, name: target.name ?? target.tool, input_schema: target.input_schema ?? target.arguments_schema }
  })
  return { tools, notice }
}

function sameJson(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => sameJson(actual[index], item))
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false
    const keys = Object.keys(expected)
    return keys.length === Object.keys(actual).length && keys.every(key => sameJson((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]))
  }
  return actual === expected
}

function holdsJson(value: unknown, expected: unknown): boolean {
  if (sameJson(value, expected)) return true
  if (Array.isArray(value)) return value.some(item => holdsJson(item, expected))
  return !!value && typeof value === 'object' && Object.values(value).some(item => holdsJson(item, expected))
}

/** Whether text carries a JSON value equal to `expected` (key order free), however it is wrapped. */
export function carriesJson(text: string, expected: unknown): boolean {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let quoted = false
    for (let index = start; index < text.length; index++) {
      const character = text[index]
      if (quoted) {
        if (character === '\\') index++
        else if (character === '"') quoted = false
      } else if (character === '"') quoted = true
      else if (character === '{') depth++
      else if (character === '}' && --depth === 0) {
        try { if (holdsJson(JSON.parse(text.slice(start, index + 1)), expected)) return true } catch { /* not JSON */ }
        break
      }
    }
  }
  return false
}

function matches(actual: string, requested: string): boolean {
  if (actual === requested || actual.endsWith(`__${requested}`)) return true
  // Long service names can leave the tool name intact but append a disambiguating tag.
  if (!actual.startsWith('mcp__') || actual.length > 64) return false
  const tag = /_T[0-9a-f]{24}(?:_[1-9]\d*)?$/.exec(actual)
  return !!tag && actual.slice(0, tag.index).endsWith(`__${requested}`)
}

/** A scripted model reads definitions from its search result, never from a private tool registry. */
export function planModelTool(request: ModelRequest, name: string, input: Record<string, unknown>, id: string): ModelToolPlan {
  const direct = request.tools.filter(tool => matches(tool, name))
  if (direct.length === 1) return { call: { id, name: direct[0], input } }
  if (direct.length > 1) return { error: `Multiple advertised tools match ${name}` }
  if (!request.tools.includes('ToolSearch') || !request.tools.includes('CallTool')) {
    return { error: `No advertised tool or client discovery gateway for ${name}` }
  }
  const searchId = `${id}-search`
  const fullId = `${id}-definition`
  const searchCalls = new Set<string>()
  for (const message of request.messages) {
    for (const call of message.tool_calls ?? []) {
      if (call.function?.name === 'ToolSearch') searchCalls.add(String(call.id))
    }
    if (Array.isArray(message.content)) for (const block of message.content) {
      if (block.type === 'tool_use' && block.name === 'ToolSearch') searchCalls.add(String(block.id))
    }
  }
  const current = request.toolResults.find(item => item.id === fullId && searchCalls.has(item.id)) ?? request.toolResults.find(item => item.id === searchId && searchCalls.has(item.id))
  if (current?.error) return { error: `ToolSearch failed for ${name}: ${current.text}` }
  const known = new Map<string, Record<string, unknown>>()
  const latest = new Map<string, Record<string, unknown>>()
  for (const receipt of request.toolResults) {
    if (!searchCalls.has(receipt.id) || receipt.error) continue
    let payload: unknown
    try { payload = JSON.parse(receipt.text) } catch {
      if (receipt === current) return { error: `ToolSearch did not return JSON definitions for ${name}` }
      continue
    }
    const entries = readDiscovery(payload)?.tools
    if (!entries) {
      if (receipt === current) return { error: `ToolSearch did not return definitions for ${name}` }
      continue
    }
    const matching = entries.filter(entry => entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string' && matches((entry as { name: string }).name, name))
    if (receipt === current && matching.length === 0) return { error: `Expected one discovered ${name}; received 0` }
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const tool = entry as Record<string, unknown>
      if (typeof tool.name !== 'string' || !matches(tool.name, name)) continue
      if (typeof tool.version !== 'string') return { error: `Invalid discovered version for ${name}` }
      latest.set(tool.name, tool)
      const previous = known.get(tool.name)
      if (tool.already_loaded === true) {
        if (previous?.version !== tool.version) known.delete(tool.name)
        continue
      }
      if (typeof tool.description !== 'string' || !tool.input_schema || typeof tool.input_schema !== 'object' || Array.isArray(tool.input_schema)) {
        return { error: `ToolSearch did not deliver a complete definition for ${name}` }
      }
      known.set(tool.name, tool)
    }
  }
  if (latest.size > 1) return { error: `Multiple discovered tools match ${name}` }
  if (known.size === 1) {
    const tool = [...known.values()][0]
    return { call: { id, name: 'CallTool', input: { tool: tool.name, arguments: JSON.stringify(input) } } }
  }
  const summary = [...latest.values()][0]
  if (summary) {
    if (current?.id === fullId) return { error: `ToolSearch did not deliver the current complete definition for ${name}` }
    return { call: { id: fullId, name: 'ToolSearch', input: { query: `select:${summary.name}` } } }
  }
  return { call: { id: searchId, name: 'ToolSearch', input: { query: name, max_results: 10 } } }
}

export function replyWithModelTool(
  request: ModelRequest, name: string, input: Record<string, unknown>, id: string, issues: string[],
): ModelReply {
  const next = planModelTool(request, name, input, id)
  if ('call' in next) return { tools: [next.call] }
  issues.push(next.error)
  return { text: `The requested fixture tool is unavailable: ${name}.` }
}

export function createToolDiscoveryScenario(label: string, complete: (request: ModelRequest, answer: string) => ModelReply = (_request, answer) => ({ text: answer })) {
  const requests = new Map<string, ModelRequest[]>()
  const results = new Map<string, string>()
  const issues: string[] = []
  let phase = 'discover'
  let target: string | undefined
  return {
    requests, results, issues,
    get target() { return target },
    start(next: string) { phase = next },
    respond(request: ModelRequest): ModelReply {
      const turn = requests.get(phase) ?? []
      turn.push(request)
      requests.set(phase, turn)
      const id = `${label}-${phase}`
      const answer = `Channel operation recorded: ${id}.`
      const result = request.toolResults.find(item => item.id === id)
      if (result) {
        results.set(phase, result.text)
        return complete(request, answer)
      }
      if (phase === 'discover') {
        const next = planModelTool(request, 'echo_acceptance', { value: id }, id)
        if ('call' in next) {
          if (next.call.name === 'CallTool') target = String(next.call.input.tool)
          return { tools: [next.call] }
        }
        issues.push(next.error)
      } else if (target) {
        return { tools: [{ id, name: 'CallTool', input: { tool: target, arguments: JSON.stringify({ value: id }) } }] }
      } else issues.push('No complete tool definition was delivered before continuation')
      return { text: answer }
    },
  }
}
