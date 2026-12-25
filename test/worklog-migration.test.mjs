import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createWorklogService, WorklogError } from '../src/worklog-service.mjs';

const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = (n) => `cred:00000000-0000-4000-8000-00000000000${n}`;
const tokens = { uf1: 'SYN-T0KEN-uf1', uf2: 'SYN-T0KEN-uf2' };
const started = (day, clock) => `${day}T${clock}:00.000+0800`;
const json = (body, status = 200) => Response.json(body, { status });
const reasonOf = (code) => (error) => error instanceof WorklogError && error.code === code;
const reasonsOf = (error) => error.detail.rows.map((r) => [r.row, r.reason]);

function fakeJira() {
  const issues = new Map();
  const byId = new Map();
  const writes = [];
  let nextId = 500;
  const hooks = { searchFail: null, searchFilter: null };
  function addIssue(key, { id, subtask = false, typeName = 'Task', assigneeKey = null, summary = null, status = 'Open', estimate = null, parentKey = null } = {}) {
    const issue = { id: String(id), key, project: key.split('-')[0], subtask, typeName, assigneeKey, worklogs: [],
      summary: summary ?? key + ' summary', status, estimate, parentKey };
    issues.set(key, issue); byId.set(issue.id, issue);
    return issue;
  }
  function addWorklog(issue, { authorKey, day, clock, seconds, comment, id, authorDisplay = null }) {
    const row = { id: String(id ?? nextId++), issueId: issue.id, authorKey, authorDisplay, started: started(day, clock), seconds, comment };
    issue.worklogs.push(row);
    return row;
  }
  const wire = (row) => ({ id: row.id, issueId: row.issueId, author: { key: row.authorKey, name: row.authorKey, displayName: row.authorDisplay ?? row.authorKey },
    started: row.started, timeSpentSeconds: row.seconds, comment: row.comment });
  function callerOf(init) {
    const header = init?.headers?.Authorization ?? '';
    if (header.startsWith('Bearer ')) return Object.keys(tokens).find((uf) => tokens[uf] === header.slice(7)) ?? null;
    if (header.startsWith('Basic ')) {
      const [uf, token] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
      return tokens[uf] === token ? uf : null;
    }
    return null;
  }
  const transport = async (url, init = {}) => {
    const caller = callerOf(init);
    if (!caller) return new Response('', { status: 401 });
    assert.ok(url.startsWith(PREFIX + '/'), 'unexpected host ' + url);
    const rest = url.slice(PREFIX.length);
    const method = init.method ?? 'GET';
    const path = rest.split('?')[0];
    if (method === 'GET' && path === '/myself') return json({ key: caller, name: caller, active: true });
    let match;
    if (method === 'GET' && path === '/search') {
      if (hooks.searchFail) return new Response('', { status: hooks.searchFail });
      const jql = new URL(url).searchParams.get('jql') ?? '';
      const keyed = /issuekey in \(([^)]*)\)/.exec(jql);
      const wanted = keyed ? new Set(keyed[1].split(',').map((k) => k.trim().replace(/^"|"$/g, ''))) : null;
      const list = [...issues.values()].filter((i) => (!hooks.searchFilter || hooks.searchFilter(i)) && (!wanted || wanted.has(i.key)));
      return json({ startAt: 0, maxResults: 100, total: list.length, issues: list.map((i) => ({ id: i.id, key: i.key,
        fields: { summary: i.summary, issuetype: { name: i.typeName, subtask: i.subtask }, status: { name: i.status },
          assignee: i.assigneeKey ? { key: i.assigneeKey, name: i.assigneeKey, displayName: i.assigneeKey + ' display' } : null,
          timetracking: i.estimate ? { originalEstimate: i.estimate } : undefined, parent: i.parentKey ? { key: i.parentKey } : undefined,
          worklog: { startAt: 0, maxResults: i.worklogs.length, total: i.worklogs.length, worklogs: i.worklogs.map(wire) } } })) });
    }
    if (method === 'GET' && (match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path))) {
      const issue = issues.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      return json({ id: issue.id, key: issue.key, fields: { project: { key: issue.project },
        issuetype: { id: issue.subtask ? '5' : '2', name: issue.typeName, subtask: issue.subtask },
        assignee: issue.assigneeKey ? { key: issue.assigneeKey, name: issue.assigneeKey } : null,
        summary: issue.key + ' summary', status: { name: 'Open' }, resolution: null } });
    }
    if ((match = /^\/issue\/(\d+)\/worklog$/.exec(path))) {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      if (method === 'GET') {
        const query = new URL(url).searchParams;
        const startAt = Number(query.get('startAt'));
        const size = Number(query.get('maxResults'));
        const total = issue.worklogs.length;
        return json({ startAt, maxResults: Math.min(size, Math.max(1, total - startAt)), total,
          worklogs: issue.worklogs.slice(startAt, startAt + size).map(wire) });
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        assert.ok(Object.keys(body).every((k) => ['comment', 'started', 'timeSpentSeconds'].includes(k)));
        assert.equal(new URL(url).searchParams.get('adjustEstimate'), 'leave');
        const row = addWorklog(issue, { authorKey: caller, started: body.started, day: body.started.slice(0, 10),
          clock: body.started.slice(11, 16), seconds: body.timeSpentSeconds, comment: body.comment ?? '' });
        writes.push({ method, url, body });
        return json(wire(row), 201);
      }
    }
    if ((match = /^\/issue\/(\d+)\/worklog\/(\d+)$/.exec(path))) {
      const issue = byId.get(match[1]);
      const row = issue?.worklogs.find((w) => w.id === match[2]);
      if (!row) return new Response('', { status: 404 });
      if (method === 'GET') return json(wire(row));
      if (method === 'PUT') {
        const body = JSON.parse(init.body);
        row.seconds = body.timeSpentSeconds;
        writes.push({ method, url, body });
        return json(wire(row));
      }
      if (method === 'DELETE') {
        issue.worklogs.splice(issue.worklogs.indexOf(row), 1);
        writes.push({ method, url });
        return new Response(null, { status: 204 });
      }
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { issues, byId, writes, hooks, addIssue, addWorklog, transport };
}

