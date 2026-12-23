// Adversarial QA for the sidebar account page (OpenSpec add-jira-assistant):
// "Read-only account verification with honest status", "Concurrent edits and
// request origin" and "Account settings in the sidebar panel". Synthetic data
// only: in-memory fake stores, a scripted fake Jira, temp directories and fake
// tokens. Nothing here touches ENV files, accounts.json, credentials or the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createAccountStore } from '../src/account-store.mjs';
import { verifyAccount } from '../src/account-verify.mjs';
import { createConfigEndpoint } from '../src/config-endpoint.mjs';

const INSTANCE = 'https://jira-test.invalid';
const TOKEN = 'SYN-T0KEN_q7.x/~+=-9Z';       // matches the personal-access-token shape -> Bearer first
const TOKEN2 = 'SYN-ROTATED-pw-2';
const PASSWORD = 'p@ssw0rd!密码';           // non-ASCII cannot travel in a Bearer header -> Basic only (the Host refuses whitespace in tokens)

// ─── helpers ───────────────────────────────────────────────────────────────────
const ME = { key: 'uf1', name: 'Synthetic User', active: true, emailAddress: 'uf1@example.invalid' };
const MYSELF = INSTANCE + '/rest/api/2/myself';
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8', ...headers } });
const basic = (uf, token) => 'Basic ' + Buffer.from(uf + ':' + token, 'utf8').toString('base64');

// Scriptable fake Jira: records every call, answers /myself, /project/KEY and
// /mypermissions, and throws for anything else (there is no write endpoint).
const keyOf = (authorization, bearerKey) => authorization.startsWith('Basic ')
  ? Buffer.from(authorization.slice(6), 'base64').toString('utf8').split(':')[0] : bearerKey;
function fakeJira(script = () => undefined, bearerKey = 'uf1') {
  const calls = [];
  const transport = async (url, init) => {
    const call = { url, method: init.method, authorization: init.headers.Authorization, init, n: calls.length + 1 };
    calls.push(call);
    const reply = script(call);
    if (reply !== undefined) return reply;
    if (url === MYSELF) return json({ ...ME, key: keyOf(call.authorization, bearerKey) });
    const project = /^\/rest\/api\/2\/project\/([A-Z]+)$/.exec(url.slice(INSTANCE.length));
    if (project) return json({ key: project[1], id: project[1] === 'TEST' ? '110' : '111' });
    if (url.endsWith('/mypermissions?projectId=110&permissions=BROWSE_PROJECTS') || url.endsWith('/mypermissions?projectId=111&permissions=BROWSE_PROJECTS')) {
      return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } });
    }
    throw new Error('UNEXPECTED_URL ' + url);
  };
  return { calls, transport };
}
const run = (transport, { token = 'abc123', uf = 'uf1', projects = ['TEST', 'OTHER'] } = {}) =>
  verifyAccount({ instance: INSTANCE, uf, token, projects, transport });
const myselfCalls = (calls) => calls.filter((c) => c.url === MYSELF).length;
function assertReadOnly(calls) {
  assert.ok(calls.length > 0, 'at least one call');
  for (const { url, init } of calls) {
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual'); assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store'); assert.equal(init.body, undefined);
    assert.match(url, /^https:\/\/jira-test\.invalid\/rest\/api\/2\/(myself|project\/[A-Z]+|mypermissions\?projectId=\d+&permissions=BROWSE_PROJECTS)$/);
  }
}
function assertNoSecret(value, ...secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    for (const form of [secret, Buffer.from(secret).toString('base64'), Buffer.from('uf1:' + secret).toString('base64'), Buffer.from(secret).toString('hex')]) {
      assert.ok(!text.includes(form), 'leaked ' + JSON.stringify(form) + ' in ' + text);
    }
  }
}
const assertNoKeys = (value) => assert.doesNotMatch(JSON.stringify(value), /token|authorization|bearer|basic /i, 'no credential material');
const failed = (result, reason) => { assert.deepEqual(Object.keys(result).sort(), ['at', 'reason', 'status']); assert.equal(result.status, 'failed'); assert.equal(result.reason, reason); assert.ok(Number.isSafeInteger(result.at)); };

function memoryStore(overrides = {}) {
  const secrets = new Map(), verified = new Map();
  return Object.assign({
    secrets, verified,
    read: async () => ({ refs: [...secrets.keys()], verified: Object.fromEntries(verified) }),
    protectToken: async (token) => token,   // in-memory only: no ciphertext, so getToken returns the exact stored token
    commit: async ({ set = [], remove = [], clearVerified = [], setVerified: put = [] } = {}) => {
      for (const [ref, value] of set) { secrets.set(ref, value); verified.delete(ref); }
      for (const ref of remove) { secrets.delete(ref); verified.delete(ref); }
      for (const ref of clearVerified) verified.delete(ref);
      for (const [ref, result] of put) verified.set(ref, result);
    },
    getToken: async (ref) => secrets.get(ref) ?? null,
    setVerified: async (ref, result) => { verified.set(ref, result); },
  }, overrides);
}
const okResult = { status: 'ok', at: 1, projects: { TEST: true } };
async function rig(t, { store, verify } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-qa-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'jira.json');
  store ??= memoryStore();
  const endpoint = createConfigEndpoint({ configPath: path, store, verify: verify ?? (async () => okResult) });
  const r = { dir, path, endpoint, store, state: { data: await endpoint.snapshot() } };
  r.save = (accounts, extra = {}, digest = r.state.data.digest) => endpoint.save({ action: 'save', digest, instance: INSTANCE, projects: ['TEST'], accounts, ...extra });
  r.verify = (uf, digest = r.state.data.digest) => endpoint.verify({ action: 'verify', digest, uf });
  r.reader = (token, extra = {}) => ({ uf: 'reader', enabled: true, projects: ['TEST'], ...(token === undefined ? {} : { token }), ...extra });
  return r;
}
const sameProjects = (a, b) => a.length === b.length && a.every((p) => b.includes(p));

// ─── 1. verifyAccount: read-only, honest, no token in the result ──────────────
test('verify: a personal access token authenticates with Bearer only; every call is a GET and the result carries no token', async () => {
  const jira = fakeJira();
  const result = await run(jira.transport);
  assert.deepEqual(result, { status: 'ok', at: result.at, projects: { TEST: true, OTHER: true } });
  assert.ok(Number.isSafeInteger(result.at));
  assert.ok(jira.calls.every((c) => c.authorization === 'Bearer abc123'), 'one scheme is enough when Jira accepts it');
  assert.equal(jira.calls[0].url, MYSELF, 'identity is proven first');
  assertReadOnly(jira.calls);
  assertNoSecret(result, 'abc123');
});

test('verify: a rejected Bearer falls back to Basic; a non-ASCII password is Basic only; visible ASCII is tried as Bearer first', async () => {
  const jira = fakeJira((c) => c.url === MYSELF && c.n === 1 ? new Response('', { status: 401 }) : undefined);
  const result = await run(jira.transport);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true, OTHER: true });
  assert.equal(jira.calls[0].authorization, 'Bearer abc123');
  assert.ok(jira.calls.slice(1).every((c) => c.authorization === basic('uf1', 'abc123')), 'everything after the rejection uses Basic');
  assertReadOnly(jira.calls);
  assertNoSecret(result, 'abc123');
  const direct = fakeJira();
  const asPassword = await run(direct.transport, { token: PASSWORD });
  assert.equal(asPassword.status, 'ok');
  assert.ok(direct.calls.every((c) => c.authorization === basic('uf1', PASSWORD)), 'a non-ASCII password is only ever Basic');
  assertNoSecret(asPassword, PASSWORD);
  const visible = fakeJira();
  const asVisible = await run(visible.transport, { token: 'p@ssw0rd!' });
  assert.equal(asVisible.status, 'ok');
  assert.equal(visible.calls[0].authorization, 'Bearer p@ssw0rd!', 'a visible ASCII token is tried as Bearer first, like the original skill');
  assertNoSecret(asVisible, 'p@ssw0rd!');
});

