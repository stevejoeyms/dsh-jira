import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { array, customfieldId, forAll, int, pick, shuffle } from './helpers/gen.mjs';
import { KINDS, parseProfiles } from '../src/profiles.mjs';
import { convertProfiles, ConvertError } from '../scripts/convert-profiles.mjs';

// All CLI runs use temp directories and an explicit --to. Nothing here touches the user's real .dsh directory.
const SCRIPT = fileURLToPath(new URL('../scripts/convert-profiles.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('..', import.meta.url));

const cli = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000, shell: false });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
};
const tempRoot = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-conv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const writeKit = async (dir, { instance, projects }, { names } = {}) => {
  const from = join(dir, 'kit', 'profiles');
  await mkdir(from, { recursive: true });
  await writeFile(join(from, 'instance.json'), JSON.stringify(instance, null, 2));
  let i = 0;
  for (const p of projects) await writeFile(join(from, names?.[i] ?? `project.${String(p.project_key).toLowerCase()}.json`), JSON.stringify(p, null, 2)), i++;
  return from;
};

// ─── Property 2 ───────────────────────────────────────────────────────────────
const STD = ['summary', 'description', 'assignee', 'priority', 'components', 'labels'];
const LOGICALS = ['story_points', 'sprint', 'epic_link', 'team_name', 'severity', 'module', 'env_name', 'acceptance_criteria_checklist'];
const KEYS = ['DEMO', 'ALPHA', 'BETA_1', 'QA2'];
const OPTIONS = ['Critical', 'High', 'Medium', 'Low', 'Alpha', 'Beta', 'Gamma'];
const STATUS = ['Open', 'In Progress', 'Resolved', 'Closed'];

const deepShuffle = (v, rng) => {
  if (Array.isArray(v)) return v.map((x) => deepShuffle(x, rng));
  if (v && typeof v === 'object') return Object.fromEntries(shuffle(Object.entries(v))(rng).map(([k, x]) => [k, deepShuffle(x, rng)]));
  return v;
};
const optionId = (rng) => String(int(1, 9)(rng)) + String(int(10 ** 5, 10 ** 8 - 1)(rng));

// A jira-kit style kit with `_` comment keys, base_url, unknown field_types kinds and unused sections.
const kitArb = (rng) => {
  const used = new Set();
  const freshId = () => { let id; do { id = customfieldId()(rng); } while (used.has(id)); used.add(id); return id; };
  const secrets = [];
  const names = shuffle(LOGICALS)(rng).slice(0, int(1, 6)(rng));
  const custom = { _comment: 'note' };
  for (const n of names) { custom[n] = freshId(); secrets.push(custom[n]); }
  const options = (extra) => {
    const map = { ...extra };
    for (const o of shuffle(OPTIONS)(rng).slice(0, int(1, 4)(rng))) { map[o] = rng() < 0.3 ? Number(optionId(rng)) : optionId(rng); secrets.push(String(map[o])); }
    return map;
  };
  const instance = { _description: 'kit instance', _sources: ['a', 'b'], base_url: `https://jira-${int(1, 999)(rng)}.example.invalid`,
    custom_fields: custom,
    field_types: { _comment: 'types', weird_fields: ['x'], other_kind: [] },
    field_mappings: { _comment: 'maps', priority: options({ _hint: 'h' }) } };
  secrets.push(instance.base_url);
  for (const kind of shuffle(KINDS)(rng).slice(0, int(0, 3)(rng))) instance.field_types[kind] = shuffle(names)(rng).slice(0, int(0, 3)(rng));
  const raw = [customfieldId()(rng), customfieldId()(rng)];
  secrets.push(...raw);
  const pool = [...STD, ...names, 'fixVersions', ...raw];
  const projects = shuffle(KEYS)(rng).slice(0, int(1, 3)(rng)).map((key) => {
    const project = { _description: 'proj', project_key: key,
      field_mappings: { _comment: 'c', ...(names.length ? { [pick(names)(rng)]: options({}) } : {}) },
      defaults: { _comment: 'd', components: ['x'] },
      clone: { _comment: 'c', copy_fields: array(pick(pool), 1, 6)(rng), drop_fields: array(pick(pool), 0, 2)(rng) },
      workflow: { _comment: 'w', status_chain: shuffle(STATUS)(rng).slice(0, int(1, 4)(rng)) },
      worklog: { default_time_range: ['20:00', '21:59'], timezone: '+0800' } };
    if (rng() < 0.3) project.acc_field = customfieldId()(rng);
    if (project.acc_field) secrets.push(project.acc_field);
    return project;
  });
  for (const p of projects) for (const map of Object.values(p.field_mappings)) if (map && typeof map === 'object') for (const v of Object.values(map)) secrets.push(String(v));
  return { instance, projects, shuffled: { instance: deepShuffle(instance, rng), projects: shuffle(projects.map((p) => deepShuffle(p, rng)))(rng) },
    secrets: [...new Set(secrets)] };
};
const walkKeys = (v, visit) => {
  if (Array.isArray(v)) v.forEach((x) => walkKeys(x, visit));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { visit(k); walkKeys(x, visit); }
};

