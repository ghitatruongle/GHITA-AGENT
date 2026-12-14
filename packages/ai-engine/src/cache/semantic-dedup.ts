import { loadNative } from '@ghita/native-bridge';
import type { SemanticDedupConfig, EmbeddingProvider } from './types.js';

/**
 * Batch cosine from the `retrieval` addon (crates/retrieval), loaded through
 * `@ghita/native-bridge` exactly like ingest's HybridRetriever. Optional: an
 * older/absent addon build must degrade to the JS loop below with identical
 * results, so every use is probed and guarded.
 *
 * Why `retrieval.cosineBatch` and NOT `memory-napi`'s
 * `batchCosineSimilarity`: this class's JS cosine returns 0 on length
 * mismatch (see `cosineSimilarity` below), and `cosineBatch`'s contract is
 * the same (length mismatch or empty → 0, zero-norm → 0, f64
 * dot/(||a||·||b||)). The memory addon's cosine uses min-length semantics
 * (and f32), which would silently change scores for mismatched-dimension
 * vectors — rejected here.
 */
interface RetrievalCosineNative {
  cosineBatch?: (query: readonly number[], candidates: readonly (readonly number[])[]) => number[];
}

type CosineBatchFn = (
  query: readonly number[],
  candidates: readonly (readonly number[])[],
) => number[];

const retrievalBridge = () =>
  loadNative<RetrievalCosineNative>('retrieval', undefined as unknown as RetrievalCosineNative);

/**
 * Probe `cosineBatch` once (modelled on ingest's `probeCosineBatch`): an impl
 * without a callable cosineBatch, a throwing probe, or a probe result other
 * than exactly `[1]` for `([1,0], [[1,0]])` resolves to null → the JS loop
 * stays authoritative and unchanged.
 */
