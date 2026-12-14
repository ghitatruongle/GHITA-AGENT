// Hybrid (BM25+vector RRF), MMR diversity and parent-document retrieval over
// an indexed chunk collection. Fully offline-testable with fakes.

import { loadNative } from '@ghita/native-bridge';
import type { Chunk, RetrieverResult, VectorProvider } from './types.js';

interface RetrievalNative {
  Bm25Index: new (
    chunks: Array<{ id: number; text: string }>,
    k1?: number,
    b?: number,
  ) => {
    query(query: string, topK?: number): { ids: Uint32Array; scores: Float32Array };
    size: number;
  };
  // Batch cosine over the retrieval addon (crates/retrieval), ASSUMED export
  // name `cosineBatch` per the task contract. Optional: older addon builds
  // without it must degrade to the JS loop below with identical results.
  // Contract semantics: length mismatch or empty → 0, zero-norm → 0, else
  // dot/(||a||·||b||) — the length-mismatch rule matches ingest's JS
  // cosineSimilarity, so native-present results agree with the JS path.
  cosineBatch?: (query: readonly number[], candidates: readonly (readonly number[])[]) => number[];
  // Flat-buffer batch cosine (crates/retrieval `cosine_batch_flat`, ASSUMED
  // JS export name per the task contract — Rust agent works to the same
  // contract). Fewer bridge crossings / no Vec<Vec<>> marshalling:
  // candidates arrive as ONE Float64Array laid out as
  // [candidate0(dim) candidate1(dim) ...]. Contract semantics: a trailing
  // remainder shorter than `dim` is skipped (never scored), dim=0 → all 0,
  // empty query → all 0, zero-norm slice → 0 at that position. Optional:
  // addons built before this export existed probe to null and keep the
  // cosineBatch / JS paths below, byte-identical.
  cosineBatchFlat?: (query: Float64Array, flat: Float64Array, dim: number) => number[];
  // Rust crates/retrieval `rrf_fuse` (napi.rs:82): ranked id lists in,
  // {ids,scores} out. Ids are u32, so string ids cross via a JS-side vocab
  // (index space) — see `reciprocalRankFusion`. JS export is camelCase
  // (`rrfFuse`); snake_case accepted too (older/hand-built addons).
  rrfFuse?: RrfFuseFn;
  rrf_fuse?: RrfFuseFn;
  // Rust crates/retrieval `vector_search` (napi.rs:105): f32 top-K cosine
  // over a flat corpus. JS export is camelCase (`vectorSearch`).
  vectorSearch?: VectorSearchFn;
  vector_search?: VectorSearchFn;
}

/** Signature of crates/retrieval `rrf_fuse` (napi.rs:82-101). */
type RrfFuseFn = (
  rankedLists: number[][],
  weights: number[] | undefined,
  k: number | undefined,
  topK: number | undefined,
) => { ids: ArrayLike<number>; scores: ArrayLike<number> };

/** Signature of crates/retrieval `vector_search` (napi.rs:105-153). */
type VectorSearchFn = (
  query: Float32Array,
  corpusIds: Uint32Array,
  corpusFlat: Float32Array,
  dim: number,
  topK: number | undefined,
) => { ids: ArrayLike<number>; scores: ArrayLike<number> };

/** Signature shared by both native batch legs (see `RetrievalNative`). */
type CosineBatchFn = (
  query: readonly number[],
  candidates: readonly (readonly number[])[],
) => number[];

/** Signature of the flat-buffer batch leg (see `RetrievalNative`). */
type CosineBatchFlatFn = (query: Float64Array, flat: Float64Array, dim: number) => number[];

/**
 * Validate a native batch reply and normalise it to a plain `number[]`.
 * Accepts the contract `number[]`; also tolerates a Float64Array /
 * ArrayLike reply (a napi `Vec<f64>` conversion quirk must not silently
 * disable a good addon, and iterating one yields the same numbers).
 * Anything else — wrong length, holes, NaN/Infinity, non-numeric — is
 * malformed → null, which disables that leg for the instance.
 */
