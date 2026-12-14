//! ghita-retrieval — inverted-index BM25 + Vector + RRF Fusion core
//!
//! Combines:
//! 1. Inverted-index BM25 with O(1) DF lookups and precomputed chunk length normalization.
//! 2. Vector Cosine Similarity and fast top-K vector search.
//! 3. Reciprocal Rank Fusion (RRF k=60) for multi-source hybrid search.
//! 4. Unicode CJK/Vietnamese n-gram tokenization support.
//!
//! Std-only (HashMap + Vec) so `cargo test` runs offline; addon exposes napi.

pub mod importance;
pub mod incremental;
pub mod splitters;

// `#[napi]` sinh ra mã đăng ký hàm vào addon, mà phân tích dead-code của
// clippy không nhìn thấy — nên mọi hàm export trong đây đều bị báo "never
// used" dù chúng thật sự được gọi từ JS. Tắt cảnh báo cho cả module thay vì
// 7 dòng `#[allow]`, và ghi lý do để người sau không tưởng là code chết.
#[cfg(feature = "addon")]
#[allow(dead_code)]
mod napi;

use std::borrow::Cow;
use std::collections::HashMap;

/// A document chunk fed into the index.
#[derive(Debug, Clone)]
pub struct Chunk {
    pub id: u32,
    pub text: String,
}

struct Posting {
    chunk: u32,
    tf: u32,
}

struct TermEntry {
    df: u32,
    postings: Vec<Posting>,
}

pub struct BM25Index {
    index: HashMap<String, TermEntry>,
    lengths: Vec<usize>,
    avg_len: f64,
    n: usize,
    k1: f64,
    b: f64,
}

impl BM25Index {
    /// Build the inverted index in one pass over the corpus.
    ///
    /// Fused single-pass: tokenize each chunk once, count tf in a small
    /// per-chunk map keyed by token *slices* of the chunk text (zero token
    /// allocation), then push postings straight into the global index. The
    /// previous two-phase build materialised `Vec<HashMap<String, u32>>`
    /// for the whole corpus and then `clone()`d every token string a
    /// second time into the index — 10k chunk maps plus 2x string traffic.
    /// `from_token_counts` (used by the incremental path, which legitimately
    /// caches token counts) is unchanged.
    pub fn build(chunks: &[Chunk], k1: f64, b: f64) -> Self {
        let n = chunks.len();
        let lengths: Vec<usize> = chunks.iter().map(|c| c.text.len()).collect();
        let total: usize = lengths.iter().sum();
        let avg_len = total as f64 / n.max(1) as f64;

        let mut index: HashMap<String, TermEntry> = HashMap::new();
        for (ci, chunk) in chunks.iter().enumerate() {
            // Per-chunk tf over borrowed token slices: no String per token.
            // Count inline: `tokenize_refs` yields Cow<str> (owned only on the
            // lowercase-fold path), so keys cannot outlive the loop iteration.
            let mut seen: HashMap<&str, u32> = HashMap::new();
            let mut owned: Vec<(String, u32)> = Vec::new();
            for token in tokenize_refs(&chunk.text) {
                match token {
                    Cow::Borrowed(s) => *seen.entry(s).or_insert(0) += 1,
                    Cow::Owned(s) => match owned.iter_mut().find(|(t, _)| t == &s) {
                        Some((_, n)) => *n += 1,
                        None => owned.push((s, 1)),
                    },
                }
            }
            for (token, tf) in seen {
                let entry = index.entry(token.to_string()).or_insert(TermEntry {
                    df: 0,
                    postings: Vec::new(),
                });
                entry.df += 1;
                entry.postings.push(Posting {
                    chunk: ci as u32,
                    tf,
                });
            }
            for (token, tf) in owned {
                let entry = index.entry(token).or_insert(TermEntry {
                    df: 0,
                    postings: Vec::new(),
                });
                entry.df += 1;
                entry.postings.push(Posting {
                    chunk: ci as u32,
                    tf,
                });
            }
        }

        BM25Index {
            index,
            lengths,
            avg_len,
            n,
            k1,
            b,
        }
    }

    /// Dựng chỉ mục từ số đếm từ đã tính sẵn.
    ///
    /// Tách riêng khỏi `build` để `incremental.rs` tái dùng được kết quả
    /// tokenize của những file KHÔNG đổi. `build` luôn phải tokenize lại toàn
    /// bộ, nên gọi nó mỗi lần re-index là tốn công vô ích — đó chính là lý do
    /// "incremental" trước đây không tăng tốc được gì.
    pub fn from_token_counts(
        tokenized: &[HashMap<String, u32>],
        lengths: &[usize],
        k1: f64,
        b: f64,
    ) -> Self {
        // Hai slice phải cùng độ dài: lệch nhau thì build vẫn "thành công" nhưng
        // `query` sau đó panic index-out-of-bounds — xa gọi lỗi gấp mùa, và qua
        // napi là đau cả process Node. Chặn ở đây với thông báo rõ ràng.
        assert_eq!(
            tokenized.len(),
            lengths.len(),
            "from_token_counts: tokenized ({}) và lengths ({}) phải cùng độ dài",
            tokenized.len(),
            lengths.len()
        );
        let n = tokenized.len();
        let total: usize = lengths.iter().sum();
        let avg_len = total as f64 / n.max(1) as f64;
        let mut index: HashMap<String, TermEntry> = HashMap::new();

        for (ci, seen) in tokenized.iter().enumerate() {
            for (token, tf) in seen {
                let entry = index.entry(token.clone()).or_insert(TermEntry {
                    df: 0,
                    postings: Vec::new(),
                });
                entry.df += 1;
                entry.postings.push(Posting {
                    chunk: ci as u32,
                    tf: *tf,
                });
            }
        }

        BM25Index {
            index,
            lengths: lengths.to_vec(),
            avg_len,
            n,
            k1,
            b,
        }
    }

    /// Score every chunk once per query term (DF precomputed).
    pub fn query(&self, query: &str) -> Vec<(u32, f64)> {
        let mut scores: HashMap<u32, f64> = HashMap::new();
        for term in tokenize(query) {
            let Some(entry) = self.index.get(&term) else {
                continue;
            };
            let idf =
                (1.0 + (self.n as f64 - entry.df as f64 + 0.5) / (entry.df as f64 + 0.5)).ln();
            for posting in &entry.postings {
                let chunk_idx = posting.chunk as usize;
                // Phòng thủ: index lệch (caller dựng sai qua from_token_counts)
                // không được panic — coi chunk rỗng là đủ để trả kết quả an toàn.
                let len = self.lengths.get(chunk_idx).copied().unwrap_or(0) as f64;
                let tf_norm = (posting.tf as f64 * (self.k1 + 1.0))
                    / (posting.tf as f64
                        + self.k1 * (1.0 - self.b + self.b * (len / self.avg_len)));
                *scores.entry(posting.chunk).or_insert(0.0) += idf * tf_norm;
            }
        }
        let mut ranked: Vec<(u32, f64)> = scores.into_iter().collect();
        ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        ranked
    }

    pub fn size(&self) -> usize {
        self.index.len()
    }
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion (RRF k=60)
// ---------------------------------------------------------------------------

/// Combine multiple ranked result lists into a single fused ranking.
/// Formula: RRF_Score(doc) = sum_{list in lists} (weight / (k + rank_in_list))
pub fn rrf_fuse(
    ranked_lists: &[Vec<u32>],
    weights: Option<&[f64]>,
    k: f64,
    top_k: usize,
) -> Vec<(u32, f64)> {
    let default_k = if k <= 0.0 { 60.0 } else { k };
    let mut scores: HashMap<u32, f64> = HashMap::new();

    for (list_idx, list) in ranked_lists.iter().enumerate() {
        let weight = weights
            .and_then(|w| w.get(list_idx).copied())
            .unwrap_or(1.0);

        for (rank_0, &doc_id) in list.iter().enumerate() {
            let rank = (rank_0 + 1) as f64;
            let score_contrib = weight / (default_k + rank);
            *scores.entry(doc_id).or_insert(0.0) += score_contrib;
        }
    }

    let mut fused: Vec<(u32, f64)> = scores.into_iter().collect();
    fused.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    if top_k > 0 && fused.len() > top_k {
        fused.truncate(top_k);
    }
    fused
}

// ---------------------------------------------------------------------------
// Vector Cosine Similarity & Search
// ---------------------------------------------------------------------------

/// Compute cosine similarity between two float vectors (f32 single path).
///
/// Contract (shared with `cosine_batch`): length mismatch or empty -> 0;
/// zero denominator -> 0. The 1e-9 denominator threshold below is unique
/// to this legacy f32 path and is intentionally not shared with the f64
/// batch core, whose zero-check mirrors JS exactly.
#[inline]
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    // Accumulate in f64, scaling each vector by its own max-abs first.
    // Cosine is invariant to a positive scale per vector, and scaling
    // keeps every term ≤ 1, so neither the dot product nor the norms can
    // overflow to ∞ (the old f32 sums overflowed on long/large-magnitude
    // embeddings, producing ∞/∞ = NaN scores that poisoned ranking) or
    // underflow for tiny-magnitude vectors. Any non-finite component
    // yields 0 instead of spreading NaN through the result set.
    let (max_a, max_b) = a
        .iter()
        .zip(b.iter())
        .fold((0.0f64, 0.0f64), |(max_a, max_b), (&va, &vb)| {
            (max_a.max(va.abs() as f64), max_b.max(vb.abs() as f64))
        });
    if !max_a.is_finite() || !max_b.is_finite() || max_a == 0.0 || max_b == 0.0 {
        return 0.0;
    }

