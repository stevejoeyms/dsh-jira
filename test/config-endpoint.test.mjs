import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CONFIG_TEMPLATE, createConfigEndpoint } from '../src/config-endpoint.mjs';
import { parseDeploymentConfig } from '../src/deployment-config.mjs';

const INSTANCE = 'https://jira-test.invalid';
const reader = { uf: 'reader', enabled: true, projects: ['TEST'], token: 't0ken-1' };
function fakeStore() {
  const tokens = new Map(), verified = new Map();
  return {
    tokens, verified,
    read: async () => ({ refs: [...tokens.keys()], verified: Object.fromEntries(verified) }),
    protectToken: async (token) => 'E:' + token,
    commit: async (change) => {
      const { set = new Array(), remove = new Array(), clearVerified = new Array(), setVerified = new Array() } = change ?? {};
      for (const [ref, value] of set) { tokens.set(ref, value); verified.delete(ref); }
      for (const ref of remove) { tokens.delete(ref); verified.delete(ref); }
      for (const ref of clearVerified) verified.delete(ref);
      for (const [ref, result] of setVerified) verified.set(ref, result);
    },
    getToken: async (ref) => (tokens.has(ref) ? tokens.get(ref).slice(2) : null),
    setVerified: async (ref, result) => { verified.set(ref, result); },
  };
}
function fakeVerify(respond = () => ({ status: 'ok', at: 5, projects: { TEST: true } })) {
  const calls = [];
  return { calls, run: async (input) => { calls.push(input); return respond(input); } };
}
const make = (overrides) => createConfigEndpoint({ store: fakeStore(), verify: fakeVerify().run, ...overrides });
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-endpoint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'jira.json'), store = fakeStore(), verification = fakeVerify();
  return { dir, path, store, verification, endpoint: make({ configPath: path, store, verify: verification.run }),
    save: (digest, instance, projects, accounts) => endpointSave(digest, instance, projects, accounts) };
  function endpointSave(digest, instance, projects, accounts) {
    return createConfigEndpoint({ configPath: path, store, verify: verification.run }).save({ action: 'save', digest, instance, projects, accounts });
  }
}
const base = { instance: INSTANCE, projects: ['TEST'], accounts: [] };

test('a missing file is seeded from the template once; existing files and POST never create one', async (t) => {
  const { dir } = await setup(t);
  const nested = join(dir, 'nested', 'jira.json');
  const seeded = make({ configPath: nested });
  const first = await seeded.snapshot();
  assert.equal(first.created, true);
  assert.equal(first.instance, 'https://jira.example.com');
  assert.deepEqual(first.accounts, []);
  assert.equal(await readFile(nested, 'utf8'), CONFIG_TEMPLATE);
  assert.equal(Object.hasOwn(await seeded.snapshot(), 'created'), false);
  const broken = join(dir, 'broken.json');
  await writeFile(broken, '{"version":1');
  assert.deepEqual(await make({ configPath: broken }).snapshot(), { configured: false, reason: 'CONFIG_UNREADABLE', path: broken });
  assert.equal(await readFile(broken, 'utf8'), '{"version":1');
  const missing = join(dir, 'missing.json');
  await assert.rejects(make({ configPath: missing }).save({ action: 'save', digest: 'a'.repeat(64), ...base }), /CONFIG_UNREADABLE/);
  await assert.rejects(readFile(missing), { code: 'ENOENT' });
});

