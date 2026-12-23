import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// Host-owned state beside the configuration file: one encrypted token per
// credential reference plus the last verification result. The file holds no
// plaintext token; values are opaque output of the injected protector. Every
// change is a single atomic file replacement, so a refused change leaves the
// previous state intact.
const REF = /^cred:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX = 1_048_576;
const STORE_CODES = new Set(['STORE_UNAVAILABLE', 'STORE_UNREADABLE', 'STORE_CORRUPT']);
const empty = () => ({ version: 1, secrets: {}, verified: {} });
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code) => { throw new Error(code); };
const needRef = (ref) => { if (typeof ref !== 'string' || !REF.test(ref)) fail('INVALID_TOKEN'); };
const tokenOK = (token) => typeof token === 'string' && token.length >= 1 && token.length <= 1024 && !/[\s\p{Cc}]/u.test(token);
const BINDING = /^[a-f0-9]{64}$/;
const verificationOK = (value) => record(value) && ['ok', 'failed'].includes(value.status) && Number.isSafeInteger(value.at) && value.at >= 0 &&
  (value.reason === undefined || (typeof value.reason === 'string' && /^[A-Z_]{1,64}$/.test(value.reason))) &&
  (value.projects === undefined || (record(value.projects) && Object.values(value.projects).every((ok) => ok === true || ok === false || ok === null))) &&
  (value.binding === undefined || (typeof value.binding === 'string' && BINDING.test(value.binding)));

export function createAccountStore({ path, protect, unprotect } = {}) {
  if (typeof path !== 'string' || !path || typeof protect !== 'function' || typeof unprotect !== 'function') fail('STORE_NOT_CONFIGURED');
  async function load() {
    let text;
    try { text = await readFile(path, 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') return empty(); fail('STORE_UNREADABLE'); }
    if (text.length > MAX) fail('STORE_CORRUPT');
    let raw;
    try { raw = JSON.parse(text); } catch { fail('STORE_CORRUPT'); }
    if (!record(raw) || raw.version !== 1 || !record(raw.secrets) || !record(raw.verified) ||
        !Object.entries(raw.secrets).every(([ref, value]) => REF.test(ref) && typeof value === 'string' && value.length <= 65536) ||
        !Object.entries(raw.verified).every(([ref, value]) => REF.test(ref) && verificationOK(value))) fail('STORE_CORRUPT');
    return { version: 1, secrets: { ...raw.secrets }, verified: structuredClone(raw.verified) };
  }
  async function persist(state) {
    try { await mkdir(dirname(path), { recursive: true }); } catch { fail('STORE_UNAVAILABLE'); }
    const temp = path + '.' + randomUUID() + '.tmp';
    let handle;
    try { handle = await open(temp, 'wx', 0o600); } catch { fail('STORE_UNAVAILABLE'); }
    try { await handle.writeFile(JSON.stringify(state) + '\n', 'utf8'); await handle.sync(); }
    catch { fail('STORE_UNAVAILABLE'); }
    finally { await handle.close().catch(() => {}); }
    try { await rename(temp, path); }
    catch { await unlink(temp).catch(() => {}); fail('STORE_UNAVAILABLE'); }
  }
  let queue = Promise.resolve();
  const serial = (work) => { const result = queue.then(work); queue = result.catch(() => {}); return result; };
  // Protectors may be synchronous or asynchronous; either way a failure is unavailable protection.
  const invoke = (fn, argument) => Promise.resolve().then(() => fn(argument)).catch(() => { fail('SECRETS_UNAVAILABLE'); });
  const encrypted = async (token) => {
    if (!tokenOK(token)) fail('INVALID_TOKEN');
    const value = await invoke(protect, token);
    if (typeof value !== 'string' || !value || value.length > 65536) fail('SECRETS_UNAVAILABLE');
    return value;
  };
  // One atomic replacement for a whole change set: staged (already protected)
  // tokens, references to remove, and verification results to invalidate.
  const commit = (change = {}) => serial(async () => {
    const set = Array.isArray(change.set) ? change.set : [];
    const remove = Array.isArray(change.remove) ? change.remove : [];
    const clear = change.clearAllVerified === true ? 'all' : Array.isArray(change.clearVerified) ? change.clearVerified : [];
    const put = Array.isArray(change.setVerified) ? change.setVerified : [];
    set.forEach(([ref]) => needRef(ref)); remove.forEach(needRef); if (clear !== 'all') clear.forEach(needRef);
    put.forEach(([ref, result]) => { needRef(ref); if (!verificationOK(result)) fail('INVALID_VERIFICATION'); });
    if (!set.length && !remove.length && !clear.length && !put.length) return;
    const state = await load();
    for (const [ref, value] of set) { state.secrets[ref] = value; delete state.verified[ref]; }
    for (const ref of remove) { delete state.secrets[ref]; delete state.verified[ref]; }
    if (clear === 'all') state.verified = {}; else for (const ref of clear) delete state.verified[ref];
    for (const [ref, result] of put) state.verified[ref] = { status: result.status, at: result.at,
      ...(result.reason ? { reason: result.reason } : {}), ...(result.projects ? { projects: { ...result.projects } } : {}),
      ...(result.binding ? { binding: result.binding } : {}) };
    await persist(state);
  });
  return Object.freeze({
    read: () => serial(async () => { const state = await load(); return { refs: Object.keys(state.secrets), verified: state.verified }; }),
    protectToken: (token) => encrypted(token),
    commit,
    setToken: async (ref, token) => { needRef(ref); return commit({ set: [[ref, await encrypted(token)]] }); },
    getToken: (ref) => serial(async () => {
      needRef(ref);
      const value = (await load()).secrets[ref];
      if (typeof value !== 'string') return null;
      const token = await invoke(unprotect, value);
      if (typeof token !== 'string' || !token) fail('SECRETS_UNAVAILABLE');
      return token;
    }),
    removeToken: async (ref) => { needRef(ref); return commit({ remove: [ref] }); },
    setVerified: async (ref, result) => { needRef(ref); return commit({ setVerified: [[ref, result]] }); },
    clearVerified: (refs) => commit(Array.isArray(refs) ? { clearVerified: refs } : { clearAllVerified: true }),
  });
}