async function rig(t, { profile } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-migrate-'));
  const configPath = join(dir, 'jira.json');
  const profilePath = join(dir, 'profiles.json');
  const calendarPath = join(dir, 'calendar.json');
  const exportsDir = join(dir, 'exports');
  const dbPath = join(dir, 'ledger.sqlite');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST', 'OTHER'], accounts: [
    { uf: 'uf1', credentialRef: REF(1), enabled: true, projects: ['TEST', 'OTHER'] },
    { uf: 'uf2', credentialRef: REF(2), enabled: true, projects: ['TEST'] }] }));
  await writeFile(calendarPath, JSON.stringify({ version: 1, source: 'synthetic', coverage: { from: '2026-01-01', to: '2026-12-31' },
    years: { 2026: { holidays: { '2026-10-01': 'H', '2026-10-02': 'H' }, workdays: { '2026-10-10': 'W' } } } }));
  if (profile) await writeFile(profilePath, JSON.stringify(profile));
  const jira = fakeJira();
  const issue1 = jira.addIssue('TEST-1', { id: 1001, assigneeKey: 'uf1' });
  jira.addIssue('TEST-2', { id: 1002 });
  jira.addWorklog(issue1, { id: 1, authorKey: 'uf1', day: '2026-12-01', clock: '10:00', seconds: 3600, comment: '原始备注' });
  jira.addWorklog(issue1, { id: 2, authorKey: 'uf1', day: '2026-12-02', clock: '10:00', seconds: 1800, comment: '' });
  const store = { getToken: async (ref) => (ref === REF(1) ? tokens.uf1 : ref === REF(2) ? tokens.uf2 : null) };
  let clock = Date.UTC(2026, 11, 23, 2, 0);
  const service = createWorklogService({ configPath, store, dbPath, transport: jira.transport, now: () => clock, ttlMs: 60_000,
    profilePath, calendarPath, exportsDir });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, jira, service, dbPath, profilePath, exportsDir, advance: (ms) => { clock += ms; } };
}

const approval = { request: async () => 'allowed-once' };
const exec = { agent: { id: 'a' }, callId: 'c' };

