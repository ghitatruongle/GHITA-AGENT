// ==============================================================================
// Ghita Agent — Parallel Decay Scoring (Phase 3 Rust NAPI)
// ==============================================================================
//
// Exponential decay scoring parallelised with rayon. Used by the memory
// freshness subsystem to compute recency scores for thousands of entries
// in a single batch call instead of one-by-one in JS.
//
// Formula: Score = 2 ^ (-age / halfLife)   clamped to [0, 1]
//
// Exports via NAPI:
//   - batchDecayScore(timestamps, halfLifeMs, now) -> number[]
//   - scoreEntries(entries, query, ...) -> ScoredEntry[]
//
// PARITY CONTRACT (score_entries / score_entries_slice)
// ----------------------------------------------------------------------------
// The pure core `score_entries_slice` mirrors `retrieveEnhanced`
// (packages/memory/src/freshness.ts) signal-for-signal, so the NAPI wrapper
// can replace the per-entry JS loop without changing results:
//
//   - recency   = 2^(-age/halfLifeMs) clamped [0, 1]; halfLife <= 0 -> 1.
//                 Half-life is resolved PER ENTRY by the TS caller
//                 (`ScoringEntry.half_life_ms`, falling back to the
//                 `half_life_ms` function argument when null), because
//                 `retrieveEnhanced` groups entries by namespace-resolved
//                 half-life. Passing a single global half-life is the
//                 single-namespace fast path.
//   - semantic  = raw cosine (cosine_f32) — NO max(0) clamp. JS keeps
//                 negative cosines (freshness.ts semantic signal; cosine
//                 helpers never clamp), so neither does this core.
//                 No query vector / no entry vector -> 0.0, matching the
//                 JS branches that leave semanticScore at 0.0. (The JS
//                 keyword-token semantic path is NOT reproduced here:
//                 `ScoringEntry.text_score` is an additive, optional
//                 input TS fills in that path; when it is `Some` and no
//                 vector cosine applies, it is used verbatim. When both a
//                 vector cosine and a text_score are present, the cosine
//                 wins, mirroring JS which only tokenises when no
//                 queryVector is supplied.)
//   - importance = `ScoringEntry.importance` used VERBATIM. The fallback
//                 chain (relevance -> metadata.importance ->
//                 metadata._importance -> 0.5) stays in TS, which now
//                 passes the resolved value in. No clamp, no default.
//   - frequency  = `ScoringEntry.frequency` used VERBATIM (the
//                 `min(1, accessCount/10)` mapping stays in TS; see
//                 `frequency_score` below for the JS-exact formula).
//   - total      = recencyWeight*recency + semanticWeight*semantic
//                 + importanceWeight*importance + frequencyWeight*frequency
//                 (caller-supplied weights; JS defaults 0.4/0.3/0.2/0.1).
//   - filter     = keep entries with total >= minScore (inclusive).
//   - sort       = score descending, ties broken by original index
//                 ascending — exactly JS Array#sort stability semantics.
//   - limit      = truncate to the first `limit` entries after sorting.
//
// `ScoringEntry.access_count` is a legacy field kept for API shape
// compatibility: the core no longer derives frequency from it (the old
// log2 formula diverged from JS). It is ignored by the parity core.
//
// JS: batchDecayScore(timestamps: number[], halfLifeMs: number, now: number) -> number[]
//     scoreEntries(entries: ScoringEntry[], queryVector: number[] | null,
//                  recencyWeight, semanticWeight, importanceWeight, frequencyWeight,
//                  halfLifeMs, now, minScore, limit) -> ScoredEntry[]
// ==============================================================================

use crate::cosine::{cosine_f32, to_f32};
use rayon::prelude::*;

// ---------------------------------------------------------------------------
// Core decay computation
// ---------------------------------------------------------------------------

