// Native hierarchy wiring for buildHierarchy (crate codegraph, đợt 5):
// - with a contract-correct fake registered, results equal the pure-JS path
//   and each flat fn runs once per buildHierarchy (plus one probe);
// - with the addon absent/throwing/malformed, results are still the JS
//   ones (fallback must be behaviour-identical, per the rollout contract);
// - edge cases: no definitions, equal-span ties, references outside every
//   definition, inverted (end < start) spans, out-of-i32 lines.
// On machines without the built addon these fixtures use hand-rolled
// fakes, so the file is CI-safe either way.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import type { SymbolTag } from '@ghita/shared/node';
import { buildHierarchy } from '../src/checker/astLock';

function tag(kind: 'definition' | 'reference', name: string, startLine: number, endLine: number): SymbolTag {
  return { kind, name, type: kind, startLine, endLine, nodeText: `${kind} ${name}` };
}

// Nested fixture: Outer class → method → inner fn, plus a root function.
const FIXTURE: SymbolTag[] = [
  tag('definition', 'Outer', 1, 100),
  tag('reference', 'helper', 12, 12),
  tag('definition', 'method', 5, 40),
  tag('definition', 'inner', 10, 20),
  tag('reference', 'util', 500, 510),
  tag('definition', 'topFn', 200, 260),
  tag('reference', 'selfRef', 205, 205),
];

// --- Contract-correct fakes (mirror crates/codegraph hierarchy core) ---

function smallestContainer(
  childStart: number,
  childEnd: number,
  spans: ArrayLike<number>,
  skip: number,
): number {
  let best = -1;
  let bestSize = Number.POSITIVE_INFINITY;
  for (let i = 0; i < spans.length; i++) {
    if (i === skip) continue;
    const start = spans[2 * i] ?? 0;
    const end = spans[2 * i + 1] ?? 0;
    const size = end - start;
    if (childStart >= start && childEnd <= end && size < bestSize) {
      best = i;
      bestSize = size;
    }
  }
  return best;
}

function definitionParentsFake(starts: Int32Array, ends: Int32Array): Int32Array {
  const n = Math.min(starts.length, ends.length);
  const spans: number[] = [];
  for (let i = 0; i < n; i++) spans.push(starts[i] ?? 0, ends[i] ?? 0);
  const out = new Int32Array(n);
  for (let j = 0; j < n; j++) {
    out[j] = smallestContainer(spans[2 * j] ?? 0, spans[2 * j + 1] ?? 0, spans, j);
  }
  return out;
}

function referenceParentsFake(
  starts: Int32Array,
  ends: Int32Array,
  defStarts: Int32Array,
  defEnds: Int32Array,
): Int32Array {
  const dn = Math.min(defStarts.length, defEnds.length);
  const spans: number[] = [];
  for (let i = 0; i < dn; i++) spans.push(defStarts[i] ?? 0, defEnds[i] ?? 0);
  const n = Math.min(starts.length, ends.length);
  const out = new Int32Array(n);
  for (let r = 0; r < n; r++) {
    out[r] = smallestContainer(starts[r] ?? 0, ends[r] ?? 0, spans, -1);
  }
  return out;
}

function correctFake() {
  return {
    definitionParentsFlat: definitionParentsFake,
    referenceParentsFlat: referenceParentsFake,
  };
}

// --- JS reference oracle (the pre-wiring loops, transcribed) ---

function jsReference(tags: SymbolTag[]) {
  // Faithful transcription of production buildHierarchy over plain objects:
  // definitions sorted by descending size (stable), children pushed in
  // ascending scanned order, scopes assigned by walking roots (definitions
  // never pushed as a child) in scanned order. Cyclic definitions are
  // never reached and keep scope='' exactly like production.
  const defs = tags
    .filter((t) => t.kind === 'definition')
    .map((t) => ({ name: t.name, start: t.startLine, end: t.endLine, children: [] as number[] }))
    .sort((a, b) => b.end - b.start - (a.end - a.start));
  const parents = defs.map((child, j) => {
    let best = -1;
    let bestSize = Number.POSITIVE_INFINITY;
    for (let i = 0; i < defs.length; i++) {
      if (i === j) continue;
      const cand = defs[i]!;
      const size = cand.end - cand.start;
      if (child.start >= cand.start && child.end <= cand.end && size < bestSize) {
        best = i;
        bestSize = size;
      }
    }
    return best;
  });
  parents.forEach((p, j) => {
    if (p >= 0) defs[p]?.children.push(j);
  });
  // Production roots are definitions never pushed as a child. In scanned
  // coordinates that is exactly { i | parents[i] === -1 }: isChild above
  // collects parent INDICES (who has children), not child indices — using
  // it as the root set inverts the tree. Match production:
  const scopeByDef = new Map<number, string>();
  const visit = (idx: number, parentScope: string): void => {
    const def = defs[idx];
    if (!def) return;
    const scope = parentScope ? `${parentScope}.${def.name}` : def.name;
    scopeByDef.set(idx, scope);
    for (const childIdx of def.children) visit(childIdx, scope);
  };
  defs.forEach((_, i) => {
    if (parents[i] === -1) visit(i, '');
  });
  const refScopes = tags
    .filter((t) => t.kind === 'reference')
    .map((ref) => {
      let best = -1;
      let bestSize = Number.POSITIVE_INFINITY;
      defs.forEach((d, i) => {
        const size = d.end - d.start;
        if (ref.startLine >= d.start && ref.endLine <= d.end && size < bestSize) {
          best = i;
          bestSize = size;
        }
      });
      const parent = best >= 0 ? defs[best] : undefined;
      const parentScope = best >= 0 ? (scopeByDef.get(best) ?? '') : '';
      return { name: ref.name, scope: parent ? `${parentScope}.${ref.name}` : ref.name };
    });
  return { defs, parents, scopeByDef, refScopes };
}

