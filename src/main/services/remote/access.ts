// Transport-facing entry point. Never load the HTTP coordinator or start a tunnel here.
export { issueRelaySession, validRelaySession } from './relay-session'
export { takeRelayViewer } from './relay-viewer'

export function describeAgent(agent: string): string {
  const os = /iPhone|iPad|iPod/i.test(agent) ? 'iOS' : /Android/i.test(agent) ? 'Android'
    : /Windows/i.test(agent) ? 'Windows' : /Mac OS/i.test(agent) ? 'macOS' : /Linux/i.test(agent) ? 'Linux' : ''
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\/|FxiOS\//.test(agent) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(agent) ? 'Chrome' : /Version\/.+Safari\//.test(agent) ? 'Safari' : ''
  return [browser, os].filter(Boolean).join(' · ')
}
