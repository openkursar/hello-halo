/** A half-open UTF-16 range within one text block (zero-based, default 0). */
export interface InputSegment {
  start: number;
  end: number;
  block?: number;
  category: 'system' | 'memory' | 'knowledge' | 'attachment' | 'user' | 'collaboration' | 'host'
    | 'automation' | 'environment' | 'history';
  /** Host-assigned opaque integer, 1 through 2^31-1. */
  ref?: number;
}

export type InputCategory = InputSegment['category'] | 'mcp_guide' | 'tool_definition' | 'mcp_definition'
  | 'skill_catalog' | 'skill_body' | 'skill_reminder' | 'assistant' | 'tool_input' | 'thinking'
  | 'summary' | 'tool_result' | 'mcp_result' | 'protocol' | 'mcp_directory' | 'reminder' | 'other' | 'unknown';

/** Estimates at the SDK handoff. Source rows partition a subset of category totals. */
export interface SDKInputProfile {
  version: 1;
  basis: 'anthropic' | 'openai' | 'custom';
  estimatorVersion: 1;
  coverage: 'complete' | 'partial';
  categories: [category: InputCategory, tokens: number][];
  sources: [category: InputCategory, ref: number, tokens: number, repeated: number, first: number, unknown: number][];
  flags: string[];
}
