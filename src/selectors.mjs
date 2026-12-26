// Selection-set resolution shared by worklog query and write previews.
// Every selector is resolved to concrete issues before a plan is frozen; the
// plan stores the resolved keys, never the selector.

export class SelectorError extends Error {
  constructor(code) { super(code); this.name = 'SelectorError'; this.code = code; }
}

export const TREE_FIELDS = ['summary', 'issuetype', 'status', 'assignee', 'parent', 'subtasks', 'timetracking'];
const CHUNK = 50;
const KEY = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/;
const PROJECT = /^[A-Z][A-Z0-9_]{0,31}$/;
const fail = (code) => { throw new SelectorError(code); };

const listOf = (value) => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  return String(value).split(',').map((x) => x.trim()).filter(Boolean);
};

function chunks(items, size = CHUNK) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
const quote = (key) => {
  if (!KEY.test(key)) fail('INVALID_SELECTOR');
  return key;
};
const keyList = (keys) => [...new Set(keys)].sort().join(', ');

export function createScope({ issues, epicOf, relation }) {
  const map = new Map(issues.map((issue) => [issue.key, issue]));
  return {
    issues,
    epicOf,
    relation,
    get keys() { return issues.map((i) => i.key); },
    get size() { return issues.length; },
    has: (key) => map.has(key),
    get: (key) => map.get(key),
    relationOf: (key) => relation[key] ?? '',
    epicOfKey: (key) => epicOf[key] ?? '',
    describe() {
      const by = {};
      for (const key of Object.keys(relation)) by[relation[key]] = (by[relation[key]] ?? 0) + 1;
      return `${issues.length} 个 Issue（${Object.entries(by).sort().map(([k, v]) => `${k}=${v}`).join(', ') || '无'}）`;
    },
  };
}

async function expandEpics(reader, epicKeys, fields, epicLinkField, epicOf, relation, issues, errors) {
  const wanted = epicKeys.map((k) => k.trim()).filter(Boolean);
  if (!wanted.length) return;
  for (const key of wanted) quote(key);
  const queryFields = epicLinkField && !fields.includes(epicLinkField) ? [...fields, epicLinkField] : fields;
  const found = [];
  for (const chunk of chunks([...new Set(wanted)])) {
    const result = await reader.search(`issuekey in (${keyList(chunk)})`, { fields: queryFields, maxResults: 50 });
    for (const issue of result.issues) {
      issues.set(issue.key, issue);
      epicOf[issue.key] = issue.key;
      relation[issue.key] = 'epic';
      found.push(issue.key);
    }
  }
  const missing = [...new Set(wanted)].filter((k) => !found.includes(k));
  if (missing.length) errors.push({ code: 'EPIC_NOT_FOUND', keys: missing });
  if (!found.length) return;

  const children = [];
  for (const chunk of chunks(found)) {
    const list = keyList(chunk);
    let result;
    try {
      result = await reader.search(`("Epic Link" in (${list}) OR parent in (${list}))`, { fields: queryFields, maxResults: 50 });
    } catch {
      result = await reader.search(`parent in (${list})`, { fields: queryFields, maxResults: 50 });
    }
    for (const issue of result.issues) {
      issues.set(issue.key, issue);
      relation[issue.key] = relation[issue.key] ?? 'child';
      const f = issue.fields ?? {};
      let epic = '';
      if (epicLinkField) {
        const val = f[epicLinkField];
        if (typeof val === 'string' && val) epic = val;
        else if (val && typeof val === 'object' && (val.key || val.id)) epic = String(val.key ?? val.id);
      }
      if (!epic) {
        const parent = f.parent?.key ?? '';
        if (epicOf[parent]) epic = parent;
        else if (chunk.length === 1) epic = chunk[0];
      }
      epicOf[issue.key] = epic;
      if (relation[issue.key] === 'child') children.push(issue.key);
    }
  }
  for (const chunk of chunks(children)) {
    const list = keyList(chunk);
    try {
      const result = await reader.search(`parent in (${list})`, { fields, maxResults: 50 });
      for (const issue of result.issues) {
        if (issues.has(issue.key)) continue;
        issues.set(issue.key, issue);
        relation[issue.key] = 'subtask';
        epicOf[issue.key] = epicOf[issue.fields?.parent?.key ?? ''] ?? '';
      }
    } catch {
      errors.push({ code: 'SUBTASK_EXPANSION_FAILED' });
    }
  }
}

export async function resolveScope(reader, input = {}, { fields = TREE_FIELDS, epicLinkField = null, maxTotal = 1000 } = {}) {
  const allowed = ['keys', 'epics', 'jql', 'project', 'status', 'extraJql', 'author', 'from', 'to', 'uf', 'by', 'full', 'export', 'allowWeekdayFallback'];
  const keys = listOf(input.keys);
  const epics = listOf(input.epics);
  const jql = typeof input.jql === 'string' && input.jql.trim() ? input.jql.trim() : null;
  const project = input.project ? String(input.project).trim() : null;
  const extra = typeof input.extraJql === 'string' && input.extraJql.trim() ? input.extraJql.trim() : null;
  if (!keys.length && !epics.length && !jql && !project) fail('SELECTOR_REQUIRED');
  if (project && !PROJECT.test(project)) fail('INVALID_SELECTOR');
  for (const k of keys) quote(k);

  const issues = new Map();
  const epicOf = {};
  const relation = {};
  const errors = [];
  if (epics.length) await expandEpics(reader, epics, fields, epicLinkField, epicOf, relation, issues, errors);

  if (keys.length) {
    for (const chunk of chunks([...new Set(keys)])) {
      const result = await reader.search(`issuekey in (${keyList(chunk)})`, { fields, maxResults: 50 });
      for (const issue of result.issues) {
        if (!issues.has(issue.key)) { issues.set(issue.key, issue); relation[issue.key] = 'direct'; epicOf[issue.key] = ''; }
      }
    }
  }
  const clauses = [];
  if (jql && extra) clauses.push([`(${jql}) AND (${extra})`]);
  else if (jql) clauses.push([`(${jql})`]);
  else if (extra) clauses.push([`(${extra})`]);
  if (project) {
    let clause = `project = ${project}`;
    if (input.status) {
      if (typeof input.status !== 'string' || input.status.length > 128) fail('INVALID_SELECTOR');
      clause += ` AND status = "${input.status.replace(/"/g, '\\"')}"`;
    }
    clauses.push([clause]);
  }
  const searchJql = clauses.map(([c]) => c).join(' OR ');
  if (searchJql) {
    const result = await reader.search(searchJql, { fields, maxResults: 50, maxTotal });
    for (const issue of result.issues) {
      if (!issues.has(issue.key)) { issues.set(issue.key, issue); relation[issue.key] = 'direct'; epicOf[issue.key] = ''; }
    }
  }
  if (!issues.size) {
    if (errors.length) fail('EPIC_NOT_FOUND');
    fail('SELECTOR_EMPTY');
  }
  return { scope: createScope({ issues: [...issues.values()], epicOf, relation }), errors };
}