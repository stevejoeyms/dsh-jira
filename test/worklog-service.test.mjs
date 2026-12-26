import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorklogService, WorklogError } from '../src/worklog-service.mjs';

const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = (n) => `cred:00000000-0000-4000-8000-00000000000${n}`;
const tokens = { uf1: 'SYN-T0KEN-uf1', uf2: 'SYN-T0KEN-uf2' };
const started = (day, clock) => `${day}T${clock}:00.000+0800`;
const json = (body, status = 200) => Response.json(body, { status });
const reasonOf = (code) => (error) => error instanceof WorklogError && error.code === code;
const reasonsOf = (error) => error.detail.rows.map((r) => [r.row, r.reason]);

// Scripted Jira REST v2 double. It implements only the endpoints the approved
// reader/writer contract uses and records every mutation so tests can assert
// that previews, refusals and reconciliation never write.
function fakeJira(keyOf = (uf) => uf) {
  const issues = new Map();
  const byId = new Map();
  const writes = [];
  let nextId = 100;
  const hooks = { beforePost: null, afterPost: null, readbackFailures: 0, onRead: null };
  function addIssue(key, { id, subtask, typeName, assigneeKey }) {
    const issue = { id: String(id), key, project: key.split('-')[0], subtask, typeName, assigneeKey, worklogs: [] };
    issues.set(key, issue); byId.set(issue.id, issue);
    return issue;
  }
  function addWorklog(issue, { authorKey, day, clock, seconds, comment, id }) {
    const row = { id: String(id ?? nextId++), issueId: issue.id, authorKey, started: started(day, clock), seconds, comment };
    issue.worklogs.push(row);
    return row;
  }
  const wire = (row) => ({ id: row.id, issueId: row.issueId, author: { key: keyOf(row.authorKey), name: row.authorKey },
    started: row.started, timeSpentSeconds: row.seconds, comment: row.comment });
  function callerOf(init) {
    const header = init?.headers?.Authorization ?? '';
    if (header.startsWith('Bearer ')) {
      const token = header.slice(7);
      return Object.keys(tokens).find((uf) => tokens[uf] === token) ?? null;
    }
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
    if (hooks.onRead && method === 'GET') hooks.onRead(url, init);
    if (method === 'GET' && path === '/myself') return json({ key: keyOf(caller), name: caller, active: true });
    let match;
    if (method === 'GET' && (match = /^\/project\/([A-Z][A-Z0-9_]*)$/.exec(path))) {
      return json({ key: match[1], id: String(1000 + match[1].length) });
    }
    if (method === 'GET' && (match = /^\/mypermissions$/.exec(path))) {
      return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } });
    }
    if (method === 'GET' && (match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path))) {
      const issue = issues.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      return json({ id: issue.id, key: issue.key, fields: { project: { key: issue.project },
        issuetype: { id: issue.subtask ? '5' : '2', name: issue.typeName, subtask: issue.subtask },
        assignee: issue.assigneeKey ? { key: keyOf(issue.assigneeKey), name: issue.assigneeKey } : null } });
    }
    if ((match = /^\/issue\/(\d+)\/worklog$/.exec(path))) {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      if (method === 'GET') {
        const query = new URL(url).searchParams;
        const startAt = Number(query.get('startAt'));
        const size = Number(query.get('maxResults'));
        const total = issue.worklogs.length;
        const slice = issue.worklogs.slice(startAt, startAt + size);
        return json({ startAt, maxResults: Math.min(size, Math.max(1, total - startAt)), total, worklogs: slice.map(wire) });
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['comment', 'started', 'timeSpentSeconds']);
        assert.equal(new URL(url).searchParams.get('adjustEstimate'), 'leave');
        hooks.beforePost?.(issue, body);
        const row = addWorklog(issue, { authorKey: caller, started: body.started, day: body.started.slice(0, 10),
          clock: body.started.slice(11, 16), seconds: body.timeSpentSeconds, comment: body.comment });
        writes.push({ method, url, body });
        hooks.afterPost?.(issue, row);
        return json(wire(row), 201);
      }
    }
    if ((match = /^\/issue\/(\d+)\/worklog\/(\d+)$/.exec(path))) {
      const issue = byId.get(match[1]);
      const row = issue?.worklogs.find((w) => w.id === match[2]);
      if (!row) return new Response('', { status: 404 });
      if (method === 'GET') {
        if (hooks.readbackFailures > 0 && hooks.readbackArmed) { hooks.readbackFailures--; return new Response('', { status: 503 }); }
        return json(wire(row));
      }
      if (method === 'PUT') {
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['comment', 'started', 'timeSpentSeconds']);
        assert.equal(new URL(url).searchParams.get('adjustEstimate'), 'leave');
        row.seconds = body.timeSpentSeconds;
        row.started = body.started;
        row.comment = body.comment;
        writes.push({ method, url, body });
        return json(wire(row));
      }
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { issues, byId, writes, hooks, addIssue, addWorklog, transport };
}

