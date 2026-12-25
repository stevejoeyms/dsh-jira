import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildCalendar, DUMP, generateCalendar, runCli as genCalendarCli } from '../scripts/gen-calendar.mjs';
import { CalendarError, loadCalendar, parseCalendar } from '../src/calendar-cn.mjs';
import { createJiraRest, createJiraWorklogWriter } from '../src/jira-rest.mjs';
import { createWorklogService } from '../src/worklog-service.mjs';
import * as gen from './helpers/gen.mjs';

// index.mjs imports the DSH tools library, which is not needed here: stub defineTool.
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export const defineTool = (t) => t;', shortCircuit: true };
  return next(specifier, context);
} });
const plugin = await import('../index.mjs');

const root = fileURLToPath(new URL('..', import.meta.url));
const GEN_SCRIPT = join(root, 'scripts', 'gen-calendar.mjs');
const scratch = async (t, prefix) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  // Best-effort: on Windows a just-closed SQLite file can stay locked for a moment.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  return dir;
};

// ─── R2: calendar generator (fake spawn, temp outputs only) ──────────────────
const PY = 'fake-python';
const dumpFor = (lastYear, extra = {}) => ({
  version: '9.9.9',
  holidays: { '2004-01-01': "New Year's Day", [`${lastYear}-10-01`]: 'National Day', [`${lastYear}-10-02`]: 'National Day' },
  workdays: { '2004-01-17': 'Spring Festival', [`${lastYear}-10-09`]: 'National Day' },
  ...extra,
});
const spawnOk = (dump, calls = []) => (cmd, args, options) => { calls.push({ cmd, args, options });
  return { status: 0, stdout: JSON.stringify(dump), stderr: '' }; };
const spawnMissing = (calls = []) => (cmd, args, options) => { calls.push({ cmd, args, options });
  return { status: 3, stdout: JSON.stringify({ error: 'MISSING' }), stderr: '' }; };
const SENTINEL = '{"sentinel":"unchanged"}\n';
const NOW = () => new Date('2026-12-24T02:00:00.000Z');
const quiet = () => { const lines = []; return { lines, out: (s) => lines.push(s), err: (s) => lines.push(s) }; };

test('gen-calendar: package missing exits 3 and leaves the target unchanged', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  await writeFile(out, SENTINEL);
  const calls = [];
  const io = quiet();
  assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...io, spawn: spawnMissing(calls), now: NOW }), 3);
  assert.deepEqual(io.lines, ['CALENDAR_PY_MISSING']);
  assert.equal(await readFile(out, 'utf8'), SENTINEL);
  assert.deepEqual(await readdir(dir), ['cn-holidays.json'], 'no tmp file is left behind');
  // The spawn contract: fixed argv, no shell, 60 s timeout; nothing but the interpreter and the inline dump.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, PY);
  assert.deepEqual(calls[0].args, ['-c', DUMP]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.timeout, 60000);
  assert.ok(!/pip|urllib|requests|socket|http/i.test(DUMP), 'the dump script never installs packages or touches the network');
});

test('gen-calendar: an interpreter that cannot be started also exits 3', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  await writeFile(out, SENTINEL);
  const spawn = () => ({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), status: null });
  assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...quiet(), spawn, now: NOW }), 3);
  assert.equal(await readFile(out, 'utf8'), SENTINEL);
});

test('gen-calendar: last supported year 2026 exits 4 and leaves the target unchanged', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  await writeFile(out, SENTINEL);
  const io = quiet();
  assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...io, spawn: spawnOk(dumpFor(2026)), now: NOW }), 4);
  assert.deepEqual(io.lines, ['CALENDAR_COVERAGE_SHORT']);
  assert.equal(await readFile(out, 'utf8'), SENTINEL);
  assert.deepEqual(await readdir(dir), ['cn-holidays.json']);
});

test('gen-calendar: malformed dumps exit 5 and leave the target unchanged', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  await writeFile(out, SENTINEL);
  const bad = [
    { ...dumpFor(2027), version: 7 },
    { ...dumpFor(2027), holidays: [] },
    { ...dumpFor(2027), holidays: { '2027-02-30': 'x' } },
    { ...dumpFor(2027), workdays: { '2027-10-01': 'clash' } }, // also a holiday: overlap
    { ...dumpFor(2027), holidays: { '2027-10-01': 'x'.repeat(65) } },
    { version: '1', holidays: {}, workdays: {} },
  ];
  for (const dump of bad) {
    assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...quiet(), spawn: spawnOk(dump), now: NOW }), 5, JSON.stringify(dump));
  }
  const notJson = () => ({ status: 0, stdout: 'Traceback...', stderr: '' });
  const crashed = () => ({ status: 1, stdout: '', stderr: 'boom' });
  for (const spawn of [notJson, crashed]) assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...quiet(), spawn, now: NOW }), 5);
  assert.equal(await readFile(out, 'utf8'), SENTINEL);
  assert.deepEqual(await readdir(dir), ['cn-holidays.json']);
});

test('gen-calendar: a good dump writes a parser-valid file with an object source and prints per-year diff counts', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  // Existing file: 2004 holiday list differs (one extra, one renamed) so the diff is non-zero.
  await writeFile(out, JSON.stringify({ version: 1, source: 'chinese_calendar', coverage: { from: '2004-01-01', to: '2026-12-31' },
    years: { 2004: { holidays: { '2004-01-01': 'Old Name', '2004-01-02': 'Extra' }, workdays: { '2004-01-17': 'Spring Festival' } } } }));
  const io = quiet();
  assert.equal(await genCalendarCli(['--python', PY, '--out', out], { ...io, spawn: spawnOk(dumpFor(2027)), now: NOW }), 0);
  const text = await readFile(out, 'utf8');
  const doc = JSON.parse(text);
  assert.deepEqual(doc.source, { package: 'chinese_calendar', version: '9.9.9', generatedAt: '2026-12-24T02:00:00.000Z' });
  assert.deepEqual(doc.coverage, { from: '2004-01-01', to: '2027-12-31' });
  assert.deepEqual(Object.keys(doc.years).slice(0, 2), ['2004', '2005']);
  assert.equal(Object.keys(doc.years).at(-1), '2027');
  assert.deepEqual(doc.years['2027'].workdays, { '2027-10-09': 'National Day' });
  assert.equal(text, JSON.stringify(doc, null, 2) + '\n');
  // The runtime loader accepts the generated file, including the object source.
  const calendar = await loadCalendar(out);
  assert.equal(calendar.source, 'chinese_calendar');
  assert.equal(calendar.isWorkday('2027-10-09'), true);
  assert.equal(calendar.isWorkday('2027-10-01'), false);
  assert.deepEqual(await readdir(dir), ['cn-holidays.json']);
  // Per-year diff for 2004-2026 against the previous file.
  assert.ok(io.lines.includes('  2004: holidays +0 -1 ~1, workdays +0 -0 ~0'), io.lines.join('\n'));
  assert.ok(io.lines.includes('  2026: holidays +0 -0 ~0, workdays +0 -0 ~0'));
  assert.equal(io.lines.filter((l) => /^ {2}\d{4}: /.test(l)).length, 23);
  assert.ok(io.lines.includes('years with differences: 1'));
});

