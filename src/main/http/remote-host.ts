import { startHttpServer, stopHttpServer, getServerInfo } from './server'
import { disconnectRemoteControlClients } from './websocket'
import { setCustomAccessToken, generateAccessToken, CredentialRestoreError, logAuthEvent } from './auth'

export const remoteHost = {
  startHttpServer,
  stopHttpServer,
  getServerInfo,
  disconnectRemoteControlClients,
  setCustomAccessToken,
  generateAccessToken,
  isCredentialRestoreError: (error: unknown) => error instanceof CredentialRestoreError,
  logAuthEvent
}
