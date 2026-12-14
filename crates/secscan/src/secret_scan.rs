//! ghita-secscan — flags-aware secret scan (parity core for
//! `packages/ai-engine/src/enterprise/secret-detection.ts`).
//!
//! The TS `SecretDetector` is the source of truth: per-pattern
//! `new RegExp(pattern.source, pattern.flags)` over the WHOLE content
//! (no line-length guard), allowlist + `value.length < 8` skips, findings
//! sorted by start with overlapping dedup that keeps the higher-confidence
//! finding, `maskedValue` from `maskSecret`, and `redactedContent` built in
//! JS from the spans.
//!
//! The existing native fast path (`scanFast`) cannot produce that output:
//! it receives pattern SOURCES only (no flags — the 10 `gi` rules of
//! SECRET_PATTERNS, e.g. `password\s*[:=]\s*...`, go case-sensitive, so an
//! uppercase `PASSWORD: ...` misses), it drops every match on a line
//! longer than 2000 chars (the TS JS path has no such guard), it caps
//! evidence at 200 chars, and it never applies the allowlist / min-length
//! / dedup rules. `scan_fast` also returns UTF-8 BYTE offsets, while the
//! TS `start`/`end` are JS string (UTF-16 code-unit) indices.
//!
//! This module closes that gap with a per-rule scan that mirrors the JS
//! loop exactly. Contract decisions (all verified against the TS):
//!
//! * Rules are `(type, provider, source, flags, confidence, description)`
//!   — the TS `SecretPattern` fields, with `RegExp.source`/`flags` carried
//!   as strings. Flags are translated to the regex crate: `i` →
//!   `(?i)`, `m` → `(?m)`, `s` → `(?s)`. `g` is accepted and ignored
//!   (Rust `find_iter` is already global). Any other flag (`y`, `u`,
//!   `v`, `d`) fails the whole call with [`SecretScanError::UnsupportedFlag`]
//!   — silently dropping semantics would drift from JS, and callers fall
//!   back to the JS loop like `scanFast` errors already do.
//! * A pattern the regex crate rejects (look-around, backreferences, ...)
//!   fails the whole call with [`SecretScanError::InvalidPattern`] (the
//!   indexed twin of `scanFast`'s "pattern unsupported" error — the TS
//!   try/catch then runs the JS loop, which is the source of truth).
//!   No partial results, never a panic.
//! * Findings carry the RAW matched `value` (like TS `SecretFinding.value`
//!   — the TS tests read it, e.g. `maskedValue !== value`, and redaction
//!   runs client-side from the spans) plus `masked_value` computed by the
//!   ported `maskSecret` mask. The `redactSecretEvidence` masking rule from
//!   `packages/security/src/scanner/engine.ts` is
//!   NOT applied here: that contract belongs to the repo scanner's
//!   evidence field, which the TS secret path never consumes. Raw values
//!   must be treated as secrets-in-hand by callers (same caveat as the
//!   JS `value` field).
//! * `start`/`end` are JS string indices (UTF-16 code units), NOT UTF-8
//!   bytes. `value.len() < 8` is likewise measured in UTF-16 code units
//!   (JS `String.length`), matching the TS `value.length < 8` skip.
//! * Empty matches are skipped before the cursor advances one char,
//!   mirroring `RegExp.exec` with the `g` flag (`lastIndex` bumps past an
//!   empty match) — JS would otherwise loop forever / count empties in
//!   the dedup pass. (Not reachable with SECRET_PATTERNS, whose shortest
//!   matches are >= 8 chars, but custom patterns can match empty.)
//! * No line-length guard: matches on minified/generated lines are kept,
//!   exactly like the JS loop. Pipelines that want the guard use
//!   `scanFast` instead.

/// One rule as sent by the TS `SecretPattern` (`source`/`flags` strings).
#[derive(Debug, Clone)]
pub struct SecretRuleInput<'a> {
    /// TS `SecretType` (`api_key`, `access_token`, ...).
    pub secret_type: &'a str,
    /// TS `SecretProvider` (`openai`, `aws`, ...).
    pub provider: &'a str,
    /// `RegExp.source`.
    pub source: &'a str,
    /// `RegExp.flags` (e.g. `"gi"`).
    pub flags: &'a str,
    pub confidence: f64,
    pub description: &'a str,
}