test('save replaces address, scope and accounts; references are kept by account and secrets follow', async (t) => {
  const { path, store, save } = await setup(t);
  let data = await make({ configPath: path, store }).snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  assert.deepEqual(data.accounts, [{ uf: 'reader', enabled: true, projects: ['TEST'], hasToken: true, verification: null }]);
  const [ref] = [...store.tokens.keys()];
  assert.match(ref, /^cred:[0-9a-f-]{36}$/);
  assert.equal(store.tokens.get(ref), 'E:t0ken-1', 'only the protected form is stored');
  assert.doesNotMatch(await readFile(path, 'utf8'), /t0ken-1/);
  data = await save(data.digest, 'https://jira-other.invalid/jira', ['TEST', 'OTHER'], [
    { uf: 'reader', enabled: true, projects: ['TEST', 'OTHER'] },
    { uf: 'writer', enabled: true, projects: ['OTHER'], token: 'pw2' }]);
  assert.equal(data.instance, 'https://jira-other.invalid/jira');
  // Switching Jira instance drops old credentials unless explicitly re-supplied.
  assert.deepEqual(data.accounts.map((a) => [a.uf, a.hasToken]), [['reader', false], ['writer', true]]);
  const onDisk = parseDeploymentConfig(await readFile(path, 'utf8'));
  const readerNewRef = onDisk.accounts[0].credentialRef;
  assert.notEqual(readerNewRef, ref, 'fresh credentialRef allocated on instance change');
  assert.equal(store.tokens.get(ref), undefined, 'old token removed on instance change');
  assert.equal(store.tokens.get(onDisk.accounts[1].credentialRef), 'E:pw2');
  assert.equal(data.digest, onDisk.digest);
  data = await save(data.digest, 'https://jira-other.invalid/jira', ['TEST', 'OTHER'],
    [{ uf: 'reader', enabled: true, projects: ['TEST'], token: 't0ken-new' }]);
  assert.equal(data.accounts.length, 1);
  assert.deepEqual([...store.tokens.keys()], [readerNewRef], 'a removed account loses its secret');
  assert.doesNotMatch(JSON.stringify(data), /t0ken-new|pw2|cred:/);
});

test('save refuses stale digests, malformed drafts and scope widening with precise reasons', async (t) => {
  const { path, store, endpoint, save } = await setup(t);
  const data = await endpoint.snapshot();
  await assert.rejects(save('f'.repeat(64), INSTANCE, ['TEST'], []), /STALE_SETTINGS/);
  const cases = [
    [{ ...base, instance: 'ftp://jira-test.invalid' }, 'INVALID_INSTANCE', 'instance'],
    [{ ...base, instance: INSTANCE + '/' }, 'INVALID_INSTANCE', 'instance'],
    [{ ...base, projects: ['test'] }, 'INVALID_PROJECTS', 'projects'],
    [{ ...base, projects: [] }, 'INVALID_PROJECTS', 'projects'],
    [{ ...base, accounts: [{ ...reader, projects: ['OUT'] }] }, 'INVALID_PROJECTS', 'projects'],
    [{ ...base, accounts: [{ ...reader, uf: 'bad uf' }] }, 'INVALID_UF', 'uf'],
    [{ ...base, accounts: [{ ...reader }, { ...reader }] }, 'DUPLICATE_UF', 'uf'],
    [{ ...base, accounts: [{ ...reader, token: 'has space' }] }, 'INVALID_TOKEN', 'token'],
    [{ ...base, accounts: [{ ...reader, token: '' }] }, 'INVALID_TOKEN', 'token'],
    [{ ...base, accounts: [{ ...reader, enabled: 'yes' }] }, 'INVALID_ENABLED', 'enabled'],
  ];
  for (const [body, reason, field] of cases) {
    await assert.rejects(endpoint.save({ action: 'save', digest: data.digest, ...body }),
      (error) => error.message === 'INVALID_SETTINGS' && error.reason === reason && error.field === field, reason);
  }
  for (const body of [null, {}, { action: 'enable', digest: data.digest, ...base }, { action: 'save', digest: 'x', ...base },
    { action: 'save', digest: data.digest, ...base, extra: 1 },
    { action: 'save', digest: data.digest, ...base, accounts: [{ ...reader, credentialRef: 'cred:x' }] },
    { action: 'save', digest: data.digest, ...base, accounts: [{ ...reader, kind: 'worklog' }] },
    { action: 'save', digest: data.digest, ...base, accounts: [{ ...reader, hasToken: true }] }]) {
    await assert.rejects(endpoint.save(body), /INVALID_REQUEST/);
  }
  assert.equal(store.tokens.size, 0);
  assert.equal((await endpoint.snapshot()).digest, data.digest, 'nothing written');
  assert.deepEqual(await readFile(path, 'utf8'), CONFIG_TEMPLATE);
});

