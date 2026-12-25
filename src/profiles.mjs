import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Local-only Jira instance/project metadata (custom field ids, option mappings,
// clone copy fields, workflow chain). Real values never enter the repository;
// an absent file yields an empty, safe profile set.

export class ProfileError extends Error {
  constructor(code) { super(code); this.name = 'ProfileError'; this.code = code; }
}

const MAX = 512 * 1024;
const CF = /^customfield_[1-9][0-9]{0,9}$/;
const PROJECT = /^[A-Z][A-Z0-9_]{0,31}$/;
const LOGICAL = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const TZ = /^[+-](?:[01]\d|2[0-3])[0-5]\d$/;
const UF = /^[A-Za-z0-9_-]{1,64}$/;
const STANDARD = new Set(['summary', 'description', 'assignee', 'priority', 'components', 'labels', 'timetracking', 'issuetype', 'project', 'parent']);
export const KINDS = ['id_value_fields', 'picker_fields', 'multi_user_fields', 'number_fields', 'sprint_fields', 'date_fields', 'raw_fields'];
const ROLES = ['BA', 'DA', 'DEV', 'QA', 'PM', 'OTHER'];
// Clone copy/drop lists also accept raw customfield ids and fixVersions (jira-kit style).
const RAW_COPY = (x) => CF.test(x) || x === 'fixVersions';
// The ACC logical name has two spellings; they may share one id.
const ACC_ALIASES = new Set(['acc', 'acceptance_criteria_checklist']);

export const defaultProfilesPath = () => join(homedir(), '.dsh', 'jira-assistant.profiles.json');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (code = 'PROFILE_INVALID') => { throw new ProfileError(code); };
const need = (ok, code) => { if (!ok) fail(code); };
const keysWithin = (obj, names) => isObject(obj) && Object.keys(obj).every((k) => names.includes(k));
const strList = (v, re, max) => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && re.test(x));

function validProject(v, logicalNames) {
  need(isObject(v), 'PROFILE_INVALID_PROJECT');
  need(keysWithin(v, ['project_key', 'clone', 'workflow', 'worklog', 'field_mappings', 'acc_field', 'required_fields', 'ownership']), 'PROFILE_INVALID_PROJECT');
  if (v.project_key !== undefined) need(typeof v.project_key === 'string' && PROJECT.test(v.project_key), 'PROFILE_INVALID_PROJECT');
  const fieldName = (x) => typeof x === 'string' && (STANDARD.has(x) || (LOGICAL.test(x) && logicalNames.has(x)));
  const cloneFieldName = (x) => typeof x === 'string' && (fieldName(x) || RAW_COPY(x));
  if (v.clone !== undefined) {
    need(isObject(v.clone) && keysWithin(v.clone, ['copy_fields', 'drop_fields']), 'PROFILE_INVALID_CLONE');
    for (const key of ['copy_fields', 'drop_fields']) if (v.clone[key] !== undefined) {
      need(Array.isArray(v.clone[key]) && v.clone[key].length <= 100 && v.clone[key].every(cloneFieldName), 'PROFILE_INVALID_CLONE');
    }
  }
  if (v.workflow !== undefined) {
    need(isObject(v.workflow) && keysWithin(v.workflow, ['status_chain']), 'PROFILE_INVALID_WORKFLOW');
    if (v.workflow.status_chain !== undefined) {
      need(Array.isArray(v.workflow.status_chain) && v.workflow.status_chain.length <= 20 &&
        v.workflow.status_chain.every((x) => typeof x === 'string' && x.trim() && x.length <= 64), 'PROFILE_INVALID_WORKFLOW');
    }
  }
  if (v.worklog !== undefined) {
    need(isObject(v.worklog) && keysWithin(v.worklog, ['default_time_range', 'timezone']), 'PROFILE_INVALID_WORKLOG');
    if (v.worklog.default_time_range !== undefined) {
      need(Array.isArray(v.worklog.default_time_range) && v.worklog.default_time_range.length === 2 &&
        v.worklog.default_time_range.every((x) => typeof x === 'string' && CLOCK.test(x)) &&
        v.worklog.default_time_range[0] <= v.worklog.default_time_range[1], 'PROFILE_INVALID_WORKLOG');
    }
    if (v.worklog.timezone !== undefined) need(typeof v.worklog.timezone === 'string' && TZ.test(v.worklog.timezone), 'PROFILE_INVALID_WORKLOG');
  }
  if (v.field_mappings !== undefined) need(isObject(v.field_mappings) && Object.entries(v.field_mappings).every(([logical, map]) =>
    LOGICAL.test(logical) && isObject(map) && Object.values(map).every((x) => typeof x === 'string' && x.length <= 128)), 'PROFILE_INVALID_MAPPINGS');
  if (v.acc_field !== undefined) need(typeof v.acc_field === 'string' && CF.test(v.acc_field), 'PROFILE_INVALID_ACC_FIELD');
  if (v.required_fields !== undefined) {
    need(Array.isArray(v.required_fields) && v.required_fields.length <= 50 &&
      v.required_fields.every(fieldName), 'PROFILE_INVALID_REQUIRED_FIELDS');
  }
  if (v.ownership !== undefined) {
    need(isObject(v.ownership) && keysWithin(v.ownership, ['mode', 'roles', 'epic_allowlist']), 'PROFILE_INVALID_OWNERSHIP');
    if (v.ownership.mode !== undefined) need(['off', 'advisory', 'enforce'].includes(v.ownership.mode), 'PROFILE_INVALID_OWNERSHIP');
    if (v.ownership.roles !== undefined) need(isObject(v.ownership.roles) && Object.entries(v.ownership.roles).every(([uf, role]) =>
      UF.test(uf) && ROLES.includes(role)), 'PROFILE_INVALID_OWNERSHIP');
    if (v.ownership.epic_allowlist !== undefined) need(isObject(v.ownership.epic_allowlist) && Object.entries(v.ownership.epic_allowlist).every(([uf, list]) =>
      UF.test(uf) && Array.isArray(list) && list.length <= 100 && list.every((k) => typeof k === 'string' && /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/.test(k))), 'PROFILE_INVALID_OWNERSHIP');
  }
}

