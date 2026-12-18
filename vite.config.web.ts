import { defineConfig } from 'vite'
import { remoteRenderer } from './vite.remote'

export default defineConfig(remoteRenderer('web'))
