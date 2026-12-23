import { loadDeploymentAccounts } from './deployment-accounts.mjs';
import { loadDeploymentConfig } from './deployment-config.mjs';
import { createScopedQuery } from './scoped-query.mjs';

// Composition for the isolated read Host, never a DSH tool registration. No write
// adapter is constructed. Any saved configuration change requires fresh startup
// and identity verification before another query can use the new revision.
export async function openDeploymentReader({ authorizeRead, getAuthorization, transport, ...deployment }) {
  if (typeof authorizeRead !== 'function') throw new Error('QUERY_NOT_CONFIGURED');
  const { service:accounts, digest } = await loadDeploymentAccounts({ ...deployment, readOnly:true });
  let revoked = false;
  async function current() {
    if (revoked) return false;
    try {
      if ((await loadDeploymentConfig(deployment.path)).digest !== digest) revoked = true;
    } catch { revoked = true; }
    return !revoked;
  }
  const stale = () => { throw new Error('DEPLOYMENT_RELOAD_REQUIRED'); };
  const verify = fn => async input => {
    if (!await current()) stale();
    const result = await fn(input);
    if (!await current()) stale();
    return result;
  };
  const query = createScopedQuery({ accounts, getAuthorization, transport,
    async authorize(principal, project) {
      return (await authorizeRead(principal, project)) === true && await current();
    },
  });
  return Object.freeze({
    // Administration methods are for the isolated Host only, not its model-facing surface.
    admin:Object.freeze({ async snapshot() {
      if (!await current()) stale();
      return accounts.snapshot();
    }, verifyIdentity:verify(accounts.validateIdentity),
      verifyReadOnly:verify(accounts.validateReadOnly), verifyProject:verify(accounts.validateProject) }),
    bindRead(principal) {
      // Caller must pass an authenticated session principal, never a model argument.
      const bound = Object.freeze({operator:principal.operator,session:principal.session});
      return Object.freeze({query: issue => query(bound,issue)});
    },
  });
}
