//! ghita-retrieval — napi bindings
//! Exposes inverted-index BM25, RRF fusion, vector search, and splitters to JS.

use crate::{
    cosine_batch as core_cosine_batch, cosine_batch_flat as core_cosine_batch_flat,
    importance as core_importance, rrf_fuse as core_rrf_fuse, splitters as core_splitters,
    vector_search as core_vector_search, BM25Index as CoreBM25Index, Chunk as CoreChunk,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct ChunkSpec {
    pub id: u32,
    pub text: String,
}

#[napi(object)]
pub struct QueryResult {
    /// Chunk ids (parallel arrays).
    pub ids: Uint32Array,
    /// BM25 / RRF scores.
    pub scores: Float32Array,
}

#[napi(object)]
pub struct SplitChunkResult {
    pub id: u32,
    pub text: String,
    pub start_offset: u32,
    pub end_offset: u32,
}

/// Inverted-index BM25 (napi class wrapper around the std core).
#[napi]
pub struct Bm25Index {
    inner: CoreBM25Index,
}

#[napi]
impl Bm25Index {
    #[napi(constructor)]
    pub fn new(chunks: Vec<ChunkSpec>, k1: Option<f64>, b: Option<f64>) -> Self {
        let core_chunks: Vec<CoreChunk> = chunks
            .into_iter()
            .map(|c| CoreChunk {
                id: c.id,
                text: c.text,
            })
            .collect();
        let k1 = k1.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.5);
        let b = b
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0)
            .unwrap_or(0.75);
        Bm25Index {
            inner: CoreBM25Index::build(&core_chunks, k1, b),
        }
    }

    #[napi]
    pub fn query(&self, query: String, top_k: Option<u32>) -> QueryResult {
        let mut ranked = self.inner.query(&query);
        if let Some(k) = top_k {
            ranked.truncate(k as usize);
        }
        let ids: Vec<u32> = ranked.iter().map(|(id, _)| *id).collect();
        let scores: Vec<f32> = ranked.iter().map(|(_, s)| *s as f32).collect();
        QueryResult {
            ids: ids.into(),
            scores: scores.into(),
        }
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        self.inner.size().try_into().unwrap_or(u32::MAX)
    }
}

/// Reciprocal Rank Fusion of multiple ID lists into one ranked output.
#[napi]
pub fn rrf_fuse(
    ranked_lists: Vec<Vec<u32>>,
    weights: Option<Vec<f64>>,
    k: Option<f64>,
    top_k: Option<u32>,
) -> QueryResult {
    let k = k.filter(|v| v.is_finite()).unwrap_or(60.0);
    let result = core_rrf_fuse(
        &ranked_lists,
        weights.as_deref(),
        k,
        top_k.unwrap_or(20) as usize,
    );
    let ids: Vec<u32> = result.iter().map(|(id, _)| *id).collect();
    let scores: Vec<f32> = result.iter().map(|(_, s)| *s as f32).collect();
    QueryResult {
        ids: ids.into(),
        scores: scores.into(),
    }
}

/// Vector cosine search top-K.
#[napi]
pub fn vector_search(
    query: Float32Array,
    corpus_ids: Uint32Array,
    corpus_flat: Float32Array,
    dim: u32,
    top_k: Option<u32>,
) -> QueryResult {
    let query_slice: &[f32] = &query;
    let corpus_ids_slice: &[u32] = &corpus_ids;
    let d = dim as usize;
    if d == 0 {
        return QueryResult {
            ids: Vec::new().into(),
            scores: Vec::new().into(),
        };
    }
    // Reject trailing partial vectors instead of silently dropping floats —
    // a mismatched flat buffer is a caller bug that must surface as empty.
    if !corpus_flat.is_empty() && !corpus_flat.len().is_multiple_of(d) {
        return QueryResult {
            ids: Vec::new().into(),
            scores: Vec::new().into(),
        };
    }

    let num_vectors = corpus_flat.len() / d;
    let mut corpus_vectors = Vec::with_capacity(num_vectors);
    for i in 0..num_vectors {
        let start = i * d;
        let end = start + d;
        if end <= corpus_flat.len() {
            corpus_vectors.push(corpus_flat[start..end].to_vec());
        }
    }

    let results = core_vector_search(
        query_slice,
        corpus_ids_slice,
        &corpus_vectors,
        top_k.unwrap_or(10) as usize,
    );

    let ids: Vec<u32> = results.iter().map(|(id, _)| *id).collect();
    let scores: Vec<f32> = results.iter().map(|(_, s)| *s).collect();
    QueryResult {
        ids: ids.into(),
        scores: scores.into(),
    }
}