test('gen-calendar: generateCalendar rejects a missing --python and buildCalendar is pure', async () => {
  await assert.rejects(generateCalendar({}), (e) => e.code === 'CALENDAR_USAGE');
  assert.equal(await genCalendarCli([], quiet()), 1);
  assert.equal(await genCalendarCli(['--python'], quiet()), 1);
  const a = buildCalendar(dumpFor(2028), { now: NOW });
  const b = buildCalendar(dumpFor(2028), { now: NOW });
  assert.equal(a.text, b.text);
  assert.equal(a.doc.coverage.to, '2028-12-31');
});

test('gen-calendar CLI (real child process): missing interpreter exits 3 and a non-python executable exits 5, without touching the target', async (t) => {
  const dir = await scratch(t, 'gen-cal-');
  const out = join(dir, 'cn-holidays.json');
  await writeFile(out, SENTINEL);
  const run = (python) => spawnSync(process.execPath, [GEN_SCRIPT, '--python', python, '--out', out], { shell: false, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run(join(dir, 'no-such-python.exe')).status, 3);
  // node -c <inline script> is not a python dump: it fails, which must surface as an invalid dump.
  assert.equal(run(process.execPath).status, 5);
  assert.equal(await readFile(out, 'utf8'), SENTINEL);
  assert.deepEqual(await readdir(dir), ['cn-holidays.json']);
});

// ─── R2: loader relaxation ───────────────────────────────────────────────────
const calendarDoc = (source, to = '2027-12-31') => ({ version: 1, source, coverage: { from: '2026-01-01', to },
  years: { 2026: { holidays: { '2026-10-01': 'National Day' }, workdays: { '2026-10-10': 'National Day' } },
    2027: { holidays: { '2027-02-08': 'Spring Festival' } } } });

test('calendar loader accepts source as a string or as { package, ... } and rejects other shapes', () => {
  for (const source of ['chinese_calendar', { package: 'chinese_calendar' }, { package: 'chinese_calendar', version: '1.0.0', generatedAt: '2026-12-24T00:00:00.000Z' }]) {
    const calendar = parseCalendar(JSON.stringify(calendarDoc(source)));
    assert.equal(calendar.source, 'chinese_calendar');
    assert.equal(calendar.isWorkday('2026-10-01'), false);
    assert.equal(calendar.isWorkday('2026-10-10'), true);
  }
  for (const source of [undefined, null, 7, [], {}, { package: 7 }, { version: '1' }]) {
    assert.throws(() => parseCalendar(JSON.stringify(calendarDoc(source))), (e) => e instanceof CalendarError && e.code === 'CALENDAR_INVALID', JSON.stringify(source));
  }
});

test('calendar loader still fails closed outside coverage, for both source shapes', () => {
  for (const source of ['chinese_calendar', { package: 'chinese_calendar' }]) {
    const calendar = parseCalendar(JSON.stringify(calendarDoc(source)));
    assert.throws(() => calendar.isWorkday('2028-01-03'), (e) => e.code === 'CALENDAR_COVERAGE_MISSING');
    assert.throws(() => calendar.isWorkday('2025-12-31'), (e) => e.code === 'CALENDAR_COVERAGE_MISSING');
    assert.equal(calendar.isWorkday('2028-01-03', { allowWeekdayFallback: true }), true); // Monday
    assert.equal(calendar.isWorkday('2028-01-01', { allowWeekdayFallback: true }), false); // Saturday
  }
});

// ─── R2: doctor expiry warning ───────────────────────────────────────────────
const INSTANCE = 'https://jira-test.invalid';
const REF = 'cred:00000000-0000-4000-8000-000000000001';
async function doctorRig(t, { now }) {
  const dir = await scratch(t, 'jira-hardening-');
  const configPath = join(dir, 'jira.json');
  const calendarPath = join(dir, 'calendar.json');
  const profilePath = join(dir, 'profiles.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  await writeFile(calendarPath, JSON.stringify(calendarDoc({ package: 'chinese_calendar', version: '1.0.0' })));
  await writeFile(profilePath, await readFile(new URL('../jira-assistant.profiles.example.json', import.meta.url), 'utf8'));
  const service = createWorklogService({ configPath, dbPath: ':memory:', calendarPath, profilePath, now,
    store: { getToken: async () => 'SYN-T0KEN' }, transport: async () => { throw new Error('NETWORK_MUST_NOT_BE_CALLED'); } });
  t.after(() => service.close());
  return { dir, service, configPath, profilePath, calendarPath };
}
const calendarCheck = (result) => result.checks.find((c) => c.name === 'calendar');
// 10:00 Shanghai time, `days` days before the end of coverage (2027-12-31).
const daysBeforeEnd = (days) => () => Date.UTC(2027, 11, 31 - days, 2, 0);

test('doctor calendar check: warns CALENDAR_EXPIRING with 59 days left, stays ok', async (t) => {
  const { service } = await doctorRig(t, { now: daysBeforeEnd(59) });
  const result = await service.doctor({});
  assert.deepEqual(calendarCheck(result), { name: 'calendar', ok: true, coverage: '覆盖 2026–2027 年', warning: 'CALENDAR_EXPIRING', coverageTo: '2027-12-31' });
  assert.equal(result.ok, true);
});

test('doctor calendar check: no warning with 60 or 61 days left; warning on the last day and after coverage ends', async (t) => {
  for (const days of [61, 60, 365]) {
    const { service } = await doctorRig(t, { now: daysBeforeEnd(days) });
    const result = await service.doctor({});
    assert.deepEqual(calendarCheck(result), { name: 'calendar', ok: true, coverage: '覆盖 2026–2027 年' }, `${days} days`);
    assert.equal(result.ok, true);
  }
  for (const days of [0, -10]) {
    const { service } = await doctorRig(t, { now: daysBeforeEnd(days) });
    const check = calendarCheck(await service.doctor({}));
    assert.equal(check.ok, true);
    assert.equal(check.warning, 'CALENDAR_EXPIRING', `${days} days`);
  }
});

test('doctor calendar check: an unavailable calendar still fails without the expiry warning', async (t) => {
  const r = await doctorRig(t, { now: daysBeforeEnd(10) });
  await rm(r.calendarPath);
  assert.deepEqual(calendarCheck(await r.service.doctor({})), { name: 'calendar', ok: false, detail: 'CALENDAR_UNAVAILABLE' });
});

// ─── R1: embedded skill ──────────────────────────────────────────────────────
const SKILL_URL = new URL('../skills/jira-assistant/SKILL.md', import.meta.url);
const TOOLS = ['jira_query_worklogs', 'jira_preview_worklogs', 'jira_preview_restore', 'jira_preview_issue', 'jira_commit', 'jira_receipt',
  'jira_reconcile', 'jira_runs', 'jira_holidays', 'jira_doctor'];

test('SKILL.md has frontmatter, no raw field ids, no URLs and no local paths', async () => {
  const skill = await readFile(SKILL_URL, 'utf8');
  const front = /^---\r?\nname: jira-assistant\r?\ndescription: "[^"\n]+"\r?\n---\r?\n/.exec(skill);
  assert.ok(front, 'frontmatter with name and description');
  assert.doesNotMatch(skill, /customfield_\d+/);
  assert.doesNotMatch(skill, /https?:\/\//i);
  assert.doesNotMatch(skill, /\.venv|python|[A-Za-z]:\\|\.env\b|accounts\.json|\boutput\/|\bruns\//i, 'no interpreter paths or file workflow');
  assert.doesNotMatch(skill, /\buf\d{4,}\b|[A-Z]{2,}-\d{4,}/, 'no real accounts or issue ids');
});

test('SKILL.md only names registered tools, covers all ten, and never names a removed one', async () => {
  const skill = await readFile(SKILL_URL, 'utf8');
  const named = new Set(skill.match(/jira_[a-z_]+/g));
  for (const name of named) assert.ok(TOOLS.includes(name), `unknown tool name ${name}`);
  for (const name of TOOLS) assert.ok(named.has(name), `missing tool ${name}`);
  for (const removed of ['jira_commit_worklogs', 'jira_reconcile_worklogs', 'jira_query_issue']) assert.ok(!skill.includes(removed), removed);
});

test('SKILL.md leads with the write rules and keeps the business rules', async () => {
  const skill = await readFile(SKILL_URL, 'utf8');
  const sections = skill.split(/^## /m);
  assert.match(sections[1], /^写入铁律/, 'the write rules are the first section');
  const rules = sections[1];
  for (const phrase of ['预览台账', '完整展示', '明确同意', '允许一次', '最后一道关口', '绝不主动调用', '循环', '重试', 'jira_reconcile', '先删后加', '两份台账']) {
    assert.ok(rules.includes(phrase), `write rules mention ${phrase}`);
  }
  for (const phrase of ['BA、DA', 'Epic', 'Sub-task', '全局月度检查', '当前令牌可见', '20:00–21:59', 'leave', '可恢复', 'A.3', 'ACC', 'Given', 'Resolve', 'Closed',
    'Resolution', '完成', '关掉', '成功、失败、跳过', '不要自行放大', '备注', '凭空编造']) {
    assert.ok(skill.includes(phrase), `skill mentions ${phrase}`);
  }
  for (const field of ['Story Point', 'Start Date', 'End Date', 'Working Stage', 'Description', 'Devops Team', 'Epic Link', 'Request Source', 'Components']) {
    assert.ok(skill.includes(field), `A.3 field ${field}`);
  }
});

test('package.json ships the skill file and the file exists', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('skills/jira-assistant/SKILL.md'));
  assert.ok(!pkg.files.some((f) => f.startsWith('scripts')), 'scripts are not packaged');
  assert.ok((await readFile(SKILL_URL, 'utf8')).length > 1000);
});

// ─── R1: registration ────────────────────────────────────────────────────────
async function pluginRig(t, { skills = 'ok', skillsRegister } = {}) {
  const dir = await scratch(t, 'jira-hardening-');
  const configPath = join(dir, 'jira.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  const tools = new Map();
  const registered = [];
  const state = { disposed: 0, injectCalls: [] };
  const ctx = { tools: { register: (tool) => tools.set(tool.name, tool) },
    inject(deps, callback) {
      state.injectCalls.push(deps);
      if (deps[0] === 'skills') {
        if (skills === 'none') return; // host without a skills service: the callback never runs
        if (skills === 'throwing-inject') throw new Error('inject exploded');
        callback({ effect(fn) { state.dispose = fn(); },
          skills: { register(definition) { if (skillsRegister) return skillsRegister(definition); registered.push(definition);
            return () => { state.disposed++; }; } } });
      }
    } };
  const profilePath = join(dir, 'profiles.json');
  await writeFile(profilePath, await readFile(new URL('../jira-assistant.profiles.example.json', import.meta.url), 'utf8'));
  plugin.apply(ctx, { configPath, dbPath: ':memory:', profilePath, calendarPath: join(dir, 'calendar.json'),
    store: { getToken: async () => 'SYN-T0KEN' }, transport: async () => { throw new Error('NETWORK_MUST_NOT_BE_CALLED'); } });
  await writeFile(join(dir, 'calendar.json'), JSON.stringify(calendarDoc('chinese_calendar')));
  const exec = {};
  const doctor = async () => JSON.parse(await tools.get('jira_doctor').execute({}, exec));
  return { tools, registered, state, doctor };
}
const skillCheck = (result) => result.checks.find((c) => c.name === 'skill');

test('with a skills service the skill is registered once with the documented definition and doctor reports it', async (t) => {
  const r = await pluginRig(t);
  assert.equal(r.registered.length, 1);
  const definition = r.registered[0];
  assert.equal(definition.name, 'jira-assistant');
  assert.equal(definition.source, 'bundled'); // SkillRegistration requires a string `source`
  assert.ok(typeof definition.description === 'string' && definition.description.length > 0);
  assert.deepEqual(definition.invocation, { modelInvocable: true, userInvocable: true });
  assert.equal(definition.content, await readFile(SKILL_URL, 'utf8'));
  assert.deepEqual(r.state.injectCalls.filter((d) => d[0] === 'skills'), [['skills']]);
  for (const name of ['jira_query_worklogs', 'jira_preview_worklogs', 'jira_preview_restore', 'jira_preview_issue', 'jira_commit', 'jira_receipt',
    'jira_reconcile', 'jira_runs', 'jira_holidays', 'jira_doctor']) assert.ok(r.tools.has(name), name);
  const result = await r.doctor();
  assert.deepEqual(skillCheck(result), { name: 'skill', ok: true, registered: true });
  assert.equal(result.ok, true);
  // Release resets the flag and disposes the registration.
  r.state.dispose();
  assert.equal(r.state.disposed, 1);
  assert.deepEqual(skillCheck(await r.doctor()), { name: 'skill', ok: true, registered: false, warning: 'SKILL_NOT_REGISTERED' });
});

test('without a skills service every tool is still registered and doctor warns SKILL_NOT_REGISTERED without changing ok', async (t) => {
  const withSkill = await pluginRig(t);
  const without = await pluginRig(t, { skills: 'none' });
  assert.deepEqual([...without.tools.keys()].sort(), [...withSkill.tools.keys()].sort());
  assert.equal(without.registered.length, 0);
  const result = await without.doctor();
  assert.deepEqual(skillCheck(result), { name: 'skill', ok: true, registered: false, warning: 'SKILL_NOT_REGISTERED' });
  assert.equal(result.ok, (await withSkill.doctor()).ok, 'the warning does not affect doctor.ok');
});

test('a failing register() or inject() never throws out of apply', async (t) => {
  const failing = await pluginRig(t, { skillsRegister: () => { throw new Error('duplicate skill'); } });
  assert.ok(failing.tools.has('jira_doctor'));
  assert.equal(skillCheck(await failing.doctor()).warning, 'SKILL_NOT_REGISTERED');
  const exploding = await pluginRig(t, { skills: 'throwing-inject' });
  assert.ok(exploding.tools.has('jira_commit'));
  assert.equal(skillCheck(await exploding.doctor()).registered, false);
  // A disposer that throws on release is contained too.
  const brittle = await pluginRig(t, { skillsRegister: () => () => { throw new Error('dispose failed'); } });
  assert.equal(skillCheck(await brittle.doctor()).registered, true);
  assert.doesNotThrow(() => brittle.state.dispose());
  assert.equal(skillCheck(await brittle.doctor()).registered, false);
});

// ─── R6: single-key query path ───────────────────────────────────────────────
// Minimal read-only Jira double: one issue, one worklog. Every request is recorded so the
// tests can tell which code path ran and that nothing but GETs was sent.
function singleKeyJira() {
  const requests = [];
  const issue = { id: '1001', key: 'TEST-1', fields: { project: { key: 'TEST' }, issuetype: { id: '5', name: 'Sub-task', subtask: true },
    assignee: { key: 'uf1', name: 'uf1' }, summary: 'Synthetic summary', status: { name: 'Closed' }, resolution: { name: 'Done' } } };
  const worklogs = [{ id: '1', issueId: '1001', author: { key: 'uf1', name: 'uf1' }, started: '2026-12-01T09:00:00.000+0800', timeSpentSeconds: 3600, comment: 'synthetic' },
    { id: '2', issueId: '1001', author: { key: 'uf1', name: 'uf1' }, started: '2026-12-02T09:00:00.000+0800', timeSpentSeconds: 1800, comment: 'synthetic' }];
  const json = (body) => Response.json(body, { status: 200 });
  const transport = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    requests.push({ method, url });
    assert.equal(method, 'GET', 'a read-only query never writes');
    const rest = url.slice((INSTANCE + '/rest/api/2').length);
    const path = rest.split('?')[0];
    if (path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    if (path === '/issue/TEST-1') return json(issue);
    if (path === '/issue/1001/worklog') {
      const query = new URL(url).searchParams;
      return json({ startAt: Number(query.get('startAt')), maxResults: worklogs.length, total: worklogs.length, worklogs });
    }
    if (path === '/search') {
      const query = new URL(url).searchParams;
      return json({ startAt: Number(query.get('startAt')), maxResults: 50, total: 1, issues: [issue] });
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { requests, transport, searches: () => requests.filter((r) => r.url.includes('/search?')) };
}
async function singleKeyRig(t) {
  const dir = await scratch(t, 'jira-hardening-');
  const configPath = join(dir, 'jira.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  const jira = singleKeyJira();
  const exportsDir = join(dir, 'exports');
  const service = createWorklogService({ configPath, dbPath: ':memory:', exportsDir, profilePath: join(dir, 'no-profiles.json'),
    calendarPath: join(dir, 'no-calendar.json'), store: { getToken: async () => 'SYN-T0KEN' }, transport: jira.transport,
    now: () => Date.UTC(2026, 11, 23, 2, 0) });
  t.after(() => service.close());
  return { service, jira, exportsDir };
}

test('single-key query returns summary, type, status, resolution, assignee and worklogs without a search', async (t) => {
  const { service, jira } = await singleKeyRig(t);
  for (const input of [{ keys: 'TEST-1' }, { keys: ' TEST-1 ' }, { keys: ['TEST-1'] }, { keys: 'TEST-1', by: 'entry' }]) {
    const result = await service.queryWorklogs(input);
    assert.equal(result.mode, 'issue', JSON.stringify(input));
    assert.equal(result.issue.key, 'TEST-1');
    assert.equal(result.issue.summary, 'Synthetic summary');
    assert.deepEqual(result.issue.type, { id: '5', name: 'Sub-task', subtask: true });
    assert.equal(result.issue.status, 'Closed');
    assert.equal(result.issue.resolution, 'Done');
    assert.equal(result.issue.assigneeKey, 'uf1');
    assert.deepEqual(result.worklogs.map((w) => [w.id, w.seconds]), [['1', 3600], ['2', 1800]]);
    assert.equal(result.complete, true);
  }
  assert.equal(jira.searches().length, 0, 'the issue path does not search');
});

test('single-key query passes from/to through and still validates the date range', async (t) => {
  const { service } = await singleKeyRig(t);
  const day = await service.queryWorklogs({ keys: 'TEST-1', from: '2026-12-02', to: '2026-12-02' });
  assert.equal(day.mode, 'issue');
  assert.deepEqual(day.worklogs.map((w) => w.id), ['2']);
  assert.deepEqual(day.filter, { from: '2026-12-02', to: '2026-12-02' });
  const open = await service.queryWorklogs({ keys: 'TEST-1', from: '2026-12-02' });
  assert.deepEqual(open.worklogs.map((w) => w.id), ['2']);
  await assert.rejects(service.queryWorklogs({ keys: 'TEST-1', from: '2026-12-03', to: '2026-12-02' }), (e) => e.code === 'INVALID_REQUEST');
});

test('single-key query: epics, jql, project, export, uf/author or a non-entry "by" take the normal path', async (t) => {
  const variants = [
    { epics: 'TEST-1' },
    { keys: 'TEST-1', epics: 'TEST-1' },
    { keys: 'TEST-1', jql: 'status = Closed' },
    { jql: 'status = Closed' },
    { keys: 'TEST-1', project: 'TEST' },
    { keys: 'TEST-1', export: 'json' },
    { keys: 'TEST-1', by: 'issue' },
    { keys: 'TEST-1', by: 'author' },
    { keys: 'TEST-1', uf: 'uf1' },
    { keys: 'TEST-1', author: 'uf1' },
  ];
  for (const input of variants) {
    const { service, jira } = await singleKeyRig(t);
    const result = await service.queryWorklogs(input);
    assert.notEqual(result.mode, 'issue', JSON.stringify(input));
    assert.ok(jira.searches().length > 0, 'normal path resolves its scope with a search: ' + JSON.stringify(input));
    assert.equal(typeof result.count, 'number', JSON.stringify(input));
    assert.equal(result.by, input.by ?? 'entry');
  }
});

test('more than one key takes the normal path, and a missing selector is still refused', async (t) => {
  const { service, jira } = await singleKeyRig(t);
  const result = await service.queryWorklogs({ keys: 'TEST-1,TEST-2' }).catch((e) => e);
  assert.notEqual(result?.mode, 'issue');
  assert.ok(jira.searches().length > 0);
  await assert.rejects(service.queryWorklogs({}), (e) => e.code === 'SELECTOR_REQUIRED');
  await assert.rejects(service.queryWorklogs({ keys: '  ' }), (e) => e.code === 'SELECTOR_REQUIRED');
});

// ─── R6: tool surface ────────────────────────────────────────────────────────
test('the plugin registers exactly the ten tools, none of the removed ones, and every description routes writes through jira_commit', async (t) => {
  const r = await pluginRig(t);
  assert.deepEqual([...r.tools.keys()].sort(), [...TOOLS].sort());
  for (const removed of ['jira_query_issue', 'jira_commit_worklogs', 'jira_reconcile_worklogs']) assert.ok(!r.tools.has(removed), removed);
  for (const tool of r.tools.values()) {
    const text = tool.description + JSON.stringify(tool.parameters);
    for (const removed of ['jira_query_issue', 'jira_commit_worklogs', 'jira_reconcile_worklogs']) assert.ok(!text.includes(removed), `${tool.name} mentions ${removed}`);
    for (const name of text.match(/jira_[a-z_]+/g) ?? []) assert.ok(TOOLS.includes(name), `${tool.name} mentions unknown tool ${name}`);
    if (tool.name === 'jira_commit') assert.ok(tool.description.includes('唯一的提交/写入工具'));
    else assert.ok(tool.description.includes('写入只能经由 jira_commit'), `${tool.name} description`);
  }
});

// ─── R7: global 8h/duplicate check across every visible project ──────────────
// Data-driven Jira double. Project TEST is the account's Allowed_Project; EXT issues are
// visible to the token but outside it. The double is deliberately hostile: search replies
// carry issue summaries and worklog comments even though only fields=worklog is requested,
// and the embedded worklog list is truncated per issue so the fill-in path is exercised.
const G_PREFIX = INSTANCE + '/rest/api/2';
const G_DAYS = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2027-01-01'];
const G_DEC = ['2026-12-01', '2026-12-02', '2026-12-03'];
const G_LIMIT = 8 * 3600;
const G_ON = { version: 1, rules: { globalMonthlyCheck: true } };
const G_OFF = { version: 1, rules: { globalMonthlyCheck: false } };
const SCOPE_ZH = '；8 小时与重复校验范围：当前令牌可见的全部项目';
const nonGet = (jira) => jira.requests.filter((r) => r.method !== 'GET');

function worldArb(rng) {
  let next = 1000;
  const worklog = (external) => {
    const id = String(next++);
    return { id, author: gen.pick(['uf1', 'uf1', 'other'])(rng), day: gen.pick(G_DAYS)(rng), clock: gen.pick(['08:00', '09:30', '13:00'])(rng),
      seconds: gen.int(1, 16)(rng) * 900, comment: external ? gen.marker()(rng) : `c${id}` };
  };
  const issue = (key, id, external) => ({ key, id: String(id), external, summary: external ? gen.marker()(rng) : `S-${key}`,
    embedCap: gen.int(0, 3)(rng), worklogs: Array.from({ length: gen.int(0, 5)(rng) }, () => worklog(external)) });
  const issues = [issue('TEST-1', 1001, false)];
  for (let k = 2, n = gen.int(0, 3)(rng) + 1; k <= n; k++) issues.push(issue(`TEST-${k}`, 1000 + k, false));
  const externals = [];
  for (let k = 0, n = gen.int(1, 4)(rng); k < n; k++) externals.push(issue(`EXT-${11 + k}`, 2011 + k, true));
  // At least one external issue always carries the author's December time and is fully truncated.
  externals[0].worklogs.push({ ...worklog(true), author: 'uf1', day: '2026-12-01' });
  externals[0].embedCap = 0;
  issues.push(...externals);
  const markers = issues.filter((i) => i.external).flatMap((i) => [i.summary, ...i.worklogs.map((w) => w.comment)]);
  return { issues, markers, pageSize: gen.int(1, 4)(rng), mode: 'ok' };
}
const refDaySum = (world, author, day) => world.issues.flatMap((i) => i.worklogs)
  .filter((w) => w.author === author && w.day === day).reduce((sum, w) => sum + w.seconds, 0);

function worldJira(world) {
  const requests = [];
  const jqls = [];
  const byId = new Map(world.issues.map((i) => [i.id, i]));
  const json = (body, status = 200) => Response.json(body, { status });
  const wire = (issue, w) => ({ id: w.id, issueId: issue.id, author: { key: w.author, name: w.author },
    started: `${w.day}T${w.clock}:00.000+0800`, timeSpentSeconds: w.seconds, comment: w.comment });
  let nextId = 9000;
  const transport = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    requests.push({ method, url });
    assert.ok(url.startsWith(G_PREFIX + '/'), 'unexpected host ' + url);
    const path = url.slice(G_PREFIX.length).split('?')[0];
    const query = new URL(url).searchParams;
    let match;
    if (method === 'GET' && path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    if (method === 'GET' && path === '/search') {
      const jql = query.get('jql') ?? '';
      jqls.push(jql);
      const parts = /^worklogAuthor = "([^"]+)" AND worklogDate >= "(\d{4}-\d\d-\d\d)" AND worklogDate <= "(\d{4}-\d\d-\d\d)"$/.exec(jql);
      if (!parts) throw new Error('UNEXPECTED_JQL ' + jql);
      const [, author, since, until] = parts;
      const start = Number(query.get('startAt'));
      const size = Number(query.get('maxResults'));
      const list = world.issues.filter((i) => i.worklogs.some((w) => w.author === author && w.day >= since && w.day <= until))
        .sort((a, b) => Number(a.id) - Number(b.id));
      if (world.mode === 'budget') return json({ startAt: start, maxResults: size, total: 2001, issues: [] });
      const total = world.mode === 'shortPage' ? list.length + 1 : list.length;
      return json({ startAt: start, maxResults: size, total, issues: list.slice(start, start + size).map((i) => ({ id: i.id, key: i.key,
        fields: { summary: i.summary, worklog: { startAt: 0, maxResults: Math.max(1, i.embedCap), total: i.worklogs.length,
          worklogs: i.worklogs.slice(0, i.embedCap).map((w) => wire(i, w)) } } })) });
    }
    if (method === 'GET' && (match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path))) {
      const issue = world.issues.find((i) => i.key === match[1]);
      if (!issue) return new Response('', { status: 404 });
      return json({ id: issue.id, key: issue.key, fields: { project: { key: issue.key.split('-')[0] },
        issuetype: { id: '2', name: 'Task', subtask: false }, assignee: null, summary: issue.summary } });
    }
    if ((match = /^\/issue\/(\d+)\/worklog$/.exec(path))) {
      const issue = byId.get(match[1]);
      if (!issue) return new Response('', { status: 404 });
      if (method === 'GET') {
        if (world.mode === 'fillFail' && issue.external) return new Response('', { status: 500 });
        const start = Number(query.get('startAt'));
        const size = Number(query.get('maxResults'));
        const total = issue.worklogs.length;
        return json({ startAt: start, maxResults: Math.min(size, Math.max(1, total - start)), total,
          worklogs: issue.worklogs.slice(start, start + size).map((w) => wire(issue, w)) });
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['comment', 'started', 'timeSpentSeconds']);
        const row = { id: String(nextId++), author: 'uf1', day: body.started.slice(0, 10), clock: body.started.slice(11, 16),
          seconds: body.timeSpentSeconds, comment: body.comment };
        issue.worklogs.push(row);
        return json(wire(issue, row), 201);
      }
    }
    if (method === 'GET' && (match = /^\/issue\/(\d+)\/worklog\/(\d+)$/.exec(path))) {
      const issue = byId.get(match[1]);
      const row = issue?.worklogs.find((w) => w.id === match[2]);
      return row ? json(wire(issue, row)) : new Response('', { status: 404 });
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { requests, jqls, byId, transport };
}

async function globalEnv(t, profile = G_ON) {
  const dir = await scratch(t, 'jira-global-');
  const configPath = join(dir, 'jira.json');
  const profilePath = join(dir, 'profiles.json');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  await writeFile(profilePath, JSON.stringify(profile));
  return { dir, profilePath,
    setProfile: (next) => writeFile(profilePath, JSON.stringify(next)),
    open(world) {
      const jira = worldJira(world);
      const service = createWorklogService({ configPath, dbPath: ':memory:', profilePath, calendarPath: join(dir, 'no-calendar.json'),
        store: { getToken: async () => 'SYN-T0KEN' }, transport: jira.transport, now: () => Date.UTC(2026, 11, 23, 2, 0), ttlMs: 60_000 });
      return { service, jira };
    } };
}
const approvalSpy = (answer = 'allowed-once') => { const calls = []; return { calls, request: async (req) => { calls.push(req); return answer; } }; };
const G_EXEC = { agent: { id: 'a' }, callId: 'c' };
const reasons = (error) => error.detail.rows.map((r) => [r.row, r.reason]);
const tryPreview = (service, input) => service.previewBatch(input).then((preview) => ({ preview }), (error) => ({ error }));

// Feature: jira-assistant-mvp-hardening, Property 3: 全局日合计等于参考合计
test('Property 3: the global daily sum equals the reference sum, with no project clause and only the four fields', async (t) => {
  const env = await globalEnv(t);
  const arb = (rng) => ({ world: worldArb(rng), day: gen.pick(G_DEC)(rng), seconds: gen.int(1, 16)(rng) * 900 });
  await gen.forAll('global daily sum equals reference sum', arb, async ({ world, day, seconds }) => {
    const { service, jira } = env.open(world);
    try {
      // Service level: the 8h verdict for one added row matches the reference total over all projects.
      const reference = refDaySum(world, 'uf1', day);
      const { preview, error } = await tryPreview(service, { rows: [
        { op: 'add', uf: 'uf1', issue: 'TEST-1', day, startTime: '10:00', seconds, comment: 'NEW-ROW' }] });
      if (reference + seconds > G_LIMIT) {
        assert.equal(error?.code, 'PREFLIGHT_FAILED', 'over the limit must be refused');
        assert.deepEqual(reasons(error), [[1, 'DAILY_LIMIT_EXCEEDED']]);
      } else {
        assert.equal(error, undefined, 'within the limit must be accepted');
        assert.equal(preview.status, 'preview');
      }
      assert.ok(jira.jqls.length >= 1, 'the global check ran');
      for (const jql of jira.jqls) assert.doesNotMatch(jql, /project/i);
      for (const request of jira.requests.filter((r) => r.url.includes('/search?'))) {
        assert.equal(new URL(request.url).searchParams.get('fields'), 'worklog');
      }
      assert.equal(nonGet(jira).length, 0, 'preview never writes');

      // Reader level: the aggregate path never asserts scope and returns only the four fields.
      const rest = createJiraRest({ baseUrl: INSTANCE, authorization: 'Bearer fake-only', transport: jira.transport,
        projects: ['TEST'], expectedUserKey: 'uf1' });
      const since = day.slice(0, 8) + '01';
      const until = day.slice(0, 8) + '31';
      const jql = `worklogAuthor = "uf1" AND worklogDate >= "${since}" AND worklogDate <= "${until}"`;
      const result = await rest.searchWorklogAggregate(jql, { maxResults: world.pageSize });
      assert.equal(result.complete, true);
      for (const w of result.worklogs) assert.deepEqual(Object.keys(w).sort(), ['authorKey', 'issueKey', 'seconds', 'started']);
      assert.ok(result.worklogs.some((w) => w.issueKey.startsWith('EXT-')), 'out-of-scope issues are aggregated');
      const sum = result.worklogs.filter((w) => w.authorKey === 'uf1' && w.started.slice(0, 10) === day)
        .reduce((total, w) => total + w.seconds, 0);
      assert.equal(sum, reference);
      assert.equal(nonGet(jira).length, 0);
    } finally { service.close(); }
  });
});

// Feature: jira-assistant-mvp-hardening, Property 5: 写入不越出 Allowed_Projects 且不泄露外部内容
test('Property 5: writes stay in Allowed_Projects and external summaries/comments never surface', async (t) => {
  const env = await globalEnv(t);
  const arb = (rng) => {
    const world = worldArb(rng);
    const testKeys = world.issues.filter((i) => !i.external).map((i) => i.key);
    const rows = gen.array((r) => ({ issue: gen.pick(testKeys)(r), day: gen.pick(G_DEC)(r), seconds: gen.int(1, 8)(r) * 900 }), 1, 3)(rng);
    return { world, rows: rows.map((row, i) => ({ op: 'add', uf: 'uf1', ...row, startTime: ['09:00', '11:00', '15:00'][i], comment: `NEW-${i}` })) };
  };
  await gen.forAll('writes stay in scope and nothing external leaks', arb, async ({ world, rows }) => {
    const { service, jira } = env.open(world);
    try {
      const approval = approvalSpy();
      const surfaces = [];
      const { preview, error } = await tryPreview(service, { rows });
      if (error) {
        surfaces.push(JSON.stringify({ code: error.code, message: error.message, detail: error.detail }));
        assert.equal(nonGet(jira).length, 0, 'a refused preview writes nothing');
      } else {
        surfaces.push(JSON.stringify(preview));
        const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec: G_EXEC });
        assert.equal(done.status, 'completed');
        surfaces.push(JSON.stringify(done), JSON.stringify(service.receipt({ batchId: preview.batchId })), JSON.stringify(approval.calls));
        assert.equal(approval.calls.length, 1);
        assert.ok(approval.calls[0].reason.includes(SCOPE_ZH), 'approval text states the scope');
        assert.equal(nonGet(jira).length, rows.length);
      }
      for (const request of nonGet(jira)) {
        const issue = jira.byId.get(/^\/issue\/(\d+)\/worklog/.exec(request.url.slice(G_PREFIX.length))[1]);
        assert.ok(issue && ['TEST'].includes(issue.key.split('-')[0]), 'write target ' + issue?.key);
      }
      for (const surface of surfaces) {
        for (const mark of world.markers) assert.ok(!surface.includes(mark), 'external marker leaked: ' + mark);
      }
    } finally { service.close(); }
  });
});

test('approval text states the check scope when globalMonthlyCheck is on and omits it when off', async (t) => {
  const world = () => ({ issues: [{ key: 'TEST-1', id: '1001', external: false, summary: 'S', embedCap: 3, worklogs: [] },
    { key: 'EXT-11', id: '2011', external: true, summary: 'X', embedCap: 3,
      worklogs: [{ id: '1', author: 'uf1', day: '2026-12-01', clock: '09:00', seconds: 3600, comment: 'x' }] }], markers: [], pageSize: 4, mode: 'ok' });
  const row = { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: 'scope line' };
  const texts = {};
  for (const [label, profile] of [['on', G_ON], ['off', G_OFF]]) {
    const env = await globalEnv(t, profile);
    const { service } = env.open(world());
    const approval = approvalSpy();
    const preview = await service.previewBatch({ rows: [row] });
    assert.equal((await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec: G_EXEC })).status, 'completed');
    assert.equal(approval.calls.length, 1);
    texts[label] = approval.calls[0];
    service.close();
  }
  for (const text of [texts.on.reason, texts.on.displayReason.zh, texts.on.displayReason['zh-cn']]) assert.ok(text.includes(SCOPE_ZH));
  assert.ok(texts.on.displayReason.en.includes('all projects visible to the current token'));
  for (const text of [texts.off.reason, texts.off.displayReason.zh, texts.off.displayReason['zh-cn'], texts.off.displayReason.en]) {
    assert.doesNotMatch(text, /8 小时与重复校验范围|当前令牌可见|visible to the current token/);
  }
  // The line sits right after the head and the rest of the text is unchanged.
  assert.equal(texts.on.reason.replace(SCOPE_ZH, '').replace(/[0-9a-f]{8}：/, 'ID：').replace(/摘要 [0-9a-f]{12}/, '摘要 D'),
    texts.off.reason.replace(/[0-9a-f]{8}：/, 'ID：').replace(/摘要 [0-9a-f]{12}/, '摘要 D'));
});

