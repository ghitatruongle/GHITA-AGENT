//! ghita-secscan — napi bindings
//! Compiled only with `--features addon` (via @napi-rs/cli). Exposes
//! `scanFast` returning findings as Uint32Array (lines + rule indices) +
//! evidence strings — zero JSON string intermediates.
//! Strategy: ONE combined regex with named capture groups (r0..rn) scanned once
//! over the whole buffer (regex crate is fast on long input); line numbers come
//! from a single lockstep `memchr_iter` pass over the newline stream — one
//! continuous SIMD scan for the whole buffer instead of per-match rescans.
//! Exports here are N-API ABI entry points consumed by the JS addon loader at
//! runtime (see @ghita/native-bridge). Within the crate they are unreferenced,
//! so treat dead-code as expected for this module.
#![expect(dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use regex::Regex;

/// A scanner rule passed from JS (pattern sources compile with the regex crate).
#[napi(object)]
pub struct NativeRule {
    pub id: String,
    pub pattern: String,
    pub negative: Option<String>,
}

#[napi(object)]
pub struct ScanResult {
    /// 1-based line numbers (Uint32Array).
    pub lines: Uint32Array,
    /// Indices into the input `rules` array (Uint32Array).
    pub rule_indices: Uint32Array,
    /// Matched evidence strings (parallel to lines/rule_indices).
    pub evidence: Vec<String>,
    /// UTF-8 byte offsets where each match starts (parallel arrays). Additive
    /// in 1.1.5 — lets callers redact exact ranges without re-matching.
    pub match_starts: Uint32Array,
    /// UTF-8 byte offsets one past each match end.
    pub match_ends: Uint32Array,
}

/// Compiled-rules cache keyed by the exact rule set (every pattern +
/// negative, in order, separator-joined). The scanner is called once per
/// file with the same rule set, so recompiling the combined alternation
/// (DFA construction) on every call was a large fixed cost the JS
/// alternation path does not pay (`code.match(combined)` reuses V8's
/// compiled/cached RegExp). Key equality is exact string equality, so a
/// cache hit can never serve a different rule set's regex; matching results
/// are identical, only compilation is skipped. Cache is bounded by
/// rule-set count, not by content.
struct CompiledRules {
    combined: Regex,
    /// Capture index of each named group `r0..rn` (resolved once at compile
    /// time — previously `format!("r{i}")` + name lookup ran per match).
    group_indices: Vec<usize>,
    negatives: Vec<Option<Regex>>,
}

fn rules_cache() -> &'static Mutex<HashMap<String, Arc<CompiledRules>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<CompiledRules>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn compile_rules(rules: &[NativeRule]) -> napi::Result<Arc<CompiledRules>> {
    let mut key = String::new();
    for r in rules {
        key.push_str(&r.pattern);
        key.push('\u{1}');
        key.push_str(r.negative.as_deref().unwrap_or(""));
        key.push('\u{2}');
    }

    if let Ok(cache) = rules_cache().lock() {
        if let Some(hit) = cache.get(&key) {
            return Ok(hit.clone());
        }
    }

    // Compile ONE combined regex: (?<r0>p0)|(?<r1>p1)|...
    let mut combined = String::from("(?:");
    for (i, r) in rules.iter().enumerate() {
        if i > 0 {
            combined.push('|');
        }
        combined.push_str("(?<r");
        combined.push_str(&i.to_string());
        combined.push('>');
        combined.push_str(&r.pattern);
        combined.push(')');
    }
    combined.push(')');
    let combined_re = match Regex::new(&combined) {
        Ok(re) => re,
        Err(e) => {
            // regex crate lacks look-around support: surface the error so the JS fallback takes over.
            return Err(napi::Error::from_reason(format!(
                "secscan: pattern unsupported ({e})"
            )));
        }
    };
    // One slot per rule, in rule order (never filtered): a missing group
    // would otherwise shift every later rule index. Groups are named r{i}
    // above (outer group is non-capturing, so r{i} is capture index i+1);
    // resolve each by name via capture_names() so the mapping stays correct
    // even if the construction changes. capture_names yields group 0 (None)
    // first, then r0, r1, …, so position() == the capture group index.
    let group_indices: Vec<usize> = (0..rules.len())
        .map(|i| {
            let name = format!("r{i}");
            combined_re
                .capture_names()
                .position(|n| n == Some(name.as_str()))
                .unwrap_or(0)
        })
        .collect();
    // Compile negative patterns (per rule). A negative the regex crate
    // rejects (look-around) compiles to None = "no suppression", matching
    // the previous behaviour.
    let negatives: Vec<Option<Regex>> = rules
        .iter()
        .map(|r| r.negative.as_ref().and_then(|n| Regex::new(n).ok()))
        .collect();

    let compiled = Arc::new(CompiledRules {
        combined: combined_re,
        group_indices,
        negatives,
    });
    if let Ok(mut cache) = rules_cache().lock() {
        // Bounded: keep at most a handful of distinct rule sets.
        if cache.len() >= 8 {
            cache.clear();
        }
        cache.insert(key, compiled.clone());
    }
    Ok(compiled)
}