    let mut dot = 0.0f64;
    let mut norm_a = 0.0f64;
    let mut norm_b = 0.0f64;
    for i in 0..a.len() {
        let va = a[i] as f64 / max_a;
        let vb = b[i] as f64 / max_b;
        dot += va * vb;
        norm_a += va * va;
        norm_b += vb * vb;
    }
    if !dot.is_finite() || !norm_a.is_finite() || !norm_b.is_finite() {
        return 0.0;
    }

    let denom = norm_a.sqrt() * norm_b.sqrt();
    // The scaled norms of a non-zero vector are ≥ 1 (its max component
    // maps to ±1), so the legacy 1e-9 threshold only ever fires for the
    // zero-vector cases already returned above.
    if denom > 1e-9 {
        (dot / denom) as f32
    } else {
        0.0
    }
}

/// Compute cosine similarity between a query vector and every candidate in
/// one pass (f64), returning one score per candidate in input order.
///
/// Shared contract with the JS reference in `packages/ingest/src/retrieval.ts`
/// (`cosineSimilarity`): length mismatch or empty -> 0; zero denominator ->
/// 0; otherwise `dot / (sqrt(na) * sqrt(nb))`. Note this deliberately
/// differs from the memory addon (`cosineSimilarityJS`, `min(length)`):
/// callers must not mix the two semantics.
///
/// The query norm is computed once up front; a zero/empty query
/// short-circuits the whole batch to zeros without touching candidates.
pub fn cosine_batch(query: &[f64], candidates: &[Vec<f64>]) -> Vec<f64> {
    let mut scores = vec![0.0; candidates.len()];
    if query.is_empty() {
        return scores;
    }
    // Query chunks are precomputed once for the whole batch (4-accumulator
    // reduction). Rebuilt per candidate would repeat this work 10k times.
    let (q_chunk_slices, q_tail) = query.as_chunks::<4>();
    let q_chunks: Vec<[f64; 4]> = q_chunk_slices.to_vec();
    let query_norm_sq: f64 = {
        let (mut a0, mut a1, mut a2, mut a3) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        for qc in &q_chunks {
            a0 += qc[0] * qc[0];
            a1 += qc[1] * qc[1];
            a2 += qc[2] * qc[2];
            a3 += qc[3] * qc[3];
        }
        let mut total = (a0 + a1) + (a2 + a3);
        for &v in q_tail {
            total += v * v;
        }
        total
    };
    if query_norm_sq == 0.0 {
        return scores;
    }
    let query_norm = query_norm_sq.sqrt();

    for (score, candidate) in scores.iter_mut().zip(candidates.iter()) {
        if candidate.len() != query.len() {
            continue; // length mismatch -> 0 (contract), already initialised
        }
        // Four independent accumulator pairs: breaks the single serial
        // FADD dependency chain that capped the old zip-fold loop at one
        // add per latency (~4 cycles/elem). IEEE-754 addition is not
        // associative, so results can differ from the old sequential sum
        // by a few ulp — cosine similarity is an approximation and the
        // existing tests compare with tolerance (1e-12), so the contract
        // holds. Also lets LLVM widen the four products into vector
        // registers even without target-cpu=native.
        let mut d0 = 0.0f64;
        let mut d1 = 0.0f64;
        let mut d2 = 0.0f64;
        let mut d3 = 0.0f64;
        let mut n0 = 0.0f64;
        let mut n1 = 0.0f64;
        let mut n2 = 0.0f64;
        let mut n3 = 0.0f64;
        let (c_chunks, c_tail) = candidate.as_chunks::<4>();
        for (qc, cc) in q_chunks.iter().zip(c_chunks.iter()) {
            d0 += qc[0] * cc[0];
            d1 += qc[1] * cc[1];
            d2 += qc[2] * cc[2];
            d3 += qc[3] * cc[3];
            n0 += cc[0] * cc[0];
            n1 += cc[1] * cc[1];
            n2 += cc[2] * cc[2];
            n3 += cc[3] * cc[3];
        }
        let mut dot = (d0 + d1) + (d2 + d3);
        let mut cand_norm_sq = (n0 + n1) + (n2 + n3);
        for (&q, &c) in q_tail.iter().zip(c_tail.iter()) {
            dot += q * c;
            cand_norm_sq += c * c;
        }
        let denom = query_norm * cand_norm_sq.sqrt();
        if denom != 0.0 {
            *score = dot / denom;
        }
    }
    scores
}

/// Flat-buffer twin of `cosine_batch` for the napi crossing: `flat` holds
/// candidates back-to-back, each exactly `dim` elements (row-major), so the
/// JS side passes one contiguous `Float64Array` instead of 10k nested arrays
/// (the nested path lost ~70x to heap fragmentation + per-element packing).
///
/// Contract mirrors `cosine_batch` slice-for-slice:
/// - only complete slices score — a trailing partial slice
///   (`flat.len() % dim != 0`) is dropped and gets NO score, so the result
///   length is `flat.len() / dim` (floor), order preserved;
/// - `dim != query.len()` (incl. empty query when `dim > 0`) -> every slice
///   mismatches -> all zeros at that length;
/// - zero query norm -> all zeros; zero-norm slice -> 0 at its position;
/// - degenerate `dim == 0`: no slice can be formed, so every element is
///   reported as one empty candidate — `vec![0.0; flat.len()]` (empty input
///   -> empty output). This branch also keeps `chunks_exact(0)` from panicking.
///
/// The accumulation below is operation-identical to `cosine_batch`
/// (4-accumulator reduction, same chunk/tail split), so flat scores match
/// the nested path on the same data (bit-identical by construction).
pub fn cosine_batch_flat(query: &[f64], flat: &[f64], dim: usize) -> Vec<f64> {
    if dim == 0 {
        return vec![0.0; flat.len()];
    }
    let mut scores = vec![0.0; flat.len() / dim];
    if query.len() != dim {
        return scores; // empty/mismatched query: every slice scores 0 (contract)
    }
    // Query chunks are precomputed once for the whole batch (4-accumulator
    // reduction) — identical setup to `cosine_batch`.
    let (q_chunk_slices, q_tail) = query.as_chunks::<4>();
    let q_chunks: Vec<[f64; 4]> = q_chunk_slices.to_vec();
    let query_norm_sq: f64 = {
        let (mut a0, mut a1, mut a2, mut a3) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        for qc in &q_chunks {
            a0 += qc[0] * qc[0];
            a1 += qc[1] * qc[1];
            a2 += qc[2] * qc[2];
            a3 += qc[3] * qc[3];
        }
        let mut total = (a0 + a1) + (a2 + a3);
        for &v in q_tail {
            total += v * v;
        }
        total
    };
    if query_norm_sq == 0.0 {
        return scores;
    }
    let query_norm = query_norm_sq.sqrt();

    for (score, candidate) in scores.iter_mut().zip(flat.chunks_exact(dim)) {
        // Operation-identical to the `cosine_batch` candidate loop (see the
        // rationale there): every slice here has length `dim == query.len()`,
        // so the nested path's length-mismatch guard is already settled.
        let mut d0 = 0.0f64;
        let mut d1 = 0.0f64;
        let mut d2 = 0.0f64;
        let mut d3 = 0.0f64;
        let mut n0 = 0.0f64;
        let mut n1 = 0.0f64;
        let mut n2 = 0.0f64;
        let mut n3 = 0.0f64;
        let (c_chunks, c_tail) = candidate.as_chunks::<4>();
        for (qc, cc) in q_chunks.iter().zip(c_chunks.iter()) {
            d0 += qc[0] * cc[0];
            d1 += qc[1] * cc[1];
            d2 += qc[2] * cc[2];
            d3 += qc[3] * cc[3];
            n0 += cc[0] * cc[0];
            n1 += cc[1] * cc[1];
            n2 += cc[2] * cc[2];
            n3 += cc[3] * cc[3];
        }
        let mut dot = (d0 + d1) + (d2 + d3);
        let mut cand_norm_sq = (n0 + n1) + (n2 + n3);
        for (&q, &c) in q_tail.iter().zip(c_tail.iter()) {
            dot += q * c;
            cand_norm_sq += c * c;
        }
        let denom = query_norm * cand_norm_sq.sqrt();
        if denom != 0.0 {
            *score = dot / denom;
        }
    }
    scores
}

