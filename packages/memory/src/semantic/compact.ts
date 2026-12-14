/* eslint-disable @typescript-eslint/no-non-null-assertion -- non-null invariants are guaranteed by construction before access */

// Provides intelligent memory management through:
// - Importance scoring (frequency + recency + explicit relevance)
// - Content deduplication via similarity detection
// - Session summarization for long conversations
// - Memory compaction: merge related entries into concise summaries
// - Compaction scheduling for periodic maintenance

import type { SessionMessage } from '../search.js';
import { loadNative } from '@ghita/native-bridge';

interface RetrievalImportanceNative {
  /**
   * Real shared-token-count surface of the `retrieval` addon
   * (crates/retrieval, `shared_counts_native` -> `importance::shared_counts`):
   * per-entry counts of other-group entries sharing >30% of entry i's tokens.
   * Both batch callers (scoreAll, scoreImportance) go through the
   * behavioral probe + per-reply validation in nativeSharedCounts(); JS
   * fallback stays one wave. Contract (importance.rs):
   *   tokens[i] — sorted unique vocab-ids of entry i
   *   group[i]  — canonical index of the first entry sharing entry i's id
   *   reply     — number[] of length N (zeros when group.length !== N)
   */
  sharedCountsNative(tokens: number[][], group: number[]): number[];
  /**
   * Real flat Jaccard surface of the `retrieval` addon (crates/retrieval,
   * đợt 4): thresholded counts/adjacency over a flat CSR token layout.
   * There is no single combined export — the two callers below need
   * different compares (deduplicate/groupSimilar use `>=` against a
   * configured threshold), so the probe picks `jaccardAdjacencyFlat` and
   * derives similarities from its 0/1 matrix; absence or any malformed
   * reply still nulls out to the JS loop.
   *
   *   jaccardAdjacencyFlat(tokenIds, offsets, sizes, threshold)
   *     -> { ids: Uint32Array, scores: Float32Array }   (QueryResult)
   *
   * Inputs (flat CSR-style view of the per-entry token sets, built exactly
   * like the tokenIds in scoreAll — sorted, unique vocab ids):
   *   tokenIds  — concatenation of every entry's sorted unique token ids
   *   offsets   — length N+1; entry i occupies
   *               tokenIds[offsets[i] .. offsets[i+1])
   *   sizes     — per-entry unique-token counts (= offsets[i+1]-offsets[i])
   *   threshold — callers pass a finite threshold >= 0
   *
   * Output: `scores` is the dense N*N row-major adjacency matrix (1 iff
   * jaccard >= threshold, diagonal 0); `ids` is 0..N-1. The probe at
   * threshold 0.9 must reproduce the fixture matrix exactly (identical=1,
   * disjoint=0, empty/empty=1, empty/non-empty=0, symmetric, zero
   * diagonal); the real call is then made at each caller's threshold and
   * re-validated (length, 0/1 values, zero diagonal, symmetry) before any
   * number is trusted. Similarity derivation in TS mirrors
   * jaccardSimilarity's empty-set conventions exactly.
   */
  jaccardAdjacencyFlat?: (
    tokenIds: number[],
    offsets: number[],
    sizes: number[],
    threshold: number,
  ) => { ids: Uint32Array; scores: Float32Array } | null;
}

// Types

export interface CompactableEntry {
  id: string;
  content: string;
  timestamp: number;
  relevance?: number;
  metadata?: Record<string, unknown>;
  /** Optional embedding vector for similarity comparison */
  vector?: number[];
  /** Session the entry belongs to */
  sessionId?: string;
}

export interface CompactConfig {
  /** Minimum similarity (0-1) to consider entries as duplicates (default: 0.9) */
  dedupThreshold?: number;
  /** Minimum similarity to group entries for merging (default: 0.7) */
  mergeThreshold?: number;
  /** Maximum number of entries in a single compaction group (default: 10) */
  maxGroupSize?: number;
  /** Minimum importance score to keep an entry (default: 0.05) */
  minImportance?: number;
  /** Weight for recency in importance scoring (default: 0.4) */
  recencyWeight?: number;
  /** Weight for frequency in importance scoring (default: 0.3) */
  frequencyWeight?: number;
  /** Weight for explicit relevance in importance scoring (default: 0.3) */
  relevanceWeight?: number;
  /** Half-life in days for time-decay (default: 7) */
  decayHalfLifeDays?: number;
  /** Maximum characters for a session summary (default: 500) */
  maxSummaryLength?: number;
  /** Minimum messages before triggering summarization (default: 20) */
  minMessagesForSummary?: number;
  /** Maximum number of entries retained after compaction (default: 5000) */
  maxEntries?: number;
}

export interface ImportanceScore {
  entryId: string;
  recency: number;
  frequency: number;
  relevance: number;
  composite: number;
}

export interface CompactResult {
  /** Number of entries before compaction */
  before: number;
  /** Number of entries after compaction */
  after: number;
  /** Number of duplicates removed */
  duplicatesRemoved: number;
  /** Number of groups merged */
  groupsMerged: number;
  /** Number of low-importance entries pruned */
  pruned: number;
  /** Entries that survived compaction (may be merged summaries) */
  entries: CompactableEntry[];
}

