import { expect, it, vi } from 'vitest'

it('schedules at most one idle plugin preload for repeated composer input', async () => {
  const requestIdleCallback = vi.fn()
  const postMessage = vi.fn()
  const worker = vi.fn(() => ({ postMessage }))
  vi.stubGlobal('Worker', worker)
  vi.stubGlobal('window', { requestIdleCallback })
  try {
    const { preloadMarkdownPlugins, useCodePlugin, useMathPlugin } = await import('../../../src/renderer/lib/streamdown-plugins')
    expect(requestIdleCallback).not.toHaveBeenCalled()
    preloadMarkdownPlugins()
    preloadMarkdownPlugins()
    expect(requestIdleCallback).toHaveBeenCalledOnce()
    requestIdleCallback.mock.calls[0][0]()
    const [code, math] = await Promise.all([useCodePlugin.preload(), useMathPlugin.preload()])
    expect(math.type).toBe('math')
    expect(worker).not.toHaveBeenCalled()
    code.highlight({ code: 'const n = 1', language: 'js', themes: ['github-dark', 'github-light'] }, vi.fn())
    expect(worker).toHaveBeenCalledOnce()
    expect(postMessage).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})
