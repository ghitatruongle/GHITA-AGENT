//! Line-range containment parent search — pure numeric core for the TS
//! caller `buildHierarchy` in `packages/agents/src/checker/astLock.ts`
//! (lines 22-97).
//!
//! What was ported, and why only this:
//! - The two nested scans in that function — definition-into-definition
//!   parents (astLock.ts:37-60) and reference-into-definition parents
//!   (astLock.ts:81-94) — are pure loops over `(startLine, endLine)` pairs.
//!   They touch no names, scopes, nodeText, IO, or other state, so they
//!   cross napi as two flat `Int32Array`s (no object/tree serialisation).
//! - The rest of `buildHierarchy` stays in TS on purpose: sorting the
//!   definitions by descending size (astLock.ts:31-35), linking children
//!   and `parentName` (56-59), collecting roots (62-68), and building
//!   scope strings (70-79, 92) are name/string work that would force the
//!   whole symbol tree across the boundary for no win.
//! - `computeSemanticHash` (astLock.ts:99-102) is NOT ported: it already
//!   delegates to Node `crypto` (native OpenSSL) and nodeText is a large
//!   string, so there is no JS-loop win and no sha2 dep in this crate.
//!
//! Contract (mirrors the JS scans exactly):
//! - For each child span `c`, the parent is the candidate span with the
//!   SMALLEST `endLine - startLine` such that
//!   `c.startLine >= cand.startLine && c.endLine <= cand.endLine`.
//!   Both bounds are inclusive: a span contains itself, and equal spans
//!   contain each other.
//! - Ties on size keep the FIRST candidate in scan order (strict `<`
//!   when updating the best size). Callers scan in descending-size
//!   order, so a tie winner is the one seen earlier in that order — the
//!   caller must pass candidates in exactly that JS iteration order.
//! - No containing candidate -> `-1` (JS `bestParent = null`).
//! - Self-matches: the definition scan skips `i == j` (a definition is
//!   never its own parent); the reference scan has no self to skip
//!   (references are not in the candidate list).
//! - Lines are taken as `i32` (JS numbers are f64; tag lines come from
//!   real parsers and fit i32, and the binding reads `Int32Array`).
//!   Negative/inverted spans behave like the JS subtraction arithmetic.
//!
//! Conventions follow the sibling flat cores in `retrieval`
//! (`cosine_batch_flat` / `jaccard_*_flat`): flat typed arrays in,
//! flat typed array out, fail-soft on ragged input instead of panicking
//! across napi.
//!
//! Caller (next session, not wired here): `buildHierarchy` in
//! astLock.ts replaces its lines 37-60 and 85-91 with one call carrying
//! the sorted definitions' starts/ends (Int32Array), the same arrays
//! for children, and the references' starts/ends; it then links
//! children/parents and scopes in TS from the returned indices.

/// The Rust twin of the JS `bestSize = Infinity` sentinel: the first
/// containing candidate always wins, later ones must be strictly smaller.
const NO_BEST: i32 = i32::MAX;

/// Core scan shared by both JS loops. `children`/`candidates` are
/// `(start, end)` pairs zipped by the caller.
#[inline]
fn smallest_container(child: (i32, i32), candidates: &[(i32, i32)], skip: Option<usize>) -> i32 {
    let (c_start, c_end) = child;
    let mut best: i32 = -1;
    let mut best_size = NO_BEST;
    for (i, &(start, end)) in candidates.iter().enumerate() {
        if skip == Some(i) {
            continue;
        }
        let size = end.wrapping_sub(start);
        if c_start >= start && c_end <= end && size < best_size {
            best = i as i32;
            best_size = size;
        }
    }
    best
}

/// Parents for the definition scan (astLock.ts:37-60): for every
/// definition (in the given order), the index of its smallest containing
/// definition, or `-1` for a root. A definition never parents itself —
/// matching the JS `if (i === j) continue` guard, the diagonal is
/// skipped even when a span trivially contains itself.
///
/// Fail-soft ragged input: if `starts`/`ends` lengths differ, only the
/// zipped prefix (`min(len)`) is considered and the result has that
/// length — never panics across napi.
pub fn definition_parents_flat(starts: &[i32], ends: &[i32]) -> Vec<i32> {
    let spans: Vec<(i32, i32)> = starts.iter().copied().zip(ends.iter().copied()).collect();
    let mut out = Vec::with_capacity(spans.len());
    for (j, &child) in spans.iter().enumerate() {
        out.push(smallest_container(child, &spans, Some(j)));
    }
    out
}

