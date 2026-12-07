'use strict'

function linuxElfArch(header) {
  if (header.length < 20 || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return null
  switch (header.readUInt16LE(18)) {
    case 62: return 'x64'
    case 183: return 'arm64'
    default: return null
  }
}

function linuxElfFileArch(file) {
  const fs = require('node:fs')
  const fd = fs.openSync(file, 'r')
  try {
    const header = Buffer.alloc(20)
    const size = fs.readSync(fd, header, 0, header.length, 0)
    return linuxElfArch(header.subarray(0, size))
  } finally {
    fs.closeSync(fd)
  }
}

module.exports = { linuxElfArch, linuxElfFileArch }
