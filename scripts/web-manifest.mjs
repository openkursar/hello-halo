import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../dist-web/', import.meta.url))
const files = {}
for (const name of (await readdir(root, { recursive: true })).sort()) {
  const path = name.replaceAll('\\', '/')
  if (path === 'index.html' || path.startsWith('assets/')) {
    const data = await readFile(join(root, name)).catch(error => {
      if (error.code !== 'EISDIR') throw error
    })
    if (data) files[path] = createHash('sha256').update(data).digest('hex')
  }
}
if (!files['index.html']) throw new Error('Missing Web entry')
await writeFile(join(root, 'web-manifest.json'), JSON.stringify({ version: 1, files }, null, 2))
