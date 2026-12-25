import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorklogService, WorklogError } from '../src/worklog-service.mjs';
import { buildWorkbook, colLetter } from '../src/xlsx.mjs';

const INSTANCE = 'https://jira-test.invalid';
const PREFIX = INSTANCE + '/rest/api/2';
const REF = 'cred:00000000-0000-4000-8000-000000000001';
const TOKEN = 'SYN-T0KEN-uf1';
const started = (day, clock) => `${day}T${clock}:00.000+0800`;
const json = (body, status = 200) => Response.json(body, { status });

// Stored-entry zip reader: enough to inspect the parts our writer emits.
function unzip(buf) {
  const out = new Map();
  let pos = 0;
  while (pos + 4 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const size = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.toString('utf8', pos + 30, pos + 30 + nameLen);
    const dataStart = pos + 30 + nameLen + extraLen;
    assert.equal(method, 0, 'expected stored entries');
    out.set(name, buf.subarray(dataStart, dataStart + size));
    pos = dataStart + size;
  }
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50);
  assert.equal(buf.readUInt16LE(eocd + 10), out.size);
  return out;
}
const sheetOf = (parts, workbookXml, name) => {
  const m = new RegExp(`<sheet name="${name}" sheetId="(\\d+)"`).exec(workbookXml);
  assert.ok(m, 'sheet missing: ' + name);
  return parts.get(`xl/worksheets/sheet${m[1]}.xml`).toString('utf8');
};

function fakeJira() {
  const issues = new Map();
  const byId = new Map();
  function addIssue(key, id, { typeName = 'Task', subtask = false, parent = null, assignee = null, summary = key + ' summary', estimate = null } = {}) {
    const issue = { id: String(id), key, typeName, subtask, parent, assignee, summary, estimate, worklogs: [] };
    issues.set(key, issue); byId.set(issue.id, issue);
    return issue;
  }
  function addWorklog(issue, { id, authorKey, display, day, clock, seconds, comment }) {
    issue.worklogs.push({ id: String(id), authorKey, display, started: started(day, clock), seconds, comment });
  }
  const fieldsOf = (i) => ({ summary: i.summary,
    issuetype: { id: i.subtask ? '5' : '2', name: i.typeName, subtask: i.subtask },
    status: { name: 'Open' },
    assignee: i.assignee ? { key: i.assignee, name: i.assignee, displayName: i.assignee + ' 显示名' } : null,
    parent: i.parent ? { key: i.parent } : undefined,
    timetracking: i.estimate ? { originalEstimate: i.estimate } : {} });
  const wire = (w, i) => ({ id: w.id, issueId: i.id, author: { key: w.authorKey, name: w.authorKey, displayName: w.display },
    started: w.started, timeSpentSeconds: w.seconds, comment: w.comment });
  const transport = async (url, init = {}) => {
    if ((init.headers?.Authorization ?? '') !== 'Bearer ' + TOKEN) return new Response('', { status: 401 });
    const rest = url.slice(PREFIX.length);
    const path = rest.split('?')[0];
    const method = init.method ?? 'GET';
    if (method === 'GET' && path === '/myself') return json({ key: 'uf1', name: 'uf1', active: true });
    if (method === 'GET' && path === '/search') {
      const jql = new URL(url).searchParams.get('jql') ?? '';
      const keyed = /issuekey in \(([^)]*)\)/.exec(jql);
      const parented = /parent in \(([^)]*)\)/.exec(jql);
      let list;
      if (keyed) {
        const wanted = new Set(keyed[1].split(',').map((k) => k.trim()));
        list = [...issues.values()].filter((i) => wanted.has(i.key));
      } else if (parented) {
        const wanted = new Set(parented[1].split(',').map((k) => k.trim()));
        list = [...issues.values()].filter((i) => i.parent && wanted.has(i.parent));
      } else list = [...issues.values()];
      return json({ startAt: 0, maxResults: 50, total: list.length,
        issues: list.map((i) => ({ id: i.id, key: i.key, fields: fieldsOf(i) })) });
    }
    let m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(path);
    if (method === 'GET' && m) {
      const i = issues.get(m[1]);
      if (!i) return new Response('', { status: 404 });
      return json({ id: i.id, key: i.key, fields: { project: { key: i.key.split('-')[0] },
        issuetype: { id: i.subtask ? '5' : '2', name: i.typeName, subtask: i.subtask },
        assignee: i.assignee ? { key: i.assignee, name: i.assignee } : null,
        summary: i.summary, status: { name: 'Open' }, resolution: null } });
    }
    m = /^\/issue\/(\d+)\/worklog$/.exec(path);
    if (method === 'GET' && m) {
      const i = byId.get(m[1]);
      if (!i) return new Response('', { status: 404 });
      const q = new URL(url).searchParams;
      const startAt = Number(q.get('startAt'));
      const size = Number(q.get('maxResults'));
      const total = i.worklogs.length;
      return json({ startAt, maxResults: Math.min(size, Math.max(1, total - startAt)), total,
        worklogs: i.worklogs.slice(startAt, startAt + size).map((w) => wire(w, i)) });
    }
    throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
  };
  return { addIssue, addWorklog, transport };
}