/// Compute exponential decay score for a single timestamp.
///
/// JS: `calculateDecayScore` (freshness.ts) —
/// `halfLifeMs <= 0 -> 1`, age clamped at 0 (future timestamps score 1),
/// result clamped to [0, 1].
#[inline]
fn decay_score(timestamp: f64, half_life_ms: f64, now: f64) -> f64 {
    if half_life_ms <= 0.0 {
        return 1.0;
    }
    let age = (now - timestamp).max(0.0);
    let score = 2.0f64.powf(-age / half_life_ms);
    score.clamp(0.0, 1.0)
}

/// JS frequency signal, exposed for callers that still hold a raw access
/// count: `Math.min(1, accessCount / 10)` (freshness.ts frequency signal).
/// Negative counts are NOT clamped (JS `Math.min` has no lower bound), so
/// `frequency_score(-5) == -0.5` exactly as in JS. NaN propagates like
/// `Math.min(1, NaN)` — note Rust's `f64::min` would otherwise swallow it,
/// so it is guarded explicitly.
#[inline]
pub fn frequency_score(access_count: f64) -> f64 {
    let scaled = access_count / 10.0;
    if scaled.is_nan() {
        f64::NAN
    } else {
        scaled.min(1.0)
    }
}

// ---------------------------------------------------------------------------
// Pure scoring core (no NAPI types — unit-testable for parity checks)
// ---------------------------------------------------------------------------

/// Borrowed, NAPI-free view of one input entry. `id` is borrowed so tests
/// can build entries from string literals without allocation games.
pub struct ScoringInput<'a> {
    pub id: &'a str,
    pub timestamp: f64,
    pub vector: Option<&'a [f64]>,
    /// TS-resolved importance (`relevance -> metadata.importance ->
    /// metadata._importance -> 0.5`), used verbatim.
    pub importance: f64,
    /// TS-resolved frequency (`min(1, accessCount/10)`), used verbatim.
    pub frequency: f64,
    /// Optional TS-resolved keyword semantic score (JS token-overlap path).
    /// Used only when no vector cosine applies.
    pub text_score: Option<f64>,
    /// Per-entry half-life (namespace-resolved by TS). `None` falls back to
    /// the `half_life_ms` argument of the scoring call.
    pub half_life_ms: Option<f64>,
}

/// Scored output of the pure core. Carries the JS diagnostics a caller
/// needs to rebuild the original result object.
pub struct ScoredOut {
    pub index: u32,
    pub id: String,
    pub score: f64,
    pub recency_score: f64,
    pub semantic_score: f64,
}

/// Pure multi-signal scoring over a borrowed slice — the parity core behind
/// the `score_entries` NAPI export. Mirrors `retrieveEnhanced` per the
/// contract at the top of this file. Parallelised with rayon; ordering is
/// fully deterministic (descending score, ascending original index on ties)
/// regardless of thread scheduling.
pub fn score_entries_slice(
    entries: &[ScoringInput],
    query_vector_f32: Option<&[f32]>,
    recency_weight: f64,
    semantic_weight: f64,
    importance_weight: f64,
    frequency_weight: f64,
    half_life_ms: f64,
    now: f64,
    min_score: f64,
    limit: u32,
) -> Vec<ScoredOut> {
    let mut scored: Vec<ScoredOut> = entries
        .par_iter()
        .enumerate()
        .filter_map(|(i, entry)| {
            // A. Recency (per-entry half-life when TS resolved one).
            let half_life = entry.half_life_ms.unwrap_or(half_life_ms);
            let recency = decay_score(entry.timestamp, half_life, now);

            // B. Semantic — raw cosine, negatives KEPT (JS parity: no
            // clamp). Falls back to the TS-resolved text score, then 0.
            let semantic = match (query_vector_f32, entry.vector) {
                (Some(qv), Some(ev)) => {
                    let ef = to_f32(ev);
                    cosine_f32(qv, &ef)
                }
                _ => entry.text_score.unwrap_or(0.0),
            };

            // C/D. Importance + frequency arrive pre-resolved from TS and
            // are used verbatim — no fallback chain, no clamping, no
            // defaults inside this core.
            let score = recency_weight * recency
                + semantic_weight * semantic
                + importance_weight * entry.importance
                + frequency_weight * entry.frequency;

            if score >= min_score {
                Some(ScoredOut {
                    index: i as u32,
                    id: entry.id.to_string(),
                    score,
                    recency_score: recency,
                    semantic_score: semantic,
                })
            } else {
                None
            }
        })
        .collect();

    // Sort by (-score, index): JS Array#sort is stable, so equal scores
    // keep their original order. `sort_by` on score alone does NOT
    // guarantee that (and rayon collection order is scheduling-dependent),
    // so the original index is the explicit tie-break.
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.index.cmp(&b.index))
    });
    scored.truncate(limit as usize);
    scored
}

