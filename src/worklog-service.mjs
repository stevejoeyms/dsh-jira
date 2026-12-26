import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadDeploymentConfig } from './deployment-config.mjs';
import { createJiraRest, createJiraWorklogWriter, JiraRestError } from './jira-rest.mjs';
import { validDay, validClock, defaultClock, expandAdds } from './worklog-rules.mjs';
import { defaultProfilesPath, loadProfiles } from './profiles.mjs';
import { loadCalendar, unavailableCalendar, defaultCalendarPath, CalendarError } from './calendar-cn.mjs';
import { resolveScope, TREE_FIELDS, SelectorError } from './selectors.mjs';
import { buildWorkbook } from './xlsx.mjs';
import { requestHumanConfirmation } from './human-confirm.mjs';
import { connectJiraAccount } from './account-verify.mjs';

// Host-only real Jira worklog service. The model never receives tokens or the
// writer. Every Jira mutation requires a frozen ledger whose digest was granted
// by DSH user approval for this exact tool call; each row is marked dispatching
// in the durable ledger before dispatch and independently read back afterwards.
// An uncertain result pauses the batch and is reconciled by reading Jira only.

export class WorklogError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = 'WorklogError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const ZONE = 'Asia/Shanghai (+08:00)';
const OFFSET = '+0800';
const OFFSET_MS = 8 * 3600 * 1000;
const DAY_LIMIT = 8 * 3600;
const MAX_ROWS = 50;
const DEFAULT_TTL = 15 * 60 * 1000;
const UF_OK = /^[A-Za-z0-9_.@-]{1,64}$/;
const ISSUE_OK = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/;
const WORKLOG_ID = /^[1-9][0-9]{0,19}$/;
const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PAT = /^[\x21-\x7E]{1,8192}$/;
const COMMENT_BAD = /[^\P{Cc}\t\n\r]|[\u202A-\u202E\u2066-\u2069]|[\uD800-\uDFFF]/u;
const digestOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, names) => isObject(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const issueOK = (value) => typeof value === 'string' && ISSUE_OK.exec(value)?.[0] === value;
const secondsOK = (value) => Number.isSafeInteger(value) && value > 0 && value <= DAY_LIMIT;
const commentOK = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 1000 &&
  value.trim().length > 0 && !COMMENT_BAD.test(value);
const startedOf = (day, clock, offset = OFFSET) => `${day}T${clock}:00.000${offset}`;
const dayOfStarted = (started) => new Date(Date.parse(started) + OFFSET_MS).toISOString().slice(0, 10);
const clockOfStarted = (started) => new Date(Date.parse(started) + OFFSET_MS).toISOString().slice(11, 16);

function clockInRange({ uf, issue, day, seconds, range }) {
  if (!range || (range[0] === '20:00' && range[1] === '21:59')) return defaultClock({ uf, issue, day, seconds });
  const toMin = (c) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3, 5));
  const first = toMin(range[0]), last = toMin(range[1]);
  const minute = (createHash('sha256').update(JSON.stringify([uf, issue, day, seconds])).digest().readUInt32BE() % (last - first + 1)) + first;
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}
const TIME_OK = /^[A-Za-z0-9_.@-]{1,128}$/;
const maybeDate = (value) => { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : NaN; };

const signatures = (row) => JSON.stringify([row.issue, row.seconds, row.comment.trim()]);
// The frozen part of a row: anything computed while executing is excluded so a
// stored batch keeps the digest a human approved.
function frozenShape(row) {
  const base = { n: row.n, op: row.op, uf: row.uf, issue: row.issue, issueId: row.issueId, day: row.day,
    startTime: row.startTime, state: 'pending' };
  if (row.op === 'add') {
    return { ...base, started: row.started, seconds: row.seconds, comment: row.comment,
      ...(row.restore ? { restore: true, restoredFrom: row.restoredFrom, restoredWorklogId: row.restoredWorklogId } : {}) };
  }
  if (row.op === 'adjust') return { ...base, worklogId: row.worklogId, before: row.before, seconds: row.seconds };
  return { ...base, worklogId: row.worklogId, before: row.before };
}
// Compare started as instants: the same moment may carry a different offset string.
const beforeEqual = (a, b) => a && b && a.id === b.id && a.issue === b.issue && a.authorKey === b.authorKey &&
  maybeDate(a.started) === maybeDate(b.started) && a.seconds === b.seconds && a.comment === b.comment;

function publicRow(row) {
  if (row.op === 'add') {
    return { n: row.n, op: 'add', uf: row.uf, issue: row.issue, day: row.day, start_time: row.startTime,
      before: null, seconds: row.seconds, worklogId: null, comment: row.comment, estimate: 'leave',
      state: row.state, reason: row.reason ?? null, createdId: row.createdId ?? null,
      ...(row.restore ? { restore: true, restoredFrom: row.restoredFrom ?? null, restoredWorklogId: row.restoredWorklogId ?? null } : {}) };
  }
  if (row.op === 'delete') {
    return { n: row.n, op: 'delete', uf: row.uf, issue: row.issue, day: row.day, start_time: row.startTime,
      before: { id: row.worklogId, started: row.before.started, start_time: row.startTime, seconds: row.before.seconds, comment: row.before.comment },
      seconds: row.before.seconds, worklogId: row.worklogId, comment: row.before.comment, estimate: 'leave',
      state: row.state, reason: row.reason ?? null, createdId: row.createdId ?? null, deleted: row.deleted === true };
  }
  return { n: row.n, op: 'adjust', uf: row.uf, issue: row.issue, day: row.day, start_time: row.startTime,
    before: { id: row.worklogId, start_time: row.startTime, seconds: row.before.seconds },
    seconds: row.seconds, worklogId: row.worklogId, comment: row.before.comment, estimate: 'leave',
    state: row.state, reason: row.reason ?? null, createdId: row.createdId ?? null };
}