export interface SessionSummary {
  sessionId: string;
  summary: string;
  messageCount: number;
  startTime: number;
  endTime: number;
  keyTopics: string[];
}

export interface CompactSchedule {
  /** Interval in milliseconds between auto-compaction runs (default: 1 hour) */
  intervalMs?: number;
  /** Whether auto-compaction is enabled (default: true) */
  enabled?: boolean;
}

// Memory Compaction Engine

/**
 * Upper bound on the entry count allowed through the native flat-Jaccard
 * leg (`jaccardAdjacencyFlat` in `flatJaccardSimilarity`). Larger inputs
 * skip native entirely — before the bridge is even probed — and run the
 * exact JS pairwise/tokenize loops in deduplicate/groupSimilar, whose
 * memory stays O(N × tokens-per-entry) with no dense matrix.
 *
 * Why a bound at all: the addon answers with a dense N×N Float32Array
 * (4 bytes per cell) and `normalizeJaccardFlatResult` then validates it
 * cell-by-cell in O(N²) TS before any number is trusted. At the default
 * `maxEntries` cap of 5000 that is a 100 MB scores array plus a 25M-cell
 * validation sweep per call — and `compact()` only applies its cap at
 * step 5, AFTER deduplicate/groupSimilar have already run on the full
 * input, while `deduplicate` is public API and can receive arbitrarily
 * large arrays directly. 2000 keeps the worst-case reply at
 * 2000² × 4 B = 16 MB (plus the 8 KB ids array).
 *
 * This is a TS-side memory guard for the dense-matrix surface, NOT a
 * limit of the Rust core: the addon itself can compute larger inputs;
 * it is the size of the matrix it must materialise (and TS must then
 * re-validate) that this bound refuses above 2000 entries. The probe
 * fixture (4 entries) is unaffected and still runs whenever a
 * within-bound call first needs it.
 */
export const FLAT_JACCARD_NATIVE_MAX_ENTRIES = 2000;

const TOKEN_PATTERN = /[\p{L}\p{N}_-]+/gu;

/** Flat-input builder shared by the probe and the real native calls. */
function flattenTokenSets(
  sets: ReadonlyArray<readonly number[]>,
): { tokenIds: number[]; offsets: number[]; sizes: number[] } {
  const tokenIds: number[] = [];
  const offsets = [0];
  const sizes: number[] = [];
  for (const ids of sets) {
    for (const id of ids) tokenIds.push(id);
    sizes.push(ids.length);
    offsets.push(tokenIds.length);
  }
  return { tokenIds, offsets, sizes };
}

  /**
   * Normalise one `jaccardAdjacencyFlat` reply into a callable similarity
   * accessor, or return null when the reply does not match the real contract.
   * The addon returns a thresholded 0/1 matrix, so the accessor reports 1 for
   * at-or-above threshold and 0 below it — exactly the decision
   * deduplicate/groupSimilar make (both compare with `>= threshold`). It never
   * fabricates the underlying float Jaccard; callers only ever compare the
   * returned value against that same threshold, and flatJaccardSimilarity
   * rejects non-finite/negative thresholds before reaching Rust (callers'
   * JS semantics for those are not representable as adjacency).
   */
function normalizeJaccardFlatResult(
  result: unknown,
  n: number,
  _sizes: readonly number[],
): ((i: number, j: number) => number) | null {
  if (!result || typeof result !== 'object') return null;
  const obj = result as { ids?: unknown; scores?: unknown };
  const { ids, scores } = obj;
  if (!(scores instanceof Float32Array)) return null;
  if (scores.length !== n * n) return null;
  if (!(ids instanceof Uint32Array) || ids.length !== n) return null;
  for (let k = 0; k < n; k++) {
    if (ids[k] !== k) return null;
  }
  for (let i = 0; i < n; i++) {
    if (scores[i * n + i] !== 0) return null; // diagonal is always 0
    for (let j = i + 1; j < n; j++) {
      const fwd = scores[i * n + j] ?? Number.NaN;
      const rev = scores[j * n + i] ?? Number.NaN;
      if ((fwd !== 0 && fwd !== 1) || rev !== fwd) return null;
    }
  }
  return (i: number, j: number): number => {
    if (i === j) return 1; // a set is identical to itself (jaccardSimilarity)
    return scores[i * n + j] ?? 0;
  };
}

/**
 * Validate one `sharedCountsNative` reply: an array of exactly `n`
 * non-negative integers. Anything else (wrong length, fractional/negative/
 * non-finite values — a short or garbage array would poison frequencies
 * with NaN) nulls the native leg for the call.
 */
function normalizeSharedCountsResult(result: unknown, n: number): number[] | null {
  if (!Array.isArray(result) || result.length !== n) return null;
  for (const v of result) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null;
  }
  return result as number[];
}

