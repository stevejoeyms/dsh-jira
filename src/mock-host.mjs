import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { validDay as dayOK, validClock, defaultClock, expandAdds } from './worklog-rules.mjs';

const limit = 8 * 3600;
const budget = (cap) => ({ used:0, cap });
const spend = (b, n=1) => { need(b.used + n <= b.cap,'REQUEST_BUDGET_EXCEEDED'); b.used += n; };
const id = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x);
class RuleError extends Error {}
const need = (ok, code) => { if (!ok) throw new RuleError(code); };
const failureReason = (error, fallback) => error instanceof RuleError ? error.message : fallback;
// Only the trusted adapter may emit this when it can prove no mutation occurred.
export const MOCK_NOT_APPLIED = Symbol('mock-not-applied');
const owns = (o, k) => Object.hasOwn(o, k);
const encode = JSON.stringify;
const hash = (text) => createHash('sha256').update(text).digest('hex');
const secondsOK = (s) => Number.isSafeInteger(s) && s > 0 && s <= limit;
const signature = (r) => encode([r.issue, r.day, r.seconds, r.comment.trim()]);
const same = (a, b) => a && b && ['id', 'uf', 'issue', 'day', 'seconds', 'comment', 'start_time'].every((k) => a[k] === b[k]);
const issueOK = (key) => typeof key === 'string' && /^[A-Z][A-Z0-9]{0,31}-[1-9][0-9]{0,15}$/.test(key);
const projectOf = (key) => { need(issueOK(key), 'INVALID_ISSUE'); return key.split('-')[0]; };
const worklogOK = (r) => r && id(r.id) && id(r.uf) && issueOK(r.issue) && dayOK(r.day) && validClock(r.start_time) &&
  Number.isSafeInteger(r.seconds) && r.seconds > 0 && typeof r.comment === 'string';

