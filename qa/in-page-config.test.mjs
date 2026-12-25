// Adversarial black-box QA for the sidebar account configuration (OpenSpec change
// add-jira-assistant, requirements: account settings in the sidebar panel, write-only
// tokens, read-only verification with honest status, concurrent edits and request
// origin, first-run template). Synthetic data only: in-memory fake stores and
// transports, temp directories and fake tokens. Nothing here touches ENV files,
// accounts.json or credentials, and nothing calls the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDecipheriv, createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createAccountStore } from '../src/account-store.mjs';
import { verifyAccount } from '../src/account-verify.mjs';
import { CONFIG_TEMPLATE, createConfigEndpoint } from '../src/config-endpoint.mjs';
import { parseDeploymentConfig } from '../src/deployment-config.mjs';
import { createDpapi } from '../src/windows-dpapi.mjs';

const TOKEN = 'SYN-T0KEN_q7.x/~+=-9Z';
const TOKEN2 = 'SYN-ROTATED-pw-2';
const INSTANCE = 'https://jira-test.invalid';
const REF = /^cred:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STATUS = { CROSS_SITE_REQUEST: 403, INVALID_REQUEST: 400, INVALID_SETTINGS: 400, INVALID_JSON: 400, STALE_SETTINGS: 409, ACCOUNT_NOT_FOUND: 404,
  TOKEN_MISSING: 409, NO_CONFIG_PATH: 409, REQUEST_TOO_LARGE: 413, CONFIG_UNREADABLE: 409, SECRETS_UNAVAILABLE: 500, STORE_UNREADABLE: 500, STORE_CORRUPT: 500 };
const AT = Date.UTC(2026, 10, 9, 8, 0);
// The verification record carries the digest of the exact subject it was
// produced for; this mirrors src/config-endpoint.mjs bindingOf().
const bindingOf = (ref, uf = 'reader', projects = ['TEST'], instance = INSTANCE) => createHash('sha256')
  .update(JSON.stringify([instance, uf.toUpperCase(), ref, [...projects].sort()])).digest('hex');

// ─── helpers ───────────────────────────────────────────────────────────────────
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-qa-inpage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const listFiles = async (dir) => (await readdir(dir, { withFileTypes: true })).map((e) => e.name).sort();
const storeState = async (path) => JSON.parse(await readFile(path, 'utf8'));
const routeCode = (error) => (typeof error?.message === 'string' && Object.hasOwn(STATUS, error.message) ? error.message : 'REQUEST_REJECTED');

// A real-looking cipher: AES-256-GCM with a random IV; the key exists only in memory.
function aesCipher() {
  const key = randomBytes(32);
  return {
    async protect(text) {
      const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), encrypted]).toString('base64');
    },
    async unprotect(text) {
      const buf = Buffer.from(text, 'base64'); const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    },
  };
}
function memoryStore(overrides = {}) {
  const secrets = new Map(), verified = new Map();
  return Object.assign({
    secrets, verified,
    read: async () => ({ refs: [...secrets.keys()], verified: Object.fromEntries(verified) }),
    protectToken: async (token) => 'E:' + token,
    commit: async ({ set = [], remove = [], clearVerified = [], setVerified: put = [] } = {}) => {
      for (const [ref, value] of set) { secrets.set(ref, value); verified.delete(ref); }
      for (const ref of remove) { secrets.delete(ref); verified.delete(ref); }
      for (const ref of clearVerified) verified.delete(ref);
      for (const [ref, result] of put) verified.set(ref, result);
    },
    setToken: async (ref, token) => { secrets.set(ref, token); verified.delete(ref); },
    getToken: async (ref) => secrets.get(ref) ?? null,
    removeToken: async (ref) => { secrets.delete(ref); verified.delete(ref); },
    setVerified: async (ref, result) => { verified.set(ref, result); },
  }, overrides);
}
function fakeVerify(respond = () => ({ status: 'ok', at: AT, projects: { TEST: true } })) {
  const calls = [];
  return { calls, run: async (input) => { calls.push(input); return respond(input, calls.length); } };
}

// A fresh temp directory with a configuration seeded from the template and an
// AES-protected file store. Everything is driven through the public endpoint.
async function rig(t, { protect, unprotect, store, verify, seed = true } = {}) {
  const dir = await tempDir(t);
  const path = join(dir, 'jira.json'), secretsPath = join(dir, 'jira.secrets.json');
  const cipher = aesCipher();
  const accountStore = store ?? createAccountStore({ path: secretsPath, protect: protect ?? cipher.protect, unprotect: unprotect ?? cipher.unprotect });
  const verification = fakeVerify(verify);
  const endpoint = createConfigEndpoint({ configPath: path, store: accountStore, verify: verification.run });
  const state = { data: seed ? await endpoint.snapshot() : null };
  const save = (accounts, extra = {}, digest = state.data?.digest) =>
    endpoint.save({ action: 'save', digest, instance: INSTANCE, projects: ['TEST'], accounts, ...extra });
  return { dir, path, secretsPath, store: accountStore, verification, endpoint, state, save,
    verify: (uf, digest = state.data.digest) => endpoint.verify({ action: 'verify', digest, uf }),
    reader: (token, extra = {}) => ({ uf: 'reader', enabled: true, projects: ['TEST'], ...(token === undefined ? {} : { token }), ...extra }),
    writer: (uf, token, extra = {}) => ({ uf, enabled: true, projects: ['TEST'], ...(token === undefined ? {} : { token }), ...extra }),
    onDisk: async () => parseDeploymentConfig(await readFile(path, 'utf8')).accounts.map((a) => [a.uf, a.credentialRef]),
    newEndpoint: (storeOverride) => createConfigEndpoint({ configPath: path, store: storeOverride, verify: verification.run }),
  };
}

// Leak scanner: every plausible encoding of a token must be absent from a value.
function dump(error) {
  if (!(error instanceof Error)) return typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
  const known = ['message', 'name', 'reason', 'field', 'detail', 'code', 'stack'];
  const extra = Object.fromEntries(Object.getOwnPropertyNames(error).filter((k) => !known.includes(k)).map((k) => [k, error[k]]));
  return JSON.stringify({ message: error.message, name: error.name, reason: error.reason, field: error.field, detail: error.detail, code: error.code, stack: error.stack, ...extra });
}
function assertNoToken(label, token, ...values) {
  const text = values.map(dump).join('\n');
  for (const form of [token, Buffer.from(token).toString('base64'), Buffer.from(token, 'utf16le').toString('base64'), Buffer.from(token).toString('hex')]) {
    assert.ok(!text.includes(form), label + ': leaked ' + JSON.stringify(form));
  }
}
async function assertNoTokenOnDisk(dir, token) {
  for (const name of await listFiles(dir)) {
    const entry = join(dir, name);
    if ((await stat(entry)).isFile()) assertNoToken('file ' + name, token, await readFile(entry, 'utf8'));
  }
}
async function quiet(work) {
  const out = [], original = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) { original[level] = console[level]; console[level] = (...args) => out.push(args.map(String).join(' ')); }
  try { return { value: await work(), out }; } finally { for (const level of Object.keys(original)) console[level] = original[level]; }
}

// Fake Jira: a scriptable transport that records every call and serves only the
// three read-only endpoints the verifier is allowed to touch.
const ME = { key: 'uf1', name: 'Synthetic User', active: true, emailAddress: 'uf1@example.invalid' };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8', ...headers } });
function fakeJira(script = {}, instance = INSTANCE) {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({ url, init });
    assert.ok(url.startsWith(instance + '/'), 'only the configured Jira base address is contacted');
    const path = url.slice(instance.length);
    if (path === '/rest/api/2/myself') return script.myself ? script.myself(calls.length, init) : json(ME);
    const project = /^\/rest\/api\/2\/project\/([A-Z]+)$/.exec(path);
    if (project) return script.project ? script.project(project[1], calls.length) : json({ key: project[1], id: '100' + project[1].length });
    const permission = /^\/rest\/api\/2\/mypermissions\?projectId=(\d+)&permissions=BROWSE_PROJECTS$/.exec(path);
    if (permission) return script.permissions ? script.permissions(permission[1], calls.length) : json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } });
    throw new Error('UNEXPECTED_URL ' + url);
  };
  return { calls, transport };
}
const runVerify = (transport, { token = TOKEN, uf = 'uf1', projects = ['TEST'] } = {}) =>
  verifyAccount({ instance: INSTANCE, uf, token, projects, transport });
function assertReadOnly(calls) {
  assert.ok(calls.length > 0);
  for (const { url, init } of calls) {
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual'); assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store'); assert.equal(init.body, undefined);
    assert.match(url, /^https:\/\/jira-test\.invalid\/rest\/api\/2\/(myself|project\/[A-Z]+|mypermissions\?projectId=\d+&permissions=BROWSE_PROJECTS)$/);
  }
}

