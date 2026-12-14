// Caller-level equivalence for the memory-napi batch wiring:
// retrieveEnhanced (freshness.ts) and EmbeddingDedup.findSimilar must
// produce identical results with the JS fallback (impl=null) and with a
// fake f32 native impl. Fixtures avoid near-ties (< ~1e-6 apart), where
// the documented f64->f32 boundary could legitimately flip an argmax.

import { describe, it, expect } from 'vitest';
import type { MemoryEntry } from '@ghita/shared';
import { retrieveEnhanced } from './freshness.js';
import { EmbeddingDedup } from './compression/embedding-dedup.js';
import type { CompressableMemoryEntry } from './compression/types.js';
import type {
  BatchCosineArgmaxFn,
  BatchCosineFn,
  BatchDecayFn,
  ScoreEntriesFn,
} from './semantic/rustAddon.js';

// --- Fake native kernels (same simulation as batch-native-helpers.test) ----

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
const fakeBatchDecay: BatchDecayFn = (tss, hl, now) =>
  tss.map((ts) =>
    hl <= 0
      ? 1
      : Math.min(1, Math.max(0, Math.pow(2, -Math.max(0, now - ts) / hl))),
  );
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

// Fake whole-entry kernel (mirrors decay.rs score_entries_slice):
// per-entry half-life, raw cosine (negatives kept) else textScore,
// importance/frequency verbatim, inclusive minScore, score-desc
// sort with original-index tie-break, then limit.
const fakeScoreEntries: ScoreEntriesFn = (
  entries,
  queryVector,
  recencyWeight,
  semanticWeight,
  importanceWeight,
  frequencyWeight,
  halfLifeMs,
  now,
  minScore,
  limit,
) => {
  const scored = entries
    .map((e, index) => {
      const hl = e.halfLifeMs ?? halfLifeMs;
      const recencyScore =
        hl <= 0
          ? 1
          : Math.min(1, Math.max(0, Math.pow(2, -Math.max(0, now - e.timestamp) / hl)));
      const semanticScore =
        queryVector && e.vector ? fakeCosineOne(queryVector, e.vector) : (e.textScore ?? 0);
      const score =
        recencyWeight * recencyScore +
        semanticWeight * semanticScore +
        importanceWeight * e.importance +
        frequencyWeight * e.frequency;
      return { index, id: e.id, score, recencyScore, semanticScore };
    })
    .filter((r) => r.score >= minScore);
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit);
};

// --- retrieveEnhanced ---------------------------------------------------------

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function makeEntries(): Array<MemoryEntry & { vector?: number[] }> {
  return [
    { id: 'a', type: 'fact', content: 'alpha beta', timestamp: NOW, vector: [1, 0, 0] },
    {
      id: 'b',
      type: 'fact',
      content: 'gamma delta',
      timestamp: NOW - DAY,
      metadata: { namespace: 'archive', vector: [0, 1, 0] },
      vector: undefined,
    },
    // No vector at all — previously disabled the whole cosine batch.
    { id: 'c', type: 'fact', content: 'epsilon zeta', timestamp: NOW - 2 * DAY },
    { id: 'd', type: 'fact', content: 'eta theta', timestamp: NOW, vector: [1, 1, 0] },
  ] as Array<MemoryEntry & { vector?: number[] }>;
}

const OPTS = {
  queryVector: [1, 0, 0],
  namespaceHalfLifes: { archive: DAY },
  halfLifeMs: 7 * DAY,
  minScore: 0,
  limit: 10,
  now: NOW,
};

