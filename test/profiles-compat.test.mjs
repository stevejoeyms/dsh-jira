import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { array, customfieldId, forAll, int, pick, shuffle, shuffledKeys } from './helpers/gen.mjs';
import { parseProfiles, ProfileError } from '../src/profiles.mjs';
import { createIssueService, IssueError } from '../src/issue-service.mjs';
import { createWorklogService } from '../src/worklog-service.mjs';

// index.mjs imports the DSH tools library, which is not needed here: stub defineTool.
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export const defineTool = (t) => t;', shortCircuit: true };
  return next(specifier, context);
} });
const plugin = await import('../index.mjs');

const codeOf = (code) => (error) => error instanceof ProfileError && error.code === code;
const reasonOf = (code) => (error) => error instanceof IssueError && error.code === code;
const parse = (doc) => parseProfiles(JSON.stringify(doc));

// ─── Property 1 ───────────────────────────────────────────────────────────────
const STD = ['summary', 'description', 'assignee', 'priority', 'components', 'labels', 'timetracking', 'issuetype', 'project', 'parent'];
const LOGICALS = ['story_points', 'team', 'sprint_ref', 'epic_link', 'severity', 'module', 'env_name', 'owner_role'];
const PROJECTS = ['DEMO', 'ALPHA', 'BETA_1', 'QA2'];
const STATUS = ['Open', 'In Progress', 'Resolved', 'Closed'];

// Mixed STANDARD / logical / raw customfield / fixVersions lists; ACC alias sharing one id.
const profileArb = (rng) => {
  const used = new Set();
  const freshId = () => { let id; do { id = customfieldId()(rng); } while (used.has(id)); used.add(id); return id; };
  const names = shuffle(LOGICALS)(rng).slice(0, int(0, 5)(rng));
  const custom = {};
  for (const n of names) custom[n] = freshId();
  const accMode = pick(['none', 'acc', 'alias', 'shared'])(rng);
  if (accMode !== 'none') {
    const id = freshId();
    if (accMode !== 'alias') custom.acc = id;
    if (accMode !== 'acc') custom.acceptance_criteria_checklist = id;
  }
  const raw = [...Array.from({ length: 3 }, () => customfieldId()(rng)), ...Object.values(custom)];
  const pool = [...STD, ...names, 'fixVersions', ...raw];
  const projects = {};
  for (const key of shuffle(PROJECTS)(rng).slice(0, int(1, 3)(rng))) {
    const project = { clone: { copy_fields: array(pick(pool), 0, 8)(rng), drop_fields: array(pick(pool), 0, 4)(rng) },
      workflow: { status_chain: shuffle(STATUS)(rng).slice(0, int(1, 4)(rng)) } };
    if (int(0, 2)(rng) === 0) project.acc_field = customfieldId()(rng);
    if (int(0, 2)(rng) === 0) project.required_fields = array(pick([...STD, ...names]), 0, 3)(rng);
    projects[key] = shuffledKeys(project)(rng);
  }
  const kinds = { number_fields: [], multi_user_fields: [] };
  for (const n of names) if (int(0, 2)(rng) === 0) kinds[pick(Object.keys(kinds))(rng)].push(n);
  const doc = { version: 1, custom_fields: shuffledKeys(custom)(rng), field_types: kinds, field_mappings: {}, projects: shuffledKeys(projects)(rng),
    rules: { globalMonthlyCheck: int(0, 1)(rng) === 1, ownership: pick(['off', 'advisory', 'enforce'])(rng) } };
  return shuffledKeys(doc)(rng);
};