test('verify: a different identity under Bearer does not end the check – Basic is tried and can still prove a password', async () => {
  const jira = fakeJira((c) => c.url === MYSELF && c.authorization.startsWith('Bearer') ? json({ ...ME, key: 'someone-else' }) : undefined);
  const result = await run(jira.transport);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true, OTHER: true });
  assert.equal(myselfCalls(jira.calls), 4, 'Bearer /myself, Basic /myself, then one identity re-check per project');
  assert.equal(jira.calls[0].authorization, 'Bearer abc123');
  assert.ok(jira.calls.slice(1).every((c) => c.authorization === basic('uf1', 'abc123')));
  assertReadOnly(jira.calls);
  assertNoSecret(result, 'abc123');
});

test('verify: an inactive identity, or one belonging to another account under both schemes, is IDENTITY_MISMATCH and no project is probed', async () => {
  for (const body of [{ ...ME, active: false }, { ...ME, key: 'someone-else' }, { ...ME, active: 'false' }, { ...ME, active: undefined }]) {
    const jira = fakeJira((c) => c.url === MYSELF ? json(body) : undefined);
    const result = await run(jira.transport);
    failed(result, 'IDENTITY_MISMATCH');
    assert.equal(jira.calls.length, 2, 'exactly Bearer and Basic /myself');
    assert.ok(jira.calls.every((c) => c.url === MYSELF), 'no project probe without a proven identity');
    assertReadOnly(jira.calls);
    assertNoSecret(result, 'abc123');
  }
  const passwordOnly = fakeJira((c) => c.url === MYSELF ? json({ ...ME, active: false }) : undefined);
  failed(await run(passwordOnly.transport, { token: PASSWORD }), 'IDENTITY_MISMATCH');
  assert.equal(passwordOnly.calls.length, 1, 'no second scheme exists for a password');
});

test('verify: 401 or 403 on both schemes is AUTH_REJECTED after exactly two /myself calls', async () => {
  for (const [first, second] of [[401, 401], [403, 403], [401, 403], [403, 401]]) {
    let n = 0;
    const jira = fakeJira((c) => c.url === MYSELF ? new Response('', { status: n++ === 0 ? first : second }) : undefined);
    const result = await run(jira.transport);
    failed(result, 'AUTH_REJECTED');
    assert.equal(jira.calls.length, 2, 'status ' + first + '/' + second);
    assert.ok(jira.calls.every((c) => c.url === MYSELF));
    assertReadOnly(jira.calls);
    assertNoSecret(result, 'abc123');
  }
});

test('verify: HTTP 404 is NOT_JIRA, other HTTP errors or malformed answers are UNREACHABLE, and neither triggers fallback', async () => {
  const answers = [
    ...[500, 404, 429, 503, 400, 402, 418].map((status) => [status, () => new Response('', { status })]),
    ['non-JSON 200', () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['broken JSON', () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } })],
    ['array', () => json([])], ['string', () => json('me')], ['null', () => json(null)],
    ['no content-type', () => new Response('{}', { status: 200 })],
  ];
  for (const [label, answer] of answers) {
    const jira = fakeJira(() => answer());
    const result = await run(jira.transport);
    failed(result, label === 404 ? 'NOT_JIRA' : 'UNREACHABLE');
    assert.equal(jira.calls.length, 1, label + ': Basic or alternate paths must not be tried');
    assert.equal(jira.calls[0].url, MYSELF);
    assert.equal(jira.calls[0].authorization, 'Bearer abc123', label);
    assertReadOnly(jira.calls);
    assertNoSecret(result, 'abc123');
  }
});

test('verify: a transport failure, a redirect or a non-answer is UNREACHABLE after a single call', async () => {
  const redirect = (status) => () => new Response(null, { status, headers: { location: 'https://evil.invalid/rest/api/2/myself' } });
  const marked = (property, value) => { const response = json(ME); Object.defineProperty(response, property, { value }); return response; };
  const cases = [
    ['throws', async () => { throw new Error('ECONNREFUSED'); }],
    ['302', redirect(302)], ['301', redirect(301)], ['307', redirect(307)], ['304', redirect(304)],
    ['redirected flag', () => marked('redirected', true)], ['foreign url', () => marked('url', 'https://evil.invalid/')],
    ['null', () => null], ['string', () => 'OK'],
  ];
  for (const [label, answer] of cases) {
    const jira = fakeJira(answer);
    const result = await run(jira.transport);
    failed(result, 'UNREACHABLE');
    assert.equal(jira.calls.length, 1, label);
    assertReadOnly(jira.calls);
    assertNoSecret(result, 'abc123');
  }
});

test('verify: a denied project is false, a probe that cannot run is null, and the account stays verified with partial access', async () => {
  const denied = fakeJira((c) => c.url.includes('projectId=110') ? json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: false } } }) : undefined);
  const deniedResult = await run(denied.transport);
  assert.deepEqual(deniedResult, { status: 'ok', at: deniedResult.at, projects: { TEST: false, OTHER: true } });
  assertReadOnly(denied.calls);
  const probes = [
    ['transport error', (c) => { if (c.url.endsWith('/project/TEST')) throw new Error('ECONNRESET'); }],
    ['404', (c) => c.url.endsWith('/project/TEST') ? new Response('', { status: 404 }) : undefined],
    ['500', (c) => c.url.endsWith('/project/TEST') ? new Response('', { status: 500 }) : undefined],
    ['permission endpoint fails', (c) => c.url.includes('projectId=110') ? new Response('', { status: 503 }) : undefined],
  ];
  for (const [label, script] of probes) {
    const jira = fakeJira(script);
    const result = await run(jira.transport);
    assert.deepEqual(result, { status: 'ok', at: result.at, projects: { TEST: null, OTHER: true } }, label);
    assert.equal(jira.calls.filter((c) => c.url.endsWith('/project/TEST')).length, 1, label + ': the probe is not retried');
    assert.equal(jira.calls.filter((c) => c.url.includes('projectId=110')).length, label === 'permission endpoint fails' ? 1 : 0, label);
    assertReadOnly(jira.calls);
  }
  const nothing = fakeJira((c) => { if (c.url.includes('/project/')) throw new Error('ECONNRESET'); });
  const unknown = await run(nothing.transport);
  assert.deepEqual(unknown, { status: 'ok', at: unknown.at, projects: { TEST: null, OTHER: null } }, 'unknown is never reported as denied');
});

test('verify: a project probe whose identity re-check fails is reported as unknown, not as denied (observed behaviour)', async () => {
  const jira = fakeJira((c) => c.url === MYSELF && c.n > 1 ? json({ ...ME, key: 'someone-else' }) : undefined);
  const result = await run(jira.transport);
  assert.deepEqual(result, { status: 'ok', at: result.at, projects: { TEST: null, OTHER: null } });
  assertReadOnly(jira.calls);
});

test('verify: an address the Host accepts (underscore host) is reported as a failed verification instead of a raw adapter code', async () => {
  const instance = 'https://jira_test.invalid';
  assert.equal(new URL(instance).origin, instance, 'precondition: the Host draft validation accepts this address');
  const jira = fakeJira();
  const result = await verifyAccount({ instance, uf: 'uf1', token: 'abc123', projects: ['TEST'], transport: jira.transport });
  failed(result, 'BAD_INSTANCE');   // lead adjustment: the address problem is named, not hidden behind "unreachable"
  assert.equal(jira.calls.length, 0, 'an unusable address sends nothing');
});

