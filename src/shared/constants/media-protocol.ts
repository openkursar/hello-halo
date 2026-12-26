/** Only the documented compatibility endpoints can supply vendor defaults. */
export function mediaProtocol(url: string): 'dashscope' | 'gemini' | undefined {
  if (!/^https:\/\//i.test(url) || !URL.canParse(url)) return
  const endpoint = new URL(url)
  if (endpoint.username || endpoint.password || endpoint.port || endpoint.search || endpoint.hash) return
  const base = endpoint.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/, '')
  const host = endpoint.hostname
  if (host === 'generativelanguage.googleapis.com' && base === '/v1beta/openai') return 'gemini'
  if (base !== '/compatible-mode/v1') return
  if (/^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host) ||
      /^[a-z0-9-]+\.[a-z]{2}-[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(host)) return 'dashscope'
}

export function acceptsOfficialAudio(protocol: ReturnType<typeof mediaProtocol>, model: string, wire: string): boolean {
  if (protocol === 'gemini' && wire === 'chat_completions') {
    return ['gemini-4-carbon', 'gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon',
      'gemini-3.1-pro-preview', 'gemini-3-flash-preview',
      'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'].includes(model)
  }
  if (protocol !== 'dashscope') return false
  if (model === 'qwen3.8-omni-flash') return wire === 'chat_completions' || wire === 'responses'
  return wire === 'chat_completions' && (model === 'qwen3.5-omni-plus' || model === 'qwen3.5-omni-flash')
}