const snapshot = (p) => ({
  customFields: Object.fromEntries(Object.entries(p.customFields).sort()),
  projectKeys: [...p.projectKeys].sort(),
  rules: p.rules,
  projects: Object.fromEntries(p.projectKeys.map((k) => [k, { copy: p.cloneCopyFields(k), drop: p.cloneDropFields(k),
    acc: p.accField(k), chain: p.statusChain(k) }])),
});
const expected = (doc) => ({
  customFields: Object.fromEntries(Object.entries(doc.custom_fields).sort()),
  projectKeys: Object.keys(doc.projects).sort(),
  rules: doc.rules,
  projects: Object.fromEntries(Object.entries(doc.projects).map(([k, v]) => [k, { copy: v.clone.copy_fields, drop: v.clone.drop_fields,
    acc: v.acc_field ?? doc.custom_fields.acc ?? doc.custom_fields.acceptance_criteria_checklist ?? null, chain: v.workflow.status_chain }])),
});
// Rebuild a document from a loaded profile set (what the set exposes).
const docFrom = (p) => ({ version: 1, custom_fields: { ...p.customFields }, rules: { ...p.rules },
  projects: Object.fromEntries(p.projectKeys.map((k) => [k, { clone: { copy_fields: p.cloneCopyFields(k), drop_fields: p.cloneDropFields(k) },
    workflow: { status_chain: p.statusChain(k) }, ...(p.accField(k) ? { acc_field: p.accField(k) } : {}) }])) });

// Feature: jira-assistant-mvp-hardening, Property 1: 档案 round-trip
test('Property 1: profile round-trip over mixed STANDARD, logical, raw customfield and fixVersions lists', async () => {
  await forAll('profile round-trip', profileArb, (doc) => {
    const first = parse(doc);
    assert.deepEqual(snapshot(first), expected(doc));
    // Re-serialize (with a different key order) and parse again: equivalent profile set.
    const again = parse(Object.fromEntries(Object.entries(doc).reverse()));
    assert.deepEqual(snapshot(again), snapshot(first));
    // A document rebuilt from the loaded set loads to the same lists, ACC field and rules.
    const rebuilt = parse(docFrom(first));
    assert.deepEqual(snapshot(rebuilt), snapshot(first));
    // Raw ids resolve back to their non-alias logical name.
    for (const [name, id] of Object.entries(doc.custom_fields)) {
      const alias = name === 'acc' || name === 'acceptance_criteria_checklist';
      assert.equal(first.logicalOf(id), alias ? null : name);
    }
    return true;
  });
});

// ─── Example tests ────────────────────────────────────────────────────────────
const base = (overrides = {}) => ({ version: 1, custom_fields: { story_points: 'customfield_90002' }, projects: { DEMO: {} }, ...overrides });

test('ACC field falls back acc_field → acc → acceptance_criteria_checklist (all 8 combinations)', () => {
  const ID = { acc_field: 'customfield_20000', shared: 'customfield_10001' };
  for (let mask = 0; mask < 8; mask++) {
    const hasField = Boolean(mask & 1), hasAcc = Boolean(mask & 2), hasAlias = Boolean(mask & 4);
    const custom = { story_points: 'customfield_90002', ...(hasAcc ? { acc: ID.shared } : {}), ...(hasAlias ? { acceptance_criteria_checklist: ID.shared } : {}) };
    const project = hasField ? { acc_field: ID.acc_field } : {};
    const profiles = parse({ version: 1, custom_fields: custom, projects: { DEMO: project } });
    const want = hasField ? ID.acc_field : (hasAcc || hasAlias) ? ID.shared : null;
    assert.equal(profiles.accField('DEMO'), want, `mask=${mask}`);
  }
});

test('raw customfield ids and fixVersions are accepted in clone lists only; malformed raw ids are rejected', () => {
  const clone = (copy, drop = []) => base({ projects: { DEMO: { clone: { copy_fields: copy, drop_fields: drop } } } });
  const ok = parse(clone(['summary', 'customfield_10005', 'fixVersions'], ['customfield_90006', 'fixVersions']));
  assert.deepEqual(ok.cloneCopyFields('DEMO'), ['summary', 'customfield_10005', 'fixVersions']);
  assert.deepEqual(ok.cloneDropFields('DEMO'), ['customfield_90006', 'fixVersions']);
  for (const bad of ['customfield_0123', 'customfield_0', 'customfield_', 'customfield_12a', 'Customfield_1', 'customfield_12345678901', 'fixversions', 'FixVersions', 'unknown_name']) {
    assert.throws(() => parse(clone([bad])), codeOf('PROFILE_INVALID_CLONE'), `copy ${bad}`);
    assert.throws(() => parse(clone(['summary'], [bad])), codeOf('PROFILE_INVALID_CLONE'), `drop ${bad}`);
  }
  // required_fields is unchanged: raw ids and fixVersions are still refused there.
  for (const bad of ['customfield_10005', 'fixVersions']) {
    assert.throws(() => parse(base({ projects: { DEMO: { required_fields: [bad] } } })), codeOf('PROFILE_INVALID_REQUIRED_FIELDS'));
  }
});

