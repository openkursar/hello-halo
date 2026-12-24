'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { linuxElfArch } = require('./linux-elf.cjs')

// The Linux build is not distributed in upstream's npm package. Pin its bytes
// separately from the source package integrity recorded in package-lock.json.
const version = '1.1.0'
const sha256 = {
  x64: '7bbab3c5a20f7739480f38e737b0174b1cdf3906b7c879de8b3454331ab5fe3a',
  arm64: 'f275ff68c2e6989e3ca82d85b4ab88ad9982c8159452bd8a8267825e20c632ba',
}

function verifyLinuxPty(file, projectRoot, arch = 'x64') {
  if (!Object.hasOwn(sha256, arch)) throw new Error(`Unsupported Linux PTY architecture: ${arch}`)
  const installed = JSON.parse(fs.readFileSync(path.join(projectRoot, 'node_modules/node-pty/package.json'), 'utf8'))
  if (installed.version !== version) throw new Error(`Linux PTY prebuild requires node-pty ${version}, found ${installed.version}`)
  const bytes = fs.readFileSync(file)
  if (bytes.length < 64 || linuxElfArch(bytes) !== arch || bytes.readUInt16LE(16) !== 3) {
    throw new Error(`Linux PTY prebuild is not a linux-${arch} ELF shared object`)
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256[arch]) throw new Error(`Linux PTY prebuild SHA-256 mismatch for ${arch}`)
}

module.exports = { verifyLinuxPty }
