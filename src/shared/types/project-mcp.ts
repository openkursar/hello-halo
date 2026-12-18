export type ProjectMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd: string }
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }

export type ProjectMcpIssue = 'missing' | 'unreadable' | 'too-large' | 'invalid' | 'blocked' | 'changed'

export type ProjectMcpResult<T> = { success: true; data: T } | { success: false; issue: ProjectMcpIssue }
