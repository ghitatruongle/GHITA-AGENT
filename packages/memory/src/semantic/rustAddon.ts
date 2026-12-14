// SQLite FTS5 full-text indexer + Rust cosine similarity addon with:
// - FTS5 virtual table for instant keyword search
// - Cosine similarity via Rust N-API or JS fallback
// - LRU RAM cache (capped at configurable max, default 100MB)
// - Vector embedding index for semantic nearest-neighbor search
// - Hybrid search combining FTS5 + vector similarity
// - Auto-vacuum & old-log purge (configurable retention)
// - Statistics tracking for observability

// Types

export interface ChatLogEntry {
  id: string;
  session_id: string;
  role: string;
  content: string;
  timestamp: number;
  symbol_attached?: string;
}

export interface CacheEntry {
  key: string;
  vector: number[];
  lruIndex: number;
  sizeBytes: number;
}

export interface RustAddonConfig {
  /** Path to the SQLite database file (default: ':memory:') */
  dbPath?: string;
  /** Maximum RAM cache size in bytes (default: 100MB) */
  maxCacheSizeBytes?: number;
  /** Enable FTS5 virtual table (default: true) */
  enableFts5?: boolean;
  /** Number of writes between auto-vacuum runs (default: 1000) */
  vacuumIntervalWrites?: number;
  /** Default number of days to retain logs (default: 30) */
  retentionDays?: number;
  /** Maximum number of stored embedding vectors (default: 50000) */
  maxVectorEntries?: number;
}

export interface VectorEntry {
  /** Unique identifier */
  id: string;
  /** Embedding vector */
  vector: number[];
  /** Associated text content */
  content: string;
  /** Session the entry belongs to */
  sessionId: string;
  /** Creation timestamp */
  timestamp: number;
  /** Arbitrary metadata */
  metadata?: Record<string, unknown>;
}

export interface SemanticSearchResult {
  /** Matching vector entry */
  entry: VectorEntry;
  /** Cosine similarity score (0..1) */
  score: number;
}

export interface HybridSearchResult {
  /** Entry ID */
  id: string;
  /** Original content */
  content: string;
  /** Session ID */
  sessionId: string;
  /** FTS5 keyword score (0..1) */
  ftsScore: number;
  /** Vector similarity score (0..1) */
  vectorScore: number;
  /** Combined hybrid score */
  hybridScore: number;
  /** Timestamp */
  timestamp: number;
}

export interface AddonStats {
  totalIndexed: number;
  totalSearches: number;
  totalVacuums: number;
  totalPurges: number;
  cacheHits: number;
  cacheMisses: number;
  vectorEntries: number;
  fallbackDbActive: boolean;
}

// Internal type abstractions for SQLite

type StatementResultLike = { changes?: number };
type StatementLike = {
  run: (...args: unknown[]) => StatementResultLike;
  all: (...args: unknown[]) => unknown[];
};
type DatabaseLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => StatementLike;
  transaction: <T>(fn: (items: T) => void) => (items: T) => void;
  close: () => void;
};

/** HNSW index interface matching the Rust NAPI HnswIndex class */
interface HnswIndexLike {
  add(id: string, vector: number[]): void;
  addBatch(entries: Array<{ id: string; vector: number[] }>): void;
  search(query: number[], topK: number, efSearch?: number): Array<{ id: string; score: number }>;
  remove(id: string): boolean;
  size(): number;
  clear(): void;
}

/** Result of the native batch reduce: best candidate position + its cosine. */
export interface BatchCosineArgmaxResult {
  /** Index into the candidates array, or -1 when the array was empty. */
  index: number;
  score: number;
}

export type BatchCosineArgmaxFn = (
  query: number[],
  candidates: number[][],
) => BatchCosineArgmaxResult;

/**
 * One entry handed to the native `scoreEntries` kernel (decay.rs
 * `ScoringEntry`). Field names are the napi-rs wire names: Rust
 * snake_case fields (`text_score`, `half_life_ms`, `access_count`)
 * arrive camelCase on the JS side — confirmed against the built
 * `.node` (`Missing field accessCount` for snake_case input).
 * Optional Rust fields must be OMITTED/`undefined`, never `null`:
 * the addon rejects null for `vector`/`textScore`/`halfLifeMs`
 * ("not an array" / "Failed to convert Null"), while `undefined`
 * converts to `None`. (`queryVector` is the exception: both null
 * and undefined mean "no query vector".)
 */
export interface ScoreEntryInput {
  id: string;
  timestamp: number;
  vector?: number[] | undefined;
  /** TS-resolved importance (relevance -> metadata.importance ->
   * metadata._importance -> 0.5), used verbatim by the kernel. */
  importance: number;
  /** TS-resolved frequency signal `min(1, accessCount/10)`, verbatim. */
  frequency: number;
  /** JS keyword-overlap semantic score; the kernel consults it only
   * when no vector cosine applies. */
  textScore?: number | undefined;
  /** Namespace-resolved per-entry half-life; the kernel falls back to
   * the `halfLifeMs` argument when absent. */
  halfLifeMs?: number | undefined;
  /** Legacy raw access count: required by the wire shape, ignored by
   * the scoring core (frequency arrives pre-resolved). */
  accessCount: number;
}

/** One row of the native `scoreEntries` reply (`ScoredEntry`). */
export interface ScoredEntryResult {
  /** Index into the caller's entries array (stable tie-break). */
  index: number;
  id: string;
  /** Weighted composite score. */
  score: number;
  recencyScore: number;
  semanticScore: number;
}

export type ScoreEntriesFn = (
  entries: ScoreEntryInput[],
  queryVector: number[] | null | undefined,
  recencyWeight: number,
  semanticWeight: number,
  importanceWeight: number,
  frequencyWeight: number,
  halfLifeMs: number,
  now: number,
  minScore: number,
  limit: number,
) => ScoredEntryResult[];

type RustBindingsLike = {
  cosineSimilarity?: (a: number[], b: number[]) => number;
  batchCosineSimilarity?: (query: number[], candidates: number[][]) => number[];
  batchDecayScore?: (timestamps: number[], halfLifeMs: number, now: number) => number[];
  batchCosineArgmax?: BatchCosineArgmaxFn;
  scoreEntries?: ScoreEntriesFn;
  HnswIndex?: new (dim: number, m?: number, efConstruction?: number) => HnswIndexLike;
};