describe('retrieveEnhanced batch wiring', () => {
  it('JS fallback vs fake native: same ids, same order, scores within f32 tol', () => {
    const js = retrieveEnhanced(makeEntries(), OPTS, {
      batchCosine: null,
      batchDecay: null,
      scoreEntries: null,
    });
    const nat = retrieveEnhanced(makeEntries(), OPTS, {
      batchCosine: fakeBatchCosine,
      batchDecay: fakeBatchDecay,
    });
    expect(nat.map((r) => r.entry.id)).toEqual(js.map((r) => r.entry.id));
    for (let i = 0; i < js.length; i++) {
      expect(Math.abs(nat[i]!.score - js[i]!.score)).toBeLessThan(1e-6);
    }
  });

  it('multi-namespace half-lives are honoured on the batch path', () => {
    // Entry b (archive, half-life 1 day, age 1 day) must decay to 0.5 —
    // the old code only batched when every entry shared one half-life.
    const res = retrieveEnhanced(makeEntries(), OPTS, {
      batchCosine: null,
      batchDecay: null,
      scoreEntries: null,
    });
    const b = res.find((r) => r.entry.id === 'b');
    expect(b).toBeDefined();
    // composite = 0.4*0.5 (recency) + 0.3*0 (orthogonal) + 0.2*0.5 + 0.1*0
    expect(Math.abs(b!.score - 0.3)).toBeLessThan(1e-9);
  });

  it('whole-entry scoreEntries kernel agrees with the JS loop (vector path)', () => {
    const js = retrieveEnhanced(makeEntries(), OPTS, {
      batchCosine: null,
      batchDecay: null,
      scoreEntries: null,
    });
    const nat = retrieveEnhanced(makeEntries(), OPTS, { scoreEntries: fakeScoreEntries });
    expect(nat.map((r) => r.entry.id)).toEqual(js.map((r) => r.entry.id));
    for (let i = 0; i < js.length; i++) {
      expect(Math.abs(nat[i]!.score - js[i]!.score)).toBeLessThan(1e-6);
    }
  });

  it('scoreEntries kernel honours the keyword token path (no queryVector)', () => {
    const opts = { query: 'alpha beta', halfLifeMs: 7 * DAY, minScore: 0, limit: 10, now: NOW };
    const js = retrieveEnhanced(makeEntries(), opts, { scoreEntries: null });
    const nat = retrieveEnhanced(makeEntries(), opts, { scoreEntries: fakeScoreEntries });
    expect(nat.map((r) => r.entry.id)).toEqual(js.map((r) => r.entry.id));
    for (let i = 0; i < js.length; i++) {
      expect(Math.abs(nat[i]!.score - js[i]!.score)).toBeLessThan(1e-6);
    }
    // 'a' matches both query tokens -> semantic 1, recency 1 -> 0.4+0.3+0.1
    const a = nat.find((r) => r.entry.id === 'a');
    expect(Math.abs(a!.score - 0.8)).toBeLessThan(1e-9);
  });

  it('malformed scoreEntries reply falls back to the JS loop', () => {
    const broken: ScoreEntriesFn = () => [{ index: 99, id: 'x', score: 1, recencyScore: 1, semanticScore: 1 }];
    const js = retrieveEnhanced(makeEntries(), OPTS, { scoreEntries: null });
    const nat = retrieveEnhanced(makeEntries(), OPTS, { scoreEntries: broken });
    expect(nat.map((r) => [r.entry.id, r.score])).toEqual(js.map((r) => [r.entry.id, r.score]));
  });
});

// --- EmbeddingDedup.findSimilar ----------------------------------------------

function compressable(id: string, embedding: number[]): CompressableMemoryEntry {
  return {
    id,
    type: 'note',
    content: `content ${id}`,
    timestamp: NOW,
    tier: 'warm',
    accessCount: 0,
    lastAccessedAt: NOW,
    importance: 0.5,
    embedding,
  } as CompressableMemoryEntry;
}

describe('EmbeddingDedup.findSimilar batch wiring', () => {
  it('JS fallback and fake native agree on the best match', async () => {
    const dedup = new EmbeddingDedup();
    await dedup.add(compressable('x', [0, 1, 0]));
    await dedup.add(compressable('y', [1, 0, 0]));
    await dedup.add(compressable('z', [0, 0, 1]));

    const js = dedup.findSimilar([1, 0, 0], null);
    const nat = dedup.findSimilar([1, 0, 0], fakeArgmax);
    expect(js?.id).toBe('y');
    expect(nat?.id).toBe('y');
    expect(Math.abs((nat?.similarity ?? 0) - (js?.similarity ?? 0))).toBeLessThan(1e-6);
  });

  it('empty index returns null on both paths', () => {
    const dedup = new EmbeddingDedup();
    expect(dedup.findSimilar([1, 0], null)).toBeNull();
    expect(dedup.findSimilar([1, 0], fakeArgmax)).toBeNull();
  });

  it('tie keeps the earliest inserted entry on both paths', async () => {
    const dedup = new EmbeddingDedup();
    await dedup.add(compressable('first', [1, 1]));
    await dedup.add(compressable('second', [2, 2]));
    expect(dedup.findSimilar([1, 1], null)?.id).toBe('first');
    expect(dedup.findSimilar([1, 1], fakeArgmax)?.id).toBe('first');
  });
});
