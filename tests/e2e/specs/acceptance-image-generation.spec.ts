import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { navigateToSettings, setTheme } from '../fixtures/helpers'
import { setWindowSize } from '../fixtures/acceptance-ai-work'
import { test, expect, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { seedManagedSpace, seedManagedConversation, openManagedConversation } from '../fixtures/acceptance-management'
import { planModelTool } from '../fixtures/acceptance-tool-discovery'

const images = [
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAG0lEQVR4AWNk+P//PwMSYGJAA0wMaICJAQ0AAMORAwWlE1GRAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAGUlEQVR4AWP8DwQMSICJAQ0wMaABJgY0AAAGXQQEOHaWpAAAAABJRU5ErkJggg==',
]

for (const sdkEngine of ['halo', 'anthropic'] as const) test.describe(`Generated images on ${sdkEngine}`, () => {
  test.use({ sdkEngine })
  test('create and edit a saved image', { annotation: { type: 'acceptance', description: JSON.stringify({
    caseId: `chat.image-generation.${sdkEngine}`, evidence: 'app-e2e', mode: 'scripted', variant: {},
  }) } }, async ({ acceptanceApp, model }, info) => {
    test.setTimeout(150000)
    const requests: Array<{ path?: string; body: Buffer; auth?: string }> = []
    const endpoint = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push({ path: req.url, body: Buffer.concat(chunks), auth: req.headers.authorization })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: images[requests.length - 1] }] }))
    })
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve))
    try {
      const address = endpoint.address()
      if (!address || typeof address === 'string') throw new Error('No image endpoint')
      const settings = acceptanceApp.window
      await navigateToSettings(settings)
      await settings.getByRole('button', { name: 'Image generation', exact: true }).click()
      await settings.getByRole('button', { name: 'Add image source' }).click()
      const panel = settings.locator('fieldset').filter({ has: settings.getByLabel('Image model', { exact: true }) }).last()
      await panel.getByLabel('Name', { exact: true }).fill('Illustrator')
      await panel.getByLabel('OpenAI Images base URL').fill(`http://127.0.0.1:${address.port}/v1`)
      await panel.getByLabel('API Key', { exact: true }).fill('local-image-key')
      await panel.getByLabel('Image model', { exact: true }).fill('test-image')
      if (sdkEngine === 'halo') {
        for (const width of [390, 1200]) {
          await setWindowSize(settings, width, 840)
          for (const theme of ['dark', 'light'] as const) {
            await setTheme(settings, theme)
            await info.attach(`images-${width}-${theme}`, { body: await panel.screenshot(), contentType: 'image/png' })
          }
        }
      }
      await panel.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(settings.getByRole('button', { name: /Illustrator.*test-image/ })).toHaveAttribute('aria-pressed', 'true')
      const page = await acceptanceApp.restart()
      const space = await seedManagedSpace(page, 'Image studio')
      const conversation = await seedManagedConversation(page, space.id, 'Draw and edit', [])
      await openManagedConversation(page, conversation.title, space.id, { empty: true })
      const paths: string[] = []
      for (const [i, prompt] of ['Draw a blue square', 'Make that square white'].entries()) {
        const id = `create-image-${i}`
        model.respond(request => {
          const receipt = request.toolResults.find(item => item.id === id)
          if (receipt) {
            const path = receipt.text.match(/!\[Image\]\(<([^>]+)>\)/)?.[1]
            if (!path) return { text: `Image failed: ${receipt.text}` }
            paths[i] = path
            return { text: `![Result ${i}](<${path.replaceAll('\\', '/')}>)` }
          }
          const input = i ? { prompt, references: [paths[0]] } : { prompt }
          const next = planModelTool(request, 'image_generate', input, id)
          if ('error' in next) return { text: next.error }
          if (next.call.name === 'CallTool') {
            const def = request.body.tools.find((item: any) => (item.name ?? item.function?.name) === 'CallTool')
            if ((def?.input_schema ?? def?.function?.parameters)?.properties?.arguments?.type === 'object') next.call.input.arguments = input
          }
          return { tools: [next.call] }
        })
        await sendAcceptanceMessage(page, prompt)
        await waitForAcceptanceIdle(page, conversation.id)
        expect(paths[i], await page.locator('.message-assistant').last().innerText()).toBeTruthy()
        await expect.poll(() => page.getByRole('img', { name: `Result ${i}` }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(4)
      }
      expect(requests.map(r => r.path)).toEqual(['/v1/images/generations', '/v1/images/edits'])
      expect(requests.every(r => r.auth === 'Bearer local-image-key' && r.body.includes('test-image'))).toBe(true)
      expect(requests[1].body.includes(Buffer.from(images[0], 'base64'))).toBe(true)
      expect(paths[0]).not.toBe(paths[1])
      for (const [i, path] of paths.entries()) expect((await readFile(path)).toString('base64')).toBe(images[i])
    } finally {
      endpoint.closeAllConnections()
      endpoint.close()
    }
  })
})