// ---------------------------------------------------------------------------
// NAPI exports
// ---------------------------------------------------------------------------

/// Batch decay score: compute recency scores for an array of timestamps.
/// Parallelised via rayon — ideal for 10K-100K entries.
///
/// JS: batchDecayScore(timestamps: number[], halfLifeMs: number, now: number) -> number[]
#[napi]
pub fn batch_decay_score(timestamps: Vec<f64>, half_life_ms: f64, now: f64) -> Vec<f64> {
    timestamps
        .par_iter()
        .map(|&ts| decay_score(ts, half_life_ms, now))
        .collect()
}

/// Multi-signal entry scoring: combines recency + cosine + importance +
/// frequency in a single parallel pass, mirroring `retrieveEnhanced`
/// signal-for-signal (see the parity contract at the top of this file).
/// Importance and frequency MUST arrive pre-resolved by the TS caller
/// (`importance`, `frequency` fields); this export never re-derives them.
///
/// JS: scoreEntries(entries: ScoringEntry[], queryVector: number[] | null,
///                 recencyWeight, semanticWeight, importanceWeight, frequencyWeight,
///                 halfLifeMs, now, minScore, limit) -> ScoredEntry[]
#[napi]
pub fn score_entries(
    entries: Vec<ScoringEntry>,
    query_vector: Option<Vec<f64>>,
    recency_weight: f64,
    semantic_weight: f64,
    importance_weight: f64,
    frequency_weight: f64,
    half_life_ms: f64,
    now: f64,
    min_score: f64,
    limit: u32,
) -> Vec<ScoredEntry> {
    let qf = query_vector.as_ref().map(|v| to_f32(v));

    let inputs: Vec<ScoringInput> = entries
        .iter()
        .map(|e| ScoringInput {
            id: &e.id,
            timestamp: e.timestamp,
            vector: e.vector.as_deref(),
            importance: e.importance,
            frequency: e.frequency,
            text_score: e.text_score,
            half_life_ms: e.half_life_ms,
        })
        .collect();

    score_entries_slice(
        &inputs,
        qf.as_deref(),
        recency_weight,
        semantic_weight,
        importance_weight,
        frequency_weight,
        half_life_ms,
        now,
        min_score,
        limit,
    )
    .into_iter()
    .map(|s| ScoredEntry {
        index: s.index,
        id: s.id,
        score: s.score,
        recency_score: s.recency_score,
        semantic_score: s.semantic_score,
    })
    .collect()
}

// ---------------------------------------------------------------------------
// NAPI data types
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct ScoringEntry {
    pub id: String,
    pub timestamp: f64,
    pub vector: Option<Vec<f64>>,
    /// TS-resolved importance signal (fallback chain already applied by
    /// the caller), used verbatim — no default/clamp in Rust.
    pub importance: f64,
    /// TS-resolved frequency signal `min(1, accessCount/10)`, used
    /// verbatim. (Legacy `access_count` below is ignored by the core.)
    pub frequency: f64,
    /// Optional TS-resolved keyword semantic score for the no-vector path.
    pub text_score: Option<f64>,
    /// Optional per-entry (namespace-resolved) half-life in ms; when
    /// absent the `halfLifeMs` argument of `scoreEntries` is used.
    pub half_life_ms: Option<f64>,
    /// Legacy raw access count, kept for API shape compatibility only.
    /// The parity core ignores it (frequency now arrives resolved); use
    /// `frequency_score()` JS-exactly if a raw count must be mapped.
    pub access_count: f64,
}