test('verify uses the stored token, keeps the result beside the account and never returns the token', async (t) => {
  const { path, store, verification, save } = await setup(t);
  const endpoint = make({ configPath: path, store, verify: verification.run });
  let data = await endpoint.snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [{ uf: 'reader', enabled: true, projects: ['TEST'] }]);
  await assert.rejects(endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' }), /TOKEN_MISSING/);
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  const checked = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' });
  assert.deepEqual(verification.calls, [{ instance: INSTANCE, uf: 'reader', token: 't0ken-1', projects: ['TEST'] }]);
  assert.deepEqual(checked.accounts[0].verification, { status: 'ok', at: 5, projects: { TEST: true } });
  assert.doesNotMatch(JSON.stringify(checked), /t0ken-1|cred:/);
  await assert.rejects(endpoint.verify({ action: 'verify', digest: data.digest, uf: 'nobody' }), /ACCOUNT_NOT_FOUND/);
  await assert.rejects(endpoint.verify({ action: 'verify', digest: 'f'.repeat(64), uf: 'reader' }), /STALE_SETTINGS/);
  await assert.rejects(endpoint.verify({ action: 'verify', digest: data.digest }), /INVALID_REQUEST/);
  data = await save(data.digest, INSTANCE, ['TEST'], [{ ...reader, token: 'rotated' }]);
  assert.equal(data.accounts[0].verification, null, 'a new token invalidates the earlier verification');
});

test('verify accepts an unsaved draft without writing the configuration, token or verification store', async (t) => {
  const { path, store, verification, save } = await setup(t);
  const endpoint = make({ configPath: path, store, verify: verification.run });
  let data = await endpoint.snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  const beforeConfig = await readFile(path, 'utf8');
  const beforeTokens = JSON.stringify([...store.tokens]);

  // A brand-new account with a draft token: read-only verification with the
  // draft address/projects, and nothing persisted.
  const fresh = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'newbie',
    draft: { instance: INSTANCE, projects: ['TEST'], token: 'draft-token' } });
  assert.deepEqual(fresh, { verification: { status: 'ok', at: 5, projects: { TEST: true } } });
  assert.deepEqual(verification.calls.at(-1), { instance: INSTANCE, uf: 'newbie', token: 'draft-token', projects: ['TEST'] });
  assert.equal(await readFile(path, 'utf8'), beforeConfig);
  assert.equal(JSON.stringify([...store.tokens]), beforeTokens);
  assert.equal(store.verified.size, 0, 'draft verification stores no verdict');

  // Reusing stored credentials is allowed for the same instance (e.g. changing projects),
  // but changing the instance requires supplying a fresh token.
  const reused = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader',
    draft: { instance: INSTANCE, projects: ['TEST', 'OTHER'], credentialUf: 'reader' } });
  assert.equal(reused.verification.status, 'ok');
  assert.deepEqual(verification.calls.at(-1),
    { instance: INSTANCE, uf: 'reader', token: 't0ken-1', projects: ['TEST', 'OTHER'] });
  assert.equal((await endpoint.snapshot()).accounts[0].verification, null);
  assert.doesNotMatch(JSON.stringify(reused), /t0ken-1|draft-token|cred:/);

  for (const [body, code] of [
    [{ action: 'verify', digest: data.digest, uf: 'reader', draft: { instance: INSTANCE + '/jira', projects: ['TEST'], credentialUf: 'reader' } }, /TOKEN_REQUIRED_FOR_NEW_INSTANCE/],
    [{ action: 'verify', digest: data.digest, uf: 'newbie', draft: { instance: INSTANCE, projects: ['TEST'] } }, /ACCOUNT_NOT_FOUND/],
    [{ action: 'verify', digest: 'f'.repeat(64), uf: 'newbie', draft: { instance: INSTANCE, projects: ['TEST'], token: 'x' } }, /STALE_SETTINGS/],
    [{ action: 'verify', digest: data.digest, uf: 'newbie', draft: { instance: 'ftp://jira-test.invalid', projects: ['TEST'], token: 'x' } }, /INVALID_REQUEST/],
    [{ action: 'verify', digest: data.digest, uf: 'newbie', draft: { instance: INSTANCE, projects: [], token: 'x' } }, /INVALID_REQUEST/],
    [{ action: 'verify', digest: data.digest, uf: 'newbie', draft: { instance: INSTANCE, projects: ['TEST'], token: 'has space' } }, /INVALID_REQUEST/],
    [{ action: 'verify', digest: data.digest, uf: 'newbie', draft: { instance: INSTANCE, projects: ['TEST'], token: 'x', extra: 1 } }, /INVALID_REQUEST/],
    [{ action: 'verify', digest: data.digest, uf: 'bad uf', draft: { instance: INSTANCE, projects: ['TEST'], token: 'x' } }, /INVALID_REQUEST/],
  ]) {
    await assert.rejects(endpoint.verify(body), code);
  }
  assert.equal(await readFile(path, 'utf8'), beforeConfig);
  assert.equal(JSON.stringify([...store.tokens]), beforeTokens);
  assert.equal(store.verified.size, 0);
});