/// Scan `content` with regex rules; returns findings as typed arrays.
/// Span arrays (`match_starts`/`match_ends`) are only populated when
/// `with_spans` is true — the hot scan path skips the extra allocations.
#[napi]
pub fn scan_fast(
    content: String,
    rules: Vec<NativeRule>,
    with_spans: Option<bool>,
) -> napi::Result<ScanResult> {
    // No rules: "(?:)" would match the empty string at every position.
    if rules.is_empty() {
        return Ok(empty_result());
    }
    let compiled = compile_rules(&rules)?;
    let combined_re = &compiled.combined;
    let negatives = &compiled.negatives;

    let mut lines_out: Vec<u32> = Vec::new();
    let mut idx_out: Vec<u32> = Vec::new();
    let mut evidence_out: Vec<String> = Vec::new();
    let mut starts_out: Vec<u32> = Vec::new();
    let mut ends_out: Vec<u32> = Vec::new();

    let bytes = content.as_bytes();
    let want_spans = with_spans.unwrap_or(false);

    // Line tracking: ONE continuous forward pass over the newline stream,
    // consumed in lockstep with the ascending match stream. Previously every
    // match paid three scans: a per-line `memchr` loop over the whole gap to
    // the previous match (≈ one short-slice call per line between matches —
    // on typical ~65-byte code lines the call overhead dominates the scan),
    // a backward `rfind('\n')` for the line start, and another forward
    // `memchr` for the line end. The iterator yields the same three values
    // (line number, line start, line end) from a single SIMD pass with no
    // per-line call overhead and no allocation.
    let mut newlines = memchr::memchr_iter(b'\n', bytes).peekable();
    let mut line_no = 1u32;
    let mut line_start = 0usize;

    for caps in combined_re.captures_iter(&content) {
        let m = caps.get(0).unwrap();
        let start = m.start();
        // Consume every newline strictly before the match start; update the
        // running line number and remember the line's first offset. Newlines
        // inside a multi-line match stay unconsumed here and are tallied by a
        // later match's advance — identical accounting to the old
        // count_newlines(last, start) between-match tally.
        while let Some(&p) = newlines.peek() {
            if p >= start {
                break;
            }
            line_no += 1;
            line_start = p + 1;
            newlines.next();
        }

        // Which rule matched? The first participating named group, by
        // pre-resolved capture index (no per-match name formatting/lookup).
        let mut matched_rule: Option<usize> = None;
        for (i, &gi) in compiled.group_indices.iter().enumerate() {
            if caps.get(gi).is_some() {
                matched_rule = Some(i);
                break;
            }
        }
        let Some(i) = matched_rule else {
            continue;
        };
        // Full line (from its start) for negative-pattern semantics + the
        // >2000 minified-line guard — same line the JS line scan tests.
        // After the advance above, the next unconsumed newline is the first
        // one at/after the match start = the line end (O(1) peek, no scan).
        let line_end = newlines.peek().copied().unwrap_or(content.len());
        let line = &content[line_start..line_end];
        if line.len() > 2000 {
            continue; // minified/generated line — skip
        }
        if let Some(Some(neg_re)) = negatives.get(i) {
            if neg_re.is_match(line) {
                continue;
            }
        }
        let evidence = m.as_str().trim().chars().take(200).collect::<String>();
        lines_out.push(line_no);
        idx_out.push(i as u32);
        evidence_out.push(evidence);
        if want_spans {
            starts_out.push(start as u32);
            ends_out.push(m.end() as u32);
        }
    }

    napi::Result::Ok(ScanResult {
        lines: lines_out.into(),
        rule_indices: idx_out.into(),
        evidence: evidence_out,
        match_starts: starts_out.into(),
        match_ends: ends_out.into(),
    })
}

