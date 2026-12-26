import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJiraRest, createJiraWorklogWriter, JiraRestError } from '../src/jira-rest.mjs';

const base = 'https://synthetic.invalid/jira';
const prefix = base + '/rest/api/2';
const issuePath = '/issue/TEST-1?fields=project,issuetype,assignee,summary,status,resolution';
const listPath = '/issue/1001/worklog';
const singlePath = listPath + '/81';
const started = '2026-11-23T09:00:00.000+0800';
const me = { key: 'JIRAUSER10000', active: true, name: 'fake', emailAddress: 'fake-private', self: 'ignored' };
const issue = { id: '1001', key: 'TEST-1', fields: { project: { key: 'TEST', name: 'ignored' },
  issuetype: { id: '5', name: 'Sub-task', subtask: true, iconUrl: 'ignored' },
  assignee: me, description: 'ignored' } };
const worklog = { id: '81', issueId: '1001', started, timeSpentSeconds: 3600,
  author: me, comment: '  合成 🧪\n', self: 'ignored', visibility: { value: 'ignored' } };
const clean = { id: '81', issue: 'TEST-1', authorKey: me.key, authorName: 'fake', started, seconds: 3600, comment: worklog.comment };
const json = (body, init) => Response.json(body, init);
const error = (code) => (e) => e instanceof JiraRestError && e.code === code && e.message === code && !e.cause;
const page = (startAt, maxResults, total, worklogs) => ({ startAt, maxResults, total, worklogs });

function rig(route, overrides = {}) {
  const calls = [];
  const options = { baseUrl: base + '/', authorization: 'Bearer fake-only', projects: ['TEST'], expectedUserKey: me.key,
    transport(url, init) {
      calls.push({ url, ...init });
      const reply = route?.(url.slice(prefix.length), init);
      if (reply !== undefined) return reply;
      if (url === prefix + '/myself') return json(me);
      if (url === prefix + issuePath) return json(issue);
      if (url === prefix + singlePath && init.method === 'GET') return json(worklog);
      throw new Error('Unapproved fixture endpoint: ' + url);
    }, ...overrides };
  return { options, calls, rest: createJiraRest(options) };
}

// Approved reader sees only allowlisted fields and never dispatches mutations.
test('verified reader uses exact scoped REST v2 templates and returns projected DTOs', async () => {
  const { rest, calls, options } = rig((path) => {
    if (path === '/project/TEST') return json({ key: 'TEST', id: '110', lead: me });
    if (path === '/mypermissions?projectId=110&permissions=BROWSE_PROJECTS') {
      return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true, description: 'ignored' } } });
    }
  }, { authorizeWrite: () => true });
  options.projects.push('FOREIGN');
  assert.deepEqual(await rest.myself(), { key: me.key });
  assert.deepEqual(await rest.scope('TEST'), { projectKey: 'TEST', browse: true });
  assert.deepEqual(await rest.issue('TEST-1'), { id: '1001', key: 'TEST-1', projectKey: 'TEST',
    issueType: { id: '5', name: 'Sub-task', subtask: true }, assigneeKey: me.key, summary: null, status: null, resolution: null });
  assert.deepEqual(await rest.getWorklog('TEST-1', '81'), clean);
  assert.deepEqual(Object.keys(rest).sort(), ['createmeta', 'getComment', 'getWorklog', 'issue', 'issueFields', 'listFields', 'listProjects', 'listWorklogs', 'myself', 'scope', 'search', 'searchWorklogAggregate', 'transitions'].sort());
  assert.deepEqual(calls.map(({ url }) => url), ['/myself', '/myself', '/project/TEST',
    '/mypermissions?projectId=110&permissions=BROWSE_PROJECTS', '/myself', issuePath, '/myself', issuePath, singlePath]
    .map((path) => prefix + path));
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'manual');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.cache, 'no-store');
    assert.deepEqual(call.headers, { Accept: 'application/json', Authorization: 'Bearer fake-only' });
    assert.equal(call.body, undefined);
  }
  await assert.rejects(rest.scope('FOREIGN'), error('PROJECT_OUT_OF_SCOPE'));
});