async function rig(t, { mutateConfig, keyOf } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-worklog-'));
  const configPath = join(dir, 'jira.json');
  const config = { version: 1, instance: INSTANCE, projects: ['TEST', 'OTHER'], accounts: [
    { uf: 'uf1', credentialRef: REF(1), enabled: true, projects: ['TEST', 'OTHER'] },
    { uf: 'uf2', credentialRef: REF(2), enabled: true, projects: ['TEST'] },
    { uf: 'uf3', credentialRef: REF(3), enabled: false, projects: ['TEST'] },
    { uf: 'uf4', credentialRef: REF(4), enabled: true, projects: ['TEST'] }] };
  if (mutateConfig) mutateConfig(config);
  await writeFile(configPath, JSON.stringify(config));
  const jira = fakeJira(keyOf);
  const test1 = jira.addIssue('TEST-1', { id: 1001, subtask: true, typeName: 'Sub-task', assigneeKey: 'uf1' });
  jira.addIssue('TEST-2', { id: 1002, subtask: false, typeName: 'Epic', assigneeKey: null });
  jira.addIssue('OTHER-3', { id: 1003, subtask: true, typeName: 'Sub-task', assigneeKey: 'uf2' });
  jira.addIssue('TEST-4', { id: 1004, subtask: true, typeName: 'Sub-task', assigneeKey: 'someone' });
  jira.addWorklog(test1, { id: 1, authorKey: 'uf1', day: '2026-12-01', clock: '09:00', seconds: 3600, comment: '既有工时' });
  jira.addWorklog(test1, { id: 2, authorKey: 'uf2', day: '2026-12-01', clock: '11:00', seconds: 1800, comment: '其他人工时' });
  jira.addWorklog(jira.issues.get('TEST-2'), { id: 3, authorKey: 'uf2', day: '2026-12-01', clock: '13:00', seconds: 1800, comment: '他人日志' });
  const store = { getToken: async (ref) => { const found = Object.entries({ [REF(1)]: 'uf1', [REF(2)]: 'uf2' }).find(([r]) => r === ref); return found ? tokens[found[1]] : null; } };
  let clock = Date.UTC(2026, 11, 23, 2, 0);
  const service = createWorklogService({ configPath, store, dbPath: join(dir, 'ledger.sqlite'), transport: jira.transport, now: () => clock, ttlMs: 60_000,
    profilePath: join(dir, 'no-profiles.json') });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, configPath, jira, service, store, advance: (ms) => { clock += ms; } };
}

test('preview freezes a ledger with zero Jira writes and returns the rows a human can review', async (t) => {
  const { jira, service } = await rig(t);
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 5400, comment: '实现 Jira 助手' },
    { op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 5400 }] });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.synthetic, false);
  assert.match(preview.batchId, /^[0-9a-f-]{36}$/);
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.equal(preview.rows.length, 2);
  assert.deepEqual(preview.rows[0], { n: 1, op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', start_time: '10:00',
    before: null, seconds: 5400, worklogId: null, comment: '实现 Jira 助手', estimate: 'leave', state: 'pending', reason: null, createdId: null });
  assert.equal(preview.rows[1].before.seconds, 3600);
  assert.equal(preview.rows[1].seconds, 5400);
  assert.equal(preview.rows[1].day, '2026-12-01');
  assert.equal(preview.rows[1].estimate, 'leave');
  assert.deepEqual(preview.warnings, ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE']);
  assert.equal(jira.writes.length, 0, 'preview never writes');
  assert.equal(jira.issues.get('TEST-1').worklogs.length, 2);
  const receipt = service.receipt({ batchId: preview.batchId });
  assert.equal(receipt.status, 'preview');
  assert.equal(receipt.rows[0].state, 'pending');
  assert.doesNotMatch(JSON.stringify(preview), /cred:|T0KEN/);
});