// ─── 1. Token leakage ──────────────────────────────────────────────────────────
test('token leakage: a saved token never appears in snapshot/save/verify responses, thrown errors, console output, the config file or the store file', async (t) => {
  const r = await rig(t);
  const { value, out } = await quiet(async () => {
    const saved = await r.save([r.reader(TOKEN), r.writer('writer', TOKEN2)]); r.state.data = saved;
    const snap = await r.endpoint.snapshot();
    const verified = await r.verify('reader');
    const errors = [];
    for (const attempt of [() => r.verify('nobody'), () => r.verify('reader', 'f'.repeat(64)),
      () => r.save([r.reader('has space')], {}, r.state.data.digest),
      () => r.endpoint.verify({ action: 'verify', digest: r.state.data.digest, uf: 'reader', token: TOKEN })]) {
      try { await attempt(); errors.push(new Error('EXPECTED_REJECTION')); } catch (error) { errors.push(error); }
    }
    return { saved, snap, verified, errors };
  });
  assert.equal(r.verification.calls.length, 1);
  assert.deepEqual(r.verification.calls[0], { instance: INSTANCE, uf: 'reader', token: TOKEN, projects: ['TEST'] }, 'the verifier receives the token as input only');
  for (const item of [value.saved, value.snap, value.verified]) {
    assertNoToken('response', TOKEN, item, TOKEN2);
    assert.doesNotMatch(JSON.stringify(item), /"token"|cred:/, 'no token key or credential reference in a response');
  }
  assert.ok(value.errors.every((e) => e instanceof Error && e.message !== 'EXPECTED_REJECTION'));
  for (const error of value.errors) assertNoToken('error', TOKEN, error, TOKEN2);
  assertNoToken('console', TOKEN, out.join('\n'), TOKEN2);
  const configText = await readFile(r.path, 'utf8');
  assert.match(configText, /"credentialRef":"cred:/); assert.doesNotMatch(configText, /"token"/);
  assertNoToken('config', TOKEN, configText, TOKEN2);
  const storeText = await readFile(r.secretsPath, 'utf8');
  assert.match(storeText, /^{"version":1,"secrets":\{"cred:[^"]+":"[^"]*"(,"cred:[^"]+":"[^"]*")?\},"verified":/);
  assertNoToken('store', TOKEN, storeText, TOKEN2);
  assert.deepEqual(await listFiles(r.dir), ['jira.json', 'jira.secrets.json'], 'no temporary file is left behind');
  await assertNoTokenOnDisk(r.dir, TOKEN);
});

test('token leakage: references follow the account (case-insensitive UF), are never duplicated, and a resent token rotates the ciphertext and clears the verification', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN), r.writer('writer', TOKEN2)]);
  const first = await r.onDisk();
  assert.ok(first.every(([, ref]) => REF.test(ref)));
  const cipherBefore = (await storeState(r.secretsPath)).secrets;
  r.state.data = await r.verify('reader'); r.state.data = await r.verify('writer');
  assert.deepEqual(r.state.data.accounts.map((a) => a.verification.status), ['ok', 'ok']);
  // UF case change without a token: same reference, same ciphertext, verification kept.
  r.state.data = await r.save([{ uf: 'Reader', enabled: true, projects: ['TEST'] }, r.writer('writer')]);
  const second = await r.onDisk();
  assert.deepEqual(second.map((x) => x[1]), first.map((x) => x[1]), 'references are kept by account under a case-insensitive UF');
  assert.equal(new Set(second.map((x) => x[1])).size, 2, 'no duplicate references');
  assert.deepEqual((await storeState(r.secretsPath)).secrets, cipherBefore, 'not resent: ciphertext untouched');
  assert.deepEqual(r.state.data.accounts.map((a) => a.verification.status), ['ok', 'ok'], 'verification kept while the token is unchanged');
  // Rotation: the old ciphertext is replaced and only that account's verification is cleared.
  r.state.data = await r.save([{ uf: 'Reader', enabled: true, projects: ['TEST'] }, r.writer('writer', 'ROTATED')]);
  const cipherAfter = (await storeState(r.secretsPath)).secrets;
  assert.notEqual(cipherAfter[first[1][1]], cipherBefore[first[1][1]], 'the ciphertext changed');
  assert.equal(cipherAfter[first[0][1]], cipherBefore[first[0][1]]);
  assert.equal(await r.store.getToken(first[1][1]), 'ROTATED');
  assert.deepEqual(r.state.data.accounts.map((a) => a.verification), [{ status: 'ok', at: AT, projects: { TEST: true } }, null]);
  assertNoToken('store', 'ROTATED', JSON.stringify(cipherAfter));
  // A removed account loses its secret and its verification.
  r.state.data = await r.save([{ uf: 'Reader', enabled: true, projects: ['TEST'] }]);
  assert.deepEqual((await storeState(r.secretsPath)).secrets, { [first[0][1]]: cipherBefore[first[0][1]] });
  // lead adjustment (preview.12): the stored verification also carries the
  // binding digest of the account it was produced for (config-endpoint bindingOf).
  const binding = bindingOf(first[0][1]);
  assert.deepEqual((await storeState(r.secretsPath)).verified, { [first[0][1]]: { status: 'ok', at: AT, projects: { TEST: true }, binding } });
  assert.deepEqual(await r.store.read(), { refs: [first[0][1]], verified: { [first[0][1]]: { status: 'ok', at: AT, projects: { TEST: true }, binding } } });
});

test('token leakage: windows-dpapi passes the token only through stdin; command, arguments and spawn options never contain it', async () => {
  const seen = [];
  const spawn = (command, args, options) => {
    seen.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = Object.assign(new EventEmitter(), { resume() {} }); child.stdin = new EventEmitter();
    child.kill = () => {};
    child.stdin.end = (chunk) => { seen.push({ stdin: String(chunk) }); queueMicrotask(() => { child.stdout.emit('data', 'QUJD'); child.emit('close', 0); }); };
    return child;
  };
  const dpapi = createDpapi({ spawn });
  const protectedText = await dpapi.protect(TOKEN);
  await dpapi.unprotect(protectedText);
  const spawns = seen.filter((x) => x.command);
  assert.equal(spawns.length, 2);
  for (const call of spawns) {
    assertNoToken('command line', TOKEN, call.command, call.args.join(' '), JSON.stringify(call.options ?? {}));
    assert.ok(!call.args.join(' ').includes(Buffer.from(TOKEN).toString('base64')), 'not even the base64 form is on the command line');
    assert.ok(!call.args.join(' ').includes('QUJD') || call === spawns[1], 'unprotect: the protected blob is not on the command line');
  }
  assert.deepEqual(seen[1], { stdin: Buffer.from(TOKEN).toString('base64') }, 'protect: plaintext as transport-base64 on stdin');
  assert.deepEqual(seen[3], { stdin: 'QUJD' }, 'unprotect: the protected blob as bytes on stdin');
  assert.equal(protectedText, 'QUJD');
});

test('token leakage: a failing DPAPI step fails closed with DPAPI_UNAVAILABLE and never echoes the plaintext', async () => {
  const variants = [
    (child) => { child.stdin.end = () => { child.stderr.emit('data', 'Protect : The system cannot perform the requested operation.'); child.emit('close', 1); }; },
    (child) => { child.stdin.end = () => { child.emit('error', new Error('spawn ENOENT')); }; },
    (child) => { child.stdin.end = () => { child.stdout.emit('data', ''); child.emit('close', 0); }; },
  ];
  for (const variant of variants) {
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = Object.assign(new EventEmitter(), { resume() {} }); child.stdin = new EventEmitter();
      child.kill = () => {}; variant(child); return child;
    };
    const dpapi = createDpapi({ spawn });
    await assert.rejects(dpapi.protect(TOKEN), (error) => { assertNoToken('dpapi error', TOKEN, error); return error.message === 'DPAPI_UNAVAILABLE'; });
    await assert.rejects(dpapi.unprotect('QUJD'), (error) => { assertNoToken('dpapi error', TOKEN, error); return error.message === 'DPAPI_UNAVAILABLE'; });
  }
});

// ─── 2. Route (index.mjs through the installed DSH tools library) ─────────────
const runtimeFile = new URL('../dsh-runtime.local.json', import.meta.url);
const dshRoot = existsSync(runtimeFile) ? JSON.parse(readFileSync(runtimeFile, 'utf8')).root : undefined;
if (dshRoot) {
  registerHooks({ resolve(specifier, context, next) {
    const m = /^@deepseek-ai\/([a-z0-9-]+)(\/.*)?$/.exec(specifier);
    if (!m) return next(specifier, context);
    const dir = dshRoot + '/' + m[1];
    const pkg = JSON.parse(readFileSync(dir + '/package.json', 'utf8'));
    const target = m[2] ? pkg.exports?.[m[2]] : (pkg.exports?.['.'] ?? pkg.main);
    const entry = typeof target === 'string' ? target : (target?.import ?? target?.default ?? target?.require ?? target?.node ?? pkg.main);
    return { url: pathToFileURL(dir + '/' + entry).href, shortCircuit: true };
  } });
}
const plugin = dshRoot ? await import('../index.mjs') : null;
const noRoute = dshRoot ? false : 'DSH runtime not configured (dsh-runtime.local.json)';
const dpapiReady = process.platform === 'win32' && typeof await createDpapi().protect('probe').catch(() => null) === 'string';
const noDpapi = noRoute || (dpapiReady ? false : 'DPAPI is unavailable on this machine');

async function routeRig(t, configPath, extraConfig = {}) {
  const dir = await tempDir(t);
  const path = configPath ?? join(dir, 'jira.json');
  const tools = [], routes = [];
  plugin.apply({ tools: { register: (tool) => tools.push(tool) },
    inject: (deps, callback) => { if (deps[0] === 'skills') return; assert.deepEqual(deps, ['webServer']); callback({ effect(fn) { fn(); }, webServer: { register(route) { routes.push(route); return () => {}; } } }); } },
  { configPath: path, profilePath: join(dir, 'no-profiles.json'), ...extraConfig });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'exact'); assert.equal(routes[0].path, '/jira-assistant/config');
  assert.equal(routes[0].auth, 'required');
  const OWNER = { principal: { kind: 'owner' } };
  async function call(method, { body, site = 'same-origin', peer = OWNER } = {}) {
    const req = new PassThrough(); const events = [];
    req.method = method; req.headers = {};
    if (site !== null) req.headers['sec-fetch-site'] = site;
    req.destroy = () => { events.push('req.destroy'); };
    const replies = [];
    const res = { writeHead(status, head) { events.push('res.writeHead ' + status); replies.push({ status, headers: head }); return res; },
      end(chunk) { events.push('res.end'); replies[replies.length - 1].body = chunk; return res; } };
    if (body !== undefined) req.end(typeof body === 'string' ? body : JSON.stringify(body)); else req.end();
    await routes[0].handler(req, res, peer);
    const last = replies[replies.length - 1];
    return { status: last?.status, headers: last?.headers, raw: last?.body, json: () => JSON.parse(last?.body ?? 'null'), events };
  }
  return { dir, path, secretsPath: path.replace(/\.json$/i, '') + '.secrets.json', tools, call };
}
const draft = (digest, accounts, instance = INSTANCE, projects = ['TEST']) => ({ action: 'save', digest, instance, projects, accounts });
const account = (uf, extra = {}) => ({ uf, enabled: true, projects: ['TEST'], ...extra });

test('route: non-owner and anonymous Peers are refused with 403 FORBIDDEN before any method runs', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const originalFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const digest = (await r.call('GET')).json().digest;
  for (const peer of [null, { principal: { kind: 'guest' } }, { principal: { kind: 'service' } }, {}]) {
    for (const method of ['GET', 'HEAD', 'POST', 'DELETE']) {
      const reply = await r.call(method, { peer, body: method === 'POST' ? draft(digest, [account('uf1', { token: TOKEN })]) : undefined });
      assert.equal(reply.status, 403, method + ' ' + JSON.stringify(peer));
      assert.deepEqual(reply.json(), { error: 'FORBIDDEN' });
      assert.equal(reply.headers['cache-control'], 'no-store');
      assertNoToken('403 body', TOKEN, reply.raw);
    }
  }
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE, 'the configuration is untouched');
  assert.deepEqual(await listFiles(r.dir), ['jira.json'], 'no secret store was created by a refused request');
  assert.equal(fetched, 0);
  // The owner with a cross-site POST is still stopped by the Fetch Metadata layer.
  const cross = await r.call('POST', { site: 'cross-site', body: draft(digest, [account('uf1', { token: TOKEN })]) });
  assert.equal(cross.status, 403);
  assert.deepEqual(cross.json(), { error: 'CROSS_SITE_REQUEST' });
});

test('route: POST without sec-fetch-site or with cross-site/same-site/none is refused with 403 and writes nothing', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const originalFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const digest = (await r.call('GET')).json().digest;
  for (const site of [null, 'cross-site', 'same-site', 'none']) {
    const reply = await r.call('POST', { site, body: draft(digest, [account('uf1', { token: TOKEN })]) });
    assert.equal(reply.status, 403, 'sec-fetch-site=' + site);
    assert.deepEqual(reply.json(), { error: 'CROSS_SITE_REQUEST' });
    assert.equal(reply.headers['cache-control'], 'no-store');
    assertNoToken('403 body', TOKEN, reply.raw);
  }
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE, 'the configuration is untouched');
  assert.deepEqual(await listFiles(r.dir), ['jira.json'], 'no secret store was created by a refused request');
  assert.equal(fetched, 0);
});

