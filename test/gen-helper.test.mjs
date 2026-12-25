import assert from 'node:assert/strict';
import test from 'node:test';
import { array, bool, customfieldId, forAll, int, isoDate, marker, mulberry32, pick, shuffle, shuffledKeys, string } from './helpers/gen.mjs';

const take = (rng, n) => Array.from({ length: n }, () => rng());

test('same seed gives the same sequence, different seeds differ', () => {
  assert.deepEqual(take(mulberry32(42), 20), take(mulberry32(42), 20));
  assert.notDeepEqual(take(mulberry32(42), 20), take(mulberry32(43), 20));
  for (const x of take(mulberry32(7), 200)) assert.ok(x >= 0 && x < 1);
});

test('generators respect their bounds and shapes', () => {
  const rng = mulberry32(1);
  for (let i = 0; i < 200; i++) {
    const n = int(3, 9)(rng);
    assert.ok(Number.isInteger(n) && n >= 3 && n <= 9);
    assert.equal(typeof bool()(rng), 'boolean');
    assert.ok(['a', 'b', 'c'].includes(pick(['a', 'b', 'c'])(rng)));
    assert.deepEqual([...shuffle([1, 2, 3, 4])(rng)].sort(), [1, 2, 3, 4]);
    const list = array(int(0, 5), 2, 4)(rng);
    assert.ok(list.length >= 2 && list.length <= 4);
    assert.match(string(2, 5)(rng), /^[a-z0-9]{2,5}$/);
    assert.match(marker()(rng), /^MK_[a-z0-9]{12}$/);
    assert.match(customfieldId()(rng), /^customfield_[1-9][0-9]{2,8}$/);
    const day = isoDate('2026-01-01', '2026-12-31')(rng);
    assert.match(day, /^2026-\d\d-\d\d$/);
    assert.ok(day >= '2026-01-01' && day <= '2026-12-31');
    const obj = { a: 1, b: 2, c: 3 };
    const mixed = shuffledKeys(obj)(rng);
    assert.deepEqual(Object.keys(mixed).sort(), ['a', 'b', 'c']);
    assert.deepEqual({ ...mixed }, { a: 1, b: 2, c: 3 });
  }
  assert.equal(isoDate('2026-03-05', '2026-03-05')(rng), '2026-03-05');
});

test('forAll runs the requested number of times with a reproducible stream', async () => {
  const seen = [];
  await forAll('collect', int(0, 1000), (v) => { seen.push(v); }, { runs: 120, seed: 9 });
  assert.equal(seen.length, 120);
  const again = [];
  await forAll('collect', int(0, 1000), (v) => { again.push(v); }, { runs: 120, seed: 9 });
  assert.deepEqual(again, seen);
});

test('forAll failure message carries property name, seed, run and counterexample', async () => {
  await assert.rejects(forAll('always small', int(0, 1000), (v) => v < 0, { seed: 123 }), (error) => {
    assert.match(error.message, /always small/);
    assert.match(error.message, /seed=123/);
    assert.match(error.message, /run=1\/100/);
    assert.match(error.message, /counterexample=\d+/);
    assert.equal(error.seed, 123);
    assert.equal(typeof error.counterexample, 'number');
    return true;
  });
  await assert.rejects(forAll('throws', array(int(0, 3), 1, 1), () => { throw new Error('boom'); }, { seed: 5 }), (error) => {
    assert.match(error.message, /boom/);
    assert.match(error.message, /counterexample=\[\d\]/);
    return true;
  });
});

test('forAll rejects fewer than 100 runs', async () => {
  await assert.rejects(forAll('few', int(0, 1), () => true, { runs: 99 }), /runs must be an integer >= 100/);
  await assert.rejects(forAll('few', int(0, 1), () => true, { runs: 1.5 }), /runs must be/);
});

test('PBT_SEED overrides the default seed', async () => {
  const previous = process.env.PBT_SEED;
  try {
    process.env.PBT_SEED = '777';
    await assert.rejects(forAll('env', int(0, 9), () => false), /seed=777/);
    process.env.PBT_SEED = 'nope';
    await assert.rejects(forAll('env', int(0, 9), () => true), /PBT_SEED must be an integer/);
  } finally {
    if (previous === undefined) delete process.env.PBT_SEED; else process.env.PBT_SEED = previous;
  }
});