/// Mirror of TS `SecretFinding` (`secret-detection.ts:50-60`).
#[derive(Debug, Clone, PartialEq)]
pub struct SecretFindingOut {
    pub secret_type: String,
    pub provider: String,
    /// Raw matched text == TS `SecretFinding.value` (the JS loop keeps it
    /// raw; only `masked_value` is safe to display).
    pub value: String,
    /// JS string index (UTF-16 code units).
    pub start: u32,
    /// JS string index (UTF-16 code units), `start + value` code units.
    pub end: u32,
    pub confidence: f64,
    pub description: String,
    /// Port of TS `maskSecret` — display-safe.
    pub masked_value: String,
}

/// Failure modes mirror the napi `scanFast` error style: surface an error so
/// the JS caller falls back to its own loop. Never panics on bad input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretScanError {
    /// Pattern at `index` rejected by the regex crate (look-around,
    /// backreference, malformed syntax, ...).
    InvalidPattern { index: usize, message: String },
    /// JS flag at `index` with no regex-crate equivalent (`y`/`u`/`v`/`d`).
    UnsupportedFlag { index: usize, flag: char },
}

impl std::fmt::Display for SecretScanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretScanError::InvalidPattern { index, message } => {
                write!(f, "secscan: pattern at index {index} unsupported ({message})")
            }
            SecretScanError::UnsupportedFlag { index, flag } => {
                write!(f, "secscan: JS flag '{flag}' at index {index} unsupported")
            }
        }
    }
}

impl std::error::Error for SecretScanError {}

/// Port of TS `SecretDetector.maskSecret` (`secret-detection.ts:633-644`),
/// operating on JS string length (UTF-16 code units). For the secret
/// shapes this targets (ASCII tokens) code units == chars == bytes; the
/// code-unit slicing keeps parity for non-BMP input too, where JS would
/// cut a surrogate pair in half — Rust `&str` slicing cannot, so the
/// prefix/suffix are taken by char boundaries via `char_indices`. The
/// star count is JS-length based, exactly like TS.
pub fn mask_secret(value: &str) -> String {
    let len = utf16_len(value);
    if len <= 8 {
        return "*".repeat(len);
    }
    let show_prefix = (4usize).min(len / 5); // min(4, floor(len * 0.2))
    let show_suffix = (4usize).min(len / 10); // min(4, floor(len * 0.1))
    let prefix = take_utf16_units(value, show_prefix);
    let suffix = take_last_utf16_units(value, show_suffix);
    // Stars fill the gap between the units actually shown: when a surrogate
    // pair straddles a boundary it is dropped whole, and JS `substring`
    // would have kept one half-unit. Counting shown units (not requested)
    // keeps the masked length equal to the JS length instead of emitting
    // extra stars for characters that are not there.
    let shown = utf16_len(&prefix) + utf16_len(&suffix);
    let stars = len - shown;
    let mut out = String::with_capacity(prefix.len() + suffix.len() + stars);
    out.push_str(&prefix);
    out.push_str(&"*".repeat(stars));
    out.push_str(&suffix);
    out
}

/// JS `String.length`: number of UTF-16 code units.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// First `n` UTF-16 code units of `s`, never splitting a surrogate pair
/// (a pair straddling the boundary is dropped whole — JS `substring`
/// would emit a lone surrogate; emitting one is not representable in a
/// Rust `String`, and secret tokens are ASCII in practice).
fn take_utf16_units(s: &str, n: usize) -> String {
    if n == 0 {
        return String::new();
    }
    let mut units = 0usize;
    let mut byte_end = 0usize;
    for (i, c) in s.char_indices() {
        let w = c.len_utf16();
        if units + w > n {
            break;
        }
        units += w;
        byte_end = i + c.len_utf8();
    }
    s[..byte_end].to_string()
}

/// Last `n` UTF-16 code units of `s` (same surrogate caveat as
/// [`take_utf16_units`]).
fn take_last_utf16_units(s: &str, n: usize) -> String {
    if n == 0 {
        return String::new();
    }
    let total = utf16_len(s);
    if n >= total {
        return s.to_string();
    }
    let skip = total - n;
    let mut units = 0usize;
    for (i, c) in s.char_indices() {
        if units >= skip {
            return s[i..].to_string();
        }
        units += c.len_utf16();
    }
    String::new()
}