test('the approval text is outside the frozen digest: toggling the profile between preview and commit still commits', async (t) => {
  const env = await globalEnv(t, G_ON);
  const { service, jira } = env.open({ issues: [{ key: 'TEST-1', id: '1001', external: false, summary: 'S', embedCap: 3, worklogs: [] }],
    markers: [], pageSize: 4, mode: 'ok' });
  const preview = await service.previewBatch({ rows: [
    { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: 'digest check' }] });
  await env.setProfile(G_OFF);
  const approval = approvalSpy();
  const done = await service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval, exec: G_EXEC });
  assert.equal(done.status, 'completed');
  assert.equal(done.digest, preview.digest, 'the frozen digest is unchanged');
  assert.ok(!approval.calls[0].reason.includes(SCOPE_ZH), 'the text follows the live profile');
  assert.equal(nonGet(jira).length, 1);
  service.close();
});

for (const mode of ['shortPage', 'budget', 'fillFail']) {
  test(`global check ${mode}: preview and commit-time recheck fail closed as GLOBAL_CHECK_INCOMPLETE with zero writes`, async (t) => {
    const env = await globalEnv(t);
    const fresh = () => ({ issues: [{ key: 'TEST-1', id: '1001', external: false, summary: 'S', embedCap: 3, worklogs: [] },
      { key: 'EXT-11', id: '2011', external: true, summary: 'X', embedCap: 0,
        worklogs: [{ id: '1', author: 'uf1', day: '2026-12-01', clock: '09:00', seconds: 3600, comment: 'x' }] }], markers: [], pageSize: 4, mode: 'ok' });
    const row = { op: 'add', uf: 'uf1', issue: 'TEST-1', day: '2026-12-02', startTime: '10:00', seconds: 3600, comment: `incomplete ${mode}` };
    // Preview: refused, no batch frozen, no write.
    const broken = fresh();
    broken.mode = mode;
    const first = env.open(broken);
    const { error } = await tryPreview(first.service, { rows: [row] });
    assert.equal(error?.code, 'PREFLIGHT_FAILED');
    assert.deepEqual(reasons(error), [[1, 'GLOBAL_CHECK_INCOMPLETE']]);
    assert.equal(nonGet(first.jira).length, 0);
    first.service.close();
    // Commit-time recheck: the data turns incomplete after preview; approval is granted but nothing is written.
    const world = fresh();
    const second = env.open(world);
    const preview = await second.service.previewBatch({ rows: [row] });
    world.mode = mode;
    const done = await second.service.commitBatch({ batchId: preview.batchId, digest: preview.digest }, { approval: approvalSpy(), exec: G_EXEC });
    assert.equal(done.status, 'paused');
    assert.equal(done.rows[0].state, 'failed');
    assert.equal(done.rows[0].reason, 'GLOBAL_CHECK_INCOMPLETE');
    assert.equal(nonGet(second.jira).length, 0);
    second.service.close();
  });
}

