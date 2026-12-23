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
    inject: (deps, callback) => { assert.deepEqual(deps, ['webServer']); callback({ effect(fn) { fn(); },
      webServer: { register(route) { routes.push(route); return () => {}; } } }); },
  };
  const dir = await mkdtemp(join(tmpdir(), 'jira-smoke-'));
  apply(ctx, { configPath: join(dir, 'jira-assistant.json'), dbPath: ':memory:' });
  assert.deepEqual(tools.map((x) => x.name), ['jira_query_issue', 'jira_preview_worklogs', 'jira_commit_worklogs', 'jira_receipt', 'jira_reconcile_worklogs']);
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
    await assert.rejects(tools[0].execute({ issue: 'DEMO-1' }), /NO_ACCOUNT_FOR_PROJECT.*该项目没有启用中的账号/);
    await assert.rejects(tools[1].execute({ rows: [] }), /INVALID_REQUEST.*参数不符合要求/);
    await assert.rejects(tools[2].execute({ batchId: randomUUID(), digest: 'a'.repeat(64) }), /BATCH_NOT_FOUND.*找不到这个台账/);
    await assert.rejects(tools[3].execute({ batchId: randomUUID() }), /BATCH_NOT_FOUND.*找不到这个台账/);
    await assert.rejects(tools[4].execute({ batchId: randomUUID() }), /BATCH_NOT_FOUND.*找不到这个台账/);
  } finally { globalThis.fetch = originalFetch; }
  await rm(dir, { recursive: true, force: true });
  console.log('5 worklog tools and 1 owner-only sidebar config route registered with the installed library');
} finally { hook.deregister(); }
