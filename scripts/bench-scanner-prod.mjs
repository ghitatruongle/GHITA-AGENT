#!/usr/bin/env node
// D2 — production-representative scanner benchmark.
//
// The bench-unified "scanner" probe compares native scanFast against a SYNTHETIC
// JS path (combined regex + .some() attribution) that does NOT count lines. But
// the REAL production JS fallback (SecurityScanner.scanContentFast with
// forceJsScanFast=true) additionally runs `countNewlines` — a scalar charCodeAt
// loop (engine.ts:454) — for line numbers on every match. So the old probe
// understated the JS path and made native look ~2x slower than it is in prod.
//
// This script times the two ACTUAL production paths on the same input, at the
// production size cap (maxFileSizeBytes = 1MB), min-of-N:
//   native  = scanContentFast with forceJsScanFast=false (addon scanFast)
//   js      = scanContentFast with forceJsScanFast=true  (JS fallback + countNewlines)
//
// Usage: node scripts/bench-scanner-prod.mjs [--mb=1] [--runs=9]

import { performance } from 'node:perf_hooks';
import { SecurityScanner } from '../packages/security/dist/index.js';
import { genCode } from './bench-cpu.mjs';

const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
};
const MB = arg('mb', 1);
const RUNS = arg('runs', 9);

const code = genCode(MB);
const scanner = new SecurityScanner();

function bench(forceJs) {
  SecurityScanner.forceJsScanFast = forceJs;
  let best = Infinity;
  let findings = 0;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const r = scanner.scanContentFast('bench.ts', code);
    const ms = performance.now() - t0;
    if (ms < best) best = ms;
    findings = r.length;
  }
  SecurityScanner.forceJsScanFast = false; // reset default
  return { ms: best, findings };
}

// Warm up JIT + addon load so neither mode is penalised by first-call cost.
bench(false);
bench(true);

const native = bench(false);
const js = bench(true);

console.log(`scanner-prod: size=${MB}MB runs=${RUNS} (min) node=${process.version}`);
console.log(`  native-first (scanFast addon) : ${native.ms.toFixed(3)} ms  findings=${native.findings}`);
console.log(`  JS fallback (countNewlines)   : ${js.ms.toFixed(3)} ms  findings=${js.findings}`);
const ratio = native.ms / js.ms;
console.log(`  ratio native/js = ${ratio.toFixed(2)}x  ${ratio < 1 ? '→ NATIVE FASTER (keep native-first)' : '→ JS FASTER (native-first costs ' + ((ratio - 1) * 100).toFixed(0) + '%)'}`);
console.log(`  findings parity: ${native.findings === js.findings ? 'MATCH' : `DIFFER by ${Math.abs(native.findings - js.findings)} (native tests negative on full line, JS on matchedText — known semantic nuance)`}`);