function toValidScores(raw: unknown, expectedLength: number): number[] | null {
  if (raw == null || typeof raw !== 'object') return null;
  const len = (raw as { length?: unknown }).length;
  if (len !== expectedLength) return null;
  const out = new Array<number>(expectedLength);
  for (let i = 0; i < expectedLength; i++) {
    const value = (raw as ArrayLike<unknown>)[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    out[i] = value;
  }
  return out;
}

const retrievalBridge = () =>
  loadNative<RetrievalNative>('retrieval', undefined as unknown as RetrievalNative);

/**
 * Probes for `rrfFuse` / `vectorSearch` (below) are memos keyed by the impl
 * object identity: `reciprocalRankFusion` is a free function called outside
 * any retriever, and re-running each known-answer probe on every call would
 * eat the native win. Keying on identity keeps test fakes isolated (a fresh
 * fake object re-probes) and a stable addon probes exactly once.
 */
const rrfProbeCache = new WeakMap<object, RrfFuseFn | null>();
const vectorProbeCache = new WeakMap<object, VectorSearchFn | null>();

/** Resolve (and memoise) the `rrf_fuse` export on an impl, or null. */
function resolveRrfFuse(impl: RetrievalNative | undefined): RrfFuseFn | null {
  if (!impl) return null;
  const cached = rrfProbeCache.get(impl);
  if (cached !== undefined) return cached;
  const resolved = probeRrfFuse(impl);
  rrfProbeCache.set(impl, resolved);
  return resolved;
}

/** Resolve (and memoise) the `vector_search` export on an impl, or null. */
function resolveVectorSearch(impl: RetrievalNative | undefined): VectorSearchFn | null {
  if (!impl) return null;
  const cached = vectorProbeCache.get(impl);
  if (cached !== undefined) return cached;
  const resolved = probeVectorSearch(impl);
  vectorProbeCache.set(impl, resolved);
  return resolved;
}

/** Normalise a native `{ids, scores}` reply; null when malformed. */
function toValidIdScores(
  raw: unknown,
  maxIdExclusive: number,
): { ids: number[]; scores: number[] } | null {
  if (raw == null || typeof raw !== 'object') return null;
  const { ids, scores } = raw as { ids?: unknown; scores?: unknown };
  if (ids == null || scores == null || typeof ids !== 'object' || typeof scores !== 'object') {
    return null;
  }
  const idList = ids as ArrayLike<unknown>;
  const scoreList = scores as ArrayLike<unknown>;
  const len = idList.length;
  if (typeof len !== 'number' || len !== scoreList.length || len > maxIdExclusive) return null;
  const outIds = new Array<number>(len);
  const outScores = new Array<number>(len);
  const seen = new Set<number>();
  for (let i = 0; i < len; i++) {
    const id = idList[i];
    const score = scoreList[i];
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id < 0 ||
      id >= maxIdExclusive ||
      seen.has(id) ||
      typeof score !== 'number' ||
      !Number.isFinite(score)
    ) {
      return null;
    }
    seen.add(id);
    outIds[i] = id;
    outScores[i] = score;
  }
  return { ids: outIds, scores: outScores };
}

/**
 * Probe `rrf_fuse` against a known answer: lists [[10,20],[20,30]] at k=60
 * must fuse to 20 first (≈2/61), then 10 and 30 (≈1/61 each, order between
 * the ties free). Scores cross as f32, hence the tolerance. Any missing /
 * renamed / throwing / malformed export resolves to null → pure JS RRF.
 */
function probeRrfFuse(impl: RetrievalNative): RrfFuseFn | null {
  const fn = impl.rrfFuse ?? impl.rrf_fuse;
  if (typeof fn !== 'function') return null;
  try {
    const fused = toValidIdScores(fn([[10, 20], [20, 30]], undefined, 60, 3), 31);
    if (!fused || fused.ids.length !== 3 || fused.ids[0] !== 20) return null;
    if (Math.abs((fused.scores[0] ?? 0) - 2 / 61) > 1e-6) return null;
    if (Math.abs((fused.scores[1] ?? 0) - 1 / 61) > 1e-6) return null;
    if (Math.abs((fused.scores[2] ?? 0) - 1 / 61) > 1e-6) return null;
  } catch {
    return null;
  }
  return fn;
}

