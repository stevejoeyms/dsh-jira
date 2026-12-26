import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { skip, test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Resolve DSH packages from the installed Desktop runtime (machine-local pointer, not packaged).
const root = existsSync(new URL('../dsh-runtime.local.json', import.meta.url))
  ? JSON.parse(readFileSync(new URL('../dsh-runtime.local.json', import.meta.url), 'utf8')).root : undefined;

if (!root) {
  test('Desktop runtime not configured', { skip: 'dsh-runtime.local.json not configured' }, () => {});
} else {
  const cache = new Map();
  registerHooks({ resolve(specifier, context, next) {
    const m = /^@deepseek-ai\/([a-z0-9-]+)(\/.*)?$/.exec(specifier);
    if (!m) return next(specifier, context);
    const dir = root + '/' + m[1];
    let entry = cache.get(dir);
    if (!entry) {
      const pkg = JSON.parse(readFileSync(dir + '/package.json', 'utf8'));
      const target = m[2] ? pkg.exports[m[2]] : (pkg.exports?.['.']?.default ?? pkg.exports?.['.'] ?? pkg.main);
      entry = pathToFileURL(dir + '/' + (typeof target === 'string' ? target : target.default)).href;
      cache.set(dir, entry);
    }
    return { url: entry, shortCircuit: true };
  } });
  const { Context } = await import('@deepseek-ai/cordis');
  const { JiraAssistantSettings, SERVICE_KEY } = await import('../src/settings-service.mjs');

  async function setup(t) {
    const ctx = new Context();
    let current;                       // what a Gateway-derived Context would carry
    ctx.accessor('invocation', { get: () => current });
    const writes = [];
    const settings = { snapshot: async () => ({ digest: 'a'.repeat(64), accounts: [{ uf: 'demo', enabled: true }] }),
      disableAccount: async (...args) => { writes.push(args); return { digest: 'b'.repeat(64), accounts: [{ uf: 'demo', enabled: false }] }; } };
    const service = new JiraAssistantSettings(ctx, { settings });
    return { service, writes, as: (invocation) => { current = invocation; } };
  }
  const owner = { peer: { principal: { kind: 'owner' } }, signal: undefined };
  const stranger = { peer: { principal: { kind: 'other' } }, signal: undefined };

  test('Gateway binding and Remote markers describe exactly the two endpoints', async t => {
    const { service } = await setup(t);
    assert.equal(service.typertRemote.service, service);
    assert.equal(service.typertRemote.serviceKey, SERVICE_KEY);
    assert.equal(service.typertRemote.namespace, SERVICE_KEY);
    const marker = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), '@deepseek-ai/dsh-typert-protocol/remote-methods').value;
    assert.deepEqual(marker.methods.map(m => [m.method, m.invocation.kind]), [['snapshot', 'direct'], ['disable', 'direct']]);
  });

  test('in-process callers throw; other principals get a structured denial; nothing reaches settings', async t => {
    const { service, writes, as } = await setup(t);
    as(undefined);
    await assert.rejects(service.snapshot(), /NOT_REMOTE_CALL/);
    await assert.rejects(service.disable({ digest: 'a'.repeat(64), uf: 'demo' }), /NOT_REMOTE_CALL/);
    for (const invocation of [stranger, { peer: { principal: { kind: 'admin' } } }, { peer: {} }, {}]) {
      as(invocation);
      assert.deepEqual(await service.snapshot(), { ok: false, code: 'SETTINGS_ACCESS_DENIED' });
      assert.deepEqual(await service.disable({ digest: 'a'.repeat(64), uf: 'demo' }), { ok: false, code: 'SETTINGS_ACCESS_DENIED' });
    }
    assert.deepEqual(writes, []);
    as(owner);
    for (const input of [null, {}, { digest: 'a'.repeat(64) }, { digest: 'a'.repeat(64), uf: 'demo', token: 'x' }, { digest: 'a'.repeat(64), uf: 'demo', role: 'admin' }]) {
      await assert.rejects(service.disable(input), /INVALID_SETTINGS_ACTION/);
    }
    assert.deepEqual(writes, []);
  });

  test('owner Peer over the Gateway reaches the settings bridge with current file semantics', async t => {
    const { service, writes, as } = await setup(t);
    as(owner);
    const view = await service.snapshot();
    assert.deepEqual(view, { ok: true, data: { digest: 'a'.repeat(64), accounts: [{ uf: 'demo', enabled: true }] } });
    const done = await service.disable({ digest: view.data.digest, uf: 'demo' });
    assert.equal(done.data.accounts[0].enabled, false);
    assert.deepEqual(writes, [['a'.repeat(64), 'demo']]);
    assert.equal('digest' in Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'snapshot'), false);
  });
}