#!/usr/bin/env node

// T3 scale probe — SSE native vs JS at LARGE load (>=100k events), to decide
// whether the native (Rust/napi) SSE path should be enabled in production.
//
// Standalone companion to scripts/bench-unified.mjs (which keeps the small
// 2k-event `sse.decode` probe). It measures THREE variants over the SAME wire
// so the comparison is honest end-to-end:
//
//   1. js            — packages/ai-engine SSEDecoder.decode(): returns already
//                      PARSED SSEStreamEvent[] (includes the full JSON.parse).
//   2. native-addon  — engine addon impl.SseDecoder.decode(): returns raw JSON
//                      string[] (Rust validates via serde_json but the JS side
//                      does NOT re-parse). Isolates napi crossing + Rust decode
//                      + Vec<String> -> JS array/string allocation.
//   3. native-bridge — the REAL production bridge createNativeSSEDecoder()
//                      .decode(): addon strings + parseNativeEvent (a SECOND
//                      JSON.parse per event + type guards) -> parsed events.
//                      This is exactly what production runs with GHITA_SSE=native.
//
// Why three: the current bench-unified `sse.decode` compares JS(parsed) against
// native-addon(unparsed) — it never charges the native path for the TS-side JSON
// parse the bridge does. Variant 3 fixes that so the JS-vs-native verdict reflects
// the true production cost. The parse delta (bridge - addon) isolates the JSON
// re-parse cost; (addon - js) isolates the napi/allocation cost.
//
// Harness pattern mirrors bench-unified.mjs: load/prep/measure, RUNS=9,
// aggregate=min. Chunking stays 4096 bytes/chunk (real transport behaviour);
// chunks are pre-sliced once in prep so the timed region measures pure
// decode+parse over identical inputs for all three variants.
//
// Usage:
//   node scripts/bench-sse-scale.mjs                      # default sweep
//   node scripts/bench-sse-scale.mjs --events=100000      # single size
//   node scripts/bench-sse-scale.mjs --events=100000,250000,500000
//   node scripts/bench-sse-scale.mjs --json

import { performance } from 'node:perf_hooks';

const RUNS = 9; // min-of-9 for every variant, same as bench-unified.mjs
const CHUNK = 4096; // bytes per chunk — matches the transport-shaped sse.decode probe
const DEFAULT_EVENTS = [100_000, 250_000, 500_000];

// The bridge only enables itself when GHITA_SSE === 'native' (isNativeSSEEnabled).
// Set it for this benchmark process so createNativeSSEDecoder() returns a real
// decoder. Read at call time, not import time, so setting it early is sufficient.
process.env.GHITA_SSE = 'native';

const { loadNative } = await import('../packages/native-bridge/dist/index.js');
const { SSEDecoder, SSEEncoder } = await import(
  '../packages/ai-engine/dist/providers/sse-stream.js'
);
const { createNativeSSEDecoder } = await import(
  '../packages/ai-engine/dist/providers/sse-native-bridge.js'
);

// --- args ---
function parseIntList(raw) {
  return raw
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}
function parseEvents(argv) {
  const eq = argv.find((a) => a.startsWith('--events='));
  if (eq) return parseIntList(eq.slice('--events='.length));
  const i = argv.indexOf('--events');
  if (i !== -1 && argv[i + 1]) return parseIntList(argv[i + 1]);
  return DEFAULT_EVENTS;
}
const EVENTS = parseEvents(process.argv);
const JSON_OUT = process.argv.includes('--json');

// --- load native addon (native-addon variant + shape gate for the bridge) ---
const engine = loadNative('engine', {});
const addonOk = engine.native && typeof engine.impl?.SseDecoder === 'function';
// The bridge returns null when GHITA_SSE is off / addon missing / misshapen.
// Probe once up front so a null decoder is reported, not thrown mid-measure.
const bridgeProbe = addonOk ? createNativeSSEDecoder() : null;
const bridgeOk = bridgeProbe !== null;

// --- wire builder: n content_delta events encoded to SSE text (as the probe does) ---
function buildWire(n) {
  const parts = new Array(n);
  for (let i = 0; i < n; i++) {
    parts[i] = SSEEncoder.encode(SSEEncoder.contentDelta(`token ${i} `));
  }
  return parts.join('');
}

function sliceChunks(wire) {
  const chunks = new Array(Math.ceil(wire.length / CHUNK));
  let c = 0;
  for (let off = 0; off < wire.length; off += CHUNK) {
    chunks[c++] = wire.slice(off, off + CHUNK);
  }
  chunks.length = c;
  return chunks;
}

async function measure(fn, runs) {
  let best = Infinity;
  let last = null;
  for (let i = 0; i < runs; i++) {
    const out = fn();
    const ms = typeof out === 'number' ? out : out.ms;
    if (ms < best) best = ms;
    last = out;
  }
  return { ms: best, detail: last };
}

// --- variant runners (each builds a FRESH decoder inside the timed region,
//     mirroring how bench-unified constructs the decoder per run) ---
function runJs(chunks) {
  const decoder = new SSEDecoder();
  const t0 = performance.now();
  let count = 0;
  for (const chunk of chunks) count += decoder.decode(chunk).length;
  count += decoder.flush() ? 1 : 0;
  return { ms: performance.now() - t0, units: count };
}

