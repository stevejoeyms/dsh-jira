import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createIssueService, IssueError } from '../src/issue-service.mjs';

const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = 'cred:00000000-0000-4000-8000-000000000001';
const TOKEN = 'SYN-T0KEN-uf1';
const json = (body, status = 200) => Response.json(body, { status });
const reasonOf = (code) => (error) => error instanceof IssueError && error.code === code;
const approval = { request: async () => 'allowed-once' };
const exec = { agent: { id: 'a' }, callId: 'c' };

const PROFILE = {
  version: 1,
  custom_fields: { acc: 'customfield_10100', story_points: 'customfield_10101', team: 'customfield_10102' },
  field_types: { number_fields: ['story_points'], multi_user_fields: ['team'] },
  projects: {
    TEST: {
      clone: { copy_fields: ['summary', 'description', 'story_points', 'team'], drop_fields: ['description'] },
      workflow: { status_chain: ['Open', 'In Progress', 'Done'] },
      acc_field: 'customfield_10100',
      required_fields: ['summary', 'story_points'],
    },
  },
};

function checklist(...items) {
  return JSON.stringify(items.map(([name, checked, isHeader]) => ({ name, checked, ...(isHeader ? { isHeader: true } : {}) })));
}

function fakeJira() {
  const issues = new Map();
  const byId = new Map();
  const writes = [];
  let nextId = 2000;
  const transitions = new Map();
  function addIssue(key, { id, subtask = false, typeName = 'Task', status = 'Open', acc = null, extra = {}, list = [], byStatus = null } = {}) {
    const issue = { id: String(id), key, project: key.split('-')[0], subtask, typeName, summary: 'source summary',
      status, resolution: null, acc, extra, transitions: list, byStatus };
    issues.set(key, issue); byId.set(issue.id, issue);
    return issue;
  }
  const transitionsOf = (issue) => (issue.byStatus ? (issue.byStatus[issue.status] ?? []) : issue.transitions);
  const fieldsOf = (issue) => ({ project: { key: issue.project }, issuetype: { id: issue.subtask ? '5' : '2', name: issue.typeName, subtask: issue.subtask },
    summary: issue.summary, status: { name: issue.status }, resolution: issue.resolution ? { name: issue.resolution } : null,
    assignee: { key: 'uf1', name: 'uf1' }, ...(issue.acc !== null ? { customfield_10100: issue.acc } : {}), ...issue.extra });
  const wireIssue = (issue) => ({ id: issue.id, key: issue.key, fields: fieldsOf(issue) });
  const transport = async (url, init = {}) => {
    const header = init.headers?.Authorization ?? '';
    if (header !== 'Bearer ' + TOKEN) return new Response('', { status: 401 });
    assert.ok(url.startsWith(PREFIX + '/'), 'unexpected host ' + url);
    const rest = url.slice(PREFIX.length);
    const method = init.method ?? 'GET';
    const path = rest.split('?')[0];
    if (method === 'GET' && path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    let match;
    if (method === 'GET' && (match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path))) {
      const issue = issues.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      return json(wireIssue(issue));
    }
    if (method === 'GET' && (match = /^\/issue\/(\d+)\/transitions$/.exec(path))) {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      return json({ transitions: transitionsOf(issue) });
    }
    if (method === 'POST' && path === '/issue') {
      const body = JSON.parse(init.body);
      const fields = body.fields;
      assert.ok(fields && typeof fields === 'object', 'POST /issue must wrap fields');
      const id = String(nextId++);
      const key = `${fields.project.key}-${id}`;
      const issue = addIssue(key, { id, typeName: 'Task' });
      issue.summary = fields.summary ?? '';
      issue.extra = { ...fields };
      writes.push({ method, path, body: fields });
      return json({ id, key }, 201);
    }
    if ((match = /^\/issue\/(\d+)$/.exec(path)) && method === 'PUT') {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      const body = JSON.parse(init.body);
      if (body.fields?.customfield_10100 !== undefined) issue.acc = body.fields.customfield_10100;
      writes.push({ method, path, body });
      return new Response(null, { status: 204 });
    }
    if ((match = /^\/issue\/(\d+)\/transitions$/.exec(path)) && method === 'POST') {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      const body = JSON.parse(init.body);
      const tr = transitionsOf(issue).find((t) => t.id === body.transition.id);
      if (!tr) return new Response('', { status: 400 });
      issue.status = tr.to.name;
      if (body.fields?.resolution) issue.resolution = body.fields.resolution.name;
      writes.push({ method, path, body });
      return new Response(null, { status: 204 });
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { issues, byId, writes, transitions, addIssue, transport };
}

async function rig(t, { profile = PROFILE } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-issue-'));
  const configPath = join(dir, 'jira.json');
  const profilePath = join(dir, 'profiles.json');
  const dbPath = join(dir, 'ledger.sqlite');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  if (profile) await writeFile(profilePath, JSON.stringify(profile));
  const jira = fakeJira();
  const store = { getToken: async (ref) => (ref === REF ? TOKEN : null) };
  let clock = Date.UTC(2026, 11, 23, 2, 0);
  const service = createIssueService({ configPath, store, dbPath, transport: jira.transport, now: () => clock, ttlMs: 60_000, profilePath });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, jira, service, dbPath, advance: (ms) => { clock += ms; } };
}

test('clone copies configured fields, encodes logical values, and creates with readback', async (t) => {
  const { jira, service } = await rig(t);
  const source = jira.addIssue('TEST-1', { id: 1001, extra: { summary: '源标题', description: 'drop me', customfield_10101: 3,
    customfield_10102: [{ name: 'alice' }] } });
  source.summary = '源标题';
  const preview = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' });
  assert.equal(preview.kind, 'issue');
  assert.equal(preview.rows[0].op, 'clone');
  const payload = preview.rows[0].payload;
  assert.deepEqual(payload, { project: { key: 'TEST' }, issuetype: { id: '2' }, summary: '源标题',
    customfield_10101: 3, customfield_10102: [{ name: 'alice' }] });
  assert.ok(!('description' in payload));
  assert.deepEqual(jira.writes, []);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.ok(done.rows[0].createdKey.startsWith('TEST-'));
  assert.equal(jira.writes.length, 1);
  assert.deepEqual(jira.writes[0].body, payload);
});

test('clone validates required fields, subtask parent, and refuses non-copyable fields', async (t) => {
  const { jira, service } = await rig(t, { profile: { ...PROFILE, projects: { TEST: { ...PROFILE.projects.TEST,
    required_fields: ['summary', 'story_points', 'priority'] } } } });
  jira.addIssue('TEST-1', { id: 1001, extra: { summary: 's', customfield_10101: 3 } });
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' }), reasonOf('REQUIRED_FIELD_MISSING'));
  jira.addIssue('TEST-2', { id: 1002, subtask: true, extra: { summary: 'sub', customfield_10101: 3, priority: { id: '2' } } });
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-2', targetProject: 'TEST' }), reasonOf('SUBTASK_PARENT_REQUIRED'));
  const withParent = await service.previewClone({ uf: 'uf1', source: 'TEST-2', targetProject: 'TEST', parent: 'TEST-1',
    fields: { priority: { id: '2' } } });
  assert.deepEqual(withParent.rows[0].payload.parent, { key: 'TEST-1' });
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { status: 'Done' } }),
    reasonOf('FIELD_NOT_COPYABLE'));
});

