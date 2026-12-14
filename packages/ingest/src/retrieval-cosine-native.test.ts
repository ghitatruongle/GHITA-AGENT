// Native cosineBatch wiring for HybridRetriever.retrieve (hotspot 1):
// - with a correct cosineBatch registered, results equal the pure-JS path
//   and the batch runs once per retrieve (plus one probe at construction);
// - with cosineBatch absent/throwing/malformed, results are still the JS
//   ones (fallback must be behaviour-identical, per the rollout contract);
// - MMR selection never uses the batch (kept on the JS loop on purpose).
// On machines without the built addon these fixtures use hand-rolled fakes,
// so the file is CI-safe either way.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { HybridRetriever, cosineSimilarity } from './retrieval.js';
import type { Chunk } from './types.js';

const CHUNKS: Chunk[] = [
  { id: 'c1', docPath: 'a.md', index: 0, text: 'the red fox jumps', tokenEstimate: 4 },
  { id: 'c2', docPath: 'a.md', index: 1, text: 'the blue sky is clear', tokenEstimate: 5 },
  { id: 'c3', docPath: 'b.md', index: 0, text: 'green logs drift downstream', tokenEstimate: 4 },
];

// Distinct deterministic vectors per text (query text included).
const VECTORS = new Map<string, number[]>([
  ['fox', [1, 0, 0, 0]],
  ['the red fox jumps', [1, 0, 0, 0]],
  ['the blue sky is clear', [0, 1, 0, 0]],
  ['green logs drift downstream', [0, 0, 1, 0]],
]);
const vectors = {
  embed: async (text: string) => [...(VECTORS.get(text) ?? [0, 0, 0, 1])],
};

// A contract-correct cosineBatch (length mismatch/empty/zero-norm → 0).
function cosineBatchFake(query: readonly number[], candidates: readonly (readonly number[])[]) {
  return candidates.map((c) => cosineSimilarity([...query], [...c]));
}

class FakeBm25 {
  constructor(public chunks: Array<{ id: number; text: string }>) {}
  query(query: string, topK?: number) {
    const ids: number[] = [];
    const scores: number[] = [];
    this.chunks.forEach((c, i) => {
      if (c.text.includes(query)) {
        ids.push(i);
        scores.push(1);
      }
    });
    if (topK !== undefined) {
      ids.length = Math.min(ids.length, topK);
      scores.length = ids.length;
    }
    return { ids: new Uint32Array(ids), scores: new Float32Array(scores) };
  }
  get size() {
    return this.chunks.length;
  }
}

afterEach(() => {
  unregisterNative('retrieval');
});

async function retrieveWith(impl: unknown, options: { useNative?: boolean } = {}) {
  if (impl !== undefined) registerNative('retrieval', impl as never);
  const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0, ...options });
  return retriever.retrieve('fox', 3);
}

describe('HybridRetriever native cosineBatch (hotspot 1)', () => {
  it('matches the JS path exactly when cosineBatch is present', async () => {
    const native = await retrieveWith({ Bm25Index: FakeBm25, cosineBatch: cosineBatchFake });
    const js = await retrieveWith(undefined, { useNative: false });
    expect(native).toEqual(js);
    expect(native.map((r) => r.chunkId)).toContain('c1');
    expect(native[0]?.source).toBe('hybrid');
  });

  it('probes once at construction, then batches once per retrieve', async () => {
    const batch = vi.fn(cosineBatchFake);
    registerNative('retrieval', { Bm25Index: FakeBm25, cosineBatch: batch } as never);
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(batch).toHaveBeenCalledTimes(1); // the probe
    await retriever.retrieve('fox', 2);
    expect(batch).toHaveBeenCalledTimes(2); // probe + one batch call
    const [, candidates] = batch.mock.calls[1] ?? [];
    expect(candidates).toHaveLength(CHUNKS.length);
  });

  it('falls back to JS when cosineBatch is absent from the addon', async () => {
    const noBatch = await retrieveWith({ Bm25Index: FakeBm25 });
    const js = await retrieveWith(undefined, { useNative: false });
    expect(noBatch).toEqual(js);
  });

  it('falls back to JS when cosineBatch throws or returns malformed results', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    const throwing = await retrieveWith({
      Bm25Index: FakeBm25,
      cosineBatch: () => {
        throw new Error('addon boom');
      },
    });
    expect(throwing).toEqual(js);
    // Probe-ok but batch-malformed: the probe vector [1,0]×[[1,0]] returns
    // [1] (length 1, correct), but the real call gets a wrong-length reply.
    const short = await retrieveWith({
      Bm25Index: FakeBm25,
      cosineBatch: (q: readonly number[], cs: readonly (readonly number[])[]) =>
        q.length === CHUNKS.length ? [1] : cosineBatchFake(q, cs),
    });
    expect(short).toEqual(js);
    const nan = await retrieveWith({
      Bm25Index: FakeBm25,
      cosineBatch: (_q: readonly number[], cs: readonly (readonly number[])[]) =>
        cs.map(() => Number.NaN),
    });
    expect(nan).toEqual(js);
  });

  it('never probes when useNative is false (JS path untouched)', async () => {
    const batch = vi.fn(cosineBatchFake);
    registerNative('retrieval', { Bm25Index: FakeBm25, cosineBatch: batch } as never);
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0, useNative: false });
    expect(retriever.usingNative()).toBe(false);
    await retriever.retrieve('fox', 2);
    expect(batch).not.toHaveBeenCalled();
  });
});

describe('HybridRetriever MMR guard (hotspot 2 stays JS)', () => {
  it('selection is identical with and without a registered cosineBatch', async () => {
    registerNative('retrieval', { Bm25Index: FakeBm25, cosineBatch: cosineBatchFake } as never);
    const withNative = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    const nativeMmr = await withNative.retrieveMMR('fox', 2, 0.7);
    unregisterNative('retrieval');
    const jsOnly = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0, useNative: false });
    const jsMmr = await jsOnly.retrieveMMR('fox', 2, 0.7);
    expect(nativeMmr).toEqual(jsMmr);
    expect(nativeMmr.length).toBeGreaterThan(0);
    expect(nativeMmr.every((r) => r.source === 'mmr')).toBe(true);
  });
});
