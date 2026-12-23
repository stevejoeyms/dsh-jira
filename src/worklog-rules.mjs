import { createHash } from 'node:crypto';

export const validDay = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export const validClock = (s) => typeof s === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s);
export function defaultClock({ uf, issue, day, seconds }) {
  const minute = createHash('sha256').update(JSON.stringify([uf, issue, day, seconds])).digest().readUInt32BE() % 120;
  return String(20 + Math.floor(minute / 60)) + ':' + String(minute % 60).padStart(2, '0');
}

// A range has explicit daily actuals, never repeats/fills in missing remarks.
// Calendar must positively cover each date, including compensatory workdays.
export function expandAdds(input, isWorkday) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) throw new Error('INVALID_BATCH');
  const rows = [], skipped = [];
  for (const row of input) {
    if (row?.start === undefined && row?.end === undefined) { rows.push(row); continue; }
    if (row.op !== 'add' || row.day !== undefined || row.comment !== undefined || row.start_time !== undefined ||
      !validDay(row.start) || !validDay(row.end) || row.start > row.end || !row.actuals || Array.isArray(row.actuals) || typeof row.actuals !== 'object') inputError('INVALID_RANGE');
    const a = Date.parse(row.start), b = Date.parse(row.end), tick = 86400000;
    if ((b-a)/tick >= 50 || Object.keys(row.actuals).length > 50) inputError('INVALID_RANGE');
    const used = new Set();
    for(let t=a; t<=b; t+=tick) {
      const day = new Date(t).toISOString().slice(0,10);
      const workday = isWorkday?.(day);
      if (typeof workday !== 'boolean') inputError('CALENDAR_NOT_VERIFIED');
      if (!workday) { skipped.push({ uf:row.uf, issue:row.issue, day, reason:'NON_WORKDAY' }); continue; }
      const actual = Object.hasOwn(row.actuals,day) && row.actuals[day];
      if (typeof actual?.comment !== 'string' || !actual.comment.trim()) inputError('MISSING_DAILY_ACTUAL');
      used.add(day);
      rows.push({ op:'add', uf:row.uf, issue:row.issue, day, seconds:row.seconds, comment:actual.comment, start_time:actual.start_time, fromRange:true });
    }
    if (Object.keys(row.actuals).some((d)=>!used.has(d))) inputError('UNUSED_DAILY_ACTUAL');
  }
  if (!rows.length || rows.length + skipped.length > 50) inputError('INVALID_BATCH');
  return { rows, skipped };
}
function inputError(code) { throw new Error(code); }
