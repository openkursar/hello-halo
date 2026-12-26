import { createReadStream, cpSync, existsSync } from 'fs'
import { resolve, sep } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'
import { build as buildEsbuild } from 'esbuild'
import react from '@vitejs/plugin-react'
import { bootSplashScript } from './vite.boot-script'
import { productionDistribution } from './vite.distribution-policy'

/**
 * pdf.js keeps its CJK CMaps, base-14 standard fonts, image-codec wasm and ICC
 * profile as files fetched at runtime rather than importable modules, so the
 * bundler never sees them. Without the CMaps, a PDF using a CJK encoding but no
 * embedded font renders blank; without the standard fonts, the base-14 fallback
 * fails the same way. Mirror all four next to the renderer bundle under one
 * `pdfjs/` prefix, which PdfViewer resolves relative to the document — that
 * holds for the packaged file:// page and for the remote server, which serves
 * this same directory statically.
 */
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs']

function pdfjsAssets(): Plugin {
  const pkgRoot = resolve(__dirname, 'node_modules/pdfjs-dist')
  let outDir = ''
  return {
    name: 'halo-pdfjs-assets',
    configResolved(config) {
      outDir = config.build.outDir
    },
    // Dev has no bundle to copy into: serve the files straight from the package.
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '')
        if (!PDFJS_ASSET_DIRS.includes(rel.split('/')[0])) return next()
        const file = resolve(pkgRoot, rel)
        if (!file.startsWith(pkgRoot + sep) || !existsSync(file)) return next()
        res.setHeader('Content-Type', 'application/octet-stream')
        createReadStream(file).pipe(res)
      })
    },
    writeBundle() {
      for (const dir of PDFJS_ASSET_DIRS) {
        const from = resolve(pkgRoot, dir)
        if (!existsSync(from)) {
          this.warn(`pdfjs-dist/${dir} is missing — PDFs needing it will not render correctly`)
          continue
        }
        cpSync(from, resolve(outDir, 'pdfjs', dir), { recursive: true })
      }
    },
  }
}

function rendererDevPort(): Plugin {
  return {
    name: 'halo-renderer-dev-port',
    apply: 'serve',
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const address = server.httpServer?.address()
        if (address && typeof address !== 'string') {
          // electron-vite reads this after listen(), rather than the actual bound address.
          server.config.server.port = address.port
        }
      })
    },
  }
}

function sandboxedPreloads(): Plugin {
  return {
    name: 'sandboxed-preloads',
    async buildStart() {
      // Sandboxed preloads cannot require shared chunks: emit one self-contained file.
      const result = await buildEsbuild({
        entryPoints: [resolve(__dirname, 'src/preload/browser-host.ts')],
        outfile: 'browser-host.cjs',
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
        write: false,
        metafile: true,
      })
      for (const output of Object.values(result.metafile!.outputs)) {
        if (output.imports.some(dependency => dependency.external && dependency.path !== 'electron')) {
          throw new Error('Sandboxed browser host preload must bundle every dependency except electron')
        }
      }
      for (const input of Object.keys(result.metafile!.inputs)) this.addWatchFile(resolve(input))
      this.emitFile({ type: 'asset', fileName: 'browser-host.cjs', source: result.outputFiles![0].text })
    },
    generateBundle(_options, bundle) {
      const preload = bundle['index.cjs']
      if (!preload || preload.type !== 'chunk' || preload.dynamicImports.length || preload.imports.some(dependency => dependency !== 'electron')) {
        throw new Error('Sandboxed main preload must be a self-contained CommonJS chunk with only electron external')
      }
    },
  }
}

function haloWorkerSetup(): Plugin {
  return {
    name: 'halo-worker-setup',
    async buildStart() {
      const entries = {
        'halo-setup': 'src/main/services/agent/halo/worker-setup.ts',
        'media-analysis': 'src/main/services/media-reader/analysis/worker.ts',
      }
      await Promise.all(Object.entries(entries).map(async ([name, entry]) => {
        const result = await buildEsbuild({
          entryPoints: [resolve(__dirname, entry)],
          bundle: true, platform: 'node', format: 'cjs', write: false, metafile: true,
        })
        for (const input of Object.keys(result.metafile!.inputs)) this.addWatchFile(resolve(input))
        this.emitFile({ type: 'asset', fileName: `worker/${name}.cjs`, source: result.outputFiles![0].text })
      }))
    },
  }
}

