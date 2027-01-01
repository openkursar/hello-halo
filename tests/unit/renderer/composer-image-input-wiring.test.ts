/**
 * The note under attached images ("images will be read via local OCR") follows
 * the model the message actually goes to: the conversation's own account or
 * group, a digital human's, a local teammate's. The composer cannot know that
 * model, so it shows the note only when its host says so; the rule itself is
 * tested in shared/ai-groups.test.ts. The hosts need a full app to render, so
 * their wiring is pinned at the source.
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const source = (file: string) =>
  readFileSync(resolve(__dirname, '../../../src/renderer/components', file), 'utf-8')

describe('the OCR note under attached images', () => {
  it('is shown by the composer only when its host says so, never from the global model choice', () => {
    const code = source('chat/InputArea.tsx')
    expect(code).toMatch(/\{imagesViaOcr && \(/)
    expect(code).toMatch(/\{imagesUnsupported && \(/)
    expect(code).not.toMatch(/getCurrentSource|resolveModelVision|state\.config\?\.aiSources/)
  })

  it('follows the conversation model and engine MCP/OCR capability in the main chat', () => {
    const code = source('chat/ChatView.tsx')
    expect(code).toMatch(/useSelectionAcceptsImages\(modelTarget\.kind === 'conversation' \? modelTarget\.conversation : modelTarget\)/)
    expect(code).toMatch(/useEngineCapabilities\(composerEngineId\)/)
    expect(code).toMatch(/engineSupportsOcr = composerEngineCapabilities\?\.features\.mcp === true/)
    expect(code).toMatch(/imagesUnsupported = !acceptsImages && composerEngineCapabilities\?\.features\.mcp === false/)
    expect(code).toMatch(/imagesViaOcr=\{!acceptsImages && engineSupportsOcr\}/)
    expect(code).toMatch(/imagesUnsupported=\{imagesUnsupported\}/)
  })

  it('follows a local teammate\'s own model, and says nothing for one whose model this machine does not know', () => {
    const code = source('team/TeamSessionChat.tsx')
    expect(code).toMatch(/isRemote \? undefined : s\.apps\.find\(item => item\.id === appId\)/)
    expect(code).toMatch(/app \? \{ modelSourceId: app\.userOverrides\.modelSourceId, modelId: app\.userOverrides\.modelId \} : null/)
    expect(code).toMatch(/useSelectionAcceptsImages\(memberModel\)/)
    expect(code).toMatch(/imagesViaOcr=\{!!memberModel && !acceptsImages\}/)
  })
})