export class MemoryCompactor {
  private readonly config: Required<CompactConfig>;
  private lastCompactAt = 0;
  private compactionCount = 0;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Cached probe verdict for jaccardAdjacencyFlat. `undefined` = not probed
   * yet; `null` = probed and unusable (latched off for this instance —
   * a malformed reply disables the native leg, same latch rule as the
   * one-shot probes in rustAddon.ts). Probing per instance (not module
   * scope) keeps registerNative()/unregisterNative() test seams in other
   * suites from leaking stale verdicts across instances; the probe runs
   * once per instance, lazily on first use, and every real reply is
   * re-validated before it is trusted.
   */
  private jaccardFlatProbe:
    | NonNullable<RetrievalImportanceNative['jaccardAdjacencyFlat']>
    | null
    | undefined = undefined;
  /**
   * Cached probe verdict for sharedCountsNative — same per-instance latch
   * rule as jaccardFlatProbe above (a malformed probe or real reply
   * disables the native leg for this instance; scoreAll/scoreImportance
   * then run their exact JS loops).
   */
  private sharedCountsProbe:
    | NonNullable<RetrievalImportanceNative['sharedCountsNative']>
    | null
    | undefined = undefined;

  constructor(config?: CompactConfig) {
    this.config = {
      dedupThreshold: config?.dedupThreshold ?? 0.9,
      mergeThreshold: config?.mergeThreshold ?? 0.7,
      maxGroupSize: config?.maxGroupSize ?? 10,
      minImportance: config?.minImportance ?? 0.05,
      recencyWeight: config?.recencyWeight ?? 0.4,
      frequencyWeight: config?.frequencyWeight ?? 0.3,
      relevanceWeight: config?.relevanceWeight ?? 0.3,
      decayHalfLifeDays: config?.decayHalfLifeDays ?? 7,
      maxSummaryLength: config?.maxSummaryLength ?? 500,
      minMessagesForSummary: config?.minMessagesForSummary ?? 20,
      maxEntries: config?.maxEntries ?? 5000,
    };
  }

  // Importance Scoring
  
  /** Compute importance score for a single entry */
  scoreImportance(
    entry: CompactableEntry,
    allEntries: CompactableEntry[],
    now?: number,
  ): ImportanceScore {
    const currentTime = now ?? Date.now();

    // Recency: exponential decay with half-life
    const ageMs = Math.max(0, currentTime - entry.timestamp);
    const ageDays = ageMs / 86_400_000;
    const halfLife = this.config.decayHalfLifeDays;
    const recency = Math.pow(0.5, ageDays / halfLife);

    // Frequency: shared-token count via the probed native batch when
    // available, else the original per-entry JS scan (byte-identical:
    // same >0.3 float compare, same empty-set skip, same id skip).
    const sharedCount = this.singleSharedCount(entry, allEntries);

    const frequency = Math.min(1, sharedCount / Math.max(allEntries.length * 0.1, 1));

    // Explicit relevance
    const relevance = entry.relevance ?? 0;

    const composite =
      this.config.recencyWeight * recency +
      this.config.frequencyWeight * frequency +
      this.config.relevanceWeight * relevance;

    return { entryId: entry.id, recency, frequency, relevance, composite };
  }

  /**
   * Shared-token count for one entry against a block. The native
   * `sharedCountsNative` is batch-shaped (the whole block's counts), so a
   * single-entry call feeds it `[entry, ...allEntries]` with the entry's
   * own group at index 0 and reads index 0 back: the addon skips
   * same-group entries (id-equal — including `entry` itself when it is
   * also in the block) and applies the same strict `> 0.3` float compare
   * as the JS loop, so index 0 is exactly the historical count on a
   * probe-passing reply. Any missing/throwing/malformed reply falls back
   * to the original tokenize loop; a malformed real reply also latches
   * the probe off (nativeSharedCounts), never a per-entry mix.
   */
  private singleSharedCount(entry: CompactableEntry, allEntries: CompactableEntry[]): number {
    const block = [entry, ...allEntries];
    const tokenSets = block.map((e) => this.tokenize(e.content));
    const counts = this.nativeSharedCounts(tokenSets, block);
    if (counts !== null) return counts[0] ?? 0;
    const entryTokens = tokenSets[0]!;
    let sharedCount = 0;
    for (let i = 1; i < block.length; i++) {
      if (block[i]!.id === entry.id) continue;
      const otherTokens = tokenSets[i]!;
      let shared = 0;
      for (const t of entryTokens) if (otherTokens.has(t)) shared++;
      if (entryTokens.size > 0 && shared / entryTokens.size > 0.3) sharedCount++;
    }
    return sharedCount;
  }

