// v0.4.9 A1: Security Scanner — Local Scan Engine
//
// A deterministic, fully-offline scanner: it walks a repository (skipping
// artifact/dependency dirs), applies the line-based rule set, and emits
// findings/coverage documents with a 0–100 score.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadNative } from '@ghita/native-bridge';
import type {
  FindingSeverityLevel,
  ScanCoverageDocument,
  ScanFinding,
  ScanFindingsDocument,
  ScannerRule,
  ScanSummary,
} from './models.js';
import { DEFAULT_SCANNER_RULES } from './rules.js';

/**
 * Native `secscan` addon surface actually loaded via `loadNative('secscan')`
 * (crates/secscan/src/napi.rs). Both exports are optional in the type so an
 * older `.node` build missing one of them degrades to the JS legs below
 * instead of throwing on a property access.
 *
 * Span units differ per export and MUST NOT be conflated:
 * - `scanFast` spans are UTF-8 BYTE offsets (napi.rs:37-41) — callers have to
 *   convert them to JS string (UTF-16 code-unit) indices before redaction.
 * - `scanSecrets` spans are already JS string indices (UTF-16 code units,
 *   napi.rs:364-367).
 */
interface SecscanNative {
  scanFast?(
    content: string,
    rules: Array<{ id: string; pattern: string; negative?: string }>,
    withSpans?: boolean,
  ): {
    lines: Uint32Array;
    ruleIndices: Uint32Array;
    evidence: string[];
    matchStarts?: Uint32Array;
    matchEnds?: Uint32Array;
  };
  scanSecrets?(
    content: string,
    rules: Array<{
      type: string;
      provider: string;
      pattern: string;
      flags?: string;
      confidence: number;
      description: string;
    }>,
    allowlist?: string[],
  ): Array<{
    type: string;
    provider: string;
    value: string;
    start: number;
    end: number;
    confidence: number;
    description: string;
    maskedValue: string;
  }>;
}

const DEFAULT_EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'target',
  '.git',
  '.turbo',
  '.next',
  'out',
]);

const SCANNABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.rs',
  '.kt',
  '.java',
  '.py',
  '.go',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.env',
  '.sh',
  '.ps1',
  '.gradle',
  '.properties',
]);

const MAX_EVIDENCE_LENGTH = 200;

export interface ScannerOptions {
  
  rules?: ScannerRule[];
  
  maxFileSizeBytes?: number;
  
  maxFiles?: number;
  
  excludeDirs?: string[];
}

export interface ScanOptions {
  
  target?: 'repository' | readonly string[];
  signal?: AbortSignal;
}

export interface ScanReport {
  findings: ScanFindingsDocument;
  coverage: ScanCoverageDocument;
  summary: ScanSummary;
}

export class InvalidScanTargetError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'InvalidScanTargetError';
  }
}

/**

 *

 *   const scanner = new SecurityScanner();
 *   const report = await scanner.scan('/path/to/repo');
 *   console.log(report.summary.score, report.findings.findings.length);
 */
export class SecurityScanner {
  
  static forceJsScanFast = false;

  private readonly rules: ScannerRule[];
  private readonly maxFileSizeBytes: number;
  private readonly maxFiles: number;
  private readonly excludedDirs: Set<string>;

  constructor(options: ScannerOptions = {}) {
    this.rules = options.rules ?? DEFAULT_SCANNER_RULES;
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 20_000;
    this.excludedDirs = new Set([...DEFAULT_EXCLUDED_DIRS, ...(options.excludeDirs ?? [])]);
  }

