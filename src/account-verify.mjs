import { createJiraRest } from './jira-rest.mjs';

// Read-only account check against the configured Jira: /myself proves the token
// belongs to the stated account; each allowed project is probed for Browse
// permission. A Jira personal access token (visible ASCII) is tried as Bearer
// first, then a password (Basic); a scheme is skipped only when Jira rejects
// it for that account. No write endpoint exists here. The result never echoes
// the token.
const PAT = /^[\x21-\x7E]{1,8192}$/;
const DENIED = new Set(['PROJECT_ACCESS_DENIED', 'PROJECT_OUT_OF_SCOPE']);

export async function verifyAccount({ instance, uf, token, projects, transport } = {}) {
  const at = Date.now();
  const schemes = [];
  if (typeof token === 'string' && PAT.test(token)) schemes.push('Bearer ' + token);
  schemes.push('Basic ' + Buffer.from(uf + ':' + token, 'utf8').toString('base64'));
  let reason = 'UNREACHABLE', status = null;
  const guarded = async (url, init) => {
    status = null;
    const response = await transport(url, init);
    status = response?.status ?? null;
    return response;
  };
  for (const authorization of schemes) {
    let rest;
    try { rest = createJiraRest({ baseUrl: instance, authorization, transport: guarded, projects, expectedUserKey: uf }); }
    catch (error) { return { status: 'failed', at, reason: error?.code === 'INVALID_BASE_URL' ? 'BAD_INSTANCE' : 'AUTH_REJECTED' }; }
    try { await rest.myself(); }
    catch (error) {
      const code = error?.code;
      // A different identity under one scheme may still be a password account: try the next scheme.
      if (code === 'IDENTITY_MISMATCH') { reason = 'IDENTITY_MISMATCH'; continue; }
      if (code === 'HTTP_FAILURE' && (status === 401 || status === 403)) {
        // A rejected fallback must not erase an identity response we already received.
        if (reason !== 'IDENTITY_MISMATCH') reason = 'AUTH_REJECTED';
        continue;
      }
      return { status: 'failed', at, reason: code === 'HTTP_FAILURE' && status === 404 ? 'NOT_JIRA' : 'UNREACHABLE' };
    }
    const access = {};
    for (const project of projects) {
      try { await rest.scope(project); access[project] = true; }
      catch (error) { access[project] = DENIED.has(error?.code) ? false : null; }
    }
    return { status: 'ok', at, projects: access };
  }
  return { status: 'failed', at, reason };
}