declare const require: ((id: string) => unknown) | undefined;
import { createRequire } from 'node:module';
// v1.1.1: ESM-safe require. `typeof require` is undefined inside ESM modules,
// so build the require function from the module URL (same pattern as
// @ghita/native-bridge) and fall back to a real `require` in CJS builds.
let runtimeRequire: ((id: string) => unknown) | null = null;
try {
  runtimeRequire = createRequire(import.meta.url);
} catch {
  runtimeRequire = typeof require !== 'undefined' ? require : null;
}

// Shared cosine similarity (standalone, usable by all modules)

/**
 * Pure-JS cosine similarity between two vectors.
 * Used as the canonical fallback across the memory package.
 * Handles unequal lengths (uses min), zero-norm (returns 0), empty (returns 0).
 */
export function cosineSimilarityJS(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  if (length === 0) return 0;

  let dot = 0,
    normA = 0,
    normB = 0;
  for (let i = 0; i < length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Lazily-probed SIMD cosine from the ghita-memory-napi addon. Callers should
// fall back to cosineSimilarityJS when this returns null — previously the JS
// path was hardcoded even though the native binding shipped in the same
// package.
//
// The probe is behavioral, not merely "is a function": a contract-shaped
// but wrong addon (stale ABI, swapped operands, truncated kernel) must
// never reach a real comparison. Identical vectors must score 1,
// orthogonal vectors 0, and a zero-norm input exactly 0. The verdict is
// cached for the process; callers keep their own finite/throw fallback
// for later native failures.
let nativeCosine: ((a: number[], b: number[]) => number) | null | undefined;

function probeSingleCosine(
  fn: (a: number[], b: number[]) => number,
): ((a: number[], b: number[]) => number) | null {
  try {
    const identical = fn([1, 2, 3, 4], [1, 2, 3, 4]);
    const orthogonal = fn([1, 0], [0, 1]);
    const zeroNorm = fn([0, 0], [1, 1]);
    if (!Number.isFinite(identical) || Math.abs(identical - 1) > 1e-6) return null;
    if (!Number.isFinite(orthogonal) || Math.abs(orthogonal) > 1e-6) return null;
    if (!Number.isFinite(zeroNorm) || zeroNorm !== 0) return null;
    return fn;
  } catch {
    return null;
  }
}

export function getNativeCosine(): ((a: number[], b: number[]) => number) | null {
  if (nativeCosine !== undefined) return nativeCosine;
  try {
    if (!runtimeRequire) {
      nativeCosine = null;
      return null;
    }
    const candidates = [
      '../../rust-napi/index.node',
      '../../rust-napi/index.win32-x64-gnu.node',
      '../rust-napi/index.node',
      './rust/index.node',
    ];
    for (const candidate of candidates) {
      try {
        const mod = runtimeRequire(candidate) as RustBindingsLike;
        if (mod && typeof mod.cosineSimilarity === 'function') {
          const probed = probeSingleCosine(mod.cosineSimilarity);
          if (probed) {
            nativeCosine = probed;
            return nativeCosine;
          }
        }
      } catch {
        // try the next candidate
      }
    }
  } catch {
    // ignore probe failures
  }
  nativeCosine = null;
  return null;
}

// ---------------------------------------------------------------------------
// Batch cosine helpers (memory-napi block path)
// ---------------------------------------------------------------------------
//
// `getNativeCosine` above only probes the single-vector export. The batch
// exports (batchCosineSimilarity / batchDecayScore / batchCosineArgmax)
// share the same addon file but older builds may lack some of them, so each
// is probed separately with the same gating rule as the ingest retrieval
// addon (packages/ingest/src/retrieval.ts probeCosineBatch): a missing or
// malformed export resolves to null and every caller keeps its JS loop,
// unchanged. Probes run once and cache; a runtime failure (throw, wrong
// length, non-finite) disables the native leg for the rest of the process
// and recomputes in JS — scores never change silently.

export type BatchCosineFn = (query: number[], candidates: number[][]) => number[];
export type BatchDecayFn = (timestamps: number[], halfLifeMs: number, now: number) => number[];

/**
 * Upper bound on elements handed to one native batch call. Each element
 * crosses the NAPI boundary as an f64 and is copied to f32 in Rust, so an
 * unbounded block would allocate ~12 bytes/element in transient buffers.
 * 4M elements (~50MB transient worst case) keeps a pathological corpus on
 * the zero-copy JS path instead of risking memory pressure; at that size
 * the JS loop is slow but bounded and correct. Below the bound the native
 * rayon path wins by a wide margin for the block sizes memory search
 * actually uses (hundreds–thousands of 768/1536-dim vectors).
 */
export const NATIVE_BATCH_MAX_ELEMENTS = 4_000_000;

function batchElementCount(candidates: readonly number[][]): number {
  let total = 0;
  for (const c of candidates) total += c.length;
  return total;
}

let nativeBindingsCache: RustBindingsLike | null | undefined;
let nativeBatchCosine: BatchCosineFn | null | undefined;
let nativeBatchDecay: BatchDecayFn | null | undefined;
let nativeBatchArgmax: BatchCosineArgmaxFn | null | undefined;
let nativeScoreEntries: ScoreEntriesFn | null | undefined;

function loadNativeBindings(): RustBindingsLike | null {
  if (nativeBindingsCache !== undefined) return nativeBindingsCache;
  try {
    if (!runtimeRequire) {
      nativeBindingsCache = null;
      return null;
    }
    const candidates = [
      '../../rust-napi/index.node',
      '../../rust-napi/index.win32-x64-gnu.node',
      '../rust-napi/index.node',
      './rust/index.node',
    ];
    for (const candidate of candidates) {
      try {
        const mod = runtimeRequire(candidate) as RustBindingsLike;
        if (mod && typeof mod === 'object' && Object.keys(mod).length > 0) {
          nativeBindingsCache = mod;
          return mod;
        }
      } catch {
        // try the next candidate
      }
    }
  } catch {
    // ignore probe failures
  }
  nativeBindingsCache = null;
  return null;
}

/** Probed `batchCosineSimilarity`, or null (missing/malformed addon). */
export function getNativeBatchCosine(): BatchCosineFn | null {
  if (nativeBatchCosine !== undefined) return nativeBatchCosine;
  const fn = loadNativeBindings()?.batchCosineSimilarity;
  if (typeof fn !== 'function') {
    nativeBatchCosine = null;
    return null;
  }
  try {
    const probe = fn([1, 0], [[1, 0], [0, 1]]);
    if (!Array.isArray(probe) || probe.length !== 2 || probe[0] !== 1 || probe[1] !== 0) {
      nativeBatchCosine = null;
      return null;
    }
  } catch {
    nativeBatchCosine = null;
    return null;
  }
  nativeBatchCosine = fn;
  return fn;
}

/** Probed `batchDecayScore`, or null (missing/malformed addon). */
export function getNativeBatchDecay(): BatchDecayFn | null {
  if (nativeBatchDecay !== undefined) return nativeBatchDecay;
  const fn = loadNativeBindings()?.batchDecayScore;
  if (typeof fn !== 'function') {
    nativeBatchDecay = null;
    return null;
  }
  try {
    // now=1000, half-life 1000: fresh → 1, one half-life old → 0.5.
    const probe = fn([1000, 0], 1000, 1000);
    if (
      !Array.isArray(probe) ||
      probe.length !== 2 ||
      probe[0] !== 1 ||
      Math.abs((probe[1] ?? NaN) - 0.5) > 1e-9
    ) {
      nativeBatchDecay = null;
      return null;
    }
  } catch {
    nativeBatchDecay = null;
    return null;
  }
  nativeBatchDecay = fn;
  return fn;
}

/** Probed `batchCosineArgmax`, or null (missing/malformed addon). */
export function getNativeBatchArgmax(): BatchCosineArgmaxFn | null {
  if (nativeBatchArgmax !== undefined) return nativeBatchArgmax;
  const fn = loadNativeBindings()?.batchCosineArgmax;
  if (typeof fn !== 'function') {
    nativeBatchArgmax = null;
    return null;
  }
  try {
    const probe = fn([1, 0], [[0, 1], [1, 0]]);
    if (!probe || probe.index !== 1 || probe.score !== 1) {
      nativeBatchArgmax = null;
      return null;
    }
    const empty = fn([1, 0], []);
    if (!empty || empty.index !== -1 || empty.score !== 0) {
      nativeBatchArgmax = null;
      return null;
    }
  } catch {
    nativeBatchArgmax = null;
    return null;
  }
  nativeBatchArgmax = fn;
  return fn;
}

/**
 * Probed `scoreEntries` (the whole-entry kernel in decay.rs), or null
 * (missing/malformed addon). The probe pins the parity contract with
 * hand-computed expectations, so an older addon build whose wire
 * shape or scoring semantics diverge (snake_case fields, clamped
 * negative cosines, log-frequency, ignored per-entry half-life, ...)
 * resolves to null and callers keep the JS loop in freshness.ts:
 *  - a: fresh + unit cosine + importance 0.5 -> score 0.8 (0.4/0.3/0.2/0.1)
 *  - b: one per-entry half-life old (global half-life is 1 day, the
 *       entry carries 1000ms) + frequency field 1.0 with raw
 *       accessCount 100 -> recency 0.5, semantic 0, score 0.3
 *  - c: no vector, textScore 0.75 -> semanticScore 0.75, score 0.625
 *  - d: anti-correlated vector -> semanticScore -1 (NOT clamped to 0)
 * `minScore` is -1000 so every probe row survives the kernel filter.
 */
export function getNativeScoreEntries(): ScoreEntriesFn | null {
  if (nativeScoreEntries !== undefined) return nativeScoreEntries;
  const fn = loadNativeBindings()?.scoreEntries;
  if (typeof fn !== 'function') {
    nativeScoreEntries = null;
    return null;
  }
  try {
    const probeEntries: ScoreEntryInput[] = [
      { id: 'probe-a', timestamp: 1000, vector: [1, 0], importance: 0.5, frequency: 0, accessCount: 0 },
      { id: 'probe-b', timestamp: 0, importance: 0, frequency: 1, halfLifeMs: 1000, accessCount: 100 },
      { id: 'probe-c', timestamp: 1000, importance: 0, frequency: 0, textScore: 0.75, accessCount: 0 },
      { id: 'probe-d', timestamp: 1000, vector: [-1, 0], importance: 0, frequency: 0, accessCount: 0 },
    ];
    const probe = fn(probeEntries, [1, 0], 0.4, 0.3, 0.2, 0.1, 86_400_000, 1000, -1000, 10);
    const near = (v: number | undefined, want: number): boolean =>
      typeof v === 'number' && Number.isFinite(v) && Math.abs(v - want) < 1e-6;
    if (!Array.isArray(probe) || probe.length !== probeEntries.length) {
      nativeScoreEntries = null;
      return null;
    }
    const byIndex = new Map<number, ScoredEntryResult>();
    for (const row of probe) {
      if (!row || byIndex.has(row.index)) {
        nativeScoreEntries = null;
        return null;
      }
      byIndex.set(row.index, row);
    }
    const a = byIndex.get(0);
    const b = byIndex.get(1);
    const c = byIndex.get(2);
    const d = byIndex.get(3);
    if (
      !a || a.id !== 'probe-a' || a.index !== 0 ||
      !near(a.recencyScore, 1) || !near(a.semanticScore, 1) || !near(a.score, 0.8) ||
      !b || b.id !== 'probe-b' || b.index !== 1 ||
      !near(b.recencyScore, 0.5) || !near(b.semanticScore, 0) || !near(b.score, 0.3) ||
      !c || c.id !== 'probe-c' || c.index !== 2 ||
      !near(c.recencyScore, 1) || !near(c.semanticScore, 0.75) || !near(c.score, 0.625) ||
      !d || d.id !== 'probe-d' || d.index !== 3 ||
      !near(d.recencyScore, 1) || !near(d.semanticScore, -1) || !near(d.score, 0.1)
    ) {
      nativeScoreEntries = null;
      return null;
    }
  } catch {
    nativeScoreEntries = null;
    return null;
  }
  nativeScoreEntries = fn;
  return fn;
}

/**
 * Well-formed `scoreEntries` reply: an array no longer than the input,
 * each row carrying a unique in-range `index` whose `id` matches the
 * input entry at that index, finite score fields, and scores in
 * non-increasing (kernel-sorted) order.
 */
function isWellFormedScoredEntries(
  rows: unknown,
  entries: readonly ScoreEntryInput[],
): rows is ScoredEntryResult[] {
  if (!Array.isArray(rows) || rows.length > entries.length) return false;
  const seen = new Set<number>();
  let prevScore = Infinity;
  for (const row of rows as ScoredEntryResult[]) {
    if (
      !row ||
      typeof row !== 'object' ||
      !Number.isInteger(row.index) ||
      row.index < 0 ||
      row.index >= entries.length ||
      seen.has(row.index) ||
      row.id !== entries[row.index]?.id ||
      typeof row.score !== 'number' ||
      !Number.isFinite(row.score) ||
      typeof row.recencyScore !== 'number' ||
      !Number.isFinite(row.recencyScore) ||
      typeof row.semanticScore !== 'number' ||
      !Number.isFinite(row.semanticScore) ||
      row.score > prevScore
    ) {
      return false;
    }
    seen.add(row.index);
    prevScore = row.score;
  }
  return true;
}

/**
 * Whole-entry native scoring (decay.rs `score_entries`): recency +
 * semantic + importance + frequency in one rayon pass. Returns the
 * kernel rows (already filtered by `minScore`, sorted desc with
 * index tie-break, truncated to `limit`), or null when no validated
 * native fn is available so the caller recomputes with its JS loop
 * — results never change silently. A malformed reply disables the
 * native leg for this process (probed path only). An injectable
 * `impl` exists for equivalence tests — production callers pass
 * nothing. Inputs must already be TS-resolved (see ScoreEntryInput);
 * this wrapper never re-derives importance/frequency.
 */
export function scoreEntriesNative(
  entries: ScoreEntryInput[],
  queryVector: number[] | null | undefined,
  recencyWeight: number,
  semanticWeight: number,
  importanceWeight: number,
  frequencyWeight: number,
  halfLifeMs: number,
  now: number,
  minScore: number,
  limit: number,
  impl?: ScoreEntriesFn | null,
): ScoredEntryResult[] | null {
  const fn = impl === undefined ? getNativeScoreEntries() : impl;
  if (!fn) return null;
  // Same transient-memory bound as the batch helpers: every vector
  // element crosses NAPI as f64 and is copied to f32 in Rust.
  let elements = queryVector?.length ?? 0;
  for (const e of entries) elements += e.vector?.length ?? 0;
  if (elements > NATIVE_BATCH_MAX_ELEMENTS) return null;
  try {
    const rows = fn(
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
    );
    if (isWellFormedScoredEntries(rows, entries)) return rows;
  } catch {
    // fall through to the caller's JS loop
  }
  if (impl === undefined) nativeScoreEntries = null;
  return null;
}

function isWellFormedScores(scores: unknown, expected: number): scores is number[] {
  return (
    Array.isArray(scores) &&
    scores.length === expected &&
    scores.every((s) => typeof s === 'number' && Number.isFinite(s))
  );
}

/**
 * Cosine of `query` against every candidate, index-aligned with the input.
 * One native rayon call when the addon provides it and the block is within
 * the memory bound; the per-candidate JS loop otherwise (exact old path).
 * A malformed native reply disables the native leg for this process and
 * recomputes in JS. An injectable `impl` exists for equivalence tests —
 * production callers pass nothing.
 */
export function batchCosineScores(
  query: number[],
  candidates: number[][],
  impl?: BatchCosineFn | null,
): number[] {
  const batch = impl === undefined ? getNativeBatchCosine() : impl;
  if (batch && batchElementCount(candidates) <= NATIVE_BATCH_MAX_ELEMENTS) {
    try {
      const scores = batch(query, candidates);
      if (isWellFormedScores(scores, candidates.length)) return scores;
    } catch {
      // fall through to JS
    }
    if (impl === undefined) nativeBatchCosine = null;
  }
  return candidates.map((c) => cosineSimilarityJS(query, c));
}

/**
 * Best (index, score) of `query` against `candidates` in one native call,
 * or the identical JS strict-`>` scan (earliest wins ties, index 0 on an
 * all-zero block). Empty input → { index: -1, score: 0 } on both paths.
 */
export function batchCosineArgmax(
  query: number[],
  candidates: number[][],
  impl?: BatchCosineArgmaxFn | null,
): BatchCosineArgmaxResult {
  const argmax = impl === undefined ? getNativeBatchArgmax() : impl;
  if (argmax && batchElementCount(candidates) <= NATIVE_BATCH_MAX_ELEMENTS) {
    try {
      const r = argmax(query, candidates);
      if (
        r &&
        Number.isInteger(r.index) &&
        Number.isFinite(r.score) &&
        (candidates.length === 0 ? r.index === -1 : r.index >= 0 && r.index < candidates.length)
      ) {
        return { index: r.index, score: r.score };
      }
    } catch {
      // fall through to JS
    }
    if (impl === undefined) nativeBatchArgmax = null;
  }
  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate) continue;
    const s = cosineSimilarityJS(query, candidate);
    if (s > bestScore) {
      bestScore = s;
      bestIndex = i;
    }
  }
  return bestIndex === -1 ? { index: -1, score: 0 } : { index: bestIndex, score: bestScore };
}