/// Port of TS `deduplicateFindings` (`secret-detection.ts:647-670`):
/// findings must already be sorted by `start` ascending (stable — equal
/// starts keep rule order, like the JS `sort`). The walk is the JS
/// "last kept" comparison, NOT a full interval-merge: a finding that
/// starts before the last kept finding's `end` replaces it only when its
/// confidence is strictly higher; otherwise it is dropped. Note the JS
/// quirk preserved here: after a replacement the NEXT finding is compared
/// against the replacement's span/end, and a dropped finding can still
/// leave a later non-overlapping-but-inside-the-dropped-one finding kept
/// — identical to TS.
pub fn deduplicate_findings(findings: Vec<SecretFindingOut>) -> Vec<SecretFindingOut> {
    if findings.is_empty() {
        return findings;
    }
    let mut result: Vec<SecretFindingOut> = Vec::with_capacity(findings.len());
    let mut iter = findings.into_iter();
    if let Some(first) = iter.next() {
        result.push(first);
    }
    for current in iter {
        let last = result.last_mut().expect("result non-empty");
        if current.start < last.end {
            if current.confidence > last.confidence {
                *last = current;
            }
        } else {
            result.push(current);
        }
    }
    result
}

#[cfg(feature = "addon")]
mod addon_impl {
    use super::*;
    use regex::Regex;

    /// Translate JS flags to a regex-crate inline prefix. `g` is a no-op
    /// (global iteration is implicit); `i`/`m`/`s` map to `(?i)`/`(?m)`/
    /// `(?s)`; anything else fails the call (see module docs).
    fn translate_flags(flags: &str, index: usize) -> Result<String, SecretScanError> {
        let mut prefix = String::from("(?");
        let mut any = false;
        for c in flags.chars() {
            match c {
                'g' => {}
                'i' | 'm' | 's' => {
                    prefix.push(c);
                    any = true;
                }
                other => {
                    return Err(SecretScanError::UnsupportedFlag {
                        index,
                        flag: other,
                    });
                }
            }
        }
        if any {
            prefix.push(')');
            Ok(prefix)
        } else {
            Ok(String::new())
        }
    }

    fn compile_rule(rule: &SecretRuleInput<'_>, index: usize) -> Result<Regex, SecretScanError> {
        let prefix = translate_flags(rule.flags, index)?;
        // The non-capturing wrapper keeps a top-level `a|b` source intact
        // if a future flag translation ever needs scoping; today it is
        // transparent to matching (group 0 == the whole match either way).
        let pattern = format!("{prefix}(?:{})", rule.source);
        Regex::new(&pattern).map_err(|e| SecretScanError::InvalidPattern {
            index,
            message: e.to_string(),
        })
    }

