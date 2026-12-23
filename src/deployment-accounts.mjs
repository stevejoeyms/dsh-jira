import { createAccountConfig } from './account-config.mjs';
import { loadDeploymentConfig } from './deployment-config.mjs';

// Host-only startup. Policy is independent of the editable metadata file.
// Loading neither contacts Jira nor restores old identity/project verification.
export async function loadDeploymentAccounts({ path, approvedInstance, approvedProjects, credentialStore, approveStore, checks, readOnly = false }) {
  const config = await loadDeploymentConfig(path);
  const service = createAccountConfig({ approvedInstance, approvedProjects, credentialStore, approveStore, checks });
  let state = service.setScope({expectedRevision:0,instance:config.instance,projects:config.projects});
  let readerLoaded = false;
  for (const account of config.accounts) {
    // Disabled references are not looked up; a later enable requires explicit new configuration.
    if (!account.enabled) continue;
    // Unified accounts can read and write; the isolated read Host loads the
    // first enabled account as its single reader, the write Host as writers.
    if (readOnly && readerLoaded) continue;
    readerLoaded = true;
    state = await service.addAccount({expectedRevision:state.revision,instance:config.instance,uf:account.uf,
      kind:readOnly ? 'read' : 'write',ref:account.credentialRef,projects:account.projects});
  }
  return Object.freeze({service,digest:config.digest,disabled:Object.freeze(config.accounts.filter(a=>!a.enabled).map(a=>a.uf))});
}
