// Parity-audit regressions (2026-12-23).
// 1) A delete row cached an empty worklog list during the commit-time recheck, so a
//    later add row on the same issue was validated against no existing worklogs and
//    could silently exceed the daily 8h cap.
// 2) A selector that only partly resolved (typo in one epic key) reported no warning,
//    so a read query looked like "no worklogs" and a transition batch silently
//    covered fewer issues than the user asked for.
// 3) The model-facing tool contract has to advertise every row op and batch parameter
//    the services already implement.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorklogService } from '../src/worklog-service.mjs';
import { createIssueService } from '../src/issue-service.mjs';

const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = (n) => `cred:00000000-0000-4000-8000-00000000000${n}`;
const TOKEN = 'SYN-T0KEN-uf1';
const started = (day, clock) => `${day}T${clock}:00.000+0800`;
const json = (body, status = 200) => Response.json(body, { status });
const approval = { request: async () => 'allowed-once' };
const exec = { agent: { id: 'a' }, callId: 'c' };

function fakeJira() {
  const issues = new Map();   // key -> { id, key, project, subtask, typeName, parentKey, epicLink, assigneeKey }
  const worklogs = [];        // { id, issueId, authorKey, started, seconds, comment }
  const writes = [];
  let nextWorklog = 900;
  const byId = (id) => [...issues.values()].find((i) => i.id === id);
  function addIssue(key, { id, typeName = 'Task', subtask = false, parentKey = null, epicLink = null, assigneeKey = null } = {}) {
    const issue = { key, id: String(id), project: key.split('-')[0], typeName, subtask, parentKey, epicLink, assigneeKey };
    issues.set(key, issue);
    return issue;
  }
  function addWorklog({ id, issueKey, authorKey, day, clock, seconds, comment }) {
    const row = { id: String(id), issueId: issues.get(issueKey).id, authorKey, started: started(day, clock), seconds, comment };
    worklogs.push(row);
    return row;
  }
  const wire = (row) => ({ id: row.id, issueId: row.issueId, author: { key: row.authorKey, name: row.authorKey },
    started: row.started, timeSpentSeconds: row.seconds, comment: row.comment });
  const fieldsOf = (issue) => ({ project: { key: issue.project },
    issuetype: { id: issue.subtask ? '5' : '2', name: issue.typeName, subtask: issue.subtask },
    assignee: issue.assigneeKey ? { key: issue.assigneeKey, name: issue.assigneeKey } : null,
    summary: issue.key + ' summary', status: { name: 'Open' }, resolution: null,
    ...(issue.parentKey ? { parent: { key: issue.parentKey } } : {}),
    ...(issue.epicLink ? { customfield_10006: issue.epicLink } : {}) });
  const paged = (list, query) => {
    const startAt = Number(query.get('startAt') ?? 0);
    const size = Number(query.get('maxResults') ?? 50);
    return { startAt, maxResults: size, total: list.length, rows: list.slice(startAt, startAt + size) };
  };
  const transport = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    if (!url.startsWith(PREFIX + '/')) throw new Error('unexpected host ' + url);
    const query = new URL(url).searchParams;
    const path = url.slice(PREFIX.length).split('?')[0];
    if (method === 'GET' && path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    if (method === 'GET' && path === '/search') {
      const jql = query.get('jql') ?? '';
      const keys = /issuekey in \(([^)]*)\)/.exec(jql)?.[1]?.split(',').map((k) => k.trim()).filter(Boolean);
      let list;
      if (keys) list = keys.map((k) => issues.get(k)).filter(Boolean);
      else {
        const wanted = [...jql.matchAll(/(?:parent|"Epic Link") in \(([^)]*)\)/g)]
          .flatMap((m) => m[1].split(',').map((k) => k.trim()).filter(Boolean));
        list = [...issues.values()].filter((i) => wanted.includes(i.parentKey) || wanted.includes(i.epicLink));
      }
      const page = paged(list, query);
      return json({ startAt: page.startAt, maxResults: page.maxResults, total: page.total,
        issues: page.rows.map((i) => ({ id: i.id, key: i.key, fields: fieldsOf(i) })) });
    }
    const single = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path);
    if (method === 'GET' && single) {
      const issue = issues.get(single[1]);
      if (!issue) return new Response('', { status: 404 });
      return json({ id: issue.id, key: issue.key, fields: fieldsOf(issue) });
    }
    const list_ = /^\/issue\/(\d+)\/worklog$/.exec(path);
    if (list_) {
      const rows = worklogs.filter((w) => w.issueId === list_[1]);
      if (method === 'GET') {
        const page = paged(rows, query);
        return json({ startAt: page.startAt, maxResults: page.maxResults, total: page.total, worklogs: page.rows.map(wire) });
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        const row = addWorklog({ id: nextWorklog++, issueKey: byId(list_[1]).key, authorKey: 'uf1',
          day: body.started.slice(0, 10), clock: body.started.slice(11, 16), seconds: body.timeSpentSeconds, comment: body.comment ?? '' });
        writes.push({ method, url });
        return json(wire(row), 201);
      }
    }
    const trans = /^\/issue\/(\d+)\/transitions$/.exec(path);
    if (method === 'GET' && trans) {
      return json({ transitions: [{ id: '11', name: 'Start Progress', to: { name: 'In Progress' }, fields: {} }] });
    }
    const one = /^\/issue\/(\d+)\/worklog\/(\d+)$/.exec(path);
    if (one) {
      const row = worklogs.find((w) => w.issueId === one[1] && w.id === one[2]);
      if (!row) return new Response('', { status: 404 });
      if (method === 'GET') return json(wire(row));
      if (method === 'DELETE') {
        worklogs.splice(worklogs.indexOf(row), 1);
        writes.push({ method, url });
        return new Response(null, { status: 204 });
      }
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { issues, worklogs, writes, addIssue, addWorklog, transport };
}

