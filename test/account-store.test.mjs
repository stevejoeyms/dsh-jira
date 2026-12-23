import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAccountStore } from '../src/account-store.mjs';

const REF = 'cred:00000000-0000-4000-8000-000000000001';
const protect = (text) => 'E:' + [...text].reverse().join('');
const unprotect = (text) => [...text.slice(2)].reverse().join('');
async function setup(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'secrets.json');
  return { dir, path, store: createAccountStore({ path, protect, unprotect, ...overrides }) };
}

test('tokens are stored only in protected form and follow their reference', async (t) => {
  const { dir, path, store } = await setup(t);
  assert.deepEqual(await store.read(), { refs: [], verified: {} });
  assert.equal(await store.getToken(REF), null);
  await store.setToken(REF, 's3cret-令牌');
  const onDisk = await readFile(path, 'utf8');
  assert.doesNotMatch(onDisk, /s3cret|令牌/);
  assert.equal(await store.getToken(REF), 's3cret-令牌');
  assert.deepEqual(await store.read(), { refs: [REF], verified: {} });
  await store.setVerified(REF, { status: 'ok', at: 7, projects: { TEST: true } });
  assert.deepEqual((await store.read()).verified, { [REF]: { status: 'ok', at: 7, projects: { TEST: true } } });
  await store.setToken(REF, 'rotated');
  assert.deepEqual(await store.read(), { refs: [REF], verified: {} }, 'a new token clears the previous verification');
  await store.removeToken(REF);
  assert.deepEqual(await store.read(), { refs: [], verified: {} });
  assert.deepEqual(await readdir(dir), ['secrets.json'], 'no temporary files left behind');
});

test('invalid input, a broken file and an unusable protector fail closed', async (t) => {
  const { path, store } = await setup(t);
  const broken = await setup(t, { protect: () => { throw new Error('DPAPI_UNAVAILABLE'); } });
  await assert.rejects(broken.store.setToken(REF, 'x'), /SECRETS_UNAVAILABLE/);
  assert.deepEqual(await broken.store.read(), { refs: [], verified: {} }, 'nothing persisted');
  await assert.rejects(store.setToken('cred:nope', 'x'), /INVALID_TOKEN/);
  await assert.rejects(store.setToken(REF, ''), /INVALID_TOKEN/);
  await assert.rejects(store.setToken(REF, 'a b'), /INVALID_TOKEN/);
  await assert.rejects(store.getToken('../x'), /INVALID_TOKEN/);
  await assert.rejects(store.setVerified(REF, { status: 'maybe', at: 1 }), /INVALID_VERIFICATION/);
  await writeFile(path, '{"version":1,"secrets":{"x":1}}');
  await assert.rejects(store.read(), /STORE_CORRUPT/);
  await writeFile(path, 'not json');
  await assert.rejects(store.getToken(REF), /STORE_CORRUPT/);
  assert.throws(() => createAccountStore({ path: 'x' }), /STORE_NOT_CONFIGURED/);
});
