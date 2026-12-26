/**
 * Executable MCP definitions shared by every engine.
 *
 * Halo builds its whole in-process tool set — AI Browser, memory, web search,
 * the Apps surface, notifications — before it knows which engine will run
 * them. Halo's Worker serializes this server contract into callbacks, while
 * external engines reach the same handlers through `sdk-bridge.ts`.
 *
 * Building descriptors without their handlers is not an option, however
 * unreachable a handler may look for a given engine: the bridge makes them all
 * reachable, and a server that lists a tool it cannot run gives the model a
 * tool that always fails.
 */

import { getParseErrorMessage, objectFromShape, safeParseAsync } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import type { z } from 'zod'
import type {
  SdkMcpServerConfig,
  SdkMcpServerInstance,
  SdkMcpToolDefinition,
} from './types'

type ToolInput<Schema extends Record<string, z.ZodTypeAny>> = { [K in keyof Schema]: z.infer<Schema[K]> }

export function tool<Schema extends Record<string, z.ZodTypeAny>>(
  name: string,
  description: string,
  inputSchema: Schema,
  handler: (args: ToolInput<Schema>, extra?: unknown) => Promise<any>,
  extras?: {
    annotations?: Record<string, unknown>
    searchHint?: string
    alwaysLoad?: boolean
    advertisedInputSchema?: Partial<Record<keyof Schema, z.ZodTypeAny>>
  }
): SdkMcpToolDefinition {
  const meta: Record<string, unknown> = {}
  if (extras?.searchHint) meta.searchHint = extras.searchHint
  if (extras?.alwaysLoad) meta.alwaysLoad = extras.alwaysLoad

  return {
    name,
    description,
    inputSchema,
    advertisedInputSchema: extras?.advertisedInputSchema,
    annotations: extras?.annotations,
    _meta: Object.keys(meta).length > 0 ? meta : undefined,
    handler,
  }
}

export function createSdkMcpServer(options: {
  name: string
  version?: string
  description?: string
  instructions?: string
  toolCallTimeoutMs?: number
  tools?: SdkMcpToolDefinition[]
}): SdkMcpServerConfig {
  const { name, version = '1.0.0', description, instructions, tools = [] } = options
  const registered = tools.map((definition) => {
    const schema = objectFromShape(definition.inputSchema)
    return { definition, schema, jsonSchema: undefined as Record<string, unknown> | undefined }
  })

  const instance: SdkMcpServerInstance = {
    name,
    version,
    description,
    instructions,
    toolCallTimeoutMs: options.toolCallTimeoutMs,
    async callTool(toolName: string, args: Record<string, unknown>, extra?: { signal?: AbortSignal }) {
      const registeredTool = registered.find((candidate) => candidate.definition.name === toolName)
      if (!registeredTool) return undefined
      const { definition } = registeredTool
      if (definition.advertisedInputSchema && args && Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema, key))) {
        console.warn(`[Agent][mcp] unknown argument rejected server=${name} tool=${toolName}`)
        return { isError: true, content: [{ type: 'text', text: `Unknown argument for ${toolName}. Use the listed parameters.` }] }
      }
      const parsed = await safeParseAsync(registeredTool.schema, args)
      if (!parsed.success) {
        console.warn(`[Agent][mcp] tool arguments rejected server=${name} tool=${toolName}`)
        return { isError: true, content: [{ type: 'text', text: `Invalid arguments for ${toolName}: ${getParseErrorMessage(parsed.error)}` }] }
      }
      return registeredTool.definition.handler(parsed.data, extra ?? {})
    },
    listTools() {
      return registered.map((registeredTool) => {
        const { definition } = registeredTool
        registeredTool.jsonSchema ??= toJsonSchemaCompat(
          definition.advertisedInputSchema ? objectFromShape(definition.advertisedInputSchema) : registeredTool.schema,
          { strictUnions: true, pipeStrategy: 'input' }
        )
        return {
          name: definition.name,
          description: definition.description,
          inputSchema: registeredTool.jsonSchema,
          annotations: definition.annotations,
          _meta: definition._meta,
        }
      })
    },
  }

  return { type: 'sdk', name, description, instructions, instance }
}