/// Inverted index over validated entries: vocab id -> entries containing it.
/// Entries are visited in index order, so every postings list is ascending;
/// entry slices are sorted-unique, so a token occurs at most once per entry
/// and the accumulation below counts each shared token exactly once.
fn token_postings(entries: &[&[u32]]) -> HashMap<u32, Vec<u32>> {
    let mut postings: HashMap<u32, Vec<u32>> = HashMap::new();
    for (i, entry) in entries.iter().enumerate() {
        for &token in *entry {
            postings.entry(token).or_default().push(i as u32);
        }
    }
    postings
}

/// Strict `jaccard(A_i, A_j) > threshold` from a counted intersection.
/// Same f64 decision as the old `jaccard_above` (empty-empty -> 1.0,
/// one-empty -> 0.0, else `inter / union`); `inter` comes from the inverted
/// index now instead of a two-pointer merge.
#[inline]
fn jaccard_above_counts(size_a: usize, size_b: usize, inter: u32, threshold: f64) -> bool {
    if size_a == 0 && size_b == 0 {
        return 1.0 > threshold;
    }
    if size_a == 0 || size_b == 0 {
        return 0.0 > threshold;
    }
    let union = (size_a + size_b) as u32 - inter;
    union > 0 && (inter as f64) / (union as f64) > threshold
}

/// `jaccard(A_i, A_j) >= threshold` from a counted intersection (see
/// `jaccard_above_counts` for the shared empty-set conventions).
#[inline]
fn jaccard_at_least_counts(size_a: usize, size_b: usize, inter: u32, threshold: f64) -> bool {
    if size_a == 0 && size_b == 0 {
        return 1.0 >= threshold;
    }
    if size_a == 0 || size_b == 0 {
        return 0.0 >= threshold;
    }
    let union = (size_a + size_b) as u32 - inter;
    union > 0 && (inter as f64) / (union as f64) >= threshold
}

/// Validate the flat token layout and split it into per-entry sorted-unique
/// slices. Returns `None` on any layout violation (the caller then mirrors
/// `shared_counts`' zeros-on-mismatch defensiveness instead of panicking).
///
/// Valid layout: `offsets.len() == unique_counts.len() + 1`,
/// `offsets[0] == 0`, non-decreasing, each `offsets[i+1] - offsets[i]` equals
/// `unique_counts[i]`, and the last offset stays within `token_ids`. Each
/// slice must additionally be strictly increasing (sorted + deduped) — the
/// inverted-index accumulation counts each shared token once, so
/// unsorted/duplicated ids are rejected rather than silently miscounted.
/// Cost is one linear pass.
fn flat_token_entries<'a>(
    token_ids: &'a [u32],
    offsets: &[u32],
    unique_counts: &[u32],
) -> Option<Vec<&'a [u32]>> {
    if offsets.len() != unique_counts.len() + 1 || offsets.first().copied() != Some(0) {
        return None;
    }
    let mut entries = Vec::with_capacity(unique_counts.len());
    for (i, &count) in unique_counts.iter().enumerate() {
        let start = offsets[i] as usize;
        let end = offsets[i + 1] as usize;
        if end < start || end > token_ids.len() || end - start != count as usize {
            return None;
        }
        let slice = &token_ids[start..end];
        if slice.windows(2).any(|w| w[0] >= w[1]) {
            return None;
        }
        entries.push(slice);
    }
    Some(entries)
}

/// Flat-buffer Jaccard pair counts for memory compaction (`deduplicate` /
/// `groupSimilar` in `packages/memory/src/semantic/compact.ts` — the napi
/// twin below is the crossing the TS side will use once wired).
///
/// Input layout (ONE flat integer array + offsets, so the napi crossing is a
/// single typed-array pass per argument instead of `number[][]`):
/// - `token_ids` holds every entry's sorted-unique vocab-ids back-to-back;
/// - `offsets` has `unique_counts.len() + 1` entries: entry i spans
///   `token_ids[offsets[i]..offsets[i + 1]]`;
/// - `unique_counts[i]` is that span's length (redundant with the offsets on
///   purpose: it lets the napi layer validate alignment cheaply, and mirrors
///   the JS `Set.size` the counts derive from).
///   Assumes the layout is valid and each slice strictly increasing; ANY
///   violation (length mismatch, non-zero first offset, decreasing offsets,
///   span != count, out-of-range, unsorted/duplicate ids) returns zeros of
///   length `unique_counts.len()` — the same fail-soft shape as
///   `importance::shared_counts` (never panic across napi).
///
/// Semantics mirror `jaccardSimilarity` (compact.ts:678-689) exactly:
/// - both sets empty -> 1.0; exactly one empty -> 0.0;
/// - otherwise `intersection / union` in f64 (`union = |A| + |B| - |∩|`,
///   never 0 here because at least one set is non-empty).
///   For every entry i (i != j) this counts the entries j with
///   `jaccard(A_i, A_j) > threshold` — the STRICT comparison, matching
///   `shared_counts`' `> 0.3` idiom (`importance.rs`). Note the two real
///   callers compare with `>=` against their configured thresholds
///   (dedup 0.9, merge 0.7), i.e. a pair at exactly the threshold counts
///   there but NOT here; `jaccard_adjacency_flat` is the surface for those.
///   Self-pairs never count. Counts are integers (JS `number[]` of small
///   ints), so the result is `Vec<u32>`, not floats.
///
/// Algorithm: inverted-index accumulation (the sparse leg of
/// `importance::shared_counts` / JS `jsSharedCounts`, re-derived here for the
/// flat layout). Build token -> postings once, then per entry i walk its
/// tokens' postings into a reused `counts[j]` scratch array, resetting only
/// the touched slots via a touched list (no re-allocation, no O(n) clear).
/// Cost is O(sum over postings visited) — for entry i, sum_t |postings(t)| —
/// plus one f64 division per touched pair, instead of the old O(N^2 * |tokens|)
/// brute force over every pair. Extra memory: the postings map (total
/// O(sum |entry|) ids) plus O(n) u32 scratch/touched arrays and an
/// empty-index list (O(#empty entries)).
/// Only touched pairs (inter > 0) go through postings; untouched pairs have
/// inter 0, and empty-involving pairs follow the old empty-set conventions
/// directly (see the `threshold < 0.0` fast path and the empty-row/col
/// handling in the loop below).
pub fn jaccard_counts_flat(
    token_ids: &[u32],
    offsets: &[u32],
    unique_counts: &[u32],
    threshold: f64,
) -> Vec<u32> {
    let n = unique_counts.len();
    let mut out = vec![0u32; n];
    let Some(entries) = flat_token_entries(token_ids, offsets, unique_counts) else {
        return out;
    };
    if n == 0 {
        return out;
    }
    // Untouched pairs have jaccard 0.0, and `0.0 > threshold` holds for EVERY
    // other pair exactly when threshold < 0.0 (NaN excluded: every comparison
    // is false then, which the normal loop/empty branches reproduce). So a
    // negative threshold counts all n-1 others per entry without postings.
    if threshold < 0.0 {
        out.iter_mut().for_each(|c| *c = (n - 1) as u32);
        return out;
    }
    let postings = token_postings(&entries);
    let empty_indices: Vec<u32> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.is_empty())
        .map(|(i, _)| i as u32)
        .collect();
    let mut counts: Vec<u32> = vec![0; n];
    let mut touched: Vec<u32> = Vec::new();
    for i in 0..n {
        let size_i = entries[i].len();
        let mut count = 0u32;
        if size_i == 0 {
            // Empty row: only empty-empty pairs can reach 1.0 > threshold;
            // empty-nonempty pairs score 0.0, and `0.0 > threshold` is false
            // here (threshold kept >= 0.0 or NaN by the fast path above).
            if 1.0 > threshold {
                count += empty_indices.len() as u32 - 1;
            }
            out[i] = count;
            continue;
        }
        touched.clear();
        for &token in entries[i] {
            if let Some(list) = postings.get(&token) {
                for &j in list {
                    let slot = &mut counts[j as usize];
                    if *slot == 0 {
                        touched.push(j);
                    }
                    *slot += 1;
                }
            }
        }
        for &j in &touched {
            let j = j as usize;
            if j == i {
                continue; // self-pair never counts
            }
            if jaccard_above_counts(size_i, entries[j].len(), counts[j], threshold) {
                count += 1;
            }
        }
        // Empty counterparts are never touched (they own no postings), so
        // account for them by the old convention: jaccard 0.0 > threshold is
        // false for threshold >= 0.0 (and NaN) — nothing to add, spelled out
        // so threshold < 0 reviews land here instead of silently changing.
        if 0.0 > threshold {
            count += empty_indices.len() as u32;
        }
        out[i] = count;
        for &j in &touched {
            counts[j as usize] = 0;
        }
    }
    out
}