test('route: unsupported methods get 405 with an Allow header and write nothing', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  await r.call('GET');
  for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const reply = await r.call(method, { body: draft('a'.repeat(64), []) });
    assert.equal(reply.status, 405, method);
    assert.equal(reply.headers.allow, 'GET, HEAD, POST');
    assert.equal(reply.raw, undefined);
  }
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(r.dir), ['jira.json']);
});

test('route: GET and HEAD return the snapshot without a token; HEAD has no body', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const get = await r.call('GET');
  assert.equal(get.status, 200); assert.equal(get.headers['cache-control'], 'no-store');
  assert.match(get.headers['content-type'], /application\/json/);
  assert.equal(get.json().configured, true); assert.equal(get.json().created, true);
  assert.equal(get.json().path, r.path);
  const head = await r.call('HEAD');
  assert.equal(head.status, 200); assert.equal(head.raw, undefined);
  assert.equal(head.headers['cache-control'], 'no-store');
  assert.doesNotMatch((await r.call('GET')).raw, /"token"|cred:/);
  // A cross-site GET is answered, but carries no secret and no CORS grant.
  const cross = await r.call('GET', { site: 'cross-site' });
  assert.equal(cross.status, 200); assert.equal(cross.headers['access-control-allow-origin'], undefined);
  assert.doesNotMatch(cross.raw, /cred:|"token"/);
});

test('route: a body over 64KB is rejected as 413 REQUEST_TOO_LARGE without touching disk', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const digest = (await r.call('GET')).json().digest;
  const reply = await r.call('POST', { body: draft(digest, [account('uf1', { token: 'x'.repeat(70_000) })]) });
  assert.equal(reply.status, 413);
  assert.deepEqual(reply.json(), { error: 'REQUEST_TOO_LARGE' });
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(r.dir), ['jira.json']);
});

test('route: an oversized body gets its 413 response out before the socket is destroyed', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const digest = (await r.call('GET')).json().digest;
  const reply = await r.call('POST', { body: draft(digest, [account('uf1', { token: 'x'.repeat(70_000) })]) });
  // Node discards everything written after req.destroy(); a real client then sees ECONNRESET instead of the 413.
  assert.ok(reply.events.indexOf('res.end') < reply.events.indexOf('req.destroy'), 'respond first, then close: ' + reply.events.join(' > '));
});

test('route: malformed bodies are 400 and never write', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const digest = (await r.call('GET')).json().digest;
  for (const [body, error] of [['{not json', 'INVALID_JSON'], ['null', 'INVALID_REQUEST'], ['"verify"', 'INVALID_REQUEST'],
    [JSON.stringify({ ...draft(digest, []), extra: 1 }), 'INVALID_REQUEST'], [JSON.stringify({ ...draft(digest, []), accounts: 'none' }), 'INVALID_SETTINGS INVALID_REQUEST'],
    [JSON.stringify({ ...draft(digest, [account('uf1', { credentialRef: 'cred:x' })]) }), 'INVALID_REQUEST']]) {
    const reply = await r.call('POST', { body });
    assert.equal(reply.status, 400, body);
    assert.ok(error.split(' ').includes(reply.json().error), body);
    assertNoToken('400 body', TOKEN, reply.raw);
  }
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(r.dir), ['jira.json']);
});

test('route: a stale digest is 409 STALE_SETTINGS for save and verify and the file is unchanged', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const digest = (await r.call('GET')).json().digest;
  const save = await r.call('POST', { body: draft('f'.repeat(64), [account('uf1', { token: TOKEN })]) });
  assert.equal(save.status, 409); assert.deepEqual(save.json(), { error: 'STALE_SETTINGS' });
  const verify = await r.call('POST', { body: { action: 'verify', digest: 'f'.repeat(64), uf: 'uf1' } });
  assert.equal(verify.status, 409); assert.deepEqual(verify.json(), { error: 'STALE_SETTINGS' });
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(r.dir), ['jira.json'], 'a stale save never stores the token');
});

test('route: POST never creates a configuration file', { skip: noRoute }, async (t) => {
  const r = await routeRig(t, join(await tempDir(t), 'missing', 'jira.json'));
  const save = await r.call('POST', { body: draft('a'.repeat(64), [account('uf1', { token: TOKEN })]) });
  assert.equal(save.status, 409); assert.equal(save.json().error, 'CONFIG_UNREADABLE');
  const verify = await r.call('POST', { body: { action: 'verify', digest: 'a'.repeat(64), uf: 'uf1' } });
  assert.equal(verify.status, 409); assert.equal(verify.json().error, 'CONFIG_UNREADABLE');
  await assert.rejects(stat(r.path), { code: 'ENOENT' });
  await assert.rejects(stat(r.secretsPath), { code: 'ENOENT' });
});

test('route: a missing file is seeded from the template on first GET; a broken existing file is reported and never replaced', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const first = await r.call('GET');
  assert.equal(first.json().created, true); assert.equal(first.json().instance, 'https://jira.example.com'); assert.deepEqual(first.json().accounts, []);
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.equal(Object.hasOwn((await r.call('GET')).json(), 'created'), false);
  const broken = await routeRig(t, join(await tempDir(t), 'broken.json'));
  await writeFile(broken.path, '{"version":1');
  const reply = await broken.call('GET');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json(), { configured: false, reason: 'CONFIG_UNREADABLE', path: broken.path });
  const post = await broken.call('POST', { body: draft('a'.repeat(64), []) });
  assert.equal(post.status, 409); assert.equal(post.json().error, 'CONFIG_UNREADABLE');
  assert.equal(await readFile(broken.path, 'utf8'), '{"version":1');
  assert.deepEqual(await listFiles(join(broken.path, '..')), ['broken.json']);
});

