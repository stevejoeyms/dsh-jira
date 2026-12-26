import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadDeploymentConfig } from './deployment-config.mjs';
import { createJiraRest, createJiraWorklogWriter, JiraRestError } from './jira-rest.mjs';
import { defaultProfilesPath, loadProfiles } from './profiles.mjs';
import { resolveScope, TREE_FIELDS, SelectorError } from './selectors.mjs';
import { requestHumanConfirmation } from './human-confirm.mjs';
import { connectJiraAccount } from './account-verify.mjs';

// Host-only Jira issue service: clone, acceptance checklist and transition.
// Same guarantees as the worklog ledger: frozen plan + digest, native DSH
// approval (allowed-once), per-account write lock, commit-time recheck,
// durable dispatch intent, independent readback, pause on unknown, read-only
// reconcile. Batches share the worklog `batches` table with data.kind='issue'.

export class IssueError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = 'IssueError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const ZONE = 'Asia/Shanghai (+08:00)';
const MAX_ROWS = 50;
const DEFAULT_TTL = 15 * 60 * 1000;
const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PAT = /^[\x21-\x7E]{1,8192}$/;
const ISSUE_OK = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/;
const PROJECT_OK = /^[A-Z][A-Z0-9_]{0,31}$/;
const FIELD_OK = /^(?:customfield_[1-9][0-9]{0,9}|[a-z][a-zA-Z0-9_]{0,63})$/;
const RAW_FIELD = /^customfield_[1-9][0-9]{0,9}$/;
const TERMINAL = new Set(['resolved', 'closed', 'done', '已解决', '已关闭', '已完成']);
const ACCEPTANCE_TYPES = new Set(['story', 'task', '故事', '任务']);
const NEVER_COPY = new Set(['key', 'id', 'self', 'status', 'resolution', 'resolutiondate', 'created', 'updated', 'creator', 'reporter',
  'worklog', 'comment', 'subtasks', 'issuelinks', 'attachment', 'votes', 'watches', 'timeoriginalestimate', 'timespent',
  'timeestimate', 'aggregatetimespent', 'aggregatetimeoriginalestimate', 'aggregatetimeestimate', 'progress', 'security',
  'workratio', 'aggregateprogress', 'lastViewed']);
const DEFAULT_COPY = ['summary', 'description', 'priority', 'components', 'labels', 'assignee', 'timetracking'];
const MAX_CLONE_COUNT = 20;
const estimateWithUnit = (v) => { const s = String(v).trim(); return /[hdwm]$/i.test(s) ? s : s + 'h'; };
const digestOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, names) => isObject(v) && Object.keys(v).length === names.length && names.every((n) => Object.hasOwn(v, n));
const keysWithin = (v, names) => isObject(v) && Object.keys(v).every((k) => names.includes(k));
const issueOK = (v) => typeof v === 'string' && ISSUE_OK.exec(v)?.[0] === v;
const projectOK = (v) => typeof v === 'string' && PROJECT_OK.exec(v)?.[0] === v;
const text = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max && v.trim().length > 0 &&
  !/[^\P{Cc}\t\n\r]|[\u202A-\u202E\u2066-\u2069]|[\uD800-\uDFFF]/u.test(v);
const maybeDate = (v) => { const ms = Date.parse(v); return Number.isFinite(ms) ? ms : NaN; };

function frozenShape(row) {
  const base = { n: row.n, op: row.op, uf: row.uf, issue: row.issue, state: 'pending' };
  if (row.op === 'create') return { ...base, targetProject: row.targetProject, payload: row.payload };
  if (row.op === 'clone') return { ...base, source: row.source, sourceId: row.sourceId, targetProject: row.targetProject, payload: row.payload };
  if (row.op === 'update') return { ...base, issueId: row.issueId, before: row.before ?? null, payload: row.payload };
  if (row.op === 'comment') return { ...base, issueId: row.issueId, body: row.body };
  if (row.op === 'acc') return { ...base, issueId: row.issueId, field: row.field, before: row.before, after: row.after };
  return { ...base, issueId: row.issueId, issueTypeId: row.issueTypeId ?? null, issueTypeName: row.issueTypeName ?? '',
    fromName: row.fromName, toName: row.toName, path: row.path, chainMode: row.chainMode,
    extras: row.extras, resolutionName: row.resolutionName, accField: row.accField,
    transitionId: row.transitionId, transitionName: row.transitionName,
    payload: row.payload, resolution: row.resolution, terminal: row.terminal };
}