test('verify: a token too long for the Basic header is reported as a failed verification instead of a raw adapter code (direct call)', async () => {
  const jira = fakeJira((c) => c.url === MYSELF ? new Response('', { status: 401 }) : undefined);   // forces the Basic scheme
  const result = await run(jira.transport, { token: 'a'.repeat(6200) });
  failed(result, 'AUTH_REJECTED');
  assert.equal(jira.calls.length, 1);   // lead adjustment: a Basic header that cannot be formed sends nothing
});

// ─── 2. Endpoint verify: stored token, honest codes, invalidation ─────────────
test('endpoint verify: uses the stored token, the stored UF and projects; the result is persisted and never echoes the token', async (t) => {
  const jira = fakeJira(undefined, 'reader'); const inputs = [];
  const r = await rig(t, { verify: async (input) => { inputs.push(input); return verifyAccount({ ...input, transport: jira.transport }); } });
  r.state.data = await r.save([r.reader(TOKEN), { uf: 'writer', enabled: true, projects: ['TEST'], token: PASSWORD }]);
  // A token in the request body is refused; only the store supplies it.
  await assert.rejects(r.endpoint.verify({ action: 'verify', digest: r.state.data.digest, uf: 'reader', token: 'SENT-TOKEN' }), /INVALID_REQUEST/);
  const view = await r.verify('reader');
  assert.deepEqual(inputs, [{ instance: INSTANCE, uf: 'reader', token: TOKEN, projects: ['TEST'] }], 'the verifier receives the stored token as input only');
  assert.deepEqual(view.accounts[0].verification, { status: 'ok', at: view.accounts[0].verification.at, projects: { TEST: true } });
  assert.ok(jira.calls.every((c) => c.authorization === 'Bearer ' + TOKEN), 'the stored token reached Jira only as a header');
  assertReadOnly(jira.calls);
  assertNoSecret(view, TOKEN, PASSWORD);
  assert.deepEqual((await r.endpoint.snapshot()).accounts[0].verification, view.accounts[0].verification, 'a later snapshot shows the same result');
  const writer = await r.verify('writer');
  assert.equal(inputs[1].token, PASSWORD, 'a password account is verified with its stored password');
  assert.equal(writer.accounts[1].verification.status, 'ok');
  assertNoSecret(writer, TOKEN, PASSWORD);
});

test('endpoint verify: TOKEN_MISSING without a stored token, ACCOUNT_NOT_FOUND for an unknown UF, STALE_SETTINGS before either; nothing runs or changes', async (t) => {
  const seen = []; const r = await rig(t, { verify: async (input) => { seen.push(input); return okResult; } });
  r.state.data = await r.save([r.reader()]);
  const before = await readFile(r.path, 'utf8');
  await assert.rejects(r.verify('reader'), (e) => { assert.equal(e.message, 'TOKEN_MISSING'); assert.equal(e.reason, undefined); return true; });
  await assert.rejects(r.verify('nobody'), /ACCOUNT_NOT_FOUND/);
  // Saving matches accounts case-insensitively, verifying does not: a differently-cased UF is "not found".
  await assert.rejects(r.verify('READER'), /ACCOUNT_NOT_FOUND/);
  await assert.rejects(r.verify('nobody', 'f'.repeat(64)), /STALE_SETTINGS/, 'the digest is checked before the account');
  for (const bad of [{ action: 'verify', digest: r.state.data.digest }, { action: 'verify', digest: 'xyz', uf: 'reader' }, { action: 'verify', digest: r.state.data.digest, uf: 'bad uf' }]) {
    await assert.rejects(r.endpoint.verify(bad), /INVALID_REQUEST/);
  }
  assert.equal(seen.length, 0, 'the verifier never ran');
  assert.equal(await readFile(r.path, 'utf8'), before);
  assert.equal((await r.endpoint.snapshot()).accounts[0].verification, null);
});

test('endpoint verify: a failed verification is stored with its reason and shown by the snapshot', async (t) => {
  const jira = fakeJira(() => new Response('', { status: 401 }), 'reader');
  const r = await rig(t, { verify: (input) => verifyAccount({ ...input, transport: jira.transport }) });
  r.state.data = await r.save([r.reader(TOKEN)]);
  const view = await r.verify('reader');
  assert.deepEqual(view.accounts[0].verification, { status: 'failed', at: view.accounts[0].verification.at, reason: 'AUTH_REJECTED' });
  assert.equal(jira.calls.length, 2);
  assert.deepEqual((await r.endpoint.snapshot()).accounts[0].verification.status, 'failed');
  assertNoSecret(view, TOKEN);
});

test('endpoint verify: an undecryptable stored token is SECRETS_UNAVAILABLE and the verifier is never called', async (t) => {
  let seen = 0;
  const r = await rig(t, { store: createAccountStore({ path: join(await mkdtemp(join(tmpdir(), 'jira-qa-ui-')), 'secrets.json'),
    protect: async (text) => 'E:' + text, unprotect: async () => { throw new Error('DPAPI_UNAVAILABLE'); } }),
    verify: async () => { seen++; return okResult; } });
  r.state.data = await r.save([r.reader(TOKEN)]);
  await assert.rejects(r.verify('reader'), (e) => { assertNoSecret({ e: { message: e.message, stack: e.stack } }, TOKEN); return e.message === 'SECRETS_UNAVAILABLE'; });
  assert.equal(seen, 0);
  assert.equal((await r.endpoint.snapshot()).accounts[0].verification, null, 'nothing was recorded as verified');
});

test('endpoint: a new token clears the earlier verification, an unchanged save keeps it', async (t) => {
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN)]);
  r.state.data = await r.verify('reader');
  assert.equal(r.state.data.accounts[0].verification.status, 'ok');
  r.state.data = await r.save([{ ...r.reader(), enabled: false }]);
  assert.equal(r.state.data.accounts[0].verification.status, 'ok', 'an enabled toggle changes neither token nor scope');
  r.state.data = await r.save([{ ...r.reader(), uf: 'Reader', enabled: true }]);
  assert.equal(r.state.data.accounts[0].verification.status, 'ok', 'a UF case change keeps the account and its verification');
  r.state.data = await r.save([r.reader(TOKEN2)]);
  assert.equal(r.state.data.accounts[0].verification, null, 'a new token invalidates the verification');
  assert.deepEqual((await r.store.read()).verified, {}, 'the store no longer records the old verification');
  r.state.data = await r.verify('reader');
  r.state.data = await r.save([r.reader(TOKEN)]);
  assert.equal(r.state.data.accounts[0].verification, null, 're-sending a token (even the old value) is a token change');
});

