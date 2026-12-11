'use strict'

const fs = require('node:fs')
const path = require('node:path')

function isFile(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true
}

function openPackagedApp(resourcesDir) {
  const archive = path.join(resourcesDir, 'app.asar')
  if (!fs.existsSync(archive)) {
    const appDir = path.join(resourcesDir, 'app')
    if (!fs.existsSync(appDir)) {
      throw new Error(`[afterPack] Packaged app not found (looked for ${archive} and ${appDir})`)
    }
    const exists = rel => isFile(path.join(appDir, rel))
    return { exists, isUnpackedFile: exists, read: rel => fs.readFileSync(path.join(appDir, rel)) }
  }

  const asar = require('@electron/asar')
  const entries = new Set(asar.listPackage(archive).map(entry => entry.replace(/^[\\/]/, '').replaceAll('\\', '/')))
  const stat = rel => entries.has(rel.split(path.sep).join('/')) ? asar.statFile(archive, path.normalize(rel)) : undefined
  const unpacked = rel => path.join(`${archive}.unpacked`, rel)
  const isUnpackedFile = rel => stat(rel)?.unpacked === true && isFile(unpacked(rel))
  return {
    exists(rel) {
      const entry = stat(rel)
      return typeof entry?.size === 'number' && (!entry.unpacked || isFile(unpacked(rel)))
    },
    isUnpackedFile,
    read: rel => asar.extractFile(archive, path.normalize(rel)),
  }
}

function validateOrganizationSignIn(pkg, product) {
  const configured = product.enterpriseIdentity?.provider
  if (typeof configured !== 'string' || !configured) return
  const provider = configured.replace(/^\.\//, '')
  if (/[\\:\x00-\x1f]/.test(provider) || provider.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('[afterPack] Organization sign-in provider must be a path relative to product.json inside the packaged app')
  }
  if (!pkg.exists(provider)) {
    throw new Error(`[afterPack] Organization sign-in provider is missing from the packaged app: ${provider}. Use the selected product's packaging configuration.`)
  }
}

module.exports = { openPackagedApp, validateOrganizationSignIn }