export function createWorklogService({ configPath, store, dbPath = ':memory:', transport, now = Date.now, ttlMs = DEFAULT_TTL,
  profilePath = defaultProfilesPath(), calendarPath = defaultCalendarPath(), exportsDir } = {}) {
  if (typeof configPath !== 'string' || !configPath) throw new WorklogError('CONFIG_PATH_REQUIRED');
  if (typeof store?.getToken !== 'function') throw new WorklogError('STORE_REQUIRED');
  if (typeof transport !== 'function') throw new WorklogError('TRANSPORT_REQUIRED');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new WorklogError('INVALID_TTL');
  const outputDir = exportsDir ?? join(dirname(configPath), 'jira-assistant-exports');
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
  async function loadProfilesSafe() {
    try { return await loadProfiles(profilePath); }
    catch { throw new WorklogError('PROFILE_INVALID'); }
  }
  async function loadCalendarSafe() {
    try { return await loadCalendar(calendarPath); }
    catch { return unavailableCalendar(); }
  }
  function tx(fn) {
    const conn = getDb();
    conn.exec('BEGIN IMMEDIATE');
    try { const result = fn(); conn.exec('COMMIT'); return result; }
    catch (error) { try { conn.exec('ROLLBACK'); } catch { /* already rolled back */ } throw error; }
  }
  const readRow = (id) => getDb().prepare('SELECT id, digest, data, status, outcome, created_at, updated_at FROM batches WHERE id=?').get(id);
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

  async function loadConfig() {
    try { return await loadDeploymentConfig(configPath); }
    catch { throw new WorklogError('CONFIG_UNREADABLE'); }
  }
  async function tokenFor(account) {
    try { return await store.getToken(account.credentialRef); }
    catch { throw new WorklogError('SECRETS_UNAVAILABLE'); }
  }
  // `/myself` proves the token belongs to the stated UF under one auth scheme.
  // Bearer is tried first for token-shaped secrets, then Basic; every probe is
  // a read-only GET through the same strict REST contract used for worklogs.
  // The returned Jira user key (for example JIRAUSER10100) is what author and
  // assignee references carry, so ownership checks use it rather than the UF.
  async function connect({ instance, account, token }) {
    const res = await connectJiraAccount({ instance, uf: account.uf, token, projects: account.projects, transport });
    if (res.ok) return { authorization: res.authorization, userKey: res.userKey };
    if (res.reason === 'BAD_INSTANCE') throw new WorklogError('INVALID_ACCOUNT');
    throw new WorklogError(res.reason);
  }
  const mapReadError = (error) => {
    const code = error instanceof JiraRestError ? error.code : 'JIRA_READ_FAILED';
    switch (code) {
      case 'PROJECT_OUT_OF_SCOPE':
      case 'ISSUE_OUT_OF_SCOPE': return 'OUT_OF_SCOPE';
      case 'IDENTITY_MISMATCH': return 'IDENTITY_MISMATCH';
      case 'HTTP_FAILURE': return 'ISSUE_UNAVAILABLE';
      case 'PROJECT_ACCESS_DENIED': return 'PROJECT_ACCESS_DENIED';
      case 'INVALID_WORKLOG_ID': return 'INVALID_WORKLOG_ID';
      case 'INCOMPLETE_PAGINATION':
      case 'PAGE_BUDGET': return 'JIRA_PAGINATION_INCOMPLETE';
      case 'ROW_BUDGET':
      case 'BYTE_BUDGET': return 'JIRA_RESPONSE_TOO_LARGE';
      case 'TIME_BUDGET': return 'JIRA_TIMEOUT';
      case 'REDIRECT_BLOCKED': return 'JIRA_REDIRECTED';
      case 'TRANSPORT_FAILURE':
      case 'REST_FAILURE': return 'JIRA_UNREACHABLE';
      case 'INVALID_RESPONSE': return 'JIRA_UNEXPECTED_RESPONSE';
      default: return 'JIRA_UNAVAILABLE';
    }
  };

  // ── Read-only query ────────────────────────────────────────────────────────
  async function queryIssue(input) {
    if (!isObject(input) || !issueOK(input.issue) || !Object.keys(input).every((key) => ['issue', 'from', 'to'].includes(key)) ||
        (input.from !== undefined && !validDay(input.from)) || (input.to !== undefined && !validDay(input.to)) ||
        (input.from !== undefined && input.to !== undefined && input.from > input.to)) throw new WorklogError('INVALID_REQUEST');
    const config = await loadConfig();
    const project = input.issue.split('-')[0];
    const account = config.accounts.find((a) => a.enabled && a.projects.includes(project));
    if (!account) throw new WorklogError('NO_ACCOUNT_FOR_PROJECT');
    const token = await tokenFor(account);
    if (token === null) throw new WorklogError('TOKEN_MISSING');
    let connection;
    try { connection = await connect({ instance: config.instance, account, token }); }
    catch (error) { throw error instanceof WorklogError ? error : new WorklogError('UNREACHABLE'); }
    const reader = createJiraRest({ baseUrl: config.instance, authorization: connection.authorization, transport,
      projects: account.projects, expectedUserKey: connection.userKey });
    try {
      const target = await reader.issue(input.issue);
      const logs = await reader.listWorklogs(input.issue);
      return { issue: { key: target.key, id: target.id, project: target.projectKey, type: target.issueType,
          assigneeKey: target.assigneeKey, summary: target.summary ?? null, status: target.status ?? null,
          resolution: target.resolution ?? null },
        worklogs: logs.rows.filter((row) => {
          const day = dayOfStarted(row.started);
          return (input.from === undefined || day >= input.from) && (input.to === undefined || day <= input.to);
        }),
        complete: logs.complete === true,
        ...(input.from !== undefined || input.to !== undefined
          ? { filter: { from: input.from ?? null, to: input.to ?? null } } : {}) };
    } catch (error) { throw new WorklogError(mapReadError(error)); }
  }

  // ── Preview: validate, preflight and freeze a ledger ───────────────────────
  function parseRow(raw, n) {
    if (!isObject(raw) || typeof raw.op !== 'string') throw new WorklogError('INVALID_REQUEST', { row: n });
    const common = ['op', 'uf', 'issue'];
    if (raw.op === 'add') {
      const required = [...common, 'day', 'seconds', 'comment'];
      const allowed = [...required, 'startTime', 'start_time', 'fromRange'];
      if (!required.every((k) => Object.hasOwn(raw, k)) || !Object.keys(raw).every((k) => allowed.includes(k))) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.uf !== 'string' || !UF_OK.test(raw.uf)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!issueOK(raw.issue)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!validDay(raw.day)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!secondsOK(raw.seconds)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!commentOK(raw.comment)) throw new WorklogError('INVALID_REQUEST', { row: n });
      const clock = raw.startTime ?? raw.start_time;
      const explicitStart = clock !== undefined;
      if (explicitStart && !validClock(clock)) throw new WorklogError('INVALID_REQUEST', { row: n });
      const startTime = explicitStart ? clock : defaultClock({ uf: raw.uf, issue: raw.issue, day: raw.day, seconds: raw.seconds });
      return { n, op: 'add', uf: raw.uf, issue: raw.issue, day: raw.day, startTime, started: startedOf(raw.day, startTime),
        seconds: raw.seconds, comment: raw.comment, explicitStart, ...(raw.fromRange ? { fromRange: true } : {}) };
    }
    if (raw.op === 'delete') {
      if (!exactKeys(raw, [...common, 'worklogId'])) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.uf !== 'string' || !UF_OK.test(raw.uf)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!issueOK(raw.issue)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.worklogId !== 'string' || !WORKLOG_ID.test(raw.worklogId)) throw new WorklogError('INVALID_REQUEST', { row: n });
      return { n, op: 'delete', uf: raw.uf, issue: raw.issue, worklogId: raw.worklogId };
    }
    if (raw.op === 'adjust') {
      if (!exactKeys(raw, [...common, 'worklogId', 'seconds'])) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.uf !== 'string' || !UF_OK.test(raw.uf)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!issueOK(raw.issue)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.worklogId !== 'string' || !WORKLOG_ID.test(raw.worklogId)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!secondsOK(raw.seconds)) throw new WorklogError('INVALID_REQUEST', { row: n });
      return { n, op: 'adjust', uf: raw.uf, issue: raw.issue, worklogId: raw.worklogId, seconds: raw.seconds };
    }
    throw new WorklogError('INVALID_REQUEST', { row: n });
  }

  function monthSpan(days) {
    const sorted = [...days].sort();
    const first = sorted[0], last = sorted[sorted.length - 1];
    const since = first.slice(0, 8) + '01';
    const until = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0)).toISOString().slice(0, 10);
    return { since, until };
  }
  // No project clause: the 8h/duplicate check covers every project the token can see.
  function globalJql(userKey, since, until) {
    if (!TIME_OK.test(userKey)) throw new WorklogError('GLOBAL_CHECK_INCOMPLETE', { reason: 'INVALID_AUTHOR_KEY' });
    return `worklogAuthor = "${userKey}" AND worklogDate >= "${since}" AND worklogDate <= "${until}"`;
  }
  // Collect all of the author's worklogs across every visible project for the
  // touched months, through the read-only aggregate path. Rows carry no summary or
  // comment. Completeness is mandatory: any failure or budget stop fails closed.
  async function collectGlobal(rest, userKey, since, until) {
    let result;
    try {
      result = await rest.searchWorklogAggregate(globalJql(userKey, since, until), { maxResults: 50, maxTotal: 2000 });
    } catch { throw new WorklogError('GLOBAL_CHECK_INCOMPLETE', { reason: 'AGGREGATE_INCOMPLETE' }); }
    const rows = [];
    for (const entry of result.worklogs) {
      if (entry.authorKey !== userKey && entry.authorKey.toLowerCase() !== userKey.toLowerCase()) continue;
      const day = dayOfStarted(entry.started);
      if (day < since || day > until) continue;
      rows.push({ issue: entry.issueKey, seconds: entry.seconds, comment: '', day, startTime: clockOfStarted(entry.started) });
    }
    return rows;
  }
  // Issue keys whose worklogs are already loaded in full (any account); their rows
  // already reach the day map by real id.
  const loadedIssueKeys = (issues) => new Set([...issues.keys()].map((k) => k.slice(k.indexOf('|') + 1)));
  // Merge global rows into the author's day maps. Rows of fully loaded target issues are
  // skipped to avoid double counting; the rest get synthetic ids. Duplicate signatures
  // include the issue key, so those rows only count toward the daily limit.
  function mergeGlobal(dayMapOf, rows, loaded, withClock) {
    let n = 0;
    for (const row of rows) {
      if (loaded.has(row.issue)) continue;
      const id = `g:${row.issue}:${n++}`;
      dayMapOf(row.day).set(id, { id, issue: row.issue, seconds: row.seconds, comment: row.comment,
        ...(withClock ? { startTime: row.startTime } : {}) });
    }
  }
  function ownershipCheck(profiles, row, target, userKey) {
    if (row.op !== 'add' || !profiles.configured) return null;
    const project = row.issue.split('-')[0];
    if (profiles.ownershipMode(project) !== 'enforce') return null;
    const roles = profiles.ownershipRoles(project);
    const role = roles[row.uf] ?? roles[row.uf.toLowerCase()] ?? roles[row.uf.toUpperCase()] ?? null;
    if (role === 'BA' || role === 'DA') {
      if (target.issueType.name.toLowerCase() !== 'epic') return 'OWNERSHIP_RULE';
      const allow = profiles.epicAllowlist(project)[row.uf] ?? profiles.epicAllowlist(project)[row.uf.toLowerCase()] ?? null;
      if (Array.isArray(allow) && allow.length && !allow.includes(row.issue)) return 'OWNERSHIP_RULE';
      return null;
    }
    if (!target.issueType.subtask || (target.assigneeKey ?? '') !== userKey) return 'OWNERSHIP_RULE';
    return null;
  }

  async function previewBatch(input) {
    if (!isObject(input) || !Object.hasOwn(input, 'rows') || !Object.keys(input).every((k) => ['rows', 'allowWeekdayFallback'].includes(k)) ||
        (input.allowWeekdayFallback !== undefined && typeof input.allowWeekdayFallback !== 'boolean')) throw new WorklogError('INVALID_REQUEST');
    if (!Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > MAX_ROWS) throw new WorklogError('INVALID_REQUEST');
    const config = await loadConfig();
    const profiles = await loadProfilesSafe();
    const accounts = new Map(config.accounts.map((a) => [a.uf, a]));
    const errors = [];
    const fail = (n, reason) => errors.push({ row: n, reason });

    // Range rows expand against the bundled PRC calendar before any Jira call.
    const hasRange = input.rows.some((row) => isObject(row) && typeof row.op === 'string' && row.op === 'add' &&
      (row.start !== undefined || row.end !== undefined));
    let rows = input.rows;
    let skipped = [];
    if (hasRange) {
      const calendar = await loadCalendarSafe();
      const allowWeekdayFallback = input.allowWeekdayFallback === true;
      let expanded;
      try {
        expanded = expandAdds(input.rows, (day) => calendar.isWorkday(day, { allowWeekdayFallback }));
      } catch (error) {
        if (error instanceof CalendarError) throw new WorklogError(error.code);
        throw new WorklogError('INVALID_REQUEST');
      }
      rows = expanded.rows;
      skipped = expanded.skipped;
      if (rows.length < 1 || rows.length > MAX_ROWS) throw new WorklogError('INVALID_REQUEST');
    }
    const parsed = rows.map((raw, i) => parseRow(raw, i + 1));
    for (const row of parsed) {
      if (row.op !== 'add' || row.explicitStart) continue;
      const project = row.issue.split('-')[0];
      row.startTime = clockInRange({ uf: row.uf, issue: row.issue, day: row.day, seconds: row.seconds, range: profiles.timeRange(project) });
      row.started = startedOf(row.day, row.startTime, profiles.timezone(project));
    }

    // 1. Account, enablement, scope and token checks happen before any Jira call.
    const usable = new Map();
    for (const row of parsed) {
      const account = accounts.get(row.uf);
      if (!account) { fail(row.n, 'ACCOUNT_NOT_FOUND'); continue; }
      if (!account.enabled) { fail(row.n, 'ACCOUNT_DISABLED'); continue; }
      const project = row.issue.split('-')[0];
      if (!account.projects.includes(project)) { fail(row.n, 'OUT_OF_SCOPE'); continue; }
      if (usable.has(row.uf)) continue;
      let token;
      try { token = await tokenFor(account); } catch { fail(row.n, 'SECRETS_UNAVAILABLE'); continue; }
      if (token === null) { fail(row.n, 'TOKEN_MISSING'); continue; }
      usable.set(row.uf, { account, token });
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors });

    // 2. Connect each used account once, then read the issues and worklogs the
    //    checks rely on. The reader is scoped to the account's own projects.
    const readers = new Map();
    for (const [uf, { account, token }] of usable) {
      try {
        const { authorization, userKey } = await connect({ instance: config.instance, account, token });
        readers.set(uf, { rest: createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey }), userKey, authorization });
      } catch (error) { errors.push({ row: Math.min(...parsed.filter((r) => r.uf === uf).map((r) => r.n)), reason: error instanceof WorklogError ? error.code : 'UNREACHABLE' }); }
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors });

    const issues = new Map();        // "uf|ISSUE" -> { target, logs }
    const oldWorklogs = new Map();   // "uf|ISSUE|id" -> before
    for (const row of parsed) {
      const { rest, userKey } = readers.get(row.uf);
      const key = row.uf + '|' + row.issue;
      if (!issues.has(key)) {
        try {
          const target = await rest.issue(row.issue);
          if (row.op === 'add' && target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) { fail(row.n, 'ASSIGNEE_MISMATCH'); continue; }
          const logs = await rest.listWorklogs(row.issue);
          issues.set(key, { target, logs: logs.rows });
        } catch (error) { fail(row.n, mapReadError(error)); continue; }
      } else {
        const { target } = issues.get(key);
        if (row.op === 'add' && target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) { fail(row.n, 'ASSIGNEE_MISMATCH'); continue; }
      }
      if (row.op === 'adjust' || row.op === 'delete') {
        const oldKey = key + '|' + row.worklogId;
        if (!oldWorklogs.has(oldKey)) {
          try {
            const before = await rest.getWorklog(row.issue, row.worklogId);
            oldWorklogs.set(oldKey, before);
          } catch (error) { fail(row.n, mapReadError(error)); continue; }
        }
        if (row.op === 'delete') {
          const before = oldWorklogs.get(oldKey);
          if (!before || before.issue !== row.issue) { fail(row.n, 'OLD_VALUE_CHANGED'); continue; }
        }
      }
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors });

    // 3. Duplicate, old-value and 8h checks. When the profile enables the
    //    global monthly check, visible worklogs cover every issue of the
    //    account's allowed projects for the touched months; otherwise only the
    //    batch's issues are reachable and a warning records that limit.
    const globalEnabled = profiles.globalMonthlyCheck();
    const visible = new Map(); // "<userKey>|<day>" -> Map(id -> entry)
    const dayMap = (userKey, day) => { const key = userKey + '|' + day; if (!visible.has(key)) visible.set(key, new Map()); return visible.get(key); };
    for (const { logs } of issues.values()) {
      for (const log of logs) {
        const day = dayOfStarted(log.started);
        const map = dayMap(log.authorKey, day);
        if (!map.has(log.id)) map.set(log.id, { id: log.id, issue: log.issue, seconds: log.seconds, comment: log.comment, startTime: clockOfStarted(log.started) });
      }
    }
    if (globalEnabled) {
      const daysByAuthor = new Map(); // authorKey -> { uf, days }
      for (const row of parsed) {
        if (row.op === 'delete') continue;
        const before = row.op === 'adjust' ? oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.worklogId) : null;
        const authorKey = row.op === 'add' ? readers.get(row.uf).userKey : before.authorKey;
        const day = row.op === 'add' ? row.day : dayOfStarted(before.started);
        if (!daysByAuthor.has(authorKey)) daysByAuthor.set(authorKey, { uf: row.uf, days: new Set() });
        daysByAuthor.get(authorKey).days.add(day);
      }
      for (const [authorKey, { uf, days }] of daysByAuthor) {
        const { account } = usable.get(uf);
        const { userKey, authorization } = readers.get(uf);
        const { since, until } = monthSpan(days);
        const globalReader = createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects,
          expectedUserKey: userKey, limits: { maxRows: 2000, maxPages: 40, maxTotalBytes: 8 * 1024 * 1024 } });
        let global;
        try { global = await collectGlobal(globalReader, authorKey, since, until); }
        catch {
          const first = parsed.find((r) => r.uf === uf);
          throw new WorklogError('PREFLIGHT_FAILED', { rows: [{ row: first?.n ?? 1, reason: 'GLOBAL_CHECK_INCOMPLETE' }] });
        }
        mergeGlobal((day) => dayMap(authorKey, day), global, loadedIssueKeys(issues), true);
      }
    }
    const frozen = [];
    for (const row of parsed) {
      const { userKey } = readers.get(row.uf);
      const { target } = issues.get(row.uf + '|' + row.issue);
      if (row.op === 'add') {
        const ownership = ownershipCheck(profiles, row, target, userKey);
        if (ownership) { fail(row.n, ownership); continue; }
        const map = dayMap(userKey, row.day);
        const after = { issue: row.issue, seconds: row.seconds, comment: row.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) { fail(row.n, 'DUPLICATE_WORKLOG'); continue; }
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) { fail(row.n, 'DAILY_LIMIT_EXCEEDED'); continue; }
        map.set('row-' + row.n, { id: 'row-' + row.n, ...after, startTime: row.startTime });
        frozen.push({ n: row.n, op: 'add', uf: row.uf, issue: row.issue, issueId: target.id, day: row.day, startTime: row.startTime,
          started: row.started, seconds: row.seconds, comment: row.comment });
      } else if (row.op === 'adjust') {
        const before = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.worklogId);
        if (before.seconds === row.seconds) { fail(row.n, 'SAME_DURATION'); continue; }
        const day = dayOfStarted(before.started);
        const map = dayMap(before.authorKey, day);
        const existing = map.get(before.id);
        if (!existing || existing.issue !== before.issue || existing.seconds !== before.seconds || existing.comment !== before.comment) {
          fail(row.n, 'OLD_VALUE_CHANGED'); continue;
        }
        map.delete(before.id);
        const after = { issue: row.issue, seconds: row.seconds, comment: before.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) { fail(row.n, 'DUPLICATE_WORKLOG'); continue; }
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) { fail(row.n, 'DAILY_LIMIT_EXCEEDED'); continue; }
        map.set(before.id, { id: before.id, ...after, startTime: clockOfStarted(before.started) });
        frozen.push({ n: row.n, op: 'adjust', uf: row.uf, issue: row.issue, issueId: target.id, worklogId: row.worklogId,
          before, day, startTime: clockOfStarted(before.started), seconds: row.seconds });
      } else {
        const before = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.worklogId);
        frozen.push({ n: row.n, op: 'delete', uf: row.uf, issue: row.issue, issueId: target.id, worklogId: row.worklogId,
          before, day: dayOfStarted(before.started), startTime: clockOfStarted(before.started) });
      }
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors.sort((a, b) => a.row - b.row) });

    const id = randomUUID();
    const createdAt = now();
    const expiresAt = createdAt + ttlMs;
    const digest = digestOf({ id, instance: config.instance, configDigest: config.digest, expiresAt,
      rows: frozen.map(frozenShape) });
    const batch = { id, digest, kind: 'worklog', instance: config.instance, configDigest: config.digest, zone: ZONE, createdAt, expiresAt,
      warnings: globalEnabled ? ['OWNERSHIP_SUBTASK_ASSIGNEE'] : ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE'],
      ...(skipped.length ? { skipped } : {}),
      rows: frozen.map((r) => ({ ...r, state: 'pending' })) };
    insertBatch(batch, 'preview');
    return publicBatch(batch, 'preview', null);
  }

  // ── Restore: rebuild an approved delete as a new add in a fresh ledger ─────
  async function previewRestore(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new WorklogError('INVALID_REQUEST');
    const { batch: source } = loadBatch(input.batchId);
    if ((source.kind ?? 'worklog') !== 'worklog') throw new WorklogError('INVALID_REQUEST');
    const candidates = source.rows.filter((r) => r.op === 'delete' && (r.state === 'verified' || r.deleted === true));
    if (!candidates.length) throw new WorklogError('RESTORE_EMPTY');
    const profiles = await loadProfilesSafe();
    const config = await loadConfig();
    if (source.instance && source.instance !== config.instance) throw new WorklogError('CONFIG_CHANGED');
    const accounts = new Map(config.accounts.map((a) => [a.uf, a]));
    const readers = new Map();
    const present = new Map();
    const rows = [], skipped = [];
    const connectAccount = async (account) => {
      let entry = readers.get(account.uf);
      if (entry) return entry;
      const token = await tokenFor(account);
      if (token === null) throw new WorklogError('TOKEN_MISSING');
      const { authorization, userKey } = await connect({ instance: config.instance, account, token });
      entry = { reader: createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey }), userKey };
      readers.set(account.uf, entry);
      return entry;
    };
    for (const r of candidates) {
      const project = r.issue.split('-')[0];
      const authorKey = String(r.before.authorKey ?? '');
      // Restore preserves the original author: re-add under an enabled account
      // whose Jira user key matches the deleted worklog's author.
      const candidatesAccounts = [accounts.get(r.uf), ...config.accounts.filter((a) => a.enabled && a.projects.includes(project))].filter(Boolean);
      const seen = new Set();
      let account = null, entry = null;
      for (const cand of candidatesAccounts) {
        if (seen.has(cand.uf)) continue;
        seen.add(cand.uf);
        if (!cand.enabled || !cand.projects.includes(project)) continue;
        let candEntry;
        try { candEntry = await connectAccount(cand); }
        catch { continue; }
        if (candEntry.userKey.toLowerCase() === authorKey.toLowerCase()) { account = cand; entry = candEntry; break; }
      }
      if (!entry) { skipped.push({ issue: r.issue, worklogId: r.worklogId, reason: 'RESTORE_AUTHOR_ACCOUNT_UNAVAILABLE' }); continue; }
      const issueKey = r.issue;
      if (!present.has(issueKey)) {
        try {
          const logs = await entry.reader.listWorklogs(issueKey);
          present.set(issueKey, logs.rows);
        } catch (error) {
          present.set(issueKey, null);
          skipped.push({ issue: r.issue, worklogId: r.worklogId, reason: mapReadError(error) });
          continue;
        }
      }
      const existing = present.get(issueKey);
      if (!existing) {
        skipped.push({ issue: r.issue, worklogId: r.worklogId, reason: 'ISSUE_UNAVAILABLE' });
        continue;
      }
      const same = existing.some((w) => w.id === r.worklogId ||
        (w.authorKey === entry.userKey && w.started === r.before.started && w.seconds === r.before.seconds && w.comment === r.before.comment));
      if (same) {
        skipped.push({ issue: r.issue, worklogId: r.worklogId, reason: 'ALREADY_PRESENT' });
        continue;
      }
      rows.push({ n: rows.length + 1, op: 'add', uf: account.uf, issue: r.issue, issueId: r.issueId, day: r.day,
        startTime: r.startTime, started: r.before.started, seconds: r.before.seconds, comment: r.before.comment,
        restore: true, restoredFrom: source.id, restoredWorklogId: r.worklogId });
    }
    if (!rows.length) throw new WorklogError('RESTORE_EMPTY', { skipped });
    if (rows.length > MAX_ROWS) throw new WorklogError('INVALID_REQUEST');
    const id = randomUUID();
    const createdAt = now();
    const expiresAt = createdAt + ttlMs;
    const digest = digestOf({ id, instance: config.instance, configDigest: config.digest, expiresAt, rows: rows.map(frozenShape) });
    const batch = { id, digest, kind: 'worklog', instance: config.instance, configDigest: config.digest, zone: ZONE, createdAt, expiresAt,
      warnings: profiles.globalMonthlyCheck() ? ['RESTORE_REPLAY'] : ['RESTORE_REPLAY', 'DAILY_TOTAL_SCOPE_LIMITED'],
      restoredFrom: source.id, ...(skipped.length ? { skipped } : {}),
      rows: rows.map((r) => ({ ...r, state: 'pending' })) };
    insertBatch(batch, 'preview');
    return publicBatch(batch, 'preview', null);
  }

  function publicBatch(batch, status, outcome, updatedAt) {
    return { synthetic: false, batchId: batch.id, digest: batch.digest, kind: batch.kind ?? 'worklog', status,
      ...(outcome ? { outcome } : {}), instance: batch.instance, zone: batch.zone,
      createdAt: batch.createdAt, expiresAt: batch.expiresAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(batch.skipped?.length ? { skipped: batch.skipped } : {}),
      warnings: [...(batch.warnings ?? [])], rows: batch.rows.map(publicRow) };
  }
  function loadBatch(id) {
    const record = readRow(id);
    if (!record) throw new WorklogError('BATCH_NOT_FOUND');
    return { record, batch: JSON.parse(record.data) };
  }
  function frozenDigest(batch) {
    return digestOf({ id: batch.id, instance: batch.instance, configDigest: batch.configDigest, expiresAt: batch.expiresAt,
      rows: batch.rows.map(frozenShape) });
  }

  // The approval text is display-only: it is built from the frozen batch plus one boolean
  // and is not an input of frozenDigest, so the scope line cannot disturb digest checks.
  // It never carries issue summaries or comments (and the batch holds no external ones).
  function approvalText(batch, { globalAll = false } = {}) {
    const counts = { add: 0, adjust: 0, delete: 0, clone: 0, acc: 0, transition: 0 };
    for (const r of batch.rows) counts[r.op] = (counts[r.op] ?? 0) + 1;
    const ufs = [...new Set(batch.rows.map((r) => r.uf))].join('、');
    const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([op, n]) => `${op} ${n}`);
    const label = { add: '新增', adjust: '调整', delete: '删除', clone: '克隆', acc: '验收', transition: '流转' };
    const zhParts = Object.entries(counts).filter(([, n]) => n > 0).map(([op, n]) => `${label[op] ?? op} ${n}`);
    const head = `Jira 台账 ${batch.id.slice(0, 8)}：${batch.rows.length} 行（${zhParts.join('，')}），账号 ${ufs}，摘要 ${batch.digest.slice(0, 12)}`;
    const until = new Date(batch.expiresAt).toISOString();
    const first = batch.rows[0];
    const lastRow = batch.rows[batch.rows.length - 1];
    const range = `${first.n}:${first.op}:${first.issue}${batch.rows.length > 1 ? ` … ${lastRow.n}:${lastRow.op}:${lastRow.issue}` : ''}`;
    const touched = batch.rows.filter((r) => (r.op === 'delete' || r.op === 'adjust') && r.before);
    const authors = [...new Set(touched.map((r) => r.before.authorKey))];
    const authorNote = authors.length ? `；目标工时作者 ${authors.join('、')}` : '';
    const authorEn = authors.length ? `; target worklog author(s) ${authors.join(', ')}` : '';
    const scopeZh = globalAll ? '；8 小时与重复校验范围：当前令牌可见的全部项目' : '';
    const scopeEn = globalAll ? '; 8-hour and duplicate check scope: all projects visible to the current token' : '';
    const zh = `${head}${scopeZh}；首末行 ${range}${authorNote}。批准后仅提交此版本，${until} 前有效。`;
    const en = `Approve Jira ledger ${batch.id.slice(0, 8)}: ${batch.rows.length} row(s) (${parts.join(', ')}) for ${ufs}, digest ${batch.digest.slice(0, 12)} (${range})${authorEn}${scopeEn}. Only this frozen version is written, until ${until}.`;
    return {
      reason: zh,
      displayReason: {
        en,
        zh,
        'zh-cn': zh,
      },
    };
  }

  // ── Commit: human confirmation, then row-by-row write + readback ───────────
  async function commitBatch(input, { userQuestions, approval, exec, toolName = 'jira_commit' } = {}) {
    if (!exactKeys(input, ['batchId', 'digest']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId) ||
        typeof input.digest !== 'string' || !DIGEST.test(input.digest)) throw new WorklogError('INVALID_REQUEST');
    const { record, batch } = loadBatch(input.batchId);
    if ((batch.kind ?? 'worklog') !== 'worklog') throw new WorklogError('INVALID_REQUEST');
    if (record.digest !== input.digest) throw new WorklogError('DIGEST_MISMATCH');
    if (record.status !== 'preview') throw new WorklogError('BATCH_NOT_PENDING');
    if (now() > batch.expiresAt) { writeBatch(batch, 'expired', 'expired'); throw new WorklogError('BATCH_EXPIRED'); }
    const config = await loadConfig();
    if (config.digest !== batch.configDigest) { writeBatch(batch, 'stale', 'config-changed'); throw new WorklogError('CONFIG_CHANGED'); }
    if (frozenDigest(batch) !== record.digest) throw new WorklogError('BATCH_CORRUPT');
    // Read before claiming so an unreadable profile leaves the batch in 'preview'.
    const globalAll = (await loadProfilesSafe()).globalMonthlyCheck();
    if (!claim(batch.id, 'preview', 'approving')) throw new WorklogError('BATCH_NOT_PENDING');

    active.add(batch.id);
    let release = null;
    try {
      const request = approvalText(batch, { globalAll });
      const outcome = await requestHumanConfirmation({
        batch,
        userQuestions,
        approval,
        exec,
        toolName,
        fallbackRequest: request,
        globalAll,
      });
      if (outcome !== 'allowed-once') {
        batch.approval = { outcome, at: now() };
        const status = outcome === 'rejected' ? 'rejected' : outcome === 'cancelled' ? 'cancelled' : 'unavailable';
        writeBatch(batch, status, outcome);
        return publicBatch(batch, status, outcome, now());
      }
      if (!claim(batch.id, 'approving', 'executing')) throw new WorklogError('BATCH_NOT_PENDING');
      batch.approval = { outcome, at: now() };
      // Waiting for a human can outlast the ledger window; refuse before any write.
      if (now() > batch.expiresAt) { writeBatch(batch, 'expired', 'expired'); throw new WorklogError('BATCH_EXPIRED'); }
      // One writer per account: a concurrent batch must not interleave recheck and writes.
      const accounts = [...new Set(batch.rows.filter((r) => r.state === 'pending').map((r) => r.uf))];
      release = acquireLocks(accounts, batch.id);
      if (!release) {
        batch.approval = { outcome: 'busy', at: now() };
        writeBatch(batch, 'preview', 'busy');
        throw new WorklogError('BATCH_BUSY');
      }
      return await executeBatch(batch);
    } finally {
      active.delete(batch.id);
      release?.();
    }
  }

  async function executeBatch(batch) {
    const connection = new Map();
    const tokens = new Map();
    let paused = null;
    const persist = (status, outcome) => { getDb().prepare('UPDATE batches SET data=?, status=?, outcome=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(batch), status, outcome ?? null, now(), batch.id); };
    persist('executing', 'allowed-once');

    // Re-read what preview validated. A frozen ledger can wait for approval, and
    // other people can add worklogs meanwhile. Re-apply every frozen row to the
    // current Jira state before the first write so stale 8h, ownership, duplicate
    // and old-value verdicts cannot slip through.
    const refreshed = await recheckPending(batch, connection);
    if (refreshed) {
      const row = batch.rows[refreshed.index];
      row.state = 'failed';
      row.reason = refreshed.reason;
      for (const rest of batch.rows) if (rest.state === 'pending') { rest.state = 'not_executed'; rest.reason = 'BATCH_PAUSED'; }
      persist('paused', 'ROW_FAILED');
      return publicBatch(batch, 'paused', 'ROW_FAILED', now());
    }

    for (const row of batch.rows) {
      if (row.state !== 'pending') continue;
      const pause = (reason) => {
        row.reason = row.reason ?? reason;
        for (const rest of batch.rows) if (rest.state === 'pending') { rest.state = 'not_executed'; rest.reason = 'BATCH_PAUSED'; }
        paused = outcomeOf(row.state);
      };
      let config;
      try { config = await loadConfig(); }
      catch { row.state = 'failed'; row.reason = 'CONFIG_UNREADABLE'; pause('CONFIG_UNREADABLE'); break; }
      if (config.digest !== batch.configDigest) { row.state = 'failed'; row.reason = 'CONFIG_CHANGED'; pause('CONFIG_CHANGED'); break; }
      const account = config.accounts.find((a) => a.uf === row.uf);
      if (!account || !account.enabled) { row.state = 'failed'; row.reason = 'ACCOUNT_DISABLED_OR_REMOVED'; pause('ACCOUNT_DISABLED_OR_REMOVED'); break; }
      let token = tokens.get(row.uf);
      if (token === undefined) {
        try { token = await tokenFor(account); } catch { row.state = 'failed'; row.reason = 'SECRETS_UNAVAILABLE'; pause('SECRETS_UNAVAILABLE'); break; }
        tokens.set(row.uf, token);
      }
      if (token === null) { row.state = 'failed'; row.reason = 'TOKEN_MISSING'; pause('TOKEN_MISSING'); break; }
      let connectionForUf = connection.get(row.uf);
      if (!connectionForUf) {
        try {
          const { authorization, userKey } = await connect({ instance: batch.instance, account, token });
          connectionForUf = { authorization, account, userKey };
          connection.set(row.uf, connectionForUf);
        } catch (error) {
          row.state = 'failed'; row.reason = error instanceof WorklogError ? error.code : 'UNREACHABLE';
          pause(row.reason); break;
        }
      }
      const ticket = randomUUID();
      let approved = false;
      const authorizeWrite = async (action, given) => {
        if (given !== ticket || row.state !== 'dispatching' || approved) return false;
        if (action.baseUrl !== batch.instance || action.userKey !== connectionForUf.userKey || action.estimate !== 'leave' ||
            action.issue !== row.issue || action.issueId !== row.issueId) return false;
        const ok = row.op === 'add'
          ? action.op === 'add' && action.started === row.started && action.seconds === row.seconds && action.comment === row.comment &&
            action.restore === (row.restore === true)
          : row.op === 'adjust'
            ? action.op === 'adjust' && action.id === row.worklogId && action.seconds === row.seconds && beforeEqual(action.before, row.before)
            : action.op === 'delete' && action.id === row.worklogId && beforeEqual(action.before, row.before);
        if (!ok) return false;
        approved = true;
        return true;
      };
      const writer = createJiraWorklogWriter({ baseUrl: batch.instance, authorization: connectionForUf.authorization,
        transport, projects: account.projects, expectedUserKey: connectionForUf.userKey, authorizeWrite });

      // Last pre-write checks: same-issue duplicates for adds (restores are
      // re-creations of a verified snapshot and skip this rule), and the frozen
      // old value for adjusts and deletes. The writer repeats identity/target/
      // old-value reads and asks authorizeWrite with the exact action it sends.
      if (row.op === 'add' && !row.restore) {
        try {
          const logs = await writer.listWorklogs(row.issue);
          const duplicate = logs.rows.some((w) => w.authorKey === connectionForUf.userKey && dayOfStarted(w.started) === row.day &&
            signatures({ issue: row.issue, seconds: w.seconds, comment: w.comment }) ===
            signatures({ issue: row.issue, seconds: row.seconds, comment: row.comment }));
          if (duplicate) { row.state = 'failed'; row.reason = 'DUPLICATE_WORKLOG'; pause('DUPLICATE_WORKLOG'); break; }
        } catch (error) {
          row.state = 'failed'; row.reason = mapReadError(error); pause(row.reason); break;
        }
      } else if (row.op === 'adjust') {
        try {
          const current = await writer.getWorklog(row.issue, row.worklogId);
          if (!beforeEqual(current, row.before)) { row.state = 'failed'; row.reason = 'OLD_VALUE_CHANGED'; pause('OLD_VALUE_CHANGED'); break; }
        } catch (error) {
          row.state = 'failed'; row.reason = mapReadError(error); pause(row.reason); break;
        }
      } else if (row.op === 'delete') {
        try {
          const current = await writer.getWorklog(row.issue, row.worklogId);
          if (!beforeEqual(current, row.before)) { row.state = 'failed'; row.reason = 'OLD_VALUE_CHANGED'; pause('OLD_VALUE_CHANGED'); break; }
        } catch (error) {
          row.state = 'failed';
          row.reason = error?.code === 'HTTP_FAILURE' && error?.status === 404 ? 'OLD_VALUE_CHANGED' : mapReadError(error);
          pause(row.reason); break;
        }
      }

      // Durable dispatch intent before the network write can leave the process.
      row.state = 'dispatching';
      row.ticket = ticket;
      row.dispatchedAt = now();
      persist('executing', 'allowed-once');

      let created;
      try {
        created = row.op === 'add'
          ? await writer.createWorklog({ issue: row.issue, started: row.started, seconds: row.seconds, comment: row.comment,
              allowEmptyComment: row.restore === true }, ticket)
          : row.op === 'adjust'
            ? await writer.adjustWorklog({ issue: row.issue, id: row.worklogId, seconds: row.seconds }, ticket)
            : await writer.deleteWorklog({ issue: row.issue, id: row.worklogId }, ticket);
      } catch (error) {
        const code = error instanceof JiraRestError ? error.code : 'WRITE_FAILED';
        if (code === 'WRITE_OUTCOME_UNKNOWN') { row.state = 'unknown'; row.reason = code; pause(code); break; }
        row.state = 'failed';
        row.reason = code === 'INVALID_OLD_VALUE' ? 'OLD_VALUE_CHANGED'
          : code === 'WRITE_NOT_AUTHORIZED' ? 'WRITE_NOT_AUTHORIZED' : code;
        pause(row.reason); break;
      }
      if (row.op === 'delete') {
        // Independent readback for a delete is positive evidence of absence.
        try {
          await writer.getWorklog(row.issue, row.worklogId);
          row.state = 'unknown'; row.reason = 'READBACK_MISMATCH'; pause('READBACK_MISMATCH'); break;
        } catch (error) {
          if (error?.code === 'HTTP_FAILURE' && error?.status === 404) {
            row.state = 'verified'; row.deleted = true; row.verifiedAt = now(); delete row.ticket;
            persist('executing', 'allowed-once');
            continue;
          }
          row.state = 'unknown'; row.reason = 'READBACK_FAILED'; pause('READBACK_FAILED'); break;
        }
      }
      row.createdId = created.id;
      // Independent readback: the response alone is not proof of stored state.
      try {
        const stored = await writer.getWorklog(row.issue, created.id);
        const matches = row.op === 'add'
          ? stored.authorKey === connectionForUf.userKey && stored.started === row.started && stored.seconds === row.seconds && stored.comment === row.comment
          : stored.authorKey === row.before.authorKey && stored.started === row.before.started && stored.comment === row.before.comment && stored.seconds === row.seconds;
        if (!matches) { row.state = 'unknown'; row.reason = 'READBACK_MISMATCH'; pause('READBACK_MISMATCH'); break; }
      } catch {
        row.state = 'unknown'; row.reason = 'READBACK_FAILED'; pause('READBACK_FAILED'); break;
      }
      row.state = 'verified';
      row.verifiedAt = now();
      delete row.ticket;
      persist('executing', 'allowed-once');
    }
    const allVerified = batch.rows.every((r) => r.state === 'verified');
    if (allVerified) { persist('completed', 'completed'); return publicBatch(batch, 'completed', 'completed', now()); }
    persist('paused', paused ?? 'paused');
    return publicBatch(batch, 'paused', paused ?? 'paused', now());
  }
  const outcomeOf = (state) => state === 'unknown' ? 'WRITE_OUTCOME_UNKNOWN' : state === 'failed' ? 'ROW_FAILED' : 'paused';

  // Fresh commit-time preflight over every pending frozen row. It mirrors the
  // preview rules against current Jira data and returns the first offending row
  // without writing anything.
  async function recheckPending(batch, connection) {
    const pending = [];
    for (const [index, row] of batch.rows.entries()) {
      if (row.state === 'pending') pending.push({ index, row });
    }
    if (!pending.length) return null;
    const first = pending[0].index;
    let config;
    try { config = await loadConfig(); }
    catch { return { index: first, reason: 'CONFIG_UNREADABLE' }; }
    if (config.digest !== batch.configDigest) return { index: first, reason: 'CONFIG_CHANGED' };
    const profiles = await loadProfilesSafe();

    const readers = new Map();
    const tokens = new Map();
    for (const { index, row } of pending) {
      if (readers.has(row.uf)) continue;
      const account = config.accounts.find((a) => a.uf === row.uf);
      if (!account || !account.enabled) return { index, reason: 'ACCOUNT_DISABLED_OR_REMOVED' };
      let token = tokens.get(row.uf);
      if (token === undefined) {
        try { token = await tokenFor(account); }
        catch { return { index, reason: 'SECRETS_UNAVAILABLE' }; }
        tokens.set(row.uf, token);
      }
      if (token === null) return { index, reason: 'TOKEN_MISSING' };
      try {
        const { authorization, userKey } = await connect({ instance: batch.instance, account, token });
        connection.set(row.uf, { authorization, account, userKey });
        readers.set(row.uf, createJiraRest({ baseUrl: batch.instance, authorization, transport,
          projects: account.projects, expectedUserKey: userKey }));
      } catch (error) {
        return { index, reason: error instanceof WorklogError ? error.code : 'UNREACHABLE' };
      }
    }

    const issues = new Map();
    const oldWorklogs = new Map();
    for (const { index, row } of pending) {
      const reader = readers.get(row.uf);
      const key = row.uf + '|' + row.issue;
      if (!issues.has(key)) {
        try {
          const target = await reader.issue(row.issue);
          if (target.id !== row.issueId) return { index, reason: 'ISSUE_CHANGED' };
          // Every op needs the current list: a delete row shares this cache with
          // add and adjust rows of the same issue, and their daily totals and
          // duplicate verdicts are meaningless without it.
          const logs = await reader.listWorklogs(row.issue);
          issues.set(key, { target, logs: logs.rows });
        } catch (error) { return { index, reason: mapReadError(error) }; }
      }
      if (row.op === 'adjust' || row.op === 'delete') {
        const oldKey = key + '|' + row.before.id;
        if (!oldWorklogs.has(oldKey)) {
          try { oldWorklogs.set(oldKey, await reader.getWorklog(row.issue, row.before.id)); }
          catch (error) {
            if (row.op === 'delete' && error?.code === 'HTTP_FAILURE' && error?.status === 404) return { index, reason: 'OLD_VALUE_CHANGED' };
            return { index, reason: mapReadError(error) };
          }
        }
      }
    }

    const visible = new Map();
    const dayMap = (userKey, day) => {
      const key = userKey + '|' + day;
      if (!visible.has(key)) visible.set(key, new Map());
      return visible.get(key);
    };
    for (const { logs } of issues.values()) {
      for (const log of logs) {
        const map = dayMap(log.authorKey, dayOfStarted(log.started));
        if (!map.has(log.id)) map.set(log.id, { id: log.id, issue: log.issue, seconds: log.seconds, comment: log.comment });
      }
    }
    if (profiles.globalMonthlyCheck()) {
      const daysByAuthor = new Map(); // authorKey -> { uf, days }
      for (const { row } of pending) {
        if (row.op === 'delete' || row.restore) continue;
        const authorKey = row.op === 'add' ? connection.get(row.uf).userKey : row.before.authorKey;
        const day = row.op === 'add' ? row.day : dayOfStarted(row.before.started);
        if (!daysByAuthor.has(authorKey)) daysByAuthor.set(authorKey, { uf: row.uf, days: new Set() });
        daysByAuthor.get(authorKey).days.add(day);
      }
      for (const [authorKey, { uf, days }] of daysByAuthor) {
        const { account, userKey, authorization } = connection.get(uf);
        const { since, until } = monthSpan(days);
        const globalReader = createJiraRest({ baseUrl: batch.instance, authorization, transport, projects: account.projects,
          expectedUserKey: userKey, limits: { maxRows: 2000, maxPages: 40, maxTotalBytes: 8 * 1024 * 1024 } });
        let global;
        try { global = await collectGlobal(globalReader, authorKey, since, until); }
        catch { return { index: pending.find((p) => p.row.uf === uf)?.index ?? first, reason: 'GLOBAL_CHECK_INCOMPLETE' }; }
        mergeGlobal((day) => dayMap(authorKey, day), global, loadedIssueKeys(issues), false);
      }
    }

    for (const { index, row } of pending) {
      const { target } = issues.get(row.uf + '|' + row.issue);
      const { userKey } = connection.get(row.uf);
      if (row.op === 'add' && !row.restore && target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) {
        return { index, reason: 'ASSIGNEE_MISMATCH' };
      }
      if (row.op === 'add') {
        if (row.restore) {
          const issueLogs = issues.get(row.uf + '|' + row.issue)?.logs ?? [];
          const alreadyExists = issueLogs.some((w) =>
            w.authorKey === userKey && maybeDate(w.started) === maybeDate(row.started) &&
            w.seconds === row.seconds && w.comment === row.comment);
          if (alreadyExists) return { index, reason: 'DUPLICATE_WORKLOG' };
          continue;
        }
        const ownership = ownershipCheck(profiles, row, target, userKey);
        if (ownership) return { index, reason: ownership };
        const map = dayMap(userKey, row.day);
        const after = { issue: row.issue, seconds: row.seconds, comment: row.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) return { index, reason: 'DUPLICATE_WORKLOG' };
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) return { index, reason: 'DAILY_LIMIT_EXCEEDED' };
        map.set('row-' + row.n, { id: 'row-' + row.n, ...after });
      } else if (row.op === 'adjust') {
        const current = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.before.id);
        if (!current) return { index, reason: 'OLD_VALUE_CHANGED' };
        if (!beforeEqual(current, row.before)) return { index, reason: 'OLD_VALUE_CHANGED' };
        const map = dayMap(row.before.authorKey, dayOfStarted(row.before.started));
        const existing = map.get(row.before.id);
        if (!existing || existing.issue !== row.before.issue || existing.seconds !== row.before.seconds || existing.comment !== row.before.comment) {
          return { index, reason: 'OLD_VALUE_CHANGED' };
        }
        map.delete(row.before.id);
        const after = { issue: row.issue, seconds: row.seconds, comment: row.before.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) return { index, reason: 'DUPLICATE_WORKLOG' };
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) return { index, reason: 'DAILY_LIMIT_EXCEEDED' };
        map.set(row.before.id, { id: row.before.id, ...after });
      } else {
        const current = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.before.id);
        if (!current) return { index, reason: 'OLD_VALUE_CHANGED' };
        if (!beforeEqual(current, row.before)) return { index, reason: 'OLD_VALUE_CHANGED' };
      }
    }
    return null;
  }

  // ── Receipt ─────────────────────────────────────────────────────────────────
  function receipt(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new WorklogError('INVALID_REQUEST');
    const { record, batch } = loadBatch(input.batchId);
    if ((batch.kind ?? 'worklog') !== 'worklog') {
      return { synthetic: false, batchId: batch.id, digest: batch.digest, kind: batch.kind, status: record.status,
        ...(record.outcome ? { outcome: record.outcome } : {}), createdAt: batch.createdAt, expiresAt: batch.expiresAt,
        updatedAt: record.updated_at, warnings: [...(batch.warnings ?? [])], rows: batch.rows };
    }
    const restorable = batch.rows.some((r) => r.op === 'delete' && (r.state === 'verified' || r.deleted === true));
    return { ...publicBatch(batch, record.status, record.outcome, record.updated_at),
      approval: batch.approval ?? null, ...(restorable ? { restorable: true } : {}) };
  }

  // ── Reconcile: reads only, never re-sends a write ───────────────────────────
  async function reconcileBatch(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new WorklogError('INVALID_REQUEST');
    if (active.has(input.batchId)) throw new WorklogError('BATCH_ACTIVE');
    const { record, batch } = loadBatch(input.batchId);
    if ((batch.kind ?? 'worklog') !== 'worklog') throw new WorklogError('INVALID_REQUEST');
    if (record.status === 'preview') throw new WorklogError('BATCH_NOT_RECONCILABLE');
    // A crash after the claim but before the outcome leaves `approving`; nothing
    // was dispatched in that window, so the ledger can never be executed again.
    if (record.status === 'approving') {
      for (const row of batch.rows) if (row.state === 'pending') { row.state = 'not_executed'; row.reason = 'APPROVAL_UNKNOWN'; }
      writeBatch(batch, 'unavailable', 'APPROVAL_UNKNOWN');
      return { ...publicBatch(batch, 'unavailable', 'APPROVAL_UNKNOWN', now()), approval: batch.approval ?? null };
    }
    // A stale `executing` claim means the process died mid-batch; rows that
    // never left `pending` were not dispatched and must not be retried.
    if (record.status === 'executing') {
      for (const row of batch.rows) if (row.state === 'pending') { row.state = 'not_executed'; row.reason = 'BATCH_PAUSED'; }
    }
    const eligible = batch.rows.filter((r) => r.state === 'dispatching' || r.state === 'unknown');
    if (!eligible.length) {
      if (record.status === 'executing') {
        const allVerified = batch.rows.every((r) => r.state === 'verified');
        writeBatch(batch, allVerified ? 'completed' : 'reconciled', allVerified ? 'reconciled-complete' : 'reconciled');
        return { ...publicBatch(batch, allVerified ? 'completed' : 'reconciled', allVerified ? 'reconciled-complete' : 'reconciled', now()), approval: batch.approval ?? null };
      }
      return receipt({ batchId: batch.id });
    }

    const config = await loadConfig().catch(() => null);
    const readers = new Map();
    for (const row of eligible) {
      const account = config?.accounts.find((a) => a.uf === row.uf && a.enabled);
      if (!config || config.instance !== batch.instance || !account) { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; continue; }
      let entry = readers.get(row.uf);
      if (!entry) {
        try {
          const token = await tokenFor(account);
          if (token === null) throw new WorklogError('TOKEN_MISSING');
          const { authorization, userKey } = await connect({ instance: batch.instance, account, token });
          entry = { reader: createJiraRest({ baseUrl: batch.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey }), userKey };
          readers.set(row.uf, entry);
        } catch { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; continue; }
      }
      const { reader, userKey } = entry;
      try {
        if (row.op === 'add') {
          const logs = await reader.listWorklogs(row.issue);
          const mine = logs.rows.filter((w) => w.authorKey === userKey && w.started === row.started && w.seconds === row.seconds && w.comment === row.comment);
          const matches = row.createdId ? mine.filter((w) => w.id === row.createdId) : mine;
          if (matches.length === 1) { row.state = 'verified'; row.createdId = matches[0].id; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket; }
          else if (row.createdId ? false : mine.length === 0) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
          else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else if (row.op === 'adjust') {
          const stored = await reader.getWorklog(row.issue, row.worklogId);
          if (stored.authorKey !== row.before.authorKey) { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
          else if (stored.seconds === row.seconds && stored.started === row.before.started && stored.comment === row.before.comment) {
            row.state = 'verified'; row.createdId = row.worklogId; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
          } else if (beforeEqual(stored, row.before)) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
          else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        } else {
          // Delete: absence is proof it was applied; presence with the frozen
          // old value proves it was not.
          try {
            const stored = await reader.getWorklog(row.issue, row.worklogId);
            if (beforeEqual(stored, row.before)) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
            else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
          } catch (error) {
            if (error?.code === 'HTTP_FAILURE' && error?.status === 404) {
              row.state = 'verified'; row.deleted = true; row.reason = 'RECONCILED_DELETED'; row.verifiedAt = now(); delete row.ticket;
            } else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; }
          }
        }
      } catch { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; }
    }
    const allVerified = batch.rows.every((r) => r.state === 'verified');
    const status = allVerified ? 'completed' : 'reconciled';
    writeBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled');
    return { ...publicBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled', now()), approval: batch.approval ?? null };
  }

  // ── Read-only worklog query, export and operations ────────────────────────
  const QUERY_KEYS = ['keys', 'epics', 'jql', 'project', 'status', 'extraJql', 'from', 'to', 'uf', 'by', 'full', 'export', 'author', 'unit', 'allowWeekdayFallback'];
  function csvCell(value) {
    let text = value === undefined || value === null ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }
  const toHours = (s) => Math.round(s / 36) / 100;
  const toDays = (s) => Math.round(s / 288) / 100;
  const flatComment = (c) => String(c ?? '').replace(/[\r\n]/g, ' ');
  const whoOf = (r) => r.authorName || r.authorDisplay || r.authorKey;
  const displayOf = (r) => r.authorDisplay || r.authorName || r.authorKey;

  function pivotRows(rows, colOf, unit) {
    const div = unit === 'd' ? 28800 : 3600;
    const round2 = (v) => Math.round(v / div * 100) / 100;
    const cols = [...new Set(rows.map(colOf))].sort();
    const agg = new Map();
    const disp = new Map();
    for (const r of rows) {
      const who = whoOf(r);
      disp.set(who, displayOf(r));
      if (!agg.has(who)) agg.set(who, new Map());
      const per = agg.get(who);
      const c = colOf(r);
      per.set(c, (per.get(c) ?? 0) + r.seconds);
    }
    const out = [];
    for (const [who, per] of agg) {
      const row = { author: who, display: disp.get(who) ?? who };
      let total = 0;
      for (const c of cols) { const v = per.get(c) ?? 0; total += v; row[c] = v ? round2(v) : 0; }
      row['合计'] = round2(total);
      out.push(row);
    }
    out.sort((a, b) => b['合计'] - a['合计']);
    if (out.length) {
      const tot = { author: '合计', display: '合计' };
      for (const c of cols) tot[c] = Math.round(out.reduce((s, r) => s + r[c], 0) * 100) / 100;
      tot['合计'] = Math.round(out.reduce((s, r) => s + r['合计'], 0) * 100) / 100;
      out.push(tot);
    }
    return { rows: out, cols };
  }
  function pivotColumns(pivot, unit) {
    const suffix = unit === 'd' ? '(d)' : '(h)';
    return [{ key: 'display', header: '人员', width: 26 },
      ...pivot.cols.map((k) => ({ key: k, header: `${k}${suffix}`, width: 15 })),
      { key: '合计', header: `合计${suffix}`, width: 15 }];
  }

  function xlsxSheets(rows, sources, input, unit) {
    const enriched = rows.map((r) => {
      const src = sources.get(r.issue);
      const f = src?.issue?.fields ?? {};
      return { date: r.day, time: r.start_time, month: r.day.slice(0, 7), epic_key: src?.epicKey ?? '',
        issue_key: r.issue, issue_type: f.issuetype?.name ?? '', author_display: displayOf(r),
        hours: toHours(r.seconds), days: toDays(r.seconds), summary: f.summary ?? '', comment: flatComment(r.comment),
        seconds: r.seconds, authorName: r.authorName, authorDisplay: r.authorDisplay, authorKey: r.authorKey };
    });
    const logged = new Map();
    for (const r of rows) logged.set(r.issue, (logged.get(r.issue) ?? 0) + r.seconds);
    const byIssue = [...sources.entries()].map(([key, src]) => {
      const f = src.issue?.fields ?? {};
      const secs = logged.get(key) ?? 0;
      return { epic_key: src.epicKey ?? '', relation: src.relation ?? '', issue_key: key,
        issue_type: f.issuetype?.name ?? '', summary: f.summary ?? '', status: f.status?.name ?? '',
        assignee: f.assignee?.displayName || '未分配', parent_key: f.parent?.key ?? '',
        original_estimate: f.timetracking?.originalEstimate || '-',
        logged_hours: toHours(secs), logged_days: toDays(secs), has_worklog: secs > 0 ? 'Y' : 'N' };
    }).sort((a, b) => (a.epic_key + '|' + (a.parent_key || '') + '|' + a.issue_key)
      .localeCompare(b.epic_key + '|' + (b.parent_key || '') + '|' + b.issue_key));
    const authorAgg = new Map();
    for (const r of rows) {
      const who = whoOf(r);
      if (!authorAgg.has(who)) authorAgg.set(who, { author: who, display: displayOf(r), seconds: 0, entries: 0, issues: new Set() });
      const a = authorAgg.get(who);
      a.seconds += r.seconds; a.entries += 1; a.issues.add(r.issue);
    }
    const byAuthor = [...authorAgg.values()].map((a) => ({ author: a.author, display: a.display,
      hours: toHours(a.seconds), days: toDays(a.seconds), entries: a.entries, issues: a.issues.size }))
      .sort((a, b) => b.hours - a.hours);
    const monthAgg = new Map();
    for (const r of enriched) {
      const m = r.month || '(无日期)';
      if (!monthAgg.has(m)) monthAgg.set(m, { month: m, seconds: 0, entries: 0, people: new Set(), issues: new Set() });
      const a = monthAgg.get(m);
      a.seconds += r.seconds; a.entries += 1; a.people.add(whoOf(r)); a.issues.add(r.issue_key);
    }
    const byMonth = [...monthAgg.values()].sort((a, b) => a.month.localeCompare(b.month))
      .map((a) => ({ month: a.month, hours: toHours(a.seconds), days: toDays(a.seconds),
        entries: a.entries, people: a.people.size, issues: a.issues.size }));
    if (byMonth.length) byMonth.push({ month: '合计',
      hours: Math.round(byMonth.reduce((s, r) => s + r.hours, 0) * 100) / 100,
      days: Math.round(byMonth.reduce((s, r) => s + r.days, 0) * 100) / 100,
      entries: byMonth.reduce((s, r) => s + r.entries, 0),
      people: new Set(rows.map(whoOf)).size, issues: new Set(rows.map((r) => r.issue)).size });
    const pivotEpic = pivotRows(rows, (r) => sources.get(r.issue)?.epicKey || '(未归属)', unit);
    const pivotMonth = pivotRows(enriched, (r) => r.month || '(无日期)', unit);
    const totalSeconds = rows.reduce((s, r) => s + r.seconds, 0);
    const scopeParts = [];
    if (input.keys) scopeParts.push(`keys=${input.keys}`);
    if (input.epics) scopeParts.push(`epics=${input.epics}`);
    if (input.jql) scopeParts.push(`jql=${input.jql}`);
    if (input.project) scopeParts.push(`project=${input.project}${input.status ? ` status=${input.status}` : ''}`);
    if (input.extraJql) scopeParts.push(`extraJql=${input.extraJql}`);
    const stamp = new Date(now());
    const pad = (n) => String(n).padStart(2, '0');
    const meta = {
      '查询范围': `${scopeParts.join('；') || '-'}（${sources.size} 个 Issue）`,
      'Epic': input.epics ?? '-', 'JQL': input.jql ?? '-',
      '作者过滤': input.author ?? input.uf ?? '(全部)',
      '日期范围': `${input.from ?? '不限'} ~ ${input.to ?? '不限'}`,
      '合计': `${toHours(totalSeconds)}h / ${toDays(totalSeconds)}d（1 人天 = 8 小时）`,
      'worklog 条数': rows.length,
      '生成时间': `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ` +
        `${pad(stamp.getHours())}:${pad(stamp.getMinutes())}:${pad(stamp.getSeconds())}`,
      '生成工具': 'dsh-jira-assistant jira_query_worklogs',
    };
    return { sheets: [
      { name: '汇总-按月', cols: [
        { key: 'month', header: '月份', width: 14 }, { key: 'hours', header: '工时(h)', width: 12 },
        { key: 'days', header: '人天(d)', width: 12 }, { key: 'entries', header: '条数', width: 10 },
        { key: 'people', header: '参与人数', width: 12 }, { key: 'issues', header: '涉及Issue', width: 12 }], rows: byMonth },
      { name: '人x月份', cols: pivotColumns(pivotMonth, unit), rows: pivotMonth.rows },
      { name: '汇总-按Issue', cols: [
        { key: 'epic_key', header: 'Epic', width: 16 }, { key: 'issue_key', header: 'Issue', width: 16 },
        { key: 'relation', header: '层级', width: 10 }, { key: 'issue_type', header: '类型', width: 14 },
        { key: 'status', header: '状态', width: 14 }, { key: 'assignee', header: '负责人', width: 26 },
        { key: 'original_estimate', header: '预估', width: 10 },
        { key: 'logged_hours', header: '已记(h)', width: 10 }, { key: 'logged_days', header: '已记(d)', width: 10 },
        { key: 'has_worklog', header: '有工时', width: 9 }, { key: 'summary', header: '摘要', width: 52 }], rows: byIssue },
      { name: '汇总-按人', cols: [
        { key: 'author', header: '账号', width: 14 }, { key: 'display', header: '姓名', width: 28 },
        { key: 'hours', header: '工时(h)', width: 11 }, { key: 'days', header: '人天(d)', width: 11 },
        { key: 'entries', header: '条数', width: 9 }, { key: 'issues', header: '涉及Issue', width: 12 }], rows: byAuthor },
      { name: '人x Epic', cols: pivotColumns(pivotEpic, unit), rows: pivotEpic.rows },
      { name: '明细', cols: [
        { key: 'date', header: '日期', width: 12 }, { key: 'time', header: '时间', width: 10 },
        { key: 'month', header: '月份', width: 10 }, { key: 'epic_key', header: 'Epic', width: 16 },
        { key: 'issue_key', header: 'Issue', width: 16 }, { key: 'issue_type', header: '类型', width: 14 },
        { key: 'author_display', header: '作者', width: 26 },
        { key: 'hours', header: '工时(h)', width: 10 }, { key: 'days', header: '人天(d)', width: 10 },
        { key: 'summary', header: 'Issue 摘要', width: 44 }, { key: 'comment', header: '备注', width: 44 }],
        rows: enriched.map(({ seconds, authorName, authorDisplay, authorKey, ...rest }) => rest) },
    ], meta };
  }

  async function exportRows(rows, format, ctx) {
    await mkdir(outputDir, { recursive: true });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const name = `worklogs-${stamp}-${randomUUID().slice(0, 8)}.${format}`;
    const path = join(outputDir, name);
    if (format === 'xlsx') {
      const { sheets, meta } = xlsxSheets(rows, ctx.sources, ctx.input, ctx.unit);
      await writeFile(path, buildWorkbook(sheets, meta));
    } else if (format === 'json') await writeFile(path, JSON.stringify(rows, null, 2) + '\n', 'utf8');
    else {
      const head = ['issue', 'project', 'worklogId', 'authorKey', 'authorName', 'day', 'start_time', 'seconds', 'comment'];
      const body = [head.join(','), ...rows.map((r) => [r.issue, r.project, r.worklogId, r.authorKey, r.authorName, r.day, r.start_time, r.seconds, r.comment].map(csvCell).join(','))].join('\n') + '\n';
      await writeFile(path, body, 'utf8');
    }
    return { path, format, rows: rows.length };
  }

  async function queryWorklogs(input) {
    if (!isObject(input) || !Object.keys(input).every((k) => QUERY_KEYS.includes(k))) throw new WorklogError('INVALID_REQUEST');
    const by = input.by ?? 'entry';
    if (!['entry', 'issue', 'author'].includes(by)) throw new WorklogError('INVALID_REQUEST');
    if (input.full !== undefined && typeof input.full !== 'boolean') throw new WorklogError('INVALID_REQUEST');
    if (input.export !== undefined && !['json', 'csv', 'xlsx'].includes(input.export)) throw new WorklogError('INVALID_REQUEST');
    const unit = input.unit ?? 'h';
    if (!['h', 'd'].includes(unit)) throw new WorklogError('INVALID_REQUEST');
    for (const k of ['from', 'to']) if (input[k] !== undefined && !validDay(input[k])) throw new WorklogError('INVALID_REQUEST');
    if (input.from !== undefined && input.to !== undefined && input.from > input.to) throw new WorklogError('INVALID_REQUEST');
    if (input.allowWeekdayFallback !== undefined && typeof input.allowWeekdayFallback !== 'boolean') throw new WorklogError('INVALID_REQUEST');
    const hasSelector = [input.keys, input.epics, input.jql, input.project].some((v) =>
      Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v.trim().length > 0);
    if (!hasSelector) throw new WorklogError('SELECTOR_REQUIRED');
    // Single issue key and nothing else selecting or exporting: answer with the issue view.
    const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => String(x).trim()).filter(Boolean);
    const isBlank = (v) => (Array.isArray(v) ? v.length === 0 : v === undefined || v === null || (typeof v === 'string' && v.trim() === ''));
    const singleKeys = list(input.keys);
    // uf/author filters also keep the normal path: the issue view cannot apply them and must not drop them silently.
    if (singleKeys.length === 1 && [input.epics, input.jql, input.project, input.extraJql].every(isBlank) &&
        input.export === undefined && input.uf === undefined && input.author === undefined && by === 'entry') {
      return { mode: 'issue', ...(await queryIssue({ issue: singleKeys[0],
        ...(input.from !== undefined ? { from: input.from } : {}), ...(input.to !== undefined ? { to: input.to } : {}) })) };
    }
    const config = await loadConfig();
    const profiles = await loadProfilesSafe();
    const epicLinkField = profiles.epicLinkField();
    const accounts = config.accounts.filter((a) => a.enabled);
    if (typeof input.uf === 'string') {
      const one = accounts.filter((a) => a.uf === input.uf);
      if (!one.length) throw new WorklogError('ACCOUNT_NOT_FOUND');
      accounts.splice(0, accounts.length, ...one);
    }
    if (!accounts.length) throw new WorklogError('NO_ACCOUNT_FOR_PROJECT');

    const sources = new Map();  // issue key -> { account, userKey, reader }
    const errors = [];
    for (const account of accounts) {
      let token;
      try { token = await tokenFor(account); } catch { errors.push({ uf: account.uf, reason: 'SECRETS_UNAVAILABLE' }); continue; }
      if (token === null) { errors.push({ uf: account.uf, reason: 'TOKEN_MISSING' }); continue; }
      let connection;
      try { connection = await connect({ instance: config.instance, account, token }); }
      catch (error) { errors.push({ uf: account.uf, reason: error instanceof WorklogError ? error.code : 'UNREACHABLE' }); continue; }
      const reader = createJiraRest({ baseUrl: config.instance, authorization: connection.authorization, transport,
        projects: account.projects, expectedUserKey: connection.userKey });
      let scoped;
      try { scoped = await resolveScope(reader, { ...input, uf: undefined }, { fields: TREE_FIELDS, epicLinkField, maxTotal: 1000 }); }
      catch (error) {
        if (error instanceof SelectorError) {
          if (error.code === 'SELECTOR_REQUIRED' || error.code === 'INVALID_SELECTOR') throw new WorklogError(error.code);
          if (error.code !== 'SELECTOR_EMPTY') errors.push({ uf: account.uf, reason: error.code });
          continue;
        }
        errors.push({ uf: account.uf, reason: mapReadError(error) });
        continue;
      }
      for (const issue of scoped.scope.issues) {
        if (!sources.has(issue.key)) sources.set(issue.key, { account, userKey: connection.userKey, reader, issue,
          epicKey: scoped.scope.epicOfKey(issue.key), relation: scoped.scope.relationOf(issue.key) });
      }
      // A typo in one epic key must not silently shrink the scope: report which
      // selectors came back incomplete instead of presenting a smaller answer set.
      for (const warn of scoped.errors ?? []) {
        errors.push({ uf: account.uf, reason: warn.code, ...(warn.keys?.length ? { keys: warn.keys } : {}) });
      }
    }
    if (!sources.size) {
      if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors });
      throw new WorklogError('SELECTOR_EMPTY');
    }

    const includeComment = input.full === true || Boolean(input.export);
    const rows = [];
    for (const [key, source] of sources) {
      let logs;
      try { logs = await source.reader.listWorklogs(key, { display: true }); }
      catch (error) { throw new WorklogError(mapReadError(error)); }
      for (const log of logs.rows) {
        const day = dayOfStarted(log.started);
        if (input.from !== undefined && day < input.from) continue;
        if (input.to !== undefined && day > input.to) continue;
        if (input.uf !== undefined && log.authorKey !== source.userKey) continue;
        if (input.author !== undefined) {
          const needle = String(input.author).toLowerCase();
          const name = (log.authorName ?? '').toLowerCase();
          const display = (log.authorDisplay ?? '').toLowerCase();
          if (log.authorKey.toLowerCase() !== needle && name !== needle && display !== needle) continue;
        }
        rows.push({ issue: key, project: key.split('-')[0], worklogId: log.id, authorKey: log.authorKey,
          authorName: log.authorName ?? null, authorDisplay: log.authorDisplay ?? null, day, start_time: clockOfStarted(log.started), seconds: log.seconds,
          ...(includeComment ? { comment: log.comment } : {}) });
      }
    }
    rows.sort((a, b) => (a.day + a.start_time + a.issue).localeCompare(b.day + b.start_time + b.issue));
    const totalSeconds = rows.reduce((sum, r) => sum + r.seconds, 0);
    const withRows = new Set(rows.map((r) => r.issue));
    const issuesWithoutWorklog = [...sources.keys()].filter((key) => !withRows.has(key)).sort();
    const base = { count: rows.length, issueCount: sources.size, totalSeconds, totalHours: Math.round(totalSeconds / 36) / 100,
      issuesWithoutWorklog, by, ...(errors.length ? { warnings: errors } : {}) };
    if (input.export) base.export = await exportRows(rows, input.export, { sources, input, unit });
    if (by === 'entry') base.rows = rows;
    else if (by === 'issue') {
      const groups = new Map();
      for (const [key, source] of sources) {
        const f = source.issue.fields ?? {};
        groups.set(key, { issue: key, project: key.split('-')[0], epic_key: source.epicKey ?? '', relation: source.relation ?? '',
          issue_type: f.issuetype?.name ?? '', status: f.status?.name ?? '', assignee: f.assignee?.displayName ?? f.assignee?.name ?? '未分配',
          original_estimate: f.timetracking?.originalEstimate || '-', summary: f.summary ?? '', totalSeconds: 0, worklogs: [] });
      }
      for (const r of rows) {
        const g = groups.get(r.issue);
        g.totalSeconds += r.seconds;
        g.worklogs.push(r);
      }
      for (const g of groups.values()) g.has_worklog = g.worklogs.length > 0;
      const order = [...groups.values()].sort((a, b) => (a.worklogs.length === 0) === (b.worklogs.length === 0)
        ? a.issue.localeCompare(b.issue) : a.worklogs.length === 0 ? -1 : 1);
      base.issues = order;
    } else {
      const groups = new Map();
      for (const r of rows) {
        if (!groups.has(r.authorKey)) groups.set(r.authorKey, { authorKey: r.authorKey, authorName: r.authorName, totalSeconds: 0, rows: [] });
        const g = groups.get(r.authorKey);
        g.totalSeconds += r.seconds;
        g.rows.push(r);
      }
      base.authors = [...groups.values()];
    }
    return base;
  }

  async function runs(input) {
    if (!isObject(input) || !Object.keys(input).every((k) => k === 'limit')) throw new WorklogError('INVALID_REQUEST');
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new WorklogError('INVALID_REQUEST');
    const records = getDb().prepare('SELECT id, digest, data, status, outcome, created_at, updated_at FROM batches ORDER BY updated_at DESC LIMIT ?').all(limit);
    return { runs: records.map((r) => {
      const data = JSON.parse(r.data);
      return { batchId: r.id, kind: data.kind ?? 'worklog', status: r.status, outcome: r.outcome ?? null,
        createdAt: r.created_at, updatedAt: r.updated_at, rows: (data.rows ?? []).length,
        verified: (data.rows ?? []).filter((x) => x.state === 'verified').length };
    }) };
  }

  async function holidays(input) {
    if (!isObject(input) || !Object.keys(input).every((k) => ['from', 'to', 'year', 'allowWeekdayFallback'].includes(k))) throw new WorklogError('INVALID_REQUEST');
    const calendar = await loadCalendarSafe();
    if (input.allowWeekdayFallback !== undefined && typeof input.allowWeekdayFallback !== 'boolean') throw new WorklogError('INVALID_REQUEST');
    let from = input.from, to = input.to;
    if (input.year !== undefined) {
      if (!/^\d{4}$/.test(String(input.year))) throw new WorklogError('INVALID_REQUEST');
      from = `${input.year}-01-01`; to = `${input.year}-12-31`;
    }
    if (!validDay(from) || !validDay(to) || from > to) throw new WorklogError('INVALID_REQUEST');
    const span = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (span > 370) throw new WorklogError('INVALID_REQUEST');
    if (calendar.source === 'unavailable') throw new WorklogError('CALENDAR_UNAVAILABLE');
    const allowWeekdayFallback = input.allowWeekdayFallback === true;
    const days = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) {
      const day = new Date(t).toISOString().slice(0, 10);
      let workday;
      try { workday = calendar.isWorkday(day, { allowWeekdayFallback }); }
      catch (error) { throw new WorklogError(error instanceof CalendarError ? error.code : 'CALENDAR_UNAVAILABLE'); }
      days.push({ day, workday, name: calendar.holidayName(day) || calendar.workdayName(day) });
    }
    return { source: calendar.source, coverage: calendar.coverageText(), from, to,
      holidays: days.filter((d) => !d.workday), workdays: days.filter((d) => d.workday && d.name) };
  }

  async function doctor(input) {
    if (!isObject(input) || !Object.keys(input).every((k) => k === 'ping')) throw new WorklogError('INVALID_REQUEST');
    if (input.ping !== undefined && typeof input.ping !== 'boolean') throw new WorklogError('INVALID_REQUEST');
    const checks = [];
    let config;
    try { config = await loadConfig(); checks.push({ name: 'config', ok: true }); }
    catch { checks.push({ name: 'config', ok: false, detail: 'CONFIG_UNREADABLE' }); return { ok: false, checks }; }
    try {
      const profiles = await loadProfiles(profilePath);
      if (!profiles.configured) checks.push({ name: 'profiles', ok: false, detail: 'PROFILE_NOT_CONFIGURED', path: profilePath });
      else checks.push({ name: 'profiles', ok: true, path: profilePath, projects: profiles.projectKeys.map((key) => ({ key,
        clone: profiles.cloneCopyFields(key).length > 0, acc: profiles.accField(key) !== null, statusChain: profiles.statusChain(key).length > 0 })) });
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('PROFILE_') ? error.code : 'PROFILE_INVALID';
      checks.push({ name: 'profiles', ok: false, detail: code, path: profilePath });
    }
    const calendar = await loadCalendarSafe();
    const calendarCheck = { name: 'calendar', ok: calendar.source !== 'unavailable', ...(calendar.source === 'unavailable' ? { detail: 'CALENDAR_UNAVAILABLE' } : { coverage: calendar.coverageText() }) };
    if (calendar.coverage) {
      // Whole business days (Asia/Shanghai) from today to the end of coverage; a warning never changes `ok`.
      const today = new Date(now() + OFFSET_MS).toISOString().slice(0, 10);
      const daysLeft = Math.round((Date.parse(calendar.coverage.to + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86_400_000);
      if (daysLeft < 60) { calendarCheck.warning = 'CALENDAR_EXPIRING'; calendarCheck.coverageTo = calendar.coverage.to; }
    }
    checks.push(calendarCheck);
    try { getDb(); checks.push({ name: 'ledger', ok: true }); }
    catch { checks.push({ name: 'ledger', ok: false, detail: 'LEDGER_UNAVAILABLE' }); }
    for (const account of config.accounts) {
      if (!account.enabled) continue;
      let token;
      try { token = await tokenFor(account); } catch { token = undefined; }
      const present = typeof token === 'string' && token.length > 0;
      const entry = { name: `account ${account.uf}`, ok: present, ...(present ? {} : { detail: token === null ? 'TOKEN_MISSING' : 'SECRETS_UNAVAILABLE' }) };
      if (present && input.ping) {
        try {
          await connect({ instance: config.instance, account, token });
          entry.ping = 'ok';
        } catch (error) { entry.ok = false; entry.ping = error instanceof WorklogError ? error.code : 'UNREACHABLE'; }
      }
      checks.push(entry);
    }
    return { ok: checks.every((c) => c.ok), checks };
  }

  async function listAccounts() {
    const config = await loadConfig();
    return {
      instance: config.instance,
      projects: [...config.projects],
      accounts: config.accounts.map((a) => ({ uf: a.uf, enabled: a.enabled, projects: [...a.projects] })),
    };
  }

  async function pickReader(config, { uf, project } = {}) {
    const account = uf
      ? config.accounts.find((a) => a.uf.toLowerCase() === String(uf).toLowerCase() && a.enabled)
      : (project
        ? config.accounts.find((a) => a.enabled && a.projects.includes(project))
        : config.accounts.find((a) => a.enabled));
    if (!account) throw new WorklogError('NO_ACCOUNT_FOR_PROJECT');
    const token = await tokenFor(account);
    if (token === null) throw new WorklogError('TOKEN_MISSING');
    const { authorization, userKey } = await connect({ instance: config.instance, account, token });
    const reader = createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey });
    return { account, userKey, reader };
  }

  async function searchIssues(input = {}) {
    if (!isObject(input)) throw new WorklogError('INVALID_REQUEST');
    const config = await loadConfig();
    const profiles = await loadProfilesSafe();
    const { account, reader } = await pickReader(config, { uf: input.uf, project: input.project });
    const fields = Array.isArray(input.fields) && input.fields.length ? input.fields : TREE_FIELDS;
    const epicLinkField = profiles.epicLinkField();
    let scoped;
    try {
      scoped = await resolveScope(reader, input, { fields, epicLinkField, maxTotal: input.maxTotal ?? 200 });
    } catch (error) {
      if (error instanceof SelectorError) throw new WorklogError(error.code);
      throw new WorklogError(mapReadError(error));
    }
    return {
      instance: config.instance,
      uf: account.uf,
      total: scoped.scope.size,
      warnings: (scoped.errors ?? []).map((e) => e.code),
      issues: scoped.scope.issues.map((i) => ({
        key: i.key,
        id: i.id,
        relation: scoped.scope.relationOf(i.key),
        epicKey: scoped.scope.epicOfKey(i.key) || null,
        fields: i.fields,
      })),
    };
  }

  async function getIssue(input = {}) {
    if (!isObject(input) || !issueOK(input.issue)) throw new WorklogError('INVALID_REQUEST');
    const project = input.issue.split('-')[0];
    const config = await loadConfig();
    const { account, reader } = await pickReader(config, { uf: input.uf, project });
    try {
      const target = await reader.issue(input.issue);
      const extraFields = Array.isArray(input.fields) && input.fields.length
        ? (await reader.issueFields(input.issue, input.fields)).fields
        : null;
      const transitions = input.includeTransitions === false ? undefined : await reader.transitions(input.issue);
      const worklogs = input.includeWorklogs === true ? (await reader.listWorklogs(input.issue, { display: true })).rows : undefined;
      return {
        instance: config.instance,
        uf: account.uf,
        issue: target,
        ...(extraFields ? { fields: extraFields } : {}),
        ...(transitions ? { transitions } : {}),
        ...(worklogs ? { worklogs } : {}),
      };
    } catch (error) {
      throw new WorklogError(mapReadError(error));
    }
  }

  async function getMeta(input = {}) {
    if (!isObject(input)) throw new WorklogError('INVALID_REQUEST');
    const config = await loadConfig();
    const profiles = await loadProfilesSafe();
    const { account, reader } = await pickReader(config, { uf: input.uf, project: input.project });
    try {
      const fields = input.includeFields === false ? undefined : await reader.listFields();
      const projects = input.includeProjects === true
        ? (await reader.listProjects()).filter((p) => account.projects.includes(p.key))
        : undefined;
      const createmeta = input.project ? await reader.createmeta(input.project) : undefined;
      return {
        instance: config.instance,
        uf: account.uf,
        configuredProjects: [...account.projects],
        profilesConfigured: profiles.configured,
        ...(fields ? { fields } : {}),
        ...(projects ? { projects } : {}),
        ...(createmeta ? { createmeta } : {}),
      };
    } catch (error) {
      throw new WorklogError(mapReadError(error));
    }
  }

  return Object.freeze({
    queryIssue, previewBatch, previewRestore, commitBatch, receipt, reconcileBatch,
    queryWorklogs, runs, holidays, doctor, listAccounts, searchIssues, getIssue, getMeta,
    close() { if (db) { db.close(); db = null; } },
  });
}