/**
 * Exponential decay `2^(-age/halfLife)` clamped to [0,1] for a timestamp
 * block sharing one half-life. Native rayon batch when probed available,
 * the JS formula otherwise. Semantics mirror freshness.calculateDecayScore
 * (halfLife <= 0 → 1, future timestamps clamp via age ≥ 0).
 */
export function batchDecayScores(
  timestamps: number[],
  halfLifeMs: number,
  now: number,
  impl?: BatchDecayFn | null,
): number[] {
  const batch = impl === undefined ? getNativeBatchDecay() : impl;
  if (batch) {
    try {
      const scores = batch(timestamps, halfLifeMs, now);
      if (isWellFormedScores(scores, timestamps.length)) return scores;
    } catch {
      // fall through to JS
    }
    if (impl === undefined) nativeBatchDecay = null;
  }
  if (halfLifeMs <= 0) return timestamps.map(() => 1.0);
  return timestamps.map((ts) => {
    const age = Math.max(0, now - ts);
    return Math.min(1.0, Math.max(0.0, Math.pow(0.5, age / halfLifeMs)));
  });
}

// RustMemoryAddon

export class RustMemoryAddon {
  private db: DatabaseLike | null = null;
  // Cached prepared statements for the per-message hot path (see indexChatMessage).
  private stmtInsertChat: StatementLike | null = null;
  private stmtDeleteFts: StatementLike | null = null;
  private stmtInsertFts: StatementLike | null = null;
  private isFallbackDb = true;
  private mockDbLogs: ChatLogEntry[] = [];

