// Flat-buffer native cosine wiring for HybridRetriever.retrieve:
// - with a contract-correct `cosineBatchFlat` registered, results equal the
//   pure-JS path, the flat leg is preferred over the Vec<Vec<>> leg, and it
//   runs once per retrieve (plus one probe at construction);
// - flat absent / probe-broken / throwing / malformed → Vec<Vec<>> leg, then
//   JS, recomputed within the same call (behaviour-identical fallback);
// - ragged candidates never reach the flat leg (no per-slice length in a
//   flat buffer), so the old mismatch→0 semantics are preserved;
// - MMR selection never uses any batch leg (kept on the JS loop on purpose).
// Hand-rolled fakes only — no real .node needed, CI-safe.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { HybridRetriever, cosineSimilarity } from './retrieval.js';
import type { Chunk } from './types.js';

const CHUNKS: Chunk[] = [
  { id: 'c1', docPath: 'a.md', index: 0, text: 'the red fox jumps', tokenEstimate: 4 },
  { id: 'c2', docPath: 'a.md', index: 1, text: 'the blue sky is clear', tokenEstimate: 5 },
  { id: 'c3', docPath: 'b.md', index: 0, text: 'green logs drift downstream', tokenEstimate: 4 },
];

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

// The constructor probe call: query [1,0], flat [1,0, 0,1], dim=2 → [1, 0].
function isProbeCall(query: Float64Array, flat: Float64Array, dim: number): boolean {
  return (
    dim === 2 &&
    query.length === 2 &&
    query[0] === 1 &&
    query[1] === 0 &&
    flat.length === 4 &&
    flat[0] === 1 &&
    flat[1] === 0 &&
    flat[2] === 0 &&
    flat[3] === 1
  );
}

// A contract-correct cosineBatchFlat: full dim-sized slices only (a trailing
// remainder is never scored), dim=0 / empty query → 0s, zero-norm slice → 0.
function cosineBatchFlatFake(query: Float64Array, flat: Float64Array, dim: number): number[] {
  if (dim <= 0) return [];
  const count = Math.floor(flat.length / dim);
  const scores: number[] = [];
  for (let i = 0; i < count; i++) {
    const slice = Array.from(flat.subarray(i * dim, (i + 1) * dim));
    scores.push(query.length === 0 ? 0 : cosineSimilarity([...query], slice));
  }
  return scores;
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

function register(impl: unknown): void {
  unregisterNative('retrieval');
  registerNative('retrieval', impl as never);
}

async function retrieveWith(impl: unknown, options: { useNative?: boolean } = {}) {
  if (impl !== undefined) register(impl);
  const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0, ...options });
  return retriever.retrieve('fox', 3);
}

