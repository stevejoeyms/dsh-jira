import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { instanceOK, loadDeploymentConfig, parseDeploymentConfig } from './deployment-config.mjs';
import { createDeploymentSettings } from './deployment-settings.mjs';

const fail = (code, reason, field, cause) => { throw Object.assign(new Error(code), { reason, field, cause }); };
const keys = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every((k) => Object.hasOwn(value, k));
const UF = /^[A-Za-z0-9_.@-]{1,64}$/;
const PROJECT = /^[A-Z][A-Z0-9_]{0,31}$/;
const REF = /^cred:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const STORE_ERRORS = new Set(['STORE_UNAVAILABLE', 'STORE_UNREADABLE', 'STORE_CORRUPT']);
// A verification result describes one exact subject: Jira address, account
// identity, credential reference and probed projects. The binding is stored
// beside the result so a configuration whose save failed after the file swap
// cannot inherit a verdict produced for different settings.
const bindingOf = (config, account) => createHash('sha256').update(JSON.stringify([
  config.instance, account.uf.toUpperCase(), account.credentialRef, [...account.projects].sort(),
])).digest('hex');

// First-run template: valid metadata, placeholder instance, no accounts, so it
// grants no access. The page then starts a guided setup instead of an error.
export const CONFIG_TEMPLATE = [
  '{',
  '  "version": 1,',
  '  "instance": "https://jira.example.com",',
  '  "projects": ["DEMO", "DEMO2"],',
  '  "accounts": []',
  '}',
  '',
].join('\n');

const projectsOK = (list) => Array.isArray(list) && list.length >= 1 && list.length <= 100 &&
  new Set(list).size === list.length && list.every((p) => typeof p === 'string' && PROJECT.exec(p)?.[0] === p);

// Browser draft: address, project scope and account metadata plus optional
// write-only tokens. Credential references are never part of it.
export function parseDraft(body) {
  if (!keys(body, ['action', 'digest', 'instance', 'projects', 'accounts']) || body.action !== 'save' ||
      typeof body.digest !== 'string' || !DIGEST.test(body.digest)) fail('INVALID_REQUEST');
  if (!instanceOK(body.instance)) fail('INVALID_SETTINGS', 'INVALID_INSTANCE', 'instance');
  if (!Array.isArray(body.projects)) fail('INVALID_SETTINGS', 'INVALID_PROJECTS', 'projects');
  if (!Array.isArray(body.accounts)) fail('INVALID_SETTINGS', 'INVALID_ACCOUNTS', 'accounts');
  if (!projectsOK(body.projects)) fail('INVALID_SETTINGS', 'INVALID_PROJECTS', 'projects');
  if (body.accounts.length > 100) fail('INVALID_SETTINGS', 'INVALID_ACCOUNTS', 'accounts');
  const scope = new Set(body.projects), users = new Set();
  const accounts = body.accounts.map((a) => {
    if (!keys(a, ['uf', 'enabled', 'projects']) && !keys(a, ['uf', 'enabled', 'projects', 'token'])) fail('INVALID_REQUEST');
    if (typeof a.uf !== 'string' || UF.exec(a.uf)?.[0] !== a.uf || /\s/.test(a.uf)) fail('INVALID_SETTINGS', 'INVALID_UF', 'uf');
    if (users.has(a.uf.toUpperCase())) fail('INVALID_SETTINGS', 'DUPLICATE_UF', 'uf');
    users.add(a.uf.toUpperCase());
    if (typeof a.enabled !== 'boolean') fail('INVALID_SETTINGS', 'INVALID_ENABLED', 'enabled');
    if (!projectsOK(a.projects) || !a.projects.every((p) => scope.has(p))) fail('INVALID_SETTINGS', 'INVALID_PROJECTS', 'projects');
    if (Object.hasOwn(a, 'token') && (typeof a.token !== 'string' || a.token.length < 1 || a.token.length > 1024 || /[\s\p{Cc}]/u.test(a.token))) {
      fail('INVALID_SETTINGS', 'INVALID_TOKEN', 'token');
    }
    return { uf: a.uf, enabled: a.enabled, projects: [...a.projects], ...(Object.hasOwn(a, 'token') ? { token: a.token } : {}) };
  });
  return { instance: body.instance, projects: [...body.projects], accounts };
}

