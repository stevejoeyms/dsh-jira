import { createJiraRest } from './jira-rest.mjs';

// Shared Jira authentication & read-only verification helper.
// A Jira personal access token (visible ASCII) is tried as Bearer first, then
// Basic; SSO 302 redirects or HTML login pages on Bearer also fall back to Basic
// so GUI verification and actual tool execution behave identically.
const PAT = /^[\x21-\x7E]{1,8192}$/;
const DENIED = new Set(['PROJECT_ACCESS_DENIED', 'PROJECT_OUT_OF_SCOPE']);

export async function connectJiraAccount({ instance, uf, token, projects, transport } = {}) {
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
    catch (error) { return { ok: false, reason: error?.code === 'INVALID_BASE_URL' ? 'BAD_INSTANCE' : 'AUTH_REJECTED' }; }
    try {
      const me = await rest.myself();
      return { ok: true, authorization, userKey: me.key, rest };
    } catch (error) {
      const code = error?.code;
      if (code === 'IDENTITY_MISMATCH') { reason = 'IDENTITY_MISMATCH'; continue; }
      if (code === 'HTTP_FAILURE' && (status === 401 || status === 403)) {
        if (reason !== 'IDENTITY_MISMATCH') reason = 'AUTH_REJECTED';
        continue;
      }
      if (code === 'REDIRECT_BLOCKED' || code === 'INVALID_RESPONSE') {
        if (reason !== 'IDENTITY_MISMATCH' && reason !== 'AUTH_REJECTED') reason = 'UNREACHABLE';
        continue;
      }
      if (code === 'HTTP_FAILURE' && status === 404) return { ok: false, reason: 'NOT_JIRA' };
      if (code === 'HTTP_FAILURE' && status === 429) return { ok: false, reason: 'RATE_LIMITED' };
      if (code === 'TIME_BUDGET') return { ok: false, reason: 'TIMEOUT' };
      if (code === 'TRANSPORT_FAILURE' && error?.causeCode) return { ok: false, reason: error.causeCode };
      return { ok: false, reason: 'UNREACHABLE' };
    }
  }
  return { ok: false, reason };
}

export async function verifyAccount({ instance, uf, token, projects, transport } = {}) {
  const at = Date.now();
  const connected = await connectJiraAccount({ instance, uf, token, projects, transport });
  if (!connected.ok) return { status: 'failed', at, reason: connected.reason };
  const access = {};
  for (const project of projects) {
    try { await connected.rest.scope(project); access[project] = true; }
    catch (error) { access[project] = DENIED.has(error?.code) ? false : null; }
  }
  return { status: 'ok', at, projects: access };
}