// Feature: jira-assistant-mvp-hardening, Property 2: 转换器确定性与脱敏
test('Property 2: converter is deterministic, key-order independent, validated, sanitized, and the CLI prints no ids', async (t) => {
  const root = await tempRoot(t);
  let n = 0;
  await forAll('converter determinism and sanitization', kitArb, async ({ instance, projects, shuffled, secrets }) => {
    const a = convertProfiles({ instance, projects });
    const b = convertProfiles(shuffled);
    const c = convertProfiles({ instance, projects });
    assert.ok(Buffer.from(a.text).equals(Buffer.from(c.text)), 'two runs differ');
    assert.ok(Buffer.from(a.text).equals(Buffer.from(b.text)), 'output depends on key or file order');
    assert.ok(a.text.endsWith('}\n') && !a.text.endsWith('\n\n'));
    parseProfiles(a.text);
    const doc = JSON.parse(a.text);
    walkKeys(doc, (k) => { assert.ok(!k.startsWith('_'), `underscore key ${k}`); assert.notEqual(k, 'base_url'); });
    assert.deepEqual(doc.rules, { globalMonthlyCheck: true, ownership: 'advisory' });
    assert.equal(doc.version, 1);
    assert.ok(!a.text.includes(instance.base_url));
    assert.deepEqual(Object.keys(doc.field_types).filter((k) => !KINDS.includes(k)), []);
    assert.equal(a.summary.dropped.unknownFieldTypeKinds, 2);
    // CLI in a fresh temp tree, shuffled file contents: same bytes, and nothing sensitive on the terminal.
    const dir = join(root, `run${n++}`);
    await mkdir(dir);
    const from = await writeKit(dir, shuffled);
    const to = join(dir, 'out', 'profiles.json');
    const r = cli('--from', from, '--to', to);
    assert.equal(r.code, 0, r.all);
    assert.ok(Buffer.from(await readFile(to)).equals(Buffer.from(a.text)), 'CLI bytes differ from pure output');
    for (const secret of secrets) assert.ok(!r.all.includes(secret), 'terminal leaked an id');
    assert.ok(r.stdout.includes(`projects: ${projects.length}`));
    for (const p of projects) assert.ok(r.stdout.includes(p.project_key));
    await rm(dir, { recursive: true, force: true });
    return true;
  });
});