// Exclusive create only: an existing file, valid or not, is never replaced.
async function createTemplate(configPath) {
  try { await mkdir(dirname(configPath), { recursive: true }); } catch { return false; }
  let handle;
  try { handle = await open(configPath, 'wx', 0o600); } catch { return false; }
  let complete = false;
  try { await handle.writeFile(CONFIG_TEMPLATE, 'utf8'); await handle.sync(); complete = true; }
  catch { /* remove below whatever this call managed to write */ }
  finally { await handle.close().catch(() => {}); }
  if (!complete) await unlink(configPath).catch(() => {});
  return complete;
}

/**
 * Host-only data source for the sidebar page. The browser sends address, project
 * scope, account metadata and write-only tokens; it never receives a token or a
 * credential reference. Tokens live encrypted in the account store, outside the
 * configuration file. A missing file is seeded with a template that has no
 * accounts, and an existing file is only replaced from its current digest.
 */
export function createConfigEndpoint({ configPath, store, verify } = {}) {
  const readable = typeof configPath === 'string' && configPath.length > 0;
  const tryLoad = async () => { try { return await loadDeploymentConfig(configPath); } catch { return null; } };
  // The configuration stays readable when the token store is not; the page then
  // shows the store problem instead of presenting token state as known.
  async function view(config) {
    let state, storeError;
    try { state = await store.read(); }
    catch (error) { storeError = STORE_ERRORS.has(error?.message) ? error.message : 'STORE_UNREADABLE'; }
    return {
      configured: true,
      path: configPath,
      digest: config.digest,
      instance: config.instance,
      projects: [...config.projects],
      ...(storeError ? { storeError } : {}),
      accounts: config.accounts.map((account) => {
        const { uf, enabled, projects, credentialRef } = account;
        const stored = state?.verified[credentialRef];
        const current = stored && stored.binding === bindingOf(config, account);
        return { uf, enabled, projects: [...projects],
          hasToken: state ? state.refs.includes(credentialRef) : false,
          verification: current ? { status: stored.status, at: stored.at,
            ...(stored.reason !== undefined ? { reason: stored.reason } : {}),
            ...(stored.projects !== undefined ? { projects: { ...stored.projects } } : {}) } : null };
      }),
    };
  }
  async function snapshot() {
    if (!readable) return { configured: false, reason: 'NO_CONFIG_PATH' };
    let config = await tryLoad();
    if (config) return view(config);
    const created = await createTemplate(configPath);
    config = await tryLoad();
    if (!config) return { configured: false, reason: 'CONFIG_UNREADABLE', path: configPath };
    return created ? { ...(await view(config)), created: true } : view(config);
  }
  const current = async (digest) => {
    let config;
    try { config = await loadDeploymentConfig(configPath); } catch { fail('CONFIG_UNREADABLE'); }
    if (config.digest !== digest) fail('STALE_SETTINGS');
    return config;
  };
  let queue = Promise.resolve();
  const serial = (work) => { const result = queue.then(work); queue = result.catch(() => {}); return result; };
  async function save(body) {
    const draft = parseDraft(body);
    return serial(async () => {
      const previous = await current(body.digest);
      const instanceChanged = previous.instance !== draft.instance;
      // Security (P0-01): when the Jira instance changes, NEVER reuse an old
      // credentialRef. Fresh refs guarantee that even if post-save cleanup fails,
      // the new instance can never read or send the old instance's PAT.
      const retained = new Map(previous.accounts.map((a) => [a.uf.toUpperCase(), a.credentialRef]));
      const used = new Set();
      const accounts = draft.accounts.map((a) => {
        let ref = instanceChanged ? null : retained.get(a.uf.toUpperCase());
        if (!ref || used.has(ref)) {
          do { ref = 'cred:' + randomUUID(); } while (used.has(ref) || previous.accounts.some((p) => p.credentialRef === ref));
        }
        used.add(ref);
        return { ...a, credentialRef: ref };
      });
      // 1. Protect every new token BEFORE anything is written; an unusable
      //    protector refuses the whole change.
      const staged = [];
      for (const a of accounts) {
        if (!Object.hasOwn(a, 'token')) continue;
        try { staged.push([a.credentialRef, await store.protectToken(a.token)]); }
        catch (error) { fail(error?.message === 'INVALID_TOKEN' ? 'INVALID_SETTINGS' : 'SECRETS_UNAVAILABLE',
          error?.message === 'INVALID_TOKEN' ? 'INVALID_TOKEN' : undefined, 'token'); }
      }
      // 2. Replace the configuration from its current digest; a refusal here
      //    leaves every existing token and verification completely untouched.
      //    When instanceChanged is true, every account uses a fresh credentialRef
      //    so even if step 3 fails, the new config can never read an old instance's PAT.
      const text = JSON.stringify({ version: 1, instance: draft.instance, projects: draft.projects,
        accounts: accounts.map(({ uf, enabled, projects, credentialRef }) => ({ uf, credentialRef, enabled, projects })) });
      let next;
      try {
        next = await createDeploymentSettings({ path: configPath, approvedInstance: draft.instance, approvedProjects: draft.projects })
          .replace(body.digest, text);
      } catch (error) {
        fail(error?.message === 'STALE_SETTINGS' ? 'STALE_SETTINGS' : 'CONFIG_UNREADABLE');
      }
      // 3. One atomic store commit: staged tokens, removed account refs (including
      //    all old refs when instance changed), and stale verification invalidation.
      const stale = accounts.filter((a) => {
        const before = previous.accounts.find((p) => p.uf.toUpperCase() === a.uf.toUpperCase());
        return instanceChanged || !before || before.projects.length !== a.projects.length || !before.projects.every((p) => a.projects.includes(p));
      }).map((a) => a.credentialRef);
      const removed = [...retained.values()].filter((ref) => !used.has(ref));
      try { await store.commit({ set: staged, remove: removed, clearVerified: stale }); }
      catch (error) { fail(STORE_ERRORS.has(error?.message) ? error.message : 'SECRETS_UNAVAILABLE', undefined, undefined, error); }
      return { ...(await view(parseDeploymentConfig(text))), digest: next.digest };
    });
  }
  // Verify an unsaved draft without touching the configuration, the token store,
  // or the saved verification records. The saved digest is still required so a
  // stale page cannot silently probe an address that has already been replaced.
  async function verifyDraft(body) {
    if (!keys(body, ['action', 'digest', 'uf', 'draft']) || body.action !== 'verify' || typeof body.digest !== 'string' || !DIGEST.test(body.digest) ||
        typeof body.uf !== 'string' || UF.exec(body.uf)?.[0] !== body.uf) fail('INVALID_REQUEST');
    const draft = body.draft;
    if (draft === null || typeof draft !== 'object' || Array.isArray(draft) ||
        !Object.keys(draft).every((key) => ['instance', 'projects', 'token', 'credentialUf'].includes(key)) ||
        !instanceOK(draft.instance) || !projectsOK(draft.projects) ||
        (draft.credentialUf !== undefined && (typeof draft.credentialUf !== 'string' || UF.exec(draft.credentialUf)?.[0] !== draft.credentialUf)) ||
        (draft.token !== undefined && (typeof draft.token !== 'string' || draft.token.length < 1 || draft.token.length > 1024 ||
          /[\s\p{Cc}]/u.test(draft.token)))) fail('INVALID_REQUEST');
    const config = await current(body.digest);
    let token = draft.token;
    if (token === undefined) {
      if (draft.instance !== config.instance) fail('TOKEN_REQUIRED_FOR_NEW_INSTANCE');
      const source = (draft.credentialUf ?? body.uf).toUpperCase();
      const account = config.accounts.find((a) => a.uf.toUpperCase() === source);
      if (!account) fail('ACCOUNT_NOT_FOUND');
      token = await store.getToken(account.credentialRef);
      if (token === null) fail('TOKEN_MISSING');
    }
    const result = await verify({ instance: draft.instance, uf: body.uf, token, projects: [...draft.projects] });
    return { verification: result };
  }
  async function verifyOne(body) {
    if (body !== null && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'draft')) return verifyDraft(body);
    if (!keys(body, ['action', 'digest', 'uf']) || body.action !== 'verify' || typeof body.digest !== 'string' || !DIGEST.test(body.digest) ||
        typeof body.uf !== 'string' || UF.exec(body.uf)?.[0] !== body.uf) fail('INVALID_REQUEST');
    return serial(async () => {
      const config = await current(body.digest);
      const account = config.accounts.find((a) => a.uf === body.uf);
      if (!account) fail('ACCOUNT_NOT_FOUND');
      const token = await store.getToken(account.credentialRef);
      if (token === null) fail('TOKEN_MISSING');
      const result = await verify({ instance: config.instance, uf: account.uf, token, projects: [...account.projects] });
      await store.setVerified(account.credentialRef, { ...result, binding: bindingOf(config, account) });
      return view(config);
    });
  }
  return Object.freeze({ snapshot, save, verify: verifyOne });
}