test('clone requires a configured profile and stays inside account scope', async (t) => {
  const bare = await rig(t, { profile: null });
  bare.jira.addIssue('TEST-1', { id: 1001 });
  await assert.rejects(bare.service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' }), reasonOf('PROFILE_REQUIRED'));
  const { jira, service } = await rig(t);
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'OTHER-1', targetProject: 'TEST' }), reasonOf('OUT_OF_SCOPE'));
  assert.deepEqual(jira.writes, []);
});

test('ACC checklist only allows false to true on matching shapes and requires explicit acceptance to commit', async (t) => {
  const { jira, service } = await rig(t);
  const issue = jira.addIssue('TEST-2', { id: 1002, typeName: 'Story',
    acc: checklist(['分组', false, true], ['条目 A', false], ['条目 B', false]) });
  const base = [{ name: '分组', checked: false, isHeader: true }, { name: '条目 A', checked: true }, { name: '条目 B', checked: false }];
  const unchanged = base.map((x, i) => i === 1 ? { ...x, checked: false } : x);
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: base.map((x) => ({ ...x, checked: true })) }),
    reasonOf('ACC_HEADER_NOT_CHECKABLE'));
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: [{ name: '分组', checked: false, isHeader: true }] }),
    reasonOf('ACC_CHECKLIST_HEADER_ONLY'));
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: [{ name: '条目 A', checked: true }] }),
    reasonOf('ACC_CHECKLIST_CHANGED'));
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: unchanged }), reasonOf('ACC_NOTHING_TO_DO'));
  const preview = await service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: base });
  assert.deepEqual(preview.warnings, ['ACC_REQUIRES_ACCEPTANCE']);
  assert.equal(preview.rows[0].field, 'customfield_10100');
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec }),
    reasonOf('ACCEPTANCE_REQUIRED'));
  assert.equal(jira.writes.length, 0);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest, accepted: true }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.deepEqual(JSON.parse(issue.acc), base);
  // A checked item can never regress back to unchecked.
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-2', checklist: base.map((x, i) => i === 1 ? { ...x, checked: false } : x) }),
    reasonOf('ACC_CHECKLIST_REGRESSION'));
});