function project(tags: SymbolTag[]): Projection {
  const result = buildHierarchy(tags);
  return {
    byName: result
      .filter((s) => s.kind === 'definition')
      .map((s) => ({
        name: s.name,
        parentName: s.parentName,
        scope: s.scope,
        children: s.children.map((c) => c.name),
      })),
    refs: result
      .filter((s) => s.kind === 'reference')
      .map((s) => ({ name: s.name, scope: s.scope })),
  };
}

function expectedProjection(tags: SymbolTag[]): Projection {
  const oracle = jsReference(tags);
  const used = new Set<number>();
  const byName = tags
    .filter((t) => t.kind === 'definition')
    .map((t) => {
      let found = -1;
      for (let i = 0; i < oracle.defs.length; i++) {
        const d = oracle.defs[i];
        if (!used.has(i) && d && d.name === t.name && d.start === t.startLine && d.end === t.endLine) {
          found = i;
          break;
        }
      }
      if (found === -1) throw new Error(`oracle missing definition ${t.name}`);
      used.add(found);
      const def = oracle.defs[found]!;
      return {
        name: t.name,
        parentName: (oracle.parents[found] ?? -1) >= 0 ? oracle.defs[oracle.parents[found] ?? -1]?.name : undefined,
        scope: oracle.scopeByDef.get(found) ?? '',
        children: def.children.map((ci) => oracle.defs[ci]?.name ?? ''),
      };
    });
  return { byName, refs: oracle.refScopes };
}

afterEach(() => {
  unregisterNative('codegraph');
});

