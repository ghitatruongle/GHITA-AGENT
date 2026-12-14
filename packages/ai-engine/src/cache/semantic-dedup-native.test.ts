// Native cosineBatch wiring for SemanticDedup (modelled on ingest's
// retrieval-cosine-native.test.ts):
// - with a correct cosineBatch registered, findSimilar/findAllSimilar equal
//   the pure-JS path exactly (selection and scores never change);
// - with cosineBatch absent/throwing/malformed, results are still the JS
//   ones (fallback must be behaviour-identical, per the rollout contract);
// - the probe runs lazily on the first scan, once per instance, and a
//   malformed batch reply latches the instance back to JS.
// On machines without the built addon these fixtures use hand-rolled fakes,
// so the file is CI-safe either way.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { SemanticDedup } from './semantic-dedup.js';
import type { EmbeddingProvider } from './types.js';

// Deterministic 4-dim vectors per text (query text included).
const VECTORS = new Map<string, number[]>([
  ['query', [1, 0, 0, 0]],
  ['identical', [1, 0, 0, 0]], // cosine 1 vs query
  ['close', [1, 0.1, 0, 0]], // cosine ≈ 0.995 vs query
  ['far', [0, 1, 0, 0]], // cosine 0 vs query
  ['zero', [0, 0, 0, 0]], // cosine 0 (zero-norm)
  ['short', [1, 0]], // cosine 0 (length mismatch)
]);

const embedder: EmbeddingProvider = {
  embed: async (text: string) => [...(VECTORS.get(text) ?? [0, 0, 0, 1])],
};

// A contract-correct cosineBatch (length mismatch/zero-norm → 0), mirroring
// the addon's f64 semantics via the same JS cosine the class ships.
function cosineBatchFake(
  query: readonly number[],
  candidates: readonly (readonly number[])[],
): number[] {
  const dedup = new SemanticDedup(embedder);
  return candidates.map((c) => dedup.cosineSimilarity([...query], [...c]));
}

async function seededDedup(): Promise<SemanticDedup> {
  const dedup = new SemanticDedup(embedder);
  await dedup.add('identical');
  await dedup.add('close');
  await dedup.add('far');
  return dedup;
}

afterEach(() => {
  unregisterNative('retrieval');
});

async function runScans(dedup: SemanticDedup) {
  return {
    similar: await dedup.findSimilar('query'),
    all: await dedup.findAllSimilar('query', 5),
    stats: dedup.stats,
  };
}

describe('SemanticDedup native cosineBatch', () => {
  it('matches the JS path exactly when cosineBatch is present', async () => {
    const jsDedup = await seededDedup();
    const js = await runScans(jsDedup);

    registerNative('retrieval', { cosineBatch: cosineBatchFake } as never);
    const nativeDedup = await seededDedup();
    const native = await runScans(nativeDedup);

    expect(native).toEqual(js);
    expect(native.similar?.key).toBe('identical');
    expect(native.similar?.score).toBeCloseTo(1, 6);
    expect(native.all.map((r) => r.key)).toEqual(['identical', 'close']);
  });

  it('keeps the earliest entry on a score tie, with and without native', async () => {
    // Both entries score exactly 1 — strict `>` in the scan must keep the
    // first inserted one regardless of how the scores were computed.
    const jsDedup = new SemanticDedup(embedder);
    await jsDedup.add('identical');
    await jsDedup.add('query'); // same vector [1,0,0,0]
    expect((await jsDedup.findSimilar('query'))?.key).toBe('identical');

    registerNative('retrieval', { cosineBatch: cosineBatchFake } as never);
    const nativeDedup = new SemanticDedup(embedder);
    await nativeDedup.add('identical');
    await nativeDedup.add('query');
    expect((await nativeDedup.findSimilar('query'))?.key).toBe('identical');
  });

  it('scores zero-norm and length-mismatched entries as 0, native and JS alike', async () => {
    const jsDedup = new SemanticDedup(embedder);
    await jsDedup.add('zero');
    await jsDedup.add('short');
    const jsAll = await jsDedup.findAllSimilar('query', 5);
    expect(jsAll).toEqual([]);
    expect(await jsDedup.findSimilar('query')).toBeNull();

    registerNative('retrieval', { cosineBatch: cosineBatchFake } as never);
    const nativeDedup = new SemanticDedup(embedder);
    await nativeDedup.add('zero');
    await nativeDedup.add('short');
    expect(await nativeDedup.findAllSimilar('query', 5)).toEqual(jsAll);
    expect(await nativeDedup.findSimilar('query')).toBeNull();
  });

  it('probes lazily once, then batches once per scan', async () => {
    const batch = vi.fn(cosineBatchFake);
    registerNative('retrieval', { cosineBatch: batch } as never);
    const dedup = await seededDedup();
    expect(batch).not.toHaveBeenCalled(); // no probe at construction/add time
    await dedup.findSimilar('query');
    expect(batch).toHaveBeenCalledTimes(2); // probe + first batch
    const [, candidates] = batch.mock.calls[1] ?? [];
    expect(candidates).toHaveLength(3);
    await dedup.findAllSimilar('query', 5);
    expect(batch).toHaveBeenCalledTimes(3); // cached probe; one batch per scan
  });

  it('falls back to JS when cosineBatch is absent from the addon', async () => {
    const jsDedup = await seededDedup();
    const js = await runScans(jsDedup);

    registerNative('retrieval', {} as never);
    const noBatchDedup = await seededDedup();
    expect(await runScans(noBatchDedup)).toEqual(js);
  });

  it('falls back to JS when the probe returns a malformed result', async () => {
    const jsDedup = await seededDedup();
    const js = await runScans(jsDedup);

    const badProbe = vi.fn(() => [0.5]); // probe demands exactly [1]
    registerNative('retrieval', { cosineBatch: badProbe } as never);
    const dedup = await seededDedup();
    expect(await runScans(dedup)).toEqual(js);
    // The failed probe never uses the batch for real candidates.
    expect(badProbe).toHaveBeenCalledWith([1, 0], [[1, 0]]);
  });

  it('falls back to JS when cosineBatch throws or returns malformed results', async () => {
    const jsDedup = await seededDedup();
    const js = await runScans(jsDedup);

    const throwing = vi.fn(
      (q: readonly number[], cs: readonly (readonly number[])[]) => {
        if (q.length === 2) return cosineBatchFake(q, cs); // probe passes
        throw new Error('addon boom');
      },
    );
    registerNative('retrieval', { cosineBatch: throwing } as never);
    const throwingDedup = await seededDedup();
    expect(await runScans(throwingDedup)).toEqual(js);
    // Latched off after the malformed reply: later scans skip native calls.
    const callsAfterLatch = throwing.mock.calls.length;
    await throwingDedup.findSimilar('query');
    expect(throwing.mock.calls.length).toBe(callsAfterLatch);

    // Probe-ok but batch-malformed: wrong length on the real call.
    registerNative('retrieval', {
      cosineBatch: (q: readonly number[], cs: readonly (readonly number[])[]) =>
        q.length === 2 ? cosineBatchFake(q, cs) : [1],
    } as never);
    const shortDedup = await seededDedup();
    expect(await runScans(shortDedup)).toEqual(js);

    registerNative('retrieval', {
      cosineBatch: (_q: readonly number[], cs: readonly (readonly number[])[]) =>
        cs.map(() => Number.NaN),
    } as never);
    const nanDedup = await seededDedup();
    expect(await runScans(nanDedup)).toEqual(js);
  });
});