test('ACC refuses unsupported issue types and missing ACC field', async (t) => {
  const { jira, service } = await rig(t);
  jira.addIssue('TEST-3', { id: 1003, typeName: 'Bug', acc: checklist(['A', false]) });
  await assert.rejects(service.previewAcc({ uf: 'uf1', issue: 'TEST-3', checklist: [{ name: 'A', checked: true }] }),
    reasonOf('ACC_ISSUE_TYPE_UNSUPPORTED'));
  const other = await rig(t, { profile: { ...PROFILE, custom_fields: { story_points: 'customfield_10101', team: 'customfield_10102' },
    projects: { TEST: { ...PROFILE.projects.TEST, acc_field: undefined } } } });
  other.jira.addIssue('TEST-4', { id: 1004, typeName: 'Task' });
  await assert.rejects(other.service.previewAcc({ uf: 'uf1', issue: 'TEST-4', checklist: [{ name: 'A', checked: true }] }),
    reasonOf('ACC_FIELD_UNCONFIGURED'));
});

test('transition follows the status chain, gates terminal states on a complete checklist, and reads back', async (t) => {
  const { jira, service } = await rig(t);
  const list = [
    { id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} },
    { id: '21', name: 'Resolve', to: { name: 'Done' }, fields: { resolution: { required: true, name: 'Resolution' } } },
  ];
  jira.addIssue('TEST-4', { id: 1004, status: 'Open', acc: checklist(['A', true]), list });
  const next = await service.previewTransition({ uf: 'uf1', issue: 'TEST-4' });
  assert.equal(next.rows[0].toName, 'In Progress');
  assert.equal(next.rows[0].terminal, false);
  assert.deepEqual(next.warnings, []);
  const finish = await service.previewTransition({ uf: 'uf1', issue: 'TEST-4', to: 'done' });
  assert.equal(finish.rows[0].transitionId, '21');
  assert.equal(finish.rows[0].terminal, true);
  assert.deepEqual(finish.warnings, ['TRANSITION_TERMINAL']);
  assert.deepEqual(finish.rows[0].payload, { resolution: { name: 'Done' } });
  const done = await service.commitBatch({ batchId: finish.batchId, digest: finish.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.equal(jira.issues.get('TEST-4').status, 'Done');
  assert.equal(jira.issues.get('TEST-4').resolution, 'Done');
  assert.deepEqual(jira.writes[0].body, { transition: { id: '21' }, fields: { resolution: { name: 'Done' } } });
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-4' }), reasonOf('TRANSITION_ALREADY_FINAL'));
});

test('transition refuses incomplete checklist on terminal, unknown targets, off-screen and missing screen fields', async (t) => {
  const { jira, service } = await rig(t);
  const list = [
    { id: '21', name: 'Resolve', to: { name: 'Done' }, fields: { resolution: { required: true }, customfield_10200: { required: true } } },
  ];
  jira.addIssue('TEST-5', { id: 1005, acc: checklist(['A', false]), list });
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-5', to: 'Done' }), reasonOf('ACC_NOT_COMPLETE'));
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-5', to: 'Closed' }), reasonOf('TRANSITION_UNAVAILABLE'));
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-5', to: 'Done', fields: { summary: 'x' } }),
    reasonOf('ACC_NOT_COMPLETE'));
  const complete = jira.addIssue('TEST-6', { id: 1006, acc: checklist(['A', true]), list });
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-6', to: 'Done', fields: { summary: 'x' } }),
    reasonOf('TRANSITION_FIELD_NOT_ON_SCREEN'));
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-6', to: 'Done' }), reasonOf('TRANSITION_FIELD_REQUIRED'));
  const ok = await service.previewTransition({ uf: 'uf1', issue: 'TEST-6', to: 'Done', fields: { customfield_10200: 'x' } });
  assert.deepEqual(ok.rows[0].payload, { customfield_10200: 'x', resolution: { name: 'Done' } });
  assert.equal(complete.status, 'Open');
});

