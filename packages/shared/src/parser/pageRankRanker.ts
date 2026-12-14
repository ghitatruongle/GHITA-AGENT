import { loadNative } from '@ghita/native-bridge';
import type { SymbolTag } from './polyglotTags.js';

export interface FileTags {
  filePath: string;
  tags: SymbolTag[];
}

// --- Native CSR PageRank (crates/codegraph `pagerank` in napi.rs:20-46,
// core in lib.rs:53-97): power iteration with dangling-mass distribution
// over flat from/to/weight arrays. Signature differs from the TS loop
// below in two ways, both handled explicitly:
//   1. No tolerance argument — Rust always runs exactly `iterations`
//      passes (lib.rs:69). TS early-stops when the L1 delta drops below
//      `tolerance` (was :95-128). Results with the default 1e-6 tolerance
//      converge to the same fixed point well within maxIterations=20, so
//      the native leg is only used for that default; any custom tolerance
//      keeps the exact TS loop.
//   2. Scores are f32 (napi.rs:29) vs f64 in TS — the native reply is
//      validated (length N, finite, non-negative, sums to ~1) before use.
// Duplicate edges collapse to weight 1.0 on the native leg so its
// out-weight normalisation matches the TS Set-based graph (was :38-44,
// :75-83); the repo-map precedent (packages/code-graph/src/repo-map.ts)
// passes raw edges because its TS fallback is also CSR/weighted there.
interface CodegraphPagerankNative {
  pagerank(
    n: number,
    from: Uint32Array,
    to: Uint32Array,
    weight: Float32Array,
    damping?: number,
    iterations?: number,
  ): Float32Array;
}

type PagerankFn = (
  n: number,
  from: Uint32Array,
  to: Uint32Array,
  weight: Float32Array,
  damping?: number,
  iterations?: number,
) => Float32Array;

/**
 * Validate a native pagerank reply: exactly N finite, non-negative
 * scores summing to ~1 (the fixed point of both implementations).
 * Malformed replies return null → latch the native leg off and re-run
 * the pure-TS loop below for this call.
 */
function toValidRanks(raw: unknown, n: number): Float32Array | null {
  if (raw == null || (raw as { length?: unknown }).length !== n) return null;
  const ranks = raw as Float32Array;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const value = ranks[i];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    sum += value;
  }
  if (Math.abs(sum - 1) > 1e-3) return null;
  return ranks;
}

/**
 * Known-answer probe for the native leg (astLock.ts / astExtractor.ts
 * pattern): 3-node chain 2→1→0 plus dangling node 0, damping 0.85,
 * 30 iterations → rank[0] > rank[2], sum ≈ 1. Anything else — absent
 * export, renamed export, throw, wrong shape — resolves to null →
 * pure TS.
 */
function probePagerankFn(impl: CodegraphPagerankNative | undefined): PagerankFn | null {
  const fn = impl?.pagerank;
  if (typeof fn !== 'function') return null;
  try {
    const probe = fn(
      3,
      new Uint32Array([2, 1]),
      new Uint32Array([1, 0]),
      new Float32Array([1, 1]),
      0.85,
      30,
    );
    const ranks = toValidRanks(probe, 3);
    if (!ranks) return null;
    if (!((ranks[0] ?? 0) > (ranks[2] ?? 0))) return null;
    return fn as PagerankFn;
  } catch {
    return null;
  }
}

// Probe state at module scope keyed by the resolved impl identity:
// probed lazily on first use, re-probed when a re-registered addon
// (tests) swaps the impl, latched off on the first malformed real reply.
let pagerankNativeImpl: unknown;
let pagerankNativeCache: PagerankFn | null = null;
let pagerankNativeProbed = false;

function getPagerankNative(): PagerankFn | null {
  let impl: CodegraphPagerankNative | undefined;
  try {
    const bridge = loadNative<CodegraphPagerankNative>(
      'codegraph',
      undefined as unknown as CodegraphPagerankNative,
    );
    if (!bridge.native) {
      if (!pagerankNativeProbed || pagerankNativeImpl !== undefined) {
        pagerankNativeImpl = undefined;
        pagerankNativeCache = null;
        pagerankNativeProbed = true;
      }
      return null;
    }
    impl = bridge.impl;
  } catch {
    if (!pagerankNativeProbed || pagerankNativeImpl !== undefined) {
      pagerankNativeImpl = undefined;
      pagerankNativeCache = null;
      pagerankNativeProbed = true;
    }
    return null;
  }
  if (pagerankNativeProbed && pagerankNativeImpl === impl) return pagerankNativeCache;
  pagerankNativeImpl = impl;
  pagerankNativeProbed = true;
  pagerankNativeCache = probePagerankFn(impl);
  return pagerankNativeCache;
}

/** Latch the native leg off for this module (malformed real reply). */
function disablePagerankNative(): void {
  pagerankNativeCache = null;
}

export class PageRankRanker {
  