/// Batch cosine similarity (f64): one query against many candidates in a
/// single napi crossing. JS: cosineBatch(query, candidates) -> number[].
/// Semantics match the pure core (`cosine_batch` in lib.rs): length
/// mismatch or empty -> 0, zero norm -> 0. Result order mirrors input.
#[napi]
pub fn cosine_batch(query: Vec<f64>, candidates: Vec<Vec<f64>>) -> Vec<f64> {
    core_cosine_batch(&query, &candidates)
}

/// Batch cosine similarity (f64) over ONE flat buffer — the fast napi
/// crossing for large candidate sets. JS: cosineBatchFlat(query, flat, dim)
/// -> number[], where `flat` is a Float64Array holding `dim`-sized
/// candidates back-to-back (row-major). Typed-array inputs are borrowed
/// zero-copy (same idiom as `vector_search`'s Float32Array params above);
/// only the returned scores cross as a plain JS array, same as
/// `cosine_batch`.
///
/// Contract matches the core (`cosine_batch_flat` in lib.rs): only complete
/// `dim` slices score (trailing partial slice dropped, result length
/// floor(flat.length / dim)); `dim != query.length` -> all zeros; zero norm
/// -> 0; degenerate `dim == 0` -> one 0 per flat element. Passing a
/// non-Float64 typed array (or a plain array) throws at the boundary —
/// napi validates the element type.
#[napi]
pub fn cosine_batch_flat(query: Float64Array, flat: Float64Array, dim: u32) -> Vec<f64> {
    let query_slice: &[f64] = &query;
    let flat_slice: &[f64] = &flat;
    core_cosine_batch_flat(query_slice, flat_slice, dim as usize)
}

/// Split markdown text into chunks native.
#[napi]
pub fn split_markdown_native(
    text: String,
    max_chunk_size: Option<u32>,
    overlap: Option<u32>,
) -> Vec<SplitChunkResult> {
    core_splitters::split_markdown(
        &text,
        max_chunk_size.unwrap_or(1000) as usize,
        overlap.unwrap_or(100) as usize,
    )
    .into_iter()
    .map(|c| SplitChunkResult {
        id: c.id,
        text: c.text,
        start_offset: c.start_offset.try_into().unwrap_or(u32::MAX),
        end_offset: c.end_offset.try_into().unwrap_or(u32::MAX),
    })
    .collect()
}

/// Split code text into function/declaration chunks native.
#[napi]
pub fn split_code_native(text: String, max_chunk_size: Option<u32>) -> Vec<SplitChunkResult> {
    core_splitters::split_code(&text, max_chunk_size.unwrap_or(1000) as usize)
        .into_iter()
        .map(|c| SplitChunkResult {
            id: c.id,
            text: c.text,
            start_offset: c.start_offset.try_into().unwrap_or(u32::MAX),
            end_offset: c.end_offset.try_into().unwrap_or(u32::MAX),
        })
        .collect()
}

/// Split fixed-size windows with overlap native.
#[napi]
pub fn split_fixed_native(
    text: String,
    chunk_size: Option<u32>,
    overlap: Option<u32>,
) -> Vec<SplitChunkResult> {
    core_splitters::split_fixed(
        &text,
        chunk_size.unwrap_or(1200) as usize,
        overlap.unwrap_or(100) as usize,
    )
    .into_iter()
    .map(|c| SplitChunkResult {
        id: c.id,
        text: c.text,
        start_offset: c.start_offset.try_into().unwrap_or(u32::MAX),
        end_offset: c.end_offset.try_into().unwrap_or(u32::MAX),
    })
    .collect()
}

/// Split text recursively (paragraphs → fixed windows) native — mirrors the
/// JS `splitRecursive` (`packages/ingest/src/splitters.ts`). Same default
/// idiom as `split_fixed_native`: chunk_size 1200, overlap 100 (overlap only
/// applies inside the oversized-paragraph fallback).
#[napi]
pub fn split_recursive_native(
    text: String,
    chunk_size: Option<u32>,
    overlap: Option<u32>,
) -> Vec<SplitChunkResult> {
    core_splitters::split_recursive(
        &text,
        chunk_size.unwrap_or(1200) as usize,
        overlap.unwrap_or(100) as usize,
    )
    .into_iter()
    .map(|c| SplitChunkResult {
        id: c.id,
        text: c.text,
        start_offset: c.start_offset.try_into().unwrap_or(u32::MAX),
        end_offset: c.end_offset.try_into().unwrap_or(u32::MAX),
    })
    .collect()
}