function probeCosineBatch(impl: RetrievalCosineNative | undefined): CosineBatchFn | null {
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

const DEFAULT_CONFIG: SemanticDedupConfig = {
  similarityThreshold: 0.92,
  embeddingDimensions: 1536,
  maxEmbeddings: 10_000,
};

interface SemanticEntry {
  key: string;
  embedding: number[];
  createdAt: number;
}

/**
 * Semantic deduplication engine.
 * Uses cosine similarity between embeddings to detect semantically
 * equivalent cache queries, even if the exact text differs.
 */
export class SemanticDedup {
  private config: SemanticDedupConfig;
  private entries: SemanticEntry[] = [];
  private keyIndex = new Map<string, number>(); // key → index in entries[]
  private _hits = 0;
  private _misses = 0;
  // Lazy per-instance native probe: undefined = not probed yet, function =
  // probed available, null = unavailable/disabled for this instance. Probed
  // lazily (not in the constructor) so constructing a SemanticDedup never
  // touches addon loading; after a malformed batch reply the latch flips to
  // null so every later scan goes straight to JS.
  private nativeCosineBatch: CosineBatchFn | null | undefined = undefined;

  constructor(
    private embedder: EmbeddingProvider,
    config?: Partial<SemanticDedupConfig>,
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Find a semantically similar cached key.
   * Returns the matching key + similarity score, or null.
   */
  async findSimilar(query: string): Promise<{ key: string; score: number } | null> {
    let queryEmbedding: number[];
    try {
      queryEmbedding = await this.embedder.embed(query);
    } catch {
      this._misses++;
      return null;
    }

    let bestMatch: { key: string; score: number } | null = null;

    // Scores are precomputed for every entry (one native batch call when the
    // addon is available) and then scanned in the exact same order as the old
    // per-entry loop. This scan has NO early exit: it always walks all
    // entries and keeps the highest score at/above threshold, with strict
    // `>` so the earliest entry wins ties — so precomputing the scores
    // cannot change which entry is selected.
    const scores = this.cosineScores(queryEmbedding, this.entries.map((e) => e.embedding));
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (!entry) continue;
      const score = scores[i] ?? 0;
      if (score >= this.config.similarityThreshold) {
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { key: entry.key, score };
        }
      }
    }

    if (bestMatch) {
      this._hits++;
    } else {
      this._misses++;
    }

    return bestMatch;
  }

  /**
   * Find all semantically similar cached keys above threshold.
   */
  async findAllSimilar(query: string, limit = 5): Promise<Array<{ key: string; score: number }>> {
    let queryEmbedding: number[];
    try {
      queryEmbedding = await this.embedder.embed(query);
    } catch {
      return [];
    }

    const results: Array<{ key: string; score: number }> = [];
    // Same batch precompute as findSimilar (see its comment): this loop also
    // never exits early — it collects every entry at/above threshold in
    // entries order, then sorts by score — so batching changes only how the
    // scores are computed, never the selection or its order.
    const scores = this.cosineScores(queryEmbedding, this.entries.map((e) => e.embedding));
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (!entry) continue;
      const score = scores[i] ?? 0;
      if (score >= this.config.similarityThreshold) {
        results.push({ key: entry.key, score });
      }
    }

    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Add an entry to the semantic index.
   */
  async add(key: string, precomputedEmbedding?: number[]): Promise<void> {
    // Remove old entry if exists
    if (this.keyIndex.has(key)) {
      this.remove(key);
    }

    // Evict oldest if at capacity
    while (this.entries.length >= this.config.maxEmbeddings) {
      this.entries.shift();
      this.rebuildIndex();
    }

    let embedding: number[];
    if (precomputedEmbedding) {
      embedding = precomputedEmbedding;
    } else {
      try {
        embedding = await this.embedder.embed(key);
      } catch {
        return; // Skip if embedding fails
      }
    }

    const idx = this.entries.length;
    this.entries.push({ key, embedding, createdAt: Date.now() });
    this.keyIndex.set(key, idx);
  }

  /**
   * Remove an entry from the semantic index.
   */
  remove(key: string): boolean {
    const idx = this.keyIndex.get(key);
    if (idx === undefined) return false;

    this.entries.splice(idx, 1);
    this.keyIndex.delete(key);
    this.rebuildIndex();
    return true;
  }

  /**
   * Clear all semantic entries.
   */
  clear(): void {
    this.entries = [];
    this.keyIndex.clear();
  }

  get size(): number {
    return this.entries.length;
  }

  get stats(): { hits: number; misses: number; size: number } {
    return { hits: this._hits, misses: this._misses, size: this.entries.length };
  }

  /**
   * Bulk load entries (e.g., from warm source). Embeds in bounded-parallel
   * batches instead of one-at-a-time — cache warming no longer serializes
   * every network round-trip.
   */
  async bulkAdd(items: Array<{ key: string; embedding?: number[] }>): Promise<void> {
    const CONCURRENCY = 8;
    for (let i = 0; i < items.length; i += CONCURRENCY) {
      const batch = items.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map((item) => this.add(item.key, item.embedding)));
    }
  }

  /**
   * Cosine of `query` against every candidate, index-aligned with the input.
   * Native batch (`retrieval.cosineBatch`) when probed available; the plain
   * JS loop otherwise — `cosineSimilarity` below stays the fallback AND the
   * semantic reference (length mismatch → 0, zero denominator → 0), matching
   * the addon's contract exactly. A malformed native reply (wrong length /
   * non-finite) disables the native leg for this instance and recomputes
   * with JS, so scores never change when the addon is absent or broken.
   */
  private cosineScores(query: number[], candidates: number[][]): number[] {
    const batch = this.getNativeCosineBatch();
    if (batch) {
      try {
        const scores = batch(query, candidates);
        const wellFormed =
          Array.isArray(scores) &&
          scores.length === candidates.length &&
          scores.every((s) => Number.isFinite(s));
        if (wellFormed) return scores;
      } catch {
        // fall through to JS
      }
      this.nativeCosineBatch = null;
    }
    return candidates.map((candidate) => this.cosineSimilarity(query, candidate));
  }

  /**
   * Lazily probe and cache the native batch fn for this instance (see ingest
   * `probeCosineBatch`): only a successful probe is cached as a function;
   * null (absent/throwing/malformed) falls back to JS and is re-probed on the
   * next scan, so a transient addon-load failure cannot disable the native
   * path for the instance's whole lifetime. The malformed-batch latch in
   * `cosineScores` is the only permanent disable.
   */
  private getNativeCosineBatch(): CosineBatchFn | null {
    if (this.nativeCosineBatch === undefined) {
      let probed: CosineBatchFn | null = null;
      try {
        probed = probeCosineBatch(retrievalBridge().impl);
      } catch {
        probed = null;
      }
      if (probed) {
        this.nativeCosineBatch = probed;
        return probed;
      }
      return null;
    }
    return this.nativeCosineBatch;
  }

  /**
   * Compute cosine similarity between two vectors, in [-1, 1]. JS fallback
   * and reference for the native batch contract: length mismatch and zero
   * denominator → 0. The per-element order below is load-bearing — it keeps
   * the sequential dot/norm sums identical to the pre-native loop.
   */
  cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      const ai = a[i] as number;
      const bi = b[i] as number;
      dot += ai * bi;
      normA += ai * ai;
      normB += bi * bi;
    }
    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    return denominator === 0 ? 0 : dot / denominator;
  }

  // --- Private ---

  private rebuildIndex(): void {
    this.keyIndex.clear();
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry) {
        this.keyIndex.set(entry.key, i);
      }
    }
  }
}
