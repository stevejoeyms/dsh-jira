#!/usr/bin/env node
// One-time converter: jira-kit profiles (instance.json + project.*.json) -> plugin profile file.
// Maintenance script, not part of the runtime or the package. It reads only
// instance.json and project.<name>.json under --from, never prints field or
// option ids, and writes nothing unless the result passes parseProfiles.
//
// Usage: node scripts/convert-profiles.mjs --from <jira-kit profiles dir> [--to <path>] [--force]
// Exit codes: 0 ok, 1 usage, 2 source/validation failure, 3 target forbidden, 4 target exists, 5 write failed.

import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, writeFile, constants } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultProfilesPath, KINDS, parseProfiles } from '../src/profiles.mjs';

export class ConvertError extends Error {
  constructor(code) { super(code); this.name = 'ConvertError'; this.code = code; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys)
  : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const asString = (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v);
const PROJECT_FILE = /^project\.[A-Za-z0-9_-]+\.json$/;

// Pure: no I/O. `projects` is the list of parsed project.*.json objects, in any order.
export function convertProfiles({ instance, projects } = {}) {
  const bad = () => { throw new ConvertError('CONVERT_SOURCE_INVALID'); };
  if (!isObject(instance) || !Array.isArray(projects) || !projects.every(isObject)) bad();
  const dropped = { underscoreKeys: 0, baseUrl: 0, unknownFieldTypeKinds: 0, otherKeys: 0 };
  // Drop `_`-prefixed keys at every object level.
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!isObject(v)) return v;
    return Object.fromEntries(Object.entries(v).filter(([k]) => {
      if (k.startsWith('_')) { dropped.underscoreKeys++; return false; }
      return true;
    }).map(([k, x]) => [k, strip(x)]));
  };
  // Keep only whitelisted keys of an object; count the rest.
  const pick = (v, names, bucket = 'otherKeys') => {
    if (!isObject(v)) bad();
    const out = [];
    for (const [k, x] of Object.entries(v)) {
      if (names.includes(k)) out.push([k, x]);
      else dropped[bucket]++;
    }
    return Object.fromEntries(out);
  };
  const section = (v) => (v === undefined ? {} : isObject(v) ? v : bad());
  const mappings = (v) => Object.fromEntries(Object.entries(section(v)).map(([logical, map]) =>
    [logical, isObject(map) ? Object.fromEntries(Object.entries(map).map(([k, x]) => [k, asString(x)])) : map]));

  const inst = strip(instance);
  if (Object.hasOwn(inst, 'base_url')) { dropped.baseUrl++; }
  for (const k of Object.keys(inst)) if (!['custom_fields', 'field_types', 'field_mappings', 'base_url'].includes(k)) dropped.otherKeys++;
  const fieldTypes = {};
  for (const [kind, names] of Object.entries(section(inst.field_types))) {
    if (KINDS.includes(kind)) fieldTypes[kind] = names; else dropped.unknownFieldTypeKinds++;
  }
  const out = {
    version: 1,
    custom_fields: { ...section(inst.custom_fields) },
    field_types: fieldTypes,
    field_mappings: mappings(inst.field_mappings),
    projects: {},
    rules: { globalMonthlyCheck: true, ownership: 'advisory' },
  };

  for (const raw of projects) {
    const p = strip(raw);
    if (typeof p.project_key !== 'string' || Object.hasOwn(out.projects, p.project_key)) bad();
    const kept = pick(p, ['project_key', 'field_mappings', 'clone', 'workflow', 'worklog', 'acc_field']);
    const project = { project_key: p.project_key };
    if (kept.field_mappings !== undefined) project.field_mappings = mappings(kept.field_mappings);
    if (kept.clone !== undefined) project.clone = pick(kept.clone, ['copy_fields', 'drop_fields']);
    if (kept.workflow !== undefined) project.workflow = pick(kept.workflow, ['status_chain']);
    if (kept.worklog !== undefined) project.worklog = pick(kept.worklog, ['default_time_range', 'timezone']);
    if (kept.acc_field !== undefined) project.acc_field = kept.acc_field;
    out.projects[p.project_key] = project;
  }

  const sorted = sortKeys(out);
  parseProfiles(JSON.stringify(sorted)); // throws ProfileError with a code only
  const projectKeys = Object.keys(sorted.projects);
  const logicalNames = Object.keys(sorted.custom_fields);
  return { doc: sorted, text: JSON.stringify(sorted, null, 2) + '\n',
    summary: { projectCount: projectKeys.length, projectKeys, logicalNames, dropped } };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// realpath of the nearest existing ancestor, with the not-yet-existing tail re-appended.