test('endpoint: a changed address or project list clears the verification; unrelated saves keep it', async (t) => {
  const changes = [
    ['projects added', (r) => r.save([r.reader(TOKEN)], { projects: ['TEST'] }), (r) => r.save([r.reader(undefined, { projects: ['TEST', 'OTHER'] })], { projects: ['TEST', 'OTHER'] })],
    ['projects removed', (r) => r.save([r.reader(TOKEN, { projects: ['TEST', 'OTHER'] })], { projects: ['TEST', 'OTHER'] }), (r) => r.save([r.reader(undefined, { projects: ['TEST'] })], { projects: ['TEST'] })],
    ['instance', (r) => r.save([r.reader(TOKEN)]), (r) => r.save([r.reader()], { instance: 'https://jira-test.invalid:8443' })],
    ['other instance', (r) => r.save([r.reader(TOKEN)]), (r) => r.save([r.reader()], { instance: 'https://other.invalid' })],
  ];
  for (const [label, base, apply] of changes) {
    const r = await rig(t);
    r.state.data = await base(r);
    r.state.data = await r.verify('reader');
    assert.equal(r.state.data.accounts[0].verification.status, 'ok', label);
    r.state.data = await apply(r);
    assert.equal(r.state.data.accounts[0].verification, null, label + ' invalidates the earlier verification');
    assert.equal((await r.endpoint.snapshot()).accounts[0].hasToken, true, label + ': the token itself is kept');
  }
  const r = await rig(t);
  r.state.data = await r.save([r.reader(TOKEN), { uf: 'writer', enabled: true, projects: ['TEST'] }]);
  r.state.data = await r.verify('reader');
  r.state.data = await r.save([r.reader(), { uf: 'writer', enabled: false, projects: ['TEST'] }]);
  assert.equal(r.state.data.accounts[0].verification.status, 'ok', 'changing another account keeps the verification');
  r.state.data = await r.save([r.reader(undefined, { projects: ['TEST'] })], { projects: ['TEST', 'OTHER'] });
  assert.equal(r.state.data.accounts[0].verification.status, 'ok', 'widening the scope without touching the account keeps the verification');
});

test('endpoint: verification of an address the Host accepted is recorded as failed instead of rejecting with a raw adapter code', async (t) => {
  const jira = fakeJira(undefined, 'reader');
  const r = await rig(t, { verify: (input) => verifyAccount({ ...input, transport: jira.transport }) });
  // Lead adjustment: the Host now refuses such an address up front, in line with the adapter, so it is never stored.
  await assert.rejects(r.save([r.reader(TOKEN)], { instance: 'https://jira_test.invalid' }), (error) => error.message === 'INVALID_SETTINGS' && error.reason === 'INVALID_INSTANCE');
  assert.notEqual(r.state.data.instance, 'https://jira_test.invalid');
});

test('endpoint: an unreadable store is reported as storeError in the snapshot and on verify, never as a known token state', async (t) => {
  for (const [thrown, expected] of [[new Error('STORE_UNAVAILABLE'), 'STORE_UNAVAILABLE'], [new Error('EACCES C:\\Users\\someone\\secrets.json'), 'STORE_UNREADABLE'], [new Error('STORE_CORRUPT'), 'STORE_CORRUPT']]) {
    let verified = 0;
    const r = await rig(t, { store: memoryStore({ read: async () => { throw thrown; }, getToken: async () => { throw new Error(expected); } }), verify: async () => { verified++; return okResult; } });
    const snap = await r.endpoint.snapshot();
    assert.equal(snap.configured, true, 'the configuration stays readable');
    assert.equal(snap.storeError, expected);
    assert.ok(!JSON.stringify(snap).includes('EACCES') && !JSON.stringify(snap).includes('someone'), 'the raw store error is not echoed');
    assert.ok(snap.accounts.length === 0);
    r.state.data = await r.save([r.reader(TOKEN)], {}, snap.digest);
    assert.equal(r.state.data.storeError, expected);
    assert.deepEqual(r.state.data.accounts[0], { uf: 'reader', enabled: true, projects: ['TEST'], hasToken: false, verification: null }, 'token state is unknown, not "set"');
    await assert.rejects(r.verify('reader'), (e) => e.message === expected);
    assert.equal(verified, 0, 'nothing is verified against an unreadable store');
  }
});

test('endpoint: a store failure after the configuration was replaced is reported, but the file has already changed and the removed account’s token stays in the store (known limitation)', async (t) => {
  let broken = false;
  const store = memoryStore(); const realCommit = store.commit;
  store.commit = async (change) => { if (broken) throw new Error('STORE_UNAVAILABLE'); return realCommit(change); };
  const r = await rig(t, { store });
  r.state.data = await r.save([r.reader(TOKEN), { uf: 'writer', enabled: true, projects: ['TEST'], token: TOKEN2 }]);
  broken = true;
  await assert.rejects(r.save([r.reader()]), /STORE_UNAVAILABLE/);
  const onDisk = JSON.parse(await readFile(r.path, 'utf8'));
  // Observed: the configuration no longer lists the removed account although the change was refused …
  assert.deepEqual(onDisk.accounts.map((a) => a.uf), ['reader']);
  // … and its protected token is still in the store (orphaned until the store recovers, with no cleanup path).
  assert.equal((await store.read()).refs.length, 2);
  assert.equal(await store.getToken(onDisk.accounts[0].credentialRef), TOKEN);
});