test('searchWorklogAggregate is reader-only: the writer surface does not expose it and the reader never writes', async () => {
  const world = { issues: [{ key: 'EXT-11', id: '2011', external: true, summary: 'X', embedCap: 3, worklogs: [] }], markers: [], pageSize: 4, mode: 'ok' };
  const jira = worldJira(world);
  const options = { baseUrl: INSTANCE, authorization: 'Bearer fake-only', transport: jira.transport, projects: ['TEST'], expectedUserKey: 'uf1' };
  assert.equal(typeof createJiraRest(options).searchWorklogAggregate, 'function');
  const writer = createJiraWorklogWriter({ ...options, authorizeWrite: async () => false });
  assert.equal(writer.searchWorklogAggregate, undefined);
  assert.equal(typeof writer.search, 'function');
  // Strict argument validation, shared with search.
  const rest = createJiraRest(options);
  await assert.rejects(rest.searchWorklogAggregate(''), (e) => e.code === 'INVALID_JQL');
  await assert.rejects(rest.searchWorklogAggregate('x', { maxResults: 0 }), (e) => e.code === 'INVALID_LIMITS');
  assert.equal(nonGet(jira).length, 0);
});

// ─── Property 4: tool-name contract ──────────────────────────────────────────
// Feature: jira-assistant-mvp-hardening, Property 4: 工具名契约
test('Property 4: every jira_* name in README, the rules tab and SKILL.md is a registered tool, and exactly ten are registered', async (t) => {
  const r = await pluginRig(t);
  const registered = new Set(r.tools.keys());
  assert.equal(registered.size, 10);
  assert.deepEqual([...registered].sort(), [...TOOLS].sort());
  const sources = ['README.md', 'ui/client.js', 'skills/jira-assistant/SKILL.md'];
  const pool = [];
  for (const file of sources) {
    const text = await readFile(join(root, ...file.split('/')), 'utf8');
    const tokens = text.match(/(?<![A-Za-z0-9])jira_[A-Za-z0-9_]*[A-Za-z0-9]/g) ?? [];
    assert.ok(tokens.length > 0, `${file} names at least one tool`);
    for (const token of tokens) pool.push({ file, token });
  }
  for (const { file, token } of pool) assert.ok(registered.has(token), `${file} names unregistered tool ${token}`);
  await gen.forAll('tool-name contract', gen.array(gen.pick(pool), 1, 8), (sample) => sample.every(({ token }) => registered.has(token)));
});