  async scan(repository: string, options: ScanOptions = {}): Promise<ScanReport> {
    const startedAt = Date.now();
    const scanId = randomUUID();
    const root = await this.normalizeRepository(repository, options.signal);
    const includePaths = await this.normalizeTargetPaths(
      root,
      options.target ?? 'repository',
      options.signal,
    );

    const files: string[] = [];
    let filesSkipped = 0;
    const roots = includePaths.length === 0 ? [root] : includePaths.map((p) => join(root, p));
    for (const scanRoot of roots) {
      const info = await stat(scanRoot);
      if (info.isFile()) {
        files.push(scanRoot);
        continue;
      }
      filesSkipped += await this.collectFiles(scanRoot, files, options.signal);
    }

    const truncated = files.length > this.maxFiles;
    const scanFiles = truncated ? files.slice(0, this.maxFiles) : files;

    const findings: ScanFinding[] = [];
    let bytesScanned = 0;
    let filesScanned = 0;
    for (const file of scanFiles) {
      throwIfAborted(options.signal);
      const info = await stat(file);
      if (info.size > this.maxFileSizeBytes) {
        filesSkipped++;
        continue;
      }
      const content = await readFile(file, 'utf8').catch(() => null);
      if (content === null) {
        filesSkipped++;
        continue;
      }
      bytesScanned += info.size;
      filesScanned++;
      const relPath = relative(root, file).split(sep).join('/');
      this.scanContent(relPath, content, findings);
    }

    const completedAt = Date.now();
    const counts = countBySeverity(findings);
    return {
      findings: {
        documentType: 'ghita-security.findings',
        schemaVersion: '1.0',
        scanId,
        findings,
      },
      coverage: {
        documentType: 'ghita-security.coverage',
        schemaVersion: '1.0',
        scanId,
        mode: includePaths.length === 0 ? 'repository' : 'scoped_path',
        completeness: truncated ? 'partial' : 'complete',
        includePaths: includePaths.length === 0 ? ['.'] : [...includePaths],
        excludePaths: [...this.excludedDirs],
        stats: {
          filesScanned,
          filesSkipped,
          bytesScanned,
        },
      },
      summary: {
        scanId,
        startedAt,
        completedAt,
        root,
        counts,
        score: computeScore(counts),
      },
    };
  }

  scanContent(relPath: string, content: string, sink?: ScanFinding[]): ScanFinding[] {
    const findings = sink ?? [];
    const ext = extname(relPath).toLowerCase();
    const applicable = this.rules.filter(
      (r) => !r.fileExtensions || r.fileExtensions.includes(ext),
    );
    if (applicable.length === 0) return findings;

    // Production path (scan() lands here): native matching for the rules the
    // Rust regex crate can express, JS line loop for the rest. The JS loop is
    // kept verbatim as the fallback for every leg the addon cannot serve, so
    // findings never depend on a `.node` being present. Native legs buffer
    // into a scratch sink first: a malformed reply (scanContentNative →
    // null) discards the scratch instead of leaving half-pushed findings.
    const scratch: ScanFinding[] = [];
    const jsRules = this.scanContentNative(relPath, content, applicable, scratch);
    if (jsRules === null) {
      this.scanContentJsLines(relPath, content, applicable, findings);
      return findings;
    }
    const segStart = findings.length;
    findings.push(...scratch);
    if (jsRules.length > 0) this.scanContentJsLines(relPath, content, jsRules, findings);
    // Native rows were pulled from the scratch sink ahead of the JS rows
    // appended above, which would break the JS line-major ordering. Stable
    // re-sort of just this call's appended segment restores it without
    // touching any earlier sink content.
    this.sortAppendedSegment(findings, segStart);
    return findings;
  }