  private writeCounter = 0;
  private lruCounter = 0;
  private readonly ramCache = new Map<string, CacheEntry>();
  private ramCacheSizeBytes = 0;

  /** Configuration */
  private readonly config: Required<RustAddonConfig>;

  /** Vector embedding index */
  private readonly vectorIndex = new Map<string, VectorEntry>();

  /** Rust N-API bindings (null if unavailable) */
  private rustBindings: RustBindingsLike | null = null;

  /** HNSW approximate nearest-neighbor index (null if Rust bindings unavailable) */
  private hnswIndex: HnswIndexLike | null = null;

  /** Dimension of the first stored vector (used to lazily init HNSW) */
  private hnswDim: number | null = null;

  /** Statistics counters */
  private readonly stats: AddonStats = {
    totalIndexed: 0,
    totalSearches: 0,
    totalVacuums: 0,
    totalPurges: 0,
    cacheHits: 0,
    cacheMisses: 0,
    vectorEntries: 0,
    fallbackDbActive: false,
  };

  constructor(config?: RustAddonConfig | string) {
    const isString = typeof config === 'string';
    const configObj = isString ? undefined : config;

    this.config = {
      dbPath: isString ? config : (configObj?.dbPath ?? ':memory:'),
      maxCacheSizeBytes: configObj?.maxCacheSizeBytes ?? 100 * 1024 * 1024,
      enableFts5: configObj?.enableFts5 ?? true,
      vacuumIntervalWrites: configObj?.vacuumIntervalWrites ?? 500,
      retentionDays: configObj?.retentionDays ?? 30,
      maxVectorEntries: configObj?.maxVectorEntries ?? 50_000,
    };

    this.initDatabase(this.config.dbPath);
    this.initRustBindings();
    this.stats.fallbackDbActive = this.isFallbackDb;
  }