async function rig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-xlsx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'jira.json');
  const exportsDir = join(dir, 'exports');
  await writeFile(configPath, JSON.stringify({ version: 1, instance: INSTANCE, projects: ['TEST'], accounts: [
    { uf: 'uf1', credentialRef: REF, enabled: true, projects: ['TEST'] }] }));
  const jira = fakeJira();
  const epic = jira.addIssue('TEST-10', 1010, { typeName: 'Epic', summary: 'Epic & <特殊>' });
  const story = jira.addIssue('TEST-11', 1011, { typeName: 'Story', parent: 'TEST-10', assignee: 'uf1', estimate: '3d' });
  const sub = jira.addIssue('TEST-12', 1012, { typeName: 'Sub-task', subtask: true, parent: 'TEST-11', assignee: 'uf1' });
  jira.addWorklog(story, { id: 1, authorKey: 'uf1', display: '员工一', day: '2026-09-30', clock: '20:00', seconds: 3600, comment: '节前' });
  jira.addWorklog(story, { id: 2, authorKey: 'uf1', display: '员工一', day: '2026-10-09', clock: '20:00', seconds: 7200, comment: '节后' });
  jira.addWorklog(sub, { id: 3, authorKey: 'uf2', display: '员工二', day: '2026-10-09', clock: '20:00', seconds: 14400, comment: '' });
  const store = { getToken: async (ref) => (ref === REF ? TOKEN : null) };
  const service = createWorklogService({ configPath, store, dbPath: ':memory:', transport: jira.transport, exportsDir,
    profilePath: join(dir, 'no-profiles.json') });
  t.after(() => service.close());
  return { service, exportsDir, epic, story, sub };
}

test('xlsx writer produces a valid stored zip with expected parts', () => {
  const buf = buildWorkbook([
    { name: '表一', cols: [{ key: 'a', header: '列A', width: 12 }, { key: 'n', header: '数值', width: 10 }],
      rows: [{ a: 'x&<y>', n: 1.5 }, { a: '合计', n: 1.5 }] },
  ], { '说明键': '说明值' });
  const parts = unzip(buf);
  for (const p of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
    'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/styles.xml']) assert.ok(parts.has(p), p);
  const wb = parts.get('xl/workbook.xml').toString('utf8');
  assert.ok(wb.includes('name="表一"') && wb.includes('name="说明"'));
  const s1 = parts.get('xl/worksheets/sheet1.xml').toString('utf8');
  assert.ok(s1.includes('<t>列A</t>') && s1.includes('<t>x&amp;&lt;y&gt;</t>') && s1.includes('<v>1.5</v>'));
  assert.ok(s1.includes('<autoFilter ref="A1:B3"/>') && s1.includes('state="frozen"'));
  const styles = parts.get('xl/styles.xml').toString('utf8');
  assert.ok(styles.includes('formatCode="0.##"') && styles.includes('微软雅黑'));
  const s2 = parts.get('xl/worksheets/sheet2.xml').toString('utf8');
  assert.ok(s2.includes('<t>说明键</t>') && s2.includes('<t>说明值</t>'));
  assert.equal(colLetter(1), 'A'); assert.equal(colLetter(26), 'Z'); assert.equal(colLetter(27), 'AA');
});

