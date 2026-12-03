import { enterpriseIdentityRpc } from '../../shared/rpc/contracts/enterprise-identity.contract'
import { focusEnterpriseIdentitySignIn, getEnterpriseIdentityState, retryEnterpriseIdentity, signInEnterpriseIdentity, signOutEnterpriseIdentity, signOutEnterpriseIdentityForSwitch } from '../services/enterprise-identity'
import { forgetOrgMailboxClientPassword, reconnectOrgMailbox, saveOrgMailboxClientPassword } from '../apps/runtime'
import { registerRpcHandlers } from './rpc'

export function registerEnterpriseIdentityHandlers(): void {
  registerRpcHandlers(
    enterpriseIdentityRpc,
    {
      enterpriseIdentityState: getEnterpriseIdentityState,
      enterpriseIdentitySignIn: input => signInEnterpriseIdentity({ chooseMethod: input?.chooseMethod === true }),
      enterpriseIdentityFocusSignIn: focusEnterpriseIdentitySignIn,
      enterpriseIdentitySignOutForSwitch: signOutEnterpriseIdentityForSwitch,
      enterpriseIdentityRetry: retryEnterpriseIdentity,
      enterpriseIdentitySignOut: input => {
        if (input?.scope !== 'session' && input?.scope !== 'device') throw new Error('Invalid organization sign-out scope')
        return signOutEnterpriseIdentity(input.scope)
      },
      enterpriseIdentityMailboxSavePassword: input => saveOrgMailboxClientPassword(input?.password),
      enterpriseIdentityMailboxForgetPassword: async () => forgetOrgMailboxClientPassword(),
      enterpriseIdentityMailboxReconnect: reconnectOrgMailbox,
    },
    'EnterpriseIdentity',
  )
}