/**
 * Probe `vector_search` against a known answer: corpus ids [7,9] holding
 * [1,0] and [0,1] (dim=2), query [1,0], topK=2 must return both ids with
 * scores ≈[1,0] (f32 crossing — tolerance, not bitwise). Missing / renamed /
 * throwing / malformed resolves to null → the f64 `cosineBatch` / JS legs.
 */
function probeVectorSearch(impl: RetrievalNative): VectorSearchFn | null {
  const fn = impl.vectorSearch ?? impl.vector_search;
  if (typeof fn !== 'function') return null;
  try {
    const found = toValidIdScores(
      fn(new Float32Array([1, 0]), new Uint32Array([7, 9]), new Float32Array([1, 0, 0, 1]), 2, 2),
      10,
    );
    if (!found || found.ids.length !== 2 || found.ids[0] !== 7 || found.ids[1] !== 9) return null;
    if (Math.abs((found.scores[0] ?? 0) - 1) > 1e-6 || Math.abs((found.scores[1] ?? 0)) > 1e-6) {
      return null;
    }
  } catch {
    return null;
  }
  return fn;
}

/**
 * Probe `cosineBatch` once per HybridRetriever instance (same gating rule
 * as the Bm25Index leg: respected by `useNative: false` in the constructor).
 * Modelled on the memory addon probe (`getNativeCosine`): an impl without a
 * callable cosineBatch resolves to null → every caller keeps the JS loop,
 * unchanged. A probe that throws or returns a malformed result also
 * resolves to null, so a broken/partial addon can never corrupt scores.
 */
function probeCosineBatch(impl: RetrievalNative | undefined): CosineBatchFn | null {
  const fn = impl?.cosineBatch;
  if (typeof fn !== 'function') return null;
  try {
    const probe = fn([1, 0], [[1, 0]]);
    if (!Array.isArray(probe) || probe.length !== 1 || probe[0] !== 1) return null;
  } catch {
    return null;
  }
  return fn;
}

/**
 * Probe `cosineBatchFlat` once per HybridRetriever instance, same gating
 * as `probeCosineBatch` (`useNative: false` never probes). Known-answer
 * vector: query [1,0] against flat [1,0, 0,1] at dim=2 must score exactly
 * [1, 0] — similarity 1 for the identical slice, orthogonality 0 for the
 * other. An older addon without the export, a renamed export, a throw, or
 * any malformed/wrong reply resolves to null → this instance keeps the
 * cosineBatch (Vec<Vec<>>) leg, then JS. Renaming the Rust export later
 * only changes the single `cosineBatchFlat` declaration above.
 */
function probeCosineBatchFlat(impl: RetrievalNative | undefined): CosineBatchFlatFn | null {
  const fn = impl?.cosineBatchFlat;
  if (typeof fn !== 'function') return null;
  try {
    const probe = fn(
      new Float64Array([1, 0]),
      new Float64Array([1, 0, 0, 1]),
      2,
    );
    const scores = toValidScores(probe, 2);
    if (!scores || scores[0] !== 1 || scores[1] !== 0) return null;
  } catch {
    return null;
  }
  return fn;
}

interface Posting {
  ci: number;
  tf: number;
}

interface TermEntry {
  df: number;
  postings: Posting[];
}

/** Inverted-index BM25: build once, query many times. */
export class BM25Index {
  private readonly index = new Map<string, TermEntry>();
  private readonly avgLen: number;
  private readonly n: number;