test('delete freezes the snapshot, verifies absence, and restore rebuilds it with the original comment', async (t) => {
  const { jira, service } = await rig(t);
  const preview = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-1', worklogId: '1' }] });
  assert.equal(preview.rows[0].op, 'delete');
  assert.equal(preview.rows[0].before.comment, '原始备注');
  assert.equal(jira.writes.length, 0);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.deepEqual([done.rows[0].state, done.rows[0].deleted], ['verified', true]);
  assert.deepEqual(jira.writes.map((w) => w.method), ['DELETE']);
  const receipt = service.receipt({ batchId: preview.batchId });
  assert.equal(receipt.restorable, true);
  const restore = await service.previewRestore({ batchId: preview.batchId });
  assert.equal(restore.rows[0].restore, true);
  assert.equal(restore.rows[0].comment, '原始备注');
  assert.equal(restore.rows[0].start_time, '10:00');
  const restored = await service.commitBatch({ batchId: restore.batchId, digest: restore.digest }, { approval, exec });
  assert.equal(restored.status, 'completed');
  assert.equal(jira.issues.get('TEST-1').worklogs.filter((w) => w.comment === '原始备注').length, 1);
  // Empty comments are restored as empty, without a comment field in the body.
  const empty = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-1', worklogId: '2' }] });
  await service.commitBatch({ batchId: empty.batchId, digest: empty.digest }, { approval, exec });
  const again = await service.previewRestore({ batchId: empty.batchId });
  const re = await service.commitBatch({ batchId: again.batchId, digest: again.digest }, { approval, exec });
  assert.equal(re.status, 'completed');
  assert.equal(jira.issues.get('TEST-1').worklogs.filter((w) => w.comment === '').length, 1);
  assert.ok(jira.writes.some((w) => w.method === 'POST' && !('comment' in w.body)));
});

test('restore excludes worklogs that are present again and refuses empty sources', async (t) => {
  const { jira, service } = await rig(t);
  const preview = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-1', worklogId: '1' }] });
  await assert.rejects(service.previewRestore({ batchId: preview.batchId }), reasonOf('RESTORE_EMPTY'));
  await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  jira.addWorklog(jira.issues.get('TEST-1'), { id: 9, authorKey: 'uf1', day: '2026-12-01', clock: '10:00', seconds: 3600, comment: '原始备注' });
  await assert.rejects(service.previewRestore({ batchId: preview.batchId }), reasonOf('RESTORE_EMPTY'));
});

test('range adds expand only calendar workdays and report skipped non-workdays', async (t) => {
  const { service } = await rig(t);
  const preview = await service.previewBatch({ allowWeekdayFallback: false, rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', start: '2026-09-30', end: '2026-10-03', seconds: 3600,
      actuals: { '2026-09-30': { comment: '节前' } } }] });
  assert.equal(preview.rows.length, 1);
  assert.equal(preview.rows[0].day, '2026-09-30');
  assert.deepEqual(preview.skipped.map((s) => s.day), ['2026-10-01', '2026-10-02', '2026-10-03']);
  const weekend = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-2', start: '2026-10-10', end: '2026-10-10', seconds: 1800,
      actuals: { '2026-10-10': { comment: '调休上班' } } }] });
  assert.equal(weekend.rows[0].day, '2026-10-10');
});

test('range outside calendar coverage fails closed unless weekday fallback is explicit', async (t) => {
  const { service } = await rig(t);
  const row = { op: 'add', uf: 'uf1', issue: 'TEST-1', start: '2027-01-04', end: '2027-01-04', seconds: 1800,
    actuals: { '2027-01-04': { comment: '超出范围' } } };
  await assert.rejects(service.previewBatch({ rows: [row] }), reasonOf('CALENDAR_COVERAGE_MISSING'));
  const fallback = await service.previewBatch({ rows: [row], allowWeekdayFallback: true });
  assert.equal(fallback.rows[0].day, '2027-01-04');
});