// Mock-only composition. The caller is the synthetic host, not the model. No HTTP or credential provider.
export function openMockHost({ filename = ':memory:', jira, now = Date.now, policy = 'interactive', requestBudget = 300 }) {
  need(Number.isSafeInteger(requestBudget) && requestBudget > 0, 'INVALID_REQUEST_BUDGET');
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  db.exec(`CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER, data TEXT);
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, data TEXT, digest TEXT, state TEXT, outcome TEXT, approved_at INTEGER);
    CREATE TABLE IF NOT EXISTS active_rows (batch TEXT, n INTEGER, status TEXT, remote_id TEXT, PRIMARY KEY(batch,n));`);
  if (!db.prepare('PRAGMA table_info(batches)').all().some(v=>v.name==='usage')) db.exec('ALTER TABLE batches ADD COLUMN usage TEXT');
  if (!db.prepare('PRAGMA table_info(batches)').all().some(v=>v.name==='review_outcome')) db.exec('ALTER TABLE batches ADD COLUMN review_outcome TEXT');
  if (!db.prepare('PRAGMA table_info(batches)').all().some(v=>v.name==='review_coverage')) db.exec('ALTER TABLE batches ADD COLUMN review_coverage TEXT');
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function settings() {
    const s = db.prepare('SELECT rev, data FROM settings WHERE id=1').get();
    need(s, 'NO_CONFIGURATION');
    return { rev: s.rev, ...JSON.parse(s.data) };
  }
  function validateAccount(account, expected) {
    need(account?.enabled && jira.identity(account.ref) === expected, 'IDENTITY_MISMATCH_OR_DISABLED');
  }
  function access(account, project, mode) {
    need(account.projects.includes(project) && jira.can(account.ref, project, mode), 'PROJECT_ACCESS_DENIED');
  }
  function configure(value) {
    const s = structuredClone(value);
    const projects = (p) => Array.isArray(p) && p.length > 0 && new Set(p).size === p.length &&
      p.every((k) => typeof k === 'string' && /^[A-Z][A-Z0-9]{0,31}$/.test(k) && jira.projects.includes(k));
    need(s.instance === jira.instance && s.zone === jira.zone && projects(s.projects) &&
      s.read && id(s.read.uf) && s.accounts && s.operators, 'INVALID_CONFIG');
    const account = (a) => a && typeof a.enabled === 'boolean' && /^mock-[a-z0-9-]{1,53}$/.test(a.ref) &&
      projects(a.projects) && a.projects.every((k) => s.projects.includes(k));
    need(account(s.read) && s.read.enabled && jira.readOnly(s.read.ref), 'INVALID_READ_CONFIG');
    validateAccount(s.read, s.read.uf);
    for (const p of s.read.projects) access(s.read, p, 'read');
    const refs = new Set([s.read.ref]);
    const writerEntries = Object.entries(s.accounts).map(([uf, a]) => {
      need(id(uf) && uf !== s.read.uf && account(a) && !refs.has(a.ref), 'INVALID_ACCOUNT_CONFIG');
      refs.add(a.ref);
      if (a.enabled) {
        validateAccount(a, uf);
        for (const p of a.projects) access(a, p, 'write');
      }
      return [uf, { ref: a.ref, projects: a.projects, enabled: a.enabled }];
    });
    const operatorEntries = Object.entries(s.operators).map(([operator, o]) => {
      need(id(operator) && projects(o.projects) && o.projects.every((p) => s.projects.includes(p)) &&
        Array.isArray(o.uf) && o.uf.every((u) => owns(s.accounts, u)), 'INVALID_OPERATOR_CONFIG');
      return [operator, { projects: o.projects, uf: o.uf }];
    });
    const clean = { instance: s.instance, zone: s.zone, projects: s.projects,
      read: { uf: s.read.uf, ref: s.read.ref, enabled: true, projects: s.read.projects },
      accounts: Object.fromEntries(writerEntries), operators: Object.fromEntries(operatorEntries) };
    return transaction(() => {
      need(!db.prepare("SELECT 1 FROM batches WHERE state='running'").get(), 'EXECUTION_ACTIVE_OR_INTERRUPTED');
      return { version: db.prepare(`INSERT INTO settings VALUES(1,1,?)
        ON CONFLICT(id) DO UPDATE SET rev=rev+1,data=excluded.data RETURNING rev`).get(encode(clean)).rev };
    });
  }
  function operator(s, principal) {
    need(id(principal?.operator) && id(principal.session) && owns(s.operators, principal.operator), 'OPERATOR_UNAUTHORIZED');
    return s.operators[principal.operator];
  }
  function query(principal, issue) {
    const s = settings(); const o = operator(s, principal); const p = projectOf(issue);
    need(o.projects.includes(p) && s.projects.includes(p), 'PROJECT_ACCESS_DENIED');
    validateAccount(s.read, s.read.uf); access(s.read, p, 'read');
    return structuredClone(jira.query(s.read.ref, issue));
  }
  function writer(s, o, uf, issue, b) {
    const p = projectOf(issue);
    need(o.uf.includes(uf) && owns(s.accounts, uf) && o.projects.includes(p) && s.projects.includes(p), 'WRITE_SCOPE_DENIED');
    const a = s.accounts[uf];
    spend(b,4);
    validateAccount(a, uf); access(a, p, 'write');
    const target = jira.issue(a.ref, issue);
    const role = jira.role(a.ref, p);
    need(target?.key === issue && role?.verified === true && ['BA','DA','OTHER'].includes(role.name), 'RULE_DATA_UNVERIFIED');
    need(['BA','DA'].includes(role.name) ? target.type === 'Epic' && role.epic === issue :
      target.type === 'Sub-task' && target.assignee === uf, 'OWNERSHIP_RULE');
    return a;
  }
  function month(a, uf, ym, b) {
    spend(b);
    const data = jira.monthly(a.ref, ym);
    need(data?.complete === true && Array.isArray(data.rows) && data.rows.every((v) =>
      worklogOK(v) && v.uf === uf && v.day.slice(0,7) === ym) &&
      new Set(data.rows.map((v) => v.id)).size === data.rows.length, 'INCOMPLETE_DAILY_TOTAL');
    return data.rows;
  }
  function check(s, o, rows, b) {
    const usage = b;
    const visible = new Map();
    const months = new Map();
    for (const r of rows) {
      if (r.fromRange) need(jira.isWorkday?.(r.day) === true, 'CALENDAR_CHANGED');
      const a = writer(s, o, r.uf, r.issue, usage);
      if (r.op === 'adjust') { spend(usage); need(same(jira.get(a.ref, r.issue, r.before.id), r.before), 'OLD_VALUE_CHANGED'); }
      const key = encode([r.uf, r.day]);
      if (!visible.has(key)) {
        const ym = r.day.slice(0,7), monthKey = encode([r.uf,ym]);
        if (!months.has(monthKey)) months.set(monthKey,month(a,r.uf,ym,usage));
        visible.set(key,new Map(months.get(monthKey).filter((v)=>v.day===r.day).map((v)=>[v.id,v])));
      }
    }
    for (const [n, r] of rows.entries()) {
      const day = visible.get(encode([r.uf, r.day]));
      if (r.op === 'adjust') {
        need(same(day.get(r.before.id), r.before), 'OLD_VALUE_CHANGED');
        day.delete(r.before.id);
      }
      const after = { issue: r.issue, day: r.day, seconds: r.seconds, comment: r.comment };
      need(![...day.values()].some((v) => signature(v) === signature(after)), 'DUPLICATE_WORKLOG');
      day.set(r.before?.id ?? '#' + n, after);
      need([...day.values()].reduce((acc, v) => acc + v.seconds, 0) <= limit, 'DAILY_LIMIT');
    }
  }
  function preview(principal, input) {
    const s = settings(); const o = operator(s, principal);
    const usage = budget(requestBudget);
    const expanded = expandAdds(input, jira.isWorkday);
    for (const r of expanded.skipped) writer(s,o,r.uf,r.issue,usage);
    const seen = new Set();
    const rows = expanded.rows.map((r) => {
      need(r && ['add', 'adjust'].includes(r.op) && id(r.uf) && secondsOK(r.seconds), 'INVALID_ROW');
      const a = writer(s, o, r.uf, r.issue, usage);
      const row = { op: r.op, uf: r.uf, issue: r.issue, seconds: r.seconds, estimate: 'leave' };
      if (r.op === 'add') {
        need(dayOK(r.day) && typeof r.comment === 'string' && r.comment.trim() && r.comment.length <= 1000 &&
          (r.start_time === undefined || validClock(r.start_time)), 'INVALID_ADD');
        return { ...row, day: r.day, start_time:r.start_time ?? defaultClock(r), fromRange:r.fromRange === true, comment: r.comment, before: null };
      }
      need(id(r.worklogId) && !seen.has(r.worklogId), 'INVALID_ADJUST');
      seen.add(r.worklogId);
      spend(usage);
      const b = jira.get(a.ref, r.issue, r.worklogId);
      need(worklogOK(b) && b.id === r.worklogId && b.uf === r.uf && b.issue === r.issue && b.seconds !== r.seconds, 'INVALID_OLD_VALUE');
      const before = { id: b.id, uf: b.uf, issue: b.issue, day: b.day, seconds: b.seconds, comment: b.comment, start_time:b.start_time };
      return { ...row, day: before.day, start_time:before.start_time, comment: before.comment, before };
    });
    check(s, o, rows, usage);
    const batch = { batchId: randomUUID(), instance: s.instance, zone: s.zone, configurationVersion: s.rev,
      previewUsage:usage, operator: principal.operator, session: principal.session, expiresAt: now() + 300000, skipped:expanded.skipped, rows };
    const data = encode(batch); const digest = hash(data);
    transaction(() => {
      db.prepare("INSERT INTO batches(id,data,digest,state) VALUES(?,?,?,'pending')").run(batch.batchId, data, digest);
      const stmt = db.prepare("INSERT INTO active_rows(batch,n,status) VALUES(?,?,'pending')");
      rows.forEach((_, n) => stmt.run(batch.batchId, n));
    });
    return { ...batch, digest };
  }
  function load(principal, batchId) {
    const row = db.prepare('SELECT * FROM batches WHERE id=?').get(batchId);
    need(row && hash(row.data) === row.digest, 'BATCH_NOT_FOUND_OR_CORRUPT');
    const batch = JSON.parse(row.data);
    need(batch.batchId === batchId && batch.operator === principal.operator && batch.session === principal.session, 'BINDING_MISMATCH');
    return { batch, row };
  }
  function receipt(principal, batchId) {
    const { batch, row } = load(principal, batchId);
    return { batchId, digest: row.digest, operator: batch.operator, approvedAt: row.approved_at,
      state: row.state, outcome: row.outcome, reviewOutcome:row.review_outcome,
      reviewCoverage:row.review_coverage ? JSON.parse(row.review_coverage) : [], skipped:batch.skipped,
      usage:{preview:batch.previewUsage,execution:row.usage ? JSON.parse(row.usage) : null},
      rows: db.prepare('SELECT n,status,remote_id FROM active_rows WHERE batch=? ORDER BY n').all(batchId)
        .map(({ n,status,remote_id }) => ({ n, status: status === 'dispatching' ? 'uncertain' : status, worklogId: remote_id,
          uf: batch.rows[n].uf, issue: batch.rows[n].issue })) };
  }
  function finish(batchId, state, outcome, failedRow, reviewOutcome=null, reviewCoverage=[]) {
    transaction(() => {
      if (failedRow !== undefined) db.prepare("UPDATE active_rows SET status='failed' WHERE batch=? AND n=?").run(batchId,failedRow);
      db.prepare("UPDATE active_rows SET status='not-executed' WHERE batch=? AND status='pending'").run(batchId);
      db.prepare('UPDATE batches SET state=?,outcome=?,review_outcome=?,review_coverage=? WHERE id=?').run(state,outcome,reviewOutcome,encode(reviewCoverage),batchId);
    });
  }
  function decide(principal, { batchId, digest, decision }) {
    need(policy === 'interactive' && ['approve','reject'].includes(decision), 'APPROVAL_UNAVAILABLE');
    need(typeof batchId === 'string' && typeof digest === 'string', 'INVALID_DECISION');
    const approved = transaction(() => {
      const { batch, row } = load(principal, batchId);
      const s = settings(); const o = operator(s, principal);
      need(row.state === 'pending' && row.digest === digest && now() < batch.expiresAt &&
        s.rev === batch.configurationVersion && s.instance === batch.instance, 'STALE_OR_CONSUMED_APPROVAL');
      if (decision === 'reject') {
        db.prepare("UPDATE batches SET state='rejected' WHERE id=?").run(batchId);
        db.prepare("UPDATE active_rows SET status='not-executed' WHERE batch=?").run(batchId);
        return null;
      }
      // Conservative: only one live writer per database; any unresolved outcome blocks all writes.
      need(!db.prepare("SELECT 1 FROM batches WHERE state IN ('running','reconcile')").get(), 'RECONCILIATION_OR_BUSY');
      db.prepare("UPDATE batches SET state='running', approved_at=? WHERE id=?").run(now(),batchId);
      return { batch, s, o };
    });
    if (!approved) return receipt(principal, batchId);
    const { batch, s, o } = approved;
    const usage = budget(requestBudget);
    const saveUsage = () => db.prepare('UPDATE batches SET usage=? WHERE id=?').run(encode(usage),batchId);
    function finalize(state, outcome, failedRow) {
      let reviewOutcome = null;
      const reviewCoverage = [], groups = new Map();
      for (const {n,remote_id,status} of db.prepare("SELECT n,remote_id,status FROM active_rows WHERE batch=? AND status IN ('verified','uncertain') ORDER BY n").all(batchId)) {
        const r = batch.rows[n], ym = r.day.slice(0,7), key = encode([r.uf,ym]);
        if (!groups.has(key)) groups.set(key,{uf:r.uf,ym,items:[]});
        groups.get(key).items.push({r,logId:remote_id,status});
      }
      for (const {uf,ym,items} of groups.values()) {
        const result = {uf,month:ym,status:'verified',reason:null};
        reviewCoverage.push(result);
        try {
          const first = items[0].r;
          const account = writer(s,o,uf,first.issue,usage);
          const records = month(account,uf,ym,usage), totals = new Map(), sigs = new Set();
          for (const v of records) {
            const sig = signature(v), total = (totals.get(v.day) ?? 0) + v.seconds;
            need(!sigs.has(sig) && total <= limit, 'MONTHLY_TOTAL_OR_DUPLICATE');
            sigs.add(sig); totals.set(v.day,total);
          }
          for (const {r,logId,status} of items) {
            if (status === 'uncertain') continue;
            if (r !== first) writer(s,o,uf,r.issue,usage);
            need(same(records.find((v)=>v.id===logId),{...r,id:logId}), 'MONTHLY_READBACK_MISMATCH');
            spend(usage);
            const role = jira.role(account.ref,projectOf(r.issue));
            if (role.name === 'BA' || role.name === 'DA') {
              need(!records.some((v)=>v.issue!==r.issue && v.day===r.day && v.seconds===r.seconds &&
                v.comment.trim()===r.comment.trim()), 'POSSIBLE_WRONG_LEVEL_WORKLOG');
            }
          }
          need(!items.some(({status})=>status==='uncertain'), 'WRITE_NOT_VERIFIED');
        } catch (error) {
          result.status = 'unverified'; result.reason = failureReason(error,'MONTHLY_REVIEW_UNVERIFIED');
          reviewOutcome ??= result.reason;
        }
      }
      if (reviewOutcome) { outcome ??= reviewOutcome; state = 'reconcile'; }
      saveUsage(); finish(batchId,state,outcome,failedRow,reviewOutcome,reviewCoverage);
      return receipt(principal,batchId);
    }
    try {
      for (const r of batch.skipped ?? []) need(jira.isWorkday?.(r.day) === false, 'CALENDAR_CHANGED');
      check(s, o, batch.rows, usage);
      // Reserve worst-case synthetic adapter calls for all row checks and the postflight.
      need(usage.used + batch.rows.reduce((n,r)=>n+(r.op==='adjust'?18:17),0) <= usage.cap,
        'REQUEST_BUDGET_EXCEEDED');
    }
    catch (error) { saveUsage(); finish(batchId,'stopped',failureReason(error,'PREFLIGHT_FAILED')); return receipt(principal,batchId); }
    for (const [n,r] of batch.rows.entries()) {
      let a;
      try {
        need(now() < batch.expiresAt, 'BATCH_EXPIRED');
        check(s, o, [r], usage);
        a = writer(s, o, r.uf, r.issue, usage);
        need(now() < batch.expiresAt, 'BATCH_EXPIRED');
      } catch (error) { return finalize('stopped',failureReason(error,'ROW_PRECHECK_FAILED')); }
      spend(usage); saveUsage();
      db.prepare("UPDATE active_rows SET status='dispatching',remote_id=? WHERE batch=? AND n=?").run(r.before?.id ?? null,batchId,n);
      let remoteId = r.before?.id ?? null;
      try {
        const result = r.op === 'add' ? jira.add(a.ref, { issue:r.issue, day:r.day, seconds:r.seconds,
          comment:r.comment, start_time:r.start_time, estimate:r.estimate }) : jira.adjust(a.ref, { issue:r.issue, id:r.before.id,
          seconds:r.seconds, estimate:r.estimate });
        if (result === MOCK_NOT_APPLIED) {
          return finalize('stopped','WRITE_NOT_APPLIED',n);
        }
        need(id(result?.id) && (r.op !== 'adjust' || result.id === r.before.id), 'INVALID_WRITE_RESPONSE');
        remoteId = result.id;
        // A returned ID is a reconciliation lead, not proof of commit. Persist before GET.
        db.prepare('UPDATE active_rows SET remote_id=? WHERE batch=? AND n=?').run(remoteId,batchId,n);
        const expected = { id:remoteId, uf:r.uf, issue:r.issue, day:r.day, seconds:r.seconds, comment:r.comment, start_time:r.start_time };
        spend(usage);
        need(same(jira.get(a.ref,r.issue,remoteId),expected), 'READBACK_MISMATCH');
      } catch {
        db.prepare("UPDATE active_rows SET status='uncertain',remote_id=? WHERE batch=? AND n=?").run(remoteId,batchId,n);
        return finalize('reconcile','WRITE_NOT_VERIFIED');
      }
      db.prepare("UPDATE active_rows SET status='verified',remote_id=? WHERE batch=? AND n=?").run(remoteId,batchId,n);
    }
    return finalize('verified',null);
  }
  function modelFor(p) {
    const principal = Object.freeze({operator:p.operator,session:p.session});
    return Object.freeze({ query: (issue) => query(principal,issue), preview: (rows) => preview(principal,rows) });
  }
  function hostFor(p) {
    const principal = Object.freeze({operator:p.operator,session:p.session});
    return Object.freeze({ ledger: (batchId) => {
      const {batch,row} = load(principal,batchId); return { ...batch,digest:row.digest };
    }, decide: (choice) => decide(principal,choice), receipt: (batchId) => receipt(principal,batchId) });
  }
  return Object.freeze({ configure, modelFor, hostFor, close: () => db.close() });
}
