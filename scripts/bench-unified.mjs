#!/usr/bin/env node

// Unified CPU benchmark — ONE harness, ONE build, min-of-9 for BOTH the JS and
// the native path of every probe.
//
// Why this exists (P0.3): the old split (bench-cpu.mjs single-run JS vs
// bench-native.mjs min-of-3 native, two different builds) produced the bogus
// "scanner 17.72 ms native vs 15.0 ms JS" comparison. Both numbers were
// measured differently. Here every probe runs the same number of iterations on
// the same inputs in the same process, and the native column is only filled
// when a compiled addon actually loaded — otherwise it says `unavailable`
// instead of silently falling back to JS and calling it native.
//
// Usage:
//   node scripts/bench-unified.mjs               # run + print table
//   node scripts/bench-unified.mjs --json        # machine-readable
//   node scripts/bench-unified.mjs --baseline    # gate vs docs/perf-unified-baseline.json
//   node scripts/bench-unified.mjs --write-baseline
//   node scripts/bench-unified.mjs --only bm25,scanner

import { performance } from 'node:perf_hooks';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadNative } from '../packages/native-bridge/dist/index.js';
import { genCode, makeChunks, makeEdges, ensureTsCorpus } from './bench-cpu.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(root, 'docs', 'perf-unified-baseline.json');
const REGRESSION_THRESHOLD = 0.1; // 10%
const RUNS = 9; // min-of-9 for every probe, JS and native alike
const AST_FILES = 1000;

// ---------------------------------------------------------------------------
// Inputs — built ONCE, shared by the JS and native side of each probe.
// ---------------------------------------------------------------------------

/** Same 5 secret-scanning rules on both sides, same shape the addon expects. */
const SCAN_RULES = [
  { id: 'sk', pattern: 'sk-(?:proj-|org-|ant-)?[A-Za-z0-9_-]{20,}', negative: 'example' },
  { id: 'aws', pattern: 'AKIA[0-9A-Z]{16}', negative: undefined },
  { id: 'ghp', pattern: 'ghp_[A-Za-z0-9]{20,}', negative: undefined },
  { id: 'pkey', pattern: 'BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY', negative: undefined },
  {
    id: 'cred',
    pattern: '(?:password|secret|token|api_key)\\s*[:=]\\s*["\'"][^"\'"]{8,}["\'"]',
    negative: undefined,
  },
];

function buildInputs() {
  const code = genCode(5);
  const jsChunks = makeChunks(10_000);
  const nativeChunks = jsChunks.map((c, i) => ({ id: i, text: c.text }));
  const edges = makeEdges(20_000);
  const from = new Uint32Array(edges.length);
  const to = new Uint32Array(edges.length);
  const weights = new Float32Array(edges.length).fill(1);
  for (let i = 0; i < edges.length; i++) {
    from[i] = edges[i][0];
    to[i] = edges[i][1];
  }
  const corpusDir = join(root, '.bench-tmp', 'corpus');
  const corpus = ensureTsCorpus(corpusDir, AST_FILES);
  const specs = corpus.map((fp) => ({ filePath: fp, content: readFileSync(fp, 'utf-8') }));
  return { code, jsChunks, nativeChunks, from, to, weights, corpus, specs, corpusDir };
}

// ---------------------------------------------------------------------------
// Probe registry. Each entry: { label, nativeKey?, js: (input) => number,
// native?: (input, impl) => number, skip?: reason }
//
// A probe WITHOUT `native` is JS-only by design and reports
// `native: 'unavailable'` — there is no Rust counterpart to compare against.
// A probe with `skip` is deliberately not measured; the reason is printed so a
// missing number is never mistaken for a fast one.
// ---------------------------------------------------------------------------