test('preview refuses account problems before any Jira call and freezes no batch', async (t) => {
  const { dir, jira, service } = await rig(t);
  let reads = 0;
  jira.hooks.onRead = () => { reads++; };
  const error = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf2', issue: 'OTHER-3', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '越权项目' },
    { op: 'add', uf: 'uf3', issue: 'TEST-1', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '已停用' },
    { op: 'add', uf: 'uf4', issue: 'TEST-1', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '无令牌' },
    { op: 'add', uf: 'nobody', issue: 'TEST-1', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '未配置' }] }).then(() => null, (e) => e);
  assert.ok(error instanceof WorklogError && error.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(reasonsOf(error), [[1, 'OUT_OF_SCOPE'], [2, 'ACCOUNT_DISABLED'], [3, 'TOKEN_MISSING'], [4, 'ACCOUNT_NOT_FOUND']]);
  assert.equal(reads, 0, 'account checks never contact Jira');
  assert.equal(jira.writes.length, 0);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes('ledger')), []);
});

test('preview refuses mismatched subtask assignees for adds; another author\'s worklog may be deleted', async (t) => {
  const { dir, jira, service } = await rig(t);
  const error = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-4', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '非本人子任务' },
    { op: 'delete', uf: 'uf1', issue: 'TEST-2', worklogId: '3' }] }).then(() => null, (e) => e);
  assert.ok(error instanceof WorklogError && error.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(reasonsOf(error), [[1, 'ASSIGNEE_MISMATCH']]);
  assert.equal(jira.writes.length, 0);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes('ledger')), []);
});

test('preview refuses duplicate, same-duration and 8h violations with per-row reasons and no batch', async (t) => {
  const { dir, jira, service } = await rig(t);
  const error = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-01', startTime: '15:00', seconds: 3600, comment: ' 既有工时 ' },
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-01', startTime: '15:00', seconds: 27000, comment: '超限' },
    { op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 3600 }] }).then(() => null, (e) => e);
  assert.ok(error instanceof WorklogError && error.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(reasonsOf(error), [[1, 'DUPLICATE_WORKLOG'], [2, 'DAILY_LIMIT_EXCEEDED'], [3, 'SAME_DURATION']]);
  assert.equal(jira.writes.length, 0);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes('ledger')), []);
});

test('preview validates the draft shape strictly before touching Jira', async (t) => {
  const { service } = await rig(t);
  const cases = [
    { rows: [] }, { rows: 'x' }, { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 3600, comment: 'ok', extra: 1 }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'test-1', day: '2026-12-02', seconds: 3600, comment: 'ok' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-02-30', seconds: 3600, comment: 'ok' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 0, comment: 'ok' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 28801, comment: 'ok' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 3600, comment: '   ' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 3600, comment: 'a\u202eb' }] },
    { rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '25:00', seconds: 3600, comment: 'ok' }] },
    { rows: [{ op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '01', seconds: 1800 }] },
    { rows: [{ op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 1800, comment: 'not allowed' }] },
    { rows: Array.from({ length: 51 }, () => ({ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', seconds: 60, comment: 'x' })) },
    { rows: [], extra: true },
  ];
  for (const input of cases) await assert.rejects(service.previewBatch(input), reasonOf('INVALID_REQUEST'), JSON.stringify(input));
  await assert.rejects(async () => service.receipt({ batchId: 'x' }), reasonOf('INVALID_REQUEST'));
});

test('commit without approval channel, with rejection, cancelled, thrown request or wrong digest writes nothing', async (t) => {
  const { jira, service } = await rig(t);
  const row = { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: '待写入' };
  const calls = [];
  const approvalFor = (result) => ({ calls, request: async (req) => { calls.push(req); if (result instanceof Error) throw result; return result; } });
  const exec = { agent: { id: 'agent-1' }, callId: 'call-1', signal: undefined };

  let preview = await service.previewBatch({ rows: [row] });
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: 'f'.repeat(64) }, { approval: approvalFor('allowed-once'), exec }), reasonOf('DIGEST_MISMATCH'));
  const noChannel = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { exec });
  assert.equal(noChannel.status, 'unavailable');
  assert.equal(noChannel.outcome, 'unavailable');
  assert.equal(calls.length, 0, 'no approval request without an approval service');
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval: approvalFor('allowed-once'), exec }), reasonOf('BATCH_NOT_PENDING'));
  assert.equal(jira.writes.length, 0);

  preview = await service.previewBatch({ rows: [row] });
  const rejected = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval: approvalFor('rejected'), exec });
  assert.equal(rejected.status, 'rejected');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, exec.agent);
  assert.equal(calls[0].toolName, 'jira_commit');
  assert.equal(calls[0].callId, 'call-1');
  assert.ok(calls[0].reason.includes(preview.batchId.slice(0, 8)));
  assert.ok(calls[0].displayReason.en.includes(preview.batchId.slice(0, 8)));
  assert.ok(calls[0].displayReason.zh.includes('仅提交此版本'));
  assert.equal(jira.writes.length, 0);
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval: approvalFor('allowed-once'), exec }), reasonOf('BATCH_NOT_PENDING'));

  for (const [answer, status] of [['cancelled', 'cancelled'], [new Error('outside an open turn'), 'unavailable'], ['weird', 'unavailable']]) {
    const one = await service.previewBatch({ rows: [row] });
    const result = await service.commitBatch({ batchId: one.batchId, digest: one.digest }, { approval: approvalFor(answer), exec });
    assert.equal(result.status, status, String(answer));
    assert.equal(jira.writes.length, 0);
  }
  // No agent means no approval request and no write.
  preview = await service.previewBatch({ rows: [row] });
  const agentless = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval: approvalFor('allowed-once'), exec: {} });
  assert.equal(agentless.status, 'unavailable');
  assert.equal(jira.writes.length, 0);
});

