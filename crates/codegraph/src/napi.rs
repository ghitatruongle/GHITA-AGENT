//! ghita-codegraph — napi bindings
//! PageRank over CSR arrays, AST extraction, Callers/Callees traversal,
//! Blast Radius computation, and Tarjan Cycle Detection.
#![expect(dead_code)]

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rayon::prelude::*;

use crate::ast::{parse_file as core_parse_file, FileParse, SymbolInfo};
use crate::hierarchy::{
    definition_parents_flat as core_definition_parents_flat,
    reference_parents_flat as core_reference_parents_flat,
};
use crate::{
    blast_radius as core_blast_radius, callees as core_callees, callers as core_callers,
    find_cycles as core_find_cycles, pagerank as core_pagerank, CsrGraph, MAX_PAGERANK_NODES,
};

/// PageRank over CSR edge arrays. `from`/`to` are index-aligned.
#[napi]
pub fn pagerank(
    n: u32,
    from: Uint32Array,
    to: Uint32Array,
    weight: Float32Array,
    damping: Option<f64>,
    iterations: Option<u32>,
) -> Float32Array {
    // Refuse absurd node counts BEFORE copying the edge arrays (the core
    // applies the same cap to its own allocations).
    if n as usize > MAX_PAGERANK_NODES {
        return Vec::new().into();
    }
    let mut w = Vec::with_capacity(from.len());
    for i in 0..from.len() {
        w.push(weight.get(i).copied().unwrap_or(1.0));
    }
    let graph = CsrGraph {
        from: from.to_vec(),
        to: to.to_vec(),
        weight: w,
    };
    core_pagerank(
        n as usize,
        &graph,
        damping.unwrap_or(0.85) as f32,
        iterations.unwrap_or(30) as usize,
    )
    .into()
}

/// Find callers of a node in CSR graph.
#[napi]
pub fn callers(
    target: u32,
    from: Uint32Array,
    to: Uint32Array,
    max_depth: Option<u32>,
) -> Uint32Array {
    let graph = CsrGraph {
        from: from.to_vec(),
        to: to.to_vec(),
        weight: Vec::new(),
    };
    let res = core_callers(target, &graph, max_depth.unwrap_or(10) as usize);
    res.into()
}

/// Find callees of a node in CSR graph.
#[napi]
pub fn callees(
    source: u32,
    from: Uint32Array,
    to: Uint32Array,
    max_depth: Option<u32>,
) -> Uint32Array {
    let graph = CsrGraph {
        from: from.to_vec(),
        to: to.to_vec(),
        weight: Vec::new(),
    };
    let res = core_callees(source, &graph, max_depth.unwrap_or(10) as usize);
    res.into()
}

#[napi(object)]
pub struct NapiBlastRadiusResult {
    pub direct_dependents: Vec<u32>,
    pub transitive_dependents: Vec<u32>,
    pub total_impacted_count: u32,
    pub impact_score: f64,
}

/// Compute blast radius of modified nodes.
#[napi]
pub fn blast_radius(
    modified: Vec<u32>,
    from: Uint32Array,
    to: Uint32Array,
    total_nodes: u32,
    max_depth: Option<u32>,
) -> NapiBlastRadiusResult {
    let graph = CsrGraph {
        from: from.to_vec(),
        to: to.to_vec(),
        weight: Vec::new(),
    };
    let res = core_blast_radius(
        &modified,
        &graph,
        total_nodes as usize,
        max_depth.unwrap_or(10) as usize,
    );
    NapiBlastRadiusResult {
        direct_dependents: res.direct_dependents,
        transitive_dependents: res.transitive_dependents,
        total_impacted_count: res.total_impacted_count as u32,
        impact_score: res.impact_score as f64,
    }
}

/// Find dependency cycles in graph (Tarjan SCC).
#[napi]
pub fn find_cycles(n: u32, from: Uint32Array, to: Uint32Array) -> Vec<Vec<u32>> {
    let graph = CsrGraph {
        from: from.to_vec(),
        to: to.to_vec(),
        weight: Vec::new(),
    };
    core_find_cycles(n as usize, &graph)
}

