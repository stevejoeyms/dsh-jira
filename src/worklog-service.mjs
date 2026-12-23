import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { loadDeploymentConfig } from './deployment-config.mjs';
import { createJiraRest, createJiraWorklogWriter, JiraRestError } from './jira-rest.mjs';
import { validDay, validClock, defaultClock } from './worklog-rules.mjs';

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
const UF_OK = /^[A-Za-z0-9_-]{1,64}$/;
const ISSUE_OK = /^[A-Z][A-Z0-9]{0,31}-[1-9][0-9]{0,15}$/;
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
const startedOf = (day, clock) => `${day}T${clock}:00.000${OFFSET}`;
const dayOfStarted = (started) => new Date(Date.parse(started) + OFFSET_MS).toISOString().slice(0, 10);
const clockOfStarted = (started) => new Date(Date.parse(started) + OFFSET_MS).toISOString().slice(11, 16);

const signatures = (row) => JSON.stringify([row.issue, row.seconds, row.comment.trim()]);
const beforeEqual = (a, b) => a && b && a.id === b.id && a.issue === b.issue && a.authorKey === b.authorKey &&
  a.started === b.started && a.seconds === b.seconds && a.comment === b.comment;

function publicRow(row) {
  if (row.op === 'add') {
    return { n: row.n, op: 'add', uf: row.uf, issue: row.issue, day: row.day, start_time: row.startTime,
      before: null, seconds: row.seconds, worklogId: null, comment: row.comment, estimate: 'leave',
      state: row.state, reason: row.reason ?? null, createdId: row.createdId ?? null };
  }
  return { n: row.n, op: 'adjust', uf: row.uf, issue: row.issue, day: row.day, start_time: row.startTime,
    before: { id: row.worklogId, start_time: row.startTime, seconds: row.before.seconds },
    seconds: row.seconds, worklogId: row.worklogId, comment: row.before.comment, estimate: 'leave',
    state: row.state, reason: row.reason ?? null, createdId: row.createdId ?? null };
}