test('commit is single-use, honours expiry and config changes, and native approval grants exactly the frozen rows', async (t) => {
  const { configPath, jira, service, advance } = await rig(t);
  const approval = { calls: 0, request: async () => { approval.calls++; return 'allowed-once'; } };
  const exec = { agent: { id: 'agent-1' }, callId: 'call-1' };
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 5400, comment: '实现 Jira 助手' },
    { op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 5400 }] });
  const receipt = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.outcome, 'completed');
  assert.equal(approval.calls, 1);
  assert.deepEqual(receipt.rows.map((r) => [r.n, r.state, typeof r.createdId]), [[1, 'verified', 'string'], [2, 'verified', 'string']]);
  assert.equal(jira.writes.length, 2);
  assert.deepEqual(jira.writes[0], { method: 'POST', url: `${PREFIX}/issue/1001/worklog?adjustEstimate=leave`,
    body: { started: '2026-12-02T10:00:00.000+0800', timeSpentSeconds: 5400, comment: '实现 Jira 助手' } });
  assert.deepEqual(jira.writes[1], { method: 'PUT', url: `${PREFIX}/issue/1001/worklog/1?adjustEstimate=leave`,
    body: { started: '2026-12-01T09:00:00.000+0800', comment: '既有工时', timeSpentSeconds: 5400 } });
  const stored = jira.issues.get('TEST-1').worklogs;
  assert.equal(stored.length, 3);
  assert.equal(stored.find((w) => w.id === '1').seconds, 5400);
  assert.equal(stored.find((w) => w.id === String(receipt.rows[0].createdId)).comment, '实现 Jira 助手');
  assert.doesNotMatch(JSON.stringify(receipt), /cred:|T0KEN/);
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec }), reasonOf('BATCH_NOT_PENDING'));
  assert.equal(approval.calls, 1, 'a consumed batch never asks for approval again');

  // Expiry: nothing is asked or written once the ledger is stale.
  const expiring = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '到点作废' }] });
  advance(61_000);
  await assert.rejects(service.commitBatch({ batchId: expiring.batchId, digest: expiring.digest }, { approval, exec }), reasonOf('BATCH_EXPIRED'));
  assert.equal(approval.calls, 1);
  assert.equal((await service.receipt({ batchId: expiring.batchId })).status, 'expired');
  assert.equal(jira.writes.length, 2);

  // Configuration changed after preview: the approval is no longer valid.
  const stale = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-04', startTime: '09:00', seconds: 1800, comment: '配置变化' }] });
  const changed = JSON.parse(await readFile(configPath, 'utf8')); changed.projects = ['TEST', 'OTHER', 'EXTRA'];
  await writeFile(configPath, JSON.stringify(changed));
  await assert.rejects(service.commitBatch({ batchId: stale.batchId, digest: stale.digest }, { approval, exec }), reasonOf('CONFIG_CHANGED'));
  assert.equal(approval.calls, 1);
  assert.equal(jira.writes.length, 2);
  assert.equal((await service.receipt({ batchId: stale.batchId })).status, 'stale');
});