  /**
   * Original line-by-line JS matching loop (the pre-native production path,
   * kept intact as the fallback). One `exec` per rule per line: first match
   * per (line, rule), `negativePattern` tested on the whole line, lines
   * longer than 2000 chars skipped as minified/generated.
   */
  private scanContentJsLines(
    relPath: string,
    content: string,
    rules: ScannerRule[],
    sink: ScanFinding[],
  ): void {
    let lineStart = 0;
    let lineNo = 1;
    while (lineStart <= content.length) {
      const nl = content.indexOf('\n', lineStart);
      const lineEnd = nl === -1 ? content.length : nl;
      const line = content.slice(lineStart, lineEnd);
      if (line.length > 2000) {
        // minified/generated line — skip
      } else {
        for (const rule of rules) {
          const m = rule.pattern.exec(line);
          if (!m) continue;
          if (rule.negativePattern?.test(line)) continue;
          // Exact span of the match inside the full content (lineStart is
          // this line's offset in content), so pushFinding redacts precisely
          // [span.start, span.end) instead of [0, match length).
          const span =
            typeof m.index === 'number'
              ? { start: lineStart + m.index, end: lineStart + m.index + m[0].length }
              : undefined;
          this.pushFinding(sink, rule, relPath, line, lineNo, span, content);
        }
      }
      if (nl === -1) break;
      lineStart = nl + 1;
      lineNo += 1;
    }
  }

  /**
   * Native matching legs for `scanContent`/`scanContentFast`. Returns the
   * rules the caller must still run through JS (look-around patterns the
   * Rust regex crate cannot compile, plus every rule when the addon or the
   * needed export is unavailable), or `null` when a native leg produced a
   * result this caller must not trust (the caller then runs the full JS
   * fallback over ALL rules and discards whatever this call already pushed
   * into a scratch sink).
   *
   * Rule routing (per rule, evaluated on `pattern.source` + flags):
   * - look-ahead/look-behind (`(?=`, `(?!`, `(?<=`, `(?<!`) → JS only; the
   *   regex crate rejects them (napi.rs:94-101) and one bad pattern would
   *   fail the whole combined native call.
   * - category `secrets` with a case-insensitive flag → `scanSecrets`,
   *   whose binding honours JS flags (napi.rs:374-401) and returns UTF-16
   *   spans. Post-filtered to the JS line semantics (negative pattern,
   *   >2000-char line guard) that the binding deliberately does not apply,
   *   and to the first hit per (line, rule) like the line loop.
   * - everything else → `scanFast` (one combined regex, negative patterns
   *   already applied natively on the line, byte spans converted here).
   *
   * Findings are appended to `sink` in JS line order: native legs buffer
   * into per-leg scratch arrays and the merge below stable-sorts by line,
   * preserving the line-major/rule-minor order of `scanContentJsLines`.
   */
  private scanContentNative(
    relPath: string,
    content: string,
    applicable: ScannerRule[],
    sink: ScanFinding[],
    fastOnly = false,
  ): ScannerRule[] | null {
    if (SecurityScanner.forceJsScanFast) return applicable;
    let impl: SecscanNative;
    try {
      impl = loadNative<SecscanNative>('secscan', undefined as unknown as SecscanNative).impl;
    } catch {
      return applicable;
    }
    const scanFast = impl?.scanFast;
    const scanSecrets = impl?.scanSecrets;
    if (typeof scanFast !== 'function' && typeof scanSecrets !== 'function') return applicable;

    const fastRules: ScannerRule[] = [];
    const secretRules: ScannerRule[] = [];
    const jsRules: ScannerRule[] = [];
    for (const rule of applicable) {
      if (HAS_LOOKAROUND.test(rule.pattern.source)) {
        jsRules.push(rule);
      } else if (
        !fastOnly &&
        rule.category === 'secrets' &&
        rule.pattern.ignoreCase &&
        typeof scanSecrets === 'function'
      ) {
        secretRules.push(rule);
      } else if (typeof scanFast === 'function') {
        fastRules.push(rule);
      } else {
        jsRules.push(rule);
      }
    }
    // Nothing routable natively (e.g. every applicable rule is look-around):
    // skip the addon call entirely and let the JS loop do the work.
    if (fastRules.length === 0 && secretRules.length === 0) return applicable;

    const buckets: ScanFinding[][] = [];
    if (fastRules.length > 0) {
      const bucket: ScanFinding[] = [];
      if (!this.scanRulesNativeFast(relPath, content, fastRules, bucket, scanFast)) return null;
      buckets.push(bucket);
    }
    if (secretRules.length > 0) {
      const bucket: ScanFinding[] = [];
      if (!this.scanRulesNativeSecrets(relPath, content, secretRules, bucket, scanSecrets)) {
        return null;
      }
      buckets.push(bucket);
    }
    mergeFindingBuckets(sink, buckets);
    return jsRules;
  }