test('transition needs a configured chain for implicit next steps and rejects unknown current status', async (t) => {
  const { jira, service } = await rig(t);
  jira.addIssue('TEST-7', { id: 1007, status: 'Weird', list: [] });
  await assert.rejects(service.previewTransition({ uf: 'uf1', issue: 'TEST-7' }), reasonOf('TRANSITION_CHAIN_UNKNOWN_STATUS'));
  const bare = await rig(t, { profile: { ...PROFILE, projects: { TEST: { ...PROFILE.projects.TEST, workflow: undefined } } } });
  bare.jira.addIssue('TEST-8', { id: 1008, status: 'Open', list: [] });
  await assert.rejects(bare.service.previewTransition({ uf: 'uf1', issue: 'TEST-8' }), reasonOf('TRANSITION_CHAIN_UNCONFIGURED'));
});

test('commit recheck pauses before writing when Jira changed after preview', async (t) => {
  const { jira, service } = await rig(t);
  const list = [{ id: '21', name: 'Resolve', to: { name: 'Done' }, fields: {} }];
  const issue = jira.addIssue('TEST-9', { id: 1009, acc: checklist(['A', true]), list });
  const preview = await service.previewTransition({ uf: 'uf1', issue: 'TEST-9', to: 'Done' });
  issue.transitions = [];
  const paused = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(paused.status, 'paused');
  assert.deepEqual([paused.rows[0].state, paused.rows[0].reason], ['failed', 'TRANSITION_UNAVAILABLE']);
  assert.equal(jira.writes.length, 0);
});

test('reconcile verifies an ACC write that landed and marks an absent one as not applied', async (t) => {
  const { jira, service, dbPath } = await rig(t);
  const issue = jira.addIssue('TEST-10', { id: 1010, typeName: 'Story', acc: checklist(['A', false]) });
  const absent = jira.addIssue('TEST-11', { id: 1011, typeName: 'Story', acc: checklist(['B', false]) });
  const preview = await service.previewAcc({ uf: 'uf1', issue: 'TEST-10', checklist: [{ name: 'A', checked: true }] });
  const previewAbsent = await service.previewAcc({ uf: 'uf1', issue: 'TEST-11', checklist: [{ name: 'B', checked: true }] });
  const db = new DatabaseSync(dbPath);
  for (const id of [preview.batchId, previewAbsent.batchId]) {
    const row = db.prepare('SELECT data FROM batches WHERE id=?').get(id);
    const data = JSON.parse(row.data);
    data.rows[0].state = 'dispatching';
    db.prepare('UPDATE batches SET status=?, data=? WHERE id=?').run('executing', JSON.stringify(data), id);
  }
  db.close();
  issue.acc = checklist(['A', true]);
  const landed = await service.reconcileBatch({ batchId: preview.batchId });
  assert.equal(landed.rows[0].state, 'verified');
  assert.equal(landed.rows[0].reason, 'RECONCILED_FOUND');
  const missing = await service.reconcileBatch({ batchId: previewAbsent.batchId });
  assert.equal(missing.rows[0].state, 'not_applied');
  assert.equal(missing.rows[0].reason, 'RECONCILED_ABSENT');
  assert.equal(absent.acc, checklist(['B', false]));
});