test('Jira Data Center user keys: UF is the login name, while ownership, readback and reconcile compare the Jira key', async (t) => {
  const keys = { uf1: 'JIRAUSER10001', uf2: 'JIRAUSER10002' };
  const { jira, service } = await rig(t, { keyOf: (uf) => keys[uf] ?? uf });
  jira.addIssue('TEST-9', { id: 1009, subtask: true, typeName: 'Sub-task', assigneeKey: 'uf2' });
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'agent-1' }, callId: 'call-1' };
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 5400, comment: 'Jira DC 键值' },
    { op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 5400 },
    { op: 'add', uf: 'uf2', issue: 'TEST-9', day: '2026-12-02', startTime: '10:00', seconds: 1800, comment: '他人子任务' }] });
  assert.equal(preview.rows.length, 3);
  const receipt = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(receipt.rows.map((r) => r.state), ['verified', 'verified', 'verified']);
  assert.equal(jira.writes.length, 3, 'one write per frozen row');
  // Adjusting another author's worklog is allowed; readback preserves the original Jira key, not the acting UF.
  const foreign = await service.previewBatch({ rows: [{ op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '2', seconds: 2700 }] });
  assert.equal(foreign.rows[0].before.seconds, 1800);
  assert.equal(foreign.rows[0].state, 'pending', 'a foreign author no longer blocks the adjust');
  const foreignDone = await service.commitBatch({ batchId: foreign.batchId, digest: foreign.digest }, { approval, exec });
  assert.equal(foreignDone.status, 'completed');
  assert.equal(foreignDone.rows[0].state, 'verified');
  const stored = jira.issues.get('TEST-1').worklogs.find((w) => w.id === '2');
  assert.equal(stored.seconds, 2700);
  assert.equal(stored.authorKey, 'uf2', 'the original author is preserved');
  assert.equal(jira.writes.length, 4);
});

test('a concurrent second commit loses the claim and rows are only written after approval', async (t) => {
  const { jira, service } = await rig(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let asked = 0;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const approval = { request: async () => { asked++; entered(); await gate; return 'allowed-once'; } };
  const exec = { agent: { id: 'a' }, callId: 'c' };
  const preview = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: '并发' }] });
  const first = service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  // Wait until the first commit holds the claim and is waiting for approval;
  // setImmediate alone can race the config file read and let the second win.
  await waiting;
  assert.equal(jira.writes.length, 0, 'nothing is written while approval is pending');
  const second = service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec }).then(() => null, (e) => e);
  const error = await second;
  assert.ok(error instanceof WorklogError && error.code === 'BATCH_NOT_PENDING');
  release();
  const result = await first;
  assert.equal(result.status, 'completed');
  assert.equal(asked, 1);
  assert.equal(jira.writes.length, 1);
});

test('an uncertain outcome pauses remaining rows and replays nothing; reconcile only reads Jira', async (t) => {
  const { jira, service } = await rig(t);
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'a' }, callId: 'c' };
  const rows = [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: '可能已写入' },
    { op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-02', startTime: '10:00', seconds: 1800, comment: '未执行' }];
  // The POST is stored by Jira, then the connection drops: outcome unknown.
  jira.hooks.afterPost = () => { throw new Error('ECONNRESET'); };
  let preview = await service.previewBatch({ rows });
  const paused = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  jira.hooks.afterPost = null;
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.rows.map((r) => [r.state, r.reason]), [['unknown', 'WRITE_OUTCOME_UNKNOWN'], ['not_executed', 'BATCH_PAUSED']]);
  assert.equal(jira.writes.length, 1);
  const writesBeforeReconcile = jira.writes.length;
  const reconciled = await service.reconcileBatch({ batchId: preview.batchId });
  assert.equal(reconciled.status, 'reconciled');
  assert.deepEqual(reconciled.rows.map((r) => [r.state, r.reason, Boolean(r.createdId)]), [['verified', 'RECONCILED_FOUND', true], ['not_executed', 'BATCH_PAUSED', false]]);
  assert.equal(jira.writes.length, writesBeforeReconcile, 'reconciliation never writes');
  assert.equal(reconciled.rows[1].state, 'not_executed', 'a paused row is not retried by reconciliation');

  // Transport throws before Jira stored the row: reconcile marks it not applied, and a fresh ledger can retry it.
  jira.hooks.beforePost = () => { throw new Error('ECONNREFUSED'); };
  preview = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '未到达' }] });
  const absent = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  jira.hooks.beforePost = null;
  assert.equal(absent.status, 'paused');
  assert.equal(absent.rows[0].state, 'unknown');
  const after = await service.reconcileBatch({ batchId: preview.batchId });
  assert.equal(after.status, 'reconciled');
  assert.deepEqual([after.rows[0].state, after.rows[0].reason], ['not_applied', 'RECONCILED_ABSENT']);
  const writesNow = jira.writes.length;
  const retry = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '未到达' }] });
  const done = await service.commitBatch({ batchId: retry.batchId, digest: retry.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(jira.writes.length, writesNow + 1, 'a new approved batch is required for the retry');
  assert.equal(jira.issues.get('TEST-2').worklogs.length, 2, 'fixture worklog plus the approved retry');
});

