import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Bundled PRC working-day calendar. Coverage is explicit: a date outside it is
// refused unless the caller explicitly accepts a weekday-only fallback. A
// missing or invalid data file is never treated as "no holidays".

export class CalendarError extends Error {
  constructor(code) { super(code); this.name = 'CalendarError'; this.code = code; }
}

const MAX = 2 * 1024 * 1024;
const DAY = /^\d{4}-\d\d-\d\d$/;
const fail = (code) => { throw new CalendarError(code); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validDay = (d) => typeof d === 'string' && DAY.test(d) && Number.isFinite(Date.parse(d)) &&
  new Date(Date.parse(d)).toISOString().slice(0, 10) === d;
const weekday = (d) => { const n = new Date(Date.parse(d + 'T00:00:00Z')).getUTCDay(); return n >= 1 && n <= 5; };

export const defaultCalendarPath = () => join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cn-holidays.json');

export function parseCalendar(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX) fail('CALENDAR_INVALID');
  let raw;
  try { raw = JSON.parse(text); } catch { fail('CALENDAR_INVALID'); }
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.coverage) || !validDay(raw.coverage.from) || !validDay(raw.coverage.to) ||
      raw.coverage.from > raw.coverage.to || !isObject(raw.years) ||
      !(typeof raw.source === 'string' || (isObject(raw.source) && typeof raw.source.package === 'string'))) fail('CALENDAR_INVALID');
  // `source` is either a plain label or the generator's { package, version, generatedAt } record.
  const source = typeof raw.source === 'string' ? raw.source : raw.source.package;
  const holidays = new Map();
  const workdays = new Map();
  for (const [year, entry] of Object.entries(raw.years)) {
    if (!/^\d{4}$/.test(year) || !isObject(entry)) fail('CALENDAR_INVALID');
    for (const [list, target] of [[entry.holidays, holidays], [entry.workdays, workdays]]) {
      if (list === undefined) continue;
      if (!isObject(list)) fail('CALENDAR_INVALID');
      for (const [day, name] of Object.entries(list)) {
        if (!validDay(day) || day.slice(0, 4) !== year || typeof name !== 'string' || name.length > 64) fail('CALENDAR_INVALID');
        target.set(day, name);
      }
    }
  }
  const coverage = { from: raw.coverage.from, to: raw.coverage.to };
  const inCoverage = (day) => day >= coverage.from && day <= coverage.to;
  return Object.freeze({
    source,
    coverage,
    years: Object.keys(raw.years).sort(),
    covers: (day) => validDay(day) && inCoverage(day),
    isWorkday(day, { allowWeekdayFallback = false } = {}) {
      if (!validDay(day)) fail('INVALID_DAY');
      if (!inCoverage(day)) {
        if (allowWeekdayFallback) return weekday(day);
        fail('CALENDAR_COVERAGE_MISSING');
      }
      if (workdays.has(day)) return true;
      if (holidays.has(day)) return false;
      return weekday(day);
    },
    holidayName(day) { return validDay(day) ? (holidays.get(day) ?? '') : ''; },
    workdayName(day) { return validDay(day) ? (workdays.get(day) ?? '') : ''; },
    coverageText: () => `覆盖 ${coverage.from.slice(0, 4)}–${coverage.to.slice(0, 4)} 年`,
  });
}

export async function loadCalendar(path = defaultCalendarPath()) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch { fail('CALENDAR_UNAVAILABLE'); }
  return parseCalendar(text);
}

export function unavailableCalendar() {
  return Object.freeze({
    source: 'unavailable', coverage: null, years: [],
    covers: () => false,
    isWorkday(day, { allowWeekdayFallback = false } = {}) {
      if (allowWeekdayFallback) { if (!validDay(day)) fail('INVALID_DAY'); return weekday(day); }
      fail('CALENDAR_UNAVAILABLE');
    },
    holidayName: () => '',
    workdayName: () => '',
    coverageText: () => '节假日数据不可用',
  });
}