const PROBES = [
  {
    key: 'scanner',
    label: 'secret scan, 5 MB code',
    async load() {
      const secscan = loadNative('secscan', {});
      return secscan.native && typeof secscan.impl.scanFast === 'function'
        ? { impl: secscan.impl, nativeKey: 'secscan' }
        : null;
    },
    js: ({ code }) => {
      const t0 = performance.now();
      // TB6: mirror the production JS fast path (engine.ts scanContentFast
      // fallback) so the comparison is apples-to-apples. A bare match() skips
      // the per-match rule attribution + negative filter that native scanFast
      // performs, which made the old "native 0.49x" number meaningless.
      const ruleRes = SCAN_RULES.map((r) => ({
        re: new RegExp(r.pattern),
        neg: r.negative ? new RegExp(r.negative) : null,
      }));
      const combined = new RegExp(`(?:${ruleRes.map((r) => r.re.source).join('|')})`, 'g');
      let findings = 0;
      let match;
      while ((match = combined.exec(code)) !== null) {
        const text = match[0];
        if (ruleRes.some((r) => r.re.test(text) && !(r.neg && r.neg.test(text)))) findings++;
        if (combined.lastIndex === match.index) combined.lastIndex++;
      }
      return { ms: performance.now() - t0, findings };
    },
    native: ({ code }, impl) => {
      const t0 = performance.now();
      const res = impl.scanFast(code, SCAN_RULES, false);
      return { ms: performance.now() - t0, findings: res.lines.length };
    },
  },
  {
    key: 'bm25.build',
    label: 'BM25 index build, 10k chunks',
    async load() {
      const retrieval = loadNative('retrieval', {});
      return retrieval.native && typeof retrieval.impl.Bm25Index === 'function'
        ? { impl: retrieval.impl, nativeKey: 'retrieval' }
        : null;
    },
    js: ({ jsChunks }, { BM25Index }) => {
      const t0 = performance.now();
      const idx = new BM25Index(jsChunks);
      return { ms: performance.now() - t0, units: idx.query('networking protocol').length };
    },
    native: ({ nativeChunks }, impl) => {
      const t0 = performance.now();
      const idx = new impl.Bm25Index(nativeChunks, 1.5, 0.75);
      return { ms: performance.now() - t0, units: idx.size };
    },
  },
  {
    key: 'bm25.query',
    label: 'BM25 query, 10k chunks',
    async load() {
      const retrieval = loadNative('retrieval', {});
      return retrieval.native && typeof retrieval.impl.Bm25Index === 'function'
        ? { impl: retrieval.impl, nativeKey: 'retrieval' }
        : null;
    },
    // Index is built once outside the timed region — this probe measures query only.
    js: (_input, _mods, _impl, prep) => {
      const t0 = performance.now();
      const out = prep.jsIndex.query('networking protocol', 5);
      return { ms: performance.now() - t0, units: out.length };
    },
    native: (_input, _impl, prep) => {
      const t0 = performance.now();
      const out = prep.nativeIndex.query('networking protocol', 5);
      return { ms: performance.now() - t0, units: out.ids.length };
    },
    prep: ({ jsChunks, nativeChunks }, { BM25Index }, native) => ({
      jsIndex: new BM25Index(jsChunks),
      nativeIndex: native ? new native.impl.Bm25Index(nativeChunks, 1.5, 0.75) : null,
    }),
  },
  {
    key: 'pagerank',
    label: 'PageRank, 20k nodes x 30 iters',
    async load() {
      const codegraph = loadNative('codegraph', {});
      return codegraph.native && typeof codegraph.impl.pagerank === 'function'
        ? { impl: codegraph.impl, nativeKey: 'codegraph' }
        : null;
    },
    js: ({ from, to }, { pagerankTyped }) => {
      const t0 = performance.now();
      pagerankTyped(
        20_000,
        Array.from({ length: from.length }, (_, i) => [from[i], to[i]]),
      );
      return { ms: performance.now() - t0, units: 20_000 };
    },
    native: ({ from, to, weights }, impl) => {
      const t0 = performance.now();
      impl.pagerank(20_000, from, to, weights, 0.85, 30);
      return { ms: performance.now() - t0, units: 20_000 };
    },
  },
  {
    key: 'ast.parse',
    label: `AST parse, ${AST_FILES} TS files`,
    async load() {
      const codegraph = loadNative('codegraph', {});
      return codegraph.native && typeof codegraph.impl.parseFiles === 'function'
        ? { impl: codegraph.impl, nativeKey: 'codegraph' }
        : null;
    },
    js: async ({ corpus }, { parseFiles }) => {
      const t0 = performance.now();
      const out = parseFiles(corpus, { forceJs: true });
      return { ms: performance.now() - t0, units: out.nodes.length };
    },
    native: async ({ specs }, impl) => {
      const t0 = performance.now();
      const out = impl.parseFiles(specs);
      return {
        ms: performance.now() - t0,
        units: out.reduce((a, f) => a + f.symbols.length, 0),
      };
    },
  },
  {
    key: 'cache.lru',
    label: 'LRU cache 20k get/set',
    js: (_input, { LRUCache }) => {
      const cache = new LRUCache({ maxSize: 5000, cleanupInterval: 0 });
      const t0 = performance.now();
      for (let i = 0; i < 20_000; i++) {
        cache.set(`k${i}`, i);
        cache.get(`k${i % 5000}`);
      }
      const ms = performance.now() - t0;
      cache.destroy();
      return { ms, units: 20_000 };
    },
    // No Rust LRU addon exists — JS-only by design.
  },
  {
    key: 'sse.decode',
    label: 'SSE decode 2k events',
    async load() {
      const engine = loadNative('engine', {});
      return engine.native && typeof engine.impl.SseDecoder === 'function'
        ? { impl: engine.impl, nativeKey: 'engine' }
        : null;
    },
    prep: (_input, { SSEEncoder }) => {
      const events = Array.from({ length: 2000 }, (_, i) => SSEEncoder.contentDelta(`token ${i} `));
      return { wire: events.map((e) => SSEEncoder.encode(e)).join('') };
    },
    js: (_input, { SSEDecoder }, _impl, prep) => {
      const decoder = new SSEDecoder();
      const t0 = performance.now();
      let count = 0;
      // Same chunking a real transport produces (~4 KB reads).
      for (let off = 0; off < prep.wire.length; off += 4096) {
        count += decoder.decode(prep.wire.slice(off, off + 4096)).length;
      }
      count += decoder.flush() ? 1 : 0;
      return { ms: performance.now() - t0, units: count };
    },
    native: (_input, impl, prep) => {
      const decoder = new impl.SseDecoder();
      const t0 = performance.now();
      let count = 0;
      for (let off = 0; off < prep.wire.length; off += 4096) {
        count += decoder.decode(prep.wire.slice(off, off + 4096)).length;
      }
      count += decoder.flush() ? 1 : 0;
      return { ms: performance.now() - t0, units: count };
    },
  },
  {
    key: 'hashcash',
    label: 'hashcash mint, 16 bits',
    js: (_input, { mintHashcash }) => {
      const t0 = performance.now();
      const stamp = mintHashcash('bench', { bits: 16, maxAttempts: 1 << 22 });
      return { ms: performance.now() - t0, units: stamp ? 1 : 0 };
    },
    // No Rust hashcash addon exists — JS-only by design.
  },
  {
    key: 'computer-use',
    label: 'image-template match',
    skip:
      'no image-template matcher implemented — createMatchRequest() only normalises ' +
      '{haystack, needle, confidence}; there is no pixel comparison to time',
  },
  {
    key: 'ipc.roundtrip',
    label: 'Tauri IPC round-trip',
    skip:
      'requires a running Tauri app + sidecar socket; the harness is a plain Node ' +
      'process with no webview, so there is no IPC channel to measure',
  },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function parseOnly(argv) {
  const eq = argv.find((a) => a.startsWith('--only='));
  if (eq) return new Set(eq.slice('--only='.length).split(',').filter(Boolean));
  const i = argv.indexOf('--only');
  if (i !== -1 && argv[i + 1]) {
    return new Set(argv[i + 1].split(',').filter(Boolean));
  }
  return null;
}

const ONLY = parseOnly(process.argv);

async function measure(fn, runs) {
  let best = Infinity;
  let last = null;
  for (let i = 0; i < runs; i++) {
    const out = await fn();
    const ms = typeof out === 'number' ? out : out.ms;
    if (ms < best) best = ms;
    last = out;
  }
  return { ms: best, detail: last };
}

async function runAll() {
  const input = buildInputs();
  const results = { meta: {}, probes: {} };

  results.meta = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    runs: RUNS,
    aggregate: 'min',
    astFiles: AST_FILES,
  };

  // Module namespaces the JS side of the probes needs.
  const mods = {
    BM25Index: (await import('../packages/ingest/dist/retrieval.js')).BM25Index,
    pagerankTyped: (await import('./bench-cpu.mjs')).pagerankTyped,
    parseFiles: (await import('../packages/code-graph/dist/ast-parser.js')).parseFiles,
    LRUCache: (await import('../packages/ai-engine/dist/cache/lru-cache.js')).LRUCache,
    SSEDecoder: (await import('../packages/ai-engine/dist/providers/sse-stream.js')).SSEDecoder,
    SSEEncoder: (await import('../packages/ai-engine/dist/providers/sse-stream.js')).SSEEncoder,
    mintHashcash: (await import('../packages/security/dist/index.js')).mintHashcash,
  };

  for (const probe of PROBES) {
    if (ONLY && !ONLY.has(probe.key)) continue;

    if (probe.skip) {
      results.probes[probe.key] = {
        label: probe.label,
        status: 'skipped',
        reason: probe.skip,
      };
      continue;
    }

    let native = null;
    if (probe.load) {
      try {
        native = await probe.load();
      } catch {
        native = null;
      }
    }

    const prep = probe.prep ? probe.prep(input, mods, native) : undefined;

    const jsRun = await measure(() => probe.js(input, mods, native, prep), RUNS);
    const entry = {
      label: probe.label,
      jsMs: jsRun.ms,
      jsUnits: jsRun.detail?.units,
      native: 'unavailable',
    };

    if (native) {
      const nativeRun = await measure(() => probe.native(input, native.impl, prep), RUNS);
      entry.native = 'available';
      entry.nativeMs = nativeRun.ms;
      entry.nativeUnits = nativeRun.detail?.units;
      entry.nativeKey = native.nativeKey;
      entry.speedup = nativeRun.ms > 0 ? jsRun.ms / nativeRun.ms : null;
    } else if (probe.native) {
      entry.native = 'not-built';
    }

    results.probes[probe.key] = entry;
  }

  return results;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function fmt(results) {
  const lines = [];
  lines.push(`node ${results.meta.node} · ${results.meta.platform} · min-of-${results.meta.runs}`);
  lines.push('');
  const pad = (s, n) => String(s).padEnd(n);
  lines.push(
    `  ${pad('probe', 14)}${pad('JS (ms)', 12)}${pad('native (ms)', 14)}${pad('speedup', 10)}note`,
  );
  for (const [key, p] of Object.entries(results.probes)) {
    if (p.status === 'skipped') {
      lines.push(
        `  ${pad(key, 14)}${pad('-', 12)}${pad('-', 14)}${pad('-', 10)}skipped: ${p.reason}`,
      );
      continue;
    }
    const nativeMs = p.nativeMs !== undefined ? p.nativeMs.toFixed(3) : p.native;
    const speedup =
      p.speedup !== null && p.speedup !== undefined ? `${p.speedup.toFixed(2)}x` : '-';
    lines.push(
      `  ${pad(key, 14)}${pad(p.jsMs.toFixed(3), 12)}${pad(nativeMs, 14)}${pad(speedup, 10)}`,
    );
  }
  return lines.join('\n');
}

function checkBaseline(results) {
  if (!existsSync(BASELINE_PATH)) return { ok: true, note: 'no baseline yet' };
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8'));
  const failures = [];
  for (const [key, p] of Object.entries(results.probes)) {
    if (p.status === 'skipped') continue;
    const base = baseline.probes?.[key];
    if (!base) continue;
    for (const field of ['jsMs', 'nativeMs']) {
      const value = p[field];
      const ref = base[field];
      if (typeof value !== 'number' || typeof ref !== 'number') continue;
      const absolute = value - ref;
      if (value > ref * (1 + REGRESSION_THRESHOLD) && absolute > 0.5) {
        failures.push(
          `${key}.${field}: ${value.toFixed(3)} > baseline ${ref.toFixed(3)} ` +
            `(+${((value / ref - 1) * 100).toFixed(0)}%)`,
        );
      }
    }
  }
  return failures.length === 0
    ? { ok: true, note: `within ${REGRESSION_THRESHOLD * 100}% of baseline` }
    : { ok: false, note: failures.join('; ') };
}

function writeBaseline(results) {
  mkdirSync(dirname(BASELINE_PATH), { recursive: true });
  const probes = {};
  for (const [key, p] of Object.entries(results.probes)) {
    if (p.status === 'skipped') continue;
    probes[key] = { label: p.label };
    if (typeof p.jsMs === 'number') probes[key].jsMs = p.jsMs;
    if (typeof p.nativeMs === 'number') probes[key].nativeMs = p.nativeMs;
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ meta: results.meta, probes }, null, 2)}\n`);
  return BASELINE_PATH;
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href
) {
  const results = await runAll();

  if (process.argv.includes('--write-baseline')) {
    process.stdout.write(`wrote ${writeBaseline(results)}\n`);
  } else if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } else {
    process.stdout.write(`${fmt(results)}\n`);
    if (process.argv.includes('--baseline')) {
      const check = checkBaseline(results);
      process.stdout.write(`[gate] ${check.note}\n`);
      if (!check.ok) process.exitCode = 1;
    }
  }
}
