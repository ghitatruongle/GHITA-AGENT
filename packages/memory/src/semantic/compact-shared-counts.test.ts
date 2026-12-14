// v1.2.0-demo1 Track 3: direct JS↔Rust parity for shared_counts_native
// (the scoreAll core ported to crates/retrieval). Skips when the addon is
// not built on this machine (CI Linux test job) — the golden test still
// covers whichever path is active. The native-off describe at the bottom
// forces the JS fallback via a neutral registerNative stub and pins
// scoreAll/scoreImportance to the same oracle, so jsSharedCounts removal
// stays gated on proof that still holds where the addon IS present.

import { describe, it, expect, afterEach } from 'vitest';
import { loadNative, registerNative, unregisterNative } from '@ghita/native-bridge';
import { MemoryCompactor } from './compact.js';
import type { CompactableEntry } from './compact.js';

interface SharedCountsNative {
  sharedCountsNative(tokens: number[][], group: number[]): number[];
}

const bridge = loadNative<SharedCountsNative>(
  'retrieval',
  undefined as unknown as SharedCountsNative,
);

/** JS oracle: pairwise float comparison, same semantics as compact.ts. */
function jsSharedCounts(tokens: number[][], group: number[]): number[] {
  const n = tokens.length;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const size = tokens[i]!.length;
    if (size === 0) {
      out.push(0);
      continue;
    }
    const set = new Set(tokens[i]);
    let count = 0;
    for (let j = 0; j < n; j++) {
      if (group[j] === group[i]) continue;
      let shared = 0;
      for (const t of set) if (tokens[j]!.includes(t)) shared++;
      if (shared / size > 0.3) count++;
    }
    out.push(count);
  }
  return out;
}

const FIXTURES: Array<{ name: string; tokens: number[][]; group: number[] }> = [
  {
    name: 'dense small vocab',
    tokens: [[0, 1, 2, 3], [0, 1, 9, 8], [2, 3, 4, 5], [], [7, 8, 9, 10, 11]],
    group: [0, 1, 2, 3, 4],
  },
  {
    name: 'duplicate id groups',
    tokens: [[0, 1], [0, 1], [0, 1]],
    group: [0, 0, 2],
  },
  {
    name: 'threshold boundary (exactly 0.3)',
    tokens: [
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      [0, 1, 2, 100, 101, 102, 103, 104, 105, 106, 107, 108],
    ],
    group: [0, 1],
  },
  {
    name: 'sparse large vocab',
    tokens: Array.from({ length: 80 }, (_, i) =>
      Array.from({ length: 25 }, (_, k) => (i * 7 + k * 131) % 9973).sort((a, b) => a - b),
    ),
    group: Array.from({ length: 80 }, (_, i) => i),
  },
];

describe.skipIf(!bridge.native)('shared_counts JS↔Rust parity (native addon present)', () => {
  for (const fx of FIXTURES) {
    it(fx.name, () => {
      expect(bridge.impl.sharedCountsNative(fx.tokens, fx.group)).toEqual(
        jsSharedCounts(fx.tokens, fx.group),
      );
    });
  }

  it('50-round randomized fuzz (dense↔sparse vocab, dup groups, empties)', () => {
    let s = 987654321 >>> 0;
    const rnd = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
    for (let f = 0; f < 50; f++) {
      const n = 1 + Math.floor(rnd() * 40);
      const vocabSize = [5, 30, 500, 5000][Math.floor(rnd() * 4)]!;
      const tokens: number[][] = [];
      for (let i = 0; i < n; i++) {
        const size = Math.floor(rnd() * 25); // includes 0 (empty set)
        const set = new Set<number>();
        for (let k = 0; k < size; k++) set.add(Math.floor(rnd() * vocabSize));
        tokens.push([...set].sort((a, b) => a - b));
      }
      // ~20% of entries share a group with a previous entry (duplicate ids).
      const group: number[] = [];
      for (let i = 0; i < n; i++) {
        group.push(rnd() < 0.2 && i > 0 ? Math.floor(rnd() * i) : i);
      }
      expect(bridge.impl.sharedCountsNative(tokens, group), `round ${f}`).toEqual(
        jsSharedCounts(tokens, group),
      );
    }
  });
});

/**
 * Native-off proof for the JS fallback (production path, not the oracle
 * above): registerNative('retrieval', {}) — the neutral-stub pattern from
 * compact-jaccard-native.test.ts — shadows any on-disk .node, so a fresh
 * MemoryCompactor can only reach jsSharedCounts()/singleSharedCount().
 * The expected counts come from encoding each fixture's token ids back to
 * words and letting a fresh instance score them, cross-checked against
 * jsSharedCounts() above; frequency is derived exactly as in scoreAll
 * (compact.ts:476: min(1, count / max(N*0.1, 1))).
 */
describe('shared_counts JS fallback with native forced off', () => {
  afterEach(() => {
    unregisterNative('retrieval');
  });

  const NOW = 1_700_000_000_000;

  function entriesFromFixture(
    tokens: number[][],
    group: number[],
  ): CompactableEntry[] {
    return tokens.map((ids, i) => ({
      id: `e${group[i]}`,
      content: ids.map((id) => `tok${id}`).join(' '),
      timestamp: NOW - i * 1000,
      relevance: 0,
    }));
  }

  for (const fx of FIXTURES) {
    it(`${fx.name} — scoreAll frequency matches the JS oracle`, () => {
      registerNative('retrieval', {} as never);
      const locked = loadNative<SharedCountsNative>(
        'retrieval',
        undefined as unknown as SharedCountsNative,
      );
      expect(locked.native).toBe(true); // registered stub wins over disk
      expect(
        (locked.impl as { sharedCountsNative?: unknown }).sharedCountsNative,
      ).toBeUndefined();

      const entries = entriesFromFixture(fx.tokens, fx.group);
      const scores = new MemoryCompactor({}).scoreAll(entries, NOW);
      const expected = jsSharedCounts(fx.tokens, fx.group);
      const n = fx.tokens.length;
      expect(scores.map((s) => s.frequency)).toEqual(
        expected.map((c) => Math.min(1, c / Math.max(n * 0.1, 1))),
      );
    });
  }

  it('scoreImportance (single-entry native leg) matches the JS oracle', () => {
    registerNative('retrieval', {} as never);
    const entries: CompactableEntry[] = [
      { id: 'a', content: 'alpha beta gamma delta', timestamp: NOW - 1000, relevance: 0.5 },
      { id: 'b', content: 'alpha beta epsilon zeta', timestamp: NOW - 2000, relevance: 0.25 },
      { id: 'a', content: 'alpha beta gamma delta', timestamp: NOW - 3000, relevance: 0 },
      { id: 'c', content: '', timestamp: NOW - 4000, relevance: 0 },
    ];
    const compactor = new MemoryCompactor({});
    // Entry 'a' vs block [a, b, a-dup, c]: skips id-equal (self + dup),
    // counts b (2/4 > 0.3); the empty 'c' is skipped by the size guard.
    expect(compactor.scoreImportance(entries[0]!, entries, NOW).frequency).toBe(
      Math.min(1, 1 / Math.max(entries.length * 0.1, 1)),
    );
    expect(compactor.scoreImportance(entries[3]!, entries, NOW).frequency).toBe(0);
  });
});