export function createIssueService({ configPath, store, dbPath = ':memory:', transport, now = Date.now, ttlMs = DEFAULT_TTL,
  profilePath = defaultProfilesPath() } = {}) {
  if (typeof configPath !== 'string' || !configPath) throw new IssueError('CONFIG_PATH_REQUIRED');
  if (typeof store?.getToken !== 'function') throw new IssueError('STORE_REQUIRED');
  if (typeof transport !== 'function') throw new IssueError('TRANSPORT_REQUIRED');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new IssueError('INVALID_TTL');
  let db = null;
  const active = new Set();

  function getDb() {
    if (!db) {
      if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      db.exec(`CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, digest TEXT NOT NULL, data TEXT NOT NULL,
        status TEXT NOT NULL, outcome TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      db.exec(`CREATE TABLE IF NOT EXISTS locks (account TEXT PRIMARY KEY, batch_id TEXT NOT NULL, acquired_at INTEGER NOT NULL)`);
    }
    return db;
  }
  function acquireLocks(accounts, batchId) {
    const held = [];
    for (const account of accounts) {
      getDb().prepare('DELETE FROM locks WHERE account=? AND acquired_at<?').run(account, now() - 10 * 60 * 1000);
      const result = getDb().prepare('INSERT OR IGNORE INTO locks(account, batch_id, acquired_at) VALUES(?,?,?)').run(account, batchId, now());
      if (result.changes !== 1) {
        for (const a of held) getDb().prepare('DELETE FROM locks WHERE account=? AND batch_id=?').run(a, batchId);
        return null;
      }
      held.push(account);
    }
    return () => { for (const a of held) getDb().prepare('DELETE FROM locks WHERE account=? AND batch_id=?').run(a, batchId); };
  }
  async function loadConfig() {
    try { return await loadDeploymentConfig(configPath); }
    catch { throw new IssueError('CONFIG_UNREADABLE'); }
  }
  async function loadProfilesSafe() {
    try { return await loadProfiles(profilePath); }
    catch { throw new IssueError('PROFILE_INVALID'); }
  }
  const profileRequired = () => new IssueError('PROFILE_REQUIRED', { path: profilePath, example: 'jira-assistant.profiles.example.json' });
  async function tokenFor(account) {
    try { return await store.getToken(account.credentialRef); }
    catch { throw new IssueError('SECRETS_UNAVAILABLE'); }
  }
  async function connect({ instance, account, token }) {
    const res = await connectJiraAccount({ instance, uf: account.uf, token, projects: account.projects, transport });
    if (res.ok) return { authorization: res.authorization, userKey: res.userKey };
    if (res.reason === 'BAD_INSTANCE') throw new IssueError('INVALID_ACCOUNT');
    throw new IssueError(res.reason);
  }
  const mapReadError = (error) => {
    const code = error instanceof JiraRestError ? error.code : 'JIRA_READ_FAILED';
    switch (code) {
      case 'PROJECT_OUT_OF_SCOPE': case 'ISSUE_OUT_OF_SCOPE': return 'OUT_OF_SCOPE';
      case 'IDENTITY_MISMATCH': return 'IDENTITY_MISMATCH';
      case 'HTTP_FAILURE': return error?.status === 404 ? 'ISSUE_UNAVAILABLE' : 'JIRA_UNAVAILABLE';
      case 'PROJECT_ACCESS_DENIED': return 'PROJECT_ACCESS_DENIED';
      case 'ROW_BUDGET': case 'BYTE_BUDGET': return 'JIRA_RESPONSE_TOO_LARGE';
      case 'TIME_BUDGET': return 'JIRA_TIMEOUT';
      case 'REDIRECT_BLOCKED': return 'JIRA_REDIRECTED';
      case 'TRANSPORT_FAILURE': case 'REST_FAILURE': return 'JIRA_UNREACHABLE';
      case 'INVALID_RESPONSE': return 'JIRA_UNEXPECTED_RESPONSE';
      default: return 'JIRA_UNAVAILABLE';
    }
  };

  function readRow(id) {
    return getDb().prepare('SELECT id, digest, data, status, outcome, created_at, updated_at FROM batches WHERE id=?').get(id);
  }
  function insertBatch(batch, status) {
    getDb().prepare('INSERT INTO batches(id, digest, data, status, outcome, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(batch.id, batch.digest, JSON.stringify(batch), status, null, batch.createdAt, batch.createdAt);
  }
  function writeBatch(batch, status, outcome) {
    getDb().prepare('UPDATE batches SET data=?, status=?, outcome=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(batch), status, outcome ?? null, now(), batch.id);
  }
  function claim(id, from, to) {
    return getDb().prepare('UPDATE batches SET status=?, updated_at=? WHERE id=? AND status=?').run(to, now(), id, from).changes === 1;
  }
  function loadBatch(id) {
    const record = readRow(id);
    if (!record) throw new IssueError('BATCH_NOT_FOUND');
    const batch = JSON.parse(record.data);
    if (batch.kind !== 'issue') throw new IssueError('INVALID_REQUEST');
    return { record, batch };
  }
  function frozenDigest(batch) {
    return digestOf({ id: batch.id, instance: batch.instance, configDigest: batch.configDigest, expiresAt: batch.expiresAt,
      rows: batch.rows.map(frozenShape) });
  }
  function publicRow(row) {
    const { ticket, ...rest } = row;
    return { ...rest, reason: row.reason ?? null };
  }
  function publicBatch(batch, status, outcome, updatedAt) {
    return { synthetic: false, batchId: batch.id, digest: batch.digest, kind: 'issue', status,
      ...(outcome ? { outcome } : {}), instance: batch.instance, zone: batch.zone,
      createdAt: batch.createdAt, expiresAt: batch.expiresAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      warnings: [...(batch.warnings ?? [])], rows: batch.rows.map(publicRow) };
  }
  function freeze(batch, status, outcome) {
    insertBatch(batch, status);
    return publicBatch(batch, status, outcome ?? null);
  }
  function newBatch(rows, extra) {
    const id = randomUUID();
    const createdAt = now();
    const expiresAt = createdAt + ttlMs;
    const digest = digestOf({ id, instance: extra.instance, configDigest: extra.configDigest, expiresAt, rows: rows.map(frozenShape) });
    return { id, digest, kind: 'issue', instance: extra.instance, configDigest: extra.configDigest, zone: ZONE, createdAt, expiresAt,
      warnings: extra.warnings ?? [], ...(extra.fields ?? {}), rows: rows.map((r) => ({ ...r, state: 'pending' })) };
  }
  function approvalText(batch) {
    const counts = {};
    for (const r of batch.rows) counts[r.op] = (counts[r.op] ?? 0) + 1;
    const label = { clone: '克隆', acc: '验收', transition: '流转' };
    const zhParts = Object.entries(counts).map(([op, n]) => `${label[op] ?? op} ${n}`);
    const ufs = [...new Set(batch.rows.map((r) => r.uf))].join('、');
    const head = `Jira 台账 ${batch.id.slice(0, 8)}：${batch.rows.length} 行（${zhParts.join('，')}），账号 ${ufs}，摘要 ${batch.digest.slice(0, 12)}`;
    const until = new Date(batch.expiresAt).toISOString();
    const first = batch.rows[0], lastRow = batch.rows[batch.rows.length - 1];
    const range = `${first.n}:${first.op}:${first.issue}${batch.rows.length > 1 ? ` … ${lastRow.n}:${lastRow.op}:${lastRow.issue}` : ''}`;
    const acc = batch.rows.some((r) => r.op === 'acc') ? '（含验收清单修改，已确认接受）' : '';
    const transRows = batch.rows.filter((r) => r.op === 'transition');
    const pathOf = (r) => `${r.issue} ${r.fromName}→${r.path.map((p) => p.toName).join('→')}`;
    const transNote = transRows.length ? '；流转 ' + transRows.slice(0, 3).map(pathOf).join('，') + (transRows.length > 3 ? ` 等 ${transRows.length} 单` : '') : '';
    const transEn = transRows.length ? `; transitions ${transRows.slice(0, 3).map(pathOf).join(', ')}${transRows.length > 3 ? ` (+${transRows.length - 3} more)` : ''}` : '';
    const zh = `${head}；首末行 ${range}${acc}${transNote}。批准后仅提交此版本，${until} 前有效。`;
    return {
      reason: zh,
      displayReason: {
        en: `Approve Jira ledger ${batch.id.slice(0, 8)}: ${batch.rows.length} row(s) (${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}) for ${ufs}, digest ${batch.digest.slice(0, 12)} (${range})${transEn}. Only this frozen version is written, until ${until}.`,
        zh,
        'zh-cn': zh,
      },
    };
  }
  async function readerFor(config, account) {
    const token = await tokenFor(account);
    if (token === null) throw new IssueError('TOKEN_MISSING');
    const { authorization, userKey } = await connect({ instance: config.instance, account, token });
    return { token, authorization, userKey,
      reader: createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey }) };
  }
  function accountFor(config, uf) {
    const account = config.accounts.find((a) => a.uf === uf && a.enabled);
    if (!account) throw new IssueError('ACCOUNT_NOT_FOUND');
    return account;
  }

  // ── Clone ──────────────────────────────────────────────────────────────────
  const normalize = (v) => (Array.isArray(v) ? v.map(normalize) : isObject(v) ? (v.key ?? v.id ?? v.name ?? v.value ?? null) : v);
  function encodeLogical(profiles, kind, value, logicalName, projectKey) {
    if (value === undefined || value === null) return undefined;
    if (kind === 'multi_user_fields') {
      const list = Array.isArray(value) ? value : [value];
      return list.map((x) => ({ name: isObject(x) ? (x.name ?? x.key) : String(x) }));
    }
    if (kind === 'id_value_fields') {
      if (isObject(value) && value.id !== undefined) return { id: String(value.id) };
      const display = isObject(value) ? (value.value ?? value.name) : value;
      const oid = profiles.optionId(logicalName, display, projectKey);
      if (!oid) throw new IssueError('OPTION_VALUE_UNMAPPED', { field: logicalName, value: String(display),
        candidates: profiles.optionNames(logicalName, projectKey) });
      return { id: String(oid) };
    }
    if (kind === 'picker_fields') {
      const s = isObject(value) ? String(value.value ?? value.name ?? value.key ?? value.id) : String(value);
      return s.startsWith('key:') ? s : (s.includes('-') ? 'key:' + s : s);
    }
    if (kind === 'number_fields' || kind === 'sprint_fields') {
      const n = Number(value);
      return Number.isFinite(n) ? n : undefined;
    }
    if (kind === 'date_fields') return String(value);
    return value;
  }
  function encodeStandard(name, value) {
    if (value === undefined || value === null) return undefined;
    if (name === 'assignee') return isObject(value) ? { name: value.name ?? value.key } : { name: String(value) };
    if (name === 'components') return (Array.isArray(value) ? value : [value]).map((x) => (isObject(x) ? { name: x.name ?? x.value } : { name: String(x) }));
    if (name === 'priority') return isObject(value) ? (value.id !== undefined ? { id: String(value.id) } : { name: value.name }) : (/^\d+$/.test(String(value)) ? { id: String(value) } : { name: String(value) });
    if (name === 'labels') return (Array.isArray(value) ? value : [value]).map(String);
    if (name === 'fixVersions') {
      const ids = (Array.isArray(value) ? value : [value]).map((v) => (isObject(v) ? v.id : v)).filter((id) => id !== undefined && id !== null);
      return ids.length ? ids.map((id) => ({ id: String(id) })) : undefined;
    }
    if (RAW_FIELD.test(name)) {
      // Raw customfield passthrough: {id, value} collapses to {id}.
      const one = (x) => (isObject(x) && x.id !== undefined ? { id: String(x.id) } : x);
      return Array.isArray(value) ? value.map(one) : one(value);
    }
    if (name === 'issuetype') return isObject(value) ? (value.id !== undefined ? { id: String(value.id) } : { name: value.name }) : { name: String(value) };
    if (name === 'timetracking') {
      const est = isObject(value) ? value.originalEstimate : value;
      return est === undefined || est === null || est === '' ? undefined : { originalEstimate: estimateWithUnit(est) };
    }
    return value;
  }

  async function previewClone(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'source', 'targetProject', 'fields', 'parent', 'estimate', 'count', 'sources'])) throw new IssueError('INVALID_REQUEST');
    if (typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    const validSpec = (s) => {
      if (!isObject(s) || !keysWithin(s, ['source', 'targetProject', 'fields', 'parent', 'estimate'])) throw new IssueError('INVALID_REQUEST');
      if (!issueOK(s.source) || !projectOK(s.targetProject)) throw new IssueError('INVALID_REQUEST');
      if (s.fields !== undefined && !isObject(s.fields)) throw new IssueError('INVALID_REQUEST');
      if (s.parent !== undefined && !issueOK(s.parent)) throw new IssueError('INVALID_REQUEST');
      if (s.estimate !== undefined && !text(s.estimate, 32)) throw new IssueError('INVALID_REQUEST');
      return s;
    };
    let specs;
    if (input.sources !== undefined) {
      if (input.source !== undefined || input.count !== undefined || !Array.isArray(input.sources) ||
          input.sources.length < 1 || input.sources.length > MAX_ROWS) throw new IssueError('INVALID_REQUEST');
      specs = input.sources.map((s) => ({ ...validSpec(s), copyIndex: 1, copyCount: 1 }));
    } else {
      const count = input.count === undefined ? 1 : input.count;
      if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CLONE_COUNT) throw new IssueError('INVALID_REQUEST');
      const base = validSpec({ source: input.source, targetProject: input.targetProject, fields: input.fields, parent: input.parent, estimate: input.estimate });
      specs = Array.from({ length: count }, (_, i) => ({ ...base, copyIndex: i + 1, copyCount: count }));
    }
    const profiles = await loadProfilesSafe();
    if (!profiles.configured) throw profileRequired();
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    for (const s of specs) {
      if (!account.projects.includes(s.targetProject)) throw new IssueError('OUT_OF_SCOPE');
      if (!account.projects.includes(s.source.split('-')[0])) throw new IssueError('OUT_OF_SCOPE');
    }
    const { reader } = await readerFor(config, account);
    const globalCustomIds = new Set();
    const addLogicalId = (name) => { if (profiles.isLogical(name)) { const id = profiles.fieldId(name); if (id) globalCustomIds.add(id); } };
    const mapName = (x) => profiles.logicalOf(x) ?? x;
    for (const spec of specs) {
      const p = spec.targetProject;
      const copy = (profiles.cloneCopyFields(p).length ? profiles.cloneCopyFields(p) : DEFAULT_COPY);
      for (const f of copy) {
        addLogicalId(mapName(f));
        if (RAW_FIELD.test(f) || f === 'fixVersions') globalCustomIds.add(f);
      }
      for (const f of profiles.requiredFields(p) ?? []) addLogicalId(f);
      for (const k of Object.keys(spec.fields ?? {})) addLogicalId(k);
    }
    const sourceCache = new Map();
    const fetchSource = async (key) => {
      if (sourceCache.has(key)) return sourceCache.get(key);
      const requestFields = ['summary', 'description', 'assignee', 'priority', 'components', 'labels', 'timetracking',
        'issuetype', 'parent', 'project', 'status', 'resolution', ...globalCustomIds];
      let source;
      try { source = await reader.issueFields(key, [...new Set(requestFields)]); }
      catch (error) { throw new IssueError(mapReadError(error)); }
      sourceCache.set(key, source);
      return source;
    };
    const rows = [];
    const verify = new Set(['project', 'issuetype']);
    for (const spec of specs) {
      const project = spec.targetProject;
      const source = await fetchSource(spec.source);
      const f = source.fields;
      const dropped = new Set(profiles.cloneDropFields(project).flatMap((x) => [x, mapName(x)]));
      const copy = (profiles.cloneCopyFields(project).length ? profiles.cloneCopyFields(project) : DEFAULT_COPY)
        .map(mapName).filter((x) => !NEVER_COPY.has(x) && !dropped.has(x));
      const payload = { project: { key: project }, issuetype: { id: String(f.issuetype?.id ?? '') } };
      if (!payload.issuetype.id) throw new IssueError('SOURCE_INCOMPLETE');
      const setField = (name, value) => {
        if (profiles.isLogical(name)) {
          const id = profiles.fieldId(name);
          if (!id) throw new IssueError('FIELD_UNCONFIGURED', { field: name });
          const encoded = encodeLogical(profiles, profiles.fieldKind(name), value, name, project);
          if (encoded !== undefined) payload[id] = encoded;
          return;
        }
        if (NEVER_COPY.has(name)) throw new IssueError('FIELD_NOT_COPYABLE', { field: name });
        const encoded = encodeStandard(name, value);
        if (encoded !== undefined) payload[name] = encoded;
      };
      for (const name of copy) {
        if (profiles.isLogical(name)) {
          const id = profiles.fieldId(name);
          const raw = id ? f[id] : undefined;
          if (raw !== undefined && raw !== null) setField(name, normalize(raw));
        } else if (f[name] !== undefined && f[name] !== null) {
          setField(name, f[name]);
        }
      }
      for (const [name, value] of Object.entries(spec.fields ?? {})) {
        if (name === 'summary' && spec.copyCount > 1 && typeof value === 'string') setField(name, `${value} (${spec.copyIndex})`);
        else setField(name, value);
      }
      if (spec.estimate !== undefined) payload.timetracking = { originalEstimate: estimateWithUnit(spec.estimate) };
      if (f.issuetype?.subtask) {
        if (!spec.parent) throw new IssueError('SUBTASK_PARENT_REQUIRED');
        payload.parent = { key: spec.parent };
      } else if (spec.parent) payload.parent = { key: spec.parent };
      for (const name of profiles.requiredFields(project) ?? []) {
        if (profiles.isLogical(name)) {
          const id = profiles.fieldId(name);
          if (!id) throw new IssueError('REQUIRED_FIELD_UNCONFIGURED', { field: name });
          if (payload[id] === undefined || payload[id] === null) throw new IssueError('REQUIRED_FIELD_MISSING', { field: name });
        } else if (payload[name] === undefined || payload[name] === null) throw new IssueError('REQUIRED_FIELD_MISSING', { field: name });
      }
      for (const k of Object.keys(payload)) if (k !== 'project' && k !== 'issuetype') verify.add(k);
      rows.push({ n: rows.length + 1, op: 'clone', uf: input.uf, issue: spec.source, source: spec.source, sourceId: source.id,
        targetProject: project, payload, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest,
      warnings: ['CLONE_FIELD_NORMALIZED'], fields: { verifyFields: [...verify] } });
    return freeze(batch, 'preview', null);
  }

  // ── ACC checklist ──────────────────────────────────────────────────────────
  function parseChecklist(raw) {
    if (raw === undefined || raw === null || raw === '') return [];
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(raw); } catch { throw new IssueError('ACC_FIELD_UNRECOGNIZED'); }
    }
    if (!Array.isArray(value) || value.length > 200) throw new IssueError('ACC_FIELD_UNRECOGNIZED');
    return value.map((item) => {
      if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 256 ||
          typeof item.checked !== 'boolean' || (item.isHeader !== undefined && typeof item.isHeader !== 'boolean')) {
        throw new IssueError('ACC_FIELD_UNRECOGNIZED');
      }
      return { name: item.name, checked: item.checked, ...(item.isHeader ? { isHeader: true } : {}) };
    });
  }
  function validateChecklist(input) {
    if (!Array.isArray(input) || input.length < 1 || input.length > 200) throw new IssueError('ACC_CHECKLIST_INVALID');
    const out = input.map((item) => {
      if (!isObject(item) || !keysWithin(item, ['name', 'checked', 'isHeader']) || !text(item.name, 256) ||
          typeof item.checked !== 'boolean' || (item.isHeader !== undefined && typeof item.isHeader !== 'boolean')) {
        throw new IssueError('ACC_CHECKLIST_INVALID');
      }
      return { name: item.name, checked: item.checked, ...(item.isHeader ? { isHeader: true } : {}) };
    });
    const real = out.filter((i) => !i.isHeader);
    if (!real.length) throw new IssueError('ACC_CHECKLIST_HEADER_ONLY');
    return out;
  }
  function checklistEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i].name !== b[i].name || a[i].checked !== b[i].checked || Boolean(a[i].isHeader) !== Boolean(b[i].isHeader)) return false;
    }
    return true;
  }
  function checklistComplete(list) {
    const real = list.filter((i) => !i.isHeader);
    return real.length > 0 && real.every((i) => i.checked === true);
  }
  async function previewAcc(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'issue', 'checklist', 'items'])) throw new IssueError('INVALID_REQUEST');
    if (typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    let items;
    if (input.items !== undefined) {
      if (input.issue !== undefined || input.checklist !== undefined || !Array.isArray(input.items) ||
          input.items.length < 1 || input.items.length > MAX_ROWS) throw new IssueError('INVALID_REQUEST');
      items = input.items.map((it) => {
        if (!isObject(it) || !keysWithin(it, ['issue', 'checklist']) || !issueOK(it.issue)) throw new IssueError('INVALID_REQUEST');
        return { issue: it.issue, checklist: validateChecklist(it.checklist) };
      });
    } else {
      if (!issueOK(input.issue)) throw new IssueError('INVALID_REQUEST');
      items = [{ issue: input.issue, checklist: validateChecklist(input.checklist) }];
    }
    const profiles = await loadProfilesSafe();
    if (!profiles.configured) throw profileRequired();
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    const { reader } = await readerFor(config, account);
    const rows = [];
    for (const item of items) {
      const project = item.issue.split('-')[0];
      if (!account.projects.includes(project)) throw new IssueError('OUT_OF_SCOPE');
      const field = profiles.accField(project);
      if (!field) throw new IssueError('ACC_FIELD_UNCONFIGURED');
      let target;
      try { target = await reader.issueFields(item.issue, ['issuetype', field]); }
      catch (error) { throw new IssueError(mapReadError(error)); }
      if (!ACCEPTANCE_TYPES.has(String(target.fields.issuetype?.name ?? '').toLowerCase())) throw new IssueError('ACC_ISSUE_TYPE_UNSUPPORTED');
      const current = parseChecklist(target.fields[field]);
      const checklist = item.checklist;
      const sameShape = current.length === checklist.length && current.every((c, i) =>
        c.name === checklist[i].name && Boolean(c.isHeader) === Boolean(checklist[i].isHeader));
      if (!sameShape) throw new IssueError('ACC_CHECKLIST_CHANGED');
      for (let i = 0; i < current.length; i++) {
        if (checklist[i].isHeader && checklist[i].checked) throw new IssueError('ACC_HEADER_NOT_CHECKABLE');
        if (current[i].checked && !checklist[i].checked) throw new IssueError('ACC_CHECKLIST_REGRESSION');
      }
      if (checklistEqual(current, checklist)) throw new IssueError('ACC_NOTHING_TO_DO');
      rows.push({ n: rows.length + 1, op: 'acc', uf: input.uf, issue: item.issue, issueId: target.id, field, before: current, after: checklist, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest, warnings: ['ACC_REQUIRES_ACCEPTANCE'],
      fields: { accepted: true } });
    return freeze(batch, 'preview', null);
  }

  // ── Transition ─────────────────────────────────────────────────────────────
  const findTransition = (list, needle) => {
    const n = needle.toLowerCase();
    return list.find((t) => t.toName.toLowerCase() === n) ?? list.find((t) => t.name.toLowerCase() === n) ?? null;
  };
  function stepPayload(chosen, extras, resolutionName, terminal, strict) {
    const screen = new Set(chosen.fields);
    const payload = {};
    for (const [k, v] of Object.entries(extras)) {
      if (!FIELD_OK.test(k)) throw new IssueError('INVALID_REQUEST');
      if (!screen.has(k)) { if (strict) throw new IssueError('TRANSITION_FIELD_NOT_ON_SCREEN', { field: k }); continue; }
      payload[k] = v;
    }
    if (screen.has('resolution')) {
      const name = resolutionName ?? (terminal ? 'Done' : undefined);
      if (name !== undefined && name !== null) payload.resolution = { name };
    } else if (resolutionName !== undefined && resolutionName !== null && strict) {
      throw new IssueError('TRANSITION_FIELD_NOT_ON_SCREEN', { field: 'resolution' });
    }
    for (const required of chosen.required) {
      if (required === 'resolution' && terminal) { payload.resolution = payload.resolution ?? { name: resolutionName ?? 'Done' }; continue; }
      if (payload[required] === undefined || payload[required] === null) {
        if (strict) throw new IssueError('TRANSITION_FIELD_REQUIRED', { field: required });
      }
    }
    return payload;
  }
  async function previewTransition(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'issue', 'issues', 'keys', 'epics', 'jql', 'project', 'status', 'extraJql',
      'to', 'resolution', 'fields', 'useChain'])) throw new IssueError('INVALID_REQUEST');
    if (typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    if (input.to !== undefined && !text(input.to, 128)) throw new IssueError('INVALID_REQUEST');
    if (input.resolution !== undefined && !text(input.resolution, 128)) throw new IssueError('INVALID_REQUEST');
    if (input.fields !== undefined && !isObject(input.fields)) throw new IssueError('INVALID_REQUEST');
    if (input.useChain !== undefined && typeof input.useChain !== 'boolean') throw new IssueError('INVALID_REQUEST');
    const extras = input.fields ?? {};
    for (const k of Object.keys(extras)) if (!FIELD_OK.test(k)) throw new IssueError('INVALID_REQUEST');
    const resolutionName = input.resolution ?? null;
    const profiles = await loadProfilesSafe();
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    const { reader } = await readerFor(config, account);

    let keys;
    let selectorWarnings = [];
    if (input.issue !== undefined) {
      if (!issueOK(input.issue)) throw new IssueError('INVALID_REQUEST');
      keys = [input.issue];
    } else if (input.issues !== undefined) {
      if (!Array.isArray(input.issues) || input.issues.length < 1 || input.issues.length > MAX_ROWS ||
          !input.issues.every(issueOK)) throw new IssueError('INVALID_REQUEST');
      keys = [...new Set(input.issues)];
    } else {
      let scoped;
      try { scoped = await resolveScope(reader, { ...input, uf: undefined }, { fields: TREE_FIELDS, epicLinkField: profiles.epicLinkField(), maxTotal: 1000 }); }
      catch (error) {
        if (error instanceof SelectorError) throw new IssueError(error.code === 'SELECTOR_EMPTY' ? 'SELECTOR_EMPTY' : error.code);
        throw new IssueError(mapReadError(error));
      }
      keys = scoped.scope.issues.map((i) => i.key);
      // A selector that only partly resolved must be visible on the frozen plan:
      // otherwise a typo silently shrinks the set of issues that get transitioned.
      selectorWarnings = (scoped.errors ?? []).map((e) => e.code);
      if (keys.length > MAX_ROWS) throw new IssueError('ROW_BUDGET');
    }
    for (const key of keys) if (!account.projects.includes(key.split('-')[0])) throw new IssueError('OUT_OF_SCOPE');

    const rows = [];
    for (const key of keys) {
      const project = key.split('-')[0];
      const accField = profiles.accField(project);
      // P0-03: Block bypassing ACC validation via transition screen fields.
      if (accField && Object.hasOwn(extras, accField)) throw new IssueError('ACC_USE_DEDICATED_ACTION', { field: accField });
      const chain = profiles.statusChain(project);
      let target, transitions;
      try {
        target = await reader.issueFields(key, ['status', 'resolution', 'issuetype', ...(accField ? [accField] : [])]);
        transitions = await reader.transitions(key);
      } catch (error) { throw new IssueError(mapReadError(error)); }
      const current = String(target.fields.status?.name ?? '');
      const issueTypeName = String(target.fields.issuetype?.name ?? '');
      const issueTypeId = target.fields.issuetype?.id ? String(target.fields.issuetype.id) : null;
      const isAccType = issueTypeName ? ACCEPTANCE_TYPES.has(issueTypeName.toLowerCase()) : false;
      const lower = (s) => s.toLowerCase();
      let path, chainMode = false, finalName;
      const direct = input.to !== undefined ? findTransition(transitions, input.to) : null;
      if (input.to !== undefined) {
        const ti = chain.findIndex((s) => lower(s) === lower(input.to));
        const at = chain.findIndex((s) => lower(s) === lower(current));
        if (direct && input.useChain !== true) {
          path = [{ toName: direct.toName, terminal: TERMINAL.has(lower(direct.toName)) }]; finalName = direct.toName;
        } else if (input.useChain !== false && chain.length && at >= 0 && ti > at) {
          path = chain.slice(at + 1, ti + 1).map((s) => ({ toName: s, terminal: TERMINAL.has(lower(s)) }));
          chainMode = true; finalName = chain[ti];
        } else if (direct) {
          path = [{ toName: direct.toName, terminal: TERMINAL.has(lower(direct.toName)) }]; finalName = direct.toName;
        } else {
          throw new IssueError('TRANSITION_UNAVAILABLE', { to: input.to, current });
        }
      } else {
        if (!chain.length) throw new IssueError('TRANSITION_CHAIN_UNCONFIGURED');
        const at = chain.findIndex((s) => lower(s) === lower(current));
        if (at < 0) throw new IssueError('TRANSITION_CHAIN_UNKNOWN_STATUS', { current });
        if (at >= chain.length - 1) throw new IssueError('TRANSITION_ALREADY_FINAL');
        path = [{ toName: chain[at + 1], terminal: TERMINAL.has(lower(chain[at + 1])) }];
        finalName = chain[at + 1];
      }
      const terminal = path[path.length - 1].terminal;
      const enforceAcc = isAccType && accField !== null;
      if (path.some((s) => s.terminal) && enforceAcc) {
        if (!checklistComplete(parseChecklist(target.fields[accField]))) throw new IssueError('ACC_NOT_COMPLETE');
      }
      const first = findTransition(transitions, path[0].toName);
      if (!first) throw new IssueError('TRANSITION_UNAVAILABLE', { to: path[0].toName, current });
      let transitionId = null, transitionName = null, payload = null, resolution = resolutionName;
      if (path.length === 1) {
        finalName = first.toName;
        payload = stepPayload(first, extras, resolutionName, terminal, true);
        transitionId = first.id; transitionName = first.name; resolution = payload.resolution?.name ?? null;
      }
      rows.push({ n: rows.length + 1, op: 'transition', uf: input.uf, issue: key, issueId: target.id,
        issueTypeId, issueTypeName, fromName: current, toName: finalName, path, chainMode, extras, resolutionName, terminal,
        accField: enforceAcc ? accField : null, transitionId, transitionName, payload, resolution, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest,
      warnings: [...(rows.some((r) => r.terminal) ? ['TRANSITION_TERMINAL'] : []), ...selectorWarnings] });
    return freeze(batch, 'preview', null);
  }

  // ── Generic Create / Update / Comment (no profiles.json required) ──────────
  async function previewCreate(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'project', 'issueType', 'summary', 'description', 'parent', 'estimate', 'fields', 'items']) ||
        typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    const specs = Array.isArray(input.items)
      ? input.items
      : [{ project: input.project, issueType: input.issueType, summary: input.summary, description: input.description,
        parent: input.parent, estimate: input.estimate, fields: input.fields }];
    if (!specs.length || specs.length > MAX_ROWS) throw new IssueError('INVALID_REQUEST');
    const profiles = await loadProfilesSafe();
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    const { reader } = await readerFor(config, account);
    const rows = [];
    for (const spec of specs) {
      if (!isObject(spec) || !projectOK(spec.project) || !text(spec.summary, 1024)) throw new IssueError('INVALID_REQUEST');
      if (!account.projects.includes(spec.project)) throw new IssueError('OUT_OF_SCOPE');
      const issueTypeObj = isObject(spec.issueType)
        ? spec.issueType
        : (typeof spec.issueType === 'string' && spec.issueType.trim() ? { name: spec.issueType.trim() } : { name: 'Task' });
      const payload = {
        ...(isObject(spec.fields) ? spec.fields : {}),
        project: { key: spec.project },
        issuetype: issueTypeObj,
        summary: spec.summary.trim(),
        ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
        ...(spec.parent ? { parent: { key: spec.parent } } : {}),
        ...(spec.estimate ? { timetracking: { originalEstimate: estimateWithUnit(spec.estimate) } } : {}),
      };
      // Enforce project required_fields if configured in profiles.json (P0-03).
      if (profiles.configured) {
        const reqFields = profiles.requiredFields(spec.project) ?? [];
        const missing = [];
        for (const reqName of reqFields) {
          const id = profiles.isLogical(reqName) ? profiles.fieldId(reqName) : reqName;
          const val = id ? payload[id] : payload[reqName];
          const empty = val === undefined || val === null || (typeof val === 'string' && !val.trim()) || (Array.isArray(val) && val.length === 0);
          if (empty) missing.push(reqName);
        }
        if (missing.length) throw new IssueError('REQUIRED_FIELD_MISSING', { project: spec.project, missing });
      }
      if (spec.parent) {
        if (!issueOK(spec.parent)) throw new IssueError('INVALID_REQUEST');
        if (!account.projects.includes(spec.parent.split('-')[0])) throw new IssueError('OUT_OF_SCOPE');
        try { await reader.issue(spec.parent); } catch (error) { throw new IssueError(mapReadError(error)); }
      }
      if (JSON.stringify(payload).length > 65_536) throw new IssueError('INVALID_REQUEST');
      rows.push({ n: rows.length + 1, op: 'create', uf: input.uf, issue: '(new)', targetProject: spec.project, payload, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest, warnings: [] });
    return freeze(batch, 'preview', null);
  }

  async function previewUpdate(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'issue', 'fields', 'items']) || typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    const specs = Array.isArray(input.items) ? input.items : [{ issue: input.issue, fields: input.fields }];
    if (!specs.length || specs.length > MAX_ROWS) throw new IssueError('INVALID_REQUEST');
    const profiles = await loadProfilesSafe();
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    const { reader } = await readerFor(config, account);
    const rows = [];
    for (const spec of specs) {
      if (!isObject(spec) || !issueOK(spec.issue) || !isObject(spec.fields) || !Object.keys(spec.fields).length) throw new IssueError('INVALID_REQUEST');
      const project = spec.issue.split('-')[0];
      if (!account.projects.includes(project)) throw new IssueError('OUT_OF_SCOPE');
      const fieldKeys = Object.keys(spec.fields);
      const accField = profiles.accField(project);
      for (const k of fieldKeys) {
        if (!FIELD_OK.test(k)) throw new IssueError('INVALID_REQUEST');
        // P0-03: ACC field must use dedicated `acc` action; protected system fields cannot be overwritten directly.
        if (accField && k === accField) throw new IssueError('ACC_USE_DEDICATED_ACTION', { field: k });
        if (NEVER_COPY.has(k) || k === 'project' || k === 'issuetype' || k === 'parent') throw new IssueError('FIELD_NOT_COPYABLE', { field: k });
      }
      if (JSON.stringify(spec.fields).length > 65_536) throw new IssueError('INVALID_REQUEST');
      let target, beforeFields;
      try {
        target = await reader.issue(spec.issue);
        const fetched = await reader.issueFields(spec.issue, fieldKeys);
        beforeFields = fetched.fields ?? {};
      } catch (error) { throw new IssueError(mapReadError(error)); }
      rows.push({ n: rows.length + 1, op: 'update', uf: input.uf, issue: spec.issue, issueId: target.id, before: beforeFields, payload: spec.fields, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest, warnings: [] });
    return freeze(batch, 'preview', null);
  }

  async function previewComment(input) {
    if (!isObject(input) || !keysWithin(input, ['uf', 'issue', 'body', 'items']) || typeof input.uf !== 'string') throw new IssueError('INVALID_REQUEST');
    const specs = Array.isArray(input.items) ? input.items : [{ issue: input.issue, body: input.body }];
    if (!specs.length || specs.length > MAX_ROWS) throw new IssueError('INVALID_REQUEST');
    const config = await loadConfig();
    const account = accountFor(config, input.uf);
    const { reader } = await readerFor(config, account);
    const rows = [];
    for (const spec of specs) {
      if (!isObject(spec) || !issueOK(spec.issue) || !text(spec.body, 16_384)) throw new IssueError('INVALID_REQUEST');
      if (!account.projects.includes(spec.issue.split('-')[0])) throw new IssueError('OUT_OF_SCOPE');
      let target;
      try { target = await reader.issue(spec.issue); } catch (error) { throw new IssueError(mapReadError(error)); }
      rows.push({ n: rows.length + 1, op: 'comment', uf: input.uf, issue: spec.issue, issueId: target.id, body: spec.body, state: 'pending' });
    }
    const batch = newBatch(rows, { instance: config.instance, configDigest: config.digest, warnings: [] });
    return freeze(batch, 'preview', null);
  }

  // ── Commit: human confirmation, recheck, row-by-row write + readback ──────
  async function commitBatch(input, { userQuestions, approval, exec, toolName = 'jira_commit' } = {}) {
    if (!isObject(input) || !keysWithin(input, ['batchId', 'digest', 'accepted']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId) ||
        typeof input.digest !== 'string' || !DIGEST.test(input.digest)) throw new IssueError('INVALID_REQUEST');
    if (input.accepted !== undefined && typeof input.accepted !== 'boolean') throw new IssueError('INVALID_REQUEST');
    const { record, batch } = loadBatch(input.batchId);
    if (record.digest !== input.digest) throw new IssueError('DIGEST_MISMATCH');
    if (record.status !== 'preview') throw new IssueError('BATCH_NOT_PENDING');
    if (now() > batch.expiresAt) { writeBatch(batch, 'expired', 'expired'); throw new IssueError('BATCH_EXPIRED'); }
    const config = await loadConfig();
    if (config.digest !== batch.configDigest) { writeBatch(batch, 'stale', 'config-changed'); throw new IssueError('CONFIG_CHANGED'); }
    if (frozenDigest(batch) !== record.digest) throw new IssueError('BATCH_CORRUPT');
    if (batch.rows.some((r) => r.op === 'acc') && input.accepted !== true) throw new IssueError('ACCEPTANCE_REQUIRED');
    if (!claim(batch.id, 'preview', 'approving')) throw new IssueError('BATCH_NOT_PENDING');

    active.add(batch.id);
    let release = null;
    try {
      const request = approvalText(batch);
      const outcome = await requestHumanConfirmation({
        batch,
        userQuestions,
        approval,
        exec,
        toolName,
        fallbackRequest: request,
      });
      if (outcome !== 'allowed-once') {
        batch.approval = { outcome, at: now() };
        const status = outcome === 'rejected' ? 'rejected' : outcome === 'cancelled' ? 'cancelled' : 'unavailable';
        writeBatch(batch, status, outcome);
        return publicBatch(batch, status, outcome, now());
      }
      if (!claim(batch.id, 'approving', 'executing')) throw new IssueError('BATCH_NOT_PENDING');
      batch.approval = { outcome, at: now() };
      if (now() > batch.expiresAt) { writeBatch(batch, 'expired', 'expired'); throw new IssueError('BATCH_EXPIRED'); }
      const accounts = [...new Set(batch.rows.filter((r) => r.state === 'pending').map((r) => r.uf))];
      release = acquireLocks(accounts, batch.id);
      if (!release) {
        batch.approval = { outcome: 'busy', at: now() };
        writeBatch(batch, 'preview', 'busy');
        throw new IssueError('BATCH_BUSY');
      }
      return await executeBatch(batch);
    } finally {
      active.delete(batch.id);
      release?.();
    }
  }

  async function walkTransition(writer, row, entry, ticket, persist, resetApproved) {
    for (let i = 0; i < row.path.length; i++) {
      const step = row.path[i];
      let trs;
      try { trs = await entry.reader.transitions(row.issue); }
      catch (error) { throw { code: error?.code ?? 'JIRA_UNAVAILABLE' }; }
      const chosen = findTransition(trs, step.toName);
      if (!chosen) {
        if (row.chainMode) { row.skippedSteps = [...(row.skippedSteps ?? []), step.toName]; continue; }
        throw { code: 'TRANSITION_UNAVAILABLE' };
      }
      if (step.terminal && row.accField) {
        const acc = await entry.reader.issueFields(row.issue, [row.accField]);
        if (!checklistComplete(parseChecklist(acc.fields[row.accField]))) throw { code: 'ACC_NOT_COMPLETE' };
      }
      const pl = stepPayload(chosen, row.extras, row.resolutionName, step.terminal, false);
      row.stepTransitionId = chosen.id; row.stepPayload = pl; row.stepIndex = i; row.stepToName = chosen.toName;
      resetApproved();
      persist('executing', 'allowed-once');
      await writer.doTransition({ issue: row.issue, transitionId: chosen.id, fields: Object.keys(pl).length ? pl : undefined }, ticket);
      let sb;
      try { sb = await entry.reader.issueFields(row.issue, ['status']); }
      catch { throw { code: 'WRITE_OUTCOME_UNKNOWN' }; }
      if (String(sb.fields.status?.name ?? '').toLowerCase() !== chosen.toName.toLowerCase()) throw { code: 'WRITE_OUTCOME_UNKNOWN' };
    }
    return { walked: true };
  }

  async function executeBatch(batch) {
    const persist = (status, outcome) => writeBatch(batch, status, outcome);
    persist('executing', 'allowed-once');
    const connection = new Map();
    const blocked = await recheckPending(batch, connection);
    if (blocked) {
      const row = batch.rows[blocked.index];
      row.state = 'failed';
      row.reason = blocked.reason;
      for (const rest of batch.rows) if (rest.state === 'pending') { rest.state = 'not_executed'; rest.reason = 'BATCH_PAUSED'; }
      persist('paused', 'ROW_FAILED');
      return publicBatch(batch, 'paused', 'ROW_FAILED', now());
    }
    let paused = null;
    for (const row of batch.rows) {
      if (row.state !== 'pending') continue;
      const pause = (reason) => {
        row.reason = row.reason ?? reason;
        for (const rest of batch.rows) if (rest.state === 'pending') { rest.state = 'not_executed'; rest.reason = 'BATCH_PAUSED'; }
        paused = row.state === 'unknown' ? 'WRITE_OUTCOME_UNKNOWN' : row.state === 'failed' ? 'ROW_FAILED' : 'paused';
      };
      const entry = connection.get(row.uf);
      if (!entry) { row.state = 'failed'; row.reason = 'ACCOUNT_DISABLED_OR_REMOVED'; pause(row.reason); break; }
      const ticket = randomUUID();
      let approved = false;
      const authorizeWrite = async (action, given) => {
        if (given !== ticket || row.state !== 'dispatching' || approved) return false;
        if (action.baseUrl !== batch.instance || action.userKey !== entry.userKey) return false;
        const tid = row.stepTransitionId ?? row.transitionId;
        const pl = row.stepPayload ?? row.payload;
        const ok = (row.op === 'clone' || row.op === 'create')
          ? action.op === 'create' && action.project === row.targetProject && JSON.stringify(action.payload) === JSON.stringify(row.payload)
          : row.op === 'update'
            ? action.op === 'update' && action.issue === row.issue && action.issueId === row.issueId &&
              JSON.stringify(action.payload) === JSON.stringify(row.payload)
            : row.op === 'comment'
              ? action.op === 'comment' && action.issue === row.issue && action.issueId === row.issueId && action.body === row.body
              : row.op === 'acc'
                ? action.op === 'update' && action.issue === row.issue && action.issueId === row.issueId &&
                  JSON.stringify(action.payload) === JSON.stringify({ [row.field]: JSON.stringify(row.after) })
                : action.op === 'transition' && action.issue === row.issue && action.issueId === row.issueId &&
                  action.transitionId === tid && JSON.stringify(action.payload) === JSON.stringify(pl && Object.keys(pl).length ? pl : null);
        if (!ok) return false;
        approved = true;
        return true;
      };
      const writer = createJiraWorklogWriter({ baseUrl: batch.instance, authorization: entry.authorization,
        transport, projects: entry.account.projects, expectedUserKey: entry.userKey, authorizeWrite });
      row.state = 'dispatching';
      row.ticket = ticket;
      row.dispatchedAt = now();
      persist('executing', 'allowed-once');
      let result;
      try {
        if (row.op === 'clone' || row.op === 'create') result = await writer.createIssue({ fields: row.payload }, ticket);
        else if (row.op === 'update') result = await writer.updateIssue({ issue: row.issue, fields: row.payload }, ticket);
        else if (row.op === 'comment') result = await writer.addComment({ issue: row.issue, body: row.body }, ticket);
        else if (row.op === 'acc') result = await writer.updateIssue({ issue: row.issue, fields: { [row.field]: JSON.stringify(row.after) } }, ticket);
        else if (row.path.length === 1) result = await writer.doTransition({ issue: row.issue, transitionId: row.transitionId,
          fields: Object.keys(row.payload).length ? row.payload : undefined }, ticket);
        else result = await walkTransition(writer, row, entry, ticket, persist, () => { approved = false; });
      } catch (error) {
        const code = error?.code ?? 'WRITE_FAILED';
        if (code === 'WRITE_OUTCOME_UNKNOWN') { row.state = 'unknown'; row.reason = code; pause(code); break; }
        row.state = 'failed';
        row.reason = code === 'WRITE_NOT_AUTHORIZED' ? 'WRITE_NOT_AUTHORIZED' : code;
        pause(row.reason); break;
      }
      if (row.op === 'clone' || row.op === 'create') { row.createdKey = result.key; row.createdId = result.id; }
      if (row.op === 'comment') { row.createdId = result.id; }
      try {
        await readbackRow(writer, row, entry);
      } catch (error) {
        row.state = 'unknown';
        row.reason = error instanceof IssueError && error.code === 'READBACK_MISMATCH' ? 'READBACK_MISMATCH' : 'READBACK_FAILED';
        pause(row.reason); break;
      }
      row.state = 'verified';
      row.verifiedAt = now();
      delete row.ticket;
      delete row.stepTransitionId; delete row.stepPayload; delete row.stepIndex; delete row.stepToName;
      persist('executing', 'allowed-once');
    }
    const allVerified = batch.rows.every((r) => r.state === 'verified');
    if (allVerified) { persist('completed', 'completed'); return publicBatch(batch, 'completed', 'completed', now()); }
    persist('paused', paused ?? 'paused');
    return publicBatch(batch, 'paused', paused ?? 'paused', now());
  }

  function sameValue(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
    if (isObject(a) && isObject(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      return [...keys].every((k) => sameValue(a[k], b[k]));
    }
    return false;
  }
  function fieldMatches(expected, actual) {
    if (expected === actual) return true;
    if (Array.isArray(expected) && Array.isArray(actual)) {
      return expected.length === actual.length && expected.every((item, i) => fieldMatches(item, actual[i]));
    }
    if (isObject(expected) && isObject(actual)) {
      const expKeys = Object.keys(expected);
      if (!expKeys.length) return Object.keys(actual).length === 0;
      return expKeys.every((k) => {
        if (!Object.hasOwn(actual, k)) return false;
        if (k === 'name' && typeof expected[k] === 'string' && typeof actual[k] === 'string') {
          return expected[k].toLowerCase() === actual[k].toLowerCase();
        }
        if ((k === 'id' || k === 'key') && (typeof expected[k] === 'string' || typeof expected[k] === 'number')) {
          return String(expected[k]) === String(actual[k]);
        }
        return fieldMatches(expected[k], actual[k]);
      });
    }
    return false;
  }

  async function readbackRow(writer, row, entry) {
    if (row.op === 'create') {
      const submittedKeys = Object.keys(row.payload ?? {}).filter((k) => FIELD_OK.test(k));
      const checkKeys = [...new Set(['project', 'summary', 'issuetype', ...submittedKeys])];
      const check = await writer.issueFields(row.createdKey, checkKeys);
      if (row.createdId && String(check.id) !== String(row.createdId)) throw new IssueError('READBACK_MISMATCH');
      if (check.fields.project?.key !== row.targetProject) throw new IssueError('READBACK_MISMATCH');
      for (const k of submittedKeys) {
        if (k === 'timetracking') continue; // Jira normalizes estimate display format (e.g. "2h" vs "2h 0m")
        if (!fieldMatches(row.payload[k], check.fields[k])) throw new IssueError('READBACK_MISMATCH');
      }
      return;
    }
    if (row.op === 'update') {
      const checkKeys = Object.keys(row.payload ?? {}).filter((k) => FIELD_OK.test(k));
      const check = await writer.issueFields(row.issue, checkKeys);
      for (const k of checkKeys) {
        if (!fieldMatches(row.payload[k], check.fields[k])) throw new IssueError('READBACK_MISMATCH');
      }
      return;
    }
    if (row.op === 'comment') {
      if (!row.createdId) throw new IssueError('READBACK_MISMATCH');
      const got = await writer.getComment(row.issue, row.createdId);
      if (got.body !== row.body) throw new IssueError('READBACK_MISMATCH');
      if (!got.authorKey || got.authorKey !== entry.userKey) throw new IssueError('READBACK_MISMATCH');
      return;
    }
    if (row.op === 'clone') {
      const wantVersions = row.payload.fixVersions !== undefined;
      const check = await writer.issueFields(row.createdKey, ['project', 'issuetype', 'summary', ...(wantVersions ? ['fixVersions'] : [])]);
      const fields = check.fields;
      if (wantVersions) {
        // Compare the set of version ids; order and display names do not matter.
        const idSet = (list) => new Set((Array.isArray(list) ? list : []).map((v) => String(isObject(v) ? v.id : v)));
        const want = idSet(row.payload.fixVersions);
        const got = idSet(fields.fixVersions);
        if (want.size !== got.size || ![...want].every((id) => got.has(id))) throw new IssueError('READBACK_MISMATCH');
      }
      if (fields.project?.key !== row.targetProject) throw new IssueError('READBACK_MISMATCH');
      if (String(fields.issuetype?.id ?? '') !== String(row.payload.issuetype?.id ?? '')) throw new IssueError('READBACK_MISMATCH');
      if (row.payload.summary !== undefined && fields.summary !== row.payload.summary) throw new IssueError('READBACK_MISMATCH');
      return;
    }
    if (row.op === 'acc') {
      const check = await writer.issueFields(row.issue, [row.field]);
      if (!checklistEqual(parseChecklist(check.fields[row.field]), row.after)) throw new IssueError('READBACK_MISMATCH');
      return;
    }
    const check = await writer.issueFields(row.issue, ['status', 'resolution', ...(row.terminal && row.accField ? [row.accField] : [])]);
    if (String(check.fields.status?.name ?? '').toLowerCase() !== row.toName.toLowerCase()) throw new IssueError('READBACK_MISMATCH');
    if (row.resolution !== null && String(check.fields.resolution?.name ?? '').toLowerCase() !== row.resolution.toLowerCase()) {
      throw new IssueError('READBACK_MISMATCH');
    }
    if (row.terminal && row.accField && !checklistComplete(parseChecklist(check.fields[row.accField]))) throw new IssueError('READBACK_MISMATCH');
  }

  // Fresh commit-time preflight: mirrors preview against current Jira state
  // and returns the first offending row without writing anything.
  async function recheckPending(batch, connection) {
    const pending = batch.rows.filter((r) => r.state === 'pending');
    if (!pending.length) return null;
    const first = pending[0].n;
    let config;
    try { config = await loadConfig(); } catch { return { index: first - 1, reason: 'CONFIG_UNREADABLE' }; }
    if (config.digest !== batch.configDigest) return { index: first - 1, reason: 'CONFIG_CHANGED' };
    for (const row of pending) {
      if (connection.has(row.uf)) continue;
      const account = config.accounts.find((a) => a.uf === row.uf);
      if (!account || !account.enabled) return { index: row.n - 1, reason: 'ACCOUNT_DISABLED_OR_REMOVED' };
      try {
        const { authorization, userKey, reader } = await readerFor(config, account);
        connection.set(row.uf, { account, authorization, userKey, reader });
      } catch (error) { return { index: row.n - 1, reason: error instanceof IssueError ? error.code : 'UNREACHABLE' }; }
    }
    for (const row of pending) {
      const entry = connection.get(row.uf);
      const project = (row.op === 'clone' || row.op === 'create') ? row.targetProject : row.issue.split('-')[0];
      if (!entry.account.projects.includes(project)) return { index: row.n - 1, reason: 'OUT_OF_SCOPE' };
      try {
        if (row.op === 'create') {
          if (row.payload?.parent?.key) await entry.reader.issue(row.payload.parent.key);
        } else if (row.op === 'update') {
          const checkKeys = Object.keys(row.payload ?? {}).filter((k) => FIELD_OK.test(k));
          const check = await entry.reader.issueFields(row.issue, checkKeys);
          if (String(check.id) !== String(row.issueId)) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
          if (row.before) {
            for (const k of checkKeys) {
              if (!sameValue(row.before[k], check.fields[k])) return { index: row.n - 1, reason: 'OLD_VALUE_CHANGED' };
            }
          }
        } else if (row.op === 'comment') {
          const check = await entry.reader.issue(row.issue);
          if (String(check.id) !== String(row.issueId)) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
        } else if (row.op === 'acc') {
          const check = await entry.reader.issueFields(row.issue, ['issuetype', row.field]);
          if (String(check.id) !== String(row.issueId)) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
          const current = parseChecklist(check.fields[row.field]);
          if (!checklistEqual(current, row.before)) return { index: row.n - 1, reason: 'ACC_CHECKLIST_CHANGED' };
        } else if (row.op === 'transition') {
          const check = await entry.reader.issueFields(row.issue, ['status', 'issuetype']);
          if (String(check.id) !== String(row.issueId)) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
          if (row.issueTypeId && String(check.fields.issuetype?.id ?? '') !== String(row.issueTypeId)) {
            return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
          }
          if (String(check.fields.status?.name ?? '').toLowerCase() !== row.fromName.toLowerCase()) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
          const transitions = await entry.reader.transitions(row.issue);
          if (row.path.length === 1) {
            const still = transitions.find((t) => t.id === row.transitionId && t.toName.toLowerCase() === row.toName.toLowerCase());
            if (!still) return { index: row.n - 1, reason: 'TRANSITION_UNAVAILABLE' };
          } else if (!findTransition(transitions, row.path[0].toName)) {
            return { index: row.n - 1, reason: 'TRANSITION_UNAVAILABLE' };
          }
          if (row.terminal && row.accField) {
            const acc = await entry.reader.issueFields(row.issue, [row.accField]);
            if (!checklistComplete(parseChecklist(acc.fields[row.accField]))) return { index: row.n - 1, reason: 'ACC_NOT_COMPLETE' };
          }
        } else if (row.op === 'clone') {
          const source = await entry.reader.issue(row.source);
          if (String(source.id) !== String(row.sourceId)) return { index: row.n - 1, reason: 'ISSUE_CHANGED' };
        }
      } catch (error) {
        return { index: row.n - 1, reason: error instanceof IssueError ? error.code : mapReadError(error) };
      }
    }
    return null;
  }

  // ── Reconcile: reads only, never re-sends a write ──────────────────────────
  async function reconcileBatch(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new IssueError('INVALID_REQUEST');
    if (active.has(input.batchId)) throw new IssueError('BATCH_ACTIVE');
    const { record, batch } = loadBatch(input.batchId);
    if (record.status === 'preview') throw new IssueError('BATCH_NOT_RECONCILABLE');
    if (record.status === 'approving') {
      for (const row of batch.rows) if (row.state === 'pending') { row.state = 'not_executed'; row.reason = 'APPROVAL_UNKNOWN'; }
      writeBatch(batch, 'unavailable', 'APPROVAL_UNKNOWN');
      return { ...publicBatch(batch, 'unavailable', 'APPROVAL_UNKNOWN', now()), approval: batch.approval ?? null };
    }
    if (record.status === 'executing') {
      for (const row of batch.rows) if (row.state === 'pending') { row.state = 'not_executed'; row.reason = 'BATCH_PAUSED'; }
    }
    const eligible = batch.rows.filter((r) => r.state === 'dispatching' || r.state === 'unknown' || r.state === 'needs_reconcile');
    if (!eligible.length) {
      if (record.status === 'executing') {
        const allVerified = batch.rows.every((r) => r.state === 'verified');
        const status = allVerified ? 'completed' : 'reconciled';
        writeBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled');
        return { ...publicBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled', now()), approval: batch.approval ?? null };
      }
      return receiptOf(batch, record);
    }
    const config = await loadConfig().catch(() => null);
    const readers = new Map();
    for (const row of eligible) {
      const account = config?.accounts.find((a) => a.uf === row.uf && a.enabled);
      if (!config || config.instance !== batch.instance || !account) { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; continue; }
      let entry = readers.get(row.uf);
      if (!entry) {
        try { entry = await readerFor(config, account); readers.set(row.uf, entry); }
        catch { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; continue; }
      }
      try {
        if (row.op === 'clone') {
          if (row.createdKey) {
            const check = await entry.reader.issue(row.createdKey);
            if (check.projectKey === row.targetProject) {
              row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
            } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
          } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else if (row.op === 'create') {
          if (row.createdKey) {
            try {
              await readbackRow(entry.reader, row, entry);
              row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
            } catch (err) {
              row.state = 'needs_reconcile';
              row.reason = err instanceof IssueError && err.code === 'READBACK_MISMATCH' ? 'RECONCILE_AMBIGUOUS' : 'RECONCILE_UNAVAILABLE';
            }
          } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else if (row.op === 'update') {
          const checkKeys = Object.keys(row.payload ?? {}).filter((k) => FIELD_OK.test(k));
          const check = await entry.reader.issueFields(row.issue, checkKeys);
          const allAfter = checkKeys.every((k) => fieldMatches(row.payload[k], check.fields[k]));
          const allBefore = row.before && checkKeys.every((k) => fieldMatches(row.before[k], check.fields[k]));
          if (allAfter) { row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket; }
          else if (allBefore) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
          else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else if (row.op === 'comment') {
          if (row.createdId) {
            try {
              await readbackRow(entry.reader, row, entry);
              row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
            } catch (err) {
              row.state = 'needs_reconcile';
              row.reason = err instanceof IssueError && err.code === 'READBACK_MISMATCH' ? 'RECONCILE_AMBIGUOUS' : 'RECONCILE_UNAVAILABLE';
            }
          } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else if (row.op === 'acc') {
          const check = await entry.reader.issueFields(row.issue, [row.field]);
          const list = parseChecklist(check.fields[row.field]);
          if (checklistEqual(list, row.after)) { row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket; }
          else if (checklistEqual(list, row.before)) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
          else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else {
          const check = await entry.reader.issueFields(row.issue, ['status', 'resolution']);
          const status = String(check.fields.status?.name ?? '');
          if (status.toLowerCase() === row.toName.toLowerCase()) {
            row.state = 'verified'; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
          } else if (status.toLowerCase() === String(row.fromName ?? '').toLowerCase()) {
            row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket;
          } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        }
      } catch { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; }
    }
    const allVerified = batch.rows.every((r) => r.state === 'verified');
    const status = allVerified ? 'completed' : 'reconciled';
    writeBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled');
    return { ...publicBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled', now()), approval: batch.approval ?? null };
  }
  function receiptOf(batch, record) {
    return { ...publicBatch(batch, record.status, record.outcome, record.updated_at), approval: batch.approval ?? null };
  }

  return Object.freeze({
    previewCreate, previewUpdate, previewComment, previewClone, previewAcc, previewTransition, commitBatch, reconcileBatch,
    close() { if (db) { db.close(); db = null; } },
  });
}