test('out-of-scope and noncanonical route inputs fail before transport', async () => {
  const { rest, calls, options } = rig();
  for (const bad of ['OUT-1', 'test-1', 'TEST-1\n', 'TEST-1?fields=*', 'TEST-1/../X', 'TEST-01']) {
    await assert.rejects(rest.issue(bad), error('ISSUE_OUT_OF_SCOPE'));
  }
  for (const bad of ['0', '01', 81, '81\n', '../82', '81?adjustEstimate=auto']) {
    await assert.rejects(rest.getWorklog('TEST-1', bad), error('INVALID_WORKLOG_ID'));
  }
  for (const baseUrl of [base + '\n', 'ftp://synthetic.invalid', 'https://a@synthetic.invalid', base + '/..',
    base + '/%2e', base + '/x?y', base + '#', base + '//x', base + '\\x']) {
    assert.throws(() => createJiraRest({ ...options, baseUrl }), error('INVALID_BASE_URL'));
  }
  assert.throws(() => createJiraRest({ ...options, authorization: 'Bearer fake\n' }), error('INVALID_CONNECTION'));
  assert.throws(() => createJiraRest({ ...options, limits: { maxPages: 51 } }), error('INVALID_LIMITS'));
  assert.equal(calls.length, 0);
});

test('different or inactive Jira identity, project alias and denied browse fail closed', async () => {
  for (const body of [{ ...me, key: 'other' }, { ...me, active: false }, { name: me.key, active: true }]) {
    const { rest, calls } = rig((path) => path === '/myself' ? json(body) : undefined);
    await assert.rejects(rest.listWorklogs('TEST-1'), error('IDENTITY_MISMATCH'));
    assert.equal(calls.length, 1);
  }
  const denied = rig((path) => {
    if (path === '/project/TEST') return json({ key: 'TEST', id: '110' });
    if (path.startsWith('/mypermissions?')) return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: false } } });
  });
  await assert.rejects(denied.rest.scope('TEST'), error('PROJECT_ACCESS_DENIED'));
  const moved = rig((path) => path === issuePath ? json({ ...issue, key: 'OUT-1' }) : undefined);
  await assert.rejects(moved.rest.getWorklog('TEST-1', '81'), error('INVALID_RESPONSE'));
  assert.equal(moved.calls.length, 2);
});

test('configured UF matches the Jira login name ignoring case while author and assignee use the opaque Jira user key', async () => {
  const { rest } = rig(undefined, { expectedUserKey: 'fake' });
  assert.deepEqual(await rest.myself(), { key: me.key });
  assert.equal((await rest.issue('TEST-1')).assigneeKey, me.key);
  assert.equal((await rest.getWorklog('TEST-1', '81')).authorKey, me.key);
  // Jira Data Center reports the login name in lower case (e.g. uf123456); the UF may be typed in upper case.
  const cased = rig((path) => path === '/myself' ? json({ ...me, name: 'FAKE' }) : undefined, { expectedUserKey: 'fake' });
  assert.deepEqual(await cased.rest.myself(), { key: me.key });
  for (const body of [{ ...me, name: 'someone-else' }, { ...me, active: false }, { ...me, key: 'JIRAUSER1', name: 'fake2' }]) {
    const other = rig((path) => path === '/myself' ? json(body) : undefined, { expectedUserKey: 'fake' });
    await assert.rejects(other.rest.myself(), error('IDENTITY_MISMATCH'));
  }
});

test('writer authorizes and verifies the Jira user key from /myself when the UF is the login name', async () => {
  const actions = [];
  const { options } = rig((path, init) => {
    if (init.method === 'POST') return json({ ...worklog, id: '82' }, { status: 201 });
    if (init.method === 'PUT') return json({ ...worklog, timeSpentSeconds: 7200 });
  }, { expectedUserKey: 'fake' });
  const writer = createJiraWorklogWriter({ ...options, authorizeWrite: async (action) => { actions.push(action); return true; } });
  assert.deepEqual(await writer.createWorklog({ issue: 'TEST-1', started, seconds: 3600, comment: worklog.comment }), { id: '82' });
  assert.equal(actions[0].userKey, me.key);
  assert.deepEqual(await writer.adjustWorklog({ issue: 'TEST-1', id: '81', seconds: 7200 }), { id: '81' });
  assert.equal(actions[1].userKey, me.key);
});