test('route: a real DPAPI save stores only ciphertext, responses never contain the token, verify uses GET only, and removal deletes the secret', { skip: noDpapi }, async (t) => {
  const r = await routeRig(t);
  const jira = fakeJira(); const originalFetch = globalThis.fetch;
  globalThis.fetch = jira.transport; t.after(() => { globalThis.fetch = originalFetch; });
  const seeded = (await r.call('GET')).json();
  const saved = await r.call('POST', { body: draft(seeded.digest, [account('uf1', { token: TOKEN })]) });
  assert.equal(saved.status, 200, saved.raw);
  assert.deepEqual(saved.json().accounts, [{ uf: 'uf1', enabled: true, projects: ['TEST'], hasToken: true, verification: null }]);
  assertNoToken('save response', TOKEN, saved.raw);
  const configText = await readFile(r.path, 'utf8');
  assert.match(configText, /"credentialRef":"cred:/); assert.doesNotMatch(configText, /"token"/);
  assertNoToken('config', TOKEN, configText);
  const storeText = await readFile(r.secretsPath, 'utf8');
  assert.match(storeText, /^{"version":1,"secrets":\{"cred:[^"]+":"[A-Za-z0-9+\/]+={0,2}"\},"verified":/);
  assertNoToken('store', TOKEN, storeText);
  assert.deepEqual(await listFiles(r.dir), ['jira.json', 'jira.secrets.json']);
  const verified = await r.call('POST', { body: { action: 'verify', digest: saved.json().digest, uf: 'uf1' } });
  assert.equal(verified.status, 200, verified.raw);
  assert.deepEqual(verified.json().accounts[0].verification, { status: 'ok', at: verified.json().accounts[0].verification.at, projects: { TEST: true } });
  assertNoToken('verify response', TOKEN, verified.raw);
  assertReadOnly(jira.calls);
  assert.ok(jira.calls.some((c) => c.init.headers.Authorization === 'Bearer ' + TOKEN), 'the token reached Jira only as a header');
  const removed = await r.call('POST', { body: draft(verified.json().digest, []) });
  assert.equal(removed.status, 200); assert.deepEqual(removed.json().accounts, []);
  assert.deepEqual(await storeState(r.secretsPath), { version: 1, secrets: {}, verified: {} });
  assertNoToken('store after removal', TOKEN, await readFile(r.secretsPath, 'utf8'));
});

test('route: a corrupt secret store is reported as storeError STORE_CORRUPT and the configuration is left untouched', { skip: noRoute }, async (t) => {
  const r = await routeRig(t);
  const digest = (await r.call('GET')).json().digest;
  await writeFile(r.secretsPath, '{"version":1,"secrets":{"x":1},"verified":{}}');
  const get = await r.call('GET');
  assert.equal(get.status, 200); assert.equal(get.json().storeError, 'STORE_CORRUPT'); assert.equal(get.json().configured, true);
  assert.equal(await readFile(r.path, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(r.dir), ['jira.json', 'jira.secrets.json']);
});

test('route: the plugin registers the ten tools; they fail closed on the empty template and never expose account data', { skip: noRoute }, async (t) => {
  // :memory: keeps the ledger out of the temp directory the fixture deletes afterwards.
  const r = await routeRig(t, undefined, { dbPath: ':memory:' });
  assert.deepEqual(r.tools.map((x) => x.name).sort(), ['jira_commit', 'jira_doctor', 'jira_holidays', 'jira_preview_issue', 'jira_preview_restore',
    'jira_preview_worklogs', 'jira_query_worklogs', 'jira_receipt', 'jira_reconcile', 'jira_runs']);
  const tool = (name) => r.tools.find((x) => x.name === name);
  const originalFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const miss = randomUUID();
  await r.call('GET');   // seeds the empty first-run template
  await assert.rejects(tool('jira_query_worklogs').execute({ keys: 'TEST-1' }), /NO_ACCOUNT_FOR_PROJECT/);
  await assert.rejects(tool('jira_preview_worklogs').execute({ rows: [] }), /INVALID_REQUEST/);
  await assert.rejects(tool('jira_commit').execute({ batchId: miss, digest: 'a'.repeat(64) }), /BATCH_NOT_FOUND/);
  await assert.rejects(tool('jira_receipt').execute({ batchId: miss }), /BATCH_NOT_FOUND/);
  await assert.rejects(tool('jira_reconcile').execute({ batchId: miss }), /BATCH_NOT_FOUND/);
  assert.equal(fetched, 0, 'none of these refusals reaches the network');
  assert.ok(!/"token"|cred:/.test(JSON.stringify((await r.call('GET')).json())));
});

// ─── 3. Concurrent edits and first-run template ───────────────────────────────
test('concurrent edits: two saves from the same digest – exactly one wins and the other is STALE_SETTINGS', async (t) => {
  const r = await rig(t);
  const results = await Promise.allSettled([r.save([r.reader('pw-a')]), r.save([r.writer('uf-b', 'pw-b')])]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  const winner = results.find((x) => x.status === 'fulfilled').value;
  assert.equal(results.find((x) => x.status === 'rejected').reason.message, 'STALE_SETTINGS');
  assert.deepEqual((await r.onDisk()).map(([uf]) => [uf]), [winner.accounts.map((a) => a.uf)]);
  assert.equal(Object.keys((await storeState(r.secretsPath)).secrets).length, 1, 'the loser stored no token');
  assert.equal((await r.endpoint.snapshot()).digest, winner.digest);
});

test('concurrent edits: after an external edit the old digest is refused for save and verify and the external edit survives', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN)]);
  const external = JSON.parse(await readFile(r.path, 'utf8')); external.accounts[0].enabled = false;
  await writeFile(r.path, JSON.stringify(external) + '\n');
  const stale = r.state.data.digest;
  await assert.rejects(r.save([r.reader('ROTATED')], {}, stale), /STALE_SETTINGS/);
  await assert.rejects(r.verify('reader', stale), /STALE_SETTINGS/);
  assert.deepEqual(JSON.parse(await readFile(r.path, 'utf8')), external, 'nothing was written');
  assert.equal(await r.store.getToken((await r.onDisk())[0][1]), TOKEN, 'the token was not rotated');
  assert.equal(r.verification.calls.length, 0);
  const fresh = await r.endpoint.snapshot();
  assert.equal(fresh.accounts[0].enabled, false);
  assert.notEqual(fresh.digest, stale);
});

test('first run: a missing file is seeded exactly once from the template, also under concurrent reads and in a new nested directory', async (t) => {
  const dir = await tempDir(t);
  const nested = join(dir, 'a', 'b', 'jira.json');
  const endpoint = createConfigEndpoint({ configPath: nested, store: memoryStore(), verify: fakeVerify().run });
  const replies = await Promise.all([endpoint.snapshot(), endpoint.snapshot(), endpoint.snapshot()]);
  assert.ok(replies.every((x) => x.configured && x.instance === 'https://jira.example.com' && x.accounts.length === 0));
  assert.equal(replies.filter((x) => x.created === true).length, 1, 'exactly one reader observed the creation');
  assert.equal(await readFile(nested, 'utf8'), CONFIG_TEMPLATE);
  assert.deepEqual(await listFiles(join(dir, 'a', 'b')), ['jira.json']);
  assert.equal(Object.hasOwn(await endpoint.snapshot(), 'created'), false);
  assert.deepEqual(JSON.parse(CONFIG_TEMPLATE), { version: 1, instance: 'https://jira.example.com', projects: ['DEMO', 'DEMO2'], accounts: [] });
  // The template grants nothing: no account can be verified or found.
  await assert.rejects(endpoint.verify({ action: 'verify', digest: replies[0].digest, uf: 'anyone' }), /ACCOUNT_NOT_FOUND/);
});

test('first run: an existing file is never replaced – broken JSON, empty, wrong shape, oversized, a directory, or a file as parent', async (t) => {
  const dir = await tempDir(t);
  const oversized = '{"version":1,"instance":"https://x.invalid","projects":["A"],"accounts":[],"pad":"' + 'x'.repeat(33_000) + '"}';
  const cases = [['broken.json', '{"version":1'], ['empty.json', ''], ['shape.json', '{"version":1,"instance":"https://x.invalid","projects":[],"accounts":[]}'],
    ['array.json', '[]'], ['oversized.json', oversized], ['utf16.json', Buffer.from(CONFIG_TEMPLATE).toString('utf16le')]];
  for (const [name, content] of cases) {
    const path = join(dir, name); await writeFile(path, content);
    const endpoint = createConfigEndpoint({ configPath: path, store: memoryStore(), verify: fakeVerify().run });
    assert.deepEqual(await endpoint.snapshot(), { configured: false, reason: 'CONFIG_UNREADABLE', path }, name);
    await assert.rejects(endpoint.save({ action: 'save', digest: 'a'.repeat(64), instance: INSTANCE, projects: ['TEST'], accounts: [] }), /CONFIG_UNREADABLE/, name);
    assert.equal(await readFile(path, 'utf8'), content, name + ' unchanged');
  }
  const asDir = join(dir, 'as-dir.json'); await mkdir(asDir);
  assert.deepEqual(await createConfigEndpoint({ configPath: asDir, store: memoryStore(), verify: fakeVerify().run }).snapshot(), { configured: false, reason: 'CONFIG_UNREADABLE', path: asDir });
  assert.ok((await stat(asDir)).isDirectory());
  const parent = join(dir, 'parent'); await writeFile(parent, 'I am a file');
  const under = join(parent, 'jira.json');
  assert.deepEqual(await createConfigEndpoint({ configPath: under, store: memoryStore(), verify: fakeVerify().run }).snapshot(), { configured: false, reason: 'CONFIG_UNREADABLE', path: under });
  assert.equal(await readFile(parent, 'utf8'), 'I am a file');
  const valid = join(dir, 'valid.json'); await writeFile(valid, CONFIG_TEMPLATE);
  assert.equal((await createConfigEndpoint({ configPath: valid, store: memoryStore(), verify: fakeVerify().run }).snapshot()).configured, true);
  assert.equal((await listFiles(dir)).some((n) => n.endsWith('.tmp')), false, 'no temporary files left');
});

test('first run: POST never creates the file at the endpoint level either', async (t) => {
  const r = await rig(t, { seed: false });
  await assert.rejects(r.save([r.reader(TOKEN)], { digest: 'a'.repeat(64) }), /CONFIG_UNREADABLE/);
  await assert.rejects(r.endpoint.verify({ action: 'verify', digest: 'a'.repeat(64), uf: 'reader' }), /CONFIG_UNREADABLE/);
  assert.deepEqual(await listFiles(r.dir), []);
});

test('a save whose configuration write fails after the tokens were protected leaves every token and verification untouched', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('OLD-TOKEN-1')]);
  r.state.data = await r.verify('reader');
  const ref = (await r.onDisk())[0][1];
  // While the token is being protected, another writer replaces the configuration file.
  const racing = { ...r.store, protectToken: async (token) => {
    const value = await r.store.protectToken(token);
    const external = JSON.parse(await readFile(r.path, 'utf8')); external.accounts[0].enabled = false;
    await writeFile(r.path, JSON.stringify(external) + '\n');
    return value;
  } };
  await assert.rejects(r.newEndpoint(racing).save({ action: 'save', digest: r.state.data.digest, instance: INSTANCE, projects: ['TEST'], accounts: [r.reader('NEW-TOKEN-2')] }), /STALE_SETTINGS/);
  const stored = await r.store.getToken(ref);
  const snapshot = await r.endpoint.snapshot();
  assert.deepEqual({ stored, verification: snapshot.accounts[0].verification }, { stored: 'OLD-TOKEN-1', verification: { status: 'ok', at: AT, projects: { TEST: true } } },
    'a refused save changed the stored token or its verification');
});

test('a protector failure on a later account stores nothing and leaves the configuration unchanged', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('OLD-TOKEN-1')]);
  const ref = (await r.onDisk())[0][1];
  const before = await readFile(r.path, 'utf8');
  let protectCalls = 0;
  const flaky = { ...r.store, protectToken: async (token) => { if (++protectCalls === 2) throw new Error('DPAPI_UNAVAILABLE'); return r.store.protectToken(token); } };
  await assert.rejects(r.newEndpoint(flaky).save({ action: 'save', digest: r.state.data.digest, instance: INSTANCE, projects: ['TEST'],
    accounts: [r.writer('new-account', 'pw-new'), r.reader('NEW-TOKEN-2')] }), /SECRETS_UNAVAILABLE/);
  assert.equal(await readFile(r.path, 'utf8'), before, 'the configuration is unchanged');
  assert.deepEqual({ secrets: Object.keys((await storeState(r.secretsPath)).secrets).length, stored: await r.store.getToken(ref) }, { secrets: 1, stored: 'OLD-TOKEN-1' },
    'the refused change stored a token although it was refused');
});

// ─── 4. Store ─────────────────────────────────────────────────────────────────
test('store: an unusable protector fails closed with SECRETS_UNAVAILABLE, the configuration is unchanged, no store file exists and the error has no token', async (t) => {
  const r = await rig(t, { protect: () => { throw new Error('DPAPI_UNAVAILABLE'); } });
  const before = await readFile(r.path, 'utf8');
  await assert.rejects(r.save([r.reader(TOKEN)]), (error) => { assertNoToken('error', TOKEN, error); return error.message === 'SECRETS_UNAVAILABLE'; });
  assert.equal(await readFile(r.path, 'utf8'), before);
  assert.deepEqual(await listFiles(r.dir), ['jira.json'], 'nothing was persisted');
  assert.equal((await r.endpoint.snapshot()).accounts.length, 0);
});

test('store: a corrupted store is reported as STORE_CORRUPT for snapshot and verify and leaves the configuration unchanged', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN)]);
  const before = await readFile(r.path, 'utf8');
  for (const content of ['not json', '{"version":1,"secrets":{"x":1},"verified":{}}', '{"version":1,"secrets":{},"verified":[]}', '{"version":2,"secrets":{},"verified":{}}',
    '{"version":1,"secrets":{"cred:00000000-0000-4000-8000-000000000001":7},"verified":{}}', '{"version":1,"secrets":{"cred:00000000-0000-1000-8000-000000000001":"x"},"verified":{}}']) {
    await writeFile(r.secretsPath, content);
    const snap = await r.endpoint.snapshot();
    assert.equal(snap.storeError, 'STORE_CORRUPT', 'the configuration stays readable');
    assert.equal(snap.accounts[0].hasToken, false); assert.equal(snap.accounts[0].verification, null);
    await assert.rejects(r.verify('reader'), (error) => { assertNoToken('error', TOKEN, error); return /STORE_CORRUPT/.test(error.message); });
    assert.equal(await readFile(r.path, 'utf8'), before);
  }
  const ref = (await r.onDisk())[0][1];
  await writeFile(r.secretsPath, JSON.stringify({ version: 1, secrets: {}, verified: { [ref]: 'anything goes' } }));
  const snap = await r.endpoint.snapshot();
  assert.equal((await r.endpoint.snapshot()).storeError, 'STORE_CORRUPT', 'a malformed verification entry is rejected on read');
});

test('store: a metadata-only save on a corrupt store must not report failure after writing the configuration', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN)]);
  const before = await readFile(r.path, 'utf8');
  await writeFile(r.secretsPath, 'not json');
  let outcome = 'fulfilled';
  try { await r.save([{ ...r.reader(), enabled: false }]); } catch (error) { outcome = error.message; }
  const after = await readFile(r.path, 'utf8');
  assert.ok(outcome === 'fulfilled' || after === before, 'save reported ' + outcome + ' but the configuration file changed');
});

test('store: setToken clears the verification, removeToken removes both, getToken returns the exact token, and no temp files remain', async (t) => {
  const r = await rig(t);
  const ref = 'cred:00000000-0000-4000-8000-000000000001';
  assert.equal(await r.store.getToken(ref), null);
  await r.store.setToken(ref, 's3cret-令牌-中文');
  assertNoToken('store file', 's3cret-令牌-中文', await readFile(r.secretsPath, 'utf8'));
  assert.equal(await r.store.getToken(ref), 's3cret-令牌-中文');
  await r.store.setVerified(ref, { status: 'ok', at: 7, projects: { TEST: true } });
  assert.deepEqual((await r.store.read()).verified, { [ref]: { status: 'ok', at: 7, projects: { TEST: true } } });
  await r.store.setToken(ref, 'rotated');
  assert.deepEqual((await r.store.read()).verified, {}, 'a new token clears the earlier verification');
  await r.store.removeToken(ref);
  assert.deepEqual(await r.store.read(), { refs: [], verified: {} });
  await r.store.removeToken(ref); await r.store.removeToken('cred:00000000-0000-4000-8000-000000000002');
  assert.deepEqual(await listFiles(r.dir), ['jira.json', 'jira.secrets.json']);
});

