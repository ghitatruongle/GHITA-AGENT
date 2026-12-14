//! ghita-codegraph — PageRank, Traversal, Cycles & Blast Radius + AST
//! Flat CSR Graph computations in native Rust:
//! - PageRank (power iteration with dangling mass distribution)
//! - Callers / Callees BFS graph traversal
//! - Blast Radius transitive impact analysis
//! - Tarjan's Strongly Connected Components (SCC) for Cycle Detection
//! - Tree-sitter AST symbol & import parsing
//! - Line-range containment parent search for hierarchy building
//!   (`hierarchy.rs`; numeric core for `buildHierarchy` in
//!   `packages/agents/src/checker/astLock.ts`)

pub mod ast;
pub mod hierarchy;

#[cfg(feature = "addon")]
mod napi;

use std::collections::{HashSet, VecDeque};

/// CSR graph: flat edge arrays (index-aligned).
#[derive(Debug, Clone)]
pub struct CsrGraph {
    pub from: Vec<u32>,
    pub to: Vec<u32>,
    pub weight: Vec<f32>,
}

/// Blast radius result containing directly and transitively impacted nodes.
#[derive(Debug, Clone, PartialEq)]
pub struct BlastRadiusResult {
    pub direct_dependents: Vec<u32>,
    pub transitive_dependents: Vec<u32>,
    pub total_impacted_count: usize,
    pub impact_score: f32,
}

/// Zip-prefix policy for mismatched `from`/`to` lengths (chosen uniformly
/// for pagerank/callers/callees/find_cycles): iterate
/// `from.iter().zip(&to)` so only complete pairs are edges and the excess
/// tail of the longer array is dropped. `from`/`to` arrive as separate JS
/// arrays through napi and a caller bug can desync them; indexing `to` by
/// `from.len()` panicked (abort across the FFI boundary). Zip-truncation
/// keeps every binding infallible and matches the zip-prefix graph, so no
/// napi-side validation/error surface is needed. `weight` is untouched:
/// a short weight array defaults to 1.0 per edge and excess weights are
/// ignored, exactly as before.
macro_rules! edge_pairs {
    ($edges:expr) => {
        $edges.from.iter().zip($edges.to.iter())
    };
}

/// Hard ceiling on the node count `pagerank` will allocate for. `n` arrives
/// from JS (a u32), so an adversarial/buggy caller could otherwise force
/// multi-GB `vec![...; n]` allocations (3 arrays × 4 bytes × n) and OOM the
/// sidecar before any edge is even looked at. 4M nodes ≈ 48 MB of rank
/// buffers — far above any real repo graph — and past the ceiling the
/// function degrades to an empty result (callers already treat "no ranks"
/// as "no data", never as a crash). The napi wrapper mirrors this cap so
/// the edge arrays are not copied for a request that will be refused.
pub const MAX_PAGERANK_NODES: usize = 4_000_000;

/// PageRank (power iteration) with dangling-mass distribution.
pub fn pagerank(n: usize, edges: &CsrGraph, damping: f32, iterations: usize) -> Vec<f32> {
    if n == 0 || n > MAX_PAGERANK_NODES {
        return Vec::new();
    }
    let mut out_weight = vec![0.0f32; n];
    for (i, (&from, _)) in edge_pairs!(edges).enumerate() {
        if (from as usize) < n {
            out_weight[from as usize] += edges.weight.get(i).copied().unwrap_or(1.0);
        }
    }

    let base = (1.0 - damping) / n as f32;
    let mut rank = vec![1.0 / n as f32; n];
    let mut next = vec![0.0f32; n];

    for _ in 0..iterations {
        next.fill(base);
        // Dangling mass → distributed uniformly.
        let mut dangling_mass = 0.0f32;
        for i in 0..n {
            if out_weight[i] == 0.0 {
                dangling_mass += rank[i];
            }
        }
        let dangling_share = (damping * dangling_mass) / n as f32;

        for (i, (&from, &to)) in edge_pairs!(edges).enumerate() {
            let from = from as usize;
            let to = to as usize;
            if from < n && to < n {
                let w = edges.weight.get(i).copied().unwrap_or(1.0);
                let out = out_weight[from].max(1e-9);
                next[to] += damping * rank[from] * w / out;
            }
        }
        if dangling_share > 0.0 {
            for next_rank in next.iter_mut() {
                *next_rank += dangling_share;
            }
        }
        rank.copy_from_slice(&next);
    }
    rank
}