    /// Flags-aware secret scan mirroring the TS `SecretDetector.detect`
    /// JS loop (allowlist + min-length-8 + `maskSecret` + stable sort by
    /// start + `deduplicateFindings`). Empty rule list → empty findings
    /// (no matches, like the JS loop over zero patterns). See the module
    /// docs for the exact contract and the error policy.
    pub fn scan_secrets_with_rules(
        content: &str,
        rules: &[SecretRuleInput<'_>],
        allowlist: &[&str],
    ) -> Result<Vec<SecretFindingOut>, SecretScanError> {
        if rules.is_empty() {
            return Ok(Vec::new());
        }
        // Compile everything up front: one bad pattern fails the whole
        // call (no partial findings), like scanFast's combined-compile.
        let mut compiled: Vec<Regex> = Vec::with_capacity(rules.len());
        for (index, rule) in rules.iter().enumerate() {
            compiled.push(compile_rule(rule, index)?);
        }

        let allow: std::collections::HashSet<&str> = allowlist.iter().copied().collect();
        let mut findings: Vec<SecretFindingOut> = Vec::new();

        for (rule, re) in rules.iter().zip(&compiled) {
            // JS indices are UTF-16 code units; regex gives UTF-8 byte
            // offsets. Walk a monotonic cursor: matches arrive in
            // ascending byte order per rule, so the UTF-16 prefix length
            // is maintained incrementally like countNewlines in
            // engine.ts, only in code units instead of newlines.
            let mut cursor_byte = 0usize;
            let mut cursor_u16 = 0usize;
            for m in re.find_iter(content) {
                // Empty match: JS exec with /g bumps lastIndex by one to
                // avoid sticking; mirror that so the cursor always
                // advances and empties never reach dedup.
                if m.start() == m.end() {
                    let next = content[m.end()..]
                        .char_indices()
                        .nth(1)
                        .map(|(i, _)| m.end() + i)
                        .unwrap_or(content.len());
                    cursor_u16 += utf16_len(&content[cursor_byte..next]);
                    cursor_byte = next;
                    continue;
                }
                cursor_u16 += utf16_len(&content[cursor_byte..m.start()]);
                let start_u16 = cursor_u16;
                let value = m.as_str();
                let value_u16 = utf16_len(value);
                cursor_byte = m.end();
                cursor_u16 += value_u16;

                if allow.contains(value) {
                    continue;
                }
                // TS: `if (value.length < 8) continue;` — JS length is
                // UTF-16 code units.
                if value_u16 < 8 {
                    continue;
                }
                findings.push(SecretFindingOut {
                    secret_type: rule.secret_type.to_string(),
                    provider: rule.provider.to_string(),
                    value: value.to_string(),
                    start: start_u16 as u32,
                    end: (start_u16 + value_u16) as u32,
                    confidence: rule.confidence,
                    description: rule.description.to_string(),
                    masked_value: mask_secret(value),
                });
            }
        }

        // TS: findings.sort((a, b) => a.start - b.start) — V8 sort is
        // stable, Rust sort_by is stable too.
        findings.sort_by(|a, b| a.start.cmp(&b.start));
        Ok(deduplicate_findings(findings))
    }
}

#[cfg(feature = "addon")]
pub use addon_impl::scan_secrets_with_rules;

#[cfg(test)]
mod tests {
    use super::*;

    // ── mask_secret: port of TS maskSecret (secret-detection.ts:633) ──

    #[test]
    fn mask_short_values_all_stars() {
        assert_eq!(mask_secret(""), "");
        assert_eq!(mask_secret("abc"), "***");
        assert_eq!(mask_secret("12345678"), "********");
    }

    #[test]
    fn mask_sk_value_matches_ts_expectations() {
        // TS test 27/28: masked starts with "sk-a", differs from original,
        // star count = len - prefix - suffix (JS substring semantics).
        // Input length is 27 code units: prefix 4, suffix 2, stars 21.
        let v = "sk-abc123def456ghi789jkl012"; // 27 code units
        let masked = mask_secret(v);
        assert!(masked.starts_with("sk-a"), "{masked}");
        assert_ne!(masked, v);
        assert_eq!(masked, "sk-a*********************12");
        assert_eq!(utf16_len(&masked), 27);
    }

    #[test]
    fn mask_prefix_suffix_caps_at_four() {
        // len 100: prefix 4, suffix 4, stars 92.
        let v = "a".repeat(100);
        let masked = mask_secret(&v);
        assert_eq!(masked.len(), 100);
        assert_eq!(masked.matches('*').count(), 92);
    }

    #[test]
    fn mask_counts_utf16_units_not_bytes() {
        // One emoji = 2 UTF-16 code units, 4 UTF-8 bytes. "😀" x5 = 10
        // code units -> prefix min(4, 2)=2 units (one emoji), suffix
        // min(4, 1)=1 unit (half pair -> Rust drops the whole pair, JS keeps
        // a lone low surrogate). Stars fill the unshown gap: 10-2-0=8.
        let v = "😀".repeat(5);
        let masked = mask_secret(&v);
        assert!(masked.starts_with('😀'));
        assert_eq!(masked.matches('*').count(), 8);
        assert_eq!(utf16_len(&masked), 10);
    }

    // ── deduplicate_findings: port of TS deduplicateFindings ──

    fn f(start: u32, end: u32, confidence: f64, provider: &str) -> SecretFindingOut {
        SecretFindingOut {
            secret_type: "api_key".into(),
            provider: provider.into(),
            value: "v".repeat((end - start) as usize),
            start,
            end,
            confidence,
            description: "d".into(),
            masked_value: String::new(),
        }
    }