test('global monthly check sees other issues when enabled and fails closed when incomplete', async (t) => {
  const { jira, service } = await rig(t, { profile: { version: 1, rules: { globalMonthlyCheck: true } } });
  jira.addIssue('TEST-5', { id: 1005 });
  jira.addWorklog(jira.issues.get('TEST-5'), { id: 50, authorKey: 'uf1', day: '2026-12-05', clock: '09:00', seconds: 25200, comment: '别处 7 小时' });
  const error = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-05', startTime: '10:00', seconds: 7200, comment: '会超 8 小时' }] })
    .then(() => null, (e) => e);
  assert.ok(error instanceof WorklogError && error.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(reasonsOf(error), [[1, 'DAILY_LIMIT_EXCEEDED']]);
  jira.hooks.searchFail = 500;
  const incomplete = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-06', startTime: '10:00', seconds: 3600, comment: '搜索失败' }] })
    .then(() => null, (e) => e);
  assert.ok(incomplete instanceof WorklogError && incomplete.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(reasonsOf(incomplete), [[1, 'GLOBAL_CHECK_INCOMPLETE']]);
});

test('without a profile the batch-scope warning stays, so legacy behavior is unchanged', async (t) => {
  const { jira, service } = await rig(t);
  jira.addIssue('TEST-5', { id: 1005 });
  jira.addWorklog(jira.issues.get('TEST-5'), { id: 50, authorKey: 'uf1', day: '2026-12-05', clock: '09:00', seconds: 25200, comment: '别处 7 小时' });
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-05', startTime: '10:00', seconds: 7200, comment: '仅批内可见' }] });
  assert.deepEqual(preview.warnings, ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE']);
});

test('queryWorklogs reads by selector, filters, groups and exports guarded CSV', async (t) => {
  const { jira, service, exportsDir } = await rig(t);
  jira.addWorklog(jira.issues.get('TEST-1'), { id: 7, authorKey: 'uf1', day: '2026-12-03', clock: '09:00', seconds: 900, comment: '=cmd()' });
  // A lone key with by=entry is answered by the issue view (covered in hardening-contract); two keys exercise the entry list.
  const flat = await service.queryWorklogs({ keys: 'TEST-1,TEST-2', by: 'entry', full: true });
  assert.equal(flat.count, 3);
  assert.equal(flat.totalSeconds, 3600 + 1800 + 900);
  assert.ok(flat.rows.some((r) => r.comment === '=cmd()'));
  const byIssue = await service.queryWorklogs({ keys: 'TEST-1', by: 'issue' });
  assert.equal(byIssue.issues.length, 1);
  assert.equal(byIssue.issues[0].totalSeconds, flat.totalSeconds);
  assert.equal(byIssue.issues[0].worklogs[0].comment, undefined);
  const byAuthor = await service.queryWorklogs({ keys: 'TEST-1', by: 'author' });
  assert.equal(byAuthor.authors[0].authorKey, 'uf1');
  const both = await service.queryWorklogs({ keys: 'TEST-1,TEST-2', by: 'issue' });
  assert.equal(both.issueCount, 2);
  assert.deepEqual(both.issuesWithoutWorklog, ['TEST-2']);
  assert.equal(both.issues[0].issue, 'TEST-2');
  assert.equal(both.issues[0].worklogs.length, 0);
  assert.equal(both.totalHours, 1.75);
  const ranged = await service.queryWorklogs({ keys: 'TEST-1,TEST-2', from: '2026-12-02', to: '2026-12-02' });
  assert.equal(ranged.count, 1);
  const exported = await service.queryWorklogs({ keys: 'TEST-1', export: 'csv' });
  assert.equal(exported.export.format, 'csv');
  assert.ok(exported.export.path.startsWith(exportsDir));
  const text = await readFile(exported.export.path, 'utf8');
  assert.match(text, /^issue,project,worklogId/m);
  assert.match(text, /'=cmd\(\)/);
  assert.equal(jira.writes.length, 0);
  await assert.rejects(service.queryWorklogs({ keys: 'NOPE-1', by: 'issue' }), reasonOf('SELECTOR_EMPTY'));
  await assert.rejects(service.queryWorklogs({}), reasonOf('SELECTOR_REQUIRED'));
});

test('another author\'s worklog can be deleted and is restored under its original author', async (t) => {
  const { jira, service } = await rig(t);
  const issue1 = jira.issues.get('TEST-1');
  jira.addWorklog(issue1, { id: 3, authorKey: 'uf2', day: '2026-12-01', clock: '14:00', seconds: 1800, comment: '他人备注' });
  const preview = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-1', worklogId: '3' }] });
  assert.equal(preview.rows[0].state, 'pending', 'a foreign author no longer blocks delete');
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.deepEqual([done.rows[0].state, done.rows[0].deleted], ['verified', true]);
  assert.deepEqual(jira.writes.map((w) => w.method), ['DELETE']);
  const restore = await service.previewRestore({ batchId: preview.batchId });
  assert.equal(restore.rows[0].uf, 'uf2', 'restore re-adds under the original author account');
  assert.equal(restore.rows[0].comment, '他人备注');
  const restored = await service.commitBatch({ batchId: restore.batchId, digest: restore.digest }, { approval, exec });
  assert.equal(restored.status, 'completed');
  assert.equal(issue1.worklogs.find((w) => w.comment === '他人备注').authorKey, 'uf2');
  jira.addWorklog(issue1, { id: 4, authorKey: 'uf9', day: '2026-12-02', clock: '14:00', seconds: 900, comment: '无账号' });
  const orphan = await service.previewBatch({ rows: [{ op: 'delete', uf: 'uf1', issue: 'TEST-1', worklogId: '4' }] });
  await service.commitBatch({ batchId: orphan.batchId, digest: orphan.digest }, { approval, exec });
  await assert.rejects(service.previewRestore({ batchId: orphan.batchId }),
    (e) => e instanceof WorklogError && e.code === 'RESTORE_EMPTY' && e.detail.skipped[0].reason === 'RESTORE_AUTHOR_ACCOUNT_UNAVAILABLE');
});

test('adjusting another author\'s worklog preserves the original author through readback', async (t) => {
  const { jira, service } = await rig(t);
  const issue1 = jira.issues.get('TEST-1');
  jira.addWorklog(issue1, { id: 3, authorKey: 'uf2', day: '2026-12-01', clock: '14:00', seconds: 1800, comment: '他人备注' });
  const preview = await service.previewBatch({ rows: [{ op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '3', seconds: 2700 }] });
  assert.equal(preview.rows[0].state, 'pending');
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  const stored = issue1.worklogs.find((w) => w.id === '3');
  assert.equal(stored.seconds, 2700);
  assert.equal(stored.authorKey, 'uf2');
});

test('query filters by author display name and enriches the by-issue view', async (t) => {
  const { jira, service } = await rig(t);
  const issue1 = jira.issues.get('TEST-1');
  issue1.estimate = '4h';
  jira.addWorklog(issue1, { id: 7, authorKey: 'uf2', authorDisplay: '张三', day: '2026-12-03', clock: '09:00', seconds: 900, comment: 'x' });
  const filtered = await service.queryWorklogs({ keys: 'TEST-1', author: '张三', by: 'entry', full: true });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.rows[0].authorKey, 'uf2');
  assert.equal(filtered.rows[0].authorDisplay, '张三');
  const byIssue = await service.queryWorklogs({ keys: 'TEST-1', by: 'issue' });
  const g = byIssue.issues.find((i) => i.issue === 'TEST-1');
  assert.equal(g.issue_type, 'Task');
  assert.equal(g.status, 'Open');
  assert.equal(g.assignee, 'uf1 display');
  assert.equal(g.original_estimate, '4h');
  assert.equal(g.summary, 'TEST-1 summary');
  assert.equal(g.has_worklog, true);
});

test('runs, holidays and doctor report local state without contacting Jira', async (t) => {
  const { jira, service } = await rig(t);
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-04', startTime: '10:00', seconds: 1800, comment: '记录' }] });
  const runs = await service.runs({ limit: 5 });
  assert.equal(runs.runs[0].batchId, preview.batchId);
  assert.equal(runs.runs[0].kind, 'worklog');
  assert.equal(runs.runs[0].status, 'preview');
  const hol = await service.holidays({ from: '2026-10-01', to: '2026-10-10' });
  assert.ok(hol.holidays.some((d) => d.day === '2026-10-01'));
  assert.ok(hol.workdays.some((d) => d.day === '2026-10-10'));
  const readsBefore = jira.writes.length;
  const doc = await service.doctor({});
  // This rig writes no profiles file, so the doctor is not ok and says why.
  assert.equal(doc.ok, false);
  assert.equal(doc.checks.find((c) => c.name === 'profiles')?.detail, 'PROFILE_NOT_CONFIGURED');
  assert.ok(doc.checks.some((c) => c.name === 'config' && c.ok));
  assert.ok(doc.checks.some((c) => c.name === 'calendar' && c.ok));
  assert.equal(jira.writes.length, readsBefore);
});

test('a crash while approving is finalizable by reconcile and never dispatches', async (t) => {
  const { service, dbPath } = await rig(t);
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-07', startTime: '10:00', seconds: 1800, comment: '卡在审批' }] });
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE batches SET status=? WHERE id=?').run('approving', preview.batchId);
  db.close();
  const reconciled = await service.reconcileBatch({ batchId: preview.batchId });
  assert.equal(reconciled.status, 'unavailable');
  assert.equal(reconciled.outcome, 'APPROVAL_UNKNOWN');
  assert.deepEqual(reconciled.rows.map((r) => [r.state, r.reason]), [['not_executed', 'APPROVAL_UNKNOWN']]);
});

test('a second commit for the same account is refused while a write lock is held', async (t) => {
  const { service, dbPath } = await rig(t);
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-08', startTime: '10:00', seconds: 1800, comment: '锁测试' }] });
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO locks(account, batch_id, acquired_at) VALUES(?,?,?)').run('uf1', 'other-batch', Date.now());
  db.close();
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec }), reasonOf('BATCH_BUSY'));
  assert.equal(service.receipt({ batchId: preview.batchId }).status, 'preview');
});