test('store: invalid references and verification records are refused; a different key cannot read the file', async (t) => {
  const r = await rig(t);
  const ref = 'cred:00000000-0000-4000-8000-000000000001';
  for (const bad of ['cred:nope', '../x', 'cred:00000000-0000-1000-8000-000000000001', 'CRED:00000000-0000-4000-8000-000000000001', 'cred:00000000-0000-4000-8000-00000000000']) {
    await assert.rejects(r.store.setToken(bad, 'x'), /INVALID_TOKEN/);
    await assert.rejects(r.store.getToken(bad), /INVALID_TOKEN/);
    await assert.rejects(r.store.removeToken(bad), /INVALID_TOKEN/);
    await assert.rejects(r.store.setVerified(bad, { status: 'ok', at: 1 }), /INVALID_TOKEN|INVALID_VERIFICATION/);
  }
  for (const bad of [{ status: 'maybe', at: 1 }, { status: 'ok' }, { status: 'ok', at: 1.5 }, { status: 'failed', at: 1, reason: 5 }, 'ok', null]) {
    await assert.rejects(r.store.setVerified(ref, bad), /INVALID_VERIFICATION/);
  }
  assert.deepEqual(await r.store.read(), { refs: [], verified: {} }, 'nothing persisted by refused calls');
  await r.store.setToken(ref, 'x'); await r.store.setVerified(ref, { status: 'ok', at: 1 });
  const reopened = createAccountStore({ path: r.secretsPath, ...aesCipher() });
  await assert.rejects(reopened.getToken(ref), (error) => { assertNoToken('error', 'x', error); return true; }, 'a different key cannot decrypt');
});

test('verify: an undecryptable stored token is reported as SECRETS_UNAVAILABLE, not as an opaque error', async (t) => {
  let broken = false; const cipher = aesCipher();
  const r = await rig(t, { protect: async (text) => { if (broken) throw new Error('DPAPI_UNAVAILABLE'); return cipher.protect(text); },
    unprotect: async (text) => { if (broken) throw new Error('DPAPI_UNAVAILABLE'); return cipher.unprotect(text); } });
  r.state.data = await r.save([r.reader(TOKEN)]);
  broken = true;   // e.g. the store file was copied from another Windows profile
  await assert.rejects(r.verify('reader'), (error) => { assertNoToken('error', TOKEN, error); return error.message === 'SECRETS_UNAVAILABLE'; });
  assert.equal(r.verification.calls.length, 0);
});

// ─── 5. Draft validation ──────────────────────────────────────────────────────
async function refused(r, body, code, reason, field) {
  const before = await readFile(r.path, 'utf8');
  await assert.rejects(r.endpoint.save({ action: 'save', digest: r.state.data.digest, ...body }),
    (error) => { assertNoToken('error', TOKEN, error); return error.message === code && (reason === undefined || error.reason === reason) && (field === undefined || error.field === field); },
    JSON.stringify(body));
  assert.equal(await readFile(r.path, 'utf8'), before, 'nothing written for ' + JSON.stringify(body));
}

test('draft: canonical HTTPS context paths are accepted; ambiguous paths and non-canonical addresses are refused', async (t) => {
  const r = await rig(t);
  for (const instance of ['http://jira-test.invalid', 'https://jira-test.invalid/', 'https://jira-test.invalid/jira/', 'https://jira-test.invalid/jira//app', 'https://jira-test.invalid/jira/../app', 'https://jira-test.invalid/jira/./app', 'https://jira-test.invalid/jira%2fapp', 'https://user@jira-test.invalid', 'https://user:pw@jira-test.invalid',
    'https://jira-test.invalid/jira?x=1', 'https://jira-test.invalid/jira#x', 'https://jira-test.invalid/jira?', 'https://jira-test.invalid/jira#', 'https://jira-test.invalid.', 'HTTPS://JIRA-TEST.INVALID', 'https://jira-test.invalid:443',
    'https://jira-test.invalid/%2e', 'https://jira test.invalid', 'https://', '', 'ftp://jira-test.invalid', 'https://jira-test.invalid\\evil', 'x'.repeat(2049), 42, null, 'https://..', 'https://.']) {
    await refused(r, { instance, projects: ['TEST'], accounts: [] }, 'INVALID_SETTINGS', 'INVALID_INSTANCE', 'instance');
  }
  r.state.data = await r.endpoint.save({ action: 'save', digest: r.state.data.digest, instance: 'https://jira-test.invalid:8443', projects: ['TEST'], accounts: [] });
  assert.equal(r.state.data.instance, 'https://jira-test.invalid:8443', 'an explicit non-default port is accepted');
  r.state.data = await r.endpoint.save({ action: 'save', digest: r.state.data.digest, instance: 'https://[::1]', projects: ['TEST'], accounts: [] });
  assert.equal(r.state.data.instance, 'https://[::1]');
  for (const instance of [INSTANCE + '/jira', INSTANCE + '/apps/Jira']) {
    r.state.data = await r.save([], { instance });
    assert.equal(r.state.data.instance, instance);
    assert.equal(parseDeploymentConfig(await readFile(r.path, 'utf8')).instance, instance);
  }
  assert.equal(r.verification.calls.length, 0, 'saving a context path does not probe Jira');
});

test('draft: lowercase, hyphenated, underscored, empty, duplicate, non-string and over-100 project lists are refused', async (t) => {
  const r = await rig(t);
  for (const projects of [['test'], ['TEST-1'], ['TEST_X'], [''], ['TEST', 'TEST'], ['TEST', 1], 'TEST', [], ['TEST', null], Array.from({ length: 101 }, (_, i) => 'P' + i),
    ['T'.repeat(33)], ['1TEST'], ['TEST '], ['DEMO', 'demo'], [null]]) {
    await refused(r, { instance: INSTANCE, projects, accounts: [] }, 'INVALID_SETTINGS', 'INVALID_PROJECTS', 'projects');
  }
  const max = Array.from({ length: 100 }, (_, i) => 'P' + i);
  r.state.data = await r.endpoint.save({ action: 'save', digest: r.state.data.digest, instance: INSTANCE, projects: max, accounts: [] });
  assert.equal(r.state.data.projects.length, 100);
});

test('draft: unknown account keys (including a legacy kind) and non-object accounts are INVALID_REQUEST; invalid enabled and UF name their field', async (t) => {
  const r = await rig(t);
  const base = { instance: INSTANCE, projects: ['TEST'] };
  for (const bad of [{ ...r.reader(), credentialRef: 'cred:x' }, { ...r.reader(), hasToken: true }, { ...r.reader(), verification: null }, { ...r.reader(), digest: 'x' },
    { ...r.reader(), instance: INSTANCE }, { ...r.reader(), enabled: true, extra: 1 }, { ...r.reader(), kind: 'read' }, { ...r.reader(), kind: 'worklog' },
    'reader', null, 7, [], true]) {
    await refused(r, { ...base, accounts: [bad] }, 'INVALID_REQUEST');
  }
  for (const [bad, reason, field] of [[{ ...r.reader(), enabled: 'true' }, 'INVALID_ENABLED', 'enabled'], [{ ...r.reader(), enabled: 1 }, 'INVALID_ENABLED', 'enabled'],
    [{ ...r.reader(), enabled: null }, 'INVALID_ENABLED', 'enabled'], [{ ...r.reader(), uf: '' }, 'INVALID_UF', 'uf'],
    [{ ...r.reader(), uf: 'a'.repeat(65) }, 'INVALID_UF', 'uf'], [{ ...r.reader(), uf: 'bad uf' }, 'INVALID_UF', 'uf'], [{ ...r.reader(), uf: 'bad/uf' }, 'INVALID_UF', 'uf'],
    [{ ...r.reader(), uf: 42 }, 'INVALID_UF', 'uf'], [{ ...r.reader(), uf: 'a\n' }, 'INVALID_UF', 'uf']]) {
    await refused(r, { ...base, accounts: [bad] }, 'INVALID_SETTINGS', reason, field);
  }
  await refused(r, { ...base, accounts: Array.from({ length: 101 }, (_, i) => ({ uf: 'u' + i, enabled: true, projects: ['TEST'] })) }, 'INVALID_SETTINGS', 'INVALID_ACCOUNTS', 'accounts');
  for (const accounts of ['none', null, 7, {}]) {
    const before = await readFile(r.path, 'utf8');
    await assert.rejects(r.endpoint.save({ action: 'save', digest: r.state.data.digest, instance: INSTANCE, projects: ['TEST'], accounts }), /INVALID_REQUEST|INVALID_SETTINGS/);
    assert.equal(await readFile(r.path, 'utf8'), before);
  }
  const max = Array.from({ length: 100 }, (_, i) => ({ uf: 'u' + i, enabled: true, projects: ['TEST'] }));
  r.state.data = await r.endpoint.save({ action: 'save', digest: r.state.data.digest, ...base, accounts: max });
  assert.equal(r.state.data.accounts.length, 100);
});

test('draft: duplicate UF differing by case is refused; the account model is uniform, so any number of enabled accounts is accepted', async (t) => {
  const r = await rig(t);
  const base = { instance: INSTANCE, projects: ['TEST'] };
  await refused(r, { ...base, accounts: [r.reader(), r.writer('Reader', 'x')] }, 'INVALID_SETTINGS', 'DUPLICATE_UF', 'uf');
  r.state.data = await r.save([r.reader('pw'), r.writer('reader2', 'pw2'), r.writer('writer3', 'pw3')]);
  assert.deepEqual(r.state.data.accounts.map((a) => [a.uf, a.enabled, a.hasToken]), [['reader', true, true], ['reader2', true, true], ['writer3', true, true]]);
  assert.ok(r.state.data.accounts.every((a) => !('kind' in a)), 'accounts carry no kind');
});


test('draft: an account project outside the scope or an empty/duplicate account project list is refused', async (t) => {
  const r = await rig(t);
  const base = { instance: INSTANCE, projects: ['TEST'] };
  for (const projects of [['OUT'], ['test'], [], ['TEST', 'TEST'], 'TEST']) {
    await refused(r, { ...base, accounts: [r.reader('x', { projects })] }, 'INVALID_SETTINGS', 'INVALID_PROJECTS', 'projects');
  }
});

test('draft: tokens with whitespace, control characters, wrong type, empty or over 1024 characters are refused; 1024 characters are accepted', async (t) => {
  const r = await rig(t);
  for (const token of ['a b', 'a\tb', 'a\nb', 'a\rb', 'a\u00A0b', 'a\u3000b', 'a\u2028b', 'a\u2029b', 'a\u0000b', 'a\u001Fb', 'a\u007Fb', 'a\u0085b', 'a\u009Fb', '', 42, null, true, {}, ['x'], 'x'.repeat(1025)]) {
    await refused(r, { instance: INSTANCE, projects: ['TEST'], accounts: [r.reader(token)] }, 'INVALID_SETTINGS', 'INVALID_TOKEN', 'token');
  }
  r.state.data = await r.save([r.reader('x'.repeat(1024))]);
  assert.equal((await r.store.getToken((await r.onDisk())[0][1])).length, 1024);
  r.state.data = await r.save([r.reader('a\u200Bb')]);
  assert.equal(r.state.data.accounts[0].hasToken, true);
});

