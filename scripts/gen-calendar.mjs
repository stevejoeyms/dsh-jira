#!/usr/bin/env node
// Maintenance script: regenerate data/cn-holidays.json from the locally installed
// Python package chinese_calendar. Not part of the runtime or the package.
// It runs one inline Python dump (no pip, no network), validates the dump in Node,
// self-checks the generated document with the runtime calendar parser, and only
// then replaces the target (tmp file + rename). Any failure leaves the target unchanged.
//
// Usage: node scripts/gen-calendar.mjs --python <path to python> [--out <path>]
// Exit codes: 0 ok, 1 usage, 3 package missing, 4 coverage short (last year < 2027),
//             5 invalid dump or failed self-check, 6 write failed.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultCalendarPath, parseCalendar } from '../src/calendar-cn.mjs';

export class CalendarGenError extends Error {
  constructor(code) { super(code); this.name = 'CalendarGenError'; this.code = code; }
}

export const MIN_LAST_YEAR = 2027;
const EXIT = { CALENDAR_USAGE: 1, CALENDAR_PY_MISSING: 3, CALENDAR_COVERAGE_SHORT: 4, CALENDAR_DUMP_INVALID: 5, CALENDAR_WRITE_FAILED: 6 };

// Inline dump. Reads only the installed package's constants and prints one JSON line.
// Exit 3 with {"error":"MISSING"} when the package or its data is unavailable.
export const DUMP = [
  'import sys, json',
  'try:',
  '    import importlib.metadata as md',
  '    from chinese_calendar import constants as c',
  '    version = md.version("chinese_calendar")',
  '    holidays, workdays = c.holidays, c.workdays',
  'except Exception:',
  '    sys.stdout.write(json.dumps({"error": "MISSING"}))',
  '    sys.exit(3)',
  'def name(v):',
  '    return v if isinstance(v, str) else str(getattr(v, "value", None) or getattr(v, "name", None) or v)',
  'out = {"version": version,',
  '       "holidays": {d.isoformat(): name(v) for d, v in holidays.items()},',
  '       "workdays": {d.isoformat(): name(v) for d, v in workdays.items()}}',
  'sys.stdout.write(json.dumps(out))',
].join('\n');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const DAY = /^\d{4}-\d\d-\d\d$/;
const validDay = (d) => typeof d === 'string' && DAY.test(d) && Number.isFinite(Date.parse(d)) &&
  new Date(Date.parse(d)).toISOString().slice(0, 10) === d;
const invalid = () => { throw new CalendarGenError('CALENDAR_DUMP_INVALID'); };