  // Database initialization
  
  private initDatabase(dbPath: string): void {
    try {
      if (!runtimeRequire) throw new Error('require not available');
      const DatabaseCtor = runtimeRequire('better-sqlite3') as new (p: string) => DatabaseLike;
      if (DatabaseCtor) {
        this.db = new DatabaseCtor(dbPath);

        // WAL + NORMAL sync turn per-message fsyncs into sub-ms appends.
        // auto_vacuum=INCREMENTAL (set before table creation) lets
        // autoVacuum() run cheap `PRAGMA incremental_vacuum` instead of the
        // old full-file VACUUM that froze the event loop mid-conversation.
        this.db.exec(
          'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA auto_vacuum = INCREMENTAL;',
        );

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS old_chats (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            symbol_attached TEXT
          );
        `);

        if (this.config.enableFts5) {
          this.db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS old_chats_fts USING fts5(
              id UNINDEXED, session_id UNINDEXED, role UNINDEXED,
              content, timestamp UNINDEXED
            );
          `);
        }

        this.isFallbackDb = false;
      }
    } catch {
      this.isFallbackDb = true;
      this.mockDbLogs = [];
      // v0.8.0: make the fallback visible. better-sqlite3 is unavailable in
      // this environment, so memory is kept in-process only and WILL be lost on
      // restart. Callers must not mistake this for durable storage.
      if (typeof console !== 'undefined') {
        console.warn(
          '[GHITA memory] better-sqlite3 unavailable — using in-memory fallback. ' +
            'Chat history will NOT persist across restarts.',
        );
      }
    }
  }

  private initRustBindings(): void {
    try {
      if (!runtimeRequire) {
        this.rustBindings = null;
        return;
      }
      // v1.1.1: the addon is built from packages/memory/rust-napi/
      // (ghita-memory-napi crate). Both src/ and dist/ place this file under
      // semantic/, so `../../rust-napi/index.node` resolves to the crate dir;
      // the legacy `./rust/index.node` path is kept for older builds.
      const candidates = [
        '../../rust-napi/index.node',
        '../../rust-napi/index.win32-x64-gnu.node',
        '../rust-napi/index.node',
        './rust/index.node',
      ];
      for (const candidate of candidates) {
        try {
          const mod = runtimeRequire(candidate) as RustBindingsLike;
          if (mod && typeof mod === 'object' && Object.keys(mod).length > 0) {
            this.rustBindings = mod;
            return;
          }
        } catch {
          // try the next candidate
        }
      }
      this.rustBindings = null;
    } catch {
      this.rustBindings = null;
    }
  }

  /** Lazily create the HNSW index once we know the vector dimension */
  private ensureHnswIndex(dim: number): void {
    if (this.hnswIndex) return;
    if (!this.rustBindings?.HnswIndex) return;
    this.hnswDim = dim;
    this.hnswIndex = new this.rustBindings.HnswIndex(dim, 16, 200);
  }

  /** Rebuild HNSW from scratch (e.g. after bulk eviction) */
  rebuildHnswIndex(): void {
    if (!this.rustBindings?.HnswIndex || this.hnswDim === null) return;
    this.hnswIndex = new this.rustBindings.HnswIndex(this.hnswDim, 16, 200);
    for (const entry of this.vectorIndex.values()) {
      this.hnswIndex.add(entry.id, entry.vector);
    }
  }

  // Chat log indexing
  
  /** Insert or update a single chat message in both relational and FTS5 tables */
  async indexChatMessage(msg: ChatLogEntry): Promise<void> {
    if (!this.isFallbackDb && this.db) {
      // Prepared once and reused — re-preparing per message costs 3 extra
      // parses/compiles on the hot chat path.
      if (!this.stmtInsertChat) {
        this.stmtInsertChat = this.db.prepare(`
          INSERT OR REPLACE INTO old_chats (id, session_id, role, content, timestamp, symbol_attached)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        this.stmtDeleteFts = this.db.prepare('DELETE FROM old_chats_fts WHERE id = ?');
        this.stmtInsertFts = this.db.prepare(`
          INSERT INTO old_chats_fts (id, session_id, role, content, timestamp)
          VALUES (?, ?, ?, ?, ?)
        `);
      }
      this.stmtInsertChat.run(
        msg.id,
        msg.session_id,
        msg.role,
        msg.content,
        msg.timestamp,
        msg.symbol_attached ?? null,
      );

      if (this.config.enableFts5) {
        this.stmtDeleteFts?.run(msg.id);
        this.stmtInsertFts?.run(msg.id, msg.session_id, msg.role, msg.content, msg.timestamp);
      }
    } else {
      const idx = this.mockDbLogs.findIndex((l) => l.id === msg.id);
      if (idx >= 0) this.mockDbLogs[idx] = msg;
      else this.mockDbLogs.push(msg);
    }

    this.stats.totalIndexed++;
    this.writeCounter++;
    if (this.writeCounter % this.config.vacuumIntervalWrites === 0) {
      await this.autoVacuum();
    }
  }

  /** Batch-index many messages in a single transaction */
  async indexManyMessages(msgs: ChatLogEntry[]): Promise<void> {
    if (!this.isFallbackDb && this.db) {
      const db = this.db;
      const insert = db.transaction((items: ChatLogEntry[]) => {
        const stmt1 = db.prepare(`
          INSERT OR REPLACE INTO old_chats (id, session_id, role, content, timestamp, symbol_attached)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        const delFts = db.prepare('DELETE FROM old_chats_fts WHERE id = ?');
        const stmt2 = db.prepare(`
          INSERT INTO old_chats_fts (id, session_id, role, content, timestamp)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const item of items) {
          stmt1.run(
            item.id,
            item.session_id,
            item.role,
            item.content,
            item.timestamp,
            item.symbol_attached ?? null,
          );
          if (this.config.enableFts5) {
            delFts.run(item.id);
            stmt2.run(item.id, item.session_id, item.role, item.content, item.timestamp);
          }
        }
      });
      insert(msgs);
    } else {
      for (const item of msgs) await this.indexChatMessage(item);
    }
    this.stats.totalIndexed += msgs.length;
  }

  // FTS5 keyword search
  
  /** Full-text search using FTS5 or fallback token matching */
  async searchFTS5(query: string, limit = 10): Promise<ChatLogEntry[]> {
    this.stats.totalSearches++;

    if (!this.isFallbackDb && this.db) {
      try {
        // Escape FTS5 special characters and wrap each token in double quotes
        // Use Unicode-aware regex to preserve non-ASCII letters (e.g. Vietnamese, CJK, Cyrillic)
        const safeFtsQuery = query
          .replace(/[^\p{L}\p{N}\s]/gu, ' ')
          .split(/\s+/)
          .filter((t) => t.length > 0)
          .map((t) => `"${t.replace(/"/g, '""')}"`)
          .join(' ');
        if (!safeFtsQuery) {
          return [];
        }
        const stmt = this.db.prepare(`
          SELECT c.id, c.session_id, c.role, c.content, c.timestamp, c.symbol_attached
          FROM old_chats_fts f
          JOIN old_chats c ON f.id = c.id
          WHERE old_chats_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        `);
        return stmt.all(safeFtsQuery, limit) as ChatLogEntry[];
      } catch {
        // Escape LIKE wildcards in user query
        const safeLike = query.replace(/[%_\\]/g, (c) => `\\${c}`);
        const stmt = this.db.prepare(`
          SELECT id, session_id, role, content, timestamp, symbol_attached
          FROM old_chats WHERE content LIKE ? ESCAPE '\\'
          ORDER BY timestamp DESC LIMIT ?
        `);
        return stmt.all(`%${safeLike}%`, limit) as ChatLogEntry[];
      }
    }

    // Fallback: token matching
    const queryTokens = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (queryTokens.length === 0) return [];

    return this.mockDbLogs
      .map((log) => {
        let score = 0;
        const lc = log.content.toLowerCase();
        for (const t of queryTokens) if (lc.includes(t)) score++;
        return { log, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.log.timestamp - a.log.timestamp)
      .map((x) => x.log)
      .slice(0, limit);
  }

  /** Store a vector embedding in the index */
  storeEmbedding(entry: VectorEntry): void {
    // Evict oldest if at capacity
    if (this.vectorIndex.size >= this.config.maxVectorEntries && !this.vectorIndex.has(entry.id)) {
      const oldestId = this.getOldestVectorId();
      if (oldestId) {
        this.vectorIndex.delete(oldestId);
        this.hnswIndex?.remove(oldestId);
      }
    }

    this.vectorIndex.set(entry.id, entry);
    this.stats.vectorEntries = this.vectorIndex.size;

    // Add to HNSW index
    this.ensureHnswIndex(entry.vector.length);
    this.hnswIndex?.add(entry.id, entry.vector);
  }

  /** Store multiple embeddings at once */
  storeEmbeddings(entries: VectorEntry[]): void {
    if (entries.length === 0) return;

    // Use batch add for HNSW when available
    const batchEntries: Array<{ id: string; vector: number[] }> = [];
    for (const entry of entries) {
      if (
        this.vectorIndex.size >= this.config.maxVectorEntries &&
        !this.vectorIndex.has(entry.id)
      ) {
        const oldestId = this.getOldestVectorId();
        if (oldestId) {
          this.vectorIndex.delete(oldestId);
          this.hnswIndex?.remove(oldestId);
        }
      }
      this.vectorIndex.set(entry.id, entry);
      batchEntries.push({ id: entry.id, vector: entry.vector });
    }
    this.stats.vectorEntries = this.vectorIndex.size;

    if (entries.length > 0) {
      this.ensureHnswIndex(entries[0]?.vector?.length ?? 0);
    }
    if (this.hnswIndex && batchEntries.length > 0) {
      this.hnswIndex.addBatch(batchEntries);
    }
  }

  /** Remove an embedding from the index */
  removeEmbedding(id: string): boolean {
    const removed = this.vectorIndex.delete(id);
    if (removed) {
      this.stats.vectorEntries = this.vectorIndex.size;
      this.hnswIndex?.remove(id);
    }
    return removed;
  }

  /**
   * Direct O(1) lookup by id. The previous `get()` codepath in tieredStore
   * abused `searchByVector` with a fake empty vector and a `limit: 1000`
   * (audit issue 2.16) — records past index 1000 were silently dropped.
   * Callers should now use this method for ID-keyed access.
   */
  getEmbedding(id: string): VectorEntry | undefined {
    return this.vectorIndex.get(id);
  }

  /** Semantic nearest-neighbor search using cosine similarity */
  searchByVector(
    queryVector: number[],
    options: { limit?: number; minScore?: number; sessionId?: string; efSearch?: number } = {},
  ): SemanticSearchResult[] {
    const limit = options.limit ?? 10;
    const minScore = options.minScore ?? 0.3;

    // HNSW fast path (no sessionId filter — HNSW doesn't support metadata filtering)
    if (this.hnswIndex && !options.sessionId) {
      const efSearch = options.efSearch ?? Math.max(50, limit * 3);
      const hnswResults = this.hnswIndex.search(queryVector, limit * 2, efSearch);
      const scored: SemanticSearchResult[] = [];
      for (const { id, score } of hnswResults) {
        if (score < minScore) continue;
        const entry = this.vectorIndex.get(id);
        if (entry) scored.push({ entry, score });
      }
      return scored.sort((a, b) => b.score - a.score).slice(0, limit);
    }

    // Brute-force fallback (with optional sessionId filter). One native
    // batch call scores the whole filtered block; batchCosineScores keeps
    // the per-entry JS loop as its fallback, so scores/order are unchanged.
    const filtered: VectorEntry[] = [];
    for (const entry of this.vectorIndex.values()) {
      if (options.sessionId && entry.sessionId !== options.sessionId) continue;
      filtered.push(entry);
    }

    const scores = batchCosineScores(
      queryVector,
      filtered.map((e) => e.vector),
    );
    const scored: SemanticSearchResult[] = [];
    for (let i = 0; i < filtered.length; i++) {
      const score = scores[i] ?? 0;
      const entry = filtered[i];
      if (!entry) continue;
      if (score >= minScore) {
        scored.push({ entry, score });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Batch semantic search: multiple query vectors at once */
  batchSearchByVector(
    queryVectors: number[][],
    options: { limit?: number; minScore?: number; sessionId?: string } = {},
    // Test seam only (see batchCosineScores); production callers omit it.
    nativeImpl?: BatchCosineFn | null,
  ): SemanticSearchResult[][] {
    // One probed/validated native batch per query when no sessionId filter;
    // a missing/malformed addon degrades to the JS loop inside
    // batchCosineScores, and a sessionId filter keeps the old per-entry path.
    if (!options.sessionId && this.vectorIndex.size > 0) {
      const limit = options.limit ?? 10;
      const minScore = options.minScore ?? 0.3;
      const allEntries = Array.from(this.vectorIndex.values());
      const candidateVectors = allEntries.map((e) => e.vector);

      return queryVectors.map((qv) => {
        const scores = batchCosineScores(qv, candidateVectors, nativeImpl);
        const results: SemanticSearchResult[] = [];
        for (let i = 0; i < scores.length; i++) {
          const s = scores[i] ?? 0;
          if (s >= minScore) {
            const entry = allEntries[i];
            if (entry) results.push({ entry, score: s });
          }
        }
        return results.sort((a, b) => b.score - a.score).slice(0, limit);
      });
    }
    return queryVectors.map((v) => this.searchByVector(v, options));
  }

  private getOldestVectorId(): string | undefined {
    let oldestId: string | undefined;
    let oldestTs = Infinity;
    for (const [id, entry] of this.vectorIndex) {
      if (entry.timestamp < oldestTs) {
        oldestTs = entry.timestamp;
        oldestId = id;
      }
    }
    return oldestId;
  }

  /**
   * Hybrid search that merges FTS5 keyword results with vector similarity.
   * The hybrid score = alpha * normalizedFtsRank + (1-alpha) * vectorScore.
   */
  async hybridSearch(
    keywordQuery: string,
    queryVector: number[] | null,
    options: { limit?: number; alpha?: number; minScore?: number } = {},
  ): Promise<HybridSearchResult[]> {
    const limit = options.limit ?? 10;
    const alpha = options.alpha ?? 0.5;
    const minScore = options.minScore ?? 0.1;

    // FTS5 results
    const ftsResults = await this.searchFTS5(keywordQuery, limit * 3);
    const ftsMax = ftsResults.length;
    const ftsMap = new Map<string, { entry: ChatLogEntry; rankScore: number }>();
    ftsResults.forEach((entry, i) => {
      ftsMap.set(entry.id, { entry, rankScore: 1 - i / Math.max(ftsMax, 1) });
    });

    // Vector results
    const vectorResults = queryVector
      ? this.searchByVector(queryVector, { limit: limit * 3, minScore: 0 })
      : [];
    const vectorMap = new Map<string, { entry: VectorEntry; score: number }>();
    for (const vr of vectorResults) {
      vectorMap.set(vr.entry.id, { entry: vr.entry, score: vr.score });
    }

    // Merge
    const allIds = new Set([...ftsMap.keys(), ...vectorMap.keys()]);
    const merged: HybridSearchResult[] = [];

    for (const id of allIds) {
      const fts = ftsMap.get(id);
      const vec = vectorMap.get(id);

      const ftsScore = fts?.rankScore ?? 0;
      const vectorScore = vec?.score ?? 0;
      const hybridScore = alpha * ftsScore + (1 - alpha) * vectorScore;

      if (hybridScore < minScore) continue;

      const content = fts?.entry.content ?? vec?.entry.content ?? '';
      const sessionId = fts?.entry.session_id ?? vec?.entry.sessionId ?? '';
      const timestamp = fts?.entry.timestamp ?? vec?.entry.timestamp ?? 0;

      merged.push({ id, content, sessionId, ftsScore, vectorScore, hybridScore, timestamp });
    }

    return merged.sort((a, b) => b.hybridScore - a.hybridScore).slice(0, limit);
  }

  // Cosine similarity (Rust or JS fallback)
  
  /** Compute cosine similarity between two vectors */
  cosineSimilarity(a: number[], b: number[]): number {
    if (this.rustBindings?.cosineSimilarity) {
      try {
        const score = this.rustBindings.cosineSimilarity(a, b);
        if (Number.isFinite(score)) return score;
      } catch {
        // fallback
      }
    }
    return cosineSimilarityJS(a, b);
  }

  // RAM cache
  
  cacheEmbedding(key: string, vector: number[]): void {
    const sizeBytes = key.length * 2 + vector.length * 8 + 64;

    const existing = this.ramCache.get(key);
    if (existing) this.ramCacheSizeBytes -= existing.sizeBytes;

    this.ramCache.set(key, { key, vector, lruIndex: this.lruCounter++, sizeBytes });
    this.ramCacheSizeBytes += sizeBytes;

    const limit =
      (this as unknown as { MAX_CACHE_SIZE_BYTES?: number }).MAX_CACHE_SIZE_BYTES ??
      this.config.maxCacheSizeBytes;
    if (this.ramCacheSizeBytes > limit) {
      this.evictLeastRecentlyUsed(limit);
    }
  }

  getEmbeddingFromCache(key: string): number[] | undefined {
    const entry = this.ramCache.get(key);
    if (!entry) {
      this.stats.cacheMisses++;
      return undefined;
    }
    entry.lruIndex = this.lruCounter++;
    this.stats.cacheHits++;
    return entry.vector;
  }

  private evictLeastRecentlyUsed(limit?: number): void {
    const maxLimit = limit ?? this.config.maxCacheSizeBytes;
    const entries = Array.from(this.ramCache.values());
    entries.sort((a, b) => a.lruIndex - b.lruIndex);
    for (const entry of entries) {
      if (this.ramCacheSizeBytes <= maxLimit) break;
      this.ramCache.delete(entry.key);
      this.ramCacheSizeBytes -= entry.sizeBytes;
    }
  }

  getCacheSize(): number {
    return this.ramCache.size;
  }
  getCacheSizeBytes(): number {
    return this.ramCacheSizeBytes;
  }
  clearCache(): void {
    this.ramCache.clear();
    this.ramCacheSizeBytes = 0;
  }

  // Maintenance
  
  async autoVacuum(): Promise<void> {
    if (!this.isFallbackDb && this.db) {
      try {
        // Cheap incremental step — the old full-file `VACUUM` rewrote the
        // entire database under an exclusive lock, freezing the event loop.
        this.db.exec('PRAGMA incremental_vacuum(512);');
      } catch {
        /* ignore */
      }
    }
    this.stats.totalVacuums++;
  }

  async purgeOldLogs(days?: number): Promise<number> {
    const retentionDays = days ?? this.config.retentionDays;
    const cutoff = Date.now() - retentionDays * 86_400_000;

    this.stats.totalPurges++;

    if (!this.isFallbackDb && this.db) {
      const s1 = this.db.prepare('DELETE FROM old_chats WHERE timestamp < ?');
      const info = s1.run(cutoff);
      if (this.config.enableFts5) {
        const s2 = this.db.prepare('DELETE FROM old_chats_fts WHERE timestamp < ?');
        s2.run(cutoff);
      }
      await this.autoVacuum();
      return info.changes ?? 0;
    }

    const prev = this.mockDbLogs.length;
    this.mockDbLogs = this.mockDbLogs.filter((l) => l.timestamp >= cutoff);
    return prev - this.mockDbLogs.length;
  }

  /** Purge old vector embeddings by age */
  purgeOldEmbeddings(days?: number): number {
    const retentionDays = days ?? this.config.retentionDays;
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let purged = 0;

    for (const [id, entry] of this.vectorIndex) {
      if (entry.timestamp < cutoff) {
        this.vectorIndex.delete(id);
        this.hnswIndex?.remove(id);
        purged++;
      }
    }

    this.stats.vectorEntries = this.vectorIndex.size;
    return purged;
  }

  async clearDatabase(): Promise<void> {
    if (!this.isFallbackDb && this.db) {
      this.db.exec('DELETE FROM old_chats');
      if (this.config.enableFts5) this.db.exec('DELETE FROM old_chats_fts');
      await this.autoVacuum();
    } else {
      this.mockDbLogs = [];
    }
    this.vectorIndex.clear();
    this.hnswIndex?.clear();
    this.stats.vectorEntries = 0;
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
  }

  // Statistics
  
  getStats(): AddonStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats.totalIndexed = 0;
    this.stats.totalSearches = 0;
    this.stats.totalVacuums = 0;
    this.stats.totalPurges = 0;
    this.stats.cacheHits = 0;
    this.stats.cacheMisses = 0;
  }

  /** Whether Rust N-API bindings are loaded */
  hasRustBindings(): boolean {
    return this.rustBindings !== null;
  }

  /** Whether FTS5 is enabled */
  isFts5Enabled(): boolean {
    return this.config.enableFts5;
  }

  /** Get count of indexed chat messages */
  getIndexedCount(): number {
    return this.stats.totalIndexed;
  }

  /** Get count of stored vector embeddings */
  getVectorCount(): number {
    return this.vectorIndex.size;
  }

  /** Get count of HNSW-indexed vectors (0 if Rust bindings unavailable) */
  getHnswSize(): number {
    return this.hnswIndex?.size() ?? 0;
  }

  /** Whether the HNSW index is active */
  hasHnswIndex(): boolean {
    return this.hnswIndex !== null;
  }

  /** Access the raw Rust bindings (for freshness.ts / search.ts delegation) */
  getRustBindings(): RustBindingsLike | null {
    return this.rustBindings;
  }
}
