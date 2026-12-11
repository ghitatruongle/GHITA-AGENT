// Flat Jaccard native wiring for deduplicate/groupSimilar (probe+fallback):
// - with a contract-correct jaccardAdjacencyFlat registered, deduplicate/
//   groupSimilar equal the pure-JS path exactly, including the keep-newer
//   replacement and the empty-set conventions. The real addon returns a
//   thresholded 0/1 adjacency matrix, and these fakes mirror that real
//   QueryResult shape ({ ids: Uint32Array, scores: Float32Array }) rather
//   than an assumed combined surface.
// - with the export absent, malformed, or throwing, results are still the
//   JS ones (fallback must be behaviour-identical, per the rollout
//   contract) — never a per-pair mix of native and JS numbers;
// - boundary thresholds (similarity exactly equal to dedupThreshold /
//   mergeThreshold) behave identically on both paths.
// Fakes are hand-rolled from the real flat contract, so the file is
// CI-safe on machines without the built retrieval addon.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { MemoryCompactor } from './compact.js';
import type { CompactableEntry } from './compact.js';

type FlatFn = (
  tokenIds: number[],
  offsets: number[],
  sizes: number[],
  threshold: number,
) => { ids: Uint32Array; scores: Float32Array } | null;

/** Read one entry's id slice out of a flat call's inputs. */
function sliceOf(
  tokenIds: number[],
  offsets: number[],
  index: number,
): number[] {
  return tokenIds.slice(offsets[index], offsets[index + 1]);
}

/** JS oracle for pairwise intersections over flat slices. */
function intersections(sets: number[][]): number[] {
  const counts: number[] = [];
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const a = new Set(sets[i]);
      let shared = 0;
      for (const t of sets[j]!) if (a.has(t)) shared++;
      counts.push(shared);
    }
  }
  return counts;
}

/** Contract-correct real-addon fake: thresholded adjacency in the actual
 * QueryResult shape emitted by crates/retrieval ({ ids, scores }). Uses the
 * production empty-set convention (both empty -> 1) and the caller threshold
 * passed by compact.ts. */
function adjacencyFake(
  tokenIds: number[],
  offsets: number[],
  sizes: number[],
  threshold: number,
): { ids: Uint32Array; scores: Float32Array } {
  const n = offsets.length - 1;
  const sets = Array.from({ length: n }, (_, i) => sliceOf(tokenIds, offsets, i));
  const matrix = new Array<number>(n * n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue; // real addon diagonal is always 0
      const a = sets[i]!;
      const b = sets[j]!;
      let sim: number;
      if (a.length === 0 && b.length === 0) sim = 1;
      else if (a.length === 0 || b.length === 0) sim = 0;
      else {
        const sa = new Set(a);
        let inter = 0;
        for (const t of b) if (sa.has(t)) inter++;
        const union = a.length + b.length - inter;
        sim = union === 0 ? 0 : inter / union;
      }
      matrix[i * n + j] = sim >= threshold ? 1 : 0;
    }
  }
  void sizes;
  return {
    ids: Uint32Array.from({ length: n }, (_, i) => i),
    scores: Float32Array.from(matrix),
  };
}