// ─── Example tests ────────────────────────────────────────────────────────────
const sample = () => ({
  instance: { _description: 'd', base_url: 'https://jira.example.invalid', custom_fields: { _comment: 'c', story_points: 'customfield_90002',
    acceptance_criteria_checklist: 'customfield_10001', team: 'customfield_10003' },
  field_types: { _comment: 'c', number_fields: ['story_points'], multi_user_fields: ['team'], mystery_fields: ['story_points'] },
  field_mappings: { priority: { Critical: 1, High: '2' } } },
  projects: [{ project_key: 'DEMO', _description: 'x', field_mappings: { _comment: 'c', team: { Red: 7 } },
    defaults: { components: ['a'] }, clone: { _comment: 'c', copy_fields: ['summary', 'customfield_10005', 'fixVersions'], drop_fields: [] },
    workflow: { _comment: 'c', status_chain: ['Open', 'Done'] }, worklog: { default_time_range: ['20:00', '21:59'], timezone: '+0800' } }],
});

test('convertProfiles maps per the design table and counts what it drops', () => {
  const { doc, summary } = convertProfiles(sample());
  assert.deepEqual(doc, {
    custom_fields: { acceptance_criteria_checklist: 'customfield_10001', story_points: 'customfield_90002', team: 'customfield_10003' },
    field_mappings: { priority: { Critical: '1', High: '2' } },
    field_types: { multi_user_fields: ['team'], number_fields: ['story_points'] },
    projects: { DEMO: { clone: { copy_fields: ['summary', 'customfield_10005', 'fixVersions'], drop_fields: [] },
      field_mappings: { team: { Red: '7' } }, project_key: 'DEMO',
      workflow: { status_chain: ['Open', 'Done'] }, worklog: { default_time_range: ['20:00', '21:59'], timezone: '+0800' } } },
    rules: { globalMonthlyCheck: true, ownership: 'advisory' },
    version: 1,
  });
  assert.equal(summary.projectCount, 1);
  assert.deepEqual(summary.projectKeys, ['DEMO']);
  assert.equal(summary.dropped.baseUrl, 1);
  assert.equal(summary.dropped.unknownFieldTypeKinds, 1);
  assert.ok(summary.dropped.underscoreKeys >= 7);
  assert.equal(summary.dropped.otherKeys, 1, 'project defaults');
  assert.throws(() => convertProfiles({ instance: 5, projects: [] }), (e) => e instanceof ConvertError && e.code === 'CONVERT_SOURCE_INVALID');
  assert.throws(() => convertProfiles({ instance: {}, projects: [{ project_key: 'A' }, { project_key: 'A' }] }), (e) => e.code === 'CONVERT_SOURCE_INVALID');
  assert.throws(() => convertProfiles({ instance: { custom_fields: { a: 'customfield_1', b: 'customfield_1' } }, projects: [] }), (e) => e.code === 'PROFILE_INVALID_FIELDS');
});

test('path guard: a target inside the plugin repo is refused with exit 3 and nothing is created', async (t) => {
  const root = await tempRoot(t);
  const from = await writeKit(root, sample());
  const nested = join(REPO, 'zz-convert-guard-test-dir', 'profiles.json');
  const flat = join(REPO, 'zz-convert-guard-test.json');
  for (const to of [nested, flat]) {
    const r = cli('--from', from, '--to', to);
    assert.equal(r.code, 3, r.all);
    assert.match(r.stderr, /CONVERT_TARGET_FORBIDDEN/);
  }
  assert.ok(!existsSync(join(REPO, 'zz-convert-guard-test-dir')) && !existsSync(flat));
});

test('path guard: a target inside the jira-kit root is refused with exit 3 and the tree is unchanged', async (t) => {
  const root = await tempRoot(t);
  const from = await writeKit(root, sample());
  const before = (await readdir(join(root, 'kit'), { recursive: true })).sort();
  for (const to of [join(root, 'kit', 'out', 'profiles.json'), join(from, 'converted.json')]) {
    const r = cli('--from', from, '--to', to);
    assert.equal(r.code, 3, r.all);
    assert.match(r.stderr, /CONVERT_TARGET_FORBIDDEN/);
  }
  assert.deepEqual((await readdir(join(root, 'kit'), { recursive: true })).sort(), before);
});