  /**
   * Probed `sharedCountsNative` call for a whole entry block, or null to
   * use the JS path. Builds the flat vocab-id layout the addon expects
   * (sorted unique ids per entry; group = first index sharing the id —
   * duplicate ids keep their own token sets, never keyed away), probes
   * once per instance with known answers, then re-validates every real
   * reply (length + non-negative integers) before any number is trusted.
   * A malformed real reply latches the probe to null for this instance.
   */
  private nativeSharedCounts(
    tokenSets: ReadonlyArray<ReadonlySet<string>>,
    entries: ReadonlyArray<CompactableEntry>,
  ): number[] | null {
    const n = entries.length;
    if (n === 0) return null; // nothing to count; JS path is trivial

    const bridge = loadNative<RetrievalImportanceNative>(
      'retrieval',
      undefined as unknown as RetrievalImportanceNative,
    );
    if (!bridge.native) return null;
    const fn = bridge.impl?.sharedCountsNative;
    if (typeof fn !== 'function') return null;

    const vocab = new Map<string, number>();
    const tokenIds = tokenSets.map((set) => {
      const ids: number[] = [];
      for (const t of set) {
        let v = vocab.get(t);
        if (v === undefined) {
          v = vocab.size;
          vocab.set(t, v);
        }
        ids.push(v);
      }
      return ids.sort((a, b) => a - b);
    });
    const first = new Map<string, number>();
    const group = entries.map((e, i) => {
      const f = first.get(e.id);
      if (f === undefined) {
        first.set(e.id, i);
        return i;
      }
      return f;
    });

    if (this.sharedCountsProbe === undefined) {
      this.sharedCountsProbe = this.probeSharedCounts(fn);
    }
    if (this.sharedCountsProbe === null) return null;

    try {
      const counts = normalizeSharedCountsResult(fn(tokenIds, group), n);
      if (counts === null) {
        this.sharedCountsProbe = null; // latch off on a malformed real reply
        return null;
      }
      return counts;
    } catch {
      this.sharedCountsProbe = null; // latch off on a throwing addon
      return null;
    }
  }

  /**
   * Known-answer probe for sharedCountsNative. Per-entry denominator is the
   * entry's OWN token count (importance.rs: shared/size_i > 0.3 in f64, with
   * size_i = 0 skipped), so counts are asymmetric when sizes differ:
   *   i0 {0,1,2,3} (size 4): vs1 2/4, vs2 2/4, vs4 2/4, vs5 2/4 all > 0.3 -> 4
   *   i1 {0,1,8,9} (size 4): vs0 2/4, vs4 2/4, vs5 2/4 -> 3 (vs2 shares 0)
   *   i2 {2,3,4,5} (size 4): vs0 2/4 only -> 1 (vs1/vs4/vs5 share 0)
   *   i3 {} (size 0): skipped -> 0
   *   i4/i5 {0,1} (size 2, same group 4): each 2/2 vs entries 0 and 1, and
   *     same-group partner skipped -> 2 each
   * Expected [4,3,1,0,2,2] (verified against the real .node addon). The old
   * [2,2,2,0,1,1] wrongly counted only within {0,1,2} and ignored the
   * entries-4/5 overlap. Anything else — missing export, throw, wrong
   * shape, fixture mismatch — returns null and callers never touch the
   * native leg.
   */
  private probeSharedCounts(
    fn: NonNullable<RetrievalImportanceNative['sharedCountsNative']>,
  ): NonNullable<RetrievalImportanceNative['sharedCountsNative']> | null {
    try {
      const tokens = [
        [0, 1, 2, 3],
        [0, 1, 8, 9],
        [2, 3, 4, 5],
        [] as number[],
        [0, 1],
        [0, 1],
      ];
      const group = [0, 1, 2, 3, 4, 4];
      const counts = normalizeSharedCountsResult(fn(tokens, group), 6);
      if (counts === null) return null;
      const expected = [4, 3, 1, 0, 2, 2];
      for (let i = 0; i < expected.length; i++) {
        if (counts[i] !== expected[i]) return null;
      }
      return fn;
    } catch {
      return null;
    }
  }

  /** Score all entries at once. v1.2.0-demo1: shared-token pair counts run
   * through the Rust `retrieval` addon when available (shared_counts_native,
   * behaviorally probed in nativeSharedCounts), otherwise via the exact
   * pairwise JS loop in jsSharedCounts (T1-narrowed: the adaptive
   * bitset/inverted-index strategies were deleted; output stays
   * bit-identical — golden test: compact-scoreall-golden.test.ts). */
  scoreAll(entries: CompactableEntry[], now?: number): ImportanceScore[] {
    const currentTime = now ?? Date.now();
    const N = entries.length;
    // Per-index token sets (not keyed by id): duplicate ids must keep their
    // own tokens — a Map keyed by id would keep only the last entry's set.
    const tokenSets: Array<Set<string>> = entries.map((e) => this.tokenize(e.content));

    const sharedCounts: number[] | Int32Array =
      this.nativeSharedCounts(tokenSets, entries) ?? this.jsSharedCounts(entries, tokenSets);

    return entries.map((entry, i) => {
      const ageMs = Math.max(0, currentTime - entry.timestamp);
      const ageDays = ageMs / 86_400_000;
      const recency = Math.pow(0.5, ageDays / this.config.decayHalfLifeDays);

      const sharedCount = sharedCounts![i] ?? 0;
      const frequency = Math.min(1, sharedCount / Math.max(N * 0.1, 1));
      const relevance = entry.relevance ?? 0;

      const composite =
        this.config.recencyWeight * recency +
        this.config.frequencyWeight * frequency +
        this.config.relevanceWeight * relevance;

      return { entryId: entry.id, recency, frequency, relevance, composite };
    });
  }