// Telemetry / analytics identifiers are deliberately NOT injected at build
// time. They are per-variant configuration in product.json, read at runtime
// by the analytics service — a missing value is a verify-inputs failure
// (scripts/release/), never a silently-empty constant baked into the bundle.

/**
 * Build-time metadata injected into the renderer bundle
 */
const buildMetaDefine = {
  '__BUILD_TIME__': JSON.stringify(new Date().toISOString()),
}

export default defineConfig({
  main: {
    plugins: [
      // The main process builds to CommonJS because Electron 29's ESM loader rejects
      // named imports from 'electron'. Bundle ESM-only packages (uuid, open,
      // proxy-agent) that cannot be require()'d. @xterm/headless is also bundled
      // for CJS-ESM interop. node-pty and better-sqlite3 stay external (native addons).
      externalizeDepsPlugin({ exclude: ['@xterm/headless', '@electron-toolkit/utils', 'uuid', 'open', 'proxy-agent', '@hello-halo/agent-sdk'] }),
      haloWorkerSetup(),
      productionDistribution(),
    ],
    build: {
      sourcemap: false,
      rollupOptions: {
        // Native entries retain their package location so the binding can resolve its adjacent library.
        external: ['@hello-halo/agent-sdk', '@hello-halo/agent-sdk/native', '@hello-halo/agent-sdk/worker',
          '@hello-halo/agent-sdk/collaboration', '@hello-halo/agent-sdk/collaboration/turn-gate',
          '@hello-halo/agent-sdk/collaboration/sdk', '@hello-halo/agent-sdk/collaboration/workspaces'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          // File watcher worker — runs in a separate child process
          'worker/file-watcher/index': resolve(__dirname, 'src/worker/file-watcher/index.ts'),
          // Pty host worker — owns all terminal ptys in a separate child process
          'worker/pty-host/index': resolve(__dirname, 'src/worker/pty-host/index.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  preload: {
    // The shared collaboration protocol is pure code; sandboxed preload cannot require the package.
    plugins: [externalizeDepsPlugin({ exclude: ['@hello-halo/agent-sdk'] }), sandboxedPreloads(), productionDistribution()],
    build: {
      sourcemap: false,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    server: {
      // Explicit IPv4 bind. Node 17+ on macOS may resolve `localhost` to ::1,
      // making Vite single-stack IPv6 while Electron's Chromium connects via
      // IPv4 → ERR_CONNECTION_REFUSED → blank window. Pinning to 127.0.0.1
      // matches Electron's resolution and stays loopback-only.
      host: '127.0.0.1',
      port: Number(process.env.HALO_DEV_PORT) || 5173,
      strictPort: false
    },
    build: {
      sourcemap: false,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          'browser-host': resolve(__dirname, 'src/renderer/browser-host.html')
        }
      }
    },
    // Workers are created with `type: 'module'`; ES output lets them code-split
    // (the code-highlight worker loads grammars on demand).
    worker: {
      format: 'es'
    },
    // App.tsx only reaches the page components through React.lazy()/dynamic
    // import(), so Vite's initial esbuild dep scan (which starts from
    // index.html and follows *static* imports) never sees the packages they
    // pull in. The first navigation to one of them then triggers a runtime
    // "missing dependency" re-optimization, which invalidates chunk hashes
    // already in flight and surfaces as "Failed to fetch dynamically
    // imported module" in the window. Listing the pages here makes the
    // initial scan crawl into them too, so their deps are pre-bundled before
    // the window ever loads.
    optimizeDeps: {
      entries: ['src/renderer/index.html', 'src/renderer/pages/*.tsx']
    },
    define: buildMetaDefine,
    plugins: [rendererDevPort(), react(), pdfjsAssets(), bootSplashScript(resolve(__dirname, 'src/renderer')), productionDistribution()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer')
      }
    }
  }
})