function jaccardOracle(a: number[], b: number[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  let inter = 0;
  for (const t of b) if (sa.has(t)) inter++;
  const union = a.length + b.length - inter;
  return union === 0 ? 0 : inter / union;
}

function entriesOf(specs: Array<{ id: string; content: string; ts: number }>): CompactableEntry[] {
  return specs.map((s) => ({ id: s.id, content: s.content, timestamp: s.ts }));
}

afterEach(() => {
  unregisterNative('retrieval');
});

/** Baseline JS reference run (no native registered). */
function jsReference(
  entries: CompactableEntry[],
  config?: ConstructorParameters<typeof MemoryCompactor>[0],
): { dedup: ReturnType<MemoryCompactor['deduplicate']> } {
  unregisterNative('retrieval');
  const compactor = new MemoryCompactor(config);
  return { dedup: compactor.deduplicate(entries) };
}

/** groupSimilar is private; exercise it through compact() group merging. */
function compactIds(
  entries: CompactableEntry[],
  config: ConstructorParameters<typeof MemoryCompactor>[0],
): Array<{ id: string; mergedFrom?: unknown }> {
  const compactor = new MemoryCompactor(config);
  return compactor.compact(entries).entries.map((e) => ({
    id: e.id,
    mergedFrom: e.metadata?.mergedFrom as unknown,
  }));
}

describe('compact flat Jaccard native (adjacency surface)', () => {
  it('matches the JS path exactly when adjacency is present', () => {
    const entries = entriesOf([
      { id: 'a', content: 'alpha beta gamma delta', ts: 1000 },
      { id: 'b', content: 'alpha beta gamma delta', ts: 2000 },
      { id: 'c', content: 'unrelated words entirely here', ts: 3000 },
      { id: 'd', content: 'alpha beta gamma', ts: 4000 },
    ]);
    const js = jsReference(entries);

    const batch = vi.fn<FlatFn>((t, o, s, th) => adjacencyFake(t, o, s, th));
    registerNative('retrieval', { jaccardAdjacencyFlat: batch } as never);
    const native = new MemoryCompactor({}).deduplicate(entries);

    expect(native).toEqual(js.dedup);
    // probe + one real call per deduplicate pass
    expect(batch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('matches the JS path exactly when the thresholded adjacency is used', () => {
    const entries = entriesOf([
      { id: 'x', content: 'shared shared shared', ts: 100 },
      { id: 'y', content: 'shared shared shared', ts: 200 },
      { id: 'z', content: 'completely different tokens', ts: 300 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });

  it('probes lazily once per instance, then one call per pass', () => {
    const entries = entriesOf([
      { id: 'a', content: 'probe probe probe', ts: 1000 },
      { id: 'b', content: 'probe probe probe', ts: 2000 },
    ]);
    const batch = vi.fn<FlatFn>((t, o, s, th) => adjacencyFake(t, o, s, th));
    registerNative('retrieval', { jaccardAdjacencyFlat: batch } as never);
    const compactor = new MemoryCompactor({});
    expect(batch).not.toHaveBeenCalled(); // no probe at construction time
    compactor.deduplicate(entries);
    expect(batch).toHaveBeenCalledTimes(2); // probe + first pass
    compactor.deduplicate(entries);
    expect(batch).toHaveBeenCalledTimes(3); // cached probe; one call per pass
  });

  it('keeps the newer entry on replacement, identical to JS (native)', () => {
    // b replaces a (newer, identical tokens); c must then compare against
    // the REPLACEMENT (b), not the original kept entry (a).
    const entries = entriesOf([
      { id: 'a', content: 'alpha beta gamma delta epsilon', ts: 1000 },
      { id: 'b', content: 'alpha beta gamma delta epsilon', ts: 2000 },
      { id: 'c', content: 'alpha beta gamma delta zeta', ts: 3000 },
    ]);
    const js = jsReference(entries, { dedupThreshold: 0.6 });

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = new MemoryCompactor({ dedupThreshold: 0.6 }).deduplicate(entries);

    expect(native).toEqual(js.dedup);
    // c is a near-duplicate of the replacement slot (>=0.6), so it replaces
    // b in turn. JS and native must agree on the final single survivor.
    expect(native.kept.map((e) => e.id)).toEqual(['c']);
    expect(native.removed).toEqual(['a', 'b']);
  });

  it('handles empty entries and the both-empty convention like JS (native)', () => {
    const entries = entriesOf([
      { id: 'empty1', content: '', ts: 1000 },
      { id: 'empty2', content: '', ts: 2000 },
      { id: 'one', content: 'solo tokens here now', ts: 3000 },
      { id: 'empty3', content: '!!! ...', ts: 4000 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = new MemoryCompactor({}).deduplicate(entries);

    expect(native).toEqual(js.dedup);
    // both-empty → Jaccard 1 → duplicate chain: empty1 is replaced by
    // empty2, then empty3 (also token-empty) replaces empty2 in turn.
    expect(native.kept.map((e) => e.id)).toContain('empty3');
    expect(native.removed).toContain('empty1');
    expect(native.removed).toContain('empty2');
  });
});

describe('compact flat Jaccard native (adjacency surface)', () => {
  it('matches the JS path exactly when adjacency is present', () => {
    const entries = entriesOf([
      { id: 'a', content: 'alpha beta gamma delta', ts: 1000 },
      { id: 'b', content: 'alpha beta gamma delta', ts: 2000 },
      { id: 'c', content: 'unrelated words entirely here', ts: 3000 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });
});

describe('compact flat Jaccard native fallback', () => {
  it('falls back to JS when jaccardAdjacencyFlat is absent from the addon', () => {
    const entries = entriesOf([
      { id: 'a', content: 'dup dup dup content', ts: 1000 },
      { id: 'b', content: 'dup dup dup content', ts: 2000 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', {} as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });

  it('falls back to JS when the probe returns a malformed result', () => {
    const entries = entriesOf([
      { id: 'a', content: 'dup dup dup content', ts: 1000 },
      { id: 'b', content: 'dup dup dup content', ts: 2000 },
    ]);
    const js = jsReference(entries);

    const badProbe = vi.fn<FlatFn>(() => ({ ids: new Uint32Array([0]), scores: new Float32Array([0]) })); // wrong length for the 4-entry probe
    registerNative('retrieval', { jaccardAdjacencyFlat: badProbe } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
    // The failed probe never uses the batch for real candidates.
    expect(badProbe).toHaveBeenCalledTimes(1);
  });

  it('falls back to JS when the probe returns a non-binary adjacency score', () => {
    const entries = entriesOf([
      { id: 'a', content: 'dup dup dup content', ts: 1000 },
      { id: 'b', content: 'dup dup dup content', ts: 2000 },
    ]);
    const js = jsReference(entries);

    // Probe-shaped reply (4x4 ids) but one score is 0.5, not 0/1.
    registerNative('retrieval', {
      jaccardAdjacencyFlat: () => ({
        ids: Uint32Array.from([0, 1, 2, 3]),
        scores: Float32Array.from([
          0, 0.5, 0, 0,
          0.5, 0, 0, 0,
          0, 0, 0, 0,
          0, 0, 0, 0,
        ]),
      }),
    } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });

  it('falls back to JS when the probe throws', () => {
    const entries = entriesOf([
      { id: 'a', content: 'dup dup dup content', ts: 1000 },
      { id: 'b', content: 'dup dup dup content', ts: 2000 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', {
      jaccardAdjacencyFlat: () => {
        throw new Error('addon boom');
      },
    } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });

  it('falls back to JS for the whole pass when a real reply is malformed, then latches off', () => {
    const entries = entriesOf([
      { id: 'a', content: 'alpha beta gamma delta', ts: 1000 },
      { id: 'b', content: 'alpha beta gamma delta', ts: 2000 },
      { id: 'c', content: 'unrelated words entirely here', ts: 3000 },
    ]);
    const js = jsReference(entries);

    // Probe passes (4-entry fixture); the real 3-entry call returns a
    // wrong-length array → whole pass falls back, latched for the
    // instance: a second pass makes no further native calls.
    const flaky = vi.fn<FlatFn>((t, o, s, th) => {
      if (o.length - 1 === 4) return adjacencyFake(t, o, s, th); // probe shape
      return { ids: new Uint32Array([0]), scores: new Float32Array([0]) };
    });
    registerNative('retrieval', { jaccardAdjacencyFlat: flaky } as never);
    const compactor = new MemoryCompactor({});
    expect(compactor.deduplicate(entries)).toEqual(js.dedup);
    const callsAfterLatch = flaky.mock.calls.length;
    expect(compactor.deduplicate(entries)).toEqual(js.dedup);
    expect(flaky.mock.calls.length).toBe(callsAfterLatch);
  });

  it('falls back to JS when a real reply throws after a passing probe', () => {
    const entries = entriesOf([
      { id: 'a', content: 'alpha beta gamma delta', ts: 1000 },
      { id: 'b', content: 'alpha beta gamma delta', ts: 2000 },
    ]);
    const js = jsReference(entries);

    const throwing = vi.fn<FlatFn>((t, o, s, th) => {
      if (o.length - 1 === 4) return adjacencyFake(t, o, s, th); // probe passes
      throw new Error('addon boom');
    });
    registerNative('retrieval', { jaccardAdjacencyFlat: throwing } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });

  it('falls back to JS when an adjacency reply contains NaN', () => {
    const entries = entriesOf([
      { id: 'a', content: 'dup dup dup content', ts: 1000 },
      { id: 'b', content: 'dup dup dup content', ts: 2000 },
    ]);
    const js = jsReference(entries);

    registerNative('retrieval', {
      jaccardAdjacencyFlat: (
        t: number[],
        o: number[],
        s: number[],
        th: number,
      ): { ids: Uint32Array; scores: Float32Array } => {
        if (o.length - 1 === 4) return adjacencyFake(t, o, s, th); // probe passes
        return {
          ids: Uint32Array.from([0, 1]),
          scores: Float32Array.from([0, Number.NaN, Number.NaN, 0]),
        };
      },
    } as never);
    expect(new MemoryCompactor({}).deduplicate(entries)).toEqual(js.dedup);
  });
});

describe('compact flat Jaccard native threshold boundaries', () => {
  it('treats similarity exactly equal to dedupThreshold as a duplicate (native = JS)', () => {
    // {aa bb cc} vs {aa bb dd}: inter 2, union 4 → Jaccard exactly 0.5.
    const entries = entriesOf([
      { id: 'lo', content: 'aa bb cc', ts: 1000 },
      { id: 'hi', content: 'aa bb dd', ts: 2000 },
    ]);
    const config = { dedupThreshold: 0.5 };
    const js = jsReference(entries, config).dedup;

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = new MemoryCompactor(config).deduplicate(entries);

    expect(native).toEqual(js);
    expect(native.kept.map((e) => e.id)).toEqual(['hi']);
    expect(native.removed).toEqual(['lo']);
  });

  it('treats similarity just below dedupThreshold as distinct (native = JS)', () => {
    // {aa bb cc} vs {aa bb dd ee}: inter 2, union 5 → 0.4 < 0.5.
    const entries = entriesOf([
      { id: 'lo', content: 'aa bb cc', ts: 1000 },
      { id: 'hi', content: 'aa bb dd ee', ts: 2000 },
    ]);
    const config = { dedupThreshold: 0.5 };
    const js = jsReference(entries, config).dedup;

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = new MemoryCompactor(config).deduplicate(entries);

    expect(native).toEqual(js);
    expect(native.kept.map((e) => e.id)).toEqual(['lo', 'hi']);
    expect(native.removed).toEqual([]);
  });

  it('treats similarity exactly equal to mergeThreshold as mergeable (native = JS)', () => {
    // {aa bb cc dd} vs {aa bb cc ee}: inter 3, union 5 → 0.6.
    // dedupThreshold 0.9 keeps both; mergeThreshold 0.6 groups them.
    const entries = entriesOf([
      { id: 'one', content: 'aa bb cc dd', ts: 1000 },
      { id: 'two', content: 'aa bb cc ee', ts: 2000 },
    ]);
    const config = { dedupThreshold: 0.9, mergeThreshold: 0.6, minImportance: 0 };
    const js = compactIds(entries, config);

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = compactIds(entries, config);

    expect(native).toEqual(js);
    expect(native).toHaveLength(1);
    expect(native[0]?.mergedFrom).toEqual(
      expect.arrayContaining(['one', 'two']) as unknown,
    );
  });

  it('keeps empty entries unmerged at any positive mergeThreshold (native = JS)', () => {
    // empty vs empty → Jaccard 1, but dedup (default 0.9) already removed
    // the older empty entry; a lone empty entry vs a non-empty one → 0.
    const entries = entriesOf([
      { id: 'empty', content: '', ts: 1000 },
      { id: 'full', content: 'aa bb cc dd', ts: 2000 },
    ]);
    const config = { mergeThreshold: 0.7, minImportance: 0 };
    const js = compactIds(entries, config);

    registerNative('retrieval', { jaccardAdjacencyFlat: adjacencyFake } as never);
    const native = compactIds(entries, config);

    expect(native).toEqual(js);
    expect(native.map((e) => e.id).sort()).toEqual(['empty', 'full']);
  });
});