test('draft: missing or extra top-level keys, a bad digest, a wrong action and prototype-pollution keys are INVALID_REQUEST', async (t) => {
  const r = await rig(t);
  const base = { instance: INSTANCE, projects: ['TEST'], accounts: [] };
  for (const body of ['save', 1, [], {}, { action: 'save', ...base }, { action: 'save', digest: 5, ...base },
    { action: 'save', digest: 'A'.repeat(64), ...base }, { action: 'save', digest: 'a'.repeat(63), ...base }, { action: 'save', digest: 'a'.repeat(64) + ' ', ...base },
    { action: 'enable', digest: r.state.data.digest, ...base }, { action: 'verify', digest: r.state.data.digest, ...base },
    { action: 'save', digest: r.state.data.digest, ...base, extra: 1 }, { action: 'save', digest: r.state.data.digest, ...base, path: 'x' },
    JSON.parse('{"action":"save","digest":"' + r.state.data.digest + '","instance":"' + INSTANCE + '","projects":["TEST"],"accounts":[],"__proto__":{"uf":"evil"}}')]) {
    const before = await readFile(r.path, 'utf8');
    await assert.rejects(r.endpoint.save(body), /INVALID_REQUEST/, JSON.stringify(body));
    assert.equal(await readFile(r.path, 'utf8'), before);
  }
});

test('verify body: extra keys, a bad UF and a wrong action are INVALID_REQUEST; an unknown UF is ACCOUNT_NOT_FOUND; a missing token is TOKEN_MISSING', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader()]);
  const digest = r.state.data.digest;
  for (const body of [{ action: 'verify', digest }, { action: 'verify', digest, uf: 'reader', token: TOKEN }, { action: 'verify', digest, uf: 'reader', projects: ['TEST'] },
    { action: 'verify', digest: 'x', uf: 'reader' }, { action: 'save', digest, uf: 'reader' }, { action: 'verify', digest, uf: 'bad uf' }, { action: 'verify', digest, uf: 42 },
    { action: 'verify', digest, uf: 'reader', instance: INSTANCE }, null, 'verify']) {
    await assert.rejects(r.endpoint.verify(body), (error) => { assertNoToken('error', TOKEN, error); return error.message === 'INVALID_REQUEST'; }, JSON.stringify(body));
  }
  await assert.rejects(r.verify('nobody'), /ACCOUNT_NOT_FOUND/);
  await assert.rejects(r.verify('READER'), /ACCOUNT_NOT_FOUND/, 'UF matching is exact');
  await assert.rejects(r.verify('reader'), (error) => error.message === 'TOKEN_MISSING' && error.reason === undefined && error.field === undefined);
  assert.equal(r.verification.calls.length, 0, 'no Jira call without a token');
});

// ─── 6. Verification ──────────────────────────────────────────────────────────
test('verify: a personal access token is tried as Bearer, every allowed project is probed, and the result never carries the token', async () => {
  const jira = fakeJira({ permissions: (id) => json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: id !== '1005' } } }) });
  const result = await runVerify(jira.transport, { projects: ['TEST', 'OTHER'] });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true, OTHER: false });
  assert.ok(Number.isSafeInteger(result.at));
  assertNoToken('result', TOKEN, result);
  assert.ok(jira.calls.every((c) => c.init.headers.Authorization === 'Bearer ' + TOKEN));
  assert.ok(jira.calls.every((c) => !c.url.includes(TOKEN) && !c.url.includes(Buffer.from(TOKEN).toString('base64'))));
  assertReadOnly(jira.calls);
  assert.equal(jira.calls[0].url, INSTANCE + '/rest/api/2/myself');
  assert.ok(jira.calls.some((c) => c.url.endsWith('/mypermissions?projectId=1004&permissions=BROWSE_PROJECTS')));
});

test('verify: Bearer is tried first and Basic only after an HTTP failure; a password never goes out as a Bearer token', async () => {
  const password = 'p@ss word';
  const direct = fakeJira();
  assert.equal((await runVerify(direct.transport, { token: password })).status, 'ok');
  assert.ok(direct.calls.length > 0 && direct.calls.every((c) => c.init.headers.Authorization === 'Basic ' + Buffer.from('uf1:' + password).toString('base64')));
  const fallback = fakeJira({ myself: (n, init) => init.headers.Authorization.startsWith('Bearer ') ? new Response('', { status: 401 }) : json(ME) });
  assert.equal((await runVerify(fallback.transport)).status, 'ok');
  assert.equal(fallback.calls[0].init.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(fallback.calls[1].init.headers.Authorization, 'Basic ' + Buffer.from('uf1:' + TOKEN).toString('base64'));
  assertReadOnly(fallback.calls);
});

test('verify: another identity or an inactive identity fails with IDENTITY_MISMATCH and no project is probed', async () => {
  for (const user of [{ ...ME, key: 'someone-else' }, { ...ME, active: false }, { ...ME, active: 'true' }, { ...ME, key: 'UF2' }]) {
    const jira = fakeJira({ myself: () => json(user) });
    const result = await runVerify(jira.transport, { token: 'p@ss word' });
    assert.equal(result.status, 'failed'); assert.equal(result.reason, 'IDENTITY_MISMATCH');
    assert.equal(jira.calls.length, 1, 'no project probe');
    assertReadOnly(jira.calls);
  }
  const folded = fakeJira({ myself: () => json({ ...ME, key: 'UF1' }) });
  assert.equal((await runVerify(folded.transport)).status, 'ok', 'Jira usernames match the UF ignoring case');
});

test('verify: an identity mismatch under Bearer does not hide a valid password (Basic fallback)', async () => {
  const jira = fakeJira({ myself: (n, init) => init.headers.Authorization.startsWith('Bearer ') ? json({ key: 'anonymous', active: true }) : json(ME) });
  assert.equal((await runVerify(jira.transport, { token: 'Secret-Pass-1' })).status, 'ok');
  assertReadOnly(jira.calls);
});

test('verify: both schemes rejected is AUTH_REJECTED after exactly two /myself calls', async () => {
  const jira = fakeJira({ myself: () => new Response('', { status: 401 }) });
  const result = await runVerify(jira.transport);
  assert.equal(result.status, 'failed'); assert.equal(result.reason, 'AUTH_REJECTED');
  assert.equal(jira.calls.length, 2);
  assertReadOnly(jira.calls);
});

test('verify: a transport failure, a redirect, an opaque redirect and a redirected response are UNREACHABLE', async () => {
  const outcomes = [
    fakeJira({ myself: () => { throw new Error('ECONNREFUSED'); } }),
    fakeJira({ myself: () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid/' } }) }),
    fakeJira({ myself: () => Object.defineProperty(new Response(null, { status: 302 }), 'type', { value: 'opaqueredirect' }) }),
    fakeJira({ myself: () => Object.defineProperty(json(ME), 'redirected', { value: true }) }),
    fakeJira({ myself: () => Object.defineProperty(json(ME), 'url', { value: 'https://evil.invalid/rest/api/2/myself' }) }),
    fakeJira({ myself: () => json(ME, 304) }),
    fakeJira({ myself: () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }) }),
    fakeJira({ myself: () => json('not an object') }),
  ];
  for (const jira of outcomes) {
    const result = await runVerify(jira.transport);
    assert.equal(result.status, 'failed'); assert.equal(result.reason, 'UNREACHABLE');
    assert.equal(jira.calls.length, 1, 'no fallback after an unreachable server');
    assertReadOnly(jira.calls);
  }
});

test('verify: HTTP 404 is NOT_JIRA; server errors are UNREACHABLE, with no automatic probing', async () => {
  for (const status of [500, 502, 503, 504, 404]) {
    const jira = fakeJira({ myself: () => new Response('', { status }) });
    const result = await runVerify(jira.transport);
    assert.equal(result.reason, status === 404 ? 'NOT_JIRA' : 'UNREACHABLE', 'HTTP ' + status);
    assert.equal(result.status, 'failed');
    assert.deepEqual(jira.calls.map(({ url }) => url), [INSTANCE + '/rest/api/2/myself']);
    assertReadOnly(jira.calls);
  }
});

test('verify: identity and project permission requests stay under the configured /jira context', async () => {
  const instance = INSTANCE + '/jira';
  const jira = fakeJira({}, instance);
  const result = await verifyAccount({ instance, uf: 'uf1', token: TOKEN, projects: ['TEST'], transport: jira.transport });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true });
  assert.deepEqual(jira.calls.map(({ url }) => url), [
    instance + '/rest/api/2/myself',
    instance + '/rest/api/2/myself', // scope() rechecks identity before probing the project
    instance + '/rest/api/2/project/TEST',
    instance + '/rest/api/2/mypermissions?projectId=1004&permissions=BROWSE_PROJECTS',
  ]);
});

test('verify: a project probe that fails for a non-permission reason is reported as unknown, not as "no permission"', async () => {
  const scenarios = {
    'transport error on /project': fakeJira({ project: () => { throw new Error('ECONNRESET'); } }),
    'HTTP 404 on /project (unknown project key)': fakeJira({ project: () => new Response('', { status: 404 }) }),
    'HTTP 500 on /mypermissions': fakeJira({ permissions: () => new Response('', { status: 500 }) }),
    'malformed /project body': fakeJira({ project: () => json({ key: 'TEST' }) }),
    'HTML login page instead of JSON': fakeJira({ project: () => new Response('<html/>', { status: 200, headers: { 'content-type': 'text/html' } }) }),
  };
  for (const [label, jira] of Object.entries(scenarios)) {
    const result = await runVerify(jira.transport);
    assert.ok(!(result.status === 'ok' && result.projects?.TEST === false), label + ' was reported as "verified, project inaccessible"');
    assertReadOnly(jira.calls);
  }
});

test('verify: every call is a read-only GET to an allowed endpoint, across schemes and outcomes', async () => {
  const jira = fakeJira({ project: () => new Response('', { status: 403 }), myself: (n, init) => init.headers.Authorization.startsWith('Bearer ') ? new Response('', { status: 401 }) : json(ME) });
  const first = await runVerify(jira.transport, { projects: ['TEST', 'OTHER'] });
  const second = await runVerify(jira.transport, { projects: ['TEST', 'OTHER'] });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.projects, { TEST: null, OTHER: null }, 'a probe that cannot run is unknown, not denied');
  assert.ok(second.at >= first.at);
  assertReadOnly(jira.calls);
  assert.ok(jira.calls.every((c) => !c.url.includes('/worklog') && !c.url.includes('/issue') && !c.init.headers['Content-Type']));
});