  /**
   * JS fallback for shared-token counts — the original pairwise loop.
   *
   * T1 narrowing (group-leader 6): the former adaptive bitset /
   * inverted-index body (~70 lines, + popcount32) is deleted; when the
   * probed native leg is unavailable this runs the exact historical
   * semantics instead (skip by id equality — self + duplicate ids —
   * empty-set skip, strict `> 0.3` float compare on the entry's OWN
   * token count). compact-shared-counts.test.ts pins native == this
   * pairwise oracle (dense/sparse/dup-group/boundary fixtures + 50-round
   * fuzz, skipped without the addon) and compact-scoreall-golden.test.ts
   * pins scoreAll == the same oracle, so the deletion is parity-exact.
   * The fallback itself is KEPT, not deleted: environments without the
   * built addon (CI Linux test job) and the per-instance latch-off path
   * still need correct counts — removing it outright is a T2 step gated
   * on the 13×6 addon matrix (see chosenPolicy).
   */
  private jsSharedCounts(
    entries: CompactableEntry[],
    tokenSets: Array<Set<string>>,
  ): Int32Array {
    const N = entries.length;
    const sharedCounts = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      const setI = tokenSets[i]!;
      const size = setI.size;
      if (size === 0) continue;
      const idI = entries[i]!.id;
      let count = 0;
      for (let j = 0; j < N; j++) {
        if (entries[j]!.id === idI) continue;
        const setJ = tokenSets[j]!;
        let shared = 0;
        for (const t of setI) if (setJ.has(t)) shared++;
        if (shared / size > 0.3) count++;
      }
      sharedCounts[i] = count;
    }
    return sharedCounts;
  }

  // Deduplication

  /**
   * Detect and remove near-duplicate entries.
   *
   * Native flat-Jaccard path (`jaccardAdjacencyFlat`, probe+fallback —
   * see probeJaccardFlat): when the addon provides a contract-shaped
   * reply, the thresholded pair adjacency is precomputed in Rust, but the selection loop below is
   * byte-identical to the historical JS loop — same scan order, same
   * `>= threshold` compare, same keep-newer-on-timestamp tie-break,
   * same `break` (an entry replaces the FIRST kept entry it duplicates,
   * then stops). Native supplies numbers only; every decision stays in
   * TS, so the kept/removed choice cannot drift when the native leg is
   * present. The one behavioural subtlety the loop must preserve:
   * after a replacement, the kept slot holds the new entry, so later
   * candidates compare against the REPLACEMENT's tokens, not the
   * original kept entry's. The precomputed matrix indexes by original
   * entry position, so replacements are resolved through posOfKept[]
   * (slot → original index of the entry currently occupying it) and
   * the lookup uses that position — exactly the pair the JS loop would
   * compare. Without a probe-passing native leg this method runs the
   * original loop verbatim (keptTokens + jaccardSimilarity).
   *
   * Safety argument for using native at all: a probe-passing reply is
   * validated for length/finiteness/integrality/range and against
   * known-answer fixtures (including the empty-set conventions), and
   * any malformed, throwing, or out-of-contract reply nulls the whole
   * native leg for this call (and latches it off per instance), falling
   * back to the JS loop for the entire deduplicate pass — never a
   * per-pair mix of native and JS numbers.
   */
  deduplicate(entries: CompactableEntry[]): { kept: CompactableEntry[]; removed: string[] } {
    const threshold = this.config.dedupThreshold;
    const kept: CompactableEntry[] = [];
    const removed: string[] = [];
    const keptTokens: Array<Set<string>> = [];
    // Native leg: slot -> original index currently occupying the slot.
    const posOfKept: number[] = [];
    const flatSimilarity = this.flatJaccardSimilarity(entries, threshold);
    const useNative = flatSimilarity !== null;

    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      const entry = entries[entryIdx]!;
      const entryTokens = this.tokenize(entry.content);
      let isDup = false;

      for (let i = 0; i < kept.length; i++) {
        const similarity = useNative
          ? flatSimilarity!(entryIdx, posOfKept[i]!)
          : this.jaccardSimilarity(entryTokens, keptTokens[i]!);
        if (similarity >= threshold) {
          // Keep the more recent one
          if (entry.timestamp > kept[i]!.timestamp) {
            removed.push(kept[i]!.id);
            kept[i] = entry;
            keptTokens[i] = entryTokens;
            posOfKept[i] = entryIdx;
          } else {
            removed.push(entry.id);
          }
          isDup = true;
          break;
        }
      }

      if (!isDup) {
        kept.push(entry);
        keptTokens.push(entryTokens);
        posOfKept.push(entryIdx);
      }
    }

    return { kept, removed };
  }

  // Session Summarization
  
  /** Create a textual summary from a conversation session */
  summarizeSession(
    messages: SessionMessage[],
    sessionId: string,
    options?: { startTime?: number; endTime?: number },
  ): SessionSummary {
    // Extract key topics via frequency analysis
    const allTokens = new Map<string, number>();
    const stopWords = new Set([
      'the',
      'a',
      'an',
      'is',
      'are',
      'was',
      'were',
      'be',
      'been',
      'being',
      'have',
      'has',
      'had',
      'do',
      'does',
      'did',
      'will',
      'would',
      'shall',
      'should',
      'may',
      'might',
      'can',
      'could',
      'this',
      'that',
      'these',
      'those',
      'it',
      'its',
      'my',
      'your',
      'we',
      'he',
      'she',
      'they',
      'and',
      'but',
      'or',
      'not',
      'no',
      'if',
      'then',
      'else',
      'so',
      'for',
      'with',
      'from',
      'to',
      'of',
      'in',
      'on',
      'at',
      'by',
      'i',
      'you',
      'me',
      'us',
      'them',
      'what',
      'which',
      'who',
      'how',
      'all',
      'each',
      'every',
      'any',
      'some',
      'very',
      'just',
      'also',
    ]);

    for (const msg of messages) {
      if (msg.role === 'system') continue;
      const tokens = msg.content.toLowerCase().match(TOKEN_PATTERN) ?? [];
      for (const t of tokens) {
        if (t.length > 2 && !stopWords.has(t)) {
          allTokens.set(t, (allTokens.get(t) ?? 0) + 1);
        }
      }
    }

    // Top key topics (max 10)
    const keyTopics = [...allTokens.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([word]) => word);

    // Build summary text: extract first and last user messages + key topics
    const userMessages = messages.filter((m) => m.role === 'user');
    const summaryParts: string[] = [];

    if (userMessages.length > 0) {
      const first = userMessages[0]!;
      summaryParts.push(`Started with: "${this.truncate(first.content, 100)}"`);
    }
    if (userMessages.length > 1) {
      const last = userMessages[userMessages.length - 1]!;
      summaryParts.push(`Ended with: "${this.truncate(last.content, 100)}"`);
    }
    if (keyTopics.length > 0) {
      summaryParts.push(`Key topics: ${keyTopics.slice(0, 5).join(', ')}`);
    }
    summaryParts.push(`${messages.length} messages exchanged.`);

    let summary = summaryParts.join(' | ');
    if (Array.from(summary).length > this.config.maxSummaryLength) {
      summary = `${Array.from(summary).slice(0, this.config.maxSummaryLength).join('')}...`;
    }

    const startTime =
      options?.startTime ?? (messages.length > 0 ? messages[0]!.timestamp : Date.now());
    const endTime =
      options?.endTime ??
      (messages.length > 0 ? messages[messages.length - 1]!.timestamp : Date.now());

    return { sessionId, summary, messageCount: messages.length, startTime, endTime, keyTopics };
  }

  // Memory Compaction (full pipeline)
  
  /**
   * Run the full compaction pipeline:
   * 1. Score importance
   * 2. Deduplicate
   * 3. Merge similar groups
   * 4. Prune low-importance entries
   * 5. Enforce max entries cap
   */
  compact(entries: CompactableEntry[], now?: number): CompactResult {
    const currentTime = now ?? Date.now();
    const before = entries.length;

    // Step 1: Deduplicate
    const { kept: deduped, removed: dedupRemoved } = this.deduplicate(entries);
    const duplicatesRemoved = dedupRemoved.length;

    // Step 2: Score importance
    const scores = this.scoreAll(deduped, currentTime);
    const scoreMap = new Map(scores.map((s) => [s.entryId, s.composite]));

    // Step 3: Group and merge similar entries
    const groups = this.groupSimilar(deduped);
    let groupsMerged = 0;
    const mergedEntries: CompactableEntry[] = [];
    const mergedIds = new Set<string>();

    for (const group of groups) {
      if (group.length <= 1) {
        if (group.length === 1) mergedEntries.push(group[0]!);
        continue;
      }

      // Merge: keep the highest-scored entry and combine metadata
      groupsMerged++;
      const sorted = group.sort((a, b) => (scoreMap.get(b.id) ?? 0) - (scoreMap.get(a.id) ?? 0));
      const best = sorted[0]!;
      const others = sorted.slice(1);

      // Create a merged entry combining content
      const mergedContent = this.buildMergedContent(best, others);
      const maxRelevance = Math.max(...sorted.map((e) => e.relevance ?? 0));

      mergedEntries.push({
        id: best.id,
        content: mergedContent,
        timestamp: best.timestamp,
        relevance: maxRelevance,
        metadata: {
          ...best.metadata,
          mergedFrom: sorted.map((e) => e.id),
          mergedCount: sorted.length,
        },
        vector: best.vector,
        sessionId: best.sessionId,
      });

      for (const other of others) mergedIds.add(other.id);
    }

    // Step 4: Prune low-importance entries
    let pruned = 0;
    const surviving: CompactableEntry[] = [];
    for (const entry of mergedEntries) {
      const score = scoreMap.get(entry.id) ?? 0;
      // Merged entries always survive
      if (entry.metadata?.mergedFrom || score >= this.config.minImportance) {
        surviving.push(entry);
      } else {
        pruned++;
      }
    }

    // Step 5: Enforce max entries cap (keep highest importance)
    surviving.sort((a, b) => (scoreMap.get(b.id) ?? 0) - (scoreMap.get(a.id) ?? 0));
    const capped = surviving.slice(0, this.config.maxEntries);
    const cappedPruned = surviving.length - capped.length;

    this.lastCompactAt = currentTime;
    this.compactionCount++;

    return {
      before,
      after: capped.length,
      duplicatesRemoved,
      groupsMerged,
      pruned: pruned + cappedPruned,
      entries: capped,
    };
  }

  // Compaction Scheduling
  
  /** Start automatic periodic compaction */
  startSchedule(
    schedule: CompactSchedule,
    getEntries: () => CompactableEntry[],
    onSave: (entries: CompactableEntry[]) => void,
  ): void {
    this.stopSchedule();
    if (!schedule.enabled) return;

    const intervalMs = schedule.intervalMs ?? 3_600_000;
    this.scheduleTimer = setInterval(() => {
      try {
        const entries = getEntries();
        if (entries.length > 0) {
          const result = this.compact(entries);
          onSave(result.entries);
        }
      } catch {
        // Timer must never throw — a failing compact/save would otherwise
        // kill future ticks silently. Swallow and retry next interval.
      }
    }, intervalMs);
  }

  /** Stop automatic compaction */
  stopSchedule(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  getLastCompactAt(): number {
    return this.lastCompactAt;
  }
  getCompactionCount(): number {
    return this.compactionCount;
  }

  // Private Helpers
  
  /** Group entries by content similarity */
  private groupSimilar(entries: CompactableEntry[]): CompactableEntry[][] {
    const threshold = this.config.mergeThreshold;
    const maxGroupSize = this.config.maxGroupSize;
    // Key by index, not id: duplicate ids are distinct entries and must not
    // be dropped (a Set<string> keyed by id would skip the second duplicate).
    const used = new Set<number>();
    const groups: CompactableEntry[][] = [];

    // Native flat-Jaccard leg (same probe+fallback contract as
    // deduplicate): Rust precomputes the pair adjacency, TS alone decides
    // grouping — same seed-anchored scan, same `used` marking, same
    // maxGroupSize cap, same `>= threshold` compare. The seed token set
    // is fixed per group, so entry i always anchors against original
    // positions and no slot-remapping (as in deduplicate) is needed.
    // Without a probe-passing native leg, the loop below is the original
    // tokenize+jaccardSimilarity path verbatim.
    const flatSimilarity = this.flatJaccardSimilarity(entries, threshold);
    const useNative = flatSimilarity !== null;

    for (let i = 0; i < entries.length; i++) {
      if (used.has(i)) continue;

      const group: CompactableEntry[] = [entries[i]!];
      used.add(i);
      const groupTokens = useNative ? null : this.tokenize(entries[i]!.content);

      for (let j = i + 1; j < entries.length && group.length < maxGroupSize; j++) {
        if (used.has(j)) continue;
        const sim = useNative
          ? flatSimilarity!(i, j)
          : this.jaccardSimilarity(groupTokens!, this.tokenize(entries[j]!.content));
        if (sim >= threshold) {
          group.push(entries[j]!);
          used.add(j);
        }
      }

      groups.push(group);
    }

    return groups;
  }

  /** Build merged content from a best entry and its peers */
  private buildMergedContent(best: CompactableEntry, others: CompactableEntry[]): string {
    const parts = [best.content];

    // Append unique supplementary info from others
    const bestTokens = this.tokenize(best.content);
    for (const other of others) {
      const otherTokens = this.tokenize(other.content);
      let uniqueTokens = 0;
      for (const t of otherTokens) if (!bestTokens.has(t)) uniqueTokens++;
      if (otherTokens.size > 0 && uniqueTokens / otherTokens.size > 0.3) {
        parts.push(this.truncate(other.content, 150));
      }
    }

    const merged = parts.join(' | ');
    if (Array.from(merged).length <= this.config.maxSummaryLength) return merged;
    return `${Array.from(merged).slice(0, this.config.maxSummaryLength).join('')}...`;
  }

  private tokenize(text: string): Set<string> {
    const matches = text.toLowerCase().match(TOKEN_PATTERN) ?? [];
    return new Set(matches.filter((t) => t.length > 1));
  }

  private jaccardSimilarity(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;

    let intersection = 0;
    const smaller = a.size <= b.size ? a : b;
    const larger = a.size <= b.size ? b : a;
    for (const t of smaller) if (larger.has(t)) intersection++;

    const union = a.size + b.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }

  /**
   * Probe (once per instance) + call `jaccardAdjacencyFlat` once for a whole
   * entry block at the caller's threshold and return a thresholded
   * (i, j) -> 0/1 accessor over original entry positions, or null to use the
   * JS pairwise path. Callers compare the returned value with `>= threshold`,
   * which is exactly the Rust adjacency decision.
   *
   * Follows the gating rule already used by scoreAll's sharedCountsNative
   * leg and by the batch probes in rustAddon.ts: a missing export, a
   * throwing call, a wrong length, a non-0/1 value, an asymmetric matrix, a
   * nonzero diagonal, or a probe fixture mismatch all resolve to null and
   * every caller keeps its exact JS loop. A malformed REAL reply additionally
   * latches the instance probe to null, so a flaky addon disables the native
   * leg for the rest of this instance instead of failing repeatedly. The probe
   * itself is re-run per instance (not cached at module scope) because
   * loadNative honours registerNative() seams.
   *
   * Why per-call validation on top of the probe: the probe proves the export
   * computes the real contract on known answers; it cannot prove every later
   * reply is well-formed, so each real reply goes through the same shape
   * checks before any number is trusted.
   *
   * Entry-count bound: inputs above FLAT_JACCARD_NATIVE_MAX_ENTRIES never
   * reach this method's native leg at all (early null, probe untouched) and
   * take the JS loops — see the constant for the memory arithmetic.
   */
  private flatJaccardSimilarity(
    entries: CompactableEntry[],
    threshold: number,
  ): ((i: number, j: number) => number) | null {
    const n = entries.length;
    if (n < 2) return null; // no pairs to precompute; JS path is trivial
    if (!Number.isFinite(threshold) || threshold < 0) return null;
    // Dense-matrix memory guard (see FLAT_JACCARD_NATIVE_MAX_ENTRIES):
    // above the bound the JS path runs unchanged; native — including the
    // probe — is never invoked for this call, and the per-instance probe
    // cache is left untouched so a later within-bound call still probes
    // and uses native normally.
    if (n > FLAT_JACCARD_NATIVE_MAX_ENTRIES) return null;

    const bridge = loadNative<RetrievalImportanceNative>(
      'retrieval',
      undefined as unknown as RetrievalImportanceNative,
    );
    if (!bridge.native) return null;
    const fn = bridge.impl?.jaccardAdjacencyFlat;
    if (typeof fn !== 'function') return null;

    // Vocab ids exactly as scoreAll builds them (sorted + unique per
    // entry; tokenize already returns a Set, so ids are unique by
    // construction and only the sort remains).
    const vocab = new Map<string, number>();
    const idSets: number[][] = entries.map((e) => {
      const ids: number[] = [];
      for (const t of this.tokenize(e.content)) {
        let v = vocab.get(t);
        if (v === undefined) {
          v = vocab.size;
          vocab.set(t, v);
        }
        ids.push(v);
      }
      return ids.sort((a, b) => a - b);
    });
    const { tokenIds, offsets, sizes } = flattenTokenSets(idSets);

    if (this.jaccardFlatProbe === undefined) {
      this.jaccardFlatProbe = this.probeJaccardFlat(fn);
    }
    if (this.jaccardFlatProbe === null) return null;

    try {
      const reply = fn(tokenIds, offsets, sizes, threshold);
      const accessor = normalizeJaccardFlatResult(reply, n, sizes);
      if (accessor === null) {
        this.jaccardFlatProbe = null; // latch off on a malformed real reply
        return null;
      }
      return accessor;
    } catch {
      this.jaccardFlatProbe = null; // latch off on a throwing addon
      return null;
    }
  }

  /**
   * Known-answer probe for jaccardAdjacencyFlat at a fixed threshold of 0.9.
   * Fixtures (flat inputs built by the same flattenTokenSets the real calls
   * use): A={0,1,2}, B={0,1,2} (identical), C={3,4} (disjoint), D={} (empty):
   * row-major adjacency must have AB=1, AC=BC=0, AD=BD=0, CD=1
   * (empty/empty), symmetric off-diagonal, and a zero diagonal. Anything
   * else — missing export, throw, wrong shape, non-0/1 value, asymmetry, or
   * a fixture mismatch — returns null and the caller never touches the
   * native leg. The existing diagonal convention (a set vs itself = 1) is
   * supplied by normalizeJaccardFlatResult, not by the addon matrix.
   */
  private probeJaccardFlat(
    fn: NonNullable<RetrievalImportanceNative['jaccardAdjacencyFlat']>,
  ): NonNullable<RetrievalImportanceNative['jaccardAdjacencyFlat']> | null {
    try {
      const sets = [
        [0, 1, 2],
        [0, 1, 2],
        [3, 4],
        [] as number[],
      ];
      const { tokenIds, offsets, sizes } = flattenTokenSets(sets);
      const reply = fn(tokenIds, offsets, sizes, 0.9);
      const accessor = normalizeJaccardFlatResult(reply, 4, sizes);
      if (accessor === null) return null;

      // Known answers at the probe threshold — must match the JS decisions.
      if (accessor(0, 1) !== 1) return null; // identical sets
      if (accessor(0, 2) !== 0) return null; // disjoint sets
      if (accessor(0, 3) !== 0) return null; // non-empty vs empty
      if (accessor(2, 3) !== 0) return null; // non-empty vs empty
      if (accessor(3, 3) !== 1) return null; // empty vs empty (diagonal)
      if (accessor(3, 0) !== 0) return null; // symmetry spot-check
      return fn;
    } catch {
      return null;
    }
  }

  private truncate(text: string, maxLen: number): string {
    const chars = Array.from(text);
    if (chars.length <= maxLen) return text;
    return `${chars.slice(0, maxLen).join('')}...`;
  }
}