test('clone count and sources produce one frozen row per copy with per-copy summary suffixes', async (t) => {
  const { jira, service } = await rig(t);
  jira.addIssue('TEST-1', { id: 1001, extra: { summary: '源标题', customfield_10101: 3 } });
  const named = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', count: 3, fields: { summary: '副本' } });
  assert.equal(named.rows.length, 3);
  assert.deepEqual(named.rows.map((r) => r.payload.summary), ['副本 (1)', '副本 (2)', '副本 (3)']);
  const plain = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', count: 2 });
  assert.deepEqual(plain.rows.map((r) => r.payload.summary), ['源标题', '源标题']);
  const done = await service.commitBatch({ batchId: named.batchId, digest: named.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.rows.map((r) => r.state), ['verified', 'verified', 'verified']);
  assert.equal(jira.writes.length, 3);
  assert.equal(new Set(done.rows.map((r) => r.createdKey)).size, 3);
  jira.addIssue('TEST-2', { id: 1002, extra: { summary: '第二源', customfield_10101: 5 } });
  const multi = await service.previewClone({ uf: 'uf1', sources: [
    { source: 'TEST-1', targetProject: 'TEST', fields: { summary: '甲' } },
    { source: 'TEST-2', targetProject: 'TEST', estimate: '4' }] });
  assert.deepEqual(multi.rows.map((r) => r.source), ['TEST-1', 'TEST-2']);
  assert.equal(multi.rows[0].payload.summary, '甲');
  assert.deepEqual(multi.rows[1].payload.timetracking, { originalEstimate: '4h' });
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', count: 21 }), reasonOf('INVALID_REQUEST'));
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', count: 2, sources: [] }), reasonOf('INVALID_REQUEST'));
});

test('clone copies originalEstimate with a unit suffix and refuses never-copy fields', async (t) => {
  const profile = { ...PROFILE, projects: { TEST: { ...PROFILE.projects.TEST,
    clone: { copy_fields: ['summary', 'timetracking'], drop_fields: [] }, required_fields: ['summary'] } } };
  const { jira, service } = await rig(t, { profile });
  jira.addIssue('TEST-1', { id: 1001, extra: { summary: 's', timetracking: { originalEstimate: '3', remainingEstimate: '9h' } } });
  const preview = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' });
  assert.deepEqual(preview.rows[0].payload.timetracking, { originalEstimate: '3h' });
  assert.ok(!('remainingEstimate' in preview.rows[0].payload.timetracking));
  jira.addIssue('TEST-2', { id: 1002, extra: { summary: 's', timetracking: { originalEstimate: '2d' } } });
  const kept = await service.previewClone({ uf: 'uf1', source: 'TEST-2', targetProject: 'TEST' });
  assert.deepEqual(kept.rows[0].payload.timetracking, { originalEstimate: '2d' });
  const overridden = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', estimate: '5' });
  assert.deepEqual(overridden.rows[0].payload.timetracking, { originalEstimate: '5h' });
  for (const bad of ['resolutiondate', 'workratio', 'aggregateprogress', 'lastViewed', 'status', 'resolution']) {
    await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { [bad]: 'x' } }),
      reasonOf('FIELD_NOT_COPYABLE'));
  }
});

test('clone maps option display names to IDs, fails with candidates, and prefixes picker keys', async (t) => {
  const profile = { ...PROFILE,
    custom_fields: { ...PROFILE.custom_fields, severity: 'customfield_10103', fix_version: 'customfield_10104' },
    field_types: { ...PROFILE.field_types, id_value_fields: ['severity'], picker_fields: ['fix_version'] },
    field_mappings: { severity: { High: '10', Low: '20' } },
    projects: { TEST: { ...PROFILE.projects.TEST, clone: { copy_fields: ['summary'], drop_fields: [] }, required_fields: ['summary'] } } };
  const { jira, service } = await rig(t, { profile });
  jira.addIssue('TEST-1', { id: 1001, extra: { summary: 's' } });
  const mapped = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { severity: 'High', fix_version: 'TEST-5' } });
  assert.deepEqual(mapped.rows[0].payload.customfield_10103, { id: '10' });
  assert.equal(mapped.rows[0].payload.customfield_10104, 'key:TEST-5');
  const plain = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { severity: { id: '99' }, fix_version: 'v1.0' } });
  assert.deepEqual(plain.rows[0].payload.customfield_10103, { id: '99' });
  assert.equal(plain.rows[0].payload.customfield_10104, 'v1.0');
  const prefixed = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { fix_version: 'key:ABC' } });
  assert.equal(prefixed.rows[0].payload.customfield_10104, 'key:ABC');
  await assert.rejects(service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST', fields: { severity: 'Critical' } }),
    (e) => e instanceof IssueError && e.code === 'OPTION_VALUE_UNMAPPED' && e.detail.candidates.includes('High') && e.detail.candidates.includes('Low'));
});