// ─── 7. UI (hand-rolled React harness over the real Host endpoint) ────────────
const clientSource = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
const TOOL_KEYS = ['jira_preview_worklogs', 'jira_commit', 'jira_receipt', 'jira_reconcile'];
function endpointBackend(r) {
  return {
    get: async () => { try { return { status: 200, body: await r.endpoint.snapshot() }; } catch (error) { return { status: STATUS[routeCode(error)] ?? 500, body: { error: routeCode(error) } }; } },
    post: async (body) => {
      try { return { status: 200, body: body?.action === 'verify' ? await r.endpoint.verify(body) : await r.endpoint.save(body) }; }
      catch (error) {
        const code = routeCode(error);
        return { status: STATUS[code] ?? 400, body: { error: code, ...(code === 'INVALID_SETTINGS' && error.reason ? { reason: error.reason, field: error.field } : {}) } };
      }
    },
  };
}
function boot(backend) {
  let bundle; const slots = new Map(); const toolviews = new Map(); const calls = [];
  let cursor = 0, effectCursor = 0; const state = []; const effectsRan = new Set();
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }]; },
    useEffect(fn) { const i = effectCursor++; if (!effectsRan.has(i)) { effectsRan.add(i); fn(); } },
  };
  const pending = new Set();
  const fetchMock = (url, init = {}) => {
    calls.push([url, init]);
    const request = (async () => {
      const reply = init.method === 'POST' ? await backend.post(JSON.parse(init.body)) : await backend.get();
      return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
    })();
    pending.add(request);
    request.then(() => pending.delete(request), () => pending.delete(request));
    return request;
  };
  async function settle() {
    // Drain save/reload/auto-verify chains before assertions or temp directory cleanup.
    for (let i = 0; i < 60; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!pending.size) return;
      await Promise.allSettled([...pending]);
    }
    assert.fail('UI requests did not settle');
  }
  runInNewContext(clientSource, { window: { __ModuleLoader__: { load(r) { bundle = r; } } }, fetch: fetchMock, URL });
  const client = bundle.factory((key) => { assert.equal(key, 'react'); return react; });
  client.apply({ slots: {
    inject(name, register) { const before = slots.size + toolviews.size; register(); assert.ok(slots.size + toolviews.size > before, name); },
    register(config, render) {
      if (config.name === 'tool.call.toolview') toolviews.set(config.key, { config, render });
      else slots.set(config.name, { config, render });
    },
  } });
  const expand = (tree) => Array.isArray(tree) ? tree.map(expand) : !tree || typeof tree !== 'object' ? tree
    : typeof tree.type === 'function' ? expand(tree.type(tree.props)) : { ...tree, children: expand(tree.children) };
  return { slots, toolviews, calls, state, settle,
    render(element) { cursor = 0; effectCursor = 0; return expand(element); },
    page() { return this.render(slots.get('main').render()); },
    view(key, value) { return this.render(toolviews.get(key).render(value)); } };
}
function nodes(tree, type) {
  if (Array.isArray(tree)) return tree.flatMap((node) => nodes(node, type));
  if (!tree || typeof tree !== 'object') return [];
  return [...(tree.type === type ? [tree] : []), ...nodes(tree.children, type)];
}
const text = (tree) => JSON.stringify(tree);
// Readable text only: string children, never props such as an input's value.
function words(tree) {
  if (Array.isArray(tree)) return tree.map(words).join('');
  if (!tree || typeof tree !== 'object') return typeof tree === 'string' ? tree : '';
  if (typeof tree.type === 'function') return words(tree.type(tree.props));
  return words(tree.children);
}
const button = (tree, label) => nodes(tree, 'button').filter((b) => words(b.children) === label || b.props?.['aria-label'] === label);
const field = (tree, label) => nodes(tree, 'input').find((i) => i.props['aria-label'] === label);
const rowOf = (tree, key) => nodes(tree, 'tr').find((tr) => tr.props?.['data-row'] === key);
const rowKeys = (tree) => nodes(tree, 'tr').filter((tr) => tr.props?.['data-row']).map((tr) => tr.props['data-row']);
const badges = (tree) => nodes(tree, 'span').filter((n) => n.props?.['data-tone']).map((n) => [n.children[0], n.props['data-tone']]);
const alertOf = (tree) => nodes(tree, 'p').find((p) => p.props?.role === 'alert')?.children?.[0];
const noticeOf = (tree) => nodes(tree, 'p').find((p) => p.props?.role === 'status' && p.props?.['data-tone'] !== undefined)?.children?.[0] ?? '';
const posts = (client) => client.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body));
async function openPage(r) { const client = boot(endpointBackend(r)); client.page(); await client.settle(); return client; }
async function click(client, label, index = 0) {
  const target = button(client.page(), label)[index];
  if (target && !target.props.disabled && typeof target.props.onClick === 'function') target.props.onClick();
  await client.settle(); return client.page();
}
// The flat account table is one <form> whose primary button is type=submit.
async function submit(client) {
  const form = nodes(client.page(), 'form')[0];
  assert.ok(form && typeof form.props.onSubmit === 'function', 'the account page is a form');
  form.props.onSubmit({ preventDefault() {} });
  await client.settle(); return client.page();
}
function type(client, label, value) {
  const input = field(client.page(), label);
  assert.ok(input, 'input ' + label + ' exists');
  input.props.onChange({ target: { value } });
  return client.page();
}
function toggle(client, label) {
  const box = field(client.page(), label);
  assert.ok(box, 'checkbox ' + label + ' exists');
  box.props.onChange();
  return client.page();
}
// Fill the last new-* row (keys are new-1, new-2, ... per boot): UF, allowed project, optional token.
function fillNewRow(client, { uf, token, project = 'TEST' }) {
  const rowKey = rowKeys(client.page()).filter((k) => k.startsWith('new-')).at(-1);
  assert.ok(rowKey, 'a new account row exists');
  type(client, '账号 ' + rowKey, uf);
  toggle(client, '允许项目 ' + rowKey + ' ' + project);
  if (token !== undefined) type(client, '令牌 ' + rowKey, token);
  return rowKey;
}

test('UI: registers the sidebar row, main page and four ledger toolviews; the page is a flat light-styled account table', async (t) => {
  const r = await rig(t);
  const client = await openPage(r);
  assert.deepEqual([...client.slots.keys()].sort(), ['main', 'sidebar.panellist']);
  const row = client.slots.get('sidebar.panellist').config;
  assert.equal(row.name, 'sidebar.panellist'); assert.equal(row.id, 'jira-assistant'); assert.equal(row.order, 20); assert.equal(row.label, 'Jira 助手');
  const main = client.slots.get('main').config;
  assert.equal(main.name, 'main'); assert.equal(main.key, 'jira-assistant');
  assert.deepEqual([...client.toolviews.keys()].sort(), [...TOOL_KEYS].sort());
  for (const entry of client.toolviews.values()) { assert.equal(entry.config.name, 'tool.call.toolview'); assert.equal(typeof entry.render, 'function'); }
  const page = client.page();
  const body = words(page);
  assert.ok(body.includes('Jira 助手'));
  assert.ok(body.includes('为同事快速维护jira任务和log，减轻维护台账工作。'), 'exact subtitle');
  assert.ok(!body.includes('高级') && nodes(page, 'details').length === 0, 'no advanced / config-path block');
  assert.ok(!text(page).includes(r.path), 'the config file path is not shown');
  assert.ok(!body.includes('只读查询') && !body.includes('代办写入'), 'no account kind labels');
  assert.deepEqual(rowKeys(page), [], 'the template has no accounts yet');
  assert.ok(body.includes('还没有账号'));
  const css = nodes(page, 'style')[0].children[0];
  assert.match(css, /\.ja\{color-scheme:light;color:#14171f/);
  assert.match(css, /\.ja-card\{[^}]*border:1px solid #e8ecf2;border-radius:12px/);
  assert.doesNotMatch(css, /currentColor\s*1px|1px\s+solid\s+currentColor/, 'no black wireframe borders');
});

test('UI: saved accounts render as one flat inline table; a dirty draft can still be verified', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('pw'), r.writer('writer', 'pw2')]);
  r.state.data = await r.verify('reader');
  const client = await openPage(r);
  let page = client.page();
  assert.deepEqual(nodes(page, 'th').map(words), ['账号（UF）', '令牌', '允许项目', '状态', '操作']);
  assert.deepEqual(rowKeys(page), ['row-reader', 'row-writer']);
  assert.equal(field(page, '账号 row-reader').props.disabled, true, 'an existing UF is not renamed inline');
  assert.equal(field(page, '账号 row-writer').props.value, 'writer');
  assert.equal(field(page, '令牌 row-writer').props.type, 'password');
  assert.equal(field(page, '令牌 row-writer').props.autoComplete, 'new-password');
  assert.equal(field(page, '令牌 row-writer').props.value, '', 'a saved token is never read back');
  assert.ok(words(rowOf(page, 'row-writer')).includes('已保存令牌，留空保留；只写不回显。'));
  assert.deepEqual(badges(page), [['已验证', 'good'], ['待验证', 'warn']]);
  assert.equal(button(rowOf(page, 'row-writer'), '验证')[0].props.disabled, false);
  // A draft touching the address can still be verified; the result is a transient
  // draft verdict and the saved verification stays untouched until save.
  page = type(client, 'Jira 地址', INSTANCE + '/jira');
  assert.equal(button(rowOf(page, 'row-writer'), '验证')[0].props.disabled, false, 'verify tests the draft while dirty');
  assert.ok(words(page).includes('有未保存的更改'));
  page = await click(client, '撤销');
  assert.equal(field(page, 'Jira 地址').props.value, INSTANCE);
  assert.equal(button(rowOf(page, 'row-writer'), '验证')[0].props.disabled, false);
  assert.equal(posts(client).length, 0, 'nothing was sent');
});

test('UI: adding an account inline sends the token once in the save body, never renders it, and auto-verifies the new account', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([]);   // scope TEST, no accounts
  const client = await openPage(r);
  const digestBefore = r.state.data.digest;
  let page = await click(client, '添加账号');
  assert.deepEqual(rowKeys(page), ['new-1']);
  fillNewRow(client, { uf: 'uf000001', token: TOKEN });
  page = client.page();
  const input = field(page, '令牌 new-1');
  assert.equal(input.props.value, TOKEN, 'the password input holds the typed value (masked by type=password)');
  assert.equal(text(page).split(TOKEN).length - 1, 1, 'only the password input carries the token; it is never rendered as text');
  assert.ok(!words(page).includes(TOKEN), 'the token is not readable text');
  assert.ok(words(rowOf(page, 'new-1')).includes('待保存'));
  page = await submit(client);
  const sent = posts(client);
  assert.deepEqual(sent[0], { action: 'save', digest: digestBefore, instance: INSTANCE, projects: ['TEST'],
    accounts: [{ uf: 'uf000001', enabled: true, projects: ['TEST'], token: TOKEN }] });
  assert.deepEqual(sent.map((p) => p.action), ['save', 'verify'], 'the unsaved token is verified right after saving');
  assert.equal(sent[1].uf, 'uf000001');
  assert.equal(sent[1].digest, (await r.endpoint.snapshot()).digest);
  assert.equal(sent.filter((p) => JSON.stringify(p).includes(TOKEN)).length, 1, 'the token is sent to the Host exactly once');
  assert.ok(!text(page).includes(TOKEN) && !JSON.stringify(client.state).includes(TOKEN), 'nothing retains the token after saving');
  assert.ok(!text(page).includes('cred:'), 'no credential reference in the page');
  assert.deepEqual(rowKeys(page), ['row-uf000001']);
  assert.deepEqual(badges(page), [['已验证', 'good']]);
  assert.ok(words(page).includes('已保存。'));
  assert.ok(words(page).includes('已验证身份'));
  const onDisk = await readFile(r.path, 'utf8');
  assert.match(onDisk, /"credentialRef":"cred:/); assert.doesNotMatch(onDisk, /"token"/);
  assertNoToken('config on disk', TOKEN, onDisk);
  await assertNoTokenOnDisk(r.dir, TOKEN);
});

