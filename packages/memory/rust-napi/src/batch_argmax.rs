// ==============================================================================
// Ghita Agent — Batch Cosine Argmax (memory-napi extension)
// ==============================================================================
//
// One query vector against many candidates, reduced *inside* Rust to the
// best (index, score) pair — the block operation several memory callers
// need (`findSimilar` in embedding-dedup, knowledge semantic search,
// cross-session vector scoring, freshness retrieveEnhanced fallback path).
// The candidates never materialise as a JS `number[]` result array, and the
// single-candidate `cosineSimilarity` NAPI boundary is crossed once per
// block instead of once per candidate.
//
// Semantics deliberately mirror `cosineSimilarityJS` / `cosine_f32`
// (rustAddon.ts:143, cosine.rs:24):
//   - length = min(query.len(), candidate.len()); 0 → score 0
//   - zero-norm on either side → score 0
//   - match selection is strict `>` in candidate order, so the earliest
//     candidate wins ties (including the all-zero-scores case, where
//     index 0 with score 0 is returned)
// One intentional divergence, guarded on the JS side exactly like the
// ingest retrieval probe (packages/ingest/src/retrieval.ts): the f32
// accumulation in `cosine_f32` can differ from the f64 JS loop by ~1e-7
// relative, which may flip a *near-tie* (< ~1e-6 apart) argmax. JS callers
// that need bit-exact parity validate candidate count and finiteness and
// fall back to the JS loop on any malformed reply; near-tie flips remain
// possible only across the native/JS boundary, never within one path.
//
// Empty candidate list → index -1, score 0 (JS: `findSimilar` returns null;
// callers map -1 back to their existing empty-result behaviour).
//
// Exports via NAPI:
//   - batchCosineArgmax(query, candidates) -> { index, score }
// ==============================================================================

use crate::cosine::{cosine_f32, to_f32};
use rayon::prelude::*;

/// Reduction result for one query against a candidate block.
///
/// `index` is -1 when `candidates` was empty. Otherwise it is the
/// position of the candidate with the highest cosine score; the earliest
/// candidate wins ties (strict `>` scan in candidate order — the same
/// tie-break as the JS loops this replaces).
#[napi(object)]
pub struct BatchArgmaxResult {
    pub index: i64,
    pub score: f64,
}

/// Core reduction over already-converted f32 slices (unit-testable without
/// the NAPI boundary, mirroring `cosine_f32` / `decay_score`).
pub fn batch_cosine_argmax_core(query: &[f32], candidates: &[Vec<f32>]) -> (i64, f64) {
    if candidates.is_empty() {
        return (-1, 0.0);
    }
    // Parallel map to (index, score), then a sequential strict-> reduce so
    // tie-breaking is deterministic regardless of rayon scheduling.
    let scores: Vec<f64> = candidates
        .par_iter()
        .map(|c| cosine_f32(query, c))
        .collect();
    let mut best_idx: i64 = 0;
    let mut best_score = scores.first().copied().unwrap_or(0.0);
    for (i, &score) in scores.iter().enumerate().skip(1) {
        if score > best_score {
            best_score = score;
            best_idx = i as i64;
        }
    }
    (best_idx, best_score)
}

/// Batch cosine argmax: one query against many candidates.
///
/// JS: batchCosineArgmax(query: number[], candidates: number[][]) ->
///     { index: number, score: number }
#[napi]
pub fn batch_cosine_argmax(query: Vec<f64>, candidates: Vec<Vec<f64>>) -> BatchArgmaxResult {
    let qf = to_f32(&query);
    let prepared: Vec<Vec<f32>> = candidates.iter().map(|c| to_f32(c)).collect();
    let (index, score) = batch_cosine_argmax_core(&qf, &prepared);
    BatchArgmaxResult { index, score }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn v(xs: &[f32]) -> Vec<f32> {
        xs.to_vec()
    }

    #[test]
    fn empty_candidates_returns_minus_one() {
        let (idx, score) = batch_cosine_argmax_core(&v(&[1.0, 0.0]), &[]);
        assert_eq!(idx, -1);
        assert_eq!(score, 0.0);
    }

    #[test]
    fn single_candidate() {
        let (idx, score) = batch_cosine_argmax_core(&v(&[1.0, 0.0]), &[v(&[0.0, 1.0])]);
        assert_eq!(idx, 0);
        assert!(score.abs() < 1e-6, "orthogonal single candidate, got {score}");
    }

    #[test]
    fn picks_highest_cosine() {
        // query = x-axis; candidates score 0, 1, ~0.707 respectively.
        let q = v(&[1.0, 0.0]);
        let cands = vec![v(&[0.0, 1.0]), v(&[2.0, 0.0]), v(&[1.0, 1.0])];
        let (idx, score) = batch_cosine_argmax_core(&q, &cands);
        assert_eq!(idx, 1);
        assert!((score - 1.0).abs() < 1e-6, "got {score}");
    }

    #[test]
    fn earliest_candidate_wins_ties() {
        // Two identical-direction candidates tie at 1.0; JS strict-> keeps
        // the first. Guards the caller-visible tie-break contract.
        let q = v(&[1.0, 2.0]);
        let cands = vec![v(&[1.0, 2.0]), v(&[1.0, 2.0]), v(&[2.0, 4.0])];
        let (idx, score) = batch_cosine_argmax_core(&q, &cands);
        assert_eq!(idx, 0);
        assert!((score - 1.0).abs() < 1e-6, "got {score}");
    }

    #[test]
    fn all_zero_scores_returns_first() {
        // Zero-norm candidates all score 0 (cosine_f32 contract). The JS
        // loops seeded with bestScore = -1 also return the first entry.
        let q = v(&[1.0, 0.0]);
        let cands = vec![v(&[0.0, 0.0]), vec![], v(&[0.0, 0.0])];
        let (idx, score) = batch_cosine_argmax_core(&q, &cands);
        assert_eq!(idx, 0);
        assert_eq!(score, 0.0);
    }

    #[test]
    fn negative_scores_pick_least_negative() {
        let q = v(&[1.0, 0.0]);
        let cands = vec![v(&[-1.0, 0.0]), v(&[0.0, 1.0])]; // -1, 0
        let (idx, score) = batch_cosine_argmax_core(&q, &cands);
        assert_eq!(idx, 1);
        assert!(score.abs() < 1e-6, "got {score}");
    }

    #[test]
    fn unequal_lengths_use_min() {
        // Matches cosine_f32's min-length rule (and cosineSimilarityJS).
        let q = v(&[1.0, 0.0, 99.0]);
        let cands = vec![v(&[0.0, 1.0]), v(&[1.0])];
        let (idx, score) = batch_cosine_argmax_core(&q, &cands);
        assert_eq!(idx, 1);
        assert!((score - 1.0).abs() < 1e-6, "got {score}");
    }

    #[test]
    fn napi_wrapper_matches_core() {
        let r = batch_cosine_argmax(
            vec![1.0, 0.0],
            vec![vec![0.0, 1.0], vec![3.0, 0.0]],
        );
        assert_eq!(r.index, 1);
        assert!((r.score - 1.0).abs() < 1e-6, "got {}", r.score);
        let empty = batch_cosine_argmax(vec![1.0], vec![]);
        assert_eq!(empty.index, -1);
        assert_eq!(empty.score, 0.0);
    }
}