/// Mint a hashcash counter (proof-of-work) in Rust instead of the
/// synchronous JS loop in `packages/security/src/hashcash.ts`.
///
/// JS signature: `mintHashcashCounter(prefix: string, neededNibbles: number,
/// maxAttempts?: number): number | null`
/// (the derive generates this camelCase export name from the snake_case fn).
///
/// * `prefix` is the full stamp prefix including the trailing colon
///   (`1:{bits}:{ts}:{resource}::{rand}:` for the empty-ext v1 form); the
///   caller computes `neededNibbles = ceil(bits / 4)` exactly like TS.
/// * Returns the first counter whose SHA3-256(prefix + counter) digest has
///   at least `neededNibbles` leading zero hex nibbles, or `null` when the
///   attempt budget is exhausted — the same `null` contract as
///   `mintHashcash` returning `null`. (`Option<u32>` maps to JS `null` on
///   `None` via napi-rs; a bare `u32` 0/-1 sentinel would collide with the
///   legitimate counter 0.)
/// * `maxAttempts` omitted/undefined falls back to `2^24`, matching the TS
///   default. It is a JS number here, not a bare `u64`: in napi-rs 2 a plain
///   `u64` parameter/return surfaces as JS BigInt, which would force the TS
///   side to handle bigint counters for no benefit (the TS loop's counters
///   are ordinary JS numbers, and the 2^24 budget is far below 2^53). The
///   value is validated as a non-negative integer `<= u32::MAX` before use,
///   so a fractional/negative/huge budget fails the mint (`null`) instead
///   of being silently truncated — the core then bounds the result counter
///   by the budget, and the `u32` return keeps it a JS number.
///
/// Synchronous and blocking, like the TS loop it replaces — at the default
/// budget this can hold the event loop for as long as the JS version did;
/// callers that need responsiveness keep using `mintHashcashAsync` or run
/// this on a worker.
#[napi]
pub fn mint_hashcash_counter(
    prefix: String,
    needed_nibbles: u32,
    max_attempts: Option<f64>,
) -> Option<u32> {
    // JS-number budget (see the doc comment): omitted → TS default 2^24;
    // a non-integer, negative, non-finite or > u32::MAX budget is a failed
    // mint (null) rather than a silently truncated/rounded one.
    let budget = match max_attempts {
        None => crate::hashcash::DEFAULT_MAX_ATTEMPTS,
        Some(v) => match validated_budget(v) {
            Some(b) => b,
            None => return None,
        },
    };
    match crate::hashcash::mint_hashcash_counter(&prefix, needed_nibbles, budget) {
        Some(counter) => {
            // The binding's number contract: the counter must fit the
            // JS-number `u32` return (the validated budget already bounds
            // it below u32::MAX, so this is belt-and-braces); a counter
            // outside that range surfaces as a failed mint (null) instead
            // of a rounded wrong counter.
            u32::try_from(counter).ok()
        }
        None => None,
    }
}

/// Validate a JS-number attempt budget for [`mint_hashcash_counter`]:
/// finite, integral, `0..=u32::MAX`. (`fract()` also catches NaN, since
/// `NaN != NaN.trunc()` is true; the explicit checks keep it obvious.)
fn validated_budget(v: f64) -> Option<u64> {
    if !v.is_finite() || v < 0.0 || v.fract() != 0.0 || v > f64::from(u32::MAX) {
        return None;
    }
    Some(v as u64)
}

fn empty_result() -> ScanResult {
    ScanResult {
        lines: Uint32Array::new(Vec::<u32>::new()),
        rule_indices: Uint32Array::new(Vec::<u32>::new()),
        evidence: Vec::new(),
        match_starts: Uint32Array::new(Vec::<u32>::new()),
        match_ends: Uint32Array::new(Vec::<u32>::new()),
    }
}

// ── Flags-aware secret scan (parity for TS SecretDetector) ──────────────
//
// `scanFast` above is a line-oriented pre-filter: it takes pattern
// SOURCES only (no JS flags, so `gi` rules go case-sensitive), drops
// matches on >2000-char lines, caps evidence at 200 chars, returns UTF-8
// byte spans, and never applies the TS allowlist / min-length / dedup
// rules. The return type below mirrors TS `SecretFinding`
// (secret-detection.ts:50-60) exactly so the JS loop can be replaced by
// this call without shape changes; the core (crate::secret_scan) owns the
// semantics — this binding only maps fields and errors.

/// One rule as sent from JS: the TS `SecretPattern` fields with
/// `RegExp.source`/`flags` as strings. `pattern` keeps the `NativeRule`
/// field name; `source` is the alias the TS wrapper passes.
#[napi(object)]
pub struct NativeSecretRule {
    #[napi(js_name = "type")]
    pub secret_type: String,
    pub provider: String,
    /// `RegExp.source` under the `pattern` name (matches `NativeRule`).
    pub pattern: String,
    /// Optional alias also accepted as `source` (TS reads `p.pattern.source`;
    /// the future wrapper may send either — `pattern` wins when both set).
    pub source: Option<String>,
    /// `RegExp.flags` (e.g. `"gi"`); omitted/`null` = no flags.
    pub flags: Option<String>,
    pub confidence: f64,
    pub description: String,
}