#[napi(object)]
pub struct ScoredEntry {
    pub index: u32,
    pub id: String,
    pub score: f64,
    pub recency_score: f64,
    pub semantic_score: f64,
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(id: &'a str, timestamp: f64) -> ScoringInput<'a> {
        ScoringInput {
            id,
            timestamp,
            vector: None,
            importance: 0.0,
            frequency: 0.0,
            text_score: None,
            half_life_ms: None,
        }
    }

    // --- Decay core (pre-existing tests, unchanged) ------------------------

    #[test]
    fn test_decay_fresh() {
        let now = 1_000_000.0;
        let half_life = 86_400_000.0; // 1 day
        let score = decay_score(now, half_life, now);
        assert!((score - 1.0).abs() < 1e-10, "fresh entry should have score ~1.0, got {score}");
    }

    #[test]
    fn test_decay_half_life() {
        let now = 1_000_000.0;
        let half_life = 86_400_000.0;
        let one_day_ago = now - half_life;
        let score = decay_score(one_day_ago, half_life, now);
        assert!((score - 0.5).abs() < 1e-10, "1 half-life old entry should have score ~0.5, got {score}");
    }

    #[test]
    fn test_decay_two_half_lives() {
        let now = 1_000_000.0;
        let half_life = 86_400_000.0;
        let two_days_ago = now - 2.0 * half_life;
        let score = decay_score(two_days_ago, half_life, now);
        assert!((score - 0.25).abs() < 1e-10, "2 half-lives old entry should have score ~0.25, got {score}");
    }

    #[test]
    fn test_decay_zero_half_life() {
        let score = decay_score(0.0, 0.0, 1000.0);
        assert_eq!(score, 1.0, "zero half-life should always return 1.0");
    }

    #[test]
    fn test_decay_future_timestamp() {
        let now = 1000.0;
        let score = decay_score(2000.0, 500.0, now);
        assert_eq!(score, 1.0, "future timestamp should clamp to 1.0");
    }

    #[test]
    fn test_batch_decay() {
        let now = 1_000_000.0;
        let half_life = 1_000.0;
        let timestamps = vec![now, now - 500.0, now - 1000.0, now - 2000.0];
        let scores = batch_decay_score(timestamps, half_life, now);
        assert_eq!(scores.len(), 4);
        assert!((scores[0] - 1.0).abs() < 1e-6);
        assert!(scores[0] > scores[1]);
        assert!(scores[1] > scores[2]);
        assert!(scores[2] > scores[3]);
    }

    #[test]
    fn test_batch_decay_large() {
        let now = 1_000_000_000.0;
        let half_life = 86_400_000.0;
        let timestamps: Vec<f64> = (0..10_000).map(|i| now - (i as f64) * 3_600_000.0).collect();
        let scores = batch_decay_score(timestamps, half_life, now);
        assert_eq!(scores.len(), 10_000);
        // Monotonically decreasing
        for i in 1..scores.len() {
            assert!(scores[i] <= scores[i - 1] + 1e-10);
        }
    }

    // --- Parity: frequency is linear min(1, a/10), negatives unclamped ----
    // JS (freshness.ts): Math.min(1.0, accessCount / 10)

    #[test]
    fn test_frequency_linear_js_parity() {
        assert_eq!(frequency_score(0.0), 0.0);
        assert_eq!(frequency_score(1.0), 0.1);
        assert_eq!(frequency_score(5.0), 0.5);
        assert_eq!(frequency_score(10.0), 1.0);
        assert_eq!(frequency_score(100.0), 1.0);
        // JS Math.min has no lower clamp: negative stays negative.
        assert_eq!(frequency_score(-5.0), -0.5);
        // JS Math.min(1, NaN) is NaN (Rust f64::min would swallow it).
        assert!(frequency_score(f64::NAN).is_nan());
    }

    #[test]
    fn test_frequency_field_used_verbatim() {
        // The core scores the TS-resolved `frequency` field as-is: a
        // resolved 0.1 and a resolved 1.0 differ by exactly the linear
        // JS mapping values (old Rust log2 formula would give ~0.25 /
        // ~0.86 for access counts 1 / 100 instead).
        let now = 1_000.0;
        let mk = |id: &'static str, freq: f64| {
            let mut e = input(id, now);
            e.frequency = freq;
            e
        };
        let entries = vec![mk("a1", frequency_score(1.0)), mk("a100", frequency_score(100.0))];
        let out = score_entries_slice(&entries, None, 0.0, 0.0, 0.0, 1.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out.len(), 2);
        let by_id = |id: &str| out.iter().find(|s| s.id == id).unwrap().score;
        assert!((by_id("a1") - 0.1).abs() < 1e-12, "got {}", by_id("a1"));
        assert!((by_id("a100") - 1.0).abs() < 1e-12, "got {}", by_id("a100"));
    }