/// Find all callers (reverse dependencies) of a given node via BFS.
/// An edge `from -> to` means `from` calls/depends on `to`.
/// Callers of `target` are nodes that have paths leading to `target`.
pub fn callers(target: u32, edges: &CsrGraph, max_depth: usize) -> Vec<u32> {
    // Build reverse adjacency list: to -> Vec<from>
    let mut rev_adj: std::collections::HashMap<u32, Vec<u32>> = std::collections::HashMap::new();
    for (&from, &to) in edge_pairs!(edges) {
        rev_adj.entry(to).or_default().push(from);
    }

    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<(u32, usize)> = VecDeque::new();

    visited.insert(target);
    queue.push_back((target, 0));

    let mut result: Vec<u32> = Vec::new();

    while let Some((node, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        if let Some(parents) = rev_adj.get(&node) {
            for &p in parents {
                if visited.insert(p) {
                    result.push(p);
                    queue.push_back((p, depth + 1));
                }
            }
        }
    }

    result
}

/// Find all callees (forward dependencies) of a given node via BFS.
/// Callees of `source` are nodes reachable from `source`.
pub fn callees(source: u32, edges: &CsrGraph, max_depth: usize) -> Vec<u32> {
    // Build forward adjacency list: from -> Vec<to>
    let mut fwd_adj: std::collections::HashMap<u32, Vec<u32>> = std::collections::HashMap::new();
    for (&from, &to) in edge_pairs!(edges) {
        fwd_adj.entry(from).or_default().push(to);
    }

    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<(u32, usize)> = VecDeque::new();

    visited.insert(source);
    queue.push_back((source, 0));

    let mut result: Vec<u32> = Vec::new();

    while let Some((node, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        if let Some(children) = fwd_adj.get(&node) {
            for &c in children {
                if visited.insert(c) {
                    result.push(c);
                    queue.push_back((c, depth + 1));
                }
            }
        }
    }

    result
}

/// Compute blast radius (transitive caller impact) for a set of modified nodes.
pub fn blast_radius(
    modified: &[u32],
    edges: &CsrGraph,
    total_nodes: usize,
    max_depth: usize,
) -> BlastRadiusResult {
    let mut direct_set: HashSet<u32> = HashSet::new();
    let mut all_impacted_set: HashSet<u32> = HashSet::new();

    for &mod_node in modified {
        let direct = callers(mod_node, edges, 1);
        for d in direct {
            if !modified.contains(&d) {
                direct_set.insert(d);
            }
        }

        let all_callers = callers(mod_node, edges, max_depth);
        for c in all_callers {
            if !modified.contains(&c) {
                all_impacted_set.insert(c);
            }
        }
    }

    let mut direct_dependents: Vec<u32> = direct_set.into_iter().collect();
    direct_dependents.sort_unstable();

    let mut transitive_dependents: Vec<u32> = all_impacted_set
        .iter()
        .filter(|id| !direct_dependents.contains(id))
        .copied()
        .collect();
    transitive_dependents.sort_unstable();

    let total_impacted_count = direct_dependents.len() + transitive_dependents.len();
    let impact_score = if total_nodes > 0 {
        (total_impacted_count as f32) / (total_nodes as f32)
    } else {
        0.0
    };

    BlastRadiusResult {
        direct_dependents,
        transitive_dependents,
        total_impacted_count,
        impact_score,
    }
}

/// Tarjan's algorithm for finding Strongly Connected Components (cycles) in a
/// directed graph. Iterative via an explicit frame stack — the recursive form
/// overflowed the thread stack on very deep dependency chains.
pub fn find_cycles(n: usize, edges: &CsrGraph) -> Vec<Vec<u32>> {
    let mut adj: Vec<Vec<u32>> = vec![Vec::new(); n];
    for (&from, &to) in edge_pairs!(edges) {
        let from = from as usize;
        if from < n {
            adj[from].push(to);
        }
    }

    struct Frame {
        node: u32,
        child_idx: usize,
    }

    let mut indices = vec![-1i32; n];
    let mut lowlinks = vec![-1i32; n];
    let mut on_stack = vec![false; n];
    let mut stack: Vec<u32> = Vec::new();
    let mut index = 0i32;
    let mut sccs: Vec<Vec<u32>> = Vec::new();
    let mut call_stack: Vec<Frame> = Vec::new();

    for start in 0..n as u32 {
        if indices[start as usize] != -1 {
            continue;
        }
        // "Enter" the start node.
        indices[start as usize] = index;
        lowlinks[start as usize] = index;
        index += 1;
        stack.push(start);
        on_stack[start as usize] = true;
        call_stack.push(Frame {
            node: start,
            child_idx: 0,
        });

        while let Some(frame) = call_stack.last_mut() {
            let u = frame.node;
            let u_idx = u as usize;

            if frame.child_idx < adj[u_idx].len() {
                let v = adj[u_idx][frame.child_idx];
                frame.child_idx += 1;
                let v_idx = v as usize;
                if v_idx >= indices.len() {
                    continue;
                }
                if indices[v_idx] == -1 {
                    // Recurse into v.
                    indices[v_idx] = index;
                    lowlinks[v_idx] = index;
                    index += 1;
                    stack.push(v);
                    on_stack[v_idx] = true;
                    call_stack.push(Frame {
                        node: v,
                        child_idx: 0,
                    });
                } else if on_stack[v_idx] {
                    lowlinks[u_idx] = lowlinks[u_idx].min(indices[v_idx]);
                }
            } else {
                // All children processed — "return" from u.
                call_stack.pop();
                if let Some(parent) = call_stack.last() {
                    let p_idx = parent.node as usize;
                    lowlinks[p_idx] = lowlinks[p_idx].min(lowlinks[u_idx]);
                }

                if lowlinks[u_idx] == indices[u_idx] {
                    let mut scc = Vec::new();
                    while let Some(w) = stack.pop() {
                        on_stack[w as usize] = false;
                        scc.push(w);
                        if w == u {
                            break;
                        }
                    }
                    // An SCC is a cycle if it has >1 node, or a single node with self-loop.
                    if scc.len() > 1 || (scc.len() == 1 && adj[u_idx].contains(&u)) {
                        scc.reverse();
                        sccs.push(scc);
                    }
                }
            }
        }
    }

    sccs
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn chain_graph(n: usize) -> CsrGraph {
        let mut from = Vec::new();
        let mut to = Vec::new();
        let mut weight = Vec::new();
        for i in 1..n {
            from.push(i as u32);
            to.push((i - 1) as u32);
            weight.push(1.0);
        }
        CsrGraph { from, to, weight }
    }

    #[test]
    fn ranks_sum_to_one() {
        let n = 1000;
        let edges = chain_graph(n);
        let rank = pagerank(n, &edges, 0.85, 30);
        let sum: f32 = rank.iter().sum();
        assert!((sum - 1.0).abs() < 0.01, "sum={sum}");
    }

    #[test]
    fn single_node_graph() {
        let rank = pagerank(
            1,
            &CsrGraph {
                from: vec![],
                to: vec![],
                weight: vec![],
            },
            0.85,
            10,
        );
        assert_eq!(rank.len(), 1);
        assert!((rank[0] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn empty_graph_is_safe() {
        let rank = pagerank(
            0,
            &CsrGraph {
                from: vec![],
                to: vec![],
                weight: vec![],
            },
            0.85,
            5,
        );
        assert!(rank.is_empty());
    }

    /// Allocation ceiling regression: `n` comes from JS, so a huge n must
    /// be refused BEFORE any vec![...; n] allocation happens (previously a
    /// u32::MAX node count meant multi-GB rank buffers / OOM in the
    /// sidecar). The refusal is an empty result, never a panic/abort.
    #[test]
    fn absurd_node_count_is_refused_without_allocation() {
        let edges = CsrGraph {
            from: vec![],
            to: vec![],
            weight: vec![],
        };
        let rank = pagerank(MAX_PAGERANK_NODES + 1, &edges, 0.85, 5);
        assert!(rank.is_empty(), "over-ceiling n must be refused empty");
        let rank_huge = pagerank(u32::MAX as usize, &edges, 0.85, 5);
        assert!(rank_huge.is_empty(), "u32::MAX n must be refused empty");
    }

    #[test]
    fn callers_and_callees_traversal() {
        // 2 calls 1, 1 calls 0
        let edges = CsrGraph {
            from: vec![2, 1],
            to: vec![1, 0],
            weight: vec![1.0, 1.0],
        };

        // Callers of 0: [1, 2]
        let c0 = callers(0, &edges, 5);
        assert_eq!(c0, vec![1, 2]);

        // Callees of 2: [1, 0]
        let c2 = callees(2, &edges, 5);
        assert_eq!(c2, vec![1, 0]);
    }

    #[test]
    fn blast_radius_calculation() {
        let edges = CsrGraph {
            from: vec![2, 1, 3],
            to: vec![1, 0, 1],
            weight: vec![1.0, 1.0, 1.0],
        };

        let res = blast_radius(&[0], &edges, 4, 5);
        // Direct caller of 0 is 1. Transitive callers of 0 are 2, 3.
        assert_eq!(res.direct_dependents, vec![1]);
        assert_eq!(res.transitive_dependents, vec![2, 3]);
        assert_eq!(res.total_impacted_count, 3);
        assert_eq!(res.impact_score, 0.75);
    }

    #[test]
    fn tarjan_cycle_detection() {
        // 0 -> 1 -> 2 -> 0 (cycle of 3)
        let edges = CsrGraph {
            from: vec![0, 1, 2],
            to: vec![1, 2, 0],
            weight: vec![1.0, 1.0, 1.0],
        };

        let cycles = find_cycles(3, &edges);
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0], vec![0, 1, 2]);
    }

    /// Regression: `from`/`to` desynced through napi must not panic any of
    /// the four traversal kernels — they all see the zip-prefix graph
    /// (complete pairs only, excess tail dropped).
    #[test]
    fn mismatched_edge_lengths_use_zip_prefix() {
        // from longer than to: pairs (2->1), (1->0); the 99 tail is dropped.
        let long_from = CsrGraph {
            from: vec![2, 1, 99],
            to: vec![1, 0],
            weight: vec![1.0, 1.0, 1.0],
        };
        let zip_from = CsrGraph {
            from: vec![2, 1],
            to: vec![1, 0],
            weight: vec![1.0, 1.0],
        };
        assert_eq!(callers(0, &long_from, 5), callers(0, &zip_from, 5));
        assert_eq!(callees(2, &long_from, 5), callees(2, &zip_from, 5));
        assert_eq!(
            pagerank(3, &long_from, 0.85, 10),
            pagerank(3, &zip_from, 0.85, 10)
        );
        assert_eq!(find_cycles(3, &long_from), find_cycles(3, &zip_from));

        // to longer than from: pairs (0->1), the 2 tail is dropped — the
        // 0->1->2->0 cycle is broken, so no cycle is reported.
        let long_to = CsrGraph {
            from: vec![0],
            to: vec![1, 2],
            weight: vec![1.0, 1.0],
        };
        assert_eq!(callees(0, &long_to, 5), vec![1]);
        assert!(find_cycles(3, &long_to).is_empty());
        let rank = pagerank(3, &long_to, 0.85, 10);
        assert_eq!(rank.len(), 3);
        assert!(rank.iter().all(|r| r.is_finite()));
    }
}
