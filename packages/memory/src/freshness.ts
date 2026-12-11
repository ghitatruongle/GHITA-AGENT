// Provides temporal memory decay tracking, timeline queries, namespace health,
// and multi-signal weighted retrieval logic.

import type { MemoryEntry, MemorySearchResult } from '@ghita/shared';
import {
  batchCosineScores,
  batchDecayScores,
  cosineSimilarityJS,
  type BatchCosineFn,
  type BatchDecayFn,
} from './semantic/rustAddon.js';

// Optional Rust NAPI bindings: probed + validated inside rustAddon.ts
// (batchCosineScores / batchDecayScores keep the exact JS loops below as
// fallback). The previous local probe required './rust/index.node' with a
// bare CJS `require`, which never resolves in this ESM package nor matches
// the addon location (rust-napi/index.node), so the native batch path in
// retrieveEnhanced was dead code. An injectable impl pair exists for
// equivalence tests; production callers pass nothing.

// Types

export interface NamespaceFreshness {
  namespace: string;
  count: number;
  averageFreshness: number;
  newestTimestamp: number;
  oldestTimestamp: number;
}

export interface FreshnessTrackerOptions {
  /** Default half-life in milliseconds (default: 30 days) */
  halfLifeMs?: number;
  /** Namespace-specific half-life overrides */
  namespaceHalfLifes?: Record<string, number>;
  /** Reference point for current time (default: Date.now()) */
  now?: number;
}

export interface TimelineOptions {
  /** Filter entries with freshness >= minFreshness */
  minFreshness?: number;
  /** Default half-life in milliseconds (default: 30 days) */
  halfLifeMs?: number;
  /** Namespace-specific half-life overrides */
  namespaceHalfLifes?: Record<string, number>;
  /** Date range bounds (min timestamp) */
  afterDate?: number;
  /** Date range bounds (max timestamp) */
  beforeDate?: number;
  /** Maximum number of elements to return */
  limit?: number;
  /** Sort order for timeline output (default: 'desc') */
  order?: 'asc' | 'desc';
  /** Reference point for current time (default: Date.now()) */
  now?: number;
}

export interface MultiSignalRetrievalOptions {
  /** Query string for text token overlapping */
  query?: string;
  /** Dense vector embedding representing the query */
  queryVector?: number[];
  /** Weight allocated to the recency (decay) score (default: 0.4) */
  recencyWeight?: number;
  /** Weight allocated to the semantic similarity score (default: 0.3) */
  semanticWeight?: number;
  /** Weight allocated to the importance score (default: 0.2) */
  importanceWeight?: number;
  /** Weight allocated to the access frequency score (default: 0.1) */
  frequencyWeight?: number;
  /** Default half-life in milliseconds for decay */
  halfLifeMs?: number;
  /** Namespace-specific half-life overrides for decay */
  namespaceHalfLifes?: Record<string, number>;
  /** Minimum aggregated score boundary (default: 0.05) */
  minScore?: number;
  /** Maximum number of search results to return */
  limit?: number;
  /** Reference point for current time (default: Date.now()) */
  now?: number;
}

// 1. Decay scoring (exponential)

/**
 * Calculates exponential decay score: Score = 2 ^ (-age / halfLife)
 * Clamps result between 0.0 and 1.0.
 */
export function calculateDecayScore(
  timestamp: number,
  halfLifeMs: number,
  now = Date.now(),
): number {
  if (halfLifeMs <= 0) {
    return 1.0;
  }
  const ageMs = Math.max(0, now - timestamp);
  const score = Math.pow(0.5, ageMs / halfLifeMs);
  return Math.min(1.0, Math.max(0.0, score));
}

// 2. Namespace overview + freshness

/**
 * Summarizes memory entries grouped by their namespace.
 * Namespace is extracted from metadata ('namespace') or type, falling back to 'default'.
 */
export function getNamespaceOverview(
  entries: MemoryEntry[],
  options?: FreshnessTrackerOptions,
): Record<string, NamespaceFreshness> {
  const now = options?.now ?? Date.now();
  const defaultHalfLife = options?.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000; // 30 days
  const namespaceHalfLifes = options?.namespaceHalfLifes ?? {};

  const groups: Record<string, MemoryEntry[]> = {};
  for (const entry of entries) {
    const ns = (entry.metadata?.namespace as string) || entry.type || 'default';
    if (!groups[ns]) {
      groups[ns] = [];
    }
    groups[ns].push(entry);
  }

  const overview: Record<string, NamespaceFreshness> = {};
  for (const [ns, nsEntries] of Object.entries(groups)) {
    const halfLife = namespaceHalfLifes[ns] ?? defaultHalfLife;
    let totalFreshness = 0;
    let newestTimestamp = -Infinity;
    let oldestTimestamp = Infinity;

    for (const entry of nsEntries) {
      const freshness = calculateDecayScore(entry.timestamp, halfLife, now);
      totalFreshness += freshness;
      if (entry.timestamp > newestTimestamp) newestTimestamp = entry.timestamp;
      if (entry.timestamp < oldestTimestamp) oldestTimestamp = entry.timestamp;
    }

    overview[ns] = {
      namespace: ns,
      count: nsEntries.length,
      averageFreshness: nsEntries.length > 0 ? totalFreshness / nsEntries.length : 0.0,
      newestTimestamp: newestTimestamp === -Infinity ? 0 : newestTimestamp,
      oldestTimestamp: oldestTimestamp === Infinity ? 0 : oldestTimestamp,
    };
  }

  return overview;
}

