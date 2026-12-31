export function safeConversationId(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
}

const blocked = new Set([
  'teamNameFormal', 'memberNameFormal', 'inputProfile', 'inputCategories', 'inputSources', 'sourceRef', 'resultTokens',
  'content', 'body', 'text', 'message', 'messages', 'prompt', 'systemPrompt', 'system_prompt',
  'path', 'filePath', 'file_path', 'fullPath', 'absolutePath', 'token', 'accessToken', 'refreshToken',
  'apiKey', 'api_key', 'secret', 'password',
])

const sensitive = new Set([
  'specId', 'spaceName', 'modelName', 'responseModel', 'sourceName', 'mcpId', 'mcpToolName', 'skillId', 'imBotName',
  'conversationName', 'taskName', 'conversationTitle', 'taskTitle', 'errorCode',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'reasoningTokens',
  'teamId', 'teamName', 'memberName', 'messageId', 'senderAppId', 'recipientAppId', 'recipientAppName',
])

// A member run uses its run ID as the activity ID. Gate both spellings together.
const teamRunFields = new Map([['appId', 'appId'], ['assigneeAppId', 'appId'], ['runId', 'runId'], ['activityId', 'runId']])
const scoped = new Map([
  ['team.task.status', teamRunFields],
  ['team.run.ended', teamRunFields],
  ['team.roster.snapshot', new Map([['appId', 'appId']])],
  ['team.member.run.started', teamRunFields],
  ['team.member.run.finished', teamRunFields],
  ['digital_human.communication.message', new Map([['appId', 'appId']])],
])

export function allowsTelemetryField(event: string, key: string, allowed: ReadonlySet<string>, teamRun = false): boolean {
  if (blocked.has(key) || (sensitive.has(key) && !allowed.has(key))) return false
  const gate = (teamRun ? teamRunFields : scoped.get(event))?.get(key)
  return !gate || allowed.has(gate)
}