test('UI: inline validation explains the HTTPS address, missing project, over-long token and spaces; nothing is sent for invalid input', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([]);   // scope TEST, no accounts
  const client = await openPage(r);
  let page = type(client, 'Jira 地址', 'http://jira-test.invalid');
  page = await submit(client);
  assert.ok(noticeOf(page).includes('请输入 Jira 的 HTTPS 基础地址，可带部署路径，例如 https://portal.corp.com/jira。'));
  assert.equal(posts(client).length, 0);
  await click(client, '撤销');
  await click(client, '添加账号');
  page = type(client, '账号 new-1', 'uf000001');
  page = await submit(client);
  assert.ok(noticeOf(page).includes('账号 uf000001 至少选择一个允许项目。'));
  assert.equal(posts(client).length, 0);
  page = toggle(client, '允许项目 new-1 TEST');
  page = type(client, '令牌 new-1', 'x'.repeat(1025));
  page = await submit(client);
  assert.ok(noticeOf(page).includes('令牌过长（最多 1024 个字符）。'));
  assert.ok(!noticeOf(page).includes('空格'), 'an over-long token is not reported as containing spaces');
  assert.equal(posts(client).length, 0);
  page = type(client, '令牌 new-1', 'has space');
  page = await submit(client);
  assert.ok(noticeOf(page).includes('令牌或密码不能包含空格。'));
  assert.equal(posts(client).length, 0);
});

test('UI: deleting an account needs an inline confirmation, nothing is sent before it, and saving removes its secret', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('pw'), r.writer('writer', 'pw2')]);
  r.state.data = await r.verify('reader'); r.state.data = await r.verify('writer');
  const client = await openPage(r);
  await click(client, '删除', 0);
  let page = client.page();
  assert.equal(button(page, '确认删除').length, 1);
  assert.equal(button(page, '取消').length, 1);
  assert.equal(posts(client).length, 0, 'nothing is sent before confirming');
  page = await click(client, '取消');
  assert.equal(button(page, '确认删除').length, 0);
  page = await click(client, '删除', 0);
  page = await click(client, '确认删除');
  assert.deepEqual(rowKeys(page), ['row-writer'], 'the row is only removed from the draft');
  assert.ok(words(page).includes('已移除账号 reader'));
  assert.equal(posts(client).length, 0, 'still nothing sent');
  page = await submit(client);
  const saves = posts(client).filter((p) => p.action === 'save');
  assert.deepEqual(saves.map((p) => p.accounts.map((a) => a.uf)), [['writer']]);
  assert.ok(saves.every((p) => p.accounts.every((a) => !('token' in a))), 'no token is sent for a delete');
  assert.equal(posts(client).filter((p) => p.action === 'verify').length, 0, 'a kept verification is not re-probed');
  assert.deepEqual(rowKeys(page), ['row-writer']);
  assert.equal((await r.endpoint.snapshot()).accounts.length, 1);
  assert.equal(Object.keys((await storeState(r.secretsPath)).secrets).length, 1, 'the removed account loses its secret');
});

test('UI: a stale save reloads the newer configuration and discards the draft instead of replaying it', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([]);   // scope TEST, no accounts
  const client = await openPage(r);
  await click(client, '添加账号');
  fillNewRow(client, { uf: 'uf000001', token: TOKEN });
  const staleDigest = r.state.data.digest;
  r.state.data = await r.save([r.writer('someone', 'pw')]);   // another edit lands while the page is open
  let page = await submit(client);
  assert.deepEqual(posts(client).map((p) => p.action), ['save'], 'the stale draft is not re-sent');
  assert.ok(noticeOf(page).includes('配置已在别处更新'));
  assert.deepEqual(rowKeys(page), ['row-someone'], 'the page reloaded the newer configuration');
  assert.ok(!text(page).includes(TOKEN) && !JSON.stringify(client.state).includes(TOKEN), 'the stale token draft is discarded');
  // A fresh edit after the reload uses the new digest and succeeds.
  await click(client, '添加账号');
  assert.deepEqual(rowKeys(client.page()), ['row-someone', 'new-2']);
  fillNewRow(client, { uf: 'uf000002', token: TOKEN2 });
  page = await submit(client);
  const saves = posts(client).filter((p) => p.action === 'save');
  assert.deepEqual(saves.map((p) => p.digest), [staleDigest, r.state.data.digest]);
  assert.ok(posts(client).some((p) => p.action === 'verify' && p.uf === 'uf000002'));
  assert.ok(!text(page).includes(TOKEN2) && !JSON.stringify(client.state).includes(TOKEN2));
  assert.deepEqual(rowKeys(page).sort(), ['row-someone', 'row-uf000002']);
  assert.ok(words(page).includes('已保存。'));
});

test('UI: a failed verification shows the reason beside the account and keeps the verify action available', async (t) => {
  let outcome = { status: 'failed', at: AT, reason: 'IDENTITY_MISMATCH' };
  const r = await rig(t, { verify: () => outcome });
  r.state.data = await r.save([r.reader('pw')]);
  const client = await openPage(r);
  let page = await click(client, '验证');
  assert.deepEqual(badges(page), [['验证失败', 'bad']]);
  assert.ok(words(rowOf(page, 'row-reader')).includes('验证未通过：Jira 返回的账号与配置的 UF 不一致，或该账号未启用。请确认 UF 就是 Jira 用户名（不区分大小写）。'));
  assert.equal(button(page, '验证')[0].props.disabled, false, 'verify stays available after a failure');
  outcome = { status: 'ok', at: AT, projects: { TEST: true } };
  page = await click(client, '验证');
  assert.deepEqual(badges(page), [['已验证', 'good']]);
  assert.ok(words(page).includes('已验证身份'));
  assert.ok(words(page).includes('TEST ✓'));
  assert.deepEqual(posts(client).map((p) => p.action), ['verify', 'verify']);
});

test('UI: a corrupt secret store is shown as a store problem (not a missing gateway) and verification is not offered', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('pw')]);
  await writeFile(r.secretsPath, 'not json');
  const client = await openPage(r);
  const page = client.page();
  const body = words(page);
  assert.ok(!body.includes('未连接配置服务'), 'the service is reachable; the store is the problem');
  const alert = alertOf(page) ?? '';
  assert.ok(alert.includes('STORE_CORRUPT') && alert.includes('令牌存储无法读取'), 'the operator is told what is wrong: ' + alert);
  assert.equal(button(page, '验证')[0].props.disabled, true, 'hasToken is unknown while the store is unreadable');
  assert.deepEqual(badges(page), [['未设置令牌', 'warn']]);
});

test('UI: no Jira write is offered anywhere on the page; the rules tab is read-only and keeps the draft', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader('pw')]);
  const client = await openPage(r);
  const labels = (tree) => nodes(tree, 'button').map((b) => words(b.children)).filter(Boolean);
  for (const label of labels(client.page())) assert.doesNotMatch(label, /提交|执行|批准|补记|只读查询|代办写入|保存并验证/, 'write-like or legacy control: ' + label);
  type(client, 'Jira 地址', 'https://jira-new.invalid');
  let page = await click(client, '规则说明');
  const rulesCard = nodes(page, 'section').find((s) => String(s.props?.className).includes('ja-rules'));
  assert.ok(rulesCard, 'the rules tab shows a rule card');
  assert.ok(words(rulesCard).includes('查询不写入') && words(rulesCard).includes('补记和调整都需要你确认完整台账'));
  assert.ok(words(rulesCard).includes('只读'));
  for (const label of labels(page)) assert.doesNotMatch(label, /提交|执行|批准|补记|只读查询|代办写入/);
  assert.equal(button(page, '规则说明')[0].props['aria-pressed'], true);
  assert.equal(button(page, '账号配置')[0].props['aria-pressed'], false);
  page = await click(client, '账号配置');
  assert.equal(field(page, 'Jira 地址').props.value, 'https://jira-new.invalid', 'the unsaved draft survived the tab switch');
  assert.equal(posts(client).length, 0);
});

test('UI: the ledger toolview renders a real batch and refuses synthetic or malformed payloads', async (t) => {
  const client = await openPage(await rig(t));
  const batch = {
    synthetic: false, batchId: '11111111-1111-4111-8111-111111111111', digest: 'c'.repeat(64), status: 'completed', outcome: 'completed',
    instance: INSTANCE, zone: 'Asia/Shanghai', createdAt: AT, expiresAt: AT + 600000, updatedAt: AT + 1000,
    warnings: ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE'], approval: { outcome: 'allowed-once', at: AT },
    rows: [
      { n: 1, op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-11-23', start_time: '20:00', seconds: 3600, comment: '排查', state: 'verified', createdId: '9001' },
      { n: 2, op: 'adjust', uf: 'uf2', issue: 'TEST-2', day: '2026-11-23', start_time: '20:00', seconds: 1800,
        before: { id: '8001', start_time: '20:00', seconds: 3600 }, worklogId: '8001', comment: '评审',
        state: 'unknown', reason: 'WRITE_OUTCOME_UNKNOWN', createdId: '9002' },
    ],
  };
  const view = (props) => client.view('jira_preview_worklogs', props);
  assert.ok(words(view({ phase: 'streaming', block: null })).includes('正在准备 Jira 工时台账…'));
  const rendered = view({ phase: 'result', block: { content: [{ type: 'text', text: JSON.stringify(batch) }] } });
  const body = words(rendered);
  for (const expected of ['Jira 工时台账', '已完成', '业务时区：Asia/Shanghai；共 2 行', '新增', '调整', 'TEST-1', 'TEST-2',
    '3600 秒', '3600 秒 → 1800 秒', '20:00 → 20:00', '已核实', '待核实', 'WRITE_OUTCOME_UNKNOWN · #9002', '已允许一次',
    '每日 8 小时合计仅覆盖本批次涉及的工单', '仅子任务校验负责人必须是本账号']) {
    assert.ok(body.includes(expected), 'ledger shows ' + expected);
  }
  // Anything not produced by the real service is refused: a synthetic payload, a bad row, non-JSON and a tool error.
  for (const block of [
    { content: [{ type: 'text', text: JSON.stringify({ ...batch, synthetic: true }) }] },
    { content: [{ type: 'text', text: JSON.stringify({ ...batch, rows: [{ ...batch.rows[0], seconds: -1 }] }) }] },
    { content: [{ type: 'text', text: 'not json' }] },
  ]) {
    assert.ok(words(view({ phase: 'result', block })).includes('返回结果不符合台账格式，未渲染。'));
  }
  assert.ok(words(view({ phase: 'result', block: { isError: true, content: [] } })).includes('Jira 台账工具未能完成。'));
});
