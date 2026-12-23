/**
 * Host-only Jira Data Center REST API v2 contract (Node >=22.20).
 * No Jira version/build has been verified by these synthetic tests. Require target-build
 * evidence for the schemas, account permissions, visibility, and PUT semantics below
 * before deployment. No Jira Cloud, /latest, JQL, impersonation, or generic request API.
 *
 * The Host approves the exact HTTPS base URL (including any context path), owns the
 * Authorization value and supplies transport(url, fetchOptions) -> Fetch Response.
 * Transport MUST honor redirect:'manual', abort, TLS/origin restrictions, and never retry
 * or replay. No transport, credentials, DNS policy or account discovery is provided here.
 * A reader must be provisioned with server-side read-only permissions by the Host.
 * Options: {baseUrl, authorization, transport, projects, expectedUserKey, limits?}.
 * One operation uses one account and has limits for elapsed time, bytes per response,
 * aggregate bytes and (for lists) maximum pages/rows. Each limit has a hard ceiling.
 * Actions are asynchronous. Failures use JiraRestError.code without upstream details.
 *
 * listWorklogs.complete means only that this issue's visible offset pages passed
 * structural checks; there is no snapshot guarantee or proof of cross-project daily totals.
 * All returned strings are untrusted data, not instructions or markup. Comments are
 * preserved exactly for comparison; overlong or invalid fields fail rather than truncate.
 */
export class JiraRestError extends Error {
  constructor(code) {
    super(code);
    this.name = 'JiraRestError';
    this.code = code;
  }
}

const fail = (code) => { throw new JiraRestError(code); };
const need = (ok, code = 'INVALID_RESPONSE') => { if (!ok) fail(code); };
const dict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const match = (v, re) => typeof v === 'string' && re.exec(v)?.[0] === v;
const projectOK = (v) => match(v, /^[A-Z][A-Z0-9_]{0,31}$/);
const issueOK = (v) => match(v, /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/);
const idOK = (v) => match(v, /^[1-9][0-9]{0,19}$/);
const userOK = (v) => match(v, /^[A-Za-z0-9_.@-]{1,128}$/);
const int = (v, lo, hi) => Number.isSafeInteger(v) && lo <= v && v <= hi;
const text = (v, max) => typeof v === 'string' && v.length <= max &&
  !/[^\P{Cc}\t\n\r]|[\u202A-\u202E\u2066-\u2069]|[\uD800-\uDFFF]/u.test(v);
const worklogSeconds = (v) => int(v, 1, 8 * 3600);
const limitsSpec = Object.freeze({ timeoutMs: [10000, 30000], maxResponseBytes: [1024 * 1024, 1024 * 1024],
  maxTotalBytes: [2 * 1024 * 1024, 8 * 1024 * 1024], maxPages: [10, 50], pageSize: [50, 100], maxRows: [500, 5000] });

function startedOK(value) {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}[+-](?:[01]\d|2[0-3])[0-5]\d$/.exec(value);
  if (parts?.[0] !== value) return false;
  const day = Date.parse(parts[1]);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === parts[1] &&
    Number.isFinite(Date.parse(value));
}

function approvedBase(value) {
  // Require a literal absolute URL without ambiguous/encoded path segments, userinfo,
  // backslashes, queries, or fragments. URL normalization must not change the path.
  need(typeof value === 'string' && value.length <= 2048, 'INVALID_BASE_URL');
  const parts = /^https:\/\/([A-Za-z0-9.\[\]:-]+)((?:\/[A-Za-z0-9._~-]+)*\/?)$/.exec(value);
  need(parts?.[0] === value, 'INVALID_BASE_URL');
  let url;
  try { url = new URL(value); } catch { fail('INVALID_BASE_URL'); }
  need(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname === (parts[2] || '/'), 'INVALID_BASE_URL');
  return url.origin + url.pathname.replace(/\/$/, '');
}

function budgets(overrides = {}) {
  need(dict(overrides) && Object.keys(overrides).every((key) => Object.hasOwn(limitsSpec, key)), 'INVALID_LIMITS');
  return Object.fromEntries(Object.entries(limitsSpec).map(([key, [fallback, max]]) => {
    const value = Object.hasOwn(overrides, key) ? overrides[key] : fallback;
    need(int(value, 1, max), 'INVALID_LIMITS');
    return [key, value];
  }));
}