describe('HybridRetriever native cosineBatchFlat (flat buffer leg)', () => {
  it('matches the JS path exactly and is preferred over the Vec<Vec<>> leg', async () => {
    const flat = vi.fn(cosineBatchFlatFake);
    const batch = vi.fn(cosineBatchFake);
    register({ Bm25Index: FakeBm25, cosineBatch: batch, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    const native = await retriever.retrieve('fox', 3);
    const js = await retrieveWith(undefined, { useNative: false });
    expect(native).toEqual(js);
    expect(native.map((r) => r.chunkId)).toContain('c1');
    expect(native[0]?.source).toBe('hybrid');
    // Flat preferred: probe(1) + one batch call; Vec leg only its probe.
    expect(flat).toHaveBeenCalledTimes(2);
    expect(batch).toHaveBeenCalledTimes(1);
    // The real call crosses once with continuous Float64Arrays, dim = query len.
    const [probeQuery, probeFlat, probeDim] = flat.mock.calls[0] ?? [];
    expect(probeQuery).toBeInstanceOf(Float64Array);
    expect([...(probeQuery ?? [])]).toEqual([1, 0]);
    expect(probeFlat).toBeInstanceOf(Float64Array);
    expect([...(probeFlat ?? [])]).toEqual([1, 0, 0, 1]);
    expect(probeDim).toBe(2);
    const [queryArg, flatArg, dimArg] = flat.mock.calls[1] ?? [];
    expect(queryArg).toBeInstanceOf(Float64Array);
    expect([...(queryArg ?? [])]).toEqual([1, 0, 0, 0]);
    expect(flatArg).toBeInstanceOf(Float64Array);
    expect([...(flatArg ?? [])]).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    expect(dimArg).toBe(4);
  });

  it('probes once at construction, then batches once per retrieve', async () => {
    const flat = vi.fn(cosineBatchFlatFake);
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(flat).toHaveBeenCalledTimes(1); // the probe
    await retriever.retrieve('fox', 2);
    expect(flat).toHaveBeenCalledTimes(2);
    await retriever.retrieve('fox', 2);
    expect(flat).toHaveBeenCalledTimes(3); // probe + 2 retrieves, no re-probe
  });

  it('keeps the Vec<Vec<>> leg when the addon has no flat export', async () => {
    const batch = vi.fn(cosineBatchFake);
    const withBatch = await retrieveWith({ Bm25Index: FakeBm25, cosineBatch: batch });
    const js = await retrieveWith(undefined, { useNative: false });
    expect(withBatch).toEqual(js);
    expect(batch).toHaveBeenCalledTimes(2); // probe + one batch call
  });

  it('falls back to JS when neither native batch leg exists', async () => {
    const noBatch = await retrieveWith({ Bm25Index: FakeBm25 });
    const js = await retrieveWith(undefined, { useNative: false });
    expect(noBatch).toEqual(js);
  });

  it('falls back to the Vec<Vec<>> leg in the same call when flat throws, then disables flat', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    const flat = vi.fn((query: Float64Array, buf: Float64Array, dim: number): number[] => {
      if (isProbeCall(query, buf, dim)) return [1, 0];
      throw new Error('flat boom');
    });
    const batch = vi.fn(cosineBatchFake);
    register({ Bm25Index: FakeBm25, cosineBatch: batch, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(2); // probe + the throwing real call
    expect(batch).toHaveBeenCalledTimes(2); // probe + same-call fallback
    await retriever.retrieve('fox', 3);
    expect(flat).toHaveBeenCalledTimes(2); // disabled for this instance
    expect(batch).toHaveBeenCalledTimes(3);
  });

  it('falls back to JS in the same call when flat returns the wrong length, then disables flat', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    const flat = vi.fn((query: Float64Array, buf: Float64Array, dim: number): number[] =>
      isProbeCall(query, buf, dim) ? [1, 0] : [0],
    );
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(2);
    await retriever.retrieve('fox', 3);
    expect(flat).toHaveBeenCalledTimes(2); // disabled; JS leg from here on
  });

  it('falls back to the Vec<Vec<>> leg when flat returns NaN scores', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    const flat = vi.fn((query: Float64Array, buf: Float64Array, dim: number): number[] => {
      if (isProbeCall(query, buf, dim)) return [1, 0];
      return Array.from({ length: Math.floor(buf.length / dim) }, () => Number.NaN);
    });
    register({ Bm25Index: FakeBm25, cosineBatch: cosineBatchFake, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(2);
  });

  it('probes to null on wrong probe answers or a throwing probe (Vec leg kept)', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    // Probe-shaped reply, wrong values: [0, 0] instead of [1, 0].
    const wrongProbe = vi.fn((): number[] => [0, 0]);
    register({
      Bm25Index: FakeBm25,
      cosineBatch: cosineBatchFake,
      cosineBatchFlat: wrongProbe,
    });
    const wrong = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await wrong.retrieve('fox', 3)).toEqual(js);
    expect(wrongProbe).toHaveBeenCalledTimes(1); // probe only, never the real leg
    // Probe throws outright.
    const throwingProbe = vi.fn((): number[] => {
      throw new Error('no flat here');
    });
    register({
      Bm25Index: FakeBm25,
      cosineBatch: cosineBatchFake,
      cosineBatchFlat: throwingProbe,
    });
    const throwing = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await throwing.retrieve('fox', 3)).toEqual(js);
    expect(throwingProbe).toHaveBeenCalledTimes(1);
  });

  it('tolerates a Float64Array reply (ArrayLike) from the flat leg', async () => {
    const js = await retrieveWith(undefined, { useNative: false });
    const flat = vi.fn((query: Float64Array, buf: Float64Array, dim: number): number[] => {
      if (isProbeCall(query, buf, dim)) return [1, 0];
      return Float64Array.from(cosineBatchFlatFake(query, buf, dim)) as unknown as number[];
    });
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(2); // probe + real leg used
  });

  it('never probes either batch leg when useNative is false (JS path untouched)', async () => {
    const flat = vi.fn(cosineBatchFlatFake);
    const batch = vi.fn(cosineBatchFake);
    register({ Bm25Index: FakeBm25, cosineBatch: batch, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, vectors, {
      vectorThreshold: 0,
      useNative: false,
    });
    expect(retriever.usingNative()).toBe(false);
    await retriever.retrieve('fox', 2);
    expect(flat).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });
});

describe('HybridRetriever flat leg length handling', () => {
  it('skips the flat leg for a ragged candidate (Vec leg, then JS — scores unchanged)', async () => {
    const mismatchVectors = new Map<string, number[]>([
      ['fox', [1, 0, 0, 0]],
      // c1 is shorter than the query: a flat buffer cannot express this.
      ['the red fox jumps', [1, 0]],
      ['the blue sky is clear', [0, 1, 0, 0]],
      ['green logs drift downstream', [0, 0, 1, 0]],
    ]);
    const provider = {
      embed: async (text: string) => [...(mismatchVectors.get(text) ?? [0, 0, 0, 1])],
    };
    const js = await new HybridRetriever(CHUNKS, provider, {
      vectorThreshold: 0,
      useNative: false,
    }).retrieve('fox', 3);

    const flat = vi.fn(cosineBatchFlatFake);
    register({
      Bm25Index: FakeBm25,
      cosineBatch: cosineBatchFake,
      cosineBatchFlat: flat,
    });
    const withBoth = new HybridRetriever(CHUNKS, provider, { vectorThreshold: 0 });
    expect(await withBoth.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(1); // probe only — real call stayed off flat

    const flatOnly = vi.fn(cosineBatchFlatFake);
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flatOnly });
    const jsLeg = new HybridRetriever(CHUNKS, provider, { vectorThreshold: 0 });
    expect(await jsLeg.retrieve('fox', 3)).toEqual(js);
    expect(flatOnly).toHaveBeenCalledTimes(1);
  });

  it('uses the flat leg for a uniform-length zero-norm candidate (score 0 there)', async () => {
    const zeroNormVectors = new Map<string, number[]>([
      ['fox', [1, 0, 0, 0]],
      ['the red fox jumps', [1, 0, 0, 0]],
      ['the blue sky is clear', [0, 0, 0, 0]],
      ['green logs drift downstream', [0, 1, 0, 0]],
    ]);
    const provider = {
      embed: async (text: string) => [...(zeroNormVectors.get(text) ?? [0, 0, 0, 1])],
    };
    const js = await new HybridRetriever(CHUNKS, provider, {
      vectorThreshold: 0,
      useNative: false,
    }).retrieve('fox', 3);
    const flat = vi.fn(cosineBatchFlatFake);
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, provider, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(2); // probe + real flat call
  });

  it('skips the flat leg for an empty query vector', async () => {
    const provider = {
      embed: async (text: string) =>
        text === 'fox' ? [] : [...(VECTORS.get(text) ?? [0, 0, 0, 1])],
    };
    const js = await new HybridRetriever(CHUNKS, provider, {
      vectorThreshold: 0,
      useNative: false,
    }).retrieve('fox', 3);
    const flat = vi.fn(cosineBatchFlatFake);
    register({ Bm25Index: FakeBm25, cosineBatchFlat: flat });
    const retriever = new HybridRetriever(CHUNKS, provider, { vectorThreshold: 0 });
    expect(await retriever.retrieve('fox', 3)).toEqual(js);
    expect(flat).toHaveBeenCalledTimes(1); // probe only
  });
});

describe('HybridRetriever MMR guard (flat leg stays out)', () => {
  it('selection is identical with and without a registered cosineBatchFlat', async () => {
    register({
      Bm25Index: FakeBm25,
      cosineBatch: cosineBatchFake,
      cosineBatchFlat: cosineBatchFlatFake,
    });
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