test('a failed readback after a write becomes unknown with the created id and reconciles by reading it', async (t) => {
  const { jira, service } = await rig(t);
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'a' }, callId: 'c' };
  jira.hooks.readbackArmed = true;
  jira.hooks.readbackFailures = 1;
  // The first single-worklog GET is the writer's pre-dispatch old-value read; arm only after it.
  let writeSeen = false;
  jira.hooks.beforePost = () => { writeSeen = true; };
  const preview = await service.previewBatch({ rows: [{ op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '回读失败' }] });
  jira.hooks.readbackArmed = false;
  // Fail the readback specifically: the writer validates the POST response itself,
  // then our independent getWorklog fails once.
  jira.hooks.beforePost = () => { writeSeen = true; jira.hooks.readbackArmed = true; };
  const paused = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(writeSeen, true);
  assert.equal(paused.status, 'paused');
  assert.deepEqual([paused.rows[0].state, paused.rows[0].reason], ['unknown', 'READBACK_FAILED']);
  assert.equal(typeof paused.rows[0].createdId, 'string');
  const writes = jira.writes.length;
  const reconciled = await service.reconcileBatch({ batchId: preview.batchId });
  assert.equal(reconciled.rows[0].state, 'verified');
  assert.equal(reconciled.rows[0].reason, 'RECONCILED_FOUND');
  assert.equal(reconciled.status, 'completed');
  assert.equal(jira.writes.length, writes);
});

test('an old value that changed after preview stops the row before dispatch; nothing is written', async (t) => {
  const { jira, service } = await rig(t);
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'a' }, callId: 'c' };
  const preview = await service.previewBatch({ rows: [
    { op: 'adjust', uf: 'uf1', issue: 'TEST-1', worklogId: '1', seconds: 5400 },
    { op: 'add', uf: 'uf1', issue: 'TEST-2', day: '2026-12-03', startTime: '09:00', seconds: 1800, comment: '后续行' }] });
  jira.issues.get('TEST-1').worklogs.find((w) => w.id === '1').seconds = 3000;
  const paused = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.rows.map((r) => [r.state, r.reason]), [['failed', 'OLD_VALUE_CHANGED'], ['not_executed', 'BATCH_PAUSED']]);
  assert.equal(jira.writes.length, 0, 'the changed old value never reaches a PUT');
});

test('commit duplicate check is scoped to the same day', async (t) => {
  const { jira, service } = await rig(t);
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'agent-1' }, callId: 'call-1' };
  // TEST-1 already has uf1 3600s '既有工时' on 2026-12-01; adding the same
  // signature on another day must not be treated as a duplicate.
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: '既有工时' }] });
  assert.equal(preview.status, 'preview');
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.equal(jira.writes.length, 1);
});