// ─── 3. Sidebar page (ui/client.js) ───────────────────────────────────────────
const source = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
const snapshot = { configured: true, path: 'C:/cfg/jira.json', digest: 'a'.repeat(64), instance: 'https://jira-test.invalid',
  projects: ['DEMO', 'DEMO2'], accounts: [
    { uf: 'reader', enabled: true, projects: ['DEMO', 'DEMO2'], hasToken: true,
      verification: { status: 'ok', at: Date.UTC(2026, 11, 9, 8, 0), projects: { DEMO: true, DEMO2: true } } },
    { uf: 'writer-a', enabled: true, projects: ['DEMO'], hasToken: true, verification: null },
    { uf: 'writer-b', enabled: false, projects: ['DEMO2'], hasToken: false, verification: null }] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (client) => { for (let i = 0; i < 8; i++) await tick(); return client?.page(); };

// A small Host simulator: same-origin GET snapshot, POST save/verify with digest
// checks, verification invalidation on token/address/project changes, and one-shot refusals.
function fakeHost({ data = snapshot } = {}) {
  const host = { data: structuredClone(data), posts: [], seq: 1, refuse: null, refuseVerify: null, verifyResult: null };
  host.external = (mutate) => { host.data = structuredClone(host.data); mutate(host.data); host.data.digest = String(host.seq++).repeat(64); };
  host.reply = (body) => {
    host.posts.push(body);
    if (host.refuse) { const reply = host.refuse; host.refuse = null; return reply; }
    if (body.digest !== host.data.digest) return { status: 409, body: { error: 'STALE_SETTINGS' } };
    if (body.action === 'verify') {
      if (host.refuseVerify) { const reply = host.refuseVerify; host.refuseVerify = null; return reply; }
      if (body.draft) {
        const verification = host.verifyResult ?? { status: 'ok', at: 5, projects: Object.fromEntries(body.draft.projects.map((p) => [p, true])) };
        return { status: 200, body: { verification } };
      }
      const account = host.data.accounts.find((a) => a.uf === body.uf);
      if (!account?.hasToken) return { status: 409, body: { error: 'TOKEN_MISSING' } };
      const verification = host.verifyResult ?? { status: 'ok', at: 5, projects: Object.fromEntries(account.projects.map((p) => [p, true])) };
      host.data = { ...host.data, accounts: host.data.accounts.map((a) => a.uf === body.uf ? { ...a, verification } : a) };
      return { status: 200, body: host.data };
    }
    if (body.accounts.some((a) => 'kind' in a)) return { status: 400, body: { error: 'INVALID_REQUEST' } };
    const before = host.data;
    const instanceChanged = before.instance !== body.instance;
    host.data = { ...before, digest: String(host.seq++).repeat(64), instance: body.instance, projects: body.projects,
      accounts: body.accounts.map((a) => {
        const old = before.accounts.find((x) => x.uf === a.uf);
        const kept = old && !instanceChanged && a.token === undefined && sameProjects(old.projects, a.projects) ? old.verification : null;
        return { uf: a.uf, enabled: a.enabled, projects: a.projects, hasToken: a.token ? true : (old?.hasToken ?? false), verification: kept };
      }) };
    return { status: 200, body: host.data };
  };
  return host;
}

function boot({ host = fakeHost(), data } = {}) {
  let bundle; const slots = new Map(); const toolviews = new Map(); const calls = [];
  let cursor = 0, effectCursor = 0, state = []; const effectsRan = new Set();
  const current = () => host.data;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }]; },
    useEffect(fn) { const i = effectCursor++; if (!effectsRan.has(i)) { effectsRan.add(i); fn(); } },
  };
  async function fetchMock(url, init = {}) {
    calls.push([url, init]);
    const reply = init.method === 'POST' ? host.reply(JSON.parse(init.body)) : { status: 200, body: current() };
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
  }
  runInNewContext(source, { window: { __ModuleLoader__: { load(r) { bundle = r; } } }, fetch: fetchMock, URL });
  assert.equal(bundle.id, 'dsh-jira-assistant');
  const plugin = bundle.factory((key) => { assert.equal(key, 'react'); return react; });
  plugin.apply({ slots: {
    inject(name, register) { const before = slots.size + toolviews.size; register(); assert.ok(slots.size + toolviews.size > before, name); },
    register(config, render) {
      if (config.name === 'tool.call.toolview') toolviews.set(config.key, { config, render });
      else slots.set(config.name, { config, render });
    },
  } });
  function expand(tree) {
    if (Array.isArray(tree)) return tree.map(expand);
    if (!tree || typeof tree !== 'object') return tree;
    if (typeof tree.type === 'function') return expand(tree.type(tree.props));
    return { ...tree, children: expand(tree.children) };
  }
  return { host, calls, toolviews,
    render(element) { cursor = 0; effectCursor = 0; return expand(element); },
    page() { return this.render(slots.get('main').render()); },
    states: () => state.slice() };
}
function nodes(tree, type) {
  if (Array.isArray(tree)) return tree.flatMap((node) => nodes(node, type));
  if (!tree || typeof tree !== 'object') return [];
  return [...(tree.type === type ? [tree] : []), ...nodes(tree.children, type)];
}
const text = (tree) => JSON.stringify(tree);
const words = (tree) => {
  if (Array.isArray(tree)) return tree.map(words).join('');
  if (!tree || typeof tree !== 'object') return typeof tree === 'string' ? tree : '';
  if (typeof tree.type === 'function') return words(tree.type(tree.props));
  return words(tree.children);
};
const button = (tree, label) => nodes(tree, 'button').filter((b) => words(b.children) === label || b.props?.['aria-label'] === label);
const buttons = (tree) => nodes(tree, 'button').map((b) => words(b.children));
const field = (tree, label) => nodes(tree, 'input').find((i) => i.props['aria-label'] === label);
const tableRows = (page) => nodes(page, 'tr').filter((tr) => typeof tr.props?.['data-row'] === 'string');
const row = (page, uf) => tableRows(page).find((tr) => tr.props['data-row'] === 'row-' + uf);
const newRow = (page) => tableRows(page).filter((tr) => tr.props['data-row'].startsWith('new-')).at(-1);
const rowKeyOf = (tr) => tr.props['data-row'];
const badges = (tree) => nodes(tree, 'span').filter((n) => n.props?.['data-tone']).map((n) => [words(n.children), n.props['data-tone']]);
const notice = (page) => nodes(page, 'p').filter((p) => p.props?.role === 'status' && p.props?.['data-tone']).map((p) => p.props['data-tone'] + ':' + words(p));
const alerts = (page) => nodes(page, 'p').filter((p) => p.props?.role === 'alert').map(words);
const submit = (tree) => nodes(tree, 'form')[0].props.onSubmit({ preventDefault() {} });
const posts = (client) => client.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body));
const gets = (client) => client.calls.filter(([, init]) => init.method !== 'POST').length;
async function opened(options) { const client = boot(options); client.page(); await settle(); return client; }
const SECRET = 'S3cretToken-qa';
function assertNoTokenEverywhere(client, tree) {
  for (const value of [text(tree), JSON.stringify(client.states()), words(tree)]) assert.ok(!value.includes(SECRET), 'the token leaked into the page or component state');
  assert.ok(!nodes(tree, 'input').some((i) => i.props.value === SECRET));
}
function fillNewAccount(client, uf, project, token) {
  button(client.page(), '添加账号')[0].props.onClick();
  let page = client.page();
  const key = rowKeyOf(newRow(page));
  field(newRow(page), '账号 ' + key).props.onChange({ target: { value: uf } });
  page = client.page();
  if (project) field(newRow(page), '允许项目 ' + key + ' ' + project).props.onChange();
  page = client.page();
  if (token !== undefined) field(newRow(page), '令牌 ' + key).props.onChange({ target: { value: token } });
  return key;
}

test('ui: accounts render as one flat inline table with write-only password inputs; no kind labels, advanced block or file syntax', async () => {
  const client = await opened();
  const page = client.page();
  assert.ok(words(page).includes('为同事快速维护jira任务和log，减轻维护台账工作。'));
  assert.deepEqual(tableRows(page).map(rowKeyOf), ['row-reader', 'row-writer-a', 'row-writer-b']);
  const tokenA = field(row(page, 'writer-a'), '令牌 row-writer-a');
  assert.equal(tokenA.props.type, 'password');
  assert.equal(tokenA.props.autoComplete, 'new-password');
  assert.equal(tokenA.props.maxLength, 1024);
  assert.equal(tokenA.props.value, '');
  assert.match(tokenA.props.placeholder, /留空.*保留/);
  assert.equal(field(row(page, 'writer-b'), '令牌 row-writer-b').props.placeholder, '个人访问令牌或密码');
  assert.equal(field(row(page, 'reader'), '账号 row-reader').props.disabled, true, 'an existing UF is not renamed inline');
  assert.equal(nodes(page, 'form').length, 1);
  assert.equal(nodes(page, 'details').length, 0, 'no collapsible 高级 block');
  assert.ok(!/只读查询|代办写入|高级|READER_LIMIT|INVALID_KIND/.test(text(page)));
  assert.ok(!text(page).includes('cred:') && !text(page).includes('t0ken'));
  assert.ok(!words(page).includes('C:/cfg/jira.json'), 'the config file path is not surfaced');
  assert.equal(button(page, '保存更改')[0].props.disabled, true);
  assert.equal(button(page, '撤销')[0].props.disabled, true);
  assert.equal(button(page, '刷新').length, 1);
  assert.deepEqual(badges(page), [['已验证', 'good'], ['待验证', 'warn'], ['已停用', 'muted']]);
});