    #[test]
    fn dedup_empty_and_single() {
        assert!(deduplicate_findings(vec![]).is_empty());
        let one = deduplicate_findings(vec![f(0, 10, 0.5, "a")]);
        assert_eq!(one.len(), 1);
    }

    #[test]
    fn dedup_higher_confidence_wins_overlap() {
        // Sort-stable input (starts ascending), like TS after sort.
        let out = deduplicate_findings(vec![f(0, 20, 0.3, "aws"), f(5, 25, 0.9, "openai")]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].provider, "openai");
    }

    #[test]
    fn dedup_lower_confidence_dropped_equal_kept_first() {
        let out = deduplicate_findings(vec![f(0, 20, 0.9, "openai"), f(5, 25, 0.3, "aws")]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].provider, "openai");
        // Equal confidence: TS replaces only on strictly greater.
        let out = deduplicate_findings(vec![f(0, 20, 0.9, "a"), f(5, 25, 0.9, "b")]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].provider, "a");
    }

    #[test]
    fn dedup_disjoint_kept_and_touching_kept() {
        let out = deduplicate_findings(vec![f(0, 10, 0.5, "a"), f(10, 20, 0.5, "b"), f(30, 40, 0.5, "c")]);
        assert_eq!(out.len(), 3);
    }

    #[test]
    fn dedup_replacement_span_governs_next() {
        // TS quirk: after replacement, the next finding compares against
        // the REPLACEMENT's end (25), not the dropped one's.
        let out = deduplicate_findings(vec![
            f(0, 20, 0.3, "a"),
            f(5, 25, 0.9, "b"), // replaces a
            f(22, 30, 0.5, "c"), // 22 < 25 -> overlaps b, lower conf -> dropped
            f(26, 30, 0.5, "d"), // 26 >= 25 -> kept
        ]);
        let providers: Vec<&str> = out.iter().map(|x| x.provider.as_str()).collect();
        assert_eq!(providers, vec!["b", "d"]);
    }

    // ── scan_secrets_with_rules: patterns quoted from
    //    packages/ai-engine/src/enterprise/secret-detection.ts ──

    #[cfg(feature = "addon")]
    mod addon_tests {
        use super::*;

        fn rule<'a>(
            secret_type: &'a str,
            provider: &'a str,
            source: &'a str,
            flags: &'a str,
            confidence: f64,
            description: &'a str,
        ) -> SecretRuleInput<'a> {
            SecretRuleInput {
                secret_type,
                provider,
                source,
                flags,
                confidence,
                description,
            }
        }

        // OpenAI rule, secret-detection.ts:84 (flags "g").
        fn openai_rule() -> SecretRuleInput<'static> {
            rule("api_key", "openai", r"\bsk-[A-Za-z0-9]{20,}\b", "g", 0.9, "OpenAI API Key")
        }
        // AWS rule, secret-detection.ts:156 (flags "g").
        fn aws_rule() -> SecretRuleInput<'static> {
            rule("cloud_credentials", "aws", r"\bAKIA[A-Z0-9]{16}\b", "g", 0.9, "AWS Access Key ID")
        }
        // Generic password rule, secret-detection.ts:462 (flags "gi") —
        // the case scanFast gets wrong today.
        fn password_rule() -> SecretRuleInput<'static> {
            rule(
                "password",
                "generic",
                r#"\b(?:password|passwd|pwd)\s*[:=]\s*['"]?[^\s'"]{8,}['"]?\b"#,
                "gi",
                0.7,
                "Password in plaintext",
            )
        }
        // Heroku rule, secret-detection.ts:381 (multi-line literal in TS,
        // flags "gi").
        fn heroku_rule() -> SecretRuleInput<'static> {
            rule(
                "api_key",
                "heroku",
                r"\bheroku[_-]?api[_-]?key\s*[:=]\s*[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b",
                "gi",
                0.9,
                "Heroku API Key",
            )
        }

        #[test]
        fn detects_openai_key_with_span_and_mask() {
            // TS test 1 sample: 'My api key is sk-abc123def456ghi789jkl012'
            let content = "My api key is sk-abc123def456ghi789jkl012";
            let out = scan_secrets_with_rules(content, &[openai_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1);
            let f = &out[0];
            assert_eq!(f.provider, "openai");
            assert_eq!(f.secret_type, "api_key");
            assert_eq!(f.value, "sk-abc123def456ghi789jkl012");
            assert_eq!(content[..f.start as usize].len(), 14); // "My api key is "
            assert_eq!(f.end as usize - f.start as usize, 27);
            assert_eq!(f.masked_value, mask_secret(&f.value));
            assert!(f.masked_value.starts_with("sk-a"));
            assert_ne!(f.masked_value, f.value);
        }

        #[test]
        fn detects_aws_key() {
            // TS test 10 sample: 'aws_ACCESS_KEY_ID: AKIAIOSFODNN7EXAMPLE'
            let content = "aws_ACCESS_KEY_ID: AKIAIOSFODNN7EXAMPLE";
            let out = scan_secrets_with_rules(content, &[aws_rule(), openai_rule()], &[])
                .expect("scan");
            assert!(out.iter().any(|f| f.provider == "aws" && f.value == "AKIAIOSFODNN7EXAMPLE"));
        }

        #[test]
        fn gi_flag_matches_uppercase_password() {
            // The scanFast gap: uppercase PASSWORD must match (TS /gi).
            let content = "PASSWORD: \"MySecretP@ssw0rd!\""; // TS test 20 sample
            let out = scan_secrets_with_rules(content, &[password_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1, "{out:?}");
            assert_eq!(out[0].secret_type, "password");
        }

        #[test]
        fn heroku_gi_rule_matches_mixed_case() {
            let content = "Heroku_API_KEY = 123e4567-e89b-12d3-a456-426614174000";
            let out = scan_secrets_with_rules(content, &[heroku_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1, "{out:?}");
        }

        #[test]
        fn negative_cases_no_findings() {
            // TS test 4 / 13 / 19 shapes.
            let out = scan_secrets_with_rules(
                "This is just a normal text without keys",
                &[openai_rule(), aws_rule(), password_rule()],
                &[],
            )
            .expect("scan");
            assert!(out.is_empty());
            let out = scan_secrets_with_rules(
                "eyJ is just a variable name",
                &[rule("jwt", "jwt", r"\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b", "g", 0.95, "JSON Web Token (JWT)")],
                &[],
            )
            .expect("scan");
            assert!(out.is_empty());
        }

        #[test]
        fn short_match_skipped_below_eight() {
            // TS: value.length < 8 skipped even with a match. Pattern
            // fires on "ab" (2 units) — must be filtered like JS.
            let short = rule("custom", "custom", r"\bab\b", "g", 0.5, "short");
            let out = scan_secrets_with_rules("ab cd", &[short], &[]).expect("scan");
            assert!(out.is_empty());
        }

        #[test]
        fn allowlist_suppresses_exact_value() {
            // TS test 29.
            let content = "key=sk-abc123def456ghi789jkl012";
            let out = scan_secrets_with_rules(
                content,
                &[openai_rule()],
                &["sk-abc123def456ghi789jkl012"],
            )
            .expect("scan");
            assert!(out.is_empty());
            // Different value still fires (allowlist is exact-value).
            let out = scan_secrets_with_rules(
                "key=sk-abc123def456ghi789jkl099",
                &[openai_rule()],
                &["sk-abc123def456ghi789jkl012"],
            )
            .expect("scan");
            assert_eq!(out.len(), 1);
        }

        #[test]
        fn empty_rules_and_empty_content() {
            assert!(scan_secrets_with_rules("sk-abc123def456ghi789jkl012", &[], &[])
                .expect("scan")
                .is_empty());
            assert!(scan_secrets_with_rules("", &[openai_rule()], &[])
                .expect("scan")
                .is_empty());
        }

        #[test]
        fn minified_long_line_not_skipped() {
            // No 2000-char line guard (unlike scanFast): a secret deep in
            // a minified line must still be found, like the JS loop.
            let mut content = "x".repeat(4000);
            content.push_str(" sk-abc123def456ghi789jkl012 ");
            content.push_str(&"y".repeat(100));
            let out = scan_secrets_with_rules(&content, &[openai_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].value, "sk-abc123def456ghi789jkl012");
        }

        #[test]
        fn multiple_matches_sorted_and_deduped() {
            // TS test 11 shape: 'aws_access_key_id = AKIAIOSFODNN7EXAMPLE'
            // fires BOTH the AKIA rule (TS:156, conf 0.9, span = the key)
            // and the aws config rule (TS:170, conf 0.85, span = the whole
            // assignment). TS dedup: sorted by start, the config finding
            // comes first (earlier start), then the AKIA finding starts
            // INSIDE it and wins on confidence -> exactly one finding.
            let aws_config = rule(
                "connection_string",
                "aws",
                r"\baws_access_key_id\s*=\s*[A-Z0-9]{20}",
                "gi",
                0.85,
                "AWS Access Key in config",
            );
            let content = "aws_access_key_id = AKIAIOSFODNN7EXAMPLE";
            let out = scan_secrets_with_rules(content, &[aws_rule(), aws_config], &[])
                .expect("scan");
            assert_eq!(out.len(), 1, "{out:?}");
            assert_eq!(out[0].value, "AKIAIOSFODNN7EXAMPLE");
            assert_eq!(out[0].confidence, 0.9);
            assert_eq!(out[0].start as usize, content.find("AKIA").unwrap());
        }

        #[test]
        fn two_secrets_sorted_by_start() {
            // Rules run per-pattern like JS; output must be sorted by
            // start regardless of rule order (github rule first here).
            let gh = rule(
                "access_token",
                "github",
                r"\bghp_[A-Za-z0-9]{36}\b",
                "g",
                0.95,
                "GitHub Personal Access Token",
            );
            let content = "sk-abc123def456ghi789jkl012 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZab01234567";
            let out = scan_secrets_with_rules(content, &[gh, openai_rule()], &[])
                .expect("scan");
            let providers: Vec<&str> = out.iter().map(|f| f.provider.as_str()).collect();
            assert_eq!(providers, vec!["openai", "github"]);
        }

        #[test]
        fn utf16_offsets_with_non_bmp_prefix() {
            // Emoji before the secret: byte offset 5, JS index 3.
            let content = "😀 sk-abc123def456ghi789jkl012";
            let out = scan_secrets_with_rules(content, &[openai_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].start, 3);
            assert_eq!(out[0].end, 3 + 27);
        }

        #[test]
        fn invalid_pattern_errors_not_panics() {
            // Look-around is rejected by the regex crate -> Err (the TS
            // try/catch then falls back to JS), never a panic, never
            // partial findings.
            let bad = rule("custom", "custom", r"foo(?=bar)", "g", 0.5, "lookahead");
            let err = scan_secrets_with_rules("foobar12345678", &[openai_rule(), bad], &[]);
            match err {
                Err(SecretScanError::InvalidPattern { index, .. }) => assert_eq!(index, 1),
                other => panic!("expected InvalidPattern{{index:1}}, got {other:?}"),
            }
        }

        #[test]
        fn unsupported_flag_errors() {
            let bad = rule("custom", "custom", r"abc12345", "y", 0.5, "sticky");
            match scan_secrets_with_rules("abc12345", &[bad], &[]) {
                Err(SecretScanError::UnsupportedFlag { index, flag }) => {
                    assert_eq!(index, 0);
                    assert_eq!(flag, 'y');
                }
                other => panic!("expected UnsupportedFlag, got {other:?}"),
            }
        }

        #[test]
        fn empty_match_pattern_terminates() {
            // Custom pattern matching empty everywhere must not hang and
            // must produce no findings (empties skipped, advance 1 char).
            let empty = rule("custom", "custom", r"x*", "g", 0.5, "empty-ish");
            let out = scan_secrets_with_rules("abc", &[empty], &[]).expect("scan");
            assert!(out.is_empty());
        }

        #[test]
        fn masked_value_never_equals_raw_long_secret() {
            let content = "sk-abc123def456ghi789jkl012";
            let out = scan_secrets_with_rules(content, &[openai_rule()], &[])
                .expect("scan");
            assert_eq!(out.len(), 1);
            assert_ne!(out[0].masked_value, out[0].value);
            assert!(out[0].masked_value.contains('*'));
        }
    }
}
