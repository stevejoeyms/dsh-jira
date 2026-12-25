// Zero-dependency property-test helper: seeded PRNG, small generators, forAll.
// Not named *.test.mjs, so the test runner never executes it directly.
// Generators are factories that return an "arb": (rng) => value, where rng() is in [0, 1).

export const DEFAULT_SEED = 0x5eed2026;
export const MIN_RUNS = 100;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const int = (min, max) => (rng) => min + Math.floor(rng() * (max - min + 1));
export const bool = () => (rng) => rng() < 0.5;
export const pick = (list) => (rng) => list[Math.floor(rng() * list.length)];

function shuffled(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
export const shuffle = (list) => (rng) => shuffled(list, rng);

export const array = (arb, min = 0, max = 8) => (rng) => {
  const n = int(min, max)(rng);
  return Array.from({ length: n }, () => arb(rng));
};

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const string = (min = 0, max = 12, alphabet = ALNUM) => (rng) => {
  const n = int(min, max)(rng);
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rng() * alphabet.length)];
  return s;
};

// Random marker string, unlikely to collide with any fixed text.
export const marker = () => (rng) => `MK_${string(12, 12)(rng)}`;

// customfield_<digits>, first digit 1-9 (matches the profile loader's rule).
export const customfieldId = () => (rng) => {
  const digits = int(3, 9)(rng);
  let s = String(int(1, 9)(rng));
  for (let i = 1; i < digits; i++) s += String(int(0, 9)(rng));
  return `customfield_${s}`;
};

export const isoDate = (from, to) => (rng) => {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  const days = Math.floor((b - a) / 86400000);
  return new Date(a + int(0, days)(rng) * 86400000).toISOString().slice(0, 10);
};

// A shallow copy of obj with its keys inserted in random order.
export const shuffledKeys = (obj) => (rng) => {
  const out = {};
  for (const k of shuffled(Object.keys(obj), rng)) out[k] = obj[k];
  return out;
};

function seedFrom(explicit) {
  if (explicit !== undefined) return explicit >>> 0;
  const env = process.env.PBT_SEED;
  if (env === undefined || env === '') return DEFAULT_SEED;
  const n = Number(env);
  if (!Number.isInteger(n)) throw new Error(`PBT_SEED must be an integer, got ${JSON.stringify(env)}`);
  return n >>> 0;
}

function show(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

// Runs predicate(value) for `runs` generated values. The predicate fails by
// returning false or by throwing/rejecting. The error names the property, the
// seed, the run number and the counterexample so the failure can be replayed
// with PBT_SEED=<seed>.
export async function forAll(name, arb, predicate, { runs = MIN_RUNS, seed } = {}) {
  if (!Number.isInteger(runs) || runs < MIN_RUNS) throw new Error(`forAll "${name}": runs must be an integer >= ${MIN_RUNS}, got ${runs}`);
  const usedSeed = seedFrom(seed);
  const rng = mulberry32(usedSeed);
  for (let run = 1; run <= runs; run++) {
    const value = arb(rng);
    let outcome;
    try { outcome = await predicate(value); } catch (error) { outcome = error; }
    if (outcome === false || outcome instanceof Error) {
      const detail = outcome instanceof Error ? ` (${outcome.message})` : '';
      const failure = new Error(`Property "${name}" failed${detail}: seed=${usedSeed} run=${run}/${runs} counterexample=${show(value)}`);
      failure.seed = usedSeed;
      failure.run = run;
      failure.counterexample = value;
      if (outcome instanceof Error) failure.cause = outcome;
      throw failure;
    }
  }
}