export function parseProfiles(text) {
  need(typeof text === 'string' && Buffer.byteLength(text) <= MAX, 'PROFILE_INVALID');
  let raw;
  try { raw = JSON.parse(text); } catch { fail('PROFILE_INVALID'); }
  need(keysWithin(raw, ['version', 'custom_fields', 'field_types', 'field_mappings', 'projects', 'rules']) && raw.version === 1, 'PROFILE_INVALID');
  const custom = raw.custom_fields ?? {};
  need(isObject(custom) && Object.entries(custom).every(([logical, id]) => LOGICAL.test(logical) && typeof id === 'string' && CF.test(id)), 'PROFILE_INVALID_FIELDS');
  // Ids must be unique, except that the two ACC aliases may share one id.
  const ids = Object.entries(custom).filter(([k]) => !ACC_ALIASES.has(k)).map(([, id]) => id);
  const accIds = new Set(Object.entries(custom).filter(([k]) => ACC_ALIASES.has(k)).map(([, id]) => id));
  need(new Set(ids).size === ids.length && accIds.size <= 1 && !ids.some((id) => accIds.has(id)), 'PROFILE_INVALID_FIELDS');
  const types = raw.field_types ?? {};
  need(isObject(types) && Object.entries(types).every(([kind, names]) => KINDS.includes(kind) && Array.isArray(names) &&
    names.every((n) => typeof n === 'string' && LOGICAL.test(n) && Object.hasOwn(custom, n))), 'PROFILE_INVALID_FIELD_TYPES');
  const mappings = raw.field_mappings ?? {};
  need(isObject(mappings) && Object.entries(mappings).every(([logical, map]) => LOGICAL.test(logical) && isObject(map) &&
    Object.values(map).every((x) => typeof x === 'string' && x.length <= 128)), 'PROFILE_INVALID_MAPPINGS');
  const projects = raw.projects ?? {};
  need(isObject(projects) && Object.keys(projects).every((k) => PROJECT.test(k)), 'PROFILE_INVALID_PROJECTS');
  const logicalNames = new Set(Object.keys(custom));
  for (const [projectKey, value] of Object.entries(projects)) {
    validProject(value, logicalNames);
    if (value.project_key !== undefined) need(value.project_key === projectKey, 'PROFILE_INVALID_PROJECT');
  }
  const rules = raw.rules ?? {};
  need(isObject(rules) && keysWithin(rules, ['globalMonthlyCheck', 'ownership']), 'PROFILE_INVALID_RULES');
  if (rules.globalMonthlyCheck !== undefined) need(typeof rules.globalMonthlyCheck === 'boolean', 'PROFILE_INVALID_RULES');
  if (rules.ownership !== undefined) need(['off', 'advisory', 'enforce'].includes(rules.ownership), 'PROFILE_INVALID_RULES');
  const data = { version: 1, custom_fields: { ...custom }, field_types: structuredClone(types),
    field_mappings: structuredClone(mappings), projects: structuredClone(projects),
    rules: { globalMonthlyCheck: rules.globalMonthlyCheck ?? true, ownership: rules.ownership ?? 'off' } };
  return createProfileSet(data, true);
}