test('single-worklog validates ID, issue, author key, and bounded exact text', async () => {
  for (const row of [{ id: '82' }, { issueId: '1002' }, { author: { name: me.key } },
    { comment: 'x'.repeat(4097) }, { comment: 'x\u202e' }, { comment: { type: 'doc' } },
    { started: '2026-02-30T09:00:00.000+0800' }, { timeSpentSeconds: '3600' }]) {
    const { rest } = rig((path) => path === singlePath ? json({ ...worklog, ...row }) : undefined);
    await assert.rejects(rest.getWorklog('TEST-1', '81'), error('INVALID_RESPONSE'));
  }
});

test('worklog paging follows validated offsets and supports server caps and empty collections', async () => {
  const { rest, calls } = rig((path) => {
    if (path === listPath + '?startAt=0&maxResults=2') return json(page(0, 1, 2, [worklog]));
    if (path === listPath + '?startAt=1&maxResults=2') return json(page(1, 1, 2, [{ ...worklog, id: '82' }]));
  }, { limits: { pageSize: 2 } });
  assert.deepEqual(await rest.listWorklogs('TEST-1'), { complete: true, rows: [clean, { ...clean, id: '82' }] });
  assert.equal(calls.length, 4);
  const empty = rig((path) => path.startsWith(listPath + '?') ? json(page(0, 50, 0, [])) : undefined);
  assert.deepEqual(await empty.rest.listWorklogs('TEST-1'), { complete: true, rows: [] });
});

test('worklog paging accepts a server that ignores page size and returns the whole collection at once', async () => {
  // Observed on a real Jira Data Center deployment: requesting maxResults=50 returns
  // all 72 rows with startAt=0 and maxResults=72, ignoring the requested page size.
  const rows = Array.from({ length: 72 }, (_, i) => ({ ...worklog, id: String(100 + i) }));
  const { rest, calls } = rig((path) => {
    if (path.startsWith(listPath + '?')) return json(page(0, 72, 72, rows));
  });
  const logs = await rest.listWorklogs('TEST-1');
  assert.equal(logs.complete, true);
  assert.equal(logs.rows.length, 72);
  assert.equal(calls.filter(({ url }) => url.startsWith(prefix + listPath)).length, 1);
  // The single response still has to satisfy every row-level validation rule.
  const dup = rig((path) => {
    if (path.startsWith(listPath + '?')) return json(page(0, 72, 72, rows.map(() => ({ ...worklog, id: '81' }))));
  });
  await assert.rejects(dup.rest.listWorklogs('TEST-1'), error('INCOMPLETE_PAGINATION'));
  const invalid = rig((path) => {
    if (path.startsWith(listPath + '?')) return json(page(0, 72, 72, rows.map((row, i) => i ? row : { ...row, comment: null })));
  });
  await assert.rejects(invalid.rest.listWorklogs('TEST-1'), error('INVALID_RESPONSE'));
});

test('default response budget covers a full 500-row worklog collection from such a server', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ ...worklog, id: String(1000 + i), comment: 'x'.repeat(600) }));
  const { rest } = rig((path) => {
    if (path.startsWith(listPath + '?')) return json(page(0, 500, 500, rows));
  });
  const logs = await rest.listWorklogs('TEST-1');
  assert.equal(logs.rows.length, 500);
  assert.equal(logs.complete, true);
});