test('a token that cannot be protected fails closed and leaves the configuration untouched', async (t) => {
  const { path, store, save } = await setup(t);
  const endpoint = make({ configPath: path, store });
  const data = await endpoint.snapshot();
  store.protectToken = async () => { throw new Error('DPAPI_UNAVAILABLE'); };
  await assert.rejects(save(data.digest, INSTANCE, ['TEST'], [reader]), /SECRETS_UNAVAILABLE/);
  assert.equal(await readFile(path, 'utf8'), CONFIG_TEMPLATE);
  store.read = async () => { throw new Error('STORE_CORRUPT'); };
  const degraded = await endpoint.snapshot();
  assert.equal(degraded.configured, true);
  assert.equal(degraded.storeError, 'STORE_CORRUPT');
  assert.deepEqual(degraded.accounts, [], 'token state is never guessed');
});

test('a refused save never changes tokens: protection happens first, the store commit last', async (t) => {
  const { path, store, verification, save } = await setup(t);
  const endpoint = make({ configPath: path, store, verify: verification.run });
  let data = await endpoint.snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  const originalCommit = store.commit;
  let commits = 0;
  store.commit = async (change) => { commits++; return originalCommit(change); };
  // Stale digest: tokens are protected but nothing is committed, so the live token stays.
  await assert.rejects(save('f'.repeat(64), INSTANCE, ['TEST'], [{ ...reader, token: 'rotated' }]), /STALE_SETTINGS/);
  assert.equal(commits, 0);
  assert.equal(await store.getToken([...store.tokens.keys()][0]), 't0ken-1');
  // A protector failure on a later account leaves earlier accounts untouched.
  const realProtect = store.protectToken;
  store.protectToken = async (token) => { if (token === 'boom') throw new Error('DPAPI_UNAVAILABLE'); return realProtect(token); };
  await assert.rejects(save(data.digest, INSTANCE, ['TEST'], [{ ...reader, token: 'fine' }, { uf: 'writer', enabled: true, projects: ['TEST'], token: 'boom' }]), /SECRETS_UNAVAILABLE/);
  assert.equal(commits, 0);
  assert.equal(await store.getToken([...store.tokens.keys()][0]), 't0ken-1');
  // A changed deployment path on the same origin or an account scope change invalidates old verification.
  store.protectToken = realProtect;
  await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' });
  assert.equal((await endpoint.snapshot()).accounts[0].verification.status, 'ok');
  data = await save(data.digest, INSTANCE + '/jira', ['TEST'], [{ uf: 'reader', enabled: true, projects: ['TEST'] }]);
  assert.equal(data.accounts[0].verification, null, 'new address: earlier verification is void');
  assert.equal(data.accounts[0].hasToken, false, 'new address: old credential is not carried over');
  data = await save(data.digest, INSTANCE + '/jira', ['TEST'], [{ uf: 'reader', enabled: true, projects: ['TEST'], token: reader.token }]);
  await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' });
  assert.equal(verification.calls.at(-1).instance, INSTANCE + '/jira');
  assert.equal(verification.calls.at(-1).token, reader.token);
  data = await save(data.digest, INSTANCE + '/jira', ['TEST', 'OTHER'], [{ uf: 'reader', enabled: true, projects: ['TEST', 'OTHER'] }]);
  assert.equal(data.accounts[0].verification, null, 'wider projects: the new project was never probed');
  assert.equal(data.accounts[0].hasToken, true, 'the token itself survives metadata changes');
});