// Pure. `dump` is the parsed Python output; returns the data-file document.
export function buildCalendar(dump, { now = () => new Date() } = {}) {
  if (isObject(dump) && dump.error === 'MISSING') throw new CalendarGenError('CALENDAR_PY_MISSING');
  if (!isObject(dump) || typeof dump.version !== 'string' || dump.version === '' || dump.version.length > 64 ||
      !isObject(dump.holidays) || !isObject(dump.workdays)) invalid();
  const lists = {};
  for (const kind of ['holidays', 'workdays']) {
    lists[kind] = new Map();
    for (const [day, label] of Object.entries(dump[kind])) {
      if (!validDay(day) || typeof label !== 'string' || label.length > 64) invalid();
      lists[kind].set(day, label);
    }
  }
  for (const day of lists.holidays.keys()) if (lists.workdays.has(day)) invalid();
  const all = [...lists.holidays.keys(), ...lists.workdays.keys()];
  if (all.length === 0) invalid();
  const years = all.map((d) => Number(d.slice(0, 4)));
  const firstYear = Math.min(...years);
  const lastYear = Math.max(...years);
  if (firstYear < 1990 || lastYear > 2100) invalid();
  if (lastYear < MIN_LAST_YEAR) throw new CalendarGenError('CALENDAR_COVERAGE_SHORT');

  const out = {};
  for (let y = firstYear; y <= lastYear; y++) {
    const pick = (map) => Object.fromEntries([...map].filter(([d]) => d.startsWith(`${y}-`)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    out[String(y)] = { holidays: pick(lists.holidays), workdays: pick(lists.workdays) };
  }
  const doc = {
    version: 1,
    source: { package: 'chinese_calendar', version: dump.version, generatedAt: now().toISOString() },
    coverage: { from: `${firstYear}-01-01`, to: `${lastYear}-12-31` },
    years: out,
  };
  const text = JSON.stringify(doc, null, 2) + '\n';
  // Self-check with the runtime parser; it must accept the file and report the same coverage.
  let parsed;
  try { parsed = parseCalendar(text); } catch { invalid(); }
  if (parsed.coverage.to !== doc.coverage.to || parsed.coverage.from !== doc.coverage.from) invalid();
  return { doc, text };
}

// Per-year added / removed / renamed counts against an existing calendar document.
export function diffYears(previous, next, { from = 2004, to = 2026 } = {}) {
  const rows = [];
  const side = (doc, y, kind) => (isObject(doc?.years?.[y]?.[kind]) ? doc.years[y][kind] : {});
  for (let y = from; y <= to; y++) {
    const row = { year: y };
    for (const kind of ['holidays', 'workdays']) {
      const a = side(previous, String(y), kind);
      const b = side(next, String(y), kind);
      row[kind] = {
        added: Object.keys(b).filter((d) => !Object.hasOwn(a, d)).length,
        removed: Object.keys(a).filter((d) => !Object.hasOwn(b, d)).length,
        renamed: Object.keys(b).filter((d) => Object.hasOwn(a, d) && a[d] !== b[d]).length,
      };
    }
    rows.push(row);
  }
  return rows;
}

function runDump(python, spawn) {
  // Fixed argv, no shell: nothing from the environment is interpolated into a command line.
  const result = spawn(python, ['-c', DUMP], { shell: false, timeout: 60_000, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result?.error) throw new CalendarGenError(result.error.code === 'ENOENT' ? 'CALENDAR_PY_MISSING' : 'CALENDAR_DUMP_INVALID');
  if (result?.status === 3) throw new CalendarGenError('CALENDAR_PY_MISSING');
  if (result?.status !== 0 || typeof result.stdout !== 'string') invalid();
  try { return JSON.parse(result.stdout); } catch { return invalid(); }
}

export async function generateCalendar({ python, out = defaultCalendarPath(), spawn = spawnSync, now = () => new Date() } = {}) {
  if (typeof python !== 'string' || python === '') throw new CalendarGenError('CALENDAR_USAGE');
  const target = resolve(out);
  const { doc, text } = buildCalendar(runDump(python, spawn), { now });
  let previous = null;
  try { previous = JSON.parse(await readFile(target, 'utf8')); } catch { previous = null; }
  const tmp = `${target}.tmp`;
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
    throw new CalendarGenError('CALENDAR_WRITE_FAILED');
  }
  return { target, doc, diff: previous ? diffYears(previous, doc) : null };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--python' || a === '--out') && typeof argv[i + 1] === 'string' && argv[i + 1] !== '') args[a.slice(2)] = argv[++i];
    else throw new CalendarGenError('CALENDAR_USAGE');
  }
  if (!args.python) throw new CalendarGenError('CALENDAR_USAGE');
  return args;
}

export async function runCli(argv, { out = (s) => console.log(s), err = (s) => console.error(s), spawn = spawnSync, now = () => new Date() } = {}) {
  try {
    const args = parseArgs(argv);
    const result = await generateCalendar({ python: args.python, ...(args.out ? { out: args.out } : {}), spawn, now });
    const years = Object.keys(result.doc.years);
    out(`chinese_calendar ${result.doc.source.version}: ${years[0]}-${years.at(-1)}, coverage to ${result.doc.coverage.to}`);
    if (result.diff) {
      out('diff vs existing file (2004-2026), counts of added/removed/renamed days:');
      let changed = 0;
      for (const row of result.diff) {
        const h = row.holidays; const w = row.workdays;
        const n = h.added + h.removed + h.renamed + w.added + w.removed + w.renamed;
        if (n > 0) changed++;
        out(`  ${row.year}: holidays +${h.added} -${h.removed} ~${h.renamed}, workdays +${w.added} -${w.removed} ~${w.renamed}`);
      }
      out(changed === 0 ? 'no differences in 2004-2026' : `years with differences: ${changed}`);
    } else {
      out('no previous file to compare');
    }
    out(`written: ${result.target}`);
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' && Object.hasOwn(EXIT, error.code) ? error.code : 'CALENDAR_DUMP_INVALID';
    err(code);
    return EXIT[code];
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
