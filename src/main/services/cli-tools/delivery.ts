/** Delivery bundle install from bytes, checked under the build's signature trust file. */

import { join } from 'path'
import { getHostOptions } from './instance'
import type { CliToolStore } from './store'
import type { ImportResult } from './importer'
import { readBundle, type BundleReference } from './contract/bundle'
import { NATIVE_TRUSTED_KEYS_FILE, TRUSTED_KEYS_FILE, loadTrustStore, type TrustMode } from './contract/signature'
import { CliToolError } from './contract/errors'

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
  return cliStore.importBundle(await verifyDelivery(bytes, ref, source), source, activate)
}

export async function verifyDelivery(bytes: Uint8Array, ref: BundleReference, source: 'preset' | 'catalog') {
  const expected = { ...ref }
  const native = expected.nativePlatform !== undefined
  if (native && source !== 'catalog') {
    throw new CliToolError('RUNTIME_KIND_UNSUPPORTED', 'native bundles cannot be installed as presets')
  }
  const trust = await loadTrustStore(trustFile(native ? NATIVE_TRUSTED_KEYS_FILE : TRUSTED_KEYS_FILE))
  return readBundle(bytes, expected, trust)
}

function trustFile(file = TRUSTED_KEYS_FILE): string | null {
  const options = getHostOptions()
  return options?.presetDir ? join(options.presetDir, file) : null
}

/** Whether bundle signatures are checked on this build (see signature.ts). */
export async function catalogSignatureMode(): Promise<TrustMode> {
  return (await loadTrustStore(trustFile())).mode
}
