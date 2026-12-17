import { expect, it, vi } from 'vitest'

it('schedules at most one idle plugin preload for repeated composer input', async () => {
  const requestIdleCallback = vi.fn()
  vi.stubGlobal('window', { requestIdleCallback })
  try {
    const { preloadMarkdownPlugins } = await import('../../../src/renderer/lib/streamdown-plugins')
    expect(requestIdleCallback).not.toHaveBeenCalled()
    preloadMarkdownPlugins()
    preloadMarkdownPlugins()
    expect(requestIdleCallback).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})