// ─── Test isolation guard: no test may fall back to the real %USERPROFILE%\.dsh profile ──────────
// A call without an explicit profilePath resolves defaultProfilesPath() and silently picks up the
// developer's real profile (for example globalMonthlyCheck: true), which makes tests machine-dependent.
test('every service/plugin call site in tests passes an explicit profilePath', async () => {
  // Returns the text between the parens of the call that opens at `open` (comment- and string-aware).
  const callArgs = (src, open) => {
    let depth = 0, quote = null;
    for (let i = open; i < src.length; i++) {
      const c = src[i], n = src[i + 1];
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
      if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2) + 1; if (i < 1) break; continue; }
      if (c === '\'' || c === '"' || c === '`') quote = c;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return src.slice(open + 1, i);
    }
    throw new Error('unbalanced call');
  };
  const files = [];
  for (const dir of ['test', 'qa']) {
    for (const name of await readdir(join(root, dir))) if (name.endsWith('.mjs')) files.push(join(dir, name));
  }
  files.push(join('ui', 'client.test.mjs'), 'demo.mjs', 'preview-smoke.mjs');
  const factory = new RegExp('\\bcreate(?:Worklog|Issue)Service\\(', 'g');
  const loadsPlugin = /import\(\s*'\.\.?\/index\.mjs'\s*\)|from\s+'\.\.?\/index\.mjs'/;
  const apply = new RegExp('(?:\\bplugin\\.|(?<![\\w.]))apply\\(', 'g');
  const missing = [];
  let sites = 0;
  for (const rel of files) {
    let src;
    try { src = await readFile(join(root, rel), 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const patterns = loadsPlugin.test(src) ? [factory, apply] : [factory];
    for (const re of patterns) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(src));) {
        sites++;
        if (!/\bprofilePath\b/.test(callArgs(src, m.index + m[0].length - 1))) {
          missing.push(`${rel}:${src.slice(0, m.index).split('\n').length} ${m[0]}`);
        }
      }
    }
  }
  assert.ok(sites >= 10, `guard scanned only ${sites} call sites; the scan is probably broken`);
  assert.deepEqual(missing, [], 'these call sites would load the real default profile; pass profilePath: join(dir, "no-profiles.json")');
});