/// Directed Jaccard-threshold adjacency for `deduplicate` / `groupSimilar`:
/// the pair relation both callers actually consume (each compares a
/// candidate against kept entries / the group seed with `>=` its configured
/// threshold), packed flat so the napi crossing stays one typed array per
/// argument. Returns row-major `edges[i * n + j] == 1` iff
/// `jaccard(A_i, A_j) >= threshold` (i != j), with `n = unique_counts.len()`;
/// the diagonal is always 0. The matrix is symmetric (Jaccard is), but the
/// full directed layout is returned so the TS side can index `edges[i*n+j]`
/// directly without triangular-index arithmetic.
///
/// Same input layout and fail-soft validation as `jaccard_counts_flat`
/// (invalid layout -> all-zero matrix of length n*n). Empty-set parity with
/// JS is preserved, so two empty entries are adjacent at any threshold
/// <= 1.0 — exactly what makes `deduplicate` collapse empty entries into
/// one another and `groupSimilar` seed-group them together.
///
/// Algorithm: same inverted-index accumulation as `jaccard_counts_flat`
/// (token -> postings built once; per-row `counts[j]` scratch reused and
/// reset via the touched list). Only touched pairs plus empty-involving
/// pairs are ever tested, so the work is O(sum over postings visited) plus
/// the unavoidable O(n^2) bytes of the output matrix itself (n = 5000 ->
/// 25 MB), which bounds practical n when wiring large compactions. Extra
/// memory beyond the output: postings (O(sum |entry|) ids) plus O(n) u32
/// scratch/touched arrays and an empty-index list. Threshold edge:
/// untouched pairs have jaccard 0.0, and
/// `0.0 >= threshold` holds for every other pair when threshold <= 0.0
/// (self-pairs stay 0), so that case fills the whole off-diagonal directly
/// instead of walking postings.
pub fn jaccard_adjacency_flat(
    token_ids: &[u32],
    offsets: &[u32],
    unique_counts: &[u32],
    threshold: f64,
) -> Vec<u8> {
    let n = unique_counts.len();
    let mut edges = vec![0u8; n * n];
    let Some(entries) = flat_token_entries(token_ids, offsets, unique_counts) else {
        return edges;
    };
    if n == 0 {
        return edges;
    }
    // threshold <= 0.0: every other pair qualifies, touched or not — empty
    // rows included (1.0 >= threshold) and empty-vs-nonempty pairs too
    // (0.0 >= threshold). NaN is excluded (`<= 0.0` is false), so the normal
    // path below reproduces the old all-false comparisons.
    if threshold <= 0.0 {
        for cell in edges.iter_mut() {
            *cell = 1;
        }
        for i in 0..n {
            edges[i * n + i] = 0;
        }
        return edges;
    }
    let postings = token_postings(&entries);
    let empty_indices: Vec<u32> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.is_empty())
        .map(|(i, _)| i as u32)
        .collect();
    let mut counts: Vec<u32> = vec![0; n];
    let mut touched: Vec<u32> = Vec::new();
    for i in 0..n {
        let size_i = entries[i].len();
        if size_i == 0 {
            // Empty row: only other empty entries qualify (1.0 >= threshold);
            // empty-vs-nonempty scores 0.0 < threshold here (threshold > 0).
            if 1.0 >= threshold {
                for &j in &empty_indices {
                    if j as usize != i {
                        edges[i * n + j as usize] = 1;
                    }
                }
            }
            continue;
        }
        touched.clear();
        for &token in entries[i] {
            if let Some(list) = postings.get(&token) {
                for &j in list {
                    let slot = &mut counts[j as usize];
                    if *slot == 0 {
                        touched.push(j);
                    }
                    *slot += 1;
                }
            }
        }
        for &j in &touched {
            let j = j as usize;
            if j == i {
                continue; // diagonal is always 0
            }
            if jaccard_at_least_counts(size_i, entries[j].len(), counts[j], threshold) {
                edges[i * n + j] = 1;
            }
        }
        // Empty counterparts own no postings, so they are never touched;
        // jaccard 0.0 >= threshold is false in this branch (threshold > 0),
        // which is exactly the old convention — nothing to write.
        for &j in &touched {
            counts[j as usize] = 0;
        }
    }
    edges
}

/// Search top-k most similar vectors in a corpus given a query embedding.
pub fn vector_search(
    query: &[f32],
    corpus_ids: &[u32],
    corpus_vectors: &[Vec<f32>],
    top_k: usize,
) -> Vec<(u32, f32)> {
    if corpus_ids.len() != corpus_vectors.len() || query.is_empty() {
        return Vec::new();
    }

    let mut scores: Vec<(u32, f32)> = Vec::with_capacity(corpus_ids.len());
    for (i, vec) in corpus_vectors.iter().enumerate() {
        let sim = cosine_similarity(query, vec);
        scores.push((corpus_ids[i], sim));
    }

    scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    if top_k > 0 && scores.len() > top_k {
        scores.truncate(top_k);
    }
    scores
}

// ---------------------------------------------------------------------------
// Tokenizer with CJK / Vietnamese n-gram & word boundaries
// ---------------------------------------------------------------------------

/// True for a single CJK ideograph (each becomes its own token).
fn is_cjk(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
        || ('\u{3400}'..='\u{4dbf}').contains(&ch)
        || ('\u{f900}'..='\u{faff}').contains(&ch)
}

/// Tokenizer: Unicode alphanumeric + CJK character bigram / unigram support.
pub fn tokenize(text: &str) -> Vec<String> {
    tokenize_refs(text)
        .into_iter()
        .map(|t| t.into_owned())
        .collect()
}