test('commit rechecks daily totals, duplicates and subtask ownership against current Jira state', async (t) => {
  const { jira, service } = await rig(t);
  const approval = { request: async () => 'allowed-once' };
  const exec = { agent: { id: 'agent-1' }, callId: 'call-1' };
  const test1 = jira.issues.get('TEST-1');

  // Someone adds 7.5h on the same day after preview: the frozen 1h row would exceed 8h.
  const daily = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: '并发补记' }] });
  jira.addWorklog(test1, { id: 50, authorKey: 'uf1', day: '2026-12-02', clock: '09:00', seconds: 27000, comment: '别人刚加' });
  const over = await service.commitBatch({ batchId: daily.batchId, digest: daily.digest }, { approval, exec });
  assert.equal(over.status, 'paused');
  assert.deepEqual(over.rows.map((r) => [r.state, r.reason]), [['failed', 'DAILY_LIMIT_EXCEEDED']]);
  assert.equal(jira.writes.length, 0);

  // A matching worklog for the same author and day appears after preview.
  const dup = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-05', startTime: '08:00', seconds: 3600, comment: '同日重复' }] });
  jira.addWorklog(test1, { id: 51, authorKey: 'uf1', day: '2026-12-05', clock: '08:00', seconds: 3600, comment: '同日重复' });
  const duplicated = await service.commitBatch({ batchId: dup.batchId, digest: dup.digest }, { approval, exec });
  assert.equal(duplicated.status, 'paused');
  assert.deepEqual(duplicated.rows.map((r) => [r.state, r.reason]), [['failed', 'DUPLICATE_WORKLOG']]);
  assert.equal(jira.writes.length, 0);

  // The assigned user changes after preview: the subtask is no longer this account's.
  const owned = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-04', startTime: '09:00', seconds: 1800, comment: '归属变化' }] });
  test1.assigneeKey = 'someone';
  const reassigned = await service.commitBatch({ batchId: owned.batchId, digest: owned.digest }, { approval, exec });
  assert.equal(reassigned.status, 'paused');
  assert.deepEqual(reassigned.rows.map((r) => [r.state, r.reason]), [['failed', 'ASSIGNEE_MISMATCH']]);
  assert.equal(jira.writes.length, 0);

  // Rows are applied in order: when the second row breaks the daily limit, the
  // first row is not written either.
  test1.assigneeKey = 'uf1';
  const pair = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-06', startTime: '09:00', seconds: 3600, comment: '第一行' },
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-06', startTime: '11:00', seconds: 3600, comment: '第二行' }] });
  jira.addWorklog(test1, { id: 52, authorKey: 'uf1', day: '2026-12-06', clock: '08:00', seconds: 25200, comment: '预览后的 7 小时' });
  const ordered = await service.commitBatch({ batchId: pair.batchId, digest: pair.digest }, { approval, exec });
  assert.equal(ordered.status, 'paused');
  assert.deepEqual(ordered.rows.map((r) => [r.state, r.reason]), [['not_executed', 'BATCH_PAUSED'], ['failed', 'DAILY_LIMIT_EXCEEDED']]);
  assert.equal(jira.writes.length, 0, 'a later row failure prevents every write');
});

test('queryIssue reads only, returns projected issue and worklogs, and fails closed without a scoped account', async (t) => {
  const { jira, service } = await rig(t);
  const result = await service.queryIssue({ issue: 'OTHER-3' });
  assert.equal(result.issue.key, 'OTHER-3');
  assert.equal(result.complete, true);
  assert.ok(Array.isArray(result.worklogs));
  assert.equal(jira.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /cred:|T0KEN/);
  await assert.rejects(service.queryIssue({ issue: 'OUT-1' }), reasonOf('NO_ACCOUNT_FOR_PROJECT'));
  await assert.rejects(service.queryIssue({ issue: 'bad' }), reasonOf('INVALID_REQUEST'));
  const denied = await service.queryIssue({ issue: 'TEST-4' });
  assert.equal(denied.issue.key, 'TEST-4');
});

test('queryIssue filters by business-day range and rejects malformed ranges', async (t) => {
  const { service } = await rig(t);
  const all = await service.queryIssue({ issue: 'TEST-1' });
  assert.equal(all.worklogs.length, 2);
  assert.equal(all.filter, undefined);
  const range = await service.queryIssue({ issue: 'TEST-1', from: '2026-12-01', to: '2026-12-01' });
  assert.equal(range.worklogs.length, 2);
  assert.deepEqual(range.filter, { from: '2026-12-01', to: '2026-12-01' });
  const empty = await service.queryIssue({ issue: 'TEST-1', from: '2026-12-02', to: '2026-12-02' });
  assert.equal(empty.worklogs.length, 0);
  assert.equal(empty.complete, true);
  for (const bad of [
    { issue: 'TEST-1', from: '2026-02-30' },
    { issue: 'TEST-1', to: '2026-13-01' },
    { issue: 'TEST-1', from: '2026-12-02', to: '2026-12-01' },
    { issue: 'TEST-1', from: '2026-12-01', extra: true },
  ]) {
    await assert.rejects(service.queryIssue(bad), reasonOf('INVALID_REQUEST'));
  }
});