  constructor(
    private readonly chunks: readonly Chunk[],
    private readonly k1 = 1.5,
    private readonly b = 0.75,
  ) {
    this.n = chunks.length;
    this.avgLen = chunks.reduce((s, c) => s + c.text.length, 0) / Math.max(1, chunks.length);
    for (const [ci, chunk] of chunks.entries()) {
      const text = chunk.text.toLowerCase();
      const seen = new Set<string>();
      for (const token of tokenize(text)) {
        if (seen.has(token)) continue;
        seen.add(token);
        let entry = this.index.get(token);
        if (!entry) {
          entry = { df: 0, postings: [] };
          this.index.set(token, entry);
        }
        entry.df += 1;
        entry.postings.push({ ci, tf: countOccurrences(text, token) });
      }
    }
  }

  query(query: string, topK?: number): RetrieverResult[] {
    const terms = tokenize(query);
    const scores = new Map<number, number>();
    for (const term of terms) {
      const entry = this.index.get(term);
      if (!entry) continue;
      const idf = Math.log(1 + (this.n - entry.df + 0.5) / (entry.df + 0.5));
      for (const { ci, tf } of entry.postings) {
        const chunk = this.chunks[ci];
        if (!chunk) continue;
        const tfn =
          (tf * (this.k1 + 1)) /
          (tf + this.k1 * (1 - this.b + this.b * (chunk.text.length / this.avgLen)));
        scores.set(ci, (scores.get(ci) ?? 0) + idf * tfn);
      }
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    const limit = topK ?? ranked.length;
    return ranked.slice(0, limit).flatMap(([ci, score]) => {
      const chunk = this.chunks[ci];
      return chunk
        ? [
            {
              chunkId: chunk.id,
              docPath: chunk.docPath,
              text: chunk.text,
              score,
              source: 'bm25' as const,
            },
          ]
        : [];
    });
  }

  size(): number {
    return this.index.size;
  }
}

/** Lightweight BM25 scorer over a chunk corpus. */
export function bm25Score(
  query: string,
  chunks: readonly Chunk[],
  k1 = 1.5,
  b = 0.75,
): Map<string, number> {
  const terms = tokenize(query);
  const scores = new Map<string, number>();
  const avgLen = chunks.reduce((s, c) => s + c.text.length, 0) / Math.max(1, chunks.length);

  // Pre-compute lowercase text once and document frequency once per term.
  // The naive version recomputed `df` with chunks.filter(...includes(term))
  // inside the term × chunk loop, which is O(n²·terms).
  const lowered = chunks.map((c) => c.text.toLowerCase());
  const df = new Map<string, number>();
  for (const term of terms) {
    let count = 0;
    for (const text of lowered) {
      if (text.includes(term)) count++;
    }
    df.set(term, count);
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk) continue;
    const text = lowered[i] ?? '';
    let score = 0;
    for (const term of terms) {
      const freq = countOccurrences(text, term);
      if (freq === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (chunks.length - docFreq + 0.5) / (docFreq + 0.5));
      const tf = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (chunk.text.length / avgLen)));
      score += idf * tf;
    }
    if (score > 0) scores.set(chunk.id, score);
  }
  return scores;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Reciprocal Rank Fusion over ranked id lists.
 *
 * Native leg first (`rrfFuse` / crates/retrieval `rrf_fuse`): each list's
 * ids are ranked by score on the JS side (Rust takes pre-ranked u32 id
 * lists), string ids cross through a vocab index, and the fused numbers
 * come back f32 (Rust `QueryResult.scores` is `Float32Array`) — downstream
 * only sorts by them, so ordering is preserved while exact score equality
 * with the JS path holds only up to f32 rounding. Any probe/validation
 * failure or vocabulary overflow falls back to the original JS fusion
 * below, unchanged.
 */