test('pagination rejects drift, duplicate IDs, truncation, contradictory end flags, and budget exhaustion', async () => {
  const good = page(1, 1, 2, [{ ...worklog, id: '82' }]);
  for (const [change, limits, code] of [
    [{ total: 3 }, {}, 'INCOMPLETE_PAGINATION'], [{ startAt: 0 }, {}, 'INCOMPLETE_PAGINATION'],
    [{ worklogs: [worklog] }, {}, 'INCOMPLETE_PAGINATION'], [{ worklogs: [] }, {}, 'INCOMPLETE_PAGINATION'],
    [{ isLast: false }, {}, 'INCOMPLETE_PAGINATION'], [{ maxResults: 0 }, {}, 'INCOMPLETE_PAGINATION'],
    [{ maxResults: 2 }, {}, 'INCOMPLETE_PAGINATION'], [null, { maxPages: 1 }, 'PAGE_BUDGET'],
    [null, { maxRows: 1 }, 'ROW_BUDGET'],
  ]) {
    const { rest, calls } = rig((path) => {
      if (path === listPath + '?startAt=0&maxResults=1') return json(page(0, 1, 2, [worklog]));
      if (path === listPath + '?startAt=1&maxResults=1') return json({ ...good, ...change });
    }, { limits: { pageSize: 1, ...limits } });
    await assert.rejects(rest.listWorklogs('TEST-1'), error(code));
    assert.equal(calls.length, change === null ? 3 : 4);
  }
});

test('never retries or follows transport status, redirect, or exceptions; errors are sanitized', async () => {
  const redirected = json(me);
  Object.defineProperty(redirected, 'redirected', { value: true });
  const rehosted = json(me);
  Object.defineProperty(rehosted, 'url', { value: 'https://other.invalid/' });
  for (const [resp, code] of [
    [new Response('sensitive', { status: 302, headers: { Location: 'https://other.invalid/' } }), 'REDIRECT_BLOCKED'],
    [redirected, 'REDIRECT_BLOCKED'], [rehosted, 'REDIRECT_BLOCKED'],
    [json({ errorMessages: ['private authentication failure'] }, { status: 429 }), 'HTTP_FAILURE'],
    [new Response('private login page', { headers: { 'Content-Type': 'text/html' } }), 'INVALID_RESPONSE'],
    [new Response('{private malformed JSON', { headers: { 'Content-Type': 'application/json' } }), 'INVALID_RESPONSE'],
    [null, 'TRANSPORT_FAILURE'],
  ]) {
    const { rest, calls } = rig(() => { if (resp === null) throw Error('Bearer fake-only'); return resp; });
    await assert.rejects(rest.myself(), error(code));
    assert.equal(calls.length, 1);
  }
});

test('enforces streaming response and cumulative byte limits, aborts timed-out calls', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(40)); },
    cancel() { canceled = true; },
  });
  const big = rig(() => new Response(stream, { headers: { 'Content-Type': 'application/json' } }), { limits: { maxResponseBytes: 32 } });
  await assert.rejects(big.rest.myself(), error('BYTE_BUDGET'));
  assert.equal(canceled, true);
  const short = rig(undefined, { limits: { maxTotalBytes: Buffer.byteLength(JSON.stringify(me)) + 10 } });
  await assert.rejects(short.rest.issue('TEST-1'), error('BYTE_BUDGET'));
  const timeout = rig(() => new Promise(() => {}), { limits: { timeoutMs: 30 } });
  await assert.rejects(timeout.rest.myself(), error('TIME_BUDGET'));
  assert.equal(timeout.calls.length, 1);
  assert.equal(timeout.calls[0].signal.aborted, true);
});