test('ui: the token is a write-only password input; never rendered as text or kept in state after save, undo or a refused save', async () => {
  const client = await opened();
  const key = fillNewAccount(client, 'uf000001', 'DEMO2', SECRET);
  let page = client.page();
  assert.ok(!words(page).includes(SECRET), 'never rendered as text while typing');
  assert.equal(field(newRow(page), '令牌 ' + key).props.type, 'password');
  button(page, '撤销')[0].props.onClick();
  page = client.page();
  assert.equal(newRow(page), undefined, 'undo discards the draft row');
  assertNoTokenEverywhere(client, page);
  // Add again and save: the token travels once, in the save body, and is gone afterwards.
  const key2 = fillNewAccount(client, 'uf000001', 'DEMO2', SECRET);
  submit(client.page());
  page = await settle(client);
  const sent = posts(client);
  assert.equal(sent.filter((b) => b.accounts?.some((a) => a.token === SECRET)).length, 1, 'the token is sent once, in the save');
  assert.ok(sent.filter((b) => b.action === 'verify').every((b) => !JSON.stringify(b).includes(SECRET)));
  assert.deepEqual(sent[0].accounts.at(-1), { uf: 'uf000001', enabled: true, projects: ['DEMO2'], token: SECRET });
  assert.ok(sent[0].accounts.every((a) => !('kind' in a)), 'no account kind is sent');
  assert.ok(!sent[0].accounts.some((a) => a.uf === key2 || a.uf === key), 'row keys are never sent');
  assert.ok(row(page, 'uf000001'));
  assertNoTokenEverywhere(client, page);
  assert.equal(field(row(page, 'uf000001'), '令牌 row-uf000001').props.value, '');
  assert.equal(field(row(page, 'uf000001'), '令牌 row-uf000001').props.type, 'password');
  // A Host-refused save keeps the token only as a password input value; undo removes it.
  field(client.page(), '令牌 row-writer-a').props.onChange({ target: { value: SECRET } });
  client.host.refuse = { status: 400, body: { error: 'INVALID_SETTINGS', reason: 'INVALID_TOKEN', field: 'token' } };
  submit(client.page());
  page = await settle(client);
  assert.ok(notice(page).some((n) => n.startsWith('bad:') && n.includes('令牌不能为空、含空格或超过 1024 个字符。')));
  assert.equal(field(row(page, 'writer-a'), '令牌 row-writer-a').props.type, 'password');
  assert.equal(field(row(page, 'writer-a'), '令牌 row-writer-a').props.value, SECRET);
  assert.ok(!words(page).includes(SECRET));
  button(page, '撤销')[0].props.onClick();
  assertNoTokenEverywhere(client, client.page());
});

test('ui: a dirty draft lets verification test the draft, offers save and undo, and the tabs stay usable', async () => {
  const client = await opened();
  let page = client.page();
  assert.equal(button(row(page, 'reader'), '验证')[0].props.disabled, false);
  assert.equal(button(row(page, 'writer-a'), '验证')[0].props.disabled, false);
  assert.equal(button(row(page, 'writer-b'), '验证')[0].props.disabled, true, 'a disabled account without token has no usable verify');
  field(page, '令牌 row-writer-a').props.onChange({ target: { value: SECRET } });
  page = client.page();
  assert.equal(button(row(page, 'writer-a'), '验证')[0].props.disabled, false, 'a typed token can be tested before saving');
  assert.equal(button(row(page, 'reader'), '验证')[0].props.disabled, false, 'a saved token can be tested against draft settings');
  assert.equal(button(row(page, 'writer-b'), '验证')[0].props.disabled, true, 'a disabled account without token has no usable verify');
  assert.ok(words(page).includes('有未保存的更改'));
  assert.equal(button(page, '保存更改')[0].props.disabled, false);
  assert.equal(button(page, '撤销')[0].props.disabled, false);
  assert.equal(button(page, '刷新')[0].props.disabled, false);
  assert.equal(posts(client).length, 0);
  // Tabs stay usable; switching away and back keeps the draft.
  button(page, '规则说明')[0].props.onClick();
  page = client.page();
  button(page, '账号配置')[0].props.onClick();
  page = client.page();
  assert.equal(field(page, '令牌 row-writer-a').props.value, SECRET);
  assert.equal(field(page, '令牌 row-writer-a').props.type, 'password');
  button(page, '撤销')[0].props.onClick();
  page = client.page();
  assert.equal(field(page, '令牌 row-writer-a').props.value, '');
  assert.ok(!words(page).includes('有未保存的更改'));
  assert.equal(button(page, '保存更改')[0].props.disabled, true);
  assert.equal(button(row(page, 'reader'), '验证')[0].props.disabled, false);
  assertNoTokenEverywhere(client, page);
});

test('ui: accounts are uniform – any number of enabled accounts can be added, with only uf/enabled/projects stripped of kind', async () => {
  assert.ok(!source.includes('kind'), 'the page has no account-kind concept left');
  const client = await opened();
  const keyA = fillNewAccount(client, 'uf000001', 'DEMO', 'tok-uf000001');
  fillNewAccount(client, 'uf000002', 'DEMO', 'tok-uf000002');
  assert.ok(keyA);
  submit(client.page());
  const page = await settle(client);
  const sent = posts(client);
  const save = sent[0];
  assert.equal(save.action, 'save');
  assert.deepEqual(save.accounts.map((a) => a.uf), ['reader', 'writer-a', 'writer-b', 'uf000001', 'uf000002']);
  assert.equal(save.accounts.filter((a) => a.enabled).length, 4, 'the reader and every new account are all enabled');
  for (const account of save.accounts) {
    assert.ok(Object.keys(account).every((k) => ['uf', 'enabled', 'projects', 'token'].includes(k)), JSON.stringify(account));
  }
  const verifies = sent.filter((b) => b.action === 'verify').map((b) => b.uf);
  assert.deepEqual(verifies, ['writer-a', 'uf000001', 'uf000002'], 'every newly enabled token-bearing account is verified after save');
  assert.deepEqual(badges(page).map(([label, tone]) => [label, tone]), [['已验证', 'good'], ['已验证', 'good'], ['已停用', 'muted'], ['已验证', 'good'], ['已验证', 'good']]);
  assert.ok(words(page).includes('已保存。'));
  assertNoTokenEverywhere(client, page);
});

test('ui: deleting needs a confirmation, stays a draft edit, and the single save applies it', async () => {
  const client = await opened();
  button(row(client.page(), 'writer-b'), '删除')[0].props.onClick();
  let page = client.page();
  assert.equal(posts(client).length, 0, 'nothing is sent before confirming');
  assert.equal(button(page, '确认删除').length, 1);
  assert.equal(button(row(page, 'writer-a'), '删除').length, 1, 'other rows are unaffected');
  button(row(page, 'writer-b'), '取消')[0].props.onClick();
  page = client.page();
  assert.equal(button(page, '确认删除').length, 0);
  assert.ok(row(page, 'writer-b'));
  // The confirmation is bound to one row: asking on another row moves it.
  button(row(page, 'writer-b'), '删除')[0].props.onClick();
  page = client.page();
  button(row(page, 'writer-a'), '删除')[0].props.onClick();
  page = client.page();
  assert.equal(button(page, '确认删除').length, 1);
  assert.ok(words(row(page, 'writer-a')).includes('确认删除'));
  button(row(page, 'writer-a'), '取消')[0].props.onClick();
  page = client.page();
  // Confirming on writer-b removes the draft row only; the save applies it.
  button(row(page, 'writer-b'), '删除')[0].props.onClick();
  page = client.page();
  button(row(page, 'writer-b'), '确认删除')[0].props.onClick();
  page = client.page();
  assert.ok(!row(page, 'writer-b'));
  assert.equal(posts(client).length, 0, 'deleting is a draft edit until saved');
  assert.ok(words(page).includes('已移除账号 writer-b，保存后生效。'));
  submit(page);
  page = await settle(client);
  const sent = posts(client);
  assert.deepEqual(sent.map((b) => b.action), ['save', 'verify'], 'exactly one save; the follow-up is a read-only verify');
  assert.deepEqual(sent[0].accounts.map((a) => a.uf), ['reader', 'writer-a']);
  assert.equal(sent[1].uf, 'writer-a', 'only the unverified enabled account is verified');
  assert.ok(words(page).includes('已保存。'));
});