export function reciprocalRankFusion(
  lists: Array<Map<string, number>>,
  k = 60,
): Map<string, number> {
  const native = nativeRankFusion(lists, k);
  if (native) return native;
  const fused = new Map<string, number>();
  for (const list of lists) {
    const ranked = [...list.entries()].sort((a, b) => b[1] - a[1]);
    ranked.forEach(([id], rank) => {
      fused.set(id, (fused.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  return fused;
}

/** `rrf_fuse` path of `reciprocalRankFusion`; null → caller runs pure JS. */
function nativeRankFusion(
  lists: Array<Map<string, number>>,
  k: number,
): Map<string, number> | null {
  // Rust defaults k<=0 to 60 (lib.rs:212); JS fuses at the given k, so a
  // non-positive k must stay on the JS path to keep scores identical.
  if (!Number.isFinite(k) || k <= 0) return null;
  const bridge = retrievalBridge();
  if (!bridge.native) return null;
  const fuse = resolveRrfFuse(bridge.impl);
  if (!fuse) return null;
  try {
    const vocab = new Map<string, number>();
    const rankedLists: number[][] = [];
    let total = 0;
    for (const list of lists) {
      total += list.size;
      const ranked = [...list.entries()].sort((a, b) => b[1] - a[1]);
      rankedLists.push(
        ranked.map(([id]) => {
          let index = vocab.get(id);
          if (index === undefined) {
            index = vocab.size;
            vocab.set(id, index);
          }
          return index;
        }),
      );
    }
    if (total === 0 || vocab.size > 0xffffffff) return null;
    const fused = toValidIdScores(fuse(rankedLists, undefined, k, total), vocab.size);
    if (!fused || fused.ids.length !== vocab.size) return null;
    const byIndex = [...vocab.entries()];
    const out = new Map<string, number>();
    for (let i = 0; i < fused.ids.length; i++) {
      const entry = byIndex[fused.ids[i] ?? -1];
      const score = fused.scores[i];
      if (!entry || score === undefined) return null;
      out.set(entry[0], score);
    }
    return out;
  } catch {
    return null;
  }
}

export interface HybridRetrieverOptions {
  /** Min similarity threshold for vector results. */
  vectorThreshold?: number;
  topK?: number;
}

export class HybridRetriever {
  private readonly native: { index: InstanceType<RetrievalNative['Bm25Index']> } | null;
  // Probed once in the constructor; null → JS cosine loop (exact old path).
  private cosineBatch: CosineBatchFn | null;
  // Probed once in the constructor; null → cosineBatch / JS legs below.
  // Disabled per-instance (set null) on the first malformed flat reply.
  private cosineBatchFlat: CosineBatchFlatFn | null;
  // Probed once in the constructor (`vector_search`, crates/retrieval);
  // null → the f64 legs above / JS. f32 scores only, see `cosineScores`.
  private vectorSearch: VectorSearchFn | null;

  constructor(
    private readonly chunks: readonly Chunk[],
    private readonly vectors: VectorProvider,
    private readonly options: HybridRetrieverOptions & { useNative?: boolean } = {},
  ) {
    
    const bridge = options.useNative === false ? undefined : retrievalBridge();
    this.native =
      bridge?.native && typeof bridge.impl.Bm25Index === 'function'
        ? {
            index: new bridge.impl.Bm25Index(
              this.chunks.map((c, i) => ({ id: i, text: c.text })),
              1.5,
              0.75,
            ),
          }
        : null;
    this.cosineBatch =
      options.useNative === false ? null : probeCosineBatch(bridge?.impl);
    this.cosineBatchFlat =
      options.useNative === false ? null : probeCosineBatchFlat(bridge?.impl);
    this.vectorSearch =
      options.useNative === false ? null : resolveVectorSearch(bridge?.impl);
  }

  /** Retrieve with BM25 + vector fused by RRF. */
  async retrieve(query: string, topK = 5): Promise<RetrieverResult[]> {
    const bm25 = this.bm25Scores(query);
    const queryVector = await this.vectors.embed(query);
    // Embed every chunk first (same calls, same order as before), then score:
    // one native flat-buffer batch (else Vec<Vec<>> batch, else the
    // untouched per-chunk JS loop). Scores are identical by contract.
    const chunkVectors: number[][] = [];
    for (const chunk of this.chunks) {
      chunkVectors.push(await this.vectors.embed(chunk.text.slice(0, 400)));
    }
    const scores = this.cosineScores(queryVector, chunkVectors);
    const threshold = this.options.vectorThreshold ?? 0.3;
    const vector = new Map<string, number>();
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const sim = scores[i];
      if (chunk && sim !== undefined && sim >= threshold) vector.set(chunk.id, sim);
    }
    const fused = reciprocalRankFusion([bm25, vector]);
    return [...fused.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK)
      .flatMap(([id, score]) => {
        const chunk = this.chunks.find((c) => c.id === id);
        return chunk
          ? [
              {
                chunkId: id,
                docPath: chunk.docPath,
                text: chunk.text,
                score,
                source: 'hybrid' as const,
              },
            ]
          : [];
      });
  }

  /**
   * Cosine of `query` against every candidate, index-aligned with the input.
   * Legs, in order (f64 legs: scores identical by contract; the f32
   * `vectorSearch` leg is approximate by construction, see below):
   * 1. flat buffer (`cosineBatchFlat`) — one Float64Array crossing;
   * 2. Vec<Vec<>> (`cosineBatch`) — the week-1 native leg;
   * 3. `vectorSearch` (`vector_search`, crates/retrieval) — Rust top-K
   *    over a Float32 corpus, probed once per instance. It must defend
   *    itself instead of inheriting the f64 guarantee: the Rust core
   *    scores in f32 with a 1e-9 denominator cutoff (lib.rs:246-268) and
   *    returns `Float32Array` scores, so near-zero norms threshold to 0
   *    and results can differ from the JS f64 loop in the last ulps;
   * 4. the plain JS loop.
   * The flat leg only fires when EVERY candidate has exactly the query's
   * length (dim > 0): the flat layout has no per-slice length, so a ragged
   * candidate would silently re-slice its neighbours — mismatched lengths
   * keep the old legs, whose per-candidate mismatch→0 rule is preserved.
   * A malformed native reply (wrong length / non-finite / throw) disables
   * THAT leg for this instance and recomputes with the next leg within the
   * same call — after a malformed f32 reply that means the exact JS loop.
   */
  private cosineScores(query: readonly number[], candidates: readonly number[][]): number[] {
    const flat = this.cosineBatchFlat;
    if (flat && candidates.length > 0 && query.length > 0) {
      const dim = query.length;
      let uniform = true;
      for (const candidate of candidates) {
        if (candidate.length !== dim) {
          uniform = false;
          break;
        }
      }
      if (uniform) {
        try {
          const flatBuffer = new Float64Array(candidates.length * dim);
          for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i] ?? [];
            for (let j = 0; j < dim; j++) {
              flatBuffer[i * dim + j] = candidate[j] ?? 0;
            }
          }
          const scores = toValidScores(
            flat(Float64Array.from(query), flatBuffer, dim),
            candidates.length,
          );
          if (scores) return scores;
        } catch {
          // fall through to the next leg
        }
        this.cosineBatchFlat = null;
      }
    }
    const batch = this.cosineBatch;
    if (batch) {
      try {
        const scores = toValidScores(batch(query, candidates), candidates.length);
        if (scores) return scores;
      } catch {
        // fall through to JS
      }
      this.cosineBatch = null;
    }
    const vectorSearch = this.vectorSearch;
    if (vectorSearch && candidates.length > 0 && query.length > 0) {
      const dim = query.length;
      let uniform = true;
      for (const candidate of candidates) {
        if (candidate.length !== dim) {
          uniform = false;
          break;
        }
      }
      if (uniform) {
        try {
          const flat = new Float32Array(candidates.length * dim);
          for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i] ?? [];
            for (let j = 0; j < dim; j++) {
              flat[i * dim + j] = candidate[j] ?? 0;
            }
          }
          const corpusIds = new Uint32Array(candidates.length);
          for (let i = 0; i < candidates.length; i++) corpusIds[i] = i;
          // f32 leg only: scores leave Rust as Float32Array (napi.rs:148),
          // so exact f64 equality with the JS loop is NOT claimed here —
          // down the line they are only thresholded (>=) and RRF-ranked.
          // The f64 legs above stay preferred whenever present.
          const found = toValidIdScores(
            vectorSearch(Float32Array.from(query), corpusIds, flat, dim, candidates.length),
            candidates.length,
          );
          if (found && found.ids.length === candidates.length) {
            const scores = new Array<number>(candidates.length);
            for (let i = 0; i < found.ids.length; i++) {
              const id = found.ids[i] ?? -1;
              const score = found.scores[i];
              if (score === undefined) throw new Error('vector_search: short reply');
              scores[id] = score;
            }
            return scores;
          }
        } catch {
          // fall through to JS
        }
        this.vectorSearch = null;
      }
    }
    return candidates.map((candidate) => cosineSimilarity([...query], candidate));
  }

  private bm25Scores(query: string): Map<string, number> {
    if (this.native) {
      const result = this.native.index.query(query, this.chunks.length);
      const scores = new Map<string, number>();
      for (let i = 0; i < result.ids.length; i++) {
        const idx = result.ids[i];
        if (idx === undefined) continue;
        const chunk = this.chunks[idx];
        if (chunk) scores.set(chunk.id, result.scores[i] ?? 0);
      }
      return scores;
    }
    return bm25Score(query, this.chunks);
  }

  usingNative(): boolean {
    return this.native !== null;
  }

  /** MMR-diversified selection from the hybrid ranking. */
  async retrieveMMR(query: string, topK = 5, lambda = 0.7): Promise<RetrieverResult[]> {
    const candidates = await this.retrieve(query, Math.max(topK * 3, 6));
    const selected: RetrieverResult[] = [];
    const pool = [...candidates];
    const queryVector = await this.vectors.embed(query);

    // NOTE (native cosineBatch rollout): this loop intentionally stays on
    // the JS cosineSimilarity — do not "optimize" it with a precomputed
    // pairwise matrix. The greedy pick is sequential (each round depends on
    // the already-selected set) and strict `>` keeps the earliest pool index
    // on ties, so even sub-ulp float64→float32 differences from a native
    // batch could flip a near-tie and change the selection. Embedding turns
    // are also repeated inside the loop exactly as before.
    while (selected.length < topK && pool.length > 0) {
      let bestIdx = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i];
        if (cand === undefined) continue;
        const relevance = cand.score;
        let maxSim = 0;
        const candVec = await this.vectors.embed(cand.text.slice(0, 400));
        for (const sel of selected) {
          const selVec = await this.vectors.embed(sel.text.slice(0, 400));
          maxSim = Math.max(maxSim, cosineSimilarity(candVec, selVec));
        }
        const mmr = lambda * relevance - (1 - lambda) * maxSim;
        if (mmr > bestScore) {
          bestScore = mmr;
          bestIdx = i;
        }
      }
      const pick = pool.splice(bestIdx, 1)[0];
      if (pick === undefined) break;
      selected.push({ ...pick, source: 'mmr' });
      void queryVector;
    }
    return selected;
  }
}

/** Parent-document retrieval: return the parent chunk for a matched child. */
export function parentDocumentRetrieval(
  children: readonly Chunk[],
  parentOf: (child: Chunk) => Chunk | undefined,
  query: string,
  topK = 5,
): RetrieverResult[] {
  const scored = bm25Score(query, children);
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .flatMap(([id, score]) => {
      const child = children.find((c) => c.id === id);
      if (!child) return [];
      const parent = parentOf(child);
      const target = parent ?? child;
      return [
        {
          chunkId: target.id,
          docPath: target.docPath,
          text: target.text,
          score,
          source: 'bm25',
        },
      ];
    });
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    index = haystack.indexOf(needle, index);
    if (index === -1) break;
    count += 1;
    index += needle.length;
  }
  return count;
}