async function rig(t, { profile } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-parity-'));
  const configPath = join(dir, 'jira.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF(1), enabled: true, projects: ['TEST'] }] }));
  if (profile) await writeFile(join(dir, 'profiles.json'), JSON.stringify(profile));
  const jira = fakeJira();
  jira.addIssue('TEST-1', { id: '1001', typeName: 'Epic' });
  jira.addIssue('TEST-2', { id: '1002', typeName: 'Story', parentKey: 'TEST-1', epicLink: 'TEST-1', assigneeKey: 'uf1' });
  const store = { getToken: async (ref) => (ref === REF(1) ? TOKEN : null) };
  const service = createWorklogService({ configPath, store, dbPath: ':memory:', transport: jira.transport,
    profilePath: join(dir, 'profiles.json'), calendarPath: join(dir, 'missing-calendar.json'),
    exportsDir: join(dir, 'exports'), ttlMs: 60_000 });
  const issueService = createIssueService({ configPath, store, dbPath: ':memory:', transport: jira.transport,
    profilePath: join(dir, 'profiles.json'), ttlMs: 60_000 });
  t.after(() => { service.close(); issueService.close(); return rm(dir, { recursive: true, force: true }); });
  return { jira, service, issueService };
}

test('commit-time recheck still counts existing worklogs when a delete row comes first', async (t) => {
  const { jira, service } = await rig(t);
  jira.addWorklog({ id: 1, issueKey: 'TEST-2', authorKey: 'uf1', day: '2026-12-01', clock: '10:00', seconds: 3600, comment: '原始备注' });
  const preview = await service.previewBatch({ rows: [
    { op: 'delete', uf: 'uf1', issue: 'TEST-2', worklogId: '1' },
    { op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-01', startTime: '20:00', seconds: 7 * 3600, comment: '当天实际工作' }] });
  assert.equal(preview.rows.length, 2);
  // Two more hours for the same author and day appear while the ledger waits.
  jira.addWorklog({ id: 77, issueKey: 'TEST-2', authorKey: 'uf1', day: '2026-12-01', clock: '14:00', seconds: 2 * 3600, comment: '他人补记' });
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'paused');
  assert.equal(done.rows[1].reason, 'DAILY_LIMIT_EXCEEDED');
  assert.equal(done.rows[0].state, 'not_executed');
  assert.equal(jira.writes.length, 0);
  assert.deepEqual(jira.worklogs.map((w) => w.id).sort(), ['1', '77']);
});

test('recheck keeps the daily cap honest for a delete-only batch (no extra failures)', async (t) => {
  const { jira, service } = await rig(t);
  jira.addWorklog({ id: 1, issueKey: 'TEST-2', authorKey: 'uf1', day: '2026-12-01', clock: '10:00', seconds: 3600, comment: '原始备注' });
  const preview = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-2', worklogId: '1' }] });
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.deepEqual(jira.writes.map((w) => w.method), ['DELETE']);
  assert.equal(jira.worklogs.length, 0);
});

test('query reports a selector that only partly resolved instead of a smaller answer', async (t) => {
  const { jira, service } = await rig(t);
  jira.addWorklog({ id: 5, issueKey: 'TEST-2', authorKey: 'uf1', day: '2026-12-01', clock: '10:00', seconds: 3600, comment: '真实工作' });
  const result = await service.queryWorklogs({ epics: 'TEST-1,TEST-404' });
  assert.equal(result.count, 1);
  const warning = (result.warnings ?? []).find((w) => w.reason === 'EPIC_NOT_FOUND');
  assert.ok(warning, 'missing epic key is reported');
  assert.deepEqual(warning.keys, ['TEST-404']);
});

test('transition preview carries the selector shortfall onto the frozen plan', async (t) => {
  const { issueService } = await rig(t, { profile: { version: 1, custom_fields: { epic_link: 'customfield_10006' },
    projects: { TEST: { workflow: { status_chain: ['Open', 'In Progress'] } } } } });
  const preview = await issueService.previewTransition({ uf: 'uf1', epics: 'TEST-1,TEST-404', to: 'In Progress' });
  assert.equal(preview.rows.length, 2);
  assert.ok(preview.warnings.includes('EPIC_NOT_FOUND'), JSON.stringify(preview.warnings));
});

// Contract drift guard: every implemented row op and batch parameter has to appear in
// the declared tool schema, otherwise the model cannot discover the capability.
const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8');
const block = (name) => {
  const start = source.indexOf(`name: '${name}'`);
  assert.ok(start > 0, name + ' is registered');
  return source.slice(start, source.indexOf('ctx.tools.register', start + 1));
};

test('declared tool parameters cover the capabilities the services implement', () => {
  const worklogs = block('jira_preview_worklogs');
  for (const needle of ['"op":"delete"', '"start":"YYYY-MM-DD"', 'actuals', 'allowWeekdayFallback']) {
    assert.ok(worklogs.includes(needle), 'jira_preview_worklogs must document ' + needle);
  }
  const issue = block('jira_preview_issue');
  for (const key of ['count:', 'sources:', 'estimate:', 'items:', 'issues:', 'useChain:', 'keys:', 'epics:', 'jql:', 'project:', 'extraJql:']) {
    assert.ok(issue.includes('\n      ' + key), 'jira_preview_issue must declare ' + key);
  }
});