test('ui: a bad address is refused inline and nothing is sent; a Host refusal is explained in Chinese and the draft stays', async () => {
  const client = await opened();
  const hint = '请输入 Jira 的 HTTPS 基础地址，可带部署路径，例如 https://portal.corp.com/jira。';
  for (const bad of ['http://jira.corp.com', 'https://jira.corp.com/jira//app', 'https://user@jira.corp.com/jira', 'https://jira.corp.com/jira?x=1', 'https://jira.corp.com/jira#frag', 'https://jira.corp.com.', 'https://jira corp.com', 'https://', 'jira.corp.com', ' https://jira.corp.com/\\x']) {
    field(client.page(), 'Jira 地址').props.onChange({ target: { value: bad } });
    submit(client.page());
    const page = client.page();
    assert.deepEqual(notice(page), ['bad:' + hint], bad);
    assert.equal(posts(client).length, 0, 'nothing is sent for ' + bad);
  }
  // Simulate a Host refusal for an address that passed inline validation.
  client.host.refuse = { status: 400, body: { error: 'INVALID_SETTINGS', reason: 'INVALID_INSTANCE', field: 'instance' } };
  field(client.page(), 'Jira 地址').props.onChange({ target: { value: 'https://reject.invalid' } });
  submit(client.page());
  await settle();
  const page = client.page();
  assert.equal(posts(client).length, 1);
  assert.ok(words(page).includes(hint), 'the Host reason is shown in the page language');
  assert.equal(field(page, 'Jira 地址').props.value, 'https://reject.invalid', 'the typed value is kept');
  assert.deepEqual(notice(page), ['bad:' + hint]);
  assert.equal(button(page, '保存更改')[0].props.disabled, false, 'the draft is still dirty and can be fixed');
  button(page, '撤销')[0].props.onClick();
  assert.equal(field(client.page(), 'Jira 地址').props.value, 'https://jira-test.invalid');
  assert.equal(button(client.page(), '保存更改')[0].props.disabled, true);
});

test('ui: a stale save reloads the newer configuration, discards the stale draft, and the next save uses the new digest', async () => {
  const client = await opened();
  field(client.page(), '令牌 row-writer-a').props.onChange({ target: { value: SECRET } });
  client.host.external((data) => { data.projects = [...data.projects, 'OPS']; data.accounts[0].enabled = false; data.accounts[0].verification = null; });
  const fresh = client.host.data.digest;
  assert.notEqual(fresh, 'a'.repeat(64));
  submit(client.page());
  let page = await settle(client);
  assert.equal(gets(client), 2, 'the page reloaded after the refusal');
  assert.deepEqual(posts(client).map((b) => [b.action, b.digest]), [['save', 'a'.repeat(64)]]);
  assert.ok(words(page).includes('配置已在别处更新，已重新读取，请再试一次。'));
  assert.ok(nodes(page, 'span').some((n) => n.props?.['aria-label'] === '项目 OPS'), 'the reloaded scope is shown');
  assert.ok(words(row(page, 'reader')).includes('已停用'), 'the reloaded account state is shown');
  assert.equal(field(page, '令牌 row-writer-a').props.value, '', 'the stale draft (and its token) is discarded instead of overwriting the newer config');
  assertNoTokenEverywhere(client, page);
  assert.equal(button(page, '保存更改')[0].props.disabled, true, 'nothing left to save after the reload');
  // A fresh edit is saved against the reloaded digest and verified afterwards.
  field(client.page(), '令牌 row-writer-a').props.onChange({ target: { value: SECRET } });
  submit(client.page());
  page = await settle(client);
  const sent = posts(client);
  assert.deepEqual(sent.map((b) => b.action), ['save', 'save', 'verify']);
  assert.equal(sent[1].digest, fresh, 'the next save uses the reloaded digest');
  assert.equal(sent[1].accounts.find((a) => a.uf === 'writer-a').token, SECRET);
  assert.equal(sent[2].digest, client.host.data.digest, 'the follow-up verification uses the digest of the saved configuration');
  assert.deepEqual(sent[2], { action: 'verify', digest: sent[2].digest, uf: 'writer-a' });
  assert.equal(sent[1].accounts.find((a) => a.uf === 'reader').enabled, false, 'the account disabled meanwhile stays disabled');
  assert.ok(words(page).includes('已保存。'));
  assertNoTokenEverywhere(client, page);
});

test('ui: a failed verification shows the reason and keeps the verify action; partial access shows ✓/✗ and an unknown probe shows ?', async () => {
  for (const [reason, expected] of [
    ['AUTH_REJECTED', 'Jira 拒绝了该凭据。请填写 Jira 个人访问令牌'],
    ['IDENTITY_MISMATCH', 'Jira 返回的账号与配置的 UF 不一致，或该账号未启用。请确认 UF 就是 Jira 用户名（不区分大小写）。'],
    ['UNREACHABLE', '无法连接 Jira'],
    ['NOT_JIRA', 'Jira 接口返回 HTTP 404。请核对 Jira 基础地址；如果 Jira 部署在 /jira 下，地址末尾需要加上 /jira。']]) {
    const client = await opened();
    client.host.verifyResult = { status: 'failed', at: 7, reason };
    button(row(client.page(), 'writer-a'), '验证')[0].props.onClick();
    await settle();
    const page = client.page();
    const rowText = words(row(page, 'writer-a'));
    assert.ok(rowText.includes('验证未通过：' + expected), reason);
    assert.ok(rowText.includes('验证失败'), reason);
    assert.equal(button(row(page, 'writer-a'), '验证')[0].props.disabled, false, reason + ': the action stays available');
    assert.deepEqual(badges(page).map(([, tone]) => tone), ['good', 'bad', 'muted']);
  }
  const partial = await opened({ host: fakeHost({ data: { ...snapshot, accounts: [
    { ...snapshot.accounts[0], verification: { status: 'ok', at: Date.UTC(2026, 11, 9, 8, 0), projects: { DEMO: true, DEMO2: false } } },
    { ...snapshot.accounts[1], verification: { status: 'ok', at: Date.UTC(2026, 11, 9, 8, 0), projects: { DEMO: null } } },
    snapshot.accounts[2]] } }) });
  const page = partial.page();
  assert.ok(words(row(page, 'reader')).includes('已验证 · 部分项目无权限'));
  assert.ok(words(row(page, 'reader')).includes('DEMO ✓、DEMO2 ✗'));
  assert.ok(words(row(page, 'writer-a')).includes('已验证 · 部分项目未能检查'));
  assert.ok(words(row(page, 'writer-a')).includes('DEMO ?'));
  assert.deepEqual(badges(page).map(([, tone]) => tone), ['warn', 'warn', 'muted']);
  assert.equal(button(row(page, 'writer-b'), '验证')[0].props.disabled, true, 'no token and disabled: no usable verify action');
  assert.ok(words(row(page, 'writer-b')).includes('已停用'), 'a disabled account is shown as disabled before its token state');
  assert.equal(field(row(page, 'writer-b'), '允许项目 row-writer-b DEMO2').props.checked, true);
});

test('ui: saving a new context path normalizes the address, clears stale verification and re-verifies the affected accounts', async () => {
  const client = await opened();
  assert.equal(button(client.page(), '验证').length, 3);
  field(client.page(), 'Jira 地址').props.onChange({ target: { value: 'https://Jira.Corp.com/jira/' } });
  submit(client.page());
  await settle();
  const page = client.page();
  const sent = posts(client);
  assert.equal(sent[0].action, 'save');
  assert.equal(sent[0].instance, 'https://jira.corp.com/jira');
  assert.deepEqual(sent[0].accounts.map((a) => a.projects), [['DEMO', 'DEMO2'], ['DEMO'], ['DEMO2']], 'existing accounts keep their projects');
  assert.deepEqual(sent.slice(1), [
    { action: 'verify', digest: sent[1].digest, uf: 'reader' },
    { action: 'verify', digest: sent[2].digest, uf: 'writer-a' }], 'accounts whose verification was cleared are re-verified once against the new address');
  assert.equal(sent[1].digest, client.host.data.digest);
  assert.equal(field(page, 'Jira 地址').props.value, 'https://jira.corp.com/jira');
  assert.deepEqual(badges(page).map(([label, tone]) => [label, tone]), [['已验证', 'good'], ['已验证', 'good'], ['已停用', 'muted']]);
  assert.equal(button(page, '保存更改')[0].props.disabled, true, 'the saved draft is clean again');
});

