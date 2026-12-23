import { createJiraRest } from './jira-rest.mjs';

// Trusted Host only. The principal comes from the authenticated session, not tool args.
// The injected credential resolver and transport run inside the approved boundary.
export function createScopedQuery({ accounts, authorize, getAuthorization, transport }) {
  if (typeof authorize !== 'function' || typeof getAuthorization !== 'function' || typeof transport !== 'function') throw new Error('QUERY_NOT_CONFIGURED');
  const deny = () => { throw new Error('JIRA_QUERY_NOT_AVAILABLE'); };
  return async function query(principal, issue) {
    try {
      if (typeof issue !== 'string' || !/^[A-Z][A-Z0-9]{0,31}-[1-9][0-9]{0,15}$/.test(issue) || /\s/.test(issue)) deny();
      const project=issue.split('-')[0];
      if (await authorize(principal,project) !== true) deny();
      const state=accounts.snapshot();
      const reader=state.accounts.find(a=>a.kind==='read' && a.enabled);
      if (!reader) deny();
      const grant=await accounts.resolve({expectedRevision:state.revision,instance:state.instance,uf:reader.uf,kind:'read',project});
      const authorization=await getAuthorization(grant);
      const guard=async () => {
        if (await authorize(principal,project) !== true) deny();
        await accounts.resolve({expectedRevision:state.revision,instance:state.instance,uf:reader.uf,kind:'read',project});
      };
      const rest=createJiraRest({baseUrl:state.instance,authorization,projects:[project],expectedUserKey:reader.uf,
        transport:async (url,init) => { await guard(); if (init.signal.aborted) deny(); return transport(url,init); }});
      const target=await rest.issue(issue);
      const logs=await rest.listWorklogs(issue);
      await guard();
      return {issue:target,worklogs:logs.rows};
    } catch { deny(); }
  };
}