test('queryWorklogs xlsx export mirrors the original multi-sheet workbook', async (t) => {
  const { service } = await rig(t);
  const result = await service.queryWorklogs({ epics: 'TEST-10', export: 'xlsx' });
  assert.equal(result.export.format, 'xlsx');
  assert.equal(result.export.rows, 3);
  assert.equal(result.totalHours, 7);
  const parts = unzip(await readFile(result.export.path));
  const wb = parts.get('xl/workbook.xml').toString('utf8');
  for (const name of ['汇总-按月', '人x月份', '汇总-按Issue', '汇总-按人', '人x Epic', '明细', '说明']) {
    assert.ok(wb.includes(`name="${name}"`), name);
  }
  const byIssue = sheetOf(parts, wb, '汇总-按Issue');
  assert.ok(byIssue.includes('<t>TEST-10</t>') && byIssue.includes('<t>Epic &amp; &lt;特殊&gt;</t>'));
  assert.ok(byIssue.includes('<t>N</t>') && byIssue.includes('<t>Y</t>'));
  assert.ok(byIssue.includes('<t>3d</t>') && byIssue.includes('<t>未分配</t>'));
  assert.ok(byIssue.includes('<t>uf1 显示名</t>'));
  const detail = sheetOf(parts, wb, '明细');
  assert.ok(detail.includes('<t>节前</t>') && detail.includes('<t>员工二</t>'));
  assert.ok(detail.includes('<v>1</v>') && detail.includes('<v>2</v>') && detail.includes('<v>4</v>'));
  assert.ok(detail.includes('<v>0.13</v>') || detail.includes('<v>0.12</v>'));
  const pivotM = sheetOf(parts, wb, '人x月份');
  assert.ok(pivotM.includes('<t>2026-09(h)</t>') && pivotM.includes('<t>2026-10(h)</t>') && pivotM.includes('<t>合计(h)</t>'));
  assert.ok(pivotM.includes('<t>合计</t>') && pivotM.includes('<v>7</v>'));
  const pivotE = sheetOf(parts, wb, '人x Epic');
  assert.ok(pivotE.includes('<t>TEST-10(h)</t>'));
  const byMonth = sheetOf(parts, wb, '汇总-按月');
  assert.ok(byMonth.includes('<t>2026-09</t>') && byMonth.includes('<t>2026-10</t>'));
  const meta = sheetOf(parts, wb, '说明');
  assert.ok(meta.includes('<t>生成工具</t>') && meta.includes('dsh-jira-assistant jira_query_worklogs'));
  assert.ok(meta.includes('7h / 0.88d'));
});

test('xlsx pivot unit d and invalid inputs', async (t) => {
  const { service } = await rig(t);
  const result = await service.queryWorklogs({ epics: 'TEST-10', export: 'xlsx', unit: 'd' });
  const parts = unzip(await readFile(result.export.path));
  const wb = parts.get('xl/workbook.xml').toString('utf8');
  const pivotM = sheetOf(parts, wb, '人x月份');
  assert.ok(pivotM.includes('<t>2026-09(d)</t>') && pivotM.includes('<t>2026-10(d)</t>'));
  assert.ok(pivotM.includes('<v>0.88</v>'));
  await assert.rejects(service.queryWorklogs({ keys: 'TEST-11', unit: 'x' }),
    (e) => e instanceof WorklogError && e.code === 'INVALID_REQUEST');
  await assert.rejects(service.queryWorklogs({ keys: 'TEST-11', export: 'pdf' }),
    (e) => e instanceof WorklogError && e.code === 'INVALID_REQUEST');
});

test('xlsx export with author filter keeps only matching rows', async (t) => {
  const { service } = await rig(t);
  const result = await service.queryWorklogs({ epics: 'TEST-10', export: 'xlsx', author: 'uf2' });
  assert.equal(result.export.rows, 1);
  const parts = unzip(await readFile(result.export.path));
  const wb = parts.get('xl/workbook.xml').toString('utf8');
  const byAuthor = sheetOf(parts, wb, '汇总-按人');
  assert.ok(byAuthor.includes('<t>员工二</t>') && !byAuthor.includes('<t>员工一</t>'));
  const byIssue = sheetOf(parts, wb, '汇总-按Issue');
  assert.ok(byIssue.includes('<t>TEST-11</t>'));
  const detail = sheetOf(parts, wb, '明细');
  assert.ok(!detail.includes('<t>节前</t>'));
});