async function realParentOf(path) {
  let dir = dirname(resolve(path));
  const tail = [];
  for (;;) {
    try { return join(await realpath(dir), ...tail.reverse()); }
    catch (error) {
      const parent = dirname(dir);
      if (error?.code !== 'ENOENT' || parent === dir) throw error;
      tail.push(dir.slice(parent.length).replace(/^[\\/]+/, ''));
      dir = parent;
    }
  }
}
const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..'); };
const exists = async (path) => { try { await lstat(path); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; } };
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

function parseArgs(argv) {
  const args = { force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') args.force = true;
    else if ((a === '--from' || a === '--to') && typeof argv[i + 1] === 'string' && argv[i + 1] !== '') args[a.slice(2)] = argv[++i];
    else throw new ConvertError('CONVERT_USAGE');
  }
  if (!args.from) throw new ConvertError('CONVERT_USAGE');
  return args;
}

async function readSources(from) {
  try {
    const entries = await readdir(from, { withFileTypes: true });
    const readJson = async (name) => JSON.parse(await readFile(join(from, name), 'utf8'));
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    if (!files.includes('instance.json')) throw new Error('missing');
    const instance = await readJson('instance.json');
    const projects = [];
    for (const name of files.filter((n) => PROJECT_FILE.test(n)).sort()) projects.push(await readJson(name));
    return { instance, projects };
  } catch { throw new ConvertError('CONVERT_SOURCE_INVALID'); }
}

export async function runCli(argv, { out = (s) => console.log(s), err = (s) => console.error(s), now = () => new Date() } = {}) {
  try {
    const args = parseArgs(argv);
    const from = resolve(args.from);
    const to = resolve(args.to ?? defaultProfilesPath());
    // Path guards run before anything is read or written.
    const parent = await realParentOf(to);
    const kitRoot = await realpath(dirname(from)).catch(() => dirname(from));
    if (inside(await realpath(pluginRoot), parent) || inside(kitRoot, parent)) throw new ConvertError('CONVERT_TARGET_FORBIDDEN');
    const present = await exists(to);
    if (present && !args.force) throw new ConvertError('CONVERT_TARGET_EXISTS');

    const { text, summary } = convertProfiles(await readSources(from));

    try {
      await mkdir(dirname(to), { recursive: true });
      if (present) {
        const base = `${to}.bak-${stamp(now())}`;
        for (let n = 0; ; n++) {
          try { await copyFile(to, n === 0 ? base : `${base}-${n}`, constants.COPYFILE_EXCL); break; }
          catch (error) { if (error?.code !== 'EEXIST' || n >= 20) throw error; }
        }
      }
      await writeFile(`${to}.tmp`, text, 'utf8');
      await rename(`${to}.tmp`, to);
    } catch { throw new ConvertError('CONVERT_WRITE_FAILED'); }

    const names = summary.logicalNames.filter((n) => !/^customfield_/i.test(n));
    const d = summary.dropped;
    out(`projects: ${summary.projectCount}`);
    out(`project keys: ${summary.projectKeys.join(', ')}`);
    out(`logical names: ${names.join(', ')}${names.length < summary.logicalNames.length ? ` (+${summary.logicalNames.length - names.length} hidden)` : ''}`);
    out(`dropped: underscore keys ${d.underscoreKeys}, base_url ${d.baseUrl}, unknown field type kinds ${d.unknownFieldTypeKinds}, other keys ${d.otherKeys}`);
    out(`written: ${to}`);
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' && /^(CONVERT|PROFILE)_[A-Z_]+$/.test(error.code) ? error.code : 'CONVERT_FAILED';
    err(code);
    return { CONVERT_USAGE: 1, CONVERT_TARGET_FORBIDDEN: 3, CONVERT_TARGET_EXISTS: 4, CONVERT_WRITE_FAILED: 5 }[code] ?? 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