// ---------------------------------------------------------------------------
// tree-sitter AST extraction (v1.1.1)
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct SymbolSpec {
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub start_line: u32,
    pub end_line: u32,
    pub excerpt: String,
    pub exported: bool,
    pub parameters: Vec<String>,
    pub return_type: Option<String>,
    pub parent: Option<String>,
}

#[napi(object)]
pub struct ImportSpec {
    pub module_specifier: String,
    pub named_imports: Vec<String>,
    pub default_import: Option<String>,
    pub namespace_import: Option<String>,
    pub is_type_only: bool,
    pub line: u32,
}

#[napi(object)]
pub struct EdgeSpecRecord {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub weight: f64,
    pub line: u32,
}

#[napi(object)]
pub struct FileSpec {
    pub file_path: String,
    pub content: String,
}

#[napi(object)]
pub struct FileParseResult {
    pub file_path: String,
    pub symbols: Vec<SymbolSpec>,
    pub imports: Vec<ImportSpec>,
    pub edges: Vec<EdgeSpecRecord>,
}

fn to_specs(out: &FileParse) -> (Vec<SymbolSpec>, Vec<ImportSpec>, Vec<EdgeSpecRecord>) {
    let symbols = out
        .symbols
        .iter()
        .map(|s: &SymbolInfo| SymbolSpec {
            kind: s.kind.as_str().to_string(),
            name: s.name.clone(),
            qualified_name: s.qualified_name.clone(),
            start_line: s.start_line,
            end_line: s.end_line,
            excerpt: s.excerpt.clone(),
            exported: s.exported,
            parameters: s.parameters.clone(),
            return_type: s.return_type.clone(),
            parent: s.parent.clone(),
        })
        .collect();
    let imports = out
        .imports
        .iter()
        .map(|i| ImportSpec {
            module_specifier: i.module_specifier.clone(),
            named_imports: i.named_imports.clone(),
            default_import: i.default_import.clone(),
            namespace_import: i.namespace_import.clone(),
            is_type_only: i.is_type_only,
            line: i.line,
        })
        .collect();
    let edges = out
        .edges
        .iter()
        .map(|e| EdgeSpecRecord {
            from: e.from.clone(),
            to: e.to.clone(),
            kind: e.kind.as_str().to_string(),
            weight: e.weight,
            line: e.line,
        })
        .collect();
    (symbols, imports, edges)
}

fn parse_one(spec: &FileSpec) -> FileParseResult {
    let parsed = core_parse_file(&spec.file_path, &spec.content);
    let (symbols, imports, edges) = to_specs(&parsed);
    FileParseResult {
        file_path: parsed.file_path,
        symbols,
        imports,
        edges,
    }
}

/// Parse many files in parallel (rayon).
#[napi]
pub fn parse_files(files: Vec<FileSpec>) -> Vec<FileParseResult> {
    files.par_iter().map(parse_one).collect()
}

// ---------------------------------------------------------------------------
// Line-range hierarchy parents (astLock.ts buildHierarchy scan)
// ---------------------------------------------------------------------------

/// Smallest-containing-parent index per definition (the nested scan at
/// astLock.ts:37-60 in `buildHierarchy`). `starts`/`ends` are the
/// definitions' line spans in scan (descending-size) order; the result
/// aligns index-for-index, `-1` = root. Flat `Int32Array` in/out — the
/// caller links children/scopes in TS from these indices.
#[napi]
pub fn definition_parents_flat(starts: Int32Array, ends: Int32Array) -> Int32Array {
    core_definition_parents_flat(&starts.to_vec(), &ends.to_vec()).into()
}

/// Smallest-containing-definition index per reference (the scan at
/// astLock.ts:81-94). `starts`/`ends` are the references' spans,
/// `def_starts`/`def_ends` the definitions' spans in scan order;
/// `-1` = no containing definition (JS falls back to the bare name).
#[napi]
pub fn reference_parents_flat(
    starts: Int32Array,
    ends: Int32Array,
    def_starts: Int32Array,
    def_ends: Int32Array,
) -> Int32Array {
    core_reference_parents_flat(
        &starts.to_vec(),
        &ends.to_vec(),
        &def_starts.to_vec(),
        &def_ends.to_vec(),
    )
    .into()
}
