import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syntheticFixture } from '../src/fixture.mjs';
import { MOCK_NOT_APPLIED, openMockHost } from '../src/mock-host.mjs';

// Entire preview -> stored ledger -> simulated Host decision -> adapter -> receipt flow.
// No network/secret provider, no Desktop, SQLite only in memory.
function setup(t, options = {}) {
  const f = syntheticFixture();
  const trace = [];
  const controls = { calendar: new Map() };
  const raw = f.jira;
  const jira = { instance: raw.instance, zone: raw.zone, projects: raw.projects };
  for (const method of ['identity', 'readOnly', 'can', 'query', 'issue', 'role', 'get', 'monthly', 'add', 'adjust', 'isWorkday']) {
    jira[method] = (...args) => {
      trace.push([method, ...structuredClone(args)]);
      return (controls[method] ?? raw[method] ?? (day => controls.calendar.get(day)))(...args);
    };
  }
  const root = openMockHost({ jira, now: () => Date.parse('2026-12-01T12:00:00+08:00'), ...options });
  t.after(() => root.close());
  root.configure(f.config);
  trace.length = 0;
  const model = root.modelFor(f.principal);
  const host = root.hostFor(f.principal);
  return { ...f, trace, raw, controls, model, host,
    writes: () => trace.filter(([m]) => ['add', 'adjust'].includes(m)),
    decide: ({ batchId, digest }, decision = 'approve') => host.decide({ batchId, digest, decision }) };
}

const first = '2026-01-30', makeup = '2026-01-31', holiday = '2026-02-01', last = '2026-02-02';
function range(f) {
  for (const [day, yes] of [[first, true], [makeup, true], [holiday, false], [last, true]]) f.controls.calendar.set(day, yes);
  const { op, uf, issue, seconds } = f.rows[0];
  return { op, uf, issue, seconds, start: first, end: last, actuals: {
    [first]: { comment: 'Friday actual', start_time: '00:05' },
    [makeup]: { comment: 'Saturday makeup actual' },
    [last]: { comment: 'Monday actual', start_time: '23:59' },
  } };
}

const evening = /^2[01]:[0-5][0-9]$/;

test('LEG-01: default clock is reproducible, explicit clocks survive readback; adjust only changes duration', t => {
  const f = setup(t);
  const [add, adjust] = f.rows;
  const draft = [add, { ...add, comment: 'Second actual', start_time: '00:05' }, adjust];
  const before = structuredClone(f.records.find(r => r.id === adjust.worklogId));
  const b = f.model.preview(draft);
  const clock = b.rows[0].start_time;
  assert.match(clock, evening);
  assert.equal(f.model.preview(draft).rows[0].start_time, clock);
  assert.equal(b.zone, 'Asia/Shanghai');
  assert.equal(b.rows[1].start_time, '00:05');
  assert.deepEqual(b.rows[2].before, before);
  assert.equal(b.rows[2].start_time, before.start_time);
  assert.deepEqual(f.host.ledger(b.batchId), b);
  b.rows[0].start_time = '15:33';
  draft[1].start_time = '17:27';
  assert.equal(f.writes().length, 0);
  const result = f.decide(b);
  assert.equal(result.state, 'verified');
  assert.equal(result.reviewOutcome, null);
  assert.deepEqual(f.writes(), [
    ['add', 'mock-uf-a', { issue:add.issue, day:add.day, seconds:add.seconds, comment:add.comment, start_time:clock, estimate:'leave' }],
    ['add', 'mock-uf-a', { issue:add.issue, day:add.day, seconds:add.seconds, comment:'Second actual', start_time:'00:05', estimate:'leave' }],
    ['adjust', 'mock-uf-b', { issue:adjust.issue, id:before.id, seconds:adjust.seconds, estimate:'leave' }],
  ]);
  assert.deepEqual(f.records.find(r => r.id === before.id), { ...before, seconds:adjust.seconds });
  assert.deepEqual(result.rows.map(r => [r.status, r.worklogId]), [['verified','new-1'], ['verified','new-2'], ['verified',before.id]]);
  assert.deepEqual(f.host.receipt(b.batchId), result);
  assert.throws(() => f.decide(b), /STALE_OR_CONSUMED/);
  assert.equal(f.writes().length, 3);
});