  public rankSymbols(
    files: FileTags[],
    damping = 0.85,
    maxIterations = 20,
    tolerance = 1e-6,
  ): Record<string, number> {
    const definedSymbols: Map<string, { file: string; tag: SymbolTag }> = new Map();
    const symbolMapByName: Map<string, string[]> = new Map(); // name -> list of symbolKey

    for (const file of files) {
      for (const tag of file.tags) {
        if (tag.kind === 'definition') {
          const key = `${file.filePath}#${tag.name}`;
          definedSymbols.set(key, { file: file.filePath, tag });

          if (!symbolMapByName.has(tag.name)) {
            symbolMapByName.set(tag.name, []);
          }
          const nameEntries = symbolMapByName.get(tag.name);
          if (nameEntries) nameEntries.push(key);
        }
      }
    }

    const nodes = Array.from(definedSymbols.keys());
    const N = nodes.length;
    if (N === 0) return {};

    const outEdges: Map<string, Set<string>> = new Map();
    const inEdges: Map<string, Set<string>> = new Map();

    for (const node of nodes) {
      outEdges.set(node, new Set());
      inEdges.set(node, new Set());
    }

    for (const file of files) {
      const definitions = file.tags.filter((t) => t.kind === 'definition');
      const references = file.tags.filter((t) => t.kind === 'reference');

      for (const ref of references) {
        const targetKeys = symbolMapByName.get(ref.name);
        if (!targetKeys || targetKeys.length === 0) continue;

        let sourceKey: string | null = null;
        for (const def of definitions) {
          if (ref.startLine >= def.startLine && ref.endLine <= def.endLine) {
            
            if (!sourceKey) {
              sourceKey = `${file.filePath}#${def.name}`;
            } else {
              const currentDefEntry = definedSymbols.get(sourceKey);
              if (
                currentDefEntry &&
                def.endLine - def.startLine <
                  currentDefEntry.tag.endLine - currentDefEntry.tag.startLine
              ) {
                sourceKey = `${file.filePath}#${def.name}`;
              }
            }
          }
        }

        if (!sourceKey) continue;

        for (const targetKey of targetKeys) {
          
          if (sourceKey === targetKey) continue;

          const outNeighbors = outEdges.get(sourceKey);
          const inNeighbors = inEdges.get(targetKey);
          if (outNeighbors) outNeighbors.add(targetKey);
          if (inNeighbors) inNeighbors.add(sourceKey);
        }
      }
    }

    // Native CSR leg: only where it preserves TS semantics — the default
    // tolerance (Rust has no early-stop, see header note) and a sane
    // u32-representable iteration count. Everything else (native absent,
    // probe failed, custom tolerance, malformed reply) falls through to
    // the pure-TS loop below, unchanged.
    if (
      tolerance === 1e-6 &&
      Number.isInteger(maxIterations) &&
      maxIterations >= 0 &&
      N <= 0xffffffff
    ) {
      const pagerank = getPagerankNative();
      if (pagerank) {
        const nativeScores = this.rankWithNative(pagerank, nodes, outEdges, damping, maxIterations);
        if (nativeScores) return nativeScores;
      }
    }

    let scores: Record<string, number> = {};
    const initScore = 1 / N;
    for (const node of nodes) {
      scores[node] = initScore;
    }

    const baseConstant = (1 - damping) / N;

    for (let iter = 0; iter < maxIterations; iter++) {
      const nextScores: Record<string, number> = {};
      let sinkContribution = 0;

      for (const node of nodes) {
        const outEdgesForNode = outEdges.get(node);
        if (outEdgesForNode && outEdgesForNode.size === 0) {
          sinkContribution += scores[node] || 0;
        }
      }
      const sinkShare = (damping * sinkContribution) / N;

      let diff = 0;
      for (const node of nodes) {
        let rankSum = 0;
        const parents = inEdges.get(node);
        if (!parents) continue;

        for (const parent of parents) {
          const parentOutEdges = outEdges.get(parent);
          const outDegree = parentOutEdges?.size ?? 1;
          rankSum += (scores[parent] || 0) / outDegree;
        }

        nextScores[node] = baseConstant + damping * rankSum + sinkShare;
        diff += Math.abs((nextScores[node] || 0) - (scores[node] || 0));
      }

      scores = nextScores;

      if (diff < tolerance) {
        break;
      }
    }

    return scores;
  }

  /**
   * Flatten the deduped TS graph to CSR arrays and run the native
   * pagerank. Edge multiplicity is already collapsed by the Sets above,
   * so every edge carries weight 1.0 — matching the TS out-degree
   * normalisation. Returns null (and latches the native leg off) on
   * any malformed reply so the caller re-runs the TS loop.
   */
  private rankWithNative(
    pagerank: PagerankFn,
    nodes: string[],
    outEdges: Map<string, Set<string>>,
    damping: number,
    maxIterations: number,
  ): Record<string, number> | null {
    const indexByNode = new Map<string, number>();
    for (const [i, node] of nodes.entries()) indexByNode.set(node, i);

    const from: number[] = [];
    const to: number[] = [];
    for (const node of nodes) {
      const outNeighbors = outEdges.get(node);
      if (!outNeighbors) continue;
      const fromIdx = indexByNode.get(node);
      if (fromIdx === undefined) continue;
      for (const target of outNeighbors) {
        const toIdx = indexByNode.get(target);
        if (toIdx === undefined) continue;
        from.push(fromIdx);
        to.push(toIdx);
      }
    }

    let ranks: Float32Array | null;
    try {
      ranks = toValidRanks(
        pagerank(
          nodes.length,
          new Uint32Array(from),
          new Uint32Array(to),
          new Float32Array(from.length).fill(1),
          damping,
          maxIterations,
        ),
        nodes.length,
      );
    } catch {
      ranks = null;
    }
    if (!ranks) {
      disablePagerankNative();
      return null;
    }

    const scores: Record<string, number> = {};
    for (const [i, node] of nodes.entries()) {
      scores[node] = ranks[i] ?? 0;
    }
    return scores;
  }
}
