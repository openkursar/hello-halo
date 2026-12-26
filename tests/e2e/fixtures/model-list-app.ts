import type { ElectronApplication, Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AISource, AuthProviderConfig } from '../../../src/shared/types/ai-sources'
import { closeManagementApp, trackManagementApp, type OwnedManagementApp } from './acceptance-management-process'
import { cleanupTestConfigDir, createTestConfigDir, getAppEntryPath, launchElectronApp } from './electron'
import { waitForHomePage } from './helpers'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

type OpenModelListApp = (sources: AISource[], provider?: AuthProviderConfig) => Promise<{
  app: ElectronApplication
  window: Page
}>

export async function withModelListApps(use: (open: OpenModelListApp) => Promise<void>) {
  const opened: Array<{ owned: OwnedManagementApp; profile: string }> = []
  const failures: unknown[] = []
  try {
    await use(async (sources, provider) => {
      const entry = getAppEntryPath({ copyProductConfig: !provider })
      const profile = createTestConfigDir(entry, [])
      const file = join(profile, '.halo/config.json')
      const config = JSON.parse(readFileSync(file, 'utf8'))
      config.api = { provider: 'openai', apiKey: '', apiUrl: 'http://127.0.0.1:9', model: 'not-configured' }
      config.aiSources = { version: 2, currentId: sources[0]?.id ?? null, sources }
      config.agent = { ...config.agent, sdkEngine: 'halo', configDirMode: 'custom', customConfigDir: join(profile, 'sdk-state') }
      config.modelConfigSkipped = true
      config.imChannels = { instances: [] }
      config.notificationChannels = {}
      writeFileSync(file, JSON.stringify(config, null, 2))

      let productConfigPath: string | undefined
      if (provider) {
        const product = JSON.parse(readFileSync(join(project, 'product.example.json'), 'utf8'))
        productConfigPath = join(profile, 'product.json')
        writeFileSync(productConfigPath, JSON.stringify({ ...product, authProviders: [provider] }))
      }
      const app = await launchElectronApp(entry, profile, { bootstrapDirectory: project, productConfigPath })
      opened.push({ owned: trackManagementApp(app), profile })
      const window = await app.firstWindow()
      await waitForHomePage(window)
      return { app, window }
    })
  } catch (error) {
    failures.push(error)
  } finally {
    for (const { owned, profile } of opened) {
      try { await closeManagementApp(owned) } catch (error) { failures.push(error) }
      if (owned.closed) cleanupTestConfigDir(profile)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Model list application or shutdown failed')
}