/// Borrowing tokenizer with an ASCII fast path.
///
/// Returns slices of `text` whenever no case-folding changed the bytes
/// (the common all-lowercase ASCII case allocates nothing per token);
/// lowercased runs and CJK unigrams own their `String`. Token-for-token
/// identical to the previous char-loop implementation:
/// - CJK ideographs flush the current run and emit as single-char tokens;
/// - other `char::is_alphanumeric` chars extend the run, Unicode
///   lowercased (one input char may emit several lowercase chars);
/// - everything else is a separator that flushes the run.
fn tokenize_refs(text: &str) -> Vec<Cow<'_, str>> {
    // ASCII fast path: byte scan, no char decoding. An all-ASCII input can
    // contain no CJK ideograph, so word = maximal [A-Za-z0-9] run,
    // lowercased. This is the bench/ingest hot shape (generated code text).
    if text.is_ascii() {
        let bytes = text.as_bytes();
        let mut tokens = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i].is_ascii_alphanumeric() {
                let start = i;
                let mut needs_lower = false;
                while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
                    needs_lower |= bytes[i].is_ascii_uppercase();
                    i += 1;
                }
                let slice = &text[start..i];
                if needs_lower {
                    tokens.push(Cow::Owned(slice.to_ascii_lowercase()));
                } else {
                    tokens.push(Cow::Borrowed(slice));
                }
            } else {
                i += 1;
            }
        }
        return tokens;
    }

    let mut tokens: Vec<Cow<'_, str>> = Vec::new();
    // Current run: byte range in `text` while untouched, switched to an
    // owned String as soon as lowercasing changes a char.
    let mut cur_start: Option<usize> = None;
    let mut cur_owned: Option<String> = None;

    for (byte_idx, ch) in text.char_indices() {
        if is_cjk(ch) {
            if let Some(s) = cur_owned.take() {
                tokens.push(Cow::Owned(s));
            } else if let Some(start) = cur_start.take() {
                tokens.push(Cow::Borrowed(&text[start..byte_idx]));
            }
            let mut buf = [0u8; 4];
            tokens.push(Cow::Owned(ch.encode_utf8(&mut buf).to_string()));
        } else if ch.is_alphanumeric() {
            // `char::to_lowercase` is the identity for most chars; only
            // materialise an owned run when folding actually changes bytes.
            // Once owned, the run is kept fully lowercased: identity-fold
            // chars are pushed as-is, changed chars push their lowercase.
            let mut lower = ch.to_lowercase();
            let first = lower.next();
            let is_identity = matches!(first, Some(c) if c == ch) && lower.next().is_none();
            if is_identity {
                if let Some(owned) = cur_owned.as_mut() {
                    owned.push(ch);
                } else if cur_start.is_none() {
                    cur_start = Some(byte_idx);
                }
            } else {
                if cur_owned.is_none() {
                    let start = cur_start.take().unwrap_or(byte_idx);
                    cur_owned = Some(text[start..byte_idx].to_string());
                }
                let owned = cur_owned.as_mut().expect("owned run just set");
                owned.extend(ch.to_lowercase());
            }
        } else if cur_owned.is_some() {
            tokens.push(Cow::Owned(cur_owned.take().expect("checked above")));
        } else if let Some(start) = cur_start.take() {
            tokens.push(Cow::Borrowed(&text[start..byte_idx]));
        }
    }
    if let Some(s) = cur_owned {
        tokens.push(Cow::Owned(s));
    } else if let Some(start) = cur_start {
        tokens.push(Cow::Borrowed(&text[start..]));
    }
    tokens
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn chunks() -> Vec<Chunk> {
        vec![
            Chunk {
                id: 0,
                text: "the red fox jumps over the dog".into(),
            },
            Chunk {
                id: 1,
                text: "the blue sky is clear today".into(),
            },
            Chunk {
                id: 2,
                text: "foxes and dogs run fast in the park".into(),
            },
            Chunk {
                id: 3,
                text: "tìm kiếm tiếng Việt và thuật toán RRF".into(),
            },
        ]
    }

    #[test]
    fn ranks_relevant_chunks_first() {
        let index = BM25Index::build(&chunks(), 1.5, 0.75);
        let ranked = index.query("fox jumps");
        assert_eq!(ranked[0].0, 0);
    }

    #[test]
    fn df_is_precomputed() {
        let index = BM25Index::build(&chunks(), 1.5, 0.75);
        assert!(index.size() > 0);
        let ranked = index.query("the");
        assert!(ranked.len() >= 3);
    }

    #[test]
    fn unknown_terms_score_nothing() {
        let index = BM25Index::build(&chunks(), 1.5, 0.75);
        assert!(index.query("zzzznope").is_empty());
    }

    #[test]
    fn empty_corpus_is_safe() {
        let index = BM25Index::build(&[], 1.5, 0.75);
        assert!(index.query("fox").is_empty());
    }

    #[test]
    fn vietnamese_tokenization() {
        let tokens = tokenize("Tìm kiếm tiếng Việt");
        assert!(tokens.contains(&"tìm".to_string()));
        assert!(tokens.contains(&"kiếm".to_string()));
        assert!(tokens.contains(&"việt".to_string()));
    }

    #[test]
    fn cjk_tokenization() {
        let tokens = tokenize("Hello世界");
        assert_eq!(tokens, vec!["hello", "世", "界"]);
    }

    #[test]
    fn tokenize_parity_across_paths() {
        // ASCII fast path (borrowed slices + lowercase-owned runs).
        assert_eq!(tokenize("Hello, WORLD 123"), vec!["hello", "world", "123"]);
        assert_eq!(tokenize("already lower"), vec!["already", "lower"]);
        assert_eq!(tokenize(""), Vec::<String>::new());
        assert_eq!(tokenize("--- ..."), Vec::<String>::new());
        // Non-ASCII path: Vietnamese case folding + digits + separators.
        assert_eq!(
            tokenize("Tìm KIẾM 42 lần"),
            vec!["tìm", "kiếm", "42", "lần"]
        );
        // CJK flushes the pending run on both sides.
        assert_eq!(tokenize("ab世cd"), vec!["ab", "世", "cd"]);
        assert_eq!(tokenize("世"), vec!["世"]);
        // Mixed: uppercase ASCII run folds inside the non-ASCII path.
        assert_eq!(tokenize("ABC tiếng"), vec!["abc", "tiếng"]);
    }

    #[test]
    fn build_counts_tf_and_df() {
        // Fused build must produce the same term frequencies the previous
        // two-phase build did: "the" appears twice in chunk 0 only; "fox"
        // appears exactly once in chunk 0 (chunk 2 has "foxes", a
        // different token — tokenisation is word-level, not substring).
        let corpus = chunks();
        let index = BM25Index::build(&corpus, 1.5, 0.75);
        assert_eq!(index.size(), index.index.len());
        let fox = &index.index["fox"];
        assert_eq!(fox.df, 1);
        assert_eq!(fox.postings[0].tf, 1);
        assert_eq!(fox.postings[0].chunk, 0);
        let the = &index.index["the"];
        assert_eq!(the.df, 3);
        assert_eq!(the.postings[0].tf, 2);
        let expected_avg =
            corpus.iter().map(|c| c.text.len()).sum::<usize>() as f64 / corpus.len() as f64;
        assert_eq!(index.avg_len, expected_avg);
    }

    #[test]
    fn rrf_fusion_combines_ranks() {
        let list1 = vec![1, 2, 3];
        let list2 = vec![2, 1, 4];
        let fused = rrf_fuse(&[list1, list2], None, 60.0, 10);
        // Doc 1 and 2 are in top 2 in both lists
        assert_eq!(fused.len(), 4);
        assert!(fused[0].0 == 1 || fused[0].0 == 2);
    }

    #[test]
    fn vector_cosine_and_search() {
        let v1 = vec![1.0, 0.0, 0.0];
        let v2 = vec![0.0, 1.0, 0.0];
        let v3 = vec![0.9, 0.1, 0.0];

        let sim_1_3 = cosine_similarity(&v1, &v3);
        let sim_1_2 = cosine_similarity(&v1, &v2);
        assert!(sim_1_3 > 0.9);
        assert!(sim_1_2 < 0.01);

        let search_results =
            vector_search(&v1, &[10, 20, 30], &[v1.clone(), v2.clone(), v3.clone()], 2);
        assert_eq!(search_results[0].0, 10); // exact match
        assert_eq!(search_results[1].0, 30); // close match
    }

    /// Finite-guard regression for the single-cosine path: non-finite
    /// components and f32-overflowing magnitudes must yield 0 (or the true
    /// finite value), never NaN/∞ leaking into scores.
    #[test]
    fn cosine_single_nonfinite_and_overflow_are_guarded() {
        assert_eq!(cosine_similarity(&[f32::NAN], &[1.0]), 0.0);
        assert_eq!(cosine_similarity(&[f32::INFINITY], &[1.0]), 0.0);
        assert_eq!(cosine_similarity(&[1.0], &[f32::NEG_INFINITY]), 0.0);
        // Identical huge vectors: f32 accumulation overflowed the norms to
        // ∞ (∞/∞ = NaN); f64 accumulation keeps the true cosine of 1.
        let big = vec![1e30f32, 1e30, 1e30];
        let sim = cosine_similarity(&big, &big);
        assert!(
            (sim - 1.0).abs() < 1e-3,
            "identical huge vectors: sim={sim}"
        );
    }

    #[test]
    fn cosine_batch_matches_hand_computed_values() {
        // JS reference (packages/ingest/src/retrieval.ts cosineSimilarity):
        //   [1,2,3] vs [1,2,3]: dot=14, na=nb=14            -> 1.0
        //   [1,2,3] vs [4,5,6]: dot=32, na=14, nb=77        -> 32/sqrt(14*77)
        //   [1,2,3] vs [1,0,0]: dot=1,  na=14, nb=1         -> 1/sqrt(14)
        let query = vec![1.0, 2.0, 3.0];
        let candidates = vec![
            vec![1.0, 2.0, 3.0],
            vec![4.0, 5.0, 6.0],
            vec![1.0, 0.0, 0.0],
        ];
        let scores = cosine_batch(&query, &candidates);
        assert_eq!(scores.len(), 3);
        assert!(
            (scores[0] - 1.0).abs() < 1e-12,
            "identical -> 1.0, got {}",
            scores[0]
        );
        assert!(
            (scores[1] - 0.9746318461970762).abs() < 1e-12,
            "dot=32 denom=sqrt(1078), got {}",
            scores[1]
        );
        assert!(
            (scores[2] - 0.2672612419124244).abs() < 1e-12,
            "1/sqrt(14), got {}",
            scores[2]
        );
    }

    #[test]
    fn cosine_batch_length_mismatch_and_empty_are_zero() {
        // Contract: length mismatch -> 0 (NOT the memory addon's min-length).
        let query = vec![1.0, 2.0, 3.0];
        let candidates = vec![vec![1.0, 2.0], vec![1.0, 2.0, 3.0, 4.0], vec![]];
        let scores = cosine_batch(&query, &candidates);
        assert_eq!(scores, vec![0.0, 0.0, 0.0]);

        // Empty query -> all zeros (length still preserved).
        assert_eq!(cosine_batch(&[], &candidates), vec![0.0, 0.0, 0.0]);
        // No candidates -> empty result.
        assert!(cosine_batch(&query, &[]).is_empty());
    }

    #[test]
    fn cosine_batch_zero_norm_is_zero() {
        // Zero query norm -> whole batch zero.
        let zero_query = vec![0.0, 0.0, 0.0];
        let candidates = vec![vec![1.0, 2.0, 3.0]];
        assert_eq!(cosine_batch(&zero_query, &candidates), vec![0.0]);

        // Zero candidate norm -> only that entry is 0.
        let query = vec![1.0, 2.0, 3.0];
        let mixed = vec![vec![0.0, 0.0, 0.0], vec![1.0, 2.0, 3.0]];
        let scores = cosine_batch(&query, &mixed);
        assert_eq!(scores.len(), 2);
        assert_eq!(scores[0], 0.0);
        // 14/(sqrt(14)*sqrt(14)) in f64 is 1.0 only up to a few ulp — compare
        // with a tolerance instead of bit-exact equality.
        assert!(
            (scores[1] - 1.0).abs() < 1e-12,
            "identical -> ~1.0, got {}",
            scores[1]
        );
    }

    #[test]
    fn cosine_batch_orthogonal_opposite_and_parity_with_single_path() {
        let query = vec![1.0, 0.0];
        let candidates = vec![vec![0.0, 1.0], vec![-1.0, 0.0], vec![2.0, 0.0]];
        let scores = cosine_batch(&query, &candidates);
        assert!(
            scores[0].abs() < 1e-12,
            "orthogonal -> ~0, got {}",
            scores[0]
        );
        assert!(
            (scores[1] + 1.0).abs() < 1e-12,
            "opposite -> ~-1, got {}",
            scores[1]
        );
        assert!(
            (scores[2] - 1.0).abs() < 1e-12,
            "same direction -> ~1, got {}",
            scores[2]
        );

        // Against the pre-existing f32 single path: for ordinary values both
        // must agree closely (f64 batch vs f32 single accumulation).
        let q64 = vec![1.0, 2.0, 3.0];
        let c64 = vec![4.0, 5.0, 6.0];
        let c32: Vec<f32> = c64.iter().map(|&v| v as f32).collect();
        let batch = cosine_batch(&q64, &[c64])[0];
        let single = cosine_similarity(&[1.0f32, 2.0, 3.0], &c32) as f64;
        assert!(
            (batch - single).abs() < 1e-6,
            "batch {batch} vs single {single} must agree"
        );
    }

    #[test]
    fn cosine_batch_flat_parity_with_nested_batch() {
        // Same data through both paths must agree within 1e-12 (in fact
        // bit-identical: the flat core repeats the nested accumulation).
        // dim=5 exercises the 4-chunk + 1-tail split; the zero-norm slice
        // must land 0 at its own position only.
        let query = vec![1.0, -2.0, 0.5, 3.0, 4.0];
        let candidates = vec![
            vec![1.0, 2.0, 3.0, 4.0, 5.0],
            vec![0.0, 0.0, 0.0, 0.0, 0.0],
            vec![-1.0, -2.0, -0.5, -3.0, -4.0],
            vec![5.0, 4.0, 3.0, 2.0, 1.0],
        ];
        let flat: Vec<f64> = candidates.iter().flatten().copied().collect();
        let nested = cosine_batch(&query, &candidates);
        let flat_scores = cosine_batch_flat(&query, &flat, 5);
        assert_eq!(flat_scores.len(), nested.len());
        for (i, (a, b)) in flat_scores.iter().zip(nested.iter()).enumerate() {
            assert!(
                (a - b).abs() < 1e-12,
                "candidate {i}: flat {a} vs nested {b} must agree"
            );
        }
        assert_eq!(flat_scores[1], 0.0, "zero-norm slice -> 0 at its position");
    }

    #[test]
    fn cosine_batch_flat_drops_trailing_partial_slice() {
        // 7 elements at dim=3 -> 2 complete slices + 1 leftover element that
        // must NOT produce a score (result length is floor(7/3) = 2).
        let query = vec![1.0, 2.0, 3.0];
        let flat = vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 99.0];
        let scores = cosine_batch_flat(&query, &flat, 3);
        assert_eq!(scores.len(), 2);
        let nested = cosine_batch(&query, &[vec![1.0, 2.0, 3.0], vec![4.0, 5.0, 6.0]]);
        for (a, b) in scores.iter().zip(nested.iter()) {
            assert!((a - b).abs() < 1e-12, "flat {a} vs nested {b} must agree");
        }
        // Fewer elements than one slice -> no scores at all.
        assert!(cosine_batch_flat(&query, &[9.0], 3).is_empty());
    }

    #[test]
    fn cosine_batch_flat_degenerate_dims_and_empty_query() {
        // dim == 0: every element counts as one empty candidate -> one 0 per
        // element (and no chunks_exact(0) panic); empty flat stays empty.
        assert_eq!(
            cosine_batch_flat(&[1.0, 2.0], &[7.0, 8.0, 9.0], 0),
            vec![0.0, 0.0, 0.0]
        );
        assert!(cosine_batch_flat(&[1.0, 2.0], &[], 0).is_empty());

        // Empty query with dim > 0 mismatches every slice -> zeros, length kept.
        assert_eq!(
            cosine_batch_flat(&[], &[1.0, 2.0, 3.0, 4.0], 2),
            vec![0.0, 0.0]
        );

        // dim != query.len() behaves like the nested length-mismatch contract.
        assert_eq!(
            cosine_batch_flat(&[1.0, 2.0, 3.0], &[1.0, 2.0, 3.0, 4.0], 2),
            vec![0.0, 0.0]
        );

        // No candidates -> empty result.
        assert!(cosine_batch_flat(&[1.0, 2.0], &[], 2).is_empty());

        // Zero query norm -> whole batch zero, length kept.
        assert_eq!(
            cosine_batch_flat(&[0.0, 0.0], &[1.0, 2.0, 3.0, 4.0], 2),
            vec![0.0, 0.0]
        );
    }

    // --- Jaccard flat cores (deduplicate / groupSimilar parity) ---
    //
    // JS oracle mirroring compact.ts `jaccardSimilarity` (678-689): both
    // empty -> 1, one empty -> 0, else |intersection| / |union| in f64 over
    // the SORTED-DEDUPED token sets. Fixtures may be passed unsorted here;
    // the oracle normalises them exactly like the TS `Set` tokenize does.

    fn js_jaccard(a: &[u32], b: &[u32]) -> f64 {
        let mut sa: Vec<u32> = a.to_vec();
        let mut sb: Vec<u32> = b.to_vec();
        sa.sort_unstable();
        sa.dedup();
        sb.sort_unstable();
        sb.dedup();
        if sa.is_empty() && sb.is_empty() {
            return 1.0;
        }
        if sa.is_empty() || sb.is_empty() {
            return 0.0;
        }
        let inter = sa.iter().filter(|t| sb.binary_search(t).is_ok()).count() as u32;
        let union = (sa.len() + sb.len()) as u32 - inter;
        if union == 0 {
            0.0
        } else {
            inter as f64 / union as f64
        }
    }

    /// Pack per-entry sorted-unique sets into the flat + offsets layout.
    fn flatten_sets(sets: &[Vec<u32>]) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
        let mut token_ids: Vec<u32> = Vec::new();
        let mut offsets: Vec<u32> = vec![0];
        let mut unique_counts: Vec<u32> = Vec::with_capacity(sets.len());
        for set in sets {
            let mut v = set.clone();
            v.sort_unstable();
            v.dedup();
            token_ids.extend_from_slice(&v);
            offsets.push(token_ids.len() as u32);
            unique_counts.push(v.len() as u32);
        }
        (token_ids, offsets, unique_counts)
    }

    fn oracle_counts(sets: &[Vec<u32>], threshold: f64) -> Vec<u32> {
        (0..sets.len())
            .map(|i| {
                (0..sets.len())
                    .filter(|&j| j != i && js_jaccard(&sets[i], &sets[j]) > threshold)
                    .count() as u32
            })
            .collect()
    }

    fn oracle_adjacency(sets: &[Vec<u32>], threshold: f64) -> Vec<u8> {
        let n = sets.len();
        let mut edges = vec![0u8; n * n];
        for i in 0..n {
            for j in 0..n {
                if i != j && js_jaccard(&sets[i], &sets[j]) >= threshold {
                    edges[i * n + j] = 1;
                }
            }
        }
        edges
    }

    #[test]
    fn jaccard_flat_empty_corpus_and_single_entry() {
        // N = 0 (offsets = [0], no entries) and N = 1 -> no pairs at all.
        assert!(jaccard_counts_flat(&[], &[0], &[], 0.3).is_empty());
        assert!(jaccard_adjacency_flat(&[], &[0], &[], 0.9).is_empty());
        assert_eq!(jaccard_counts_flat(&[1, 2], &[0, 2], &[2], 0.3), vec![0]);
        assert_eq!(jaccard_adjacency_flat(&[1, 2], &[0, 2], &[2], 0.9), vec![0]);
        // A lone empty entry has no pair to compare against.
        assert_eq!(jaccard_counts_flat(&[], &[0, 0], &[0], 0.3), vec![0]);
        assert_eq!(jaccard_adjacency_flat(&[], &[0, 0], &[0], 0.9), vec![0]);
    }

    #[test]
    fn jaccard_flat_matches_js_oracle_on_fixtures() {
        // Covers: both-empty -> 1, one-empty -> 0, identical (jaccard 1),
        // disjoint (0), partial overlap. Thresholds span the strict->
        // counts contract (0.3) and the >= caller thresholds (0.9 dedup,
        // 0.7 merge).
        let sets: Vec<Vec<u32>> = vec![
            vec![],
            vec![],
            vec![1, 2, 3],
            vec![1, 2, 3],
            vec![4, 5, 6],
            vec![1, 2, 9],
            vec![7],
        ];
        let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
        for &t in &[0.3_f64, 0.7, 0.9] {
            assert_eq!(
                jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_counts(&sets, t),
                "counts at threshold {t}"
            );
            assert_eq!(
                jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_adjacency(&sets, t),
                "adjacency at threshold {t}"
            );
        }
        // Spot checks with hand-computed values at 0.3 (strict >):
        // entry 0 (empty) matches only entry 1 (both empty -> 1.0 > 0.3).
        let counts = jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 0.3);
        assert_eq!(counts[0], 1);
        assert_eq!(counts[1], 1);
        // Identical sets 2<->3 (1.0); entry 5 shares {1,2} with each of them
        // (union {1,2,3,9} -> 0.5 > 0.3). Disjoint from 4 and 6.
        assert_eq!(counts[2], 2);
        assert_eq!(counts[3], 2);
        assert_eq!(counts[4], 0); // disjoint from everything
        assert_eq!(counts[5], 2); // 0.5 with entries 2 and 3
        assert_eq!(counts[6], 0);
    }

    #[test]
    fn jaccard_flat_threshold_boundary_strict_vs_at_least() {
        // |A| = 4, |B| = 6, intersection 3 -> union 7 -> 3/7 ~= 0.4286.
        // And a pair at EXACTLY 0.5: |A| = |B| = 3, intersection 2, union 4.
        let sets: Vec<Vec<u32>> = vec![
            vec![0, 1, 2, 3],
            vec![0, 1, 2, 4, 5, 6],
            vec![10, 11, 12],
            vec![10, 11, 13],
        ];
        let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
        // counts uses strict >: 0.5 is NOT > 0.5 -> entries 2,3 don't count.
        let counts = jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 0.5);
        assert_eq!(counts[2], 0);
        assert_eq!(counts[3], 0);
        // adjacency uses >=: 0.5 IS >= 0.5 -> the pair is adjacent.
        let edges = jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, 0.5);
        assert_eq!(edges[2 * 4 + 3], 1);
        assert_eq!(edges[3 * 4 + 2], 1);
        // Just below 3/7 the first pair counts; at exactly 3/7 (f64 division
        // of the same integers) strict > excludes it.
        let just_below =
            jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 3.0 / 7.0 - 1e-9);
        assert_eq!(just_below[0], 1);
        let counts_exact = jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 3.0 / 7.0);
        assert_eq!(
            counts_exact[0], 0,
            "3/7 > 3/7 is false (f64 division parity)"
        );
    }

    #[test]
    fn jaccard_flat_invalid_layout_returns_zeros() {
        // Contract: the layout is ASSUMED valid; any violation -> zeros of
        // the right length (never panic across napi).
        // offsets length != unique_counts.len() + 1.
        assert_eq!(jaccard_counts_flat(&[1, 2], &[0, 2, 2], &[2], 0.3), vec![0]);
        // First offset != 0.
        assert_eq!(jaccard_counts_flat(&[1, 2], &[1, 2], &[1], 0.3), vec![0]);
        // Decreasing offsets on the second entry (end < start -> rejected).
        assert_eq!(
            jaccard_counts_flat(&[1, 2], &[0, 2, 1], &[2, 0], 0.3),
            vec![0, 0]
        );
        // Span != unique_counts[i].
        assert_eq!(jaccard_counts_flat(&[1, 2], &[0, 2], &[1], 0.3), vec![0]);
        // Offset past the end of token_ids.
        assert_eq!(jaccard_counts_flat(&[1, 2], &[0, 5], &[5], 0.3), vec![0]);
        // Unsorted slice (two-pointer would miscount) -> rejected.
        assert_eq!(jaccard_counts_flat(&[2, 1], &[0, 2], &[2], 0.3), vec![0]);
        // Duplicate ids inside a slice -> rejected (not sorted-unique).
        assert_eq!(jaccard_counts_flat(&[1, 1], &[0, 2], &[2], 0.3), vec![0]);
        // Adjacency twin: same fail-soft shape, n*n zeros.
        assert_eq!(
            jaccard_adjacency_flat(&[1, 2], &[0, 2, 2], &[2], 0.9),
            vec![0]
        );
    }

    #[test]
    fn jaccard_flat_randomized_parity_with_js_oracle() {
        // Deterministic LCG fuzz (same spirit as the TS parity fixtures):
        // 40 rounds, N up to 40, vocab up to 5000, empties included. Sets are
        // generated as sorted-unique directly, so the flat layout is valid.
        let mut s: u32 = 0x1234_5678;
        let mut rnd = move || {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (s >> 8) as usize
        };
        for round in 0..40 {
            let n = 1 + rnd() % 40;
            let vocab = [5usize, 30, 500, 5000][rnd() % 4];
            let mut sets: Vec<Vec<u32>> = Vec::with_capacity(n);
            for _ in 0..n {
                let size = rnd() % 25; // includes 0 (empty set)
                let mut v: Vec<u32> = (0..size).map(|_| (rnd() % vocab) as u32).collect();
                v.sort_unstable();
                v.dedup();
                sets.push(v);
            }
            let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
            for &t in &[0.3_f64, 0.7, 0.9] {
                assert_eq!(
                    jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_counts(&sets, t),
                    "round {round} counts t={t}"
                );
                assert_eq!(
                    jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_adjacency(&sets, t),
                    "round {round} adjacency t={t}"
                );
            }
        }
    }

    // --- Inverted-index parity guards (post-brute-force rewrite) ---
    //
    // The cases below lock the threshold <= 0 / empty-pair edges where
    // untouched (disjoint, inter = 0) pairs still qualify — the one place
    // accumulation-through-postings can silently diverge from the old
    // every-pair brute force.

    #[test]
    fn jaccard_flat_nonpositive_thresholds_match_oracle() {
        // Locks the threshold <= 0 edges:
        // - adjacency `>=`: 0.0 >= threshold for threshold <= 0, so EVERY
        //   off-diagonal pair is 1 — including disjoint and empty-vs-nonempty
        //   pairs that share no postings. Diagonal stays 0.
        // - counts `>`: `0.0 > threshold` only for threshold < 0 (at exactly
        //   0.0 untouched pairs do NOT count, but empty-empty (1.0) does).
        // - threshold > 1: nothing qualifies, not even empty-empty (1.0);
        //   threshold == 1.0: only identical non-empty sets (and empty-empty
        //   for adjacency `>=`) qualify. NaN: no comparison holds -> zeros.
        let sets: Vec<Vec<u32>> = vec![
            vec![],
            vec![],
            vec![1, 2, 3],
            vec![1, 2, 3],
            vec![4, 5, 6],
            vec![9],
        ];
        let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
        let n = sets.len();
        for &t in &[-1.0_f64, -0.5, 0.0, -0.0] {
            assert_eq!(
                jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_adjacency(&sets, t),
                "adjacency t={t}"
            );
            assert_eq!(
                jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_counts(&sets, t),
                "counts t={t}"
            );
        }
        // Hand checks so the oracle itself cannot hide a drift:
        // adjacency at 0.0 / -0.0 / negative -> complete graph minus diagonal.
        for &t in &[0.0_f64, -0.0, -1.0] {
            let edges = jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t);
            for i in 0..n {
                for j in 0..n {
                    assert_eq!(edges[i * n + j], u8::from(i != j), "t={t} edge {i}->{j}");
                }
            }
        }
        // counts at exactly 0.0: only pairs with jaccard > 0 count —
        // empty-empty (1.0) and the identical pair; disjoint/empty-vs-nonempty
        // contribute 0. At -1.0 every other entry counts (n - 1 each).
        assert_eq!(
            jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 0.0),
            vec![1, 1, 1, 1, 0, 0]
        );
        assert_eq!(
            jaccard_counts_flat(&token_ids, &offsets, &unique_counts, -1.0),
            vec![5, 5, 5, 5, 5, 5]
        );
        // Above 1 nothing qualifies (even empty-empty adjacency needs <= 1.0);
        // at exactly 1.0 adjacency keeps identical sets + empty-empty.
        for &t in &[1.5_f64, 2.0] {
            assert_eq!(
                jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_counts(&sets, t),
                "counts t={t}"
            );
            assert_eq!(
                jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                oracle_adjacency(&sets, t),
                "adjacency t={t}"
            );
            assert!(
                jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t)
                    .iter()
                    .all(|&e| e == 0)
            );
        }
        assert_eq!(
            jaccard_counts_flat(&token_ids, &offsets, &unique_counts, 1.0),
            oracle_counts(&sets, 1.0)
        );
        assert_eq!(
            jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, 1.0),
            oracle_adjacency(&sets, 1.0)
        );
        // NaN threshold (napi sanitizes it away, but the core must stay
        // fail-soft): every comparison is false -> all zeros, diagonal 0.
        assert_eq!(
            jaccard_counts_flat(&token_ids, &offsets, &unique_counts, f64::NAN),
            vec![0; n]
        );
        assert!(
            jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, f64::NAN)
                .iter()
                .all(|&e| e == 0)
        );
        // Invalid layout still wins over the threshold <= 0 fast paths.
        assert_eq!(
            jaccard_counts_flat(&[1, 2], &[0, 2, 2], &[2], -1.0),
            vec![0]
        );
        assert_eq!(
            jaccard_adjacency_flat(&[1, 2], &[0, 2, 2], &[2], 0.0),
            vec![0]
        );
    }

    #[test]
    fn jaccard_flat_interleaved_empties_and_tiny_n_match_oracle() {
        // Empties interleaved with non-empty entries at several thresholds;
        // N = 0/1 across the threshold <= 0 edges (no pair can qualify).
        let cases: Vec<Vec<Vec<u32>>> = vec![
            vec![],
            vec![vec![]],
            vec![vec![1, 2, 3]],
            vec![vec![], vec![1], vec![], vec![1, 2], vec![]],
            vec![vec![5], vec![], vec![5], vec![], vec![6, 7]],
        ];
        for sets in &cases {
            let (token_ids, offsets, unique_counts) = flatten_sets(sets);
            for &t in &[-1.0_f64, 0.0, 0.3, 0.7, 0.9, 1.0, 1.5] {
                assert_eq!(
                    jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_counts(sets, t),
                    "counts sets={sets:?} t={t}"
                );
                assert_eq!(
                    jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_adjacency(sets, t),
                    "adjacency sets={sets:?} t={t}"
                );
            }
        }
        // Single empty entry: no pair at all, even at threshold <= 0.
        assert_eq!(jaccard_counts_flat(&[], &[0, 0], &[0], -1.0), vec![0]);
        assert_eq!(jaccard_adjacency_flat(&[], &[0, 0], &[0], 0.0), vec![0]);
        // Two empties: counts `>` needs 1.0 > t; adjacency `>=` needs 1.0 >= t.
        assert_eq!(
            jaccard_counts_flat(&[], &[0, 0, 0], &[0, 0], 0.0),
            vec![1, 1]
        );
        assert_eq!(
            jaccard_counts_flat(&[], &[0, 0, 0], &[0, 0], 1.0),
            vec![0, 0]
        );
        assert_eq!(
            jaccard_adjacency_flat(&[], &[0, 0, 0], &[0, 0], 1.0),
            vec![0, 1, 1, 0]
        );
        assert_eq!(
            jaccard_adjacency_flat(&[], &[0, 0, 0], &[0, 0], 1.5),
            vec![0, 0, 0, 0]
        );
    }

    #[test]
    fn jaccard_flat_sparse_large_vocab_matches_oracle() {
        // Sparse regime (short postings lists): big vocab, few shared tokens,
        // deterministic LCG. Thresholds include <= 0 and > 1 so the
        // untouched-pair accounting is exercised at scale, not just in the
        // small fixture above.
        let mut s: u32 = 0x2545_F491;
        let mut rnd = move || {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (s >> 8) as usize
        };
        for round in 0..12 {
            let n = 30 + rnd() % 70;
            let vocab = 100_000usize;
            let mut sets: Vec<Vec<u32>> = Vec::with_capacity(n);
            for i in 0..n {
                // Every 7th entry empty; others 1..=12 tokens from a huge
                // vocab (postings stay ~1 long, overlaps rare).
                let size = if i % 7 == 3 { 0 } else { 1 + rnd() % 12 };
                let mut v: Vec<u32> = (0..size).map(|_| (rnd() % vocab) as u32).collect();
                v.sort_unstable();
                v.dedup();
                sets.push(v);
            }
            let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
            for &t in &[-0.25_f64, 0.0, 0.3, 0.9, 1.0, 1.25] {
                assert_eq!(
                    jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_counts(&sets, t),
                    "round {round} counts t={t}"
                );
                assert_eq!(
                    jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_adjacency(&sets, t),
                    "round {round} adjacency t={t}"
                );
            }
        }
    }

    #[test]
    fn jaccard_flat_randomized_parity_at_edge_thresholds() {
        // Dense-ish small-vocab fuzz across the edge thresholds (negative,
        // zero, 1.0, above 1) against the brute-force JS oracle — the
        // accumulation path must reproduce every pair decision, touched or
        // not. Deterministic LCG, same spirit as the 0.3/0.7/0.9 fuzz above.
        let mut s: u32 = 0x9E37_79B9;
        let mut rnd = move || {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (s >> 8) as usize
        };
        for round in 0..30 {
            let n = rnd() % 25; // includes N = 0
            let vocab = [3usize, 8, 40][rnd() % 3];
            let mut sets: Vec<Vec<u32>> = Vec::with_capacity(n);
            for _ in 0..n {
                let size = rnd() % 10; // includes empty sets
                let mut v: Vec<u32> = (0..size).map(|_| (rnd() % vocab) as u32).collect();
                v.sort_unstable();
                v.dedup();
                sets.push(v);
            }
            let (token_ids, offsets, unique_counts) = flatten_sets(&sets);
            for &t in &[-2.0_f64, -0.0, 0.0, 0.5, 1.0, 1.5] {
                assert_eq!(
                    jaccard_counts_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_counts(&sets, t),
                    "round {round} counts t={t}"
                );
                assert_eq!(
                    jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, t),
                    oracle_adjacency(&sets, t),
                    "round {round} adjacency t={t}"
                );
            }
        }
    }
}
