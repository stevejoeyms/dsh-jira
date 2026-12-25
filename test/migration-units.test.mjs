import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseProfiles, emptyProfiles, loadProfiles, ProfileError } from '../src/profiles.mjs';
import { parseCalendar, loadCalendar, unavailableCalendar, CalendarError } from '../src/calendar-cn.mjs';
import { resolveScope, SelectorError } from '../src/selectors.mjs';

const profileError = (code) => (e) => e instanceof ProfileError && e.code === code;
const calendarError = (code) => (e) => e instanceof CalendarError && e.code === code;
const selectorError = (code) => (e) => e instanceof SelectorError && e.code === code;

const PROFILE = {
  version: 1,
  custom_fields: { acc: 'customfield_10100', story_points: 'customfield_10101', team: 'customfield_10102', category: 'customfield_10103' },
  field_types: { number_fields: ['story_points'], multi_user_fields: ['team'], picker_fields: ['category'] },
  field_mappings: { category: { OptionA: '10001', OptionB: '10002' } },
  projects: {
    TEST: {
      clone: { copy_fields: ['summary', 'story_points'], drop_fields: ['description'] },
      workflow: { status_chain: ['Open', 'In Progress', 'Done'] },
      worklog: { default_time_range: ['09:30', '18:00'], timezone: '+0900' },
      field_mappings: { category: { OptionA: '20001' } },
      acc_field: 'customfield_10100',
      required_fields: ['summary'],
      ownership: { mode: 'enforce', roles: { uf1: 'BA' }, epic_allowlist: { uf1: ['TEST-1'] } },
    },
  },
  rules: { globalMonthlyCheck: true, ownership: 'advisory' },
};

test('profiles parse valid metadata and expose project-scoped lookups', () => {
  const p = parseProfiles(JSON.stringify(PROFILE));
  assert.equal(p.configured, true);
  assert.equal(p.fieldId('story_points'), 'customfield_10101');
  assert.equal(p.fieldId('summary'), 'summary');
  assert.equal(p.fieldId('nope'), null);
  assert.equal(p.isLogical('story_points'), true);
  assert.equal(p.isLogical('summary'), false);
  assert.equal(p.fieldKind('story_points'), 'number_fields');
  assert.equal(p.fieldKind('team'), 'multi_user_fields');
  assert.equal(p.fieldKind('acc'), 'raw');
  assert.equal(p.optionId('category', 'optiona', 'TEST'), '20001');
  assert.equal(p.optionId('category', 'OPTIONB', 'OTHER'), '10002');
  assert.equal(p.optionId('category', 'missing', 'TEST'), null);
  assert.deepEqual(p.optionNames('category', 'TEST').sort(), ['OptionA', 'OptionB']);
  assert.deepEqual(p.cloneCopyFields('TEST'), ['summary', 'story_points']);
  assert.deepEqual(p.cloneDropFields('TEST'), ['description']);
  assert.deepEqual(p.statusChain('TEST'), ['Open', 'In Progress', 'Done']);
  assert.deepEqual(p.timeRange('TEST'), ['09:30', '18:00']);
  assert.deepEqual(p.timeRange('OTHER'), ['20:00', '21:59']);
  assert.equal(p.timezone('TEST'), '+0900');
  assert.equal(p.timezone('OTHER'), '+0800');
  assert.equal(p.accField('TEST'), 'customfield_10100');
  assert.equal(p.accField('OTHER'), 'customfield_10100');
  assert.deepEqual(p.requiredFields('TEST'), ['summary']);
  assert.equal(p.globalMonthlyCheck(), true);
  assert.equal(p.ownershipMode('TEST'), 'enforce');
  assert.equal(p.ownershipMode('OTHER'), 'advisory');
  assert.deepEqual(p.ownershipRoles('TEST'), { uf1: 'BA' });
  assert.deepEqual(p.epicAllowlist('TEST'), { uf1: ['TEST-1'] });
  assert.equal(p.epicLinkField(), null);
});