test('duplicate field ids are rejected except when acc and acceptance_criteria_checklist share one id', () => {
  const dup = (custom) => () => parse({ version: 1, custom_fields: custom, projects: {} });
  assert.throws(dup({ a: 'customfield_10001', b: 'customfield_10001' }), codeOf('PROFILE_INVALID_FIELDS'));
  assert.throws(dup({ acc: 'customfield_10001', story_points: 'customfield_10001' }), codeOf('PROFILE_INVALID_FIELDS'));
  assert.throws(dup({ acceptance_criteria_checklist: 'customfield_10001', story_points: 'customfield_10001' }), codeOf('PROFILE_INVALID_FIELDS'));
  assert.throws(dup({ acc: 'customfield_10001', acceptance_criteria_checklist: 'customfield_90002' }), codeOf('PROFILE_INVALID_FIELDS'));
  assert.doesNotThrow(dup({ acc: 'customfield_10001', acceptance_criteria_checklist: 'customfield_10001', story_points: 'customfield_90002' }));
});

test('logicalOf maps ids to non-alias logical names and returns null otherwise', () => {
  const p = parse({ version: 1, custom_fields: { acc: 'customfield_10001', acceptance_criteria_checklist: 'customfield_10001', story_points: 'customfield_90002',
    only_alias: 'customfield_10003' }, projects: {} });
  assert.equal(p.logicalOf('customfield_10001'), null);
  assert.equal(p.logicalOf('customfield_90002'), 'story_points');
  assert.equal(p.logicalOf('customfield_10003'), 'only_alias');
  assert.equal(p.logicalOf('customfield_99999'), null);
});