// 3. Timeline: time-ordered retrieval

/**
 * Returns filtered and chronologically ordered memory entries.
 */
export function getTimeline(entries: MemoryEntry[], options?: TimelineOptions): MemoryEntry[] {
  const now = options?.now ?? Date.now();
  const defaultHalfLife = options?.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000;
  const namespaceHalfLifes = options?.namespaceHalfLifes ?? {};
  const order = options?.order ?? 'desc';

  let filtered = entries.filter((entry) => {
    if (options?.afterDate !== undefined && entry.timestamp < options.afterDate) {
      return false;
    }
    if (options?.beforeDate !== undefined && entry.timestamp > options.beforeDate) {
      return false;
    }

    if (options?.minFreshness !== undefined) {
      const ns = (entry.metadata?.namespace as string) || entry.type || 'default';
      const halfLife = namespaceHalfLifes[ns] ?? defaultHalfLife;
      const freshness = calculateDecayScore(entry.timestamp, halfLife, now);
      if (freshness < options.minFreshness) {
        return false;
      }
    }

    return true;
  });

  filtered.sort((a, b) => {
    return order === 'desc' ? b.timestamp - a.timestamp : a.timestamp - b.timestamp;
  });

  if (options?.limit !== undefined) {
    filtered = filtered.slice(0, options.limit);
  }

  return filtered;
}

// 4. Multi-signal retrieval

/**
 * Scores and retrieves memory entries combining recency (decay), semantic similarity,
 * importance/relevance, and access frequency signals.
 */