test('profiles expose the configured epic link custom field', () => {
  const p = parseProfiles(JSON.stringify({ ...PROFILE, custom_fields: { ...PROFILE.custom_fields, epic_link: 'customfield_10001' } }));
  assert.equal(p.epicLinkField(), 'customfield_10001');
});

test('empty profiles are unconfigured and disable the global check', () => {
  const p = emptyProfiles();
  assert.equal(p.configured, false);
  assert.equal(p.globalMonthlyCheck(), false);
  assert.equal(p.ownershipMode('TEST'), 'off');
  assert.deepEqual(p.timeRange('TEST'), ['20:00', '21:59']);
  assert.equal(p.accField('TEST'), null);
});

test('profiles reject malformed documents with stable codes', () => {
  const bad = (patch, code = 'PROFILE_INVALID') => {
    const doc = { ...structuredClone(PROFILE), ...patch };
    assert.throws(() => parseProfiles(JSON.stringify(doc)), profileError(code));
  };
  bad({ version: 2 });
  bad({ extra: true });
  bad({ custom_fields: { a: 'not-a-field' } }, 'PROFILE_INVALID_FIELDS');
  bad({ custom_fields: { a: 'customfield_1', b: 'customfield_1' } }, 'PROFILE_INVALID_FIELDS');
  bad({ field_types: { number_fields: ['unknown'] } }, 'PROFILE_INVALID_FIELD_TYPES');
  bad({ field_types: { bogus: [] } }, 'PROFILE_INVALID_FIELD_TYPES');
  bad({ projects: { test: {} } }, 'PROFILE_INVALID_PROJECTS');
  bad({ projects: { TEST: { project_key: 'OTHER' } } }, 'PROFILE_INVALID_PROJECT');
  bad({ projects: { TEST: { clone: { copy_fields: ['status'] } } } }, 'PROFILE_INVALID_CLONE');
  bad({ projects: { TEST: { workflow: { status_chain: [''] } } } }, 'PROFILE_INVALID_WORKFLOW');
  bad({ projects: { TEST: { worklog: { default_time_range: ['18:00', '09:00'] } } } }, 'PROFILE_INVALID_WORKLOG');
  bad({ projects: { TEST: { ownership: { mode: 'loud' } } } }, 'PROFILE_INVALID_OWNERSHIP');
  bad({ rules: { ownership: 'loud' } }, 'PROFILE_INVALID_RULES');
  bad({ rules: { globalMonthlyCheck: 'yes' } }, 'PROFILE_INVALID_RULES');
  assert.throws(() => parseProfiles('{oops'), profileError('PROFILE_INVALID'));
  assert.throws(() => parseProfiles('[]'), profileError('PROFILE_INVALID'));
});

test('loadProfiles treats a missing file as unconfigured and an unreadable path as an error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = await loadProfiles(join(dir, 'nope.json'));
  assert.equal(missing.configured, false);
  const file = join(dir, 'p.json');
  await writeFile(file, '{bad');
  await assert.rejects(loadProfiles(file), profileError('PROFILE_INVALID'));
});

test('calendar covers bundled years, honors holidays and compensatory workdays, and fails closed outside coverage', async () => {
  const cal = await loadCalendar();
  assert.equal(cal.covers('2026-10-01'), true);
  assert.equal(cal.isWorkday('2026-10-01'), false);
  assert.equal(cal.isWorkday('2026-10-10'), true);
  assert.equal(cal.isWorkday('2026-10-12'), true);
  assert.ok(cal.holidayName('2026-10-01').length > 0);
  assert.ok(cal.workdayName('2026-10-10').length > 0);
  assert.equal(cal.holidayName('2026-10-12'), '');
  // 2027 is bundled (coverage ends 2027-12-31).
  assert.equal(cal.covers('2027-12-31'), true);
  assert.equal(cal.isWorkday('2027-01-01'), false);
  assert.ok(cal.holidayName('2027-01-01').length > 0);
  assert.equal(cal.isWorkday('2027-10-01'), false);
  assert.ok(cal.holidayName('2027-10-01').length > 0);
  assert.equal(cal.isWorkday('2027-03-10'), true);
  assert.equal(cal.isWorkday('2027-02-14'), true);
  // Out of coverage: first Monday after the coverage end.
  assert.equal(cal.covers('2028-01-03'), false);
  assert.throws(() => cal.isWorkday('2028-01-03'), calendarError('CALENDAR_COVERAGE_MISSING'));
  assert.equal(cal.isWorkday('2028-01-03', { allowWeekdayFallback: true }), true);
  assert.equal(cal.isWorkday('2028-01-01', { allowWeekdayFallback: true }), false);
  assert.throws(() => cal.isWorkday('2026-02-30'), calendarError('INVALID_DAY'));
  await assert.rejects(loadCalendar(join(tmpdir(), 'definitely-missing-calendar.json')), calendarError('CALENDAR_UNAVAILABLE'));
});