    // --- Parity: negative cosine is NOT clamped to 0 -----------------------
    // JS keeps cosine in [-1, 1] verbatim (cosineSimilarityJS / native
    // batchCosineSimilarity never clamp); the old Rust .max(0.0) flipped
    // anti-correlated entries' semantic term from negative to zero.

    #[test]
    fn test_semantic_negative_cosine_not_clamped() {
        let now = 1_000.0;
        let opposite: Vec<f64> = vec![-1.0, 0.0];
        let mut e = input("opp", now);
        e.vector = Some(&opposite);
        let entries = vec![e];
        let q = [1.0f32, 0.0];
        let out = score_entries_slice(&entries, Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out.len(), 1);
        assert!((out[0].semantic_score - (-1.0)).abs() < 1e-12, "got {}", out[0].semantic_score);
        assert!((out[0].score - (-1.0)).abs() < 1e-12, "got {}", out[0].score);
    }

    #[test]
    fn test_semantic_missing_vector_or_query_is_zero() {
        let now = 1_000.0;
        let v: Vec<f64> = vec![1.0, 0.0];
        let orthogonal: Vec<f64> = vec![0.0, 1.0];

        // Entry without a vector: semantic 0 even with a query.
        let no_vec = input("no-vec", now);
        let q = [1.0f32, 0.0];
        let out = score_entries_slice(&[no_vec], Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out[0].semantic_score, 0.0);

        // Entry with a vector but no query: semantic 0 (cosine never runs).
        let mut has_vec = input("has-vec", now);
        has_vec.vector = Some(&v);
        let out = score_entries_slice(&[has_vec], None, 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out[0].semantic_score, 0.0);

        // Orthogonal vectors: cosine 0 (distinct from "no signal").
        let mut orth = input("orth", now);
        orth.vector = Some(&orthogonal);
        let out = score_entries_slice(&[orth], Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert!(out[0].semantic_score.abs() < 1e-12);
    }

    #[test]
    fn test_text_score_fallback_and_cosine_precedence() {
        let now = 1_000.0;
        let q = [1.0f32, 0.0];
        let unit: Vec<f64> = vec![1.0, 0.0];
        let orthogonal: Vec<f64> = vec![0.0, 1.0];

        // No vector: TS text score used verbatim (JS token-overlap path).
        let mut e = input("text", now);
        e.text_score = Some(0.75);
        let out = score_entries_slice(&[e], Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out[0].semantic_score, 0.75);

        // Vector present: cosine wins over text_score (JS only tokenises
        // when no queryVector is supplied).
        let mut e = input("vec", now);
        e.vector = Some(&unit);
        e.text_score = Some(0.75);
        let out = score_entries_slice(&[e], Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert!((out[0].semantic_score - 1.0).abs() < 1e-12, "got {}", out[0].semantic_score);

        // Orthogonal vector: cosine 0 wins — text_score must NOT leak in.
        let mut e = input("orth", now);
        e.vector = Some(&orthogonal);
        e.text_score = Some(0.75);
        let out = score_entries_slice(&[e], Some(&q), 0.0, 1.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert!(out[0].semantic_score.abs() < 1e-12, "got {}", out[0].semantic_score);
    }

    // --- Parity: importance is the TS-resolved value, verbatim ------------

    #[test]
    fn test_importance_resolved_value_used_verbatim() {
        // JS: either relevance / metadata.importance / metadata._importance
        // (already resolved by TS into `importance`) or the 0.5 default.
        // The core must apply the weight to exactly that number — no
        // re-resolution, no clamp (values >1 or negative pass through,
        // just as JS would compute them).
        let now = 1_000.0;
        let mut hi = input("hi", now);
        hi.importance = 0.5; // the JS default, resolved upstream
        let mut over = input("over", now);
        over.importance = 1.7; // out-of-range relevance passes through
        let out = score_entries_slice(&[hi, over], None, 0.0, 0.0, 0.2, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        let by_id = |id: &str| out.iter().find(|s| s.id == id).unwrap().score;
        assert!((by_id("hi") - 0.1).abs() < 1e-12, "got {}", by_id("hi"));
        assert!((by_id("over") - 0.34).abs() < 1e-12, "got {}", by_id("over"));
    }

    // --- Parity: aggregate = weighted sum of the four signals -------------

    #[test]
    fn test_aggregate_weighted_sum_parity() {
        // JS defaults: recency 0.4, semantic 0.3, importance 0.2,
        // frequency 0.1. Fresh entry (recency 1) with every signal = 1
        // must total exactly 1.0.
        let now = 1_000_000.0;
        let unit: Vec<f64> = vec![1.0, 0.0];
        let mut e = input("full", now);
        e.vector = Some(&unit);
        e.importance = 1.0;
        e.frequency = 1.0;
        let q = [1.0f32, 0.0];
        let out = score_entries_slice(&[e], Some(&q), 0.4, 0.3, 0.2, 0.1, 86_400_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out.len(), 1);
        assert!((out[0].score - 1.0).abs() < 1e-12, "got {}", out[0].score);
        assert!((out[0].recency_score - 1.0).abs() < 1e-12);
        assert!((out[0].semantic_score - 1.0).abs() < 1e-12);
    }

    // --- Parity: per-entry half-life (namespace groups in JS) -------------

    #[test]
    fn test_per_entry_half_life_overrides_global() {
        // JS groups timestamps by namespace-resolved half-life. An entry
        // carrying half_life_ms=1000 at exactly 1000ms old scores 0.5,
        // while the global half-life (huge) would score ~1.
        let now = 10_000.0;
        let mut e = input("ns", now - 1_000.0);
        e.half_life_ms = Some(1_000.0);
        let out = score_entries_slice(&[e], None, 1.0, 0.0, 0.0, 0.0, 86_400_000.0, now, f64::NEG_INFINITY, 10);
        assert!((out[0].recency_score - 0.5).abs() < 1e-12, "got {}", out[0].recency_score);

        // Without the override the global half-life applies (JS `??`
        // fallback to the default half-life).
        let e = input("global", now - 1_000.0);
        let out = score_entries_slice(&[e], None, 1.0, 0.0, 0.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert!((out[0].recency_score - 0.5).abs() < 1e-12, "got {}", out[0].recency_score);
    }

    // --- Parity: stable sort — ties keep original index order ------------
    // JS Array#sort is stable; freshness pushes results in input order.

    #[test]
    fn test_tie_break_by_original_index() {
        let now = 1_000.0;
        // All four entries have identical signals -> identical scores.
        // Output must be in original index order (0,1,2,3).
        let entries: Vec<ScoringInput> = ["a", "b", "c", "d"].iter().map(|id| input(*id, now)).collect();
        let out = score_entries_slice(&entries, None, 0.4, 0.3, 0.2, 0.1, 1_000.0, now, f64::NEG_INFINITY, 10);
        let indices: Vec<u32> = out.iter().map(|s| s.index).collect();
        assert_eq!(indices, vec![0, 1, 2, 3], "ties must keep input order");
    }

    #[test]
    fn test_tie_break_mixed_scores() {
        let now = 1_000.0;
        // Scores: idx0 low (old), idx1/idx2 tied (fresh), idx3 high
        // (fresh + importance). Expected order: 3, 1, 2, 0.
        let mut hi = input("hi", now);
        hi.importance = 1.0;
        let entries = vec![
            input("old", now - 10_000.0),
            input("t1", now),
            input("t2", now),
            hi,
        ];
        let out = score_entries_slice(&entries, None, 1.0, 0.0, 0.2, 0.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        let indices: Vec<u32> = out.iter().map(|s| s.index).collect();
        assert_eq!(indices, vec![3, 1, 2, 0], "desc score, ties by ascending index");
    }

    // --- Parity: minScore filter is inclusive (>=) ------------------------

    #[test]
    fn test_min_score_inclusive_boundary() {
        // JS: `if (compositeScore >= minScore)`. A score exactly at the
        // boundary is KEPT; just below is dropped.
        let now = 1_000.0;
        let mut at = input("at", now);
        at.importance = 0.5; // 0.2 * 0.5 = 0.1 exactly == minScore
        let mut below = input("below", now);
        below.importance = 0.49; // 0.098 < 0.1
        let out = score_entries_slice(&[at, below], None, 0.0, 0.0, 0.2, 0.0, 1_000.0, now, 0.1, 10);
        assert_eq!(out.len(), 1, "boundary score must be kept");
        assert_eq!(out[0].id, "at");
    }

    // --- Parity: limit truncates AFTER sorting ----------------------------

    #[test]
    fn test_limit_truncates_after_sort() {
        let now = 1_000.0;
        // Descending input scores so the best entries are NOT first.
        let mk = |id: &'static str, imp: f64| {
            let mut e = input(id, now);
            e.importance = imp;
            e
        };
        let entries = vec![mk("low", 0.1), mk("mid", 0.5), mk("high", 1.0)];
        let out = score_entries_slice(&entries, None, 0.0, 0.0, 1.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 2);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "high");
        assert_eq!(out[1].id, "mid");

        // limit = 0 -> empty (JS slice(0, 0)).
        let out = score_entries_slice(&entries, None, 0.0, 0.0, 1.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 0);
        assert!(out.is_empty());

        // limit beyond the result count -> everything kept.
        let out = score_entries_slice(&entries, None, 0.0, 0.0, 1.0, 0.0, 1_000.0, now, f64::NEG_INFINITY, 100);
        assert_eq!(out.len(), 3);
    }

    #[test]
    fn test_empty_input() {
        let out = score_entries_slice(&[], None, 0.4, 0.3, 0.2, 0.1, 1_000.0, 0.0, 0.05, 5);
        assert!(out.is_empty());
    }

    // --- NAPI wrapper: retains index/id and legacy access_count is ignored -

    #[test]
    fn test_score_entries_wrapper_ignores_access_count() {
        // access_count=100 with frequency=0 must score 0 from frequency:
        // the core trusts the resolved field, never the raw count.
        let now = 1_000.0;
        let entries = vec![ScoringEntry {
            id: "legacy".to_string(),
            timestamp: now,
            vector: None,
            importance: 1.0,
            frequency: 0.0,
            text_score: None,
            half_life_ms: None,
            access_count: 100.0,
        }];
        let out = score_entries(entries, None, 0.0, 0.0, 0.0, 1.0, 1_000.0, now, f64::NEG_INFINITY, 10);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].index, 0);
        assert_eq!(out[0].id, "legacy");
        assert_eq!(out[0].score, 0.0);
    }
}
