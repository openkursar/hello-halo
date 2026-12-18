import { defineConfig, type Plugin } from 'vite'
import { remoteRenderer } from './vite.remote'

// Only Android loads artifact images directly from plain HTTP LAN servers.
export const allowHttpImages: Plugin = {
  name: 'halo-mobile-http-images',
  transformIndexHtml: (html) => html.replace(/img-src [^;"]*/, (directive) => `${directive} http:`)
}

export default defineConfig(remoteRenderer('mobile', [allowHttpImages]))