test('calendar rejects malformed documents and unavailable calendar refuses dates', () => {
  const good = { version: 1, source: 'synthetic', coverage: { from: '2026-01-01', to: '2026-12-31' },
    years: { 2026: { holidays: { '2026-10-01': 'H' }, workdays: { '2026-10-10': 'W' } } } };
  const parsed = parseCalendar(JSON.stringify(good));
  assert.equal(parsed.isWorkday('2026-10-10'), true);
  assert.equal(parsed.isWorkday('2026-10-01'), false);
  for (const mutate of [
    (d) => { d.version = 2; },
    (d) => { d.coverage = { from: '2026-12-31', to: '2026-01-01' }; },
    (d) => { d.coverage.from = '2026-13-01'; },
    (d) => { d.years['2026'].holidays['2025-01-01'] = 'x'; },
    (d) => { d.years['2026'].holidays['2026-10-01'] = 5; },
    (d) => { d.years['bad'] = {}; },
    (d) => { d.source = 1; },
  ]) {
    const doc = structuredClone(good); mutate(doc);
    assert.throws(() => parseCalendar(JSON.stringify(doc)), calendarError('CALENDAR_INVALID'));
  }
  const none = unavailableCalendar();
  assert.equal(none.covers('2026-10-01'), false);
  assert.throws(() => none.isWorkday('2026-10-01'), calendarError('CALENDAR_UNAVAILABLE'));
  assert.equal(none.isWorkday('2026-10-01', { allowWeekdayFallback: true }), true);
});

function fakeReader(issues) {
  const calls = [];
  const byKey = new Map(issues.map((i) => [i.key, i]));
  const search = async (jql, { fields = [] } = {}) => {
    calls.push(jql);
    const pick = (keys) => keys.map((k) => byKey.get(k)).filter(Boolean);
    let match;
    if ((match = /^issuekey in \(([^)]*)\)$/.exec(jql))) {
      return { complete: true, total: 1, issues: pick(match[1].split(',').map((s) => s.trim())) };
    }
    if ((match = /^\("Epic Link" in \(([^)]*)\) OR parent in \(([^)]*)\)\)$/.exec(jql))) {
      const wanted = new Set(match[1].split(',').map((s) => s.trim()));
      return { complete: true, total: 1, issues: issues.filter((i) => wanted.has(i.fields.epicLink) || wanted.has(i.fields.parent?.key)) };
    }
    if ((match = /^parent in \(([^)]*)\)$/.exec(jql))) {
      const wanted = new Set(match[1].split(',').map((s) => s.trim()));
      return { complete: true, total: 1, issues: issues.filter((i) => wanted.has(i.fields.parent?.key)) };
    }
    if ((match = /^project = ([A-Z0-9_]+)(?: AND status = "([^"]+)")?$/.exec(jql))) {
      return { complete: true, total: 1, issues: issues.filter((i) => i.key.startsWith(match[1] + '-') &&
        (!match[2] || i.fields.status?.name === match[2])) };
    }
    throw new Error('unexpected jql ' + jql);
  };
  return { reader: { search }, calls };
}