function createProfileSet(data, configured) {
  const project = (key) => (key && data.projects[key]) || {};
  const options = (logical, projectKey) => ({
    ...(data.field_mappings[logical] ?? {}), ...(project(projectKey).field_mappings?.[logical] ?? {}) });
  return Object.freeze({
    configured,
    rules: data.rules,
    customFields: data.custom_fields,
    projectKeys: Object.keys(data.projects),
    fieldId(logical) { return data.custom_fields[logical] ?? (STANDARD.has(logical) ? logical : null); },
    isLogical(logical) { return Object.hasOwn(data.custom_fields, logical); },
    fieldKind(logical) {
      for (const kind of KINDS) if ((data.field_types[kind] ?? []).includes(logical)) return kind === 'raw_fields' ? 'raw' : kind;
      return 'raw';
    },
    optionId(logical, display, projectKey) {
      const map = options(logical, projectKey);
      const target = String(display).trim().toLowerCase();
      for (const [k, v] of Object.entries(map)) if (k.toLowerCase() === target) return v;
      return null;
    },
    optionNames(logical, projectKey) { return Object.keys(options(logical, projectKey)); },
    cloneCopyFields(projectKey) { return [...(project(projectKey).clone?.copy_fields ?? [])]; },
    cloneDropFields(projectKey) { return [...(project(projectKey).clone?.drop_fields ?? [])]; },
    statusChain(projectKey) { return [...(project(projectKey).workflow?.status_chain ?? [])]; },
    timeRange(projectKey) { return [...(project(projectKey).worklog?.default_time_range ?? ['20:00', '21:59'])]; },
    timezone(projectKey) { return project(projectKey).worklog?.timezone ?? '+0800'; },
    accField(projectKey) {
      return project(projectKey).acc_field ?? data.custom_fields.acc ?? data.custom_fields.acceptance_criteria_checklist ?? null;
    },
    // Logical name for a raw customfield id, skipping the ACC aliases; null when unmapped.
    logicalOf(id) {
      return Object.keys(data.custom_fields).find((k) => data.custom_fields[k] === id && !ACC_ALIASES.has(k)) ?? null;
    },
    epicLinkField() { return data.custom_fields.epic_link ?? null; },
    requiredFields(projectKey) { return project(projectKey).required_fields ?? null; },
    globalMonthlyCheck() { return configured && data.rules.globalMonthlyCheck === true; },
    ownershipMode(projectKey) { return project(projectKey).ownership?.mode ?? data.rules.ownership ?? 'off'; },
    ownershipRoles(projectKey) { return { ...(project(projectKey).ownership?.roles ?? {}) }; },
    epicAllowlist(projectKey) { return { ...(project(projectKey).ownership?.epic_allowlist ?? {}) }; },
  });
}

export function emptyProfiles() {
  return createProfileSet({ version: 1, custom_fields: {}, field_types: {}, field_mappings: {}, projects: {},
    rules: { globalMonthlyCheck: false, ownership: 'off' } }, false);
}

export async function loadProfiles(path = defaultProfilesPath()) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return emptyProfiles(); throw new ProfileError('PROFILE_UNREADABLE'); }
  return parseProfiles(text);
}