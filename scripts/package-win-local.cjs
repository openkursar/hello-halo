'use strict'

const { build, Platform, Arch } = require('electron-builder')

async function main() {
  const [configPath] = process.argv.slice(2)
  if (!configPath) throw new Error('Run npm run build:win to select the product to package.')

  // The CLI reloads electron-builder.env after the local build clears signing credentials.
  await build({
    targets: Platform.WINDOWS.createTarget(null, Arch.x64),
    publish: 'never',
    config: {
      extends: configPath,
      win: { signExecutable: false, forceCodeSigning: false },
      afterAllArtifactBuild: null,
    },
  })
}

main().catch(error => {
  console.error(`[build:win] Packaging failed: ${error.message}`)
  process.exit(1)
})