test('the shipped example profile parses and demonstrates raw id, fixVersions and the ACC alias fallback', async () => {
  const text = await readFile(new URL('../jira-assistant.profiles.example.json', import.meta.url), 'utf8');
  const profiles = parseProfiles(text);
  assert.ok(profiles.cloneCopyFields('DEMO').includes('fixVersions'));
  assert.ok(profiles.cloneCopyFields('DEMO').some((x) => /^customfield_\d+$/.test(x)));
  assert.equal(profiles.customFields.acc, undefined);
  assert.ok(profiles.customFields.acceptance_criteria_checklist);
  assert.equal(profiles.accField('DEMO'), profiles.customFields.acceptance_criteria_checklist);
  assert.doesNotMatch(text, /https?:\/\//);
});

// ─── Clone: raw ids, fixVersions encoding and readback ───────────────────────
const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = 'cred:00000000-0000-4000-8000-000000000001';
const TOKEN = 'SYN-T0KEN-uf1';
const json = (body, status = 200) => Response.json(body, { status });
const approval = { request: async () => 'allowed-once' };
const exec = { agent: { id: 'a' }, callId: 'c' };

const CLONE_PROFILE = {
  version: 1,
  custom_fields: { story_points: 'customfield_10101', acceptance_criteria_checklist: 'customfield_10100' },
  field_types: { number_fields: ['story_points'] },
  projects: { TEST: { clone: {
    copy_fields: ['summary', 'customfield_10101', 'customfield_10104', 'customfield_10105', 'fixVersions'],
    drop_fields: ['customfield_10105'] } } },
};

function fakeJira({ onCreate } = {}) {
  const issues = new Map();
  const writes = [];
  const reads = [];
  let nextId = 2000;
  const transport = async (url, init = {}) => {
    if ((init.headers?.Authorization ?? '') !== 'Bearer ' + TOKEN) return new Response('', { status: 401 });
    assert.ok(url.startsWith(PREFIX + '/'), 'unexpected host ' + url);
    const rest = url.slice(PREFIX.length);
    const method = init.method ?? 'GET';
    const path = rest.split('?')[0];
    if (method === 'GET' && path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    let match;
    if (method === 'GET' && (match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path))) {
      const issue = issues.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      reads.push({ key: match[1], fields: new URL(url).searchParams.get('fields') });
      return json({ id: issue.id, key: issue.key, fields: { project: { key: issue.project }, issuetype: { id: '2', name: 'Task', subtask: false },
        assignee: null, summary: issue.summary, ...issue.extra } });
    }
    if (method === 'POST' && path === '/issue') {
      const body = JSON.parse(init.body);
      const fields = body.fields;
      assert.ok(fields && typeof fields === 'object', 'POST /issue must wrap fields');
      const id = String(nextId++);
      const key = `${fields.project.key}-${id}`;
      const issue = { id, key, project: fields.project.key, summary: fields.summary ?? '', extra: { ...fields } };
      issues.set(key, issue);
      onCreate?.(issue);
      writes.push({ method, path, body: fields });
      return json({ id, key }, 201);
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { issues, writes, reads, transport };
}

async function issueRig(t, { profile = CLONE_PROFILE, onCreate } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-compat-'));
  const configPath = join(dir, 'jira.json');
  const profilePath = join(dir, 'profiles.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  await writeFile(profilePath, JSON.stringify(profile));
  const jira = fakeJira({ onCreate });
  jira.issues.set('TEST-1', { id: '1001', key: 'TEST-1', project: 'TEST', summary: 'source title', extra: {
    customfield_10101: 3, customfield_10104: { id: '555', value: 'Opt A' }, customfield_10105: 'dropped',
    fixVersions: [{ id: '11', name: 'v1' }, { id: '12', name: 'v2' }] } });
  const store = { getToken: async (ref) => (ref === REF ? TOKEN : null) };
  const service = createIssueService({ configPath, store, dbPath: join(dir, 'ledger.sqlite'), transport: jira.transport,
    now: () => Date.UTC(2026, 11, 23, 2, 0), ttlMs: 60_000, profilePath });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  return { jira, service };
}

test('clone maps raw ids through logicalOf, passes raw ids through as {id}, encodes fixVersions, and honors drop on raw ids', async (t) => {
  const { jira, service } = await issueRig(t);
  const preview = await service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' });
  assert.deepEqual(preview.rows[0].payload, { project: { key: 'TEST' }, issuetype: { id: '2' }, summary: 'source title',
    customfield_10101: 3, customfield_10104: { id: '555' }, fixVersions: [{ id: '11' }, { id: '12' }] });
  const fetched = jira.reads.find((r) => r.key === 'TEST-1').fields.split(',');
  for (const f of ['customfield_10101', 'customfield_10104', 'fixVersions']) assert.ok(fetched.includes(f), `fetches ${f}`);
  assert.deepEqual(jira.writes, [], 'preview never writes');
});

test('clone readback compares fixVersions as a set of ids (order and names ignored)', async (t) => {
  const reorder = await issueRig(t, { onCreate: (issue) => { issue.extra.fixVersions = [{ id: '12', name: 'other name' }, { id: '11' }]; } });
  const p1 = await reorder.service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' });
  const done = await reorder.service.commitBatch({ batchId: p1.batchId, digest: p1.digest }, { approval, exec });
  assert.equal(done.status, 'completed');
  assert.equal(done.rows[0].state, 'verified');
  assert.deepEqual(reorder.jira.writes[0].body.fixVersions, [{ id: '11' }, { id: '12' }]);

  for (const wrong of [[{ id: '11' }, { id: '99' }], [{ id: '11' }], [], [{ id: '11' }, { id: '12' }, { id: '13' }]]) {
    const mismatch = await issueRig(t, { onCreate: (issue) => { issue.extra.fixVersions = wrong; } });
    const p2 = await mismatch.service.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' });
    const result = await mismatch.service.commitBatch({ batchId: p2.batchId, digest: p2.digest }, { approval, exec });
    assert.equal(result.status, 'paused', JSON.stringify(wrong));
    assert.equal(result.rows[0].state, 'unknown');
    assert.equal(result.rows[0].reason, 'READBACK_MISMATCH');
  }
});

// ─── Doctor profile check ────────────────────────────────────────────────────
async function workRig(t, profileText) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-doctor-'));
  const configPath = join(dir, 'jira.json');
  const profilePath = join(dir, 'custom-profiles.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  if (profileText !== undefined) await writeFile(profilePath, profileText);
  const store = { getToken: async () => TOKEN };
  const transport = async () => { throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  const service = createWorklogService({ configPath, store, dbPath: join(dir, 'ledger.sqlite'), transport, profilePath });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, configPath, profilePath, store, transport, service };
}
const profilesCheck = (result) => result.checks.find((c) => c.name === 'profiles');

test('doctor profiles check: missing file reports PROFILE_NOT_CONFIGURED with the effective (overridden) path', async (t) => {
  const r = await workRig(t);
  const result = await r.service.doctor({});
  assert.deepEqual(profilesCheck(result), { name: 'profiles', ok: false, detail: 'PROFILE_NOT_CONFIGURED', path: r.profilePath });
  assert.equal(result.ok, false);
});

test('doctor profiles check: invalid file reports the ProfileError code and the path', async (t) => {
  const dup = await workRig(t, JSON.stringify({ version: 1, custom_fields: { a: 'customfield_10001', b: 'customfield_10001' }, projects: {} }));
  assert.deepEqual(profilesCheck(await dup.service.doctor({})), { name: 'profiles', ok: false, detail: 'PROFILE_INVALID_FIELDS', path: dup.profilePath });
  const junk = await workRig(t, '{not json');
  assert.deepEqual(profilesCheck(await junk.service.doctor({})), { name: 'profiles', ok: false, detail: 'PROFILE_INVALID', path: junk.profilePath });
});

test('doctor profiles check: valid file lists projects with clone, acc and statusChain availability', async (t) => {
  const example = await readFile(new URL('../jira-assistant.profiles.example.json', import.meta.url), 'utf8');
  const doc = JSON.parse(example);
  doc.projects.EMPTY = {};
  doc.projects.NOACC = { clone: { copy_fields: ['summary'] }, workflow: { status_chain: ['Open', 'Done'] } };
  doc.custom_fields = { story_points: 'customfield_90002', team: 'customfield_10003' };
  const r = await workRig(t, JSON.stringify(doc));
  const result = await r.service.doctor({});
  const check = profilesCheck(result);
  assert.equal(check.ok, true);
  assert.equal(check.path, r.profilePath);
  const byKey = Object.fromEntries(check.projects.map((p) => [p.key, p]));
  assert.deepEqual(byKey.DEMO, { key: 'DEMO', clone: true, acc: false, statusChain: true });
  assert.deepEqual(byKey.EMPTY, { key: 'EMPTY', clone: false, acc: false, statusChain: false });
  assert.deepEqual(byKey.NOACC, { key: 'NOACC', clone: true, acc: false, statusChain: true });
  // The shipped example resolves ACC through the alias fallback.
  const shipped = await workRig(t, example);
  assert.deepEqual(profilesCheck(await shipped.service.doctor({})).projects, [{ key: 'DEMO', clone: true, acc: true, statusChain: true }]);
});

// ─── PROFILE_REQUIRED detail and tool hint ───────────────────────────────────
test('PROFILE_REQUIRED carries the effective path and example name in detail and in the tool result', async (t) => {
  const r = await workRig(t);
  const issueService = createIssueService({ configPath: r.configPath, store: r.store, dbPath: join(r.dir, 'issue.sqlite'),
    transport: r.transport, profilePath: r.profilePath });
  t.after(() => issueService.close());
  for (const call of [
    () => issueService.previewClone({ uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' }),
    () => issueService.previewAcc({ uf: 'uf1', issue: 'TEST-1', checklist: [{ name: 'A', checked: true }] }),
  ]) {
    await assert.rejects(call(), (error) => {
      assert.ok(reasonOf('PROFILE_REQUIRED')(error));
      assert.deepEqual(error.detail, { path: r.profilePath, example: 'jira-assistant.profiles.example.json' });
      return true;
    });
  }
  const tools = new Map();
  plugin.apply({ tools: { register: (tool) => tools.set(tool.name, tool) }, inject: () => {} },
    { configPath: r.configPath, dbPath: join(r.dir, 'tool.sqlite'), store: r.store, transport: r.transport, profilePath: r.profilePath });
  await assert.rejects(tools.get('jira_plan').execute({ action: 'clone', uf: 'uf1', source: 'TEST-1', targetProject: 'TEST' }, exec), (error) => {
    assert.match(error.message, /^PROFILE_REQUIRED /);
    assert.ok(error.message.includes(JSON.stringify(r.profilePath).slice(1, -1)) || error.message.includes(r.profilePath));
    return true;
  });
});