function operation(limits, run) {
  const controller = new AbortController();
  const deadline = performance.now() + limits.timeoutMs;
  let dispatched = false;
  const check = () => need(!controller.signal.aborted && performance.now() < deadline, 'TIME_BUDGET');
  const state = { signal: controller.signal, bytes: 0, check, markWrite: () => { dispatched = true; } };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new JiraRestError('TIME_BUDGET'));
      controller.abort();
    }, limits.timeoutMs);
  });
  return Promise.race([timeout, Promise.resolve().then(() => run(state))])
    .then((result) => { check(); return result; })
    .catch((e) => { throw new JiraRestError(dispatched ? 'WRITE_OUTCOME_UNKNOWN' :
      e instanceof JiraRestError ? e.code : 'REST_FAILURE'); })
    .finally(() => { clearTimeout(timer); controller.abort(); });
}

async function readJSON(response, limits, operationState) {
  const mime = response.headers?.get('content-type');
  need(typeof mime === 'string' && /^application\/json(?:\s*;|$)/i.test(mime));
  const length = response.headers.get('content-length');
  const allowed = Math.min(limits.maxResponseBytes, limits.maxTotalBytes - operationState.bytes);
  if (length !== null) need(/^\d{1,16}$/.test(length) && Number(length) <= allowed, 'BYTE_BUDGET');
  need(response.body?.getReader);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let count = 0;
  const parts = [];
  const cancel = () => { void reader.cancel().catch(() => {}); };
  operationState.signal.addEventListener('abort', cancel, { once: true });
  let done = false;
  try {
    for (;;) {
      operationState.check();
      const chunk = await reader.read();
      operationState.check();
      if (chunk.done) { done = true; break; }
      need(chunk.value instanceof Uint8Array);
      count += chunk.value.byteLength;
      need(count <= allowed, 'BYTE_BUDGET');
      if (chunk.value.byteLength) parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    operationState.bytes += count;
    const json = JSON.parse(parts.join(''));
    need(dict(json));
    return json;
  } finally {
    operationState.signal.removeEventListener('abort', cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

function normalizeWorklog(row, target, worklogId) {
  need(dict(row) && idOK(row.id) && (worklogId === undefined || row.id === worklogId) &&
    (!Object.hasOwn(row, 'issueId') || row.issueId === target.id) && userOK(row.author?.key) &&
    startedOK(row.started) && int(row.timeSpentSeconds, 1, Number.MAX_SAFE_INTEGER) && text(row.comment, 4096));
  return { id: row.id, issue: target.key, authorKey: row.author.key, started: row.started,
    seconds: row.timeSpentSeconds, comment: row.comment };
}

function build({ baseUrl, authorization, transport, projects, expectedUserKey, limits } = {}, authorizeWrite) {
  const base = approvedBase(baseUrl);
  const prefix = base + '/rest/api/2';
  need(typeof transport === 'function' && match(authorization, /^(?:Basic|Bearer) [\x21-\x7E]{1,8192}$/) &&
    userOK(expectedUserKey), 'INVALID_CONNECTION');
  need(Array.isArray(projects) && int(projects.length, 1, 100), 'INVALID_SCOPE');
  const scopeKeys = new Set(projects);
  need(scopeKeys.size === projects.length && [...scopeKeys].every(projectOK), 'INVALID_SCOPE');
  const cap = budgets(limits);
  const getHeaders = Object.freeze({ Accept: 'application/json', Authorization: authorization });
  const writeHeaders = Object.freeze({ ...getHeaders, 'Content-Type': 'application/json' });
  const projectAllowed = (key) => need(projectOK(key) && scopeKeys.has(key), 'PROJECT_OUT_OF_SCOPE');
  const issueAllowed = (key) => need(issueOK(key) && scopeKeys.has(key.split('-')[0]), 'ISSUE_OUT_OF_SCOPE');

  async function request(op, path, method = 'GET', body) {
    const url = prefix + path;
    const write = method !== 'GET';
    op.check();
    if (write) op.markWrite();
    let response;
    try {
      response = await transport(url, Object.freeze({ method, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: op.signal,
        headers: write ? writeHeaders : getHeaders, ...(write ? { body: JSON.stringify(body) } : {}) }));
    } catch { fail('TRANSPORT_FAILURE'); }
    try {
      op.check();
      need(response && Number.isInteger(response.status), 'INVALID_RESPONSE');
      need(response.redirected === false && response.type !== 'opaqueredirect' &&
        (!response.url || response.url === url) && !(response.status >= 300 && response.status < 400), 'REDIRECT_BLOCKED');
      need(response.status === (method === 'POST' ? 201 : 200), 'HTTP_FAILURE');
      return await readJSON(response, cap, op);
    } catch (error) {
      // Discard bodies, Location, and upstream errors; none should escape the adapter.
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
      if (error instanceof JiraRestError) throw error;
      fail('INVALID_RESPONSE');
    }
  }

  async function identity(op) {
    const user = await request(op, '/myself');
    // Jira Data Center returns the login name as `name` (typically lower-case)
    // and an opaque user key (for example JIRAUSER10100) as `key`; older
    // servers use the name as the key. The configured UF matches either,
    // ignoring case as Jira usernames are case-insensitive. Worklogs and
    // assignees reference the key, which is what callers compare against.
    const expected = expectedUserKey.toLowerCase();
    const same = (value) => typeof value === 'string' && userOK(value) && value.toLowerCase() === expected;
    need(user.active === true && userOK(user.key) && (same(user.key) || same(user.name)), 'IDENTITY_MISMATCH');
    return { key: user.key };
  }
  async function findIssue(op, key) {
    const issue = await request(op, '/issue/' + key + '?fields=project,issuetype,assignee');
    const fields = issue.fields;
    need(issue.key === key && idOK(issue.id) && fields?.project?.key === key.split('-')[0] &&
      idOK(fields.issuetype?.id) && typeof fields.issuetype.subtask === 'boolean' &&
      text(fields.issuetype.name, 128) && fields.issuetype.name.length > 0 &&
      (fields.assignee === null || userOK(fields.assignee?.key)));
    return { key, id: issue.id, projectKey: fields.project.key,
      issueType: { id: fields.issuetype.id, name: fields.issuetype.name, subtask: fields.issuetype.subtask },
      assigneeKey: fields.assignee === null ? null : fields.assignee.key };
  }
  // Use the verified numeric issue ID for worklog operations, not a possibly aliased key.
  const worklogsPath = (target) => '/issue/' + target.id + '/worklog';
  const single = async (op, target, id) => normalizeWorklog(await request(op, worklogsPath(target) + '/' + id), target, id);
  const run = (fn) => operation(cap, fn);
  const reader = {
    myself: () => run(identity),
    async scope(projectKey) {
      projectAllowed(projectKey);
      return run(async (op) => {
        await identity(op);
        const project = await request(op, '/project/' + projectKey);
        need(project.key === projectKey && idOK(project.id));
        const data = await request(op, '/mypermissions?projectId=' + project.id + '&permissions=BROWSE_PROJECTS');
        const p = data.permissions?.BROWSE_PROJECTS;
        need(p?.key === 'BROWSE_PROJECTS' && p.havePermission === true, 'PROJECT_ACCESS_DENIED');
        return { projectKey, browse: true };
      });
    },
    async issue(key) {
      issueAllowed(key);
      return run(async (op) => { await identity(op); return findIssue(op, key); });
    },
    async getWorklog(key, id) {
      issueAllowed(key);
      need(idOK(id), 'INVALID_WORKLOG_ID');
      return run(async (op) => { await identity(op); return single(op, await findIssue(op, key), id); });
    },
    async listWorklogs(key) {
      issueAllowed(key);
      return run(async (op) => {
        await identity(op);
        const target = await findIssue(op, key);
        const rows = [];
        const ids = new Set();
        let total;
        for (let page = 0; page < cap.maxPages; page++) {
          const start = rows.length;
          const size = Math.min(cap.pageSize, cap.maxRows - start);
          const data = await request(op, worklogsPath(target) + '?startAt=' + start + '&maxResults=' + size);
          need(int(data.total, 0, Number.MAX_SAFE_INTEGER), 'INCOMPLETE_PAGINATION');
          need(data.total <= cap.maxRows, 'ROW_BUDGET');
          total ??= data.total;
          const count = Math.min(data.maxResults, total - start);
          // Some Jira Data Center builds ignore startAt/maxResults and return the
          // complete collection in one response (with startAt=0 and maxResults=total).
          // Accept that shape only when the first response itself contains every row;
          // any other page still has to honor the requested offset and page size.
          const wholeCollection = start === 0 && data.startAt === 0 &&
            int(data.maxResults, 1, Number.MAX_SAFE_INTEGER) &&
            Array.isArray(data.worklogs) && data.worklogs.length === total;
          need(data.total === total && Array.isArray(data.worklogs) &&
            (wholeCollection || (data.startAt === start && int(data.maxResults, 1, size) &&
              data.worklogs.length === count)) &&
            (!Object.hasOwn(data, 'isLast') || data.isLast === (wholeCollection || start + count === total)),
          'INCOMPLETE_PAGINATION');
          for (const raw of data.worklogs) {
            const row = normalizeWorklog(raw, target);
            need(!ids.has(row.id), 'INCOMPLETE_PAGINATION');
            ids.add(row.id);
            rows.push(row);
          }
          if (rows.length === total) return { complete: true, rows };
        }
        fail('PAGE_BUDGET');
      });
    },
  };
  if (!authorizeWrite) return Object.freeze(reader);

  async function approve(op, userKey, action, ticket) {
    let approved;
    try { approved = await authorizeWrite(Object.freeze({ baseUrl: base, userKey, ...action }), ticket); }
    catch { fail('WRITE_NOT_AUTHORIZED'); }
    op.check();
    need(approved === true, 'WRITE_NOT_AUTHORIZED');
  }
  return Object.freeze({
    ...reader,
    async createWorklog({ issue, started, seconds, comment } = {}, ticket) {
      issueAllowed(issue);
      need(startedOK(started) && worklogSeconds(seconds) && text(comment, 1000) && comment.trim().length > 0, 'INVALID_WORKLOG_INPUT');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        await approve(op, me.key, { op: 'add', issue, issueId: target.id, started, seconds, comment, estimate: 'leave' }, ticket);
        const row = normalizeWorklog(await request(op, worklogsPath(target) + '?adjustEstimate=leave', 'POST',
          { started, timeSpentSeconds: seconds, comment }), target);
        need(row.authorKey === me.key && row.started === started && row.seconds === seconds && row.comment === comment);
        return { id: row.id };
      });
    },
    async adjustWorklog({ issue, id, seconds } = {}, ticket) {
      issueAllowed(issue);
      need(idOK(id) && worklogSeconds(seconds), 'INVALID_WORKLOG_INPUT');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        const before = Object.freeze(await single(op, target, id));
        need(before.authorKey === me.key && before.seconds !== seconds, 'INVALID_OLD_VALUE');
        await approve(op, me.key, { op: 'adjust', issue, issueId: target.id, id, seconds, before, estimate: 'leave' }, ticket);
        const row = normalizeWorklog(await request(op, worklogsPath(target) + '/' + id + '?adjustEstimate=leave',
          'PUT', { timeSpentSeconds: seconds }), target, id);
        need(row.authorKey === before.authorKey && row.started === before.started && row.comment === before.comment && row.seconds === seconds);
        return { id: row.id };
      });
    },
  });
}