test('LEG-02: invalid clocks and blank remarks fail before any write', t => {
  const f = setup(t);
  for (const start_time of ['24:00', '21:60', '9:05', '20:10:00', null]) {
    assert.throws(() => f.model.preview([{ ...f.rows[0], start_time }]), /INVALID_ADD/);
  }
  assert.throws(() => f.model.preview([{ ...f.rows[0], comment: ' \t ' }]), /INVALID_ADD/);
  assert.equal(f.writes().length, 0);
});

test('LEG-03: old clock alone changing stops the entire batch at preflight', t => {
  const f = setup(t);
  const b = f.model.preview(f.rows);
  f.records[0].start_time = '20:31';
  const r = f.decide(b);
  assert.equal(r.outcome, 'OLD_VALUE_CHANGED');
  assert.deepEqual(r.rows.map(x => x.status), ['not-executed', 'not-executed']);
  assert.equal(f.writes().length, 0);
});

test('LEG-04: adjustment immediate readback changing only started time stops remainder and blocks replay', t => {
  const f = setup(t);
  f.controls.adjust = (...args) => {
    const result = f.raw.adjust(...args);
    f.records[0].start_time = '20:31';
    return result;
  };
  const b = f.model.preview([...f.rows].reverse());
  const r = f.decide(b);
  assert.equal(r.state, 'reconcile');
  assert.equal(r.outcome, 'WRITE_NOT_VERIFIED');
  assert.deepEqual(r.rows.map(x => x.status), ['uncertain', 'not-executed']);
  assert.throws(() => f.decide(b), /STALE_OR_CONSUMED/);
  assert.throws(() => f.decide(f.model.preview([f.rows[0]])), /RECONCILIATION_OR_BUSY/);
  assert.equal(f.writes().length, 1);
});

test('LEG-05: cross-month range skips a holiday and writes verified makeup day; postflight reloads both months', t => {
  const f = setup(t);
  const b = f.model.preview([range(f)]);
  const expectedSkip = [{ uf:'uf-a', issue:'DEMO-1', day:holiday, reason:'NON_WORKDAY' }];
  assert.deepEqual(b.skipped, expectedSkip);
  assert.deepEqual(b.rows.map(r => [r.day, r.comment]), [[first,'Friday actual'], [makeup,'Saturday makeup actual'], [last,'Monday actual']]);
  assert.match(b.rows[1].start_time, evening);
  assert.equal(f.writes().length, 0);
  const r = f.decide(b);
  assert.equal(r.state, 'verified');
  assert.deepEqual(r.skipped, expectedSkip);
  assert.deepEqual(f.writes().map(([, , body]) => [body.day, body.start_time, body.comment]),
    b.rows.map(row => [row.day, row.start_time, row.comment]));
  assert.deepEqual(f.trace.slice(f.trace.findLastIndex(([m]) => m === 'add') + 1).filter(([m]) => m === 'monthly'),
    [['monthly','mock-uf-a','2026-01'], ['monthly','mock-uf-a','2026-02']]);
  assert.ok(r.usage.preview.used > 0 && r.usage.execution.used > 0 && r.usage.execution.used <= r.usage.execution.cap);
});