  /**
   * `scanFast` leg: one combined-regex pass over the whole buffer. The addon
   * returns UTF-8 byte spans (napi.rs:37-41); they are converted to JS
   * UTF-16 indices below — using them raw (the previous behaviour) redacts
   * the wrong range as soon as non-ASCII text precedes a match. Returns
   * false when the reply fails validation, so the caller falls back to JS.
   */
  private scanRulesNativeFast(
    relPath: string,
    content: string,
    rules: ScannerRule[],
    sink: ScanFinding[],
    scanFast: SecscanNative['scanFast'],
  ): boolean {
    if (typeof scanFast !== 'function') return false;
    let result: ReturnType<NonNullable<SecscanNative['scanFast']>>;
    try {
      result = scanFast(
        content,
        rules.map((r) => ({ id: r.id, pattern: r.pattern.source, negative: r.negativePattern?.source })),
        true,
      );
    } catch {
      // Pattern rejected by the regex crate (no partial results) → JS fallback.
      return false;
    }
    const { lines, ruleIndices, evidence, matchStarts, matchEnds } = result;
    if (
      !lines ||
      !ruleIndices ||
      !evidence ||
      lines.length !== ruleIndices.length ||
      lines.length !== evidence.length ||
      matchStarts?.length !== lines.length ||
      matchEnds?.length !== lines.length
    ) {
      return false;
    }
    const spans = new Utf8ByteToUtf16Index(content);
    let prevStart = -1;
    let prevEnd = -1;
    for (let i = 0; i < lines.length; i++) {
      const rule = rules[ruleIndices[i] ?? -1];
      const lineNo = lines[i] ?? 0;
      if (!rule || lineNo < 1) return false;
      const byteStart = matchStarts?.[i];
      const byteEnd = matchEnds?.[i];
      let span: { start: number; end: number } | undefined;
      if (typeof byteStart === 'number' && typeof byteEnd === 'number') {
        // Byte spans must be monotonic (the addon scans left-to-right) and
        // land on UTF-8 character boundaries; anything else means the reply
        // is not the byte-span contract this conversion assumes.
        if (byteStart < prevStart || byteEnd < byteStart || byteEnd < prevEnd) return false;
        const start = spans.convert(byteStart);
        const end = spans.convert(byteEnd);
        if (start === null || end === null || end < start) return false;
        // The addon caps evidence at 200 Unicode scalar values
        // (napi.rs:223 `chars().take(200)`), so compare code point by code
        // point — a UTF-16 slice could split a surrogate pair and diverge.
        const expected = [...content.slice(start, end).trim()]
          .slice(0, MAX_EVIDENCE_LENGTH)
          .join('');
        if (expected !== (evidence[i] ?? '')) {
          return false;
        }
        // The addon tests negatives with its own compiled copy; re-test with
        // the JS RegExp so flag/look-around semantics stay exactly the JS
        // loop's (a negative the regex crate rejected compiles to "no
        // suppression" natively — napi.rs:118-124).
        if (!this.passesNegative(rule, content, start, end)) return false;
        span = { start, end };
        prevStart = byteStart;
        prevEnd = byteEnd;
      }
      this.pushFinding(sink, rule, relPath, evidence[i] ?? '', lineNo, span, content);
    }
    return true;
  }