test('selector resolves direct keys, project/status filters, and validates input', async () => {
  const { reader, calls } = fakeReader([
    { key: 'TEST-1', id: '1', fields: {} },
    { key: 'TEST-2', id: '2', fields: { status: { name: 'Open' } } },
    { key: 'TEST-3', id: '3', fields: { status: { name: 'Done' } } },
  ]);
  const direct = await resolveScope(reader, { keys: 'TEST-1, TEST-2' });
  assert.deepEqual(direct.scope.keys.sort(), ['TEST-1', 'TEST-2']);
  assert.equal(direct.scope.relationOf('TEST-1'), 'direct');
  const filtered = await resolveScope(reader, { project: 'TEST', status: 'Open' });
  assert.deepEqual(filtered.scope.keys, ['TEST-2']);
  assert.ok(calls.some((j) => j === 'project = TEST AND status = "Open"'));
  await assert.rejects(resolveScope(reader, {}), selectorError('SELECTOR_REQUIRED'));
  await assert.rejects(resolveScope(reader, { keys: 'bad-key' }), selectorError('INVALID_SELECTOR'));
  await assert.rejects(resolveScope(reader, { project: 'bad!' }), selectorError('INVALID_SELECTOR'));
  await assert.rejects(resolveScope(reader, { keys: 'TEST-999' }), selectorError('SELECTOR_EMPTY'));
});

test('selector expands epics to children and subtasks, and reports missing epics', async () => {
  const issues = [
    { key: 'TEST-10', id: '10', fields: { issuetype: { name: 'Epic' } } },
    { key: 'TEST-11', id: '11', fields: { parent: { key: 'TEST-10' } } },
    { key: 'TEST-12', id: '12', fields: { parent: { key: 'TEST-11' } } },
    { key: 'TEST-13', id: '13', fields: {} },
  ];
  const { reader } = fakeReader(issues);
  const { scope } = await resolveScope(reader, { epics: 'TEST-10' });
  assert.deepEqual(scope.keys.sort(), ['TEST-10', 'TEST-11', 'TEST-12']);
  assert.equal(scope.relationOf('TEST-10'), 'epic');
  assert.equal(scope.relationOf('TEST-11'), 'child');
  assert.equal(scope.relationOf('TEST-12'), 'subtask');
  assert.equal(scope.epicOfKey('TEST-12'), 'TEST-10');
  assert.match(scope.describe(), /3 个 Issue/);
  await assert.rejects(resolveScope(reader, { epics: 'TEST-99' }), selectorError('EPIC_NOT_FOUND'));
});

test('selector reads the epic link from the configured custom field when present', async () => {
  const issues = [
    { key: 'TEST-10', id: '10', fields: { issuetype: { name: 'Epic' } } },
    { key: 'TEST-11', id: '11', fields: { epicLink: 'TEST-10', customfield_10001: 'TEST-20' } },
  ];
  const { reader } = fakeReader(issues);
  const wired = await resolveScope(reader, { epics: 'TEST-10' }, { epicLinkField: 'customfield_10001' });
  assert.equal(wired.scope.epicOfKey('TEST-11'), 'TEST-20');
  const fallback = await resolveScope(reader, { epics: 'TEST-10' });
  assert.equal(fallback.scope.epicOfKey('TEST-11'), 'TEST-10');
});

test('selector chunks key lookups at fifty and combines jql clauses', async () => {
  const issues = Array.from({ length: 60 }, (_, i) => ({ key: `TEST-${i + 1}`, id: String(i + 1), fields: {} }));
  const { reader, calls } = fakeReader(issues);
  const keys = issues.map((i) => i.key).join(',');
  const { scope } = await resolveScope(reader, { keys });
  assert.equal(scope.size, 60);
  assert.equal(calls.length, 2);
  const jqlCalls = [];
  const probe = { search: async (jql) => { jqlCalls.push(jql); return { complete: true, total: 0, issues: [] }; } };
  await assert.rejects(resolveScope(probe, { jql: 'assignee = currentUser()', extraJql: 'status = Open' }), selectorError('SELECTOR_EMPTY'));
  assert.deepEqual(jqlCalls, ['(assignee = currentUser()) AND (status = Open)']);
});