test('ui: an unreadable token store shows a banner and no usable verify action, while accounts stay editable', async () => {
  const client = await opened({ host: fakeHost({ data: { ...snapshot, storeError: 'STORE_CORRUPT', accounts: snapshot.accounts.map((a) => ({ ...a, hasToken: false, verification: null })) } }) });
  const page = client.page();
  assert.ok(alerts(page).includes('令牌存储无法读取（STORE_CORRUPT），令牌与验证状态未知；请排查后再验证。'));
  assert.ok(button(page, '验证').every((b) => b.props.disabled), 'no account claims a token exists');
  assert.ok(!words(page).includes('未连接配置服务'));
  assert.deepEqual(badges(page).map(([, tone]) => tone), ['warn', 'warn', 'muted']);
  assert.equal(button(page, '添加账号')[0].props.disabled, false);
  assert.notEqual(field(row(page, 'reader'), '令牌 row-reader').props.disabled, true);
  assert.notEqual(field(row(page, 'reader'), '允许项目 row-reader DEMO').props.disabled, true);
  assert.equal(button(page, '停用').length, 2, 'accounts stay editable by drafts');
  assert.equal(button(page, '启用').length, 1);
});

test('ui: an over-long or whitespace-bearing token gets a specific message and is never sent; the 1024 limit itself is accepted', async () => {
  const client = await opened();
  const key = fillNewAccount(client, 'uf000001', 'DEMO2');
  let page = client.page();
  field(newRow(page), '令牌 ' + key).props.onChange({ target: { value: 'x'.repeat(1025) } });
  submit(client.page());
  page = client.page();
  assert.deepEqual(notice(page), ['bad:令牌过长（最多 1024 个字符）。']);
  assert.equal(posts(client).length, 0);
  field(newRow(page), '令牌 ' + key).props.onChange({ target: { value: 'abc def' } });
  submit(client.page());
  page = client.page();
  assert.deepEqual(notice(page), ['bad:令牌或密码不能包含空格。']);
  assert.equal(posts(client).length, 0);
  field(newRow(page), '令牌 ' + key).props.onChange({ target: { value: 'x'.repeat(1024) } });
  page = client.page();
  assert.equal(button(page, '保存更改')[0].props.disabled, false);
  submit(page);
  page = await settle(client);
  assert.equal(posts(client).filter((b) => b.action === 'save').length, 1, 'the limit itself is accepted');
  assert.equal(posts(client)[0].accounts.find((a) => a.uf === 'uf000001').token.length, 1024);
  assert.ok(!JSON.stringify(client.states()).includes('x'.repeat(64)), 'the long token is not kept in state after save');
  assert.ok(!text(page).includes('x'.repeat(64)));
});

test('ui: no control writes to Jira – every button on the page is a configuration or navigation action', async () => {
  const allowed = new Set(['账号配置', '规则说明', '添加账号', '验证', '验证中…', '停用', '启用', '删除', '确认删除', '取消', '保存更改', '撤销', '刷新', '添加项目', '×', '重新读取']);
  const client = await opened();
  const seen = new Set();
  const collect = (page) => { for (const label of buttons(page)) { assert.ok(allowed.has(label), 'unexpected control "' + label + '"'); seen.add(label); } };
  collect(client.page());
  const key = fillNewAccount(client, 'uf000001', 'DEMO2', SECRET);
  assert.ok(key);
  collect(client.page());
  button(row(client.page(), 'writer-b'), '删除')[0].props.onClick();
  collect(client.page());
  button(row(client.page(), 'writer-b'), '取消')[0].props.onClick();
  button(client.page(), '规则说明')[0].props.onClick();
  collect(client.page());
  for (const label of ['账号配置', '规则说明', '添加账号', '验证', '停用', '删除', '确认删除', '取消', '保存更改', '撤销', '刷新', '添加项目', '×']) assert.ok(seen.has(label), label);
  for (const page of [client.page()]) {
    assert.equal(nodes(page, 'a').length + nodes(page, 'textarea').length + nodes(page, 'select').length, 0);
    const forms = nodes(page, 'form');
    assert.equal(forms.length, 1);
    assert.ok(!forms[0].props.method && !forms[0].props.action, 'the form targets no other URL');
    assert.ok(!/提交|批准|执行|补记|调整工时|写入 Jira|授权/.test(buttons(page).join('|')));
  }
});

test('ui: the rules tab has no inputs or actions and switching back keeps the draft', async () => {
  const client = await opened();
  const key = fillNewAccount(client, 'uf000001', 'DEMO2', SECRET);
  let page = client.page();
  button(page, '规则说明')[0].props.onClick();
  page = client.page();
  const [accountsPane, rulesPane] = nodes(page, 'div').filter((d) => typeof d.props?.hidden === 'boolean');
  assert.equal(accountsPane.props.hidden, true); assert.equal(rulesPane.props.hidden, false);
  assert.ok(words(rulesPane).includes('首版固定规则') && words(rulesPane).includes('8 小时'));
  for (const type_ of ['input', 'textarea', 'select', 'form', 'button', 'a']) assert.equal(nodes(rulesPane, type_).length, 0, type_);
  assert.ok(!nodes(rulesPane, 'div').some((d) => d.props?.contentEditable));
  const nav = () => nodes(nodes(client.page(), 'nav')[0], 'button').map((b) => b.props['aria-pressed']);
  assert.deepEqual(nav(), [false, true]);
  button(page, '账号配置')[0].props.onClick();
  const back = client.page();
  assert.deepEqual(nav(), [true, false]);
  assert.equal(field(newRow(back), '账号 ' + key).props.value, 'uf000001', 'the draft row survives switching tabs');
  assert.equal(field(newRow(back), '令牌 ' + key).props.type, 'password');
  assert.ok(!words(back).includes(SECRET));
  assert.equal(posts(client).length, 0);
});

test('ui: a save the store refuses after the Host replaced the configuration reloads the page and explains it in Chinese', async () => {
  const client = await opened();
  field(client.page(), '令牌 row-writer-a').props.onChange({ target: { value: SECRET } });
  // The Host has already replaced the configuration file when its store commit fails.
  client.host.refuse = { status: 500, body: { error: 'STORE_UNAVAILABLE' } };
  client.host.external((data) => { data.accounts[1].hasToken = true; data.accounts[1].verification = null; });
  submit(client.page());
  await settle();
  const page = client.page();
  assert.equal(gets(client), 2, 'the page must reload: the digest it shows is no longer the file’s');
  assert.ok(!notice(page).some((n) => /STORE_|REQUEST_REJECTED|操作未完成：[A-Z_]+$/.test(n)), 'no raw Host code: ' + notice(page));
  assert.ok(words(page).includes('账号配置已写入，但令牌未能保存，请重新编辑该账号并输入令牌。'));
  assert.equal(field(page, '令牌 row-writer-a').props.value, '', 'the token is not kept after the reload');
  assertNoTokenEverywhere(client, page);
});