describe('buildHierarchy native hierarchy (codegraph đợt 5)', () => {
  it('matches the JS reference exactly when the native leg is present', () => {
    registerNative('codegraph', correctFake() as never);
    const native = project(FIXTURE);
    unregisterNative('codegraph');
    const js = project(FIXTURE);
    expect(native).toEqual(js);
    expect(native).toEqual(expectedProjection(FIXTURE));
    const byName = new Map(native.byName.map((s) => [s.name, s]));
    expect(byName.get('Outer')?.children).toEqual(['method']);
    expect(byName.get('method')?.children).toEqual(['inner']);
    expect(byName.get('inner')?.parentName).toBe('method');
    expect(byName.get('inner')?.scope).toBe('Outer.method.inner');
    expect(byName.get('topFn')?.scope).toBe('topFn');
    expect(native.refs).toEqual([
      { name: 'helper', scope: 'Outer.method.inner.helper' },
      { name: 'util', scope: 'util' },
      { name: 'selfRef', scope: 'topFn.selfRef' },
    ]);
  });

  it('probes once, then batches once per buildHierarchy', () => {
    const defFn = vi.fn(definitionParentsFake);
    const refFn = vi.fn(referenceParentsFake);
    registerNative(
      'codegraph',
      { definitionParentsFlat: defFn, referenceParentsFlat: refFn } as never,
    );
    project(FIXTURE);
    expect(defFn).toHaveBeenCalledTimes(2); // probe + one batch
    expect(refFn).toHaveBeenCalledTimes(2);
    project(FIXTURE);
    expect(defFn).toHaveBeenCalledTimes(3); // cached probe, one more batch
    expect(refFn).toHaveBeenCalledTimes(3);
    const [starts] = defFn.mock.calls[1] ?? [];
    // Sorted (descending size) span order is what the native scan receives.
    expect([...(starts as Int32Array)]).toEqual([1, 200, 5, 10]);
  });

  it('falls back to JS when the addon exports are absent', () => {
    registerNative('codegraph', { pagerank: () => new Float32Array(0) } as never);
    expect(project(FIXTURE)).toEqual(expectedProjection(FIXTURE));
  });

  it('falls back to JS when a leg throws', () => {
    registerNative(
      'codegraph',
      {
        definitionParentsFlat: () => {
          throw new Error('addon boom');
        },
        referenceParentsFlat: referenceParentsFake,
      } as never,
    );
    expect(project(FIXTURE)).toEqual(expectedProjection(FIXTURE));
    registerNative(
      'codegraph',
      {
        definitionParentsFlat: definitionParentsFake,
        referenceParentsFlat: () => {
          throw new Error('addon boom');
        },
      } as never,
    );
    expect(project(FIXTURE)).toEqual(expectedProjection(FIXTURE));
  });

  it('falls back (and latches off) on malformed replies', () => {
    const expected = expectedProjection(FIXTURE);
    // Wrong length on the real call (probe answers correctly).
    let defCalls = 0;
    registerNative(
      'codegraph',
      {
        definitionParentsFlat: (s: Int32Array, e: Int32Array) => {
          defCalls++;
          return defCalls === 1 ? definitionParentsFake(s, e) : new Int32Array(999);
        },
        referenceParentsFlat: referenceParentsFake,
      } as never,
    );
    expect(project(FIXTURE)).toEqual(expected);
    // Latch: the next call must not touch the native leg again.
    const callsAfterLatch = defCalls;
    expect(project(FIXTURE)).toEqual(expected);
    expect(defCalls).toBe(callsAfterLatch);
    // Index out of range on the real call.
    let refCalls = 0;
    registerNative(
      'codegraph',
      {
        definitionParentsFlat: definitionParentsFake,
        referenceParentsFlat: (s: Int32Array, e: Int32Array, ds: Int32Array, de: Int32Array) => {
          refCalls++;
          if (refCalls === 1) return referenceParentsFake(s, e, ds, de);
          const out = referenceParentsFake(s, e, ds, de);
          out[0] = 12345;
          return out;
        },
      } as never,
    );
    expect(project(FIXTURE)).toEqual(expected);
    // Self-parent index is malformed even though it is in range.
    let selfCalls = 0;
    registerNative(
      'codegraph',
      {
        definitionParentsFlat: (s: Int32Array, e: Int32Array) => {
          selfCalls++;
          const out = definitionParentsFake(s, e);
          if (selfCalls > 1 && out.length > 0) out[0] = 0;
          return out;
        },
        referenceParentsFlat: referenceParentsFake,
      } as never,
    );
    expect(project(FIXTURE)).toEqual(expected);
  });

  it('handles no definitions, equal-span ties, and outside references', () => {
    registerNative('codegraph', correctFake() as never);
    expect(project([tag('reference', 'lonely', 3, 3)])).toEqual({
      byName: [],
      refs: [{ name: 'lonely', scope: 'lonely' }],
    });
    // Equal spans: the earliest in sorted order wins (strict < in JS).
    const tie = [
      tag('definition', 'A', 10, 20),
      tag('definition', 'B', 10, 20),
      tag('definition', 'child', 12, 15),
      tag('reference', 'r', 13, 14),
    ];
    const tied = project(tie);
    expect(tied).toEqual(expectedProjection(tie));
    const byName = new Map(tied.byName.map((s) => [s.name, s]));
    // A and B have equal spans: each contains the other, so they parent
    // each other (earliest scanned wins the tie for child). Both are
    // unreachable from any root, so production leaves their scopes ''
    // — and child's too. The reference inherits its parent's '' scope,
    // yielding '.r'. This is exact production parity (native == JS).
    expect(byName.get('child')?.parentName).toBe('A');
    expect(byName.get('child')?.scope).toBe('');
    expect(tied.refs).toEqual([{ name: 'r', scope: '.r' }]);
  });

  it('handles inverted spans natively and out-of-i32 lines via JS', () => {
    registerNative('codegraph', correctFake() as never);
    const inverted = [
      tag('definition', 'neg', 50, 10),
      tag('definition', 'innerNeg', 40, 20),
    ];
    expect(project(inverted)).toEqual(expectedProjection(inverted));
    const huge = [
      tag('definition', 'Outer', 1, 3_000_000_000),
      tag('definition', 'inner', 5, 6),
      tag('reference', 'far', 3_000_000_001, 3_000_000_001),
    ];
    expect(project(huge)).toEqual(expectedProjection(huge));
    const fractional = [
      tag('definition', 'Outer', 1, 100),
      tag('reference', 'frac', 10.5, 10.5),
    ];
    expect(project(fractional)).toEqual(expectedProjection(fractional));
  });
});
