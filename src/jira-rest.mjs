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
  const parts = /^(https?):\/\/([A-Za-z0-9.\[\]:-]+)((?:\/[A-Za-z0-9._~-]+)*\/?)$/.exec(value);
  need(parts?.[0] === value, 'INVALID_BASE_URL');
  let url;
  try { url = new URL(value); } catch { fail('INVALID_BASE_URL'); }
  need((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname === (parts[3] || '/'), 'INVALID_BASE_URL');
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
    .catch((e) => {
      const error = new JiraRestError(dispatched ? 'WRITE_OUTCOME_UNKNOWN' : e instanceof JiraRestError ? e.code : 'REST_FAILURE');
      if (typeof e?.status === 'number') error.status = e.status;
      if (typeof e?.causeCode === 'string') error.causeCode = e.causeCode;
      throw error;
    })
    .finally(() => { clearTimeout(timer); controller.abort(); });
}

async function readJSON(response, limits, operationState, { allowArray = false } = {}) {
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
    need(allowArray ? (Array.isArray(json) || dict(json)) : dict(json));
    return json;
  } finally {
    operationState.signal.removeEventListener('abort', cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

function normalizeWorklog(row, target, worklogId, withDisplay = false) {
  need(dict(row) && idOK(row.id) && (worklogId === undefined || row.id === worklogId) &&
    (!Object.hasOwn(row, 'issueId') || row.issueId === target.id) && userOK(row.author?.key) &&
    startedOK(row.started) && int(row.timeSpentSeconds, 1, Number.MAX_SAFE_INTEGER) &&
    (row.comment === undefined || text(row.comment, 4096)));
  const authorName = typeof row.author?.name === 'string' && row.author.name.length <= 128 ? row.author.name : null;
  const base = { id: row.id, issue: target.key, authorKey: row.author.key, authorName, started: row.started,
    seconds: row.timeSpentSeconds, comment: typeof row.comment === 'string' ? row.comment : '' };
  if (!withDisplay) return base;
  const display = row.author?.displayName;
  return { ...base, authorDisplay: typeof display === 'string' && display.length <= 128 ? display : null };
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

  async function request(op, path, method = 'GET', body, expectStatus, { allowArray = false } = {}) {
    const url = prefix + path;
    const write = method !== 'GET';
    op.check();
    if (write) op.markWrite();
    let response;
    try {
      response = await transport(url, Object.freeze({ method, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: op.signal,
        headers: write ? writeHeaders : getHeaders, ...(write ? { body: JSON.stringify(body) } : {}) }));
    } catch (err) {
      const code = String(err?.cause?.code ?? err?.code ?? '');
      const error = new JiraRestError('TRANSPORT_FAILURE');
      if (/CERT|TLS|SSL|SELF_SIGNED|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(code)) error.causeCode = 'TLS_ERROR';
      else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') error.causeCode = 'DNS_ERROR';
      else if (code === 'ECONNREFUSED') error.causeCode = 'CONNECTION_REFUSED';
      else if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') error.causeCode = 'TIMEOUT';
      throw error;
    }
    try {
      op.check();
      need(response && Number.isInteger(response.status), 'INVALID_RESPONSE');
      need(response.redirected === false && response.type !== 'opaqueredirect' &&
        (!response.url || response.url === url) && !(response.status >= 300 && response.status < 400), 'REDIRECT_BLOCKED');
      if (response.status !== (expectStatus ?? (method === 'POST' ? 201 : 200))) {
        const error = new JiraRestError('HTTP_FAILURE');
        error.status = response.status;
        throw error;
      }
      if (response.status === 204) { op.check(); return null; }
      return await readJSON(response, cap, op, { allowArray });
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
    // servers use the name as the key. The configured UF matches key, name,
    // or emailAddress (case-insensitive).
    const expected = expectedUserKey.toLowerCase();
    const same = (value) => typeof value === 'string' && userOK(value) && value.toLowerCase() === expected;
    need(user.active === true && userOK(user.key) && (same(user.key) || same(user.name) || same(user.emailAddress)), 'IDENTITY_MISMATCH');
    return { key: user.key };
  }
  async function findIssue(op, key) {
    const issue = await request(op, '/issue/' + key + '?fields=project,issuetype,assignee,summary,status,resolution');
    const fields = issue.fields;
    need(issue.key === key && idOK(issue.id) && fields?.project?.key === key.split('-')[0] &&
      idOK(fields.issuetype?.id) && typeof fields.issuetype.subtask === 'boolean' &&
      text(fields.issuetype.name, 128) && fields.issuetype.name.length > 0 &&
      (fields.assignee === null || userOK(fields.assignee?.key)));
    const optionalName = (v, max) => (v === undefined || v === null ? null :
      (dict(v) && (v.name === undefined || text(v.name, max)) ? (typeof v.name === 'string' ? v.name : null) : fail('INVALID_RESPONSE')));
    need(fields.summary === undefined || text(fields.summary, 1024), 'INVALID_RESPONSE');
    return { key, id: issue.id, projectKey: fields.project.key,
      issueType: { id: fields.issuetype.id, name: fields.issuetype.name, subtask: fields.issuetype.subtask },
      assigneeKey: fields.assignee === null ? null : fields.assignee.key,
      summary: typeof fields.summary === 'string' ? fields.summary : null,
      status: optionalName(fields.status, 64), resolution: optionalName(fields.resolution, 64) };
  }
  // Use the verified numeric issue ID for worklog operations, not a possibly aliased key.
  const worklogsPath = (target) => '/issue/' + target.id + '/worklog';
  const single = async (op, target, id) => normalizeWorklog(await request(op, worklogsPath(target) + '/' + id), target, id);
  const run = (fn) => operation(cap, fn);
  const fieldName = (v) => match(v, /^[A-Za-z][A-Za-z0-9_]{0,63}$/) || match(v, /^customfield_[1-9][0-9]{0,9}$/);
  const fieldList = (v) => Array.isArray(v) && v.length >= 1 && v.length <= 60 && v.every(fieldName);
  function normalizeTransition(tr) {
    need(dict(tr) && idOK(tr.id) && text(tr.name, 256) && text(tr.to?.name, 128), 'INVALID_RESPONSE');
    const screen = tr.fields === undefined ? {} : (dict(tr.fields) ? tr.fields : fail('INVALID_RESPONSE'));
    const names = Object.keys(screen);
    need(names.length <= 60 && names.every((k) => typeof k === 'string' && k.length <= 128), 'INVALID_RESPONSE');
    const required = names.filter((k) => screen[k]?.required === true);
    return { id: tr.id, name: tr.name, toName: tr.to.name, fields: names, required };
  }
  // Shared offset-paginated JQL search loop. `scoped` enforces the Allowed_Projects
  // assertion; only the read-only worklog aggregate passes scoped:false.
  async function paginate(op, jql, fields, { maxResults, maxTotal, scoped }) {
    const out = [];
    const seen = new Set();
    let total;
    for (let page = 0; page < cap.maxPages; page++) {
      const start = out.length;
      const size = Math.min(maxResults, cap.pageSize, cap.maxRows - start);
      need(size >= 1, 'ROW_BUDGET');
      const query = '/search?jql=' + encodeURIComponent(jql) + '&startAt=' + start + '&maxResults=' + size +
        '&validateQuery=false' + (fields.length ? '&fields=' + encodeURIComponent(fields.join(',')) : '');
      const data = await request(op, query);
      need(dict(data) && int(data.startAt, 0, Number.MAX_SAFE_INTEGER) && int(data.maxResults, 1, Number.MAX_SAFE_INTEGER) &&
        int(data.total, 0, Number.MAX_SAFE_INTEGER) && Array.isArray(data.issues), 'INVALID_RESPONSE');
      need(data.total <= maxTotal, 'ROW_BUDGET');
      total ??= data.total;
      need(data.total === total && data.startAt === start, 'INCOMPLETE_PAGINATION');
      const count = Math.min(data.maxResults, total - start);
      need(data.issues.length === count, 'INCOMPLETE_PAGINATION');
      for (const raw of data.issues) {
        need(dict(raw) && issueOK(raw.key) && idOK(raw.id) && dict(raw.fields), 'INVALID_RESPONSE');
        if (scoped) need(scopeKeys.has(raw.key.split('-')[0]), 'ISSUE_OUT_OF_SCOPE');
        need(!seen.has(raw.key), 'INCOMPLETE_PAGINATION');
        seen.add(raw.key);
        out.push({ key: raw.key, id: raw.id, fields: raw.fields });
      }
      if (out.length === total) return { total, issues: out };
      need(data.issues.length > 0, 'INCOMPLETE_PAGINATION');
    }
    fail('PAGE_BUDGET');
  }
  // Strict read of one issue's complete worklog list (no scope assertion; the caller
  // decides). Used by listWorklogs and by the read-only aggregate.
  async function worklogPages(op, target, display = false) {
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
        const row = normalizeWorklog(raw, target, undefined, display);
        need(!ids.has(row.id), 'INCOMPLETE_PAGINATION');
        ids.add(row.id);
        rows.push(row);
      }
      if (rows.length === total) return rows;
    }
    fail('PAGE_BUDGET');
  }
  const reader = {
    myself: () => run(identity),
    async scope(projectKey) {
      projectAllowed(projectKey);
      return run(async (op) => {
        await identity(op);
        const project = await request(op, '/project/' + projectKey);
        need(project.key === projectKey && idOK(project.id));
        let data;
        try {
          data = await request(op, '/mypermissions?projectId=' + project.id + '&permissions=BROWSE_PROJECTS');
        } catch (error) {
          // Older Jira Server/DC builds reject the `permissions` query parameter with 400.
          if (error instanceof JiraRestError && error.code === 'HTTP_FAILURE' && error.status === 400) {
            data = await request(op, '/mypermissions?projectId=' + project.id);
          } else {
            throw error;
          }
        }
        const p = data.permissions?.BROWSE_PROJECTS;
        need(p?.key === 'BROWSE_PROJECTS' && p.havePermission === true, 'PROJECT_ACCESS_DENIED');
        return { projectKey, browse: true };
      });
    },
    async listFields() {
      return run(async (op) => {
        await identity(op);
        const data = await request(op, '/field', 'GET', undefined, 200, { allowArray: true });
        need(Array.isArray(data), 'INVALID_RESPONSE');
        return data.filter(dict).map((f) => ({
          id: typeof f.id === 'string' ? f.id : '',
          name: typeof f.name === 'string' ? f.name : '',
          custom: f.custom === true,
          schema: dict(f.schema) ? f.schema : null,
        })).filter((f) => f.id);
      });
    },
    async listProjects() {
      return run(async (op) => {
        await identity(op);
        const data = await request(op, '/project', 'GET', undefined, 200, { allowArray: true });
        need(Array.isArray(data), 'INVALID_RESPONSE');
        return data.filter(dict).map((p) => ({
          key: typeof p.key === 'string' ? p.key : '',
          name: typeof p.name === 'string' ? p.name : '',
        })).filter((p) => projectOK(p.key));
      });
    },
    async createmeta(projectKey) {
      projectAllowed(projectKey);
      return run(async (op) => {
        await identity(op);
        const data = await request(op, '/issue/createmeta?projectKeys=' + encodeURIComponent(projectKey) + '&expand=projects.issuetypes.fields');
        need(dict(data) && Array.isArray(data.projects), 'INVALID_RESPONSE');
        return data.projects;
      });
    },
    async issue(key) {
      issueAllowed(key);
      return run(async (op) => { await identity(op); return findIssue(op, key); });
    },
    async issueFields(key, fields) {
      issueAllowed(key);
      need(fieldList(fields), 'INVALID_FIELDS');
      return run(async (op) => {
        await identity(op);
        const issue = await request(op, '/issue/' + key + '?fields=' + encodeURIComponent(fields.join(',')));
        need(dict(issue) && issue.key === key && idOK(issue.id) && dict(issue.fields), 'INVALID_RESPONSE');
        return { key: issue.key, id: issue.id, fields: issue.fields };
      });
    },
    async search(jql, { fields = [], maxResults = 50, maxTotal = 500 } = {}) {
      need(typeof jql === 'string' && jql.length > 0 && jql.length <= 8000 && text(jql, 8000), 'INVALID_JQL');
      need(Array.isArray(fields) && fields.length <= 60 && fields.every(fieldName), 'INVALID_FIELDS');
      need(int(maxResults, 1, cap.pageSize) && int(maxTotal, 1, 5000), 'INVALID_LIMITS');
      return run(async (op) => {
        await identity(op);
        const { total, issues } = await paginate(op, jql, fields, { maxResults, maxTotal, scoped: true });
        return { complete: true, total, issues };
      });
    },
    async transitions(key) {
      issueAllowed(key);
      return run(async (op) => {
        await identity(op);
        const target = await findIssue(op, key);
        const data = await request(op, '/issue/' + target.id + '/transitions?expand=transitions.fields');
        need(dict(data) && Array.isArray(data.transitions) && data.transitions.length <= 100, 'INVALID_RESPONSE');
        return data.transitions.map(normalizeTransition);
      });
    },
    async getWorklog(key, id) {
      issueAllowed(key);
      need(idOK(id), 'INVALID_WORKLOG_ID');
      return run(async (op) => { await identity(op); return single(op, await findIssue(op, key), id); });
    },
    async getComment(key, id) {
      issueAllowed(key);
      need(idOK(id), 'INVALID_ISSUE_INPUT');
      return run(async (op) => {
        await identity(op);
        const target = await findIssue(op, key);
        const raw = await request(op, '/issue/' + target.id + '/comment/' + id);
        need(dict(raw) && idOK(raw.id) && raw.id === id && typeof raw.body === 'string', 'INVALID_RESPONSE');
        return { id: raw.id, body: raw.body, authorKey: typeof raw.author?.key === 'string' ? raw.author.key : null };
      });
    },
    async listWorklogs(key, { display = false } = {}) {
      issueAllowed(key);
      return run(async (op) => {
        await identity(op);
        const target = await findIssue(op, key);
        return { complete: true, rows: await worklogPages(op, target, display) };
      });
    },
  };
  // Read-only, cross-project aggregate. It is attached to the reader only and is not
  // part of the writer surface. It skips issueAllowed/scopeKeys on purpose: results are
  // reduced to {issueKey, authorKey, started, seconds} so no summaries or comments leave.
  const aggregate = {
    async searchWorklogAggregate(jql, { maxResults = 50, maxTotal = 500 } = {}) {
      need(typeof jql === 'string' && jql.length > 0 && jql.length <= 8000 && text(jql, 8000), 'INVALID_JQL');
      need(int(maxResults, 1, cap.pageSize) && int(maxTotal, 1, 5000), 'INVALID_LIMITS');
      return run(async (op) => {
        await identity(op);
        const { total, issues } = await paginate(op, jql, ['worklog'], { maxResults, maxTotal, scoped: false });
        const worklogs = [];
        for (const issue of issues) {
          const wl = issue.fields.worklog;
          need(dict(wl) && Array.isArray(wl.worklogs) && int(wl.total, 0, Number.MAX_SAFE_INTEGER) &&
            wl.worklogs.length <= wl.total, 'INVALID_RESPONSE');
          const target = { key: issue.key, id: issue.id };
          let rows;
          if (wl.total > wl.worklogs.length) rows = await worklogPages(op, target);
          else {
            const ids = new Set();
            rows = wl.worklogs.map((raw) => {
              const row = normalizeWorklog(raw, target);
              need(!ids.has(row.id), 'INCOMPLETE_PAGINATION');
              ids.add(row.id);
              return row;
            });
          }
          for (const row of rows) worklogs.push({ issueKey: issue.key, authorKey: row.authorKey, started: row.started, seconds: row.seconds });
        }
        return { complete: true, total, worklogs };
      });
    },
  };
  if (!authorizeWrite) return Object.freeze({ ...reader, ...aggregate });

  async function approve(op, userKey, action, ticket) {
    let approved;
    try { approved = await authorizeWrite(Object.freeze({ baseUrl: base, userKey, ...action }), ticket); }
    catch { fail('WRITE_NOT_AUTHORIZED'); }
    op.check();
    need(approved === true, 'WRITE_NOT_AUTHORIZED');
  }
  return Object.freeze({
    ...reader,
    async createWorklog({ issue, started, seconds, comment, allowEmptyComment = false } = {}, ticket) {
      issueAllowed(issue);
      need(startedOK(started) && worklogSeconds(seconds) && text(comment, 1000) &&
        (allowEmptyComment ? true : comment.trim().length > 0), 'INVALID_WORKLOG_INPUT');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        await approve(op, me.key, { op: 'add', issue, issueId: target.id, started, seconds, comment, estimate: 'leave', restore: allowEmptyComment }, ticket);
        const row = normalizeWorklog(await request(op, worklogsPath(target) + '?adjustEstimate=leave', 'POST',
          { started, timeSpentSeconds: seconds, ...(comment ? { comment } : {}) }), target);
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
        need(before.seconds !== seconds, 'INVALID_OLD_VALUE');
        await approve(op, me.key, { op: 'adjust', issue, issueId: target.id, id, seconds, before, estimate: 'leave' }, ticket);
        const row = normalizeWorklog(await request(op, worklogsPath(target) + '/' + id + '?adjustEstimate=leave',
          'PUT', { started: before.started, comment: before.comment, timeSpentSeconds: seconds }), target, id);
        need(row.authorKey === before.authorKey && row.started === before.started && row.comment === before.comment && row.seconds === seconds);
        return { id: row.id };
      });
    },
    async deleteWorklog({ issue, id } = {}, ticket) {
      issueAllowed(issue);
      need(idOK(id), 'INVALID_WORKLOG_ID');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        const before = Object.freeze(await single(op, target, id));
        need(before.id === id, 'INVALID_OLD_VALUE');
        await approve(op, me.key, { op: 'delete', issue, issueId: target.id, id, before, estimate: 'leave' }, ticket);
        await request(op, worklogsPath(target) + '/' + id + '?adjustEstimate=leave', 'DELETE', undefined, 204);
        return { id, deleted: true };
      });
    },
    async createIssue({ fields } = {}, ticket) {
      need(dict(fields) && JSON.stringify(fields).length <= 65_536, 'INVALID_ISSUE_INPUT');
      const projectKey = fields.project?.key;
      need(projectOK(projectKey), 'PROJECT_OUT_OF_SCOPE');
      projectAllowed(projectKey);
      return run(async (op) => {
        const me = await identity(op);
        await approve(op, me.key, { op: 'create', project: projectKey, payload: fields }, ticket);
        const created = await request(op, '/issue', 'POST', { fields }, 201);
        need(dict(created) && issueOK(created.key) && idOK(created.id) && created.key.split('-')[0] === projectKey, 'INVALID_RESPONSE');
        return { key: created.key, id: created.id };
      });
    },
    async addComment({ issue, body } = {}, ticket) {
      issueAllowed(issue);
      need(text(body, 16_384) && body.trim().length > 0, 'INVALID_ISSUE_INPUT');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        await approve(op, me.key, { op: 'comment', issue, issueId: target.id, body }, ticket);
        const created = await request(op, '/issue/' + target.id + '/comment', 'POST', { body }, 201);
        need(dict(created) && idOK(created.id), 'INVALID_RESPONSE');
        return { id: created.id, issue };
      });
    },
    async updateIssue({ issue, fields } = {}, ticket) {
      issueAllowed(issue);
      need(dict(fields) && JSON.stringify(fields).length <= 65_536, 'INVALID_ISSUE_INPUT');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        await approve(op, me.key, { op: 'update', issue, issueId: target.id, payload: fields }, ticket);
        await request(op, '/issue/' + target.id, 'PUT', { fields }, 204);
        return { key: issue, id: target.id };
      });
    },
    async doTransition({ issue, transitionId, fields } = {}, ticket) {
      issueAllowed(issue);
      need(idOK(transitionId), 'INVALID_TRANSITION');
      need(fields === undefined || (dict(fields) && JSON.stringify(fields).length <= 16_384), 'INVALID_TRANSITION');
      return run(async (op) => {
        const me = await identity(op);
        const target = await findIssue(op, issue);
        await approve(op, me.key, { op: 'transition', issue, issueId: target.id, transitionId, payload: fields ?? null }, ticket);
        await request(op, '/issue/' + target.id + '/transitions', 'POST',
          { transition: { id: transitionId }, ...(fields && Object.keys(fields).length ? { fields } : {}) }, 204);
        return { key: issue, transitionId };
      });
    },
  });
}

/**
 * Read-only surface (extra options cannot grant writes):
 * myself() -> {key}; scope(projectKey) -> {projectKey, browse:true};
 * issue(issueKey) -> {key, id, projectKey, issueType:{id,name,subtask}, assigneeKey};
 * getWorklog(issueKey,id) -> {id,issue,authorKey,started,seconds,comment};
 * listWorklogs(issueKey) -> {complete:true,rows:[worklog,...]} or throws;
 * searchWorklogAggregate(jql) -> {complete:true,total,worklogs:[{issueKey,authorKey,started,seconds}]}
 * is reader-only (absent from the writer), skips the project-scope assertion and drops
 * summaries and comments, so the Host can total an author's time across visible projects.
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