test('an existing target without --force exits 4 and stays byte-identical; --force backs it up first', async (t) => {
  const root = await tempRoot(t);
  const from = await writeKit(root, sample());
  const outDir = join(root, 'out');
  await mkdir(outDir);
  const to = join(outDir, 'profiles.json');
  await writeFile(to, 'ORIGINAL CONTENT');
  const refused = cli('--from', from, '--to', to);
  assert.equal(refused.code, 4, refused.all);
  assert.match(refused.stderr, /CONVERT_TARGET_EXISTS/);
  assert.equal(await readFile(to, 'utf8'), 'ORIGINAL CONTENT');
  assert.deepEqual(await readdir(outDir), ['profiles.json']);

  const forced = cli('--from', from, '--to', to, '--force');
  assert.equal(forced.code, 0, forced.all);
  const files = await readdir(outDir);
  const backups = files.filter((f) => /^profiles\.json\.bak-\d{14}(-\d+)?$/.test(f));
  assert.equal(backups.length, 1, files.join(','));
  assert.equal(await readFile(join(outDir, backups[0]), 'utf8'), 'ORIGINAL CONTENT');
  assert.equal(await readFile(to, 'utf8'), convertProfiles(sample()).text);
  assert.ok(!files.includes('profiles.json.tmp'));
});

test('a validation failure exits 2, prints only the error code, and writes no target', async (t) => {
  const root = await tempRoot(t);
  const bad = sample();
  bad.instance.custom_fields.team = 'customfield_90002'; // duplicate id
  const from = await writeKit(root, bad);
  const to = join(root, 'out', 'profiles.json');
  const r = cli('--from', from, '--to', to);
  assert.equal(r.code, 2, r.all);
  assert.equal(r.stderr.trim(), 'PROFILE_INVALID_FIELDS');
  assert.ok(!r.all.includes('customfield_'));
  assert.ok(!existsSync(to) && !existsSync(to + '.tmp'));

  const missing = join(root, 'other-kit', 'empty');
  await mkdir(missing, { recursive: true });
  const s = cli('--from', missing, '--to', to);
  assert.equal(s.code, 2);
  assert.equal(s.stderr.trim(), 'CONVERT_SOURCE_INVALID');
  assert.ok(!existsSync(to));
  assert.equal(cli('--to', to).code, 1);
});

test('only instance.json and project.<name>.json are used; other files in --from are ignored', async (t) => {
  const root = await tempRoot(t);
  const from = await writeKit(root, sample());
  await writeFile(join(from, 'accounts.json'), '{ not json: SECRET-ACCOUNT-DATA');
  await writeFile(join(from, '.env'), 'TOKEN=SECRET-ENV-DATA');
  await writeFile(join(from, 'notes.txt'), 'SECRET-NOTES');
  await writeFile(join(from, 'project.other.json.bak'), '{ broken');
  await writeFile(join(from, 'projects.json'), '{ broken');
  await mkdir(join(from, 'runs'));
  await writeFile(join(from, 'runs', 'project.deep.json'), '{ broken');
  await mkdir(join(from, 'project.dir.json'));
  const to = join(root, 'out', 'profiles.json');
  const r = cli('--from', from, '--to', to);
  assert.equal(r.code, 0, r.all);
  const text = await readFile(to, 'utf8');
  assert.equal(text, convertProfiles(sample()).text);
  assert.ok(!/SECRET/.test(text + r.all));
});

test('terminal output has counts, project keys and logical names only', async (t) => {
  const root = await tempRoot(t);
  const from = await writeKit(root, sample());
  const r = cli('--from', from, '--to', join(root, 'out', 'profiles.json'));
  assert.equal(r.code, 0, r.all);
  assert.match(r.stdout, /projects: 1/);
  assert.match(r.stdout, /project keys: DEMO/);
  assert.match(r.stdout, /logical names: acceptance_criteria_checklist, story_points, team/);
  assert.match(r.stdout, /dropped: /);
  assert.ok(!/customfield_|https?:\/\//.test(r.stdout.replace(/^written: .*$/m, '')));
  assert.equal(r.stderr, '');
});