test('LEG-06: range fails closed on missing calendar/actual, invalid clock, or actual on skipped date', t => {
  const f = setup(t);
  let draft = range(f);
  f.controls.calendar.delete(holiday);
  assert.throws(() => f.model.preview([draft]), /CALENDAR_NOT_VERIFIED/);
  draft = range(f);
  delete draft.actuals[makeup];
  assert.throws(() => f.model.preview([draft]), /MISSING_DAILY_ACTUAL/);
  draft = range(f);
  draft.actuals[makeup].comment = '  ';
  assert.throws(() => f.model.preview([draft]), /MISSING_DAILY_ACTUAL/);
  draft = range(f);
  draft.actuals[holiday] = { comment:'Accidental holiday actual' };
  assert.throws(() => f.model.preview([draft]), /UNUSED_DAILY_ACTUAL/);
  draft = range(f);
  draft.actuals[last].start_time = '24:00';
  assert.throws(() => f.model.preview([draft]), /INVALID_ADD/);
  assert.equal(f.writes().length, 0);
});

const analogous = (row, overrides = {}) => ({ id:'race-cross-1', uf:row.uf, issue:'VISIBLE-9', day:row.day,
  seconds:row.seconds, comment:'  ' + row.comment + ' ', start_time:'10:30', ...overrides });

for (const [label, fault, expected] of [
  ['BA same signature on other visible issue', (f, r) => f.records.push(analogous(r)), 'POSSIBLE_WRONG_LEVEL_WORKLOG'],
  ['DA same signature on other visible issue', (f, r) => f.records.push(analogous(r)), 'POSSIBLE_WRONG_LEVEL_WORKLOG'],
  ['daily total >8 h on a different day in month', (f, r) => {
    const offDay = { day:'2026-11-02', seconds:14401 };
    f.records.push(analogous(r, offDay), analogous(r, { ...offDay, id:'race-cross-2', issue:'VISIBLE-10' }));
  }, 'MONTHLY_TOTAL_OR_DUPLICATE'],
  ['duplicate on other visible issue, even with total <8 h', (f, r) => {
    const offDay = { day:'2026-11-02', seconds:500 };
    f.records.push(analogous(r, offDay), analogous(r, { ...offDay, id:'race-cross-2' }));
  }, 'MONTHLY_TOTAL_OR_DUPLICATE'],
  ['specific GET sees new row but monthly result omits it', (f, r, id) => {
    f.controls.monthly = (...args) => {
      const m = f.raw.monthly(...args);
      return { ...m, rows:m.rows.filter(row => row.id !== id) };
    };
  }, 'MONTHLY_READBACK_MISMATCH'],
  ['monthly result incomplete after successful GET', f => {
    f.controls.monthly = (...args) => ({ ...f.raw.monthly(...args), complete:false });
  }, 'INCOMPLETE_DAILY_TOTAL'],
]) {
  test('LEG-07: postflight reconciles ' + label, t => {
    const f = setup(t);
    if (label.startsWith('DA')) f.controls.role = ref => ({ ...f.raw.role(ref), name:'DA' });
    const [row] = f.rows;
    f.controls.add = (...args) => {
      const result = f.raw.add(...args);
      fault(f, row, result.id);
      return result;
    };
    const b = f.model.preview([row]);
    assert.equal(f.writes().length, 0);
    const r = f.decide(b);
    assert.equal(r.state, 'reconcile');
    assert.equal(r.outcome, expected);
    assert.equal(r.reviewOutcome, expected);
    assert.equal(r.rows[0].worklogId, 'new-1');
    const dispatch = f.trace.findIndex(([m]) => m === 'add');
    assert.deepEqual(f.trace[dispatch + 1], ['get','mock-uf-a','DEMO-1','new-1']);
    assert.deepEqual(f.trace.slice(dispatch + 2).filter(([m]) => m === 'monthly'), [['monthly','mock-uf-a','2026-11']]);
    assert.throws(() => f.decide(b), /STALE_OR_CONSUMED/);
    if (expected !== 'INCOMPLETE_DAILY_TOTAL') {
      assert.throws(() => f.decide(f.model.preview([{ ...row, day:'2026-12-02' }])), /RECONCILIATION_OR_BUSY/);
    }
    assert.equal(f.writes().length, 1);
  });
}

