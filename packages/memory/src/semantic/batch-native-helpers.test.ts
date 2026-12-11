// memory-napi batch path: JS fallback must stay bit-identical to the old
// per-entry loops, and a well-formed fake "native" impl (f32-rounded) must
// agree with JS on every non-near-tie fixture. The fakes simulate the Rust
// kernels (cosine_f32 / decay_score) without requiring a built addon, so
// these tests run in CI without the .node file. Real-addon parity is
// covered by the Rust unit tests in batch_argmax.rs.

import { describe, it, expect } from 'vitest';
import {
  batchCosineArgmax,
  batchCosineScores,
  batchDecayScores,
  cosineSimilarityJS,
  type BatchCosineArgmaxFn,
  type BatchCosineFn,
  type BatchDecayFn,
} from './rustAddon.js';

// --- Fake native kernels (mirror cosine.rs / decay.rs semantics) -----------

const f32 = (v: number[]): number[] => Array.from(Float32Array.from(v));

function fakeCosineOne(a: number[], b: number[]): number {
  const af = f32(a);
  const bf = f32(b);
  const len = Math.min(af.length, bf.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    dot += af[i]! * bf[i]!;
    na += af[i]! * af[i]!;
    nb += bf[i]! * bf[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const fakeBatchCosine: BatchCosineFn = (q, cs) => cs.map((c) => fakeCosineOne(q, c));

function fakeDecayOne(ts: number, halfLifeMs: number, now: number): number {
  if (halfLifeMs <= 0) return 1;
  const age = Math.max(0, now - ts);
  return Math.min(1, Math.max(0, Math.pow(2, -age / halfLifeMs)));
}

const fakeBatchDecay: BatchDecayFn = (tss, hl, now) => tss.map((t) => fakeDecayOne(t, hl, now));

const fakeArgmax: BatchCosineArgmaxFn = (q, cs) => {
  if (cs.length === 0) return { index: -1, score: 0 };
  let best = 0;
  let bestScore = fakeCosineOne(q, cs[0]!);
  for (let i = 1; i < cs.length; i++) {
    const s = fakeCosineOne(q, cs[i]!);
    if (s > bestScore) {
      bestScore = s;
      best = i;
    }
  }
  return { index: best, score: bestScore };
};

// --- Fixtures ----------------------------------------------------------------

const QUERY = [1, 2, 3, 4];
const CANDIDATES: number[][] = [
  [1, 2, 3, 4], // identical -> 1
  [4, 3, 2, 1],
  [0, 0, 0, 0], // zero norm -> 0
  [-1, -2, -3, -4], // opposite -> -1
  [], // empty -> 0
  [1, 2], // shorter -> min-length rule
  [1, 2, 3, 4, 99], // longer -> min-length rule
];

function jsScores(q: number[], cs: number[][]): number[] {
  return cs.map((c) => cosineSimilarityJS(q, c));
}

function jsArgmax(q: number[], cs: number[][]): { index: number; score: number } {
  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < cs.length; i++) {
    const s = cosineSimilarityJS(q, cs[i]!);
    if (s > bestScore) {
      bestScore = s;
      bestIndex = i;
    }
  }
  return bestIndex === -1 ? { index: -1, score: 0 } : { index: bestIndex, score: bestScore };
}

// --- Tests -------------------------------------------------------------------

describe('batchCosineScores', () => {
  it('JS fallback (impl=null) equals the per-entry cosineSimilarityJS loop', () => {
    expect(batchCosineScores(QUERY, CANDIDATES, null)).toEqual(jsScores(QUERY, CANDIDATES));
  });

  it('fake native agrees with JS within f32 tolerance', () => {
    const got = batchCosineScores(QUERY, CANDIDATES, fakeBatchCosine);
    const want = jsScores(QUERY, CANDIDATES);
    expect(got.length).toBe(want.length);
    for (let i = 0; i < want.length; i++) {
      expect(Math.abs(got[i]! - want[i]!)).toBeLessThan(1e-6);
    }
  });

  it('empty candidate list -> empty scores on both paths', () => {
    expect(batchCosineScores(QUERY, [], null)).toEqual([]);
    expect(batchCosineScores(QUERY, [], fakeBatchCosine)).toEqual([]);
  });

  it('malformed native (wrong length) falls back to JS scores', () => {
    const broken: BatchCosineFn = () => [0.5];
    expect(batchCosineScores(QUERY, CANDIDATES, broken)).toEqual(jsScores(QUERY, CANDIDATES));
  });

  it('throwing native falls back to JS scores', () => {
    const broken: BatchCosineFn = () => {
      throw new Error('addon boom');
    };
    expect(batchCosineScores(QUERY, CANDIDATES, broken)).toEqual(jsScores(QUERY, CANDIDATES));
  });
});

describe('batchCosineArgmax', () => {
  it('JS fallback picks the earliest maximum (index 0 here)', () => {
    expect(batchCosineArgmax(QUERY, CANDIDATES, null)).toEqual(jsArgmax(QUERY, CANDIDATES));
    expect(batchCosineArgmax(QUERY, CANDIDATES, null).index).toBe(0);
  });

  it('fake native picks the same index; score within f32 tolerance', () => {
    const got = batchCosineArgmax(QUERY, CANDIDATES, fakeArgmax);
    const want = jsArgmax(QUERY, CANDIDATES);
    expect(got.index).toBe(want.index);
    expect(Math.abs(got.score - want.score)).toBeLessThan(1e-6);
  });

  it('empty candidates -> { index: -1, score: 0 } on both paths', () => {
    expect(batchCosineArgmax(QUERY, [], null)).toEqual({ index: -1, score: 0 });
    expect(batchCosineArgmax(QUERY, [], fakeArgmax)).toEqual({ index: -1, score: 0 });
  });

  it('ties keep the earliest candidate (strict >)', () => {
    const tied = [
      [1, 2],
      [1, 2],
      [2, 4],
    ];
    expect(batchCosineArgmax([1, 2], tied, null).index).toBe(0);
    expect(batchCosineArgmax([1, 2], tied, fakeArgmax).index).toBe(0);
  });

  it('all-zero block returns index 0 (matches old bestScore=-1 scan)', () => {
    const zeros = [
      [0, 0],
      [],
      [0, 0],
    ];
    expect(batchCosineArgmax([1, 0], zeros, null)).toEqual({ index: 0, score: 0 });
    expect(batchCosineArgmax([1, 0], zeros, fakeArgmax)).toEqual({ index: 0, score: 0 });
  });

  it('out-of-range native index falls back to the JS scan', () => {
    const broken: BatchCosineArgmaxFn = () => ({ index: 99, score: 1 });
    expect(batchCosineArgmax(QUERY, CANDIDATES, broken)).toEqual(jsArgmax(QUERY, CANDIDATES));
  });
});

describe('batchDecayScores', () => {
  const NOW = 1_700_000_000_000;
  const HL = 86_400_000;
  const TIMESTAMPS = [NOW, NOW - HL, NOW - 2 * HL, NOW + 60_000];

  function jsDecay(tss: number[], hl: number, now: number): number[] {
    if (hl <= 0) return tss.map(() => 1);
    return tss.map((ts) =>
      Math.min(1, Math.max(0, Math.pow(0.5, Math.max(0, now - ts) / hl))),
    );
  }

  it('JS fallback equals the calculateDecayScore formula', () => {
    const got = batchDecayScores(TIMESTAMPS, HL, NOW, null);
    const want = jsDecay(TIMESTAMPS, HL, NOW);
    for (let i = 0; i < want.length; i++) expect(Math.abs(got[i]! - want[i]!)).toBeLessThan(1e-12);
    expect(got[0]).toBe(1);
    expect(got[3]).toBe(1); // future timestamp clamps
  });

  it('fake native agrees with JS', () => {
    const got = batchDecayScores(TIMESTAMPS, HL, NOW, fakeBatchDecay);
    const want = jsDecay(TIMESTAMPS, HL, NOW);
    for (let i = 0; i < want.length; i++) expect(Math.abs(got[i]! - want[i]!)).toBeLessThan(1e-12);
  });

  it('halfLife <= 0 -> all ones on both paths', () => {
    expect(batchDecayScores(TIMESTAMPS, 0, NOW, null)).toEqual([1, 1, 1, 1]);
    expect(batchDecayScores(TIMESTAMPS, 0, NOW, fakeBatchDecay)).toEqual([1, 1, 1, 1]);
    expect(batchDecayScores(TIMESTAMPS, -5, NOW, null)).toEqual([1, 1, 1, 1]);
  });

  it('malformed native falls back to JS decay', () => {
    const broken: BatchDecayFn = () => [0.1];
    const got = batchDecayScores(TIMESTAMPS, HL, NOW, broken);
    const want = jsDecay(TIMESTAMPS, HL, NOW);
    for (let i = 0; i < want.length; i++) expect(Math.abs(got[i]! - want[i]!)).toBeLessThan(1e-12);
  });
});