/// Shared-token counts for memory importance scoring (v1.2.0-demo1).
/// `tokens[i]` = sorted unique vocab-ids of entry i; `group[i]` = canonical
/// index of the first entry sharing entry i's id. Returns per-entry counts of
/// other-group entries whose token overlap exceeds 30% of entry i's tokens.
/// Float comparison matches JS IEEE-754 semantics exactly.
#[napi]
pub fn shared_counts_native(tokens: Vec<Vec<u32>>, group: Vec<u32>) -> Vec<u32> {
    core_importance::shared_counts(&tokens, &group)
}

/// Per-entry counts of entries whose Jaccard similarity exceeds `threshold`
/// (strict `>`, matching `shared_counts_native`'s idiom) for memory
/// compaction. JS export: `jaccardCountsFlat(tokenIds, offsets, uniqueCounts,
/// threshold)` -> number[], where the first three arguments are ONE flat
/// Uint32Array each (pass plain `number[]` — napi converts it to the
/// `Vec<u32>` parameters; a `Uint32Array` also converts, at a copy) instead
/// of `number[][]`:
/// - `tokenIds` holds every entry's sorted-unique vocab-ids back-to-back;
/// - `offsets[i]..offsets[i + 1]` is entry i's span (`offsets.length` is
///   `uniqueCounts.length + 1`, starting at 0);
/// - `uniqueCounts[i]` is entry i's span length.
/// Semantics (incl. empty-set parity with compact.ts `jaccardSimilarity`)
/// live in the core `jaccard_counts_flat` (lib.rs). Invalid layout ->
/// zeros of length `uniqueCounts.length` (never throws/panics), so the JS
/// side can validate length and fall back like it does for
/// `sharedCountsNative`. A non-finite `threshold` is sanitized to 0.3 (the
/// shared-counts boundary), mirroring this module's k1/b sanitization.
#[napi]
pub fn jaccard_counts_flat(
    token_ids: Vec<u32>,
    offsets: Vec<u32>,
    unique_counts: Vec<u32>,
    threshold: f64,
) -> Vec<u32> {
    let threshold = if threshold.is_finite() {
        threshold
    } else {
        0.3
    };
    crate::jaccard_counts_flat(&token_ids, &offsets, &unique_counts, threshold)
}

/// Directed Jaccard-threshold adjacency for `deduplicate` / `groupSimilar`:
/// `edges[i * n + j] == 1` iff `jaccard(entry_i, entry_j) >= threshold`
/// (i != j; diagonal 0), `n = uniqueCounts.length`. JS export:
/// `jaccardAdjacencyFlat(tokenIds, offsets, uniqueCounts, threshold)` ->
/// QueryResult-shaped `{ ids, scores }` where `scores` is a Float32Array
/// mirror of the 0/1 adjacency bytes (the crate's established flat-return
/// idiom — see `rrf_fuse`/`vector_search`): row i, column j at
/// `scores[i * n + j]`. There is no per-destination id list for a matrix,
/// so `ids` carries the row indices `0..n` for convenience. `>=` matches
/// both TS callers (`dedupThreshold` default 0.9, `mergeThreshold` default
/// 0.7); layout/semantics in the core `jaccard_adjacency_flat` (lib.rs).
/// Invalid layout or a `scores` length mismatch must never reach JS: the
/// result is zero-filled with the `uniqueCounts.length²` shape preserved.
/// Non-finite `threshold` sanitizes to 0.7 (merge default), same idiom as
/// `jaccard_counts_flat` above but at this function's caller boundary.
/// Note the O(n²) return: n = 5000 already means a 25M-element Float32Array
/// (~100 MB) — callers must bound n before crossing.
#[napi]
pub fn jaccard_adjacency_flat(
    token_ids: Vec<u32>,
    offsets: Vec<u32>,
    unique_counts: Vec<u32>,
    threshold: f64,
) -> QueryResult {
    let n = unique_counts.len();
    let threshold = if threshold.is_finite() {
        threshold
    } else {
        0.7
    };
    let edges = crate::jaccard_adjacency_flat(&token_ids, &offsets, &unique_counts, threshold);
    let ids: Vec<u32> = (0..n as u32).collect();
    QueryResult {
        ids: ids.into(),
        scores: edges
            .into_iter()
            .map(f32::from)
            .collect::<Vec<f32>>()
            .into(),
    }
}