test('LEG-08: calendar changes after preview must not write on a now-verified holiday', t => {
  const f = setup(t);
  const b = f.model.preview([range(f)]);
  f.controls.calendar.set(first, false);
  const result = f.decide(b);
  assert.equal(result.state, 'stopped');
  assert.equal(result.outcome, 'CALENDAR_CHANGED');
  assert.equal(f.writes().length, 0, 'range calendar drift requires new preview before any dispatch');
});

test('LEG-08: skipped date becoming a workday before approval requires a new preview', t => {
  const f = setup(t);
  const b = f.model.preview([range(f)]);
  f.controls.calendar.set(holiday, true);
  const r = f.decide(b);
  assert.equal(r.state, 'stopped');
  assert.equal(r.outcome, 'CALENDAR_CHANGED');
  assert.equal(f.writes().length, 0);
});

test('LEG-08: verified workday changing before its own dispatch stops the remainder', t => {
  const f = setup(t);
  const b = f.model.preview([range(f)]);
  f.controls.add = (...args) => {
    const result = f.raw.add(...args);
    f.controls.calendar.delete(makeup);
    return result;
  };
  const r = f.decide(b);
  assert.equal(r.state, 'stopped');
  assert.equal(r.outcome, 'CALENDAR_CHANGED');
  assert.deepEqual(r.rows.map(row => row.status), ['verified', 'not-executed', 'not-executed']);
  assert.deepEqual(f.writes().map(([, , body]) => body.day), [first]);
});

test('LEG-09: a known committed row requires monthly review even if a later write is rejected', t => {
  const f = setup(t);
  f.controls.add = (...args) => {
    const result = f.raw.add(...args);
    f.records.push(analogous(f.rows[0]));
    return result;
  };
  f.controls.adjust = () => MOCK_NOT_APPLIED;
  const result = f.decide(f.model.preview(f.rows));
  const lastWrite = f.trace.findLastIndex(([m]) => m === 'adjust');
  const monthReads = f.trace.slice(lastWrite + 1).filter(([m]) => m === 'monthly');
  assert.deepEqual(result.rows.map(r => r.status), ['verified','failed']);
  assert.equal(f.writes().length, 2);
  assert.ok(monthReads.some(([, ref, month]) => ref === 'mock-uf-a' && month === '2026-11'),
    'monthly postflight must examine the actual committed subset');
  assert.equal(result.state, 'reconcile');
  assert.equal(result.outcome, 'WRITE_NOT_APPLIED');
  assert.equal(result.reviewOutcome, 'POSSIBLE_WRONG_LEVEL_WORKLOG');
  assert.deepEqual(f.host.receipt(result.batchId), result);
});

test('LEG-10: a review failure in the first month must not hide the review of other committed months', t => {
    const f = setup(t);
    const b = f.model.preview([range(f)]);
    f.controls.add = (...args) => {
      const result = f.raw.add(...args);
      if (args[1].day === last) {
        f.controls.monthly = (ref, ym) => ({ ...f.raw.monthly(ref, ym), complete:ym !== '2026-01' });
      }
      return result;
    };
    const r = f.decide(b);
    assert.equal(r.state, 'reconcile');
    assert.equal(r.reviewOutcome, 'INCOMPLETE_DAILY_TOTAL');
    const months = f.trace.slice(f.trace.findLastIndex(([m]) => m === 'add') + 1)
      .filter(([m]) => m === 'monthly').map(([, , ym]) => ym);
    assert.equal(f.writes().length, 3);
    assert.deepEqual(months, ['2026-01', '2026-02']);
    assert.deepEqual(r.reviewCoverage, [
      { uf:'uf-a', month:'2026-01', status:'unverified', reason:'INCOMPLETE_DAILY_TOTAL' },
      { uf:'uf-a', month:'2026-02', status:'verified', reason:null },
    ]);
    assert.deepEqual(f.host.receipt(r.batchId), r);
  });