  /**
   * `scanSecrets` leg for `secrets` rules carrying flags `scanFast` would
   * drop (case-insensitive): the binding honours flags and returns UTF-16
   * spans. The binding deliberately does NOT apply scanner line semantics
   * (napi.rs:323-330), so hits are post-filtered here: line length guard,
   * `negativePattern` on the exact line, and first-hit-per-(line, rule)
   * deduplication like the JS line loop. Returns false on a malformed
   * reply so the caller falls back to JS.
   */
  private scanRulesNativeSecrets(
    relPath: string,
    content: string,
    rules: ScannerRule[],
    sink: ScanFinding[],
    scanSecrets: SecscanNative['scanSecrets'],
  ): boolean {
    if (typeof scanSecrets !== 'function') return false;
    let raw: ReturnType<NonNullable<SecscanNative['scanSecrets']>>;
    try {
      raw = scanSecrets(
        content,
        rules.map((r) => ({
          type: r.id,
          provider: r.category,
          pattern: r.pattern.source,
          flags: r.pattern.flags,
          confidence: r.confidence === 'high' ? 0.9 : r.confidence === 'medium' ? 0.6 : 0.3,
          description: r.title,
        })),
        [],
      );
    } catch {
      // Pattern rejected by the regex crate (no partial results) → JS fallback.
      return false;
    }
    if (!Array.isArray(raw)) return false;
    const seen = new Set<string>();
    for (const hit of raw) {
      const rule = rules.find((r) => r.id === hit?.type);
      if (!rule) return false;
      const { start, end } = hit;
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end > content.length ||
        content.slice(start, end) !== hit.value
      ) {
        return false;
      }
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      const nl = content.indexOf('\n', end);
      const lineEnd = nl === -1 ? content.length : nl;
      if (lineEnd - lineStart > 2000) continue; // minified/generated line guard
      if (!this.passesNegative(rule, content, start, end)) continue;
      const lineNo = countNewlines(content, 0, lineStart) + 1;
      const dedupKey = `${rule.id}:${lineStart}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      this.pushFinding(sink, rule, relPath, content.slice(lineStart, lineEnd), lineNo, {
        start,
        end,
      }, content);
    }
    return true;
  }

  /**
   * Merge ordering-fixing step for the native legs: a caller appending JS
   * findings after this segment would break line-major order, so instead
   * this helper re-sorts ONLY the slice `[start, sink.length)` just pushed
   * by the native legs and leaves earlier findings in `sink` untouched.
   */
  private sortAppendedSegment(sink: Array<{ locations: Array<{ startLine?: number }> }>, start: number): void {
    const seg = sink.slice(start);
    seg.sort((a, b) => (a.locations[0]?.startLine ?? 0) - (b.locations[0]?.startLine ?? 0));
    sink.splice(start, seg.length, ...seg);
  }

  /** `negativePattern` test on the exact line containing [start, end). */
  private passesNegative(rule: ScannerRule, content: string, start: number, end: number): boolean {
    const negative = rule.negativePattern;
    if (!negative) return true;
    const lineStart = content.lastIndexOf('\n', start - 1) + 1;
    const nl = content.indexOf('\n', end);
    const lineEnd = nl === -1 ? content.length : nl;
    negative.lastIndex = 0;
    return !negative.test(content.slice(lineStart, lineEnd));
  }

  scanContentFast(relPath: string, content: string, sink?: ScanFinding[]): ScanFinding[] {
    const findings = sink ?? [];
    const ext = extname(relPath).toLowerCase();
    const applicable = this.rules.filter(
      (r) => !r.fileExtensions || r.fileExtensions.includes(ext),
    );
    if (applicable.length === 0) return findings;

    // Native legs buffer into a scratch sink first: a malformed native reply
    // mid-leg (scanContentNative → null) must not leave half-pushed findings
    // behind — the JS fallback below re-scans every rule from scratch.
    const scratch: ScanFinding[] = [];
    const jsRules = this.scanContentNative(relPath, content, applicable, scratch, true);
    if (jsRules !== null) {
      const segStart = findings.length;
      findings.push(...scratch);
      if (jsRules.length > 0) this.scanContentJsFast(relPath, content, jsRules, findings);
      this.sortAppendedSegment(findings, segStart);
      return findings;
    }
    this.scanContentJsFast(relPath, content, applicable, findings);
    return findings;
  }

  /**
   * Original combined-alternation JS loop (the pre-native `scanContentFast`
   * fallback, kept intact). One global regex over the whole buffer; the
   * first rule whose pattern accepts the matched text (and whose negative
   * pattern rejects it on that text) owns the finding.
   */
  private scanContentJsFast(
    relPath: string,
    content: string,
    rules: ScannerRule[],
    sink: ScanFinding[],
  ): void {
    const combined = new RegExp(`(?:${rules.map((r) => r.pattern.source).join('|')})`, 'g');
    let match: RegExpExecArray | null;
    let lineNo = 1;
    let lastIndex = 0;
    while ((match = combined.exec(content)) !== null) {

      lineNo += countNewlines(content, lastIndex, match.index);
      lastIndex = match.index;
      const matchedText = match[0];
      const rule = rules.find(
        (r) => r.pattern.test(matchedText) && !r.negativePattern?.test(matchedText),
      );
      if (!rule) continue;
      this.pushFinding(sink, rule, relPath, matchedText, lineNo, {
        start: match.index,
        end: match.index + matchedText.length,
      });
      if (match.index === combined.lastIndex) combined.lastIndex++;
    }
  }

  private pushFinding(
    findings: ScanFinding[],
    rule: ScannerRule,
    relPath: string,
    matchedText: string,
    lineNo: number,
    span?: { start: number; end: number },
    content?: string,
  ): void {
    let raw = matchedText.trim().slice(0, MAX_EVIDENCE_LENGTH);
    // Exact-span redaction first: when the caller knows the match span,
    // replace precisely those bytes so no live credential survives in the
    // evidence even if the token heuristics below would miss it.
    let evidence = raw;
    if (span && content !== undefined) {
      // Rebuild evidence from the full content around the span so the
      // redacted span sits inside its line context.
      const lineStart = content.lastIndexOf('\n', span.start - 1) + 1;
      const nl = content.indexOf('\n', span.end);
      const lineEnd = nl === -1 ? content.length : nl;
      const lineText = content.slice(lineStart, lineEnd);
      const local = { start: span.start - lineStart, end: span.end - lineStart };
      evidence = redactSpanned(lineText, [local]).trim().slice(0, MAX_EVIDENCE_LENGTH);
      raw = evidence;
    } else if (span && rule.category === 'secrets') {
      evidence = redactSpanned(raw, [
        { start: 0, end: Math.min(span.end - span.start, raw.length) },
      ]);
    }
    // Never echo a live credential into findings/SARIF/reports: mask secret
    // matches at the source so every downstream consumer is safe by default.
    if (rule.category === 'secrets') {
      evidence = redactSecretEvidence(evidence);
    }
    findings.push({
      findingId: randomUUID(),
      ruleId: rule.id,
      title: rule.title,
      summary: `${rule.title} detected at ${relPath}:${lineNo}`,
      severity: { level: rule.severity },
      confidence: {
        level: rule.confidence,
        rationale: 'Line-based pattern match by the local rule engine.',
      },
      taxonomy: { category: rule.category, cwe: [...rule.cwe] },
      locations: [{ path: relPath, startLine: lineNo }],
      evidence,
      remediation: rule.remediation,
      fingerprints: {
        algorithm: 'ghita-scanner/v1',
        primary: fingerprint(rule.id, relPath, evidence),
      },
      provenance: { source: 'ghita-local-scanner' },
    });
  }

  // ── Scan-target resolution (path safety + containment) ──────────────────

  /**
   * Resolve the scan root to a canonical directory. Rejects anything that is
   * not an existing directory so the directory walk downstream is always safe.
   */
  private async normalizeRepository(repository: string, signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    const requested = resolve(expandTilde(repository));
    let canonical: string;
    try {
      canonical = await realpath(requested);
    } catch (error) {
      throw new InvalidScanTargetError(`Scan root does not exist: ${requested}`, { cause: error });
    }
    const info = await stat(canonical).catch(() => null);
    if (!info?.isDirectory()) {
      throw new InvalidScanTargetError(`Scan root is not a directory: ${canonical}`);
    }
    return canonical;
  }

  /**
   * Validate and canonicalize an explicit list of scoped paths. Every target
   * must exist and resolve to a location inside `root`; results are returned as
   * de-duplicated, POSIX-relative paths.
   */
  private async normalizeTargetPaths(
    root: string,
    target: 'repository' | readonly string[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (target === 'repository') return [];
    if (!Array.isArray(target) || target.length === 0) {
      throw new InvalidScanTargetError('A scoped scan needs at least one path.');
    }

    const seen = new Set<string>();
    for (const raw of target) {
      throwIfAborted(signal);
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new InvalidScanTargetError('Scoped paths must be non-empty strings.');
      }
      const expanded = expandTilde(raw);
      const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
      if (!existsSync(absolute)) {
        throw new InvalidScanTargetError(`Scoped path does not exist: ${raw}`);
      }
      const canonical = await realpath(absolute);
      const contained = toContainedRelative(root, canonical);
      if (contained === null) {
        throw new InvalidScanTargetError(`Scoped path escapes the scan root: ${raw}`);
      }
      seen.add(contained);
    }
    return [...seen];
  }

  private async collectFiles(dir: string, sink: string[], signal?: AbortSignal): Promise<number> {
    let skipped = 0;
    throwIfAborted(signal);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      throwIfAborted(signal);
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (this.excludedDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        skipped += await this.collectFiles(full, sink, signal);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (SCANNABLE_EXTENSIONS.has(ext) || entry.name.startsWith('.env')) {
          sink.push(full);
        } else {
          skipped++;
        }
      }
    }
    return skipped;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function fingerprint(ruleId: string, path: string, evidence: string): string {
  return createHash('sha256')
    .update(`${ruleId}|${path}|${evidence.replace(/\s+/g, ' ')}`)
    .digest('hex');
}

function countNewlines(content: string, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (content.charCodeAt(i) === 10) count++;
  }
  return count;
}

function countBySeverity(findings: ScanFinding[]): Record<FindingSeverityLevel, number> {
  const counts: Record<FindingSeverityLevel, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    informational: 0,
  };
  for (const f of findings) counts[f.severity.level]++;
  return counts;
}

function computeScore(counts: Record<FindingSeverityLevel, number>): number {
  const penalty = counts.critical * 25 + counts.high * 10 + counts.medium * 4 + counts.low;
  return Math.max(0, 100 - penalty);
}

/**
 * Return `child` as a POSIX-relative path when it is inside `root`, or null
 * when it would escape the root (guards against `..` traversal and absolute
 * paths on a different drive/mount).
 */
function toContainedRelative(root: string, child: string): string | null {
  const rel = relative(root, child);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

/** Expand a leading `~` / `~/` to the current user's home directory. */
function expandTilde(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return resolve(homedir(), value.slice(2).replace(/^[/\\]+/, ''));
  }
  return value;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw signal.reason ?? new Error('The scan was aborted.');
  }
}

/**
 * Redact exact byte/char spans produced by a scanner (e.g. secscan
 * `match_starts`/`match_ends` or regex match indices). Spans are applied in
 * reverse order so earlier offsets stay valid. Adjacent spans separated only
 * by whitespace collapse into a single replacement to keep output readable.
 */
export function redactSpanned(
  content: string,
  spans: Array<{ start: number; end: number }>,
  replacement = '[REDACTED]',
): string {
  if (spans.length === 0) return content;
  const sorted = [...spans]
    .filter((s) => s.start >= 0 && s.end > s.start && s.end <= content.length)
    .sort((a, b) => b.start - a.start);

  let out = content;
  let lastStart = Number.POSITIVE_INFINITY;
  for (const span of sorted) {
    // Skip spans swallowed by an already-applied (later, longer) replacement.
    if (span.end > lastStart) continue;
    out = out.slice(0, span.start) + replacement + out.slice(span.end);
    lastStart = span.start;
  }
  return out;
}

/**
 * Mask the credential-looking tokens inside a secret-match evidence string.
 * Keeps the surrounding code context (so the finding is still actionable)
 * but reduces any long opaque token to `first4…last4` — the same contract as
 * `maskKey`. Applied at scan time so findings, SARIF, markdown reports and any
 * other consumer never receive a working credential.
 */
export function redactSecretEvidence(evidence: string): string {
  return evidence.replace(SECRET_TOKEN_PATTERN, (token) => {
    if (token.length <= 8) return '[REDACTED]';
    return `${token.slice(0, 4)}…${token.slice(-4)}`;
  });
}

/** Long opaque tokens that can be credentials (keys, JWTs, connection strings). */
const SECRET_TOKEN_PATTERN = /[A-Za-z0-9_\-+/=.]{16,}/g;

/**
 * Look-around marker: the Rust regex crate has no look-around support, so
 * rules whose source contains one stay on the JS legs (same marker the
 * `scanSecrets` wrapper in ai-engine uses).
 */
const HAS_LOOKAROUND = /\(\?[<=!]/;

/**
 * Append per-leg native buckets to `sink` in scanContentJsLines order
 * (line-major): a stable sort by start line restores the interleaving the
 * JS loop would have produced across legs without disturbing within-leg
 * (position, then rule) order.
 */
function mergeFindingBuckets(sink: ScanFinding[], buckets: ScanFinding[][]): void {
  const all: ScanFinding[] = [];
  for (const bucket of buckets) all.push(...bucket);
  all.sort(
    (a, b) => (a.locations[0]?.startLine ?? 0) - (b.locations[0]?.startLine ?? 0),
  );
  sink.push(...all);
}

/**
 * Incremental UTF-8 byte offset → JS string index (UTF-16 code units)
 * converter for `scanFast` spans. Offsets arrive in ascending order, so the
 * cursor only moves forward: total work is O(content) per scan instead of
 * re-encoding per match. Returns null when an offset falls in the middle
 * of a multi-byte character or past the end of the content — the caller
 * treats that as a malformed native reply and falls back to JS.
 *
 * JS strings iterate by UTF-16 code unit while UTF-8 encodes each scalar
 * value in 1–4 bytes; walking code points keeps both counters in lockstep
 * (astral characters count 2 UTF-16 units, everything else 1).
 */
class Utf8ByteToUtf16Index {
  private bytePos = 0;
  private indexPos = 0;
  private readonly byteLength: number;

  constructor(private readonly content: string) {
    // Encoded once up front so convert() stays O(1) per call after the
    // forward walk instead of re-measuring the whole string every time.
    this.byteLength = Buffer.byteLength(content, 'utf8');
  }

  convert(byteOffset: number): number | null {
    if (!Number.isInteger(byteOffset) || byteOffset < this.bytePos) return null;
    if (byteOffset > this.byteLength) return null;
    while (this.bytePos < byteOffset) {
      const cp = this.content.codePointAt(this.indexPos);
      if (cp === undefined) return null;
      this.bytePos += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      this.indexPos += cp > 0xffff ? 2 : 1;
      if (this.bytePos > byteOffset) return null; // mid-character boundary
    }
    return this.indexPos;
  }
}