test('Host must authorize exact POST and in-place PUT; writes keep estimates and forward only fixed body fields', async () => {
  const writes = [];
  const { calls, options } = rig((path, init) => {
    if (init.method === 'POST') {
      writes.push(path);
      assert.deepEqual(JSON.parse(init.body), { started, timeSpentSeconds: 3600, comment: worklog.comment });
      return json({ ...worklog, id: '82' }, { status: 201 });
    }
    if (init.method === 'PUT') {
      writes.push(path);
      assert.deepEqual(JSON.parse(init.body), { started, comment: worklog.comment, timeSpentSeconds: 7200 });
      return json({ ...worklog, timeSpentSeconds: 7200 });
    }
  });
  assert.throws(() => createJiraWorklogWriter(options), error('WRITE_NOT_CONFIGURED'));
  const ticket = {};
  const approvals = new Set(['add', 'adjust']);
  const writer = createJiraWorklogWriter({ ...options, authorizeWrite(action, grantingTicket) {
    assert.equal(Object.isFrozen(action), true);
    assert.equal(action.baseUrl, base);
    assert.equal(action.userKey, me.key);
    assert.equal(action.issue, 'TEST-1');
    assert.equal(action.issueId, '1001');
    assert.equal(action.estimate, 'leave');
    if (action.op === 'adjust') {
      assert.equal(Object.isFrozen(action.before), true);
      assert.deepEqual(action.before, clean);
    }
    return grantingTicket === ticket && approvals.delete(action.op);
  } });
  const add = { issue: 'TEST-1', started, seconds: 3600, comment: worklog.comment, author: 'imposter', estimate: 'auto' };
  await assert.rejects(writer.createWorklog(add), error('WRITE_NOT_AUTHORIZED'));
  assert.deepEqual(writes, []);
  assert.deepEqual(await writer.createWorklog(add, ticket), { id: '82' });
  await assert.rejects(writer.createWorklog(add, ticket), error('WRITE_NOT_AUTHORIZED'));
  assert.deepEqual(await writer.adjustWorklog({ issue: 'TEST-1', id: '81', seconds: 7200, started: 'ignored' }, ticket), { id: '81' });
  assert.deepEqual(writes, [listPath + '?adjustEstimate=leave', singlePath + '?adjustEstimate=leave']);
  assert.equal(calls.filter((call) => call.method !== 'GET').length, 2);
  assert.equal(calls.at(-1).redirect, 'manual');
});

test('timeout stops a pending grant from dispatching later; dispatched timeout is uncertain', async () => {
  let approve;
  const grant = new Promise((resolve) => { approve = resolve; });
  const add = { issue: 'TEST-1', started, seconds: 3600, comment: 'synthetic actual' };
  const pending = rig(undefined, { limits: { timeoutMs: 75 } });
  const waiting = createJiraWorklogWriter({ ...pending.options, authorizeWrite: () => grant });
  await assert.rejects(waiting.createWorklog(add, {}), error('TIME_BUDGET'));
  approve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pending.calls.map((c) => c.method), ['GET', 'GET']);

  const dispatched = rig((_path, init) => init.method === 'POST' ? new Promise(() => {}) : undefined,
    { limits: { timeoutMs: 75 } });
  const writer = createJiraWorklogWriter({ ...dispatched.options, authorizeWrite: () => true });
  await assert.rejects(writer.createWorklog(add, {}), error('WRITE_OUTCOME_UNKNOWN'));
  assert.deepEqual(dispatched.calls.map((c) => c.method), ['GET', 'GET', 'POST']);
  assert.equal(dispatched.calls.at(-1).signal.aborted, true);
});

test('post-dispatch errors are ambiguous; out-of-scope and unchanged-duration writes never dispatch', async () => {
  for (const outcome of [() => { throw Error('lost connection'); },
    () => new Response(null, { status: 403 }), () => json({ ...worklog, comment: 'changed' }),
    () => json({ ...worklog, id: '82', timeSpentSeconds: 7200 })]) {
    const { calls, options } = rig((_path, init) => init.method === 'PUT' ? outcome() : undefined);
    const writer = createJiraWorklogWriter({ ...options, authorizeWrite: () => true });
    await assert.rejects(writer.adjustWorklog({ issue: 'TEST-1', id: '81', seconds: 7200 }), error('WRITE_OUTCOME_UNKNOWN'));
    assert.equal(calls.filter((c) => c.method !== 'GET').length, 1);
  }
  const { calls, options } = rig();
  const writer = createJiraWorklogWriter({ ...options, authorizeWrite: () => assert.fail('Unexpected authorization') });
  await assert.rejects(writer.adjustWorklog({ issue: 'OUT-1', id: '81', seconds: 7200 }), error('ISSUE_OUT_OF_SCOPE'));
  assert.equal(calls.length, 0);
  // Ownership is relaxed: a foreign author no longer blocks adjust, but an unchanged duration is refused before dispatch.
  await assert.rejects(writer.adjustWorklog({ issue: 'TEST-1', id: '81', seconds: 3600 }), error('INVALID_OLD_VALUE'));
  assert.ok(calls.every((c) => c.method === 'GET'));
});
