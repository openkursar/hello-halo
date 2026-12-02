/** Delivery bundle install from bytes, checked under the build's signature trust file. */

import { randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import { join } from 'path'
import { getHostOptions } from './instance'
import type { CliToolStore } from './store'
import type { ImportResult } from './importer'
import { readBundle, type BundleReference } from './contract/bundle'
import { TRUSTED_KEYS_FILE, loadTrustStore, type TrustMode } from './contract/signature'

/**
 * Verify a bundle and import its CLI package with the bundle's revision and
 * skill. Identical installed content only takes the new skill; a bundle the
 * version already took is not extracted again.
 */
export async function importBundleBytes(
  cliStore: CliToolStore,
  bytes: Uint8Array,
  ref: BundleReference,
  source: 'preset' | 'catalog',
  activate: boolean,
): Promise<ImportResult> {
  const bundle = await readBundle(bytes, ref, await loadTrustStore(trustFile()))
  const unchanged = await cliStore.matchInstalledBundle(bundle, activate)
  if (unchanged) return unchanged
  const dir = join(getHostOptions()!.root, 'downloads')
  const archive = join(dir, `${randomUUID()}.hcli`)
  await fsp.mkdir(dir, { recursive: true })
  try {
    await fsp.writeFile(archive, bundle.hcli, { flag: 'wx' })
    return await cliStore.importPackage(archive, {
      source,
      expectedArchiveSha256: bundle.cli.archiveSha256,
      expectedIntegrity: bundle.cli.integrity,
      expectedTool: { id: ref.id, version: ref.version },
      activate,
      bundle,
    })
  } finally {
    await fsp.rm(archive, { force: true }).catch(() => undefined)
  }
}

function trustFile(): string | null {
  const options = getHostOptions()
  return options?.presetDir ? join(options.presetDir, TRUSTED_KEYS_FILE) : null
}

/** Whether bundle signatures are checked on this build (see signature.ts). */
export async function catalogSignatureMode(): Promise<TrustMode> {
  return (await loadTrustStore(trustFile())).mode
}
