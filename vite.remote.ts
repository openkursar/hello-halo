import { resolve } from 'path'
import type { Plugin, UserConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { bootSplashScript } from './vite.boot-script'
import { productionDistribution } from './vite.distribution-policy'

// Neither remote client needs Electron. Keep the Android policy opt-in.
export function remoteRenderer(target: 'mobile' | 'web', plugins: Plugin[] = []): UserConfig {
  const root = resolve(__dirname, 'src/renderer')
  const stub = resolve(root, 'lib/empty-module.ts')
  return {
    root,
    base: './',
    define: {
      __CAPACITOR__: JSON.stringify(target === 'mobile'),
      __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
      __HALO_GA_MEASUREMENT_ID__: JSON.stringify(''),
      __HALO_GA_API_SECRET__: JSON.stringify(''),
      __HALO_BAIDU_SITE_ID__: JSON.stringify('')
    },
    plugins: [react(), ...plugins, bootSplashScript(root), productionDistribution()],
    resolve: {
      alias: {
        ...(target === 'web' ? { '@/App': resolve(root, 'WebApp.tsx') } : {}),
        '@': root,
        'electron-log/renderer.js': stub,
        'electron-log/renderer': stub,
        'electron-log': stub
      }
    },
    build: {
      sourcemap: false,
      outDir: resolve(__dirname, `dist-${target}`),
      emptyOutDir: true,
      rollupOptions: {
        input: { index: resolve(root, 'index.html') },
        external: target === 'mobile'
          ? ['electron', 'electron-log', 'electron-log/renderer', 'electron-log/renderer.js']
          : []
      },
      chunkSizeWarningLimit: 1000
    },
    // The code-highlight worker lazy-loads grammars, which requires ES output.
    worker: { format: 'es' },
    css: { postcss: resolve(__dirname, 'postcss.config.cjs') }
  }
}