/// Parents for the reference scan (astLock.ts:81-94): for every reference
/// span, the index of its smallest containing definition, or `-1` when no
/// definition contains it (JS then uses the bare name as the scope).
/// References are not candidates, so there is no self-skip.
///
/// Fail-soft ragged input: definitions are the zipped prefix of
/// `def_starts`/`def_ends`; children are the zipped prefix of
/// `starts`/`ends`; the result length follows the child prefix.
pub fn reference_parents_flat(
    starts: &[i32],
    ends: &[i32],
    def_starts: &[i32],
    def_ends: &[i32],
) -> Vec<i32> {
    let defs: Vec<(i32, i32)> = def_starts
        .iter()
        .copied()
        .zip(def_ends.iter().copied())
        .collect();
    starts
        .iter()
        .copied()
        .zip(ends.iter().copied())
        .map(|child| smallest_container(child, &defs, None))
        .collect()
}

// ---------------------------------------------------------------------------
// Tests — JS oracles mirroring astLock.ts:37-60 and 81-94 literally.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    // Literal transcription of the JS definition scan (astLock.ts:37-60),
    // operating on (start, end) pairs in the given (descending-size) order.
    fn js_definition_parents(spans: &[(i32, i32)]) -> Vec<i32> {
        let mut out = Vec::with_capacity(spans.len());
        for j in 0..spans.len() {
            let (cs, ce) = spans[j];
            let mut best: i32 = -1;
            let mut best_size = i32::MAX; // JS Infinity
            for i in 0..spans.len() {
                if i == j {
                    continue;
                }
                let (s, e) = spans[i];
                let size = e - s;
                if cs >= s && ce <= e && size < best_size {
                    best = i as i32;
                    best_size = size;
                }
            }
            out.push(best);
        }
        out
    }

    // Literal transcription of the JS reference scan (astLock.ts:85-91).
    fn js_reference_parents(children: &[(i32, i32)], defs: &[(i32, i32)]) -> Vec<i32> {
        children
            .iter()
            .map(|&(cs, ce)| {
                let mut best: i32 = -1;
                let mut best_size = i32::MAX;
                for (i, &(s, e)) in defs.iter().enumerate() {
                    let size = e - s;
                    if cs >= s && ce <= e && size < best_size {
                        best = i as i32;
                        best_size = size;
                    }
                }
                best
            })
            .collect()
    }

    fn split(spans: &[(i32, i32)]) -> (Vec<i32>, Vec<i32>) {
        (
            spans.iter().map(|s| s.0).collect(),
            spans.iter().map(|s| s.1).collect(),
        )
    }

    #[test]
    fn hierarchy_nested_class_method_fixture() {
        // Mirrors wave2c-pure.test.ts "buildHierarchy nests methods under
        // classes": Foo(1,20) contains bar(5,10); reference use(6,6) lands
        // in bar. Definitions arrive size-descending: Foo, bar.
        let defs = [(1, 20), (5, 10)];
        let (ds, de) = split(&defs);
        assert_eq!(definition_parents_flat(&ds, &de), vec![-1, 0]);
        assert_eq!(reference_parents_flat(&[6], &[6], &ds, &de), vec![1]);
    }

    #[test]
    fn hierarchy_smallest_container_wins_not_first() {
        // Three nested spans, size-descending order (outer..inner). The
        // innermost child's parent must be the middle span (size 9), not
        // the outer one (size 99) that also contains it.
        let defs = [(1, 100), (10, 19), (12, 15)];
        let (ds, de) = split(&defs);
        assert_eq!(definition_parents_flat(&ds, &de), vec![-1, 0, 1]);
    }

    #[test]
    fn hierarchy_equal_spans_tie_breaks_to_first_in_scan_order() {
        // JS updates only on strict `<`, so with two identical spans the
        // SECOND one (still first-scanned as a candidate for index 0)
        // parents the FIRST, while index 1 sees only index 0... and
        // index 0 parents index 1. Both directions pin the tie rule:
        // earliest candidate of the minimal size wins.
        let defs = [(5, 9), (5, 9), (6, 8)];
        let (ds, de) = split(&defs);
        // 0 -> candidate 1 (size 4, contains) ; 1 -> candidate 0 (size 4);
        // 2 (size 2) contained by both 0 and 1 (size 4) -> first, index 0.
        assert_eq!(definition_parents_flat(&ds, &de), vec![1, 0, 0]);
    }

    #[test]
    fn hierarchy_inclusive_bounds_and_self_skip() {
        // A span contains itself, but the definition scan skips i == j, so
        // a lone definition is a root (-1) even though it contains itself.
        assert_eq!(definition_parents_flat(&[3], &[7]), vec![-1]);
        // Shared edges count as contained (>= / <=, not > / <): child
        // (5,9) touches both edges of parent (5,9) and is still nested.
        let defs = [(5, 9), (5, 9)];
        let (ds, de) = split(&defs);
        assert_eq!(definition_parents_flat(&ds, &de), vec![1, 0]);
        // Reference strictly outside every definition -> -1 (bare scope).
        assert_eq!(reference_parents_flat(&[0], &[4], &ds, &de), vec![-1]);
        // Reference exactly on the definition edges -> contained.
        assert_eq!(reference_parents_flat(&[5], &[9], &ds, &de), vec![0]);
    }

    #[test]
    fn hierarchy_disjoint_and_partial_overlap_are_roots() {
        // Disjoint spans parent nobody; partially overlapping spans (cross
        // edges) contain nothing because BOTH bounds must hold.
        let defs = [(1, 4), (10, 20), (18, 30)];
        let (ds, de) = split(&defs);
        assert_eq!(definition_parents_flat(&ds, &de), vec![-1, -1, -1]);
        // Reference spanning the seam (15..25) is inside neither.
        assert_eq!(reference_parents_flat(&[15], &[25], &ds, &de), vec![-1]);
    }

    #[test]
    fn hierarchy_empty_inputs() {
        assert!(definition_parents_flat(&[], &[]).is_empty());
        assert!(reference_parents_flat(&[], &[], &[1], &[9]).is_empty());
        // No definitions at all: every reference is parentless.
        assert_eq!(
            reference_parents_flat(&[2, 3], &[4, 5], &[], &[]),
            vec![-1, -1]
        );
    }

    #[test]
    fn hierarchy_ragged_arrays_use_zipped_prefix() {
        // starts longer than ends: only the prefix (2 spans) is scanned.
        assert_eq!(definition_parents_flat(&[1, 5, 9], &[20, 10]), vec![-1, 0]);
        // Def arrays ragged (defs prefix [(1,20)]) and child arrays ragged
        // (starts has 2 entries, ends 1 -> one child).
        assert_eq!(
            reference_parents_flat(&[6, 6], &[6], &[1, 5], &[20]),
            vec![0]
        );
    }

    #[test]
    fn hierarchy_negative_and_inverted_spans_match_js_arithmetic() {
        // JS sizes are plain subtraction (endLine - startLine), so an
        // inverted span has NEGATIVE size and wins any containment it
        // satisfies; the Rust core uses the same wrapping subtraction.
        // Spans in size-sorted order are caller business — here we only
        // pin that the scan arithmetic matches JS on odd inputs.
        let defs = [(10, 5), (6, 9)]; // sizes -5, 3
        let (ds, de) = split(&defs);
        assert_eq!(
            definition_parents_flat(&ds, &de),
            js_definition_parents(&defs)
        );
        assert_eq!(
            reference_parents_flat(&[7], &[8], &ds, &de),
            js_reference_parents(&[(7, 8)], &defs)
        );
    }

    #[test]
    fn hierarchy_randomized_parity_with_js_oracle() {
        // Deterministic LCG fuzz (same spirit as retrieval's jaccard fuzz):
        // 40 rounds, up to 40 definitions + 40 references, spans drawn
        // from a 200-line file, then definitions sorted by descending
        // size with a STABLE sort exactly like JS Array.prototype.sort
        // (stable since ES2019) before scanning.
        let mut s: u32 = 0x2545_F491;
        let mut rnd = move || {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (s >> 8) as usize
        };
        for round in 0..40 {
            let n_def = 1 + rnd() % 40;
            let mut defs: Vec<(i32, i32)> = Vec::with_capacity(n_def);
            for _ in 0..n_def {
                let a = 1 + (rnd() % 200) as i32;
                let b = a + (rnd() % 60) as i32;
                defs.push((a, b));
            }
            // Stable descending-size sort == JS sort((a,b) => sizeB - sizeA).
            defs.sort_by(|x, y| (y.1 - y.0).cmp(&(x.1 - x.0)));

            let n_ref = rnd() % 40;
            let refs: Vec<(i32, i32)> = (0..n_ref)
                .map(|_| {
                    let a = 1 + (rnd() % 200) as i32;
                    (a, a + (rnd() % 20) as i32)
                })
                .collect();

            let (ds, de) = split(&defs);
            let (rs, re) = split(&refs);
            assert_eq!(
                definition_parents_flat(&ds, &de),
                js_definition_parents(&defs),
                "round {round} definitions"
            );
            assert_eq!(
                reference_parents_flat(&rs, &re, &ds, &de),
                js_reference_parents(&refs, &defs),
                "round {round} references"
            );
        }
    }
}
