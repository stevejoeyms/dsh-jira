import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const dependency = process.argv[2];
if (!dependency) throw new Error("Pass the installed dsh-tools lib/index.js path");
const hook = registerHooks({resolve(specifier, context, next) { return specifier === '@deepseek-ai/dsh-tools' ? {url:pathToFileURL(dependency).href,shortCircuit:true} : next(specifier,context); }});
try {
  const { apply } = await import('./index.mjs');
  const tools = [];
  const routes = [];
  const ctx = {
    tools: { register: (tool) => tools.push(tool) },
    get: () => undefined,
    // Stand-in for the Host web server: capture the one named route this plugin owns.
    inject: (deps, callback) => {
      if (deps[0] === 'skills' || deps[0] === 'connection') return;
      assert.deepEqual(deps, ['webServer']);
      callback({ effect(fn) { fn(); }, webServer: { register(route) { routes.push(route); return () => {}; } } });
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'jira-smoke-'));
  apply(ctx, { configPath: join(dir, 'jira-assistant.json'), dbPath: ':memory:', profilePath: join(dir, 'jira-assistant.profiles.json') });
  assert.deepEqual(tools.map((x) => x.name).sort(), ['jira_commit', 'jira_plan', 'jira_read']);
  const tool = (name) => { const found = tools.find((x) => x.name === name); assert.ok(found, name); return found; };
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'exact');
  assert.equal(routes[0].path, '/jira-assistant/config');
  assert.equal(routes[0].auth, 'required');
  // The route is owner-only: a missing or non-owner Peer is refused before the
  // method is looked at, and an owner still gets the unsupported-method refusal
  // and a seeded template.
  const replies = [];
  const res = {
    writeHead(status, headers) { replies.push({ status, headers, body: undefined }); return res; },
    end(body) { if (typeof body === 'string') replies.at(-1).body = body; },
  };
  const owner = { principal: { kind: 'owner' } };
  const other = { principal: { kind: 'viewer' } };
  await routes[0].handler({ method: 'GET', headers: {} }, res);
  assert.equal(replies.at(-1).status, 403);
  assert.deepEqual(JSON.parse(replies.at(-1).body), { error: 'FORBIDDEN' });
  await routes[0].handler({ method: 'GET', headers: {} }, res, other);
  assert.equal(replies.at(-1).status, 403);
  assert.deepEqual(JSON.parse(replies.at(-1).body), { error: 'FORBIDDEN' });
  await routes[0].handler({ method: 'DELETE', headers: {} }, res, owner);
  assert.equal(replies.at(-1).status, 405);
  assert.equal(replies.at(-1).headers.allow, 'GET, HEAD, POST');
  await routes[0].handler({ method: 'GET', headers: {} }, res, owner);
  const payload = JSON.parse(replies.at(-1).body);
  assert.equal(payload.configured, true);
  assert.equal(payload.created, true);
  assert.deepEqual(payload.accounts, []);
  assert.match(payload.path, /jira-assistant\.json$/);
  // The template grants no access: worklog tools fail closed and never call the network.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  try {
    await assert.rejects(tool('jira_read').execute({ action: 'worklogs', keys: 'DEMO-1' }), /NO_ACCOUNT_FOR_PROJECT.*该项目没有启用中的账号/);
    await assert.rejects(tool('jira_read').execute({ action: 'worklogs' }), /SELECTOR_REQUIRED.*/);
    await assert.rejects(tool('jira_plan').execute({ action: 'worklog', rows: [] }), /INVALID_REQUEST.*参数不符合要求/);
    await assert.rejects(tool('jira_commit').execute({ batchId: randomUUID(), digest: 'a'.repeat(64) }), /BATCH_NOT_FOUND.*找不到这个台账/);
    await assert.rejects(tool('jira_read').execute({ action: 'history', batchId: randomUUID() }), /BATCH_NOT_FOUND.*找不到这个台账/);
    await assert.rejects(tool('jira_plan').execute({ action: 'restore', batchId: randomUUID() }), /BATCH_NOT_FOUND.*找不到这个台账/);
    await assert.rejects(tool('jira_read').execute({ action: 'history', batchId: randomUUID(), reconcile: true }), /BATCH_NOT_FOUND.*找不到这个台账/);
    const runs = JSON.parse(await tool('jira_read').execute({ action: 'history' }));
    assert.deepEqual(runs.runs, []);
    const hol = JSON.parse(await tool('jira_read').execute({ action: 'holidays', year: 2026 }));
    assert.ok(hol.holidays.length > 0);
    // A fresh template has no profiles file, so the doctor must report not-ok with the specific profiles reason.
    const doctor = JSON.parse(await tool('jira_read').execute({ action: 'doctor' }));
    assert.equal(doctor.ok, false);
    assert.equal(doctor.checks.find((x) => x.name === 'profiles')?.detail, 'PROFILE_NOT_CONFIGURED');
  } finally { globalThis.fetch = originalFetch; }
  await rm(dir, { recursive: true, force: true });
  console.log('3 tools and 1 owner-only sidebar config route registered with the installed library');
} finally { hook.deregister(); }