test('verification is bound to its exact subject: stored with a digest, shown only while the subject matches', async (t) => {
  const { path, store, verification, save } = await setup(t);
  const endpoint = make({ configPath: path, store, verify: verification.run });
  const binding = (ref, instance, projects) => createHash('sha256')
    .update(JSON.stringify([instance, 'READER', ref, [...projects].sort()])).digest('hex');
  let data = await endpoint.snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  const ref = [...store.tokens.keys()][0];
  const checked = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' });
  assert.deepEqual(checked.accounts[0].verification, { status: 'ok', at: 5, projects: { TEST: true } });
  assert.equal(checked.accounts[0].verification.binding, undefined, 'the binding stays Host-side');
  assert.equal(store.verified.get(ref).binding, binding(ref, INSTANCE, ['TEST']));
  // A legacy or hand-written result without a binding is not trusted as current.
  store.verified.set(ref, { status: 'ok', at: 5, projects: { TEST: true } });
  assert.equal((await endpoint.snapshot()).accounts[0].verification, null, 'an unbound verdict does not describe this subject');
  store.verified.set(ref, { status: 'ok', at: 5, projects: { TEST: true }, binding: binding(ref, INSTANCE, ['TEST']) });
  assert.equal((await endpoint.snapshot()).accounts[0].verification.status, 'ok');
  // A scope change that leaves this account's own projects alone keeps the verdict.
  data = await save(data.digest, INSTANCE, ['TEST', 'OTHER'], [{ uf: 'Reader', enabled: true, projects: ['TEST'] }]);
  assert.equal(data.accounts[0].verification.status, 'ok', 'a UF case change and wider project scope do not change the probed subject');
  assert.equal(store.verified.get(ref).binding, binding(ref, INSTANCE, ['TEST']));
  // Widening this account's own projects is a different subject: invalidated.
  data = await save(data.digest, INSTANCE, ['TEST', 'OTHER'], [{ uf: 'Reader', enabled: true, projects: ['TEST', 'OTHER'] }]);
  assert.equal(data.accounts[0].verification, null, 'the newly added project was never probed');
  data = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'Reader' });
  assert.equal(data.accounts[0].verification.status, 'ok');
  assert.equal(store.verified.get(ref).binding, binding(ref, INSTANCE, ['OTHER', 'TEST']));
});

test('a save whose store commit fails after the file swap isolates old credentials and never leaks old PAT to a new instance', async (t) => {
  const { path, store, verification, endpoint, save } = await setup(t);
  let data = await endpoint.snapshot();
  data = await save(data.digest, INSTANCE, ['TEST'], [reader]);
  data = await endpoint.verify({ action: 'verify', digest: data.digest, uf: 'reader' });
  assert.equal(data.accounts[0].verification.status, 'ok');
  assert.equal(verification.calls.length, 1);
  const originalCommit = store.commit;
  store.commit = async () => { throw new Error('STORE_UNAVAILABLE'); };
  // New Jira address: the configuration file is replaced with a fresh credentialRef, then cleanup fails.
  await assert.rejects(save(data.digest, 'https://jira-new.invalid', ['TEST'], [{ uf: 'reader', enabled: true, projects: ['TEST'] }]), /STORE_UNAVAILABLE/);
  store.commit = originalCommit;
  assert.equal(parseDeploymentConfig(await readFile(path, 'utf8')).instance, 'https://jira-new.invalid', 'the file was already replaced');
  const snap = await endpoint.snapshot();
  assert.equal(snap.instance, 'https://jira-new.invalid');
  assert.equal(snap.accounts[0].verification, null, 'a verdict for the old address is not shown for the new one');
  assert.equal(snap.accounts[0].hasToken, false, 'the new instance uses a fresh ref and cannot read the old instance PAT');
  await assert.rejects(endpoint.verify({ action: 'verify', digest: snap.digest, uf: 'reader' }), /TOKEN_MISSING/);
  assert.equal(verification.calls.length, 1, 'old PAT was NEVER sent to the new instance');
});
