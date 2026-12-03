import { ENTERPRISE_IDENTITY_CHANGED_EVENT, type enterpriseIdentityRpc } from '../../shared/rpc/contracts/enterprise-identity.contract'
import type { RpcClient } from '../../shared/rpc/define'
import type { OrgSignInState } from '../../shared/types/enterprise-identity'
import { getServerUrl, httpRequest, isElectron, onEvent } from './_shared'
import { ensureExtendedServicesReady } from './bootstrap-ready'

/** What the server a remote client last read its settings from said; another server says nothing yet. */
let remoteOffer: { server: string | null; offered: boolean } | null = null

/** Records whether the server just read offers the organization sign-in to remote clients. */
export function setRemoteOrgSignIn(offered: boolean): void {
  remoteOffer = { server: getServerUrl(), offered }
}

/** Whether this client shows the organization sign-in at all; synchronous, so screens can branch on it while rendering. */
export function orgSignInOffered(): boolean {
  if (isElectron()) return window.haloOrgSignIn === true
  return remoteOffer?.server === getServerUrl() && remoteOffer.offered
}

async function desktop<T>(operation: () => Promise<T>): Promise<T> {
  await ensureExtendedServicesReady()
  return operation()
}

const requests: RpcClient<typeof enterpriseIdentityRpc> = {
  enterpriseIdentityState: () => isElectron() ? desktop(() => window.halo.enterpriseIdentityState()) : httpRequest('POST', '/api/enterprise-identity/state', {}),
  enterpriseIdentitySignIn: input => isElectron() ? desktop(() => window.halo.enterpriseIdentitySignIn(input)) : httpRequest('POST', '/api/enterprise-identity/sign-in', {}),
  enterpriseIdentityFocusSignIn: async () => isElectron() ? desktop(() => window.halo.enterpriseIdentityFocusSignIn()) : { success: false, error: 'Desktop sign-in only' },
  enterpriseIdentitySignOutForSwitch: async () => isElectron() ? desktop(() => window.halo.enterpriseIdentitySignOutForSwitch()) : { success: false, error: 'Desktop sign-in only' },
  enterpriseIdentityRetry: () => isElectron() ? desktop(() => window.halo.enterpriseIdentityRetry()) : httpRequest('POST', '/api/enterprise-identity/retry', {}),
  enterpriseIdentitySignOut: input => isElectron() ? desktop(() => window.halo.enterpriseIdentitySignOut(input)) : httpRequest('POST', '/api/enterprise-identity/sign-out', input),
  enterpriseIdentityMailboxSavePassword: input => isElectron() ? desktop(() => window.halo.enterpriseIdentityMailboxSavePassword(input)) : httpRequest('POST', '/api/enterprise-identity/mailbox-save-password', {}),
  enterpriseIdentityMailboxForgetPassword: () => isElectron() ? desktop(() => window.halo.enterpriseIdentityMailboxForgetPassword()) : httpRequest('POST', '/api/enterprise-identity/mailbox-forget-password', {}),
  enterpriseIdentityMailboxReconnect: () => isElectron() ? desktop(() => window.halo.enterpriseIdentityMailboxReconnect()) : httpRequest('POST', '/api/enterprise-identity/mailbox-reconnect', {}),
}

export function onEnterpriseIdentityChanged(callback: (state: OrgSignInState) => void): () => void {
  return onEvent(ENTERPRISE_IDENTITY_CHANGED_EVENT, callback)
}

export const enterpriseIdentityApi = { ...requests, onEnterpriseIdentityChanged }
