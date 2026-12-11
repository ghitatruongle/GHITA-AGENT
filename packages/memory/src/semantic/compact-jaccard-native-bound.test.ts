// Entry-count bound for the native flat-Jaccard leg
// (FLAT_JACCARD_NATIVE_MAX_ENTRIES in compact.ts):
// - N = bound + 1: native (including the probe) is never invoked and
//   deduplicate degenerates to the exact JS result;
// - N = bound (exact boundary): native is still used (probe + real call);
// - N below the bound: unchanged behaviour — probe once per instance,
//   one native call per deduplicate pass.
// The bound is imported from compact.ts rather than restated here so the
// tests track it if the constant ever changes. Real-bound fixtures use
// pairwise-disjoint unique tokens, so every Jaccard is 0 off-diagonal:
// the JS path keeps all entries and the counting fake can answer a real
// call with an all-zero matrix without doing O(N²) set work. The 4-entry
// probe fixture is answered with a hand-computed contract-correct matrix.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { MemoryCompactor, FLAT_JACCARD_NATIVE_MAX_ENTRIES } from './compact.js';
import type { CompactableEntry } from './compact.js';

type FlatFn = (
  tokenIds: number[],
  offsets: number[],
  sizes: number[],
  threshold: number,
) => { ids: Uint32Array; scores: Float32Array } | null;

/** N entries whose token sets are pairwise disjoint (Jaccard 0 pairwise). */
function disjointEntries(n: number): CompactableEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `e${i}`,
    content: `tok${i}alpha tok${i}beta`,
    timestamp: 1000 + i,
  }));
}

/** Counting fake: contract-correct 4-entry probe reply (identical=1,
 * disjoint=0, empty/empty=1, empty/non-empty=0, symmetric, zero diagonal —
 * the same fixture matrix as the probe expects); any other size gets an
 * all-zero adjacency, exact for the pairwise-disjoint fixtures below. */
const countingFake = vi.fn<FlatFn>((tokenIds, offsets) => {
  const n = offsets.length - 1;
  const ids = Uint32Array.from({ length: n }, (_, i) => i);
  if (n === 4) {
    return {
      ids,
      scores: Float32Array.from([
        0, 1, 0, 0,
        1, 0, 0, 0,
        0, 0, 0, 0,
        0, 0, 0, 0,
      ]),
    };
  }
  void tokenIds;
  return { ids, scores: new Float32Array(n * n) };
});

/** Pure-JS reference: no native registered, fresh compactor. */
function jsDedup(
  entries: CompactableEntry[],
): ReturnType<MemoryCompactor['deduplicate']> {
  unregisterNative('retrieval');
  return new MemoryCompactor({}).deduplicate(entries);
}

afterEach(() => {
  unregisterNative('retrieval');
  countingFake.mockClear();
});

describe('compact flat Jaccard native entry-count bound', () => {
  it('skips native entirely above the bound and matches the JS path (N = bound + 1)', () => {
    const entries = disjointEntries(FLAT_JACCARD_NATIVE_MAX_ENTRIES + 1);
    const js = jsDedup(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: countingFake } as never);
    countingFake.mockClear();
    const native = new MemoryCompactor({}).deduplicate(entries);

    expect(countingFake).not.toHaveBeenCalled(); // not even the probe
    expect(native).toEqual(js);
    expect(native.kept).toHaveLength(FLAT_JACCARD_NATIVE_MAX_ENTRIES + 1);
    expect(native.removed).toEqual([]);
  });

  it('leaves the instance usable for native after an above-bound call', () => {
    // An above-bound call must not latch or consume the probe: a later
    // within-bound call on the SAME instance still probes + uses native.
    registerNative('retrieval', { jaccardAdjacencyFlat: countingFake } as never);
    countingFake.mockClear();
    const compactor = new MemoryCompactor({});

    compactor.deduplicate(disjointEntries(FLAT_JACCARD_NATIVE_MAX_ENTRIES + 1));
    expect(countingFake).not.toHaveBeenCalled();

    const small = disjointEntries(3);
    const expected = jsDedup(small);
    registerNative('retrieval', { jaccardAdjacencyFlat: countingFake } as never);
    countingFake.mockClear();
    expect(compactor.deduplicate(small)).toEqual(expected);
    expect(countingFake).toHaveBeenCalledTimes(2); // probe + real call
  });

  it('uses native at exactly the bound (N = bound)', () => {
    const entries = disjointEntries(FLAT_JACCARD_NATIVE_MAX_ENTRIES);
    const js = jsDedup(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: countingFake } as never);
    countingFake.mockClear();
    const native = new MemoryCompactor({}).deduplicate(entries);

    expect(native).toEqual(js);
    // probe (4 entries) + one real call at the bound
    expect(countingFake).toHaveBeenCalledTimes(2);
    expect(countingFake.mock.calls[1]?.[1].length - 1).toBe(
      FLAT_JACCARD_NATIVE_MAX_ENTRIES,
    );
  });

  it('uses native below the bound exactly as before (small N)', () => {
    // Pairwise-disjoint contents, so the counting fake's all-zero real
    // reply is exact and the native result must equal the JS reference.
    const entries: CompactableEntry[] = [
      { id: 'a', content: 'alpha beta gamma delta', timestamp: 1000 },
      { id: 'b', content: 'epsilon zeta eta theta', timestamp: 2000 },
      { id: 'c', content: 'unrelated words entirely here', timestamp: 3000 },
    ];
    const js = jsDedup(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: countingFake } as never);
    countingFake.mockClear();
    const compactor = new MemoryCompactor({});
    expect(compactor.deduplicate(entries)).toEqual(js);
    expect(countingFake).toHaveBeenCalledTimes(2); // probe + real call
    // Probe is cached per instance: the second pass adds exactly one call.
    expect(compactor.deduplicate(entries)).toEqual(js);
    expect(countingFake).toHaveBeenCalledTimes(3);
    expect(js.kept.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(js.removed).toEqual([]);
  });
});