/// Mirror of TS `SecretFinding` (secret-detection.ts:50-60). `type` needs
/// the js_name override (the Rust field cannot be named `type`); every
/// other field derives its camelCase JS name from snake_case like the
/// rest of this file (`masked_value` → `maskedValue`, `match_starts` →
/// `matchStarts`).
#[napi(object)]
pub struct NativeSecretFinding {
    #[napi(js_name = "type")]
    pub secret_type: String,
    pub provider: String,
    /// Raw matched text == TS `value` (kept raw like the JS loop; use
    /// `masked_value` for display).
    pub value: String,
    /// JS string index (UTF-16 code units) — not UTF-8 bytes.
    pub start: u32,
    /// JS string index (UTF-16 code units).
    pub end: u32,
    pub confidence: f64,
    pub description: String,
    /// Display-safe masked value (port of TS `maskSecret`).
    pub masked_value: String,
}

/// Flags-aware secret scan mirroring `SecretDetector.detect`'s JS loop:
/// per-rule regex with JS flags (`i`/`m`/`s` honored, `g` accepted),
/// whole-content matching (no line-length guard), allowlist + min-length
/// 8 skips, `maskSecret`, stable sort by start, overlapping dedup keeping
/// the higher confidence. Spans are JS (UTF-16 code-unit) indices.
///
/// JS signature: `scanSecrets(content: string, rules:
/// NativeSecretRule[], allowlist?: string[]): NativeSecretFinding[]`
/// (the derive generates this camelCase export name from the snake_case
/// fn name, same as `scanFast`/`mintHashcashCounter` above).
///
/// * `rules[i].type` is the field name (the `js_name` override above —
///   the derive maps Rust `secret_type` to camelCase `secretType` by
///   default, so without the override the JS side would see the wrong
///   key); `source` is accepted as an alias for `pattern` (`pattern`
///   wins). Note the napi object reader matches fields by JS name, so a
///   rule object missing `type`/`provider`/`confidence`/`description`
///   (or both pattern forms) is a conversion error surfaced as a thrown
///   JS exception — the TS try/catch falls back to the JS loop; the
///   empty-pattern skip below only guards the both-empty case.
/// * `allowlist` omitted/`null` = no allowlist (TS `allowlist ?? []`).
/// * Empty rules (or a rule whose pattern AND source are both absent —
///   a shape the TS wrapper never sends) yield `[]`, never a panic.
/// * A pattern the regex crate rejects (look-around, ...) or an
///   unsupported JS flag (`y`/`u`/`v`/`d`) fails the whole call with the
///   same "secscan: pattern unsupported" style error as `scanFast`, so
///   the TS try/catch falls back to its JS loop untouched. No partial
///   findings are returned.
#[napi]
pub fn scan_secrets(
    content: String,
    rules: Vec<NativeSecretRule>,
    allowlist: Option<Vec<String>>,
) -> napi::Result<Vec<NativeSecretFinding>> {
    // Map the JS rule shape onto the core input. A rule with neither
    // `pattern` nor `source` can never be produced by the TS wrapper
    // (it always sends `pattern`); skip it defensively instead of
    // compiling an empty pattern that matches everywhere.
    let mut core_rules: Vec<crate::secret_scan::SecretRuleInput<'_>> = Vec::with_capacity(rules.len());
    for r in &rules {
        let source = if !r.pattern.is_empty() {
            r.pattern.as_str()
        } else {
            match r.source.as_deref() {
                Some(s) if !s.is_empty() => s,
                _ => continue,
            }
        };
        core_rules.push(crate::secret_scan::SecretRuleInput {
            secret_type: &r.secret_type,
            provider: &r.provider,
            source,
            flags: r.flags.as_deref().unwrap_or(""),
            confidence: r.confidence,
            description: &r.description,
        });
    }
    if core_rules.is_empty() {
        return Ok(Vec::new());
    }
    let allow_refs: Vec<&str> = allowlist
        .as_deref()
        .map(|v| v.iter().map(String::as_str).collect())
        .unwrap_or_default();
    let findings = crate::secret_scan::scan_secrets_with_rules(&content, &core_rules, &allow_refs)
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(findings
        .into_iter()
        .map(|f| NativeSecretFinding {
            secret_type: f.secret_type,
            provider: f.provider,
            value: f.value,
            start: f.start,
            end: f.end,
            confidence: f.confidence,
            description: f.description,
            masked_value: f.masked_value,
        })
        .collect())
}