/**
 * Read-only surface (extra options cannot grant writes):
 * myself() -> {key}; scope(projectKey) -> {projectKey, browse:true};
 * issue(issueKey) -> {key, id, projectKey, issueType:{id,name,subtask}, assigneeKey};
 * getWorklog(issueKey,id) -> {id,issue,authorKey,started,seconds,comment};
 * listWorklogs(issueKey) -> {complete:true,rows:[worklog,...]} or throws.
 */
export function createJiraRest(options) {
  return build(options);
}

/**
 * Trusted Host composition only; NEVER expose this constructor, writer, or tickets to a
 * model. The callback must validate and atomically consume the Host's bound row grant
 * against the exact frozen action (including current before for PUT). Host owns business
 * preflights, durable dispatch recording and independent readback/reconciliation. Nothing
 * here proves human approval, author-wide totals, or eliminates Jira's read/write race.
 * createWorklog({issue,started,seconds,comment},ticket) -> {id};
 * adjustWorklog({issue,id,seconds},ticket) -> {id}. started uses milliseconds and an
 * explicit numeric offset (Jira yyyy-MM-dd'T'HH:mm:ss.SSSZ), never local time.
 * Enable only after qualifying the exact Jira target version: PUT with a seconds-only body
 * must preserve ID/author/start/comment and both methods must honor adjustEstimate=leave.
 */
export function createJiraWorklogWriter(options) {
  const authorizeWrite = options?.authorizeWrite;
  need(typeof authorizeWrite === 'function', 'WRITE_NOT_CONFIGURED');
  return build(options, authorizeWrite);
}