export function createWorklogService({ configPath, store, dbPath = ':memory:', transport, now = Date.now, ttlMs = DEFAULT_TTL } = {}) {
  if (typeof configPath !== 'string' || !configPath) throw new WorklogError('CONFIG_PATH_REQUIRED');
  if (typeof store?.getToken !== 'function') throw new WorklogError('STORE_REQUIRED');
  if (typeof transport !== 'function') throw new WorklogError('TRANSPORT_REQUIRED');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new WorklogError('INVALID_TTL');
  let db = null;
  const active = new Set();

  function getDb() {
    if (!db) {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      db.exec(`CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, digest TEXT NOT NULL, data TEXT NOT NULL,
        status TEXT NOT NULL, outcome TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    }
    return db;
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
    const schemes = [];
    if (PAT.test(token)) schemes.push('Bearer ' + token);
    schemes.push('Basic ' + Buffer.from(account.uf + ':' + token, 'utf8').toString('base64'));
    let reason = 'AUTH_REJECTED';
    for (const authorization of schemes) {
      let status = null;
      const guarded = async (url, init) => { const response = await transport(url, init); status = response?.status ?? null; return response; };
      let rest;
      try {
        rest = createJiraRest({ baseUrl: instance, authorization, transport: guarded, projects: account.projects, expectedUserKey: account.uf });
      } catch { throw new WorklogError('INVALID_ACCOUNT'); }
      try { const me = await rest.myself(); return { authorization, userKey: me.key }; }
      catch (error) {
        const code = error?.code;
        if (code === 'IDENTITY_MISMATCH') { reason = 'IDENTITY_MISMATCH'; continue; }
        if (code === 'HTTP_FAILURE' && (status === 401 || status === 403)) { reason = 'AUTH_REJECTED'; continue; }
        throw new WorklogError(code === 'HTTP_FAILURE' && status === 404 ? 'NOT_JIRA' : 'UNREACHABLE');
      }
    }
    throw new WorklogError(reason);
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
      return { issue: { key: target.key, id: target.id, project: target.projectKey, type: target.issueType, assigneeKey: target.assigneeKey },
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
      const names = [...common, 'day', 'seconds', 'comment'];
      const withClock = [...names, 'startTime'];
      if (!exactKeys(raw, names) && !exactKeys(raw, withClock)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (typeof raw.uf !== 'string' || !UF_OK.test(raw.uf)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!issueOK(raw.issue)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!validDay(raw.day)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!secondsOK(raw.seconds)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (!commentOK(raw.comment)) throw new WorklogError('INVALID_REQUEST', { row: n });
      if (Object.hasOwn(raw, 'startTime') && !validClock(raw.startTime)) throw new WorklogError('INVALID_REQUEST', { row: n });
      const startTime = raw.startTime ?? defaultClock({ uf: raw.uf, issue: raw.issue, day: raw.day, seconds: raw.seconds });
      return { n, op: 'add', uf: raw.uf, issue: raw.issue, day: raw.day, startTime, started: startedOf(raw.day, startTime),
        seconds: raw.seconds, comment: raw.comment };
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

  async function previewBatch(input) {
    if (!exactKeys(input, ['rows']) || !Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > MAX_ROWS) {
      throw new WorklogError('INVALID_REQUEST');
    }
    const parsed = input.rows.map((raw, i) => parseRow(raw, i + 1));
    const config = await loadConfig();
    const accounts = new Map(config.accounts.map((a) => [a.uf, a]));
    const errors = [];
    const fail = (n, reason) => errors.push({ row: n, reason });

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
        readers.set(uf, { rest: createJiraRest({ baseUrl: config.instance, authorization, transport, projects: account.projects, expectedUserKey: userKey }), userKey });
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
          if (target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) { fail(row.n, 'ASSIGNEE_MISMATCH'); continue; }
          const logs = await rest.listWorklogs(row.issue);
          issues.set(key, { target, logs: logs.rows });
        } catch (error) { fail(row.n, mapReadError(error)); continue; }
      } else {
        const { target } = issues.get(key);
        if (target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) { fail(row.n, 'ASSIGNEE_MISMATCH'); continue; }
      }
      if (row.op === 'adjust') {
        const oldKey = key + '|' + row.worklogId;
        if (!oldWorklogs.has(oldKey)) {
          try {
            const before = await rest.getWorklog(row.issue, row.worklogId);
            if (before.authorKey !== userKey) { fail(row.n, 'WORKLOG_NOT_OWNED'); continue; }
            oldWorklogs.set(oldKey, before);
          } catch (error) { fail(row.n, mapReadError(error)); continue; }
        }
      }
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors });

    // 3. Duplicate, old-value and 8h checks. The visible total covers every
    //    examined issue of the batch plus this batch's own rows; worklogs on
    //    other issues are not reachable through the approved reader contract,
    //    which is surfaced as a warning on the ledger.
    const visible = new Map(); // "<userKey>|<day>" -> Map(id -> entry)
    const dayMap = (userKey, day) => { const key = userKey + '|' + day; if (!visible.has(key)) visible.set(key, new Map()); return visible.get(key); };
    for (const { logs } of issues.values()) {
      for (const log of logs) {
        const day = dayOfStarted(log.started);
        const map = dayMap(log.authorKey, day);
        if (!map.has(log.id)) map.set(log.id, { id: log.id, issue: log.issue, seconds: log.seconds, comment: log.comment, startTime: clockOfStarted(log.started) });
      }
    }
    const frozen = [];
    for (const row of parsed) {
      const { userKey } = readers.get(row.uf);
      const { target, logs } = issues.get(row.uf + '|' + row.issue);
      if (row.op === 'add') {
        const map = dayMap(userKey, row.day);
        const after = { issue: row.issue, seconds: row.seconds, comment: row.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) { fail(row.n, 'DUPLICATE_WORKLOG'); continue; }
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) { fail(row.n, 'DAILY_LIMIT_EXCEEDED'); continue; }
        map.set('row-' + row.n, { id: 'row-' + row.n, ...after, startTime: row.startTime });
        frozen.push({ n: row.n, op: 'add', uf: row.uf, issue: row.issue, issueId: target.id, day: row.day, startTime: row.startTime,
          started: row.started, seconds: row.seconds, comment: row.comment });
      } else {
        const before = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.worklogId);
        if (before.seconds === row.seconds) { fail(row.n, 'SAME_DURATION'); continue; }
        const day = dayOfStarted(before.started);
        const map = dayMap(userKey, day);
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
      }
    }
    if (errors.length) throw new WorklogError('PREFLIGHT_FAILED', { rows: errors.sort((a, b) => a.row - b.row) });

    const id = randomUUID();
    const createdAt = now();
    const expiresAt = createdAt + ttlMs;
    const digest = digestOf({ id, instance: config.instance, configDigest: config.digest, expiresAt,
      rows: frozen.map((r) => ({ ...r, state: 'pending' })) });
    const batch = { id, digest, instance: config.instance, configDigest: config.digest, zone: ZONE, createdAt, expiresAt,
      warnings: ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE'],
      rows: frozen.map((r) => ({ ...r, state: 'pending' })) };
    insertBatch(batch, 'preview');
    return publicBatch(batch, 'preview', null);
  }

  function publicBatch(batch, status, outcome, updatedAt) {
    return { synthetic: false, batchId: batch.id, digest: batch.digest, status,
      ...(outcome ? { outcome } : {}), instance: batch.instance, zone: batch.zone,
      createdAt: batch.createdAt, expiresAt: batch.expiresAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      warnings: [...(batch.warnings ?? [])], rows: batch.rows.map(publicRow) };
  }
  function loadBatch(id) {
    const record = readRow(id);
    if (!record) throw new WorklogError('BATCH_NOT_FOUND');
    return { record, batch: JSON.parse(record.data) };
  }
  function frozenDigest(batch) {
    return digestOf({ id: batch.id, instance: batch.instance, configDigest: batch.configDigest, expiresAt: batch.expiresAt,
      rows: batch.rows.map((r) => r.op === 'add'
        ? { n: r.n, op: 'add', uf: r.uf, issue: r.issue, issueId: r.issueId, day: r.day, startTime: r.startTime, started: r.started,
          seconds: r.seconds, comment: r.comment, state: 'pending' }
        : { n: r.n, op: 'adjust', uf: r.uf, issue: r.issue, issueId: r.issueId, worklogId: r.worklogId, before: r.before,
          day: r.day, startTime: r.startTime, seconds: r.seconds, state: 'pending' }) });
  }

  function approvalText(batch) {
    const adds = batch.rows.filter((r) => r.op === 'add').length;
    const adjusts = batch.rows.length - adds;
    const ufs = [...new Set(batch.rows.map((r) => r.uf))].join('、');
    const head = `Jira 工时台账 ${batch.id.slice(0, 8)}：${batch.rows.length} 行（新增 ${adds}，调整 ${adjusts}），账号 ${ufs}`;
    const until = new Date(batch.expiresAt).toISOString();
    return {
      reason: `${head}；批准后仅提交此版本，${until} 前有效。`,
      displayReason: {
        en: `Approve Jira worklog ledger ${batch.id.slice(0, 8)}: ${batch.rows.length} row(s) (add ${adds}, adjust ${adjusts}) for ${ufs}. Only this frozen version is written, until ${until}.`,
        zh: `${head}；批准后仅提交此版本，${until} 前有效。`,
        'zh-cn': `${head}；批准后仅提交此版本，${until} 前有效。`,
      },
    };
  }

  // ── Commit: native DSH approval, then row-by-row write + readback ──────────
  async function commitBatch(input, { approval, exec } = {}) {
    if (!exactKeys(input, ['batchId', 'digest']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId) ||
        typeof input.digest !== 'string' || !DIGEST.test(input.digest)) throw new WorklogError('INVALID_REQUEST');
    const { record, batch } = loadBatch(input.batchId);
    if (record.digest !== input.digest) throw new WorklogError('DIGEST_MISMATCH');
    if (record.status !== 'preview') throw new WorklogError('BATCH_NOT_PENDING');
    if (now() > batch.expiresAt) { writeBatch(batch, 'expired', 'expired'); throw new WorklogError('BATCH_EXPIRED'); }
    const config = await loadConfig();
    if (config.digest !== batch.configDigest) { writeBatch(batch, 'stale', 'config-changed'); throw new WorklogError('CONFIG_CHANGED'); }
    if (frozenDigest(batch) !== record.digest) throw new WorklogError('BATCH_CORRUPT');
    if (!claim(batch.id, 'preview', 'approving')) throw new WorklogError('BATCH_NOT_PENDING');

    const request = approvalText(batch);
    let outcome = 'unavailable';
    if (typeof approval?.request === 'function' && exec?.agent !== undefined) {
      try {
        const answer = await approval.request({ agent: exec.agent, toolName: 'jira_commit_worklogs',
          ...(exec.callId !== undefined ? { callId: exec.callId } : {}), ...request,
          ...(exec.signal !== undefined ? { signal: exec.signal } : {}) });
        outcome = ['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(answer) ? answer : 'unavailable';
      } catch { outcome = 'unavailable'; }
    }
    if (outcome !== 'allowed-once') {
      batch.approval = { outcome, at: now() };
      writeBatch(batch, outcome === 'rejected' ? 'rejected' : outcome === 'cancelled' ? 'cancelled' : 'unavailable', outcome);
      return publicBatch(batch, outcome === 'rejected' ? 'rejected' : outcome === 'cancelled' ? 'cancelled' : 'unavailable', outcome, now());
    }
    if (!claim(batch.id, 'approving', 'executing')) throw new WorklogError('BATCH_NOT_PENDING');
    batch.approval = { outcome, at: now() };
    active.add(batch.id);
    try { return await executeBatch(batch); }
    finally { active.delete(batch.id); }
  }

  async function executeBatch(batch) {
    const connection = new Map();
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
      let token;
      try { token = await tokenFor(account); } catch { row.state = 'failed'; row.reason = 'SECRETS_UNAVAILABLE'; pause('SECRETS_UNAVAILABLE'); break; }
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
          ? action.op === 'add' && action.started === row.started && action.seconds === row.seconds && action.comment === row.comment
          : action.op === 'adjust' && action.id === row.worklogId && action.seconds === row.seconds && beforeEqual(action.before, row.before);
        if (!ok) return false;
        approved = true;
        return true;
      };
      const writer = createJiraWorklogWriter({ baseUrl: batch.instance, authorization: connectionForUf.authorization,
        transport, projects: account.projects, expectedUserKey: connectionForUf.userKey, authorizeWrite });

      // Last pre-write checks: same-issue duplicates for adds, and the frozen
      // old value for adjusts. The writer repeats identity/target/old-value
      // reads and asks authorizeWrite with the exact action it is about to send.
      if (row.op === 'add') {
        try {
          const logs = await writer.listWorklogs(row.issue);
          const duplicate = logs.rows.some((w) => w.authorKey === connectionForUf.userKey && dayOfStarted(w.started) === row.day &&
            signatures({ issue: row.issue, seconds: w.seconds, comment: w.comment }) ===
            signatures({ issue: row.issue, seconds: row.seconds, comment: row.comment }));
          if (duplicate) { row.state = 'failed'; row.reason = 'DUPLICATE_WORKLOG'; pause('DUPLICATE_WORKLOG'); break; }
        } catch (error) {
          row.state = 'failed'; row.reason = mapReadError(error); pause(row.reason); break;
        }
      } else {
        try {
          const current = await writer.getWorklog(row.issue, row.worklogId);
          if (!beforeEqual(current, row.before)) { row.state = 'failed'; row.reason = 'OLD_VALUE_CHANGED'; pause('OLD_VALUE_CHANGED'); break; }
        } catch (error) {
          row.state = 'failed'; row.reason = mapReadError(error); pause(row.reason); break;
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
          ? await writer.createWorklog({ issue: row.issue, started: row.started, seconds: row.seconds, comment: row.comment }, ticket)
          : await writer.adjustWorklog({ issue: row.issue, id: row.worklogId, seconds: row.seconds }, ticket);
      } catch (error) {
        const code = error instanceof JiraRestError ? error.code : 'WRITE_FAILED';
        if (code === 'WRITE_OUTCOME_UNKNOWN') { row.state = 'unknown'; row.reason = code; pause(code); break; }
        row.state = 'failed';
        row.reason = code === 'INVALID_OLD_VALUE' ? 'OLD_VALUE_CHANGED'
          : code === 'WRITE_NOT_AUTHORIZED' ? 'WRITE_NOT_AUTHORIZED' : code;
        pause(row.reason); break;
      }
      row.createdId = created.id;
      // Independent readback: the response alone is not proof of stored state.
      try {
        const stored = await writer.getWorklog(row.issue, created.id);
        const matches = row.op === 'add'
          ? stored.authorKey === connectionForUf.userKey && stored.started === row.started && stored.seconds === row.seconds && stored.comment === row.comment
          : stored.authorKey === connectionForUf.userKey && stored.started === row.before.started && stored.comment === row.before.comment && stored.seconds === row.seconds;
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

    const readers = new Map();
    for (const { index, row } of pending) {
      if (readers.has(row.uf)) continue;
      const account = config.accounts.find((a) => a.uf === row.uf);
      if (!account || !account.enabled) return { index, reason: 'ACCOUNT_DISABLED_OR_REMOVED' };
      let token;
      try { token = await tokenFor(account); }
      catch { return { index, reason: 'SECRETS_UNAVAILABLE' }; }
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
          const logs = await reader.listWorklogs(row.issue);
          issues.set(key, { target, logs: logs.rows });
        } catch (error) { return { index, reason: mapReadError(error) }; }
      }
      if (row.op === 'adjust') {
        const oldKey = key + '|' + row.before.id;
        if (!oldWorklogs.has(oldKey)) {
          try { oldWorklogs.set(oldKey, await reader.getWorklog(row.issue, row.before.id)); }
          catch (error) { return { index, reason: mapReadError(error) }; }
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

    for (const { index, row } of pending) {
      const { target } = issues.get(row.uf + '|' + row.issue);
      const { userKey } = connection.get(row.uf);
      if (target.issueType.subtask && (target.assigneeKey ?? '') !== userKey) {
        return { index, reason: 'ASSIGNEE_MISMATCH' };
      }
      if (row.op === 'add') {
        const map = dayMap(userKey, row.day);
        const after = { issue: row.issue, seconds: row.seconds, comment: row.comment };
        if ([...map.values()].some((v) => signatures(v) === signatures(after))) return { index, reason: 'DUPLICATE_WORKLOG' };
        const total = [...map.values()].reduce((sum, v) => sum + v.seconds, 0) + row.seconds;
        if (total > DAY_LIMIT) return { index, reason: 'DAILY_LIMIT_EXCEEDED' };
        map.set('row-' + row.n, { id: 'row-' + row.n, ...after });
      } else {
        const current = oldWorklogs.get(row.uf + '|' + row.issue + '|' + row.before.id);
        if (!current || current.authorKey !== userKey) return { index, reason: 'WORKLOG_NOT_OWNED' };
        if (!beforeEqual(current, row.before)) return { index, reason: 'OLD_VALUE_CHANGED' };
        const map = dayMap(userKey, dayOfStarted(row.before.started));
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
      }
    }
    return null;
  }

  // ── Receipt ─────────────────────────────────────────────────────────────────
  function receipt(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new WorklogError('INVALID_REQUEST');
    const { record, batch } = loadBatch(input.batchId);
    return { ...publicBatch(batch, record.status, record.outcome, record.updated_at),
      approval: batch.approval ?? null };
  }

  // ── Reconcile: reads only, never re-sends a write ───────────────────────────
  async function reconcileBatch(input) {
    if (!exactKeys(input, ['batchId']) || typeof input.batchId !== 'string' || !BATCH_ID.test(input.batchId)) throw new WorklogError('INVALID_REQUEST');
    if (active.has(input.batchId)) throw new WorklogError('BATCH_ACTIVE');
    const { record, batch } = loadBatch(input.batchId);
    if (['preview', 'approving'].includes(record.status)) throw new WorklogError('BATCH_NOT_RECONCILABLE');
    const eligible = batch.rows.filter((r) => r.state === 'dispatching' || r.state === 'unknown');
    if (!eligible.length) return receipt({ batchId: batch.id });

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
        } else {
          const stored = await reader.getWorklog(row.issue, row.worklogId);
          if (stored.authorKey !== userKey) { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
          else if (stored.seconds === row.seconds && stored.started === row.before.started && stored.comment === row.before.comment) {
            row.state = 'verified'; row.createdId = row.worklogId; row.reason = 'RECONCILED_FOUND'; row.verifiedAt = now(); delete row.ticket;
          } else if (beforeEqual(stored, row.before)) { row.state = 'not_applied'; row.reason = 'RECONCILED_ABSENT'; delete row.ticket; }
          else { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_AMBIGUOUS'; }
        }
      } catch { row.state = 'needs_reconcile'; row.reason = 'RECONCILE_UNAVAILABLE'; }
    }
    const allVerified = batch.rows.every((r) => r.state === 'verified');
    const status = allVerified ? 'completed' : 'reconciled';
    writeBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled');
    return { ...publicBatch(batch, status, allVerified ? 'reconciled-complete' : 'reconciled', now()), approval: batch.approval ?? null };
  }

  return Object.freeze({
    queryIssue, previewBatch, commitBatch, receipt, reconcileBatch,
    close() { if (db) { db.close(); db = null; } },
  });
}