test('ACC accepts multiple items in one frozen batch and requires acceptance for all', async (t) => {
  const { jira, service } = await rig(t);
  const a = jira.addIssue('TEST-2', { id: 1002, typeName: 'Story', acc: checklist(['A', false]) });
  const b = jira.addIssue('TEST-3', { id: 1003, typeName: 'Story', acc: checklist(['B', false]) });
  const preview = await service.previewAcc({ uf: 'uf1', items: [
    { issue: 'TEST-2', checklist: [{ name: 'A', checked: true }] },
    { issue: 'TEST-3', checklist: [{ name: 'B', checked: true }] }] });
  assert.deepEqual(preview.rows.map((r) => r.issue), ['TEST-2', 'TEST-3']);
  assert.deepEqual(preview.warnings, ['ACC_REQUIRES_ACCEPTANCE']);
  await assert.rejects(service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec }), reasonOf('ACCEPTANCE_REQUIRED'));
  assert.equal(jira.writes.length, 0);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest, accepted: true }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.rows.map((r) => r.state), ['verified', 'verified']);
  assert.deepEqual(JSON.parse(a.acc), [{ name: 'A', checked: true }]);
  assert.deepEqual(JSON.parse(b.acc), [{ name: 'B', checked: true }]);
  assert.equal(jira.writes.length, 2);
});

test('transition previews and commits multiple issues in one batch', async (t) => {
  const { jira, service } = await rig(t);
  const list = [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }];
  jira.addIssue('TEST-4', { id: 1004, status: 'Open', list });
  jira.addIssue('TEST-5', { id: 1005, status: 'Open', list });
  const preview = await service.previewTransition({ uf: 'uf1', issues: ['TEST-4', 'TEST-5'], to: 'In Progress' });
  assert.deepEqual(preview.rows.map((r) => r.issue), ['TEST-4', 'TEST-5']);
  assert.deepEqual(preview.rows.map((r) => r.toName), ['In Progress', 'In Progress']);
  assert.deepEqual(preview.warnings, []);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(jira.issues.get('TEST-4').status, 'In Progress');
  assert.equal(jira.issues.get('TEST-5').status, 'In Progress');
  assert.equal(jira.writes.length, 2);
});

test('transition walks a multi-step chain to the target, gating the terminal step on ACC', async (t) => {
  const { jira, service } = await rig(t);
  const byStatus = {
    Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }],
    'In Progress': [{ id: '21', name: 'Resolve', to: { name: 'Done' }, fields: { resolution: { required: true } } }],
  };
  const issue = jira.addIssue('TEST-6', { id: 1006, status: 'Open', acc: checklist(['A', true]), byStatus });
  const preview = await service.previewTransition({ uf: 'uf1', issue: 'TEST-6', to: 'Done' });
  assert.equal(preview.rows[0].chainMode, true);
  assert.deepEqual(preview.rows[0].path.map((s) => s.toName), ['In Progress', 'Done']);
  assert.equal(preview.rows[0].transitionId, null);
  assert.deepEqual(preview.warnings, ['TRANSITION_TERMINAL']);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.equal(issue.status, 'Done');
  assert.equal(issue.resolution, 'Done');
  assert.deepEqual(jira.writes.map((w) => w.body.transition.id), ['11', '21']);
});

test('chain walk skips an unavailable intermediate step and still reaches the target', async (t) => {
  const profile = { ...PROFILE, projects: { TEST: { ...PROFILE.projects.TEST,
    workflow: { status_chain: ['Open', 'In Progress', 'Review', 'Done'] } } } };
  const { jira, service } = await rig(t, { profile });
  const byStatus = {
    Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }],
    'In Progress': [{ id: '21', name: 'Resolve', to: { name: 'Done' }, fields: { resolution: { required: true } } }],
  };
  const issue = jira.addIssue('TEST-7', { id: 1007, status: 'Open', acc: checklist(['A', true]), byStatus });
  const preview = await service.previewTransition({ uf: 'uf1', issue: 'TEST-7', to: 'Done' });
  assert.deepEqual(preview.rows[0].path.map((s) => s.toName), ['In Progress', 'Review', 'Done']);
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(issue.status, 'Done');
  assert.deepEqual(jira.writes.map((w) => w.body.transition.id), ['11', '21']);
});