function runNativeAddon(chunks) {
  const decoder = new engine.impl.SseDecoder();
  const t0 = performance.now();
  let count = 0;
  for (const chunk of chunks) count += decoder.decode(chunk).length;
  const f = decoder.flush();
  count += f ? 1 : 0;
  return { ms: performance.now() - t0, units: count };
}

function runNativeBridge(chunks) {
  const decoder = createNativeSSEDecoder();
  if (!decoder) throw new Error('createNativeSSEDecoder() returned null');
  const t0 = performance.now();
  let count = 0;
  for (const chunk of chunks) count += decoder.decode(chunk).length;
  count += decoder.flush() ? 1 : 0;
  return { ms: performance.now() - t0, units: count };
}

// --- sweep ---
const results = {
  meta: {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    runs: RUNS,
    aggregate: 'min',
    chunkBytes: CHUNK,
    addonOk,
    bridgeOk,
    ghitaSSE: process.env.GHITA_SSE,
  },
  sizes: [],
};

for (const n of EVENTS) {
  const wire = buildWire(n);
  const chunks = sliceChunks(wire);
  const wireKb = wire.length / 1024;

  const js = await measure(() => runJs(chunks), RUNS);
  const addon = addonOk ? await measure(() => runNativeAddon(chunks), RUNS) : null;
  const bridge = bridgeOk ? await measure(() => runNativeBridge(chunks), RUNS) : null;

  results.sizes.push({
    events: n,
    wireKb: Number(wireKb.toFixed(1)),
    chunks: chunks.length,
    // parity check: every variant must decode exactly n events (wire ends in \n\n)
    units: { js: js.detail.units, addon: addon?.detail.units ?? null, bridge: bridge?.detail.units ?? null },
    jsMs: js.ms,
    nativeAddonMs: addon?.ms ?? null,
    nativeBridgeMs: bridge?.ms ?? null,
    speedupAddon: addon && addon.ms > 0 ? js.ms / addon.ms : null, // JS / native-addon
    speedupBridge: bridge && bridge.ms > 0 ? js.ms / bridge.ms : null, // JS / native-bridge (prod)
    parseDeltaMs: bridge && addon ? bridge.ms - addon.ms : null, // TS-side JSON re-parse cost
    napiDeltaMs: addon && js ? addon.ms - js.ms : null, // native-addon minus JS
    nsPerEvent: {
      js: (js.ms * 1e6) / n,
      addon: addon ? (addon.ms * 1e6) / n : null,
      bridge: bridge ? (bridge.ms * 1e6) / n : null,
    },
  });
}

// --- output ---
function fmt() {
  const lines = [];
  lines.push(
    `node ${results.meta.node} · ${results.meta.platform} · min-of-${results.meta.runs} · chunk=${results.meta.chunkBytes}B`,
  );
  lines.push(
    `addon=${results.meta.addonOk ? 'loaded' : 'MISSING'} · bridge=${results.meta.bridgeOk ? 'loaded' : 'NULL'} · GHITA_SSE=${results.meta.ghitaSSE}`,
  );
  lines.push('');
  const pad = (s, n) => String(s).padStart(n);
  const head =
    '  ' +
    pad('events', 9) +
    pad('wireKB', 9) +
    pad('JS ms', 10) +
    pad('addon ms', 10) +
    pad('bridge ms', 11) +
    pad('JS/addon', 10) +
    pad('JS/bridge', 11) +
    pad('parseΔ', 9);
  lines.push(head);
  for (const s of results.sizes) {
    const parity =
      s.units.js === s.events &&
      (s.units.addon === null || s.units.addon === s.events) &&
      (s.units.bridge === null || s.units.bridge === s.events)
        ? ''
        : `  [PARITY MISMATCH js=${s.units.js} addon=${s.units.addon} bridge=${s.units.bridge}]`;
    lines.push(
      '  ' +
        pad(s.events, 9) +
        pad(s.wireKb.toFixed(0), 9) +
        pad(s.jsMs.toFixed(2), 10) +
        pad(s.nativeAddonMs !== null ? s.nativeAddonMs.toFixed(2) : '-', 10) +
        pad(s.nativeBridgeMs !== null ? s.nativeBridgeMs.toFixed(2) : '-', 11) +
        pad(s.speedupAddon !== null ? `${s.speedupAddon.toFixed(2)}x` : '-', 10) +
        pad(s.speedupBridge !== null ? `${s.speedupBridge.toFixed(2)}x` : '-', 11) +
        pad(s.parseDeltaMs !== null ? `${s.parseDeltaMs >= 0 ? '+' : ''}${s.parseDeltaMs.toFixed(2)}` : '-', 9) +
        parity,
    );
  }
  lines.push('');
  lines.push('  JS/addon = speedup of native-addon vs JS (>1 => native-addon faster)');
  lines.push('  JS/bridge = speedup of the REAL production native path vs JS (>1 => native wins)');
  lines.push('  parseΔ = bridge ms - addon ms = TS-side JSON re-parse cost added by the bridge');
  return lines.join('\n');
}

if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
} else {
  process.stdout.write(`${fmt()}\n`);
}