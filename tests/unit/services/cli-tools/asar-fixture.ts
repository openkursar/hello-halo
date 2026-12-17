type Directory = { files: Map<string, Directory | { size: number; offset: string }> }

function encodeDirectory(dir: Directory): string {
  // JSON.stringify(object) would reorder integer-like names unlike Go's sorted map keys.
  const names = [...dir.files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  const children = names.map(name => {
    const node = dir.files.get(name)!
    const value = 'files' in node ? encodeDirectory(node) : JSON.stringify(node)
    return `${JSON.stringify(name)}:${value}`
  })
  return `{"files":{${children.join(',')}}}`
}

export function asarWithHeader(header: string, content: Uint8Array = Buffer.alloc(0)): Buffer {
  const index = Buffer.from(header)
  const padded = Math.ceil(index.length / 4) * 4
  const pickle = Buffer.alloc(16 + padded)
  pickle.writeUInt32LE(4, 0)
  pickle.writeUInt32LE(8 + padded, 4)
  pickle.writeUInt32LE(4 + padded, 8)
  pickle.writeUInt32LE(index.length, 12)
  index.copy(pickle, 16)
  return Buffer.concat([pickle, content])
}

export function buildAsar(files: Record<string, string | Uint8Array>): Buffer {
  const root: Directory = { files: new Map() }
  const chunks: Buffer[] = []
  let offset = 0
  for (const path of Object.keys(files).sort()) {
    let dir = root
    const parts = path.split('/')
    const name = parts.pop()!
    for (const part of parts) {
      const child: Directory | { size: number; offset: string } = dir.files.get(part) ?? { files: new Map() }
      if (!('files' in child)) throw new Error('Fixture path is both a file and a directory')
      dir.files.set(part, child)
      dir = child
    }
    const value = files[path]
    const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
    dir.files.set(name, { size: bytes.length, offset: String(offset) })
    chunks.push(bytes)
    offset += bytes.length
  }
  const header = encodeDirectory(root).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return asarWithHeader(header, Buffer.concat(chunks))
}