export function retrieveEnhanced(
  entries: MemoryEntry[],
  options: MultiSignalRetrievalOptions,
  // Test seam only (see batchCosineScores); production callers omit it.
  nativeImpl?: { batchCosine?: BatchCosineFn | null; batchDecay?: BatchDecayFn | null },
): MemorySearchResult[] {
  const now = options.now ?? Date.now();
  const query = options.query ?? '';
  const queryVector = options.queryVector;

  const recencyWeight = options.recencyWeight ?? 0.4;
  const semanticWeight = options.semanticWeight ?? 0.3;
  const importanceWeight = options.importanceWeight ?? 0.2;
  const frequencyWeight = options.frequencyWeight ?? 0.1;
  const minScore = options.minScore ?? 0.05;
  const limit = options.limit ?? 5;
  const defaultHalfLife = options.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000;
  const namespaceHalfLifes = options.namespaceHalfLifes ?? {};

  const TOKEN_PATTERN = /[\p{L}\p{N}_-]+/gu;
  const tokenize = (val: string): Set<string> => {
    const matches = val.toLowerCase().match(TOKEN_PATTERN) ?? [];
    return new Set(matches.filter((t) => t.length > 1));
  };
  const queryTokens = tokenize(query);

  // --- Batch precompute: decay + cosine (native rayon when probed
  // available, exact JS formulas otherwise — see rustAddon.ts) ---

  // Decay: group entry positions by their (possibly overridden) half-life
  // and run one batch per group. Previously only the single-namespace case
  // used the batch and multi-namespace inputs fell back per entry.
  let decayScores: number[] | null = null;
  if (entries.length > 0) {
    const groups = new Map<number, { positions: number[]; timestamps: number[] }>();
    for (let ei = 0; ei < entries.length; ei++) {
      const entry = entries[ei];
      if (!entry) continue;
      const ns = (entry.metadata?.namespace as string) || entry.type || 'default';
      const halfLife = namespaceHalfLifes[ns] ?? defaultHalfLife;
      let g = groups.get(halfLife);
      if (!g) {
        g = { positions: [], timestamps: [] };
        groups.set(halfLife, g);
      }
      g.positions.push(ei);
      g.timestamps.push(entry.timestamp);
    }
    decayScores = new Array<number>(entries.length).fill(0);
    for (const [halfLife, g] of groups) {
      const scores = batchDecayScores(g.timestamps, halfLife, now, nativeImpl?.batchDecay);
      for (let k = 0; k < g.positions.length; k++) {
        const position = g.positions[k];
        if (position !== undefined) decayScores[position] = scores[k] ?? 0;
      }
    }
  }

  // Cosine: one batch over the entries that carry a vector; entries
  // without one keep semanticScore 0 exactly as the old per-entry path.
  // (Previously a single vector-less entry disabled the whole batch.)
  let cosineScores: number[] | null = null;
  if (queryVector && entries.length > 0) {
    const positions: number[] = [];
    const vectors: number[][] = [];
    for (let ei = 0; ei < entries.length; ei++) {
      const current = entries[ei];
      if (!current) continue;
      const vec =
        (current as unknown as { vector?: number[] }).vector || current.metadata?.vector;
      if (Array.isArray(vec)) {
        positions.push(ei);
        vectors.push(vec as number[]);
      }
    }
    if (vectors.length > 0) {
      const scores = batchCosineScores(queryVector, vectors, nativeImpl?.batchCosine);
      cosineScores = new Array<number>(entries.length).fill(0);
      for (let k = 0; k < positions.length; k++) {
        const position = positions[k];
        if (position !== undefined) cosineScores[position] = scores[k] ?? 0;
      }
    }
  }

  const results: MemorySearchResult[] = [];

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei];
    if (!entry) continue;

    // A. Recency/Freshness Signal
    let recencyScore: number;
    if (decayScores && decayScores[ei] !== undefined) {
      recencyScore = decayScores[ei] as number;
    } else {
      const ns = (entry.metadata?.namespace as string) || entry.type || 'default';
      const halfLife = namespaceHalfLifes[ns] ?? defaultHalfLife;
      recencyScore = calculateDecayScore(entry.timestamp, halfLife, now);
    }

    // B. Semantic Signal
    let semanticScore = 0.0;
    if (queryVector) {
      if (cosineScores && cosineScores[ei] !== undefined) {
        semanticScore = cosineScores[ei] as number;
      } else {
        const vector = (entry as unknown as { vector?: number[] }).vector || entry.metadata?.vector;
        if (Array.isArray(vector)) {
          semanticScore = cosineSimilarityJS(queryVector, vector);
        }
      }
    } else if (query) {
      const entryTokens = tokenize(entry.content);
      if (queryTokens.size > 0 && entryTokens.size > 0) {
        let intersection = 0;
        for (const t of queryTokens) {
          if (entryTokens.has(t)) {
            intersection++;
          }
        }
        semanticScore = intersection / queryTokens.size;
      }
    }

    // C. Importance Signal
    const importanceScore =
      typeof entry.relevance === 'number'
        ? entry.relevance
        : typeof entry.metadata?.importance === 'number'
          ? entry.metadata.importance
          : typeof entry.metadata?._importance === 'number'
            ? entry.metadata._importance
            : 0.5;

    // D. Frequency Signal
    const accessCount =
      typeof entry.metadata?.accessCount === 'number'
        ? entry.metadata.accessCount
        : typeof entry.metadata?._accessCount === 'number'
          ? entry.metadata._accessCount
          : 0;
    const frequencyScore = Math.min(1.0, accessCount / 10);

    // Aggregate score based on weights
    const compositeScore =
      recencyWeight * recencyScore +
      semanticWeight * semanticScore +
      importanceWeight * importanceScore +
      frequencyWeight * frequencyScore;

    if (compositeScore >= minScore) {
      results.push({
        entry: { ...entry },
        score: compositeScore,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}

// 5. MemoryFreshnessTracker Class

export class MemoryFreshnessTracker {
  constructor(
    private config?: {
      halfLifeMs?: number;
      namespaceHalfLifes?: Record<string, number>;
    },
  ) {}

  calculateDecayScore(timestamp: number, now?: number): number {
    const halfLife = this.config?.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000;
    return calculateDecayScore(timestamp, halfLife, now);
  }

  getNamespaceOverview(entries: MemoryEntry[], now?: number): Record<string, NamespaceFreshness> {
    return getNamespaceOverview(entries, {
      halfLifeMs: this.config?.halfLifeMs,
      namespaceHalfLifes: this.config?.namespaceHalfLifes,
      now,
    });
  }

  getTimeline(
    entries: MemoryEntry[],
    options?: Omit<TimelineOptions, 'halfLifeMs' | 'namespaceHalfLifes'>,
  ): MemoryEntry[] {
    return getTimeline(entries, {
      ...options,
      halfLifeMs: this.config?.halfLifeMs,
      namespaceHalfLifes: this.config?.namespaceHalfLifes,
    });
  }

  retrieveEnhanced(
    entries: MemoryEntry[],
    options: Omit<MultiSignalRetrievalOptions, 'halfLifeMs' | 'namespaceHalfLifes'>,
  ): MemorySearchResult[] {
    return retrieveEnhanced(entries, {
      ...options,
      halfLifeMs: this.config?.halfLifeMs,
      namespaceHalfLifes: this.config?.namespaceHalfLifes,
    });
  }
}
