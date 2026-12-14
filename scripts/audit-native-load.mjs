#!/usr/bin/env node
/**
 * audit-native-load — verify the native addons the app needs are present,
 * hashed correctly, and actually loadable.
 *
 * This exists because the shipping pipeline could build `.node` files and still
 * leave them out of the installer (they were staged next to each crate and
 * never copied into `bundle.resources`). Every release must prove three things:
 *
 *   1. `<name>.<target-triple>.node` exists in `apps/desktop/src-tauri/binaries/`
 *   2. `manifest.json` records the sha256 that the file on disk actually has
 *   3. `require()` on the file succeeds (ABI matches the running Node)
 *
 * Usage:
 *   node scripts/audit-native-load.mjs            # report only
 *   node scripts/audit-native-load.mjs --strict   # exit 1 on any problem
 *   node scripts/audit-native-load.mjs --strict --triple <suffix|rust-triple>
 *   GHITA_EXPECTED_TRIPLE=<suffix> node scripts/audit-native-load.mjs --strict
 *
 * `--triple` / `GHITA_EXPECTED_TRIPLE` pins the expected addon set (G0-b):
 * in strict mode every staged file must carry exactly that triple and the
 * full 13-addon set for it must be present — a file built for another triple
 * is a PROBLEM, never a silent "Skipping" note.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { currentNapiSuffix, napiSuffixFromTriple } from './lib/napi-target.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binariesDir = join(root, 'apps', 'desktop', 'src-tauri', 'binaries');
const manifestPath = join(binariesDir, 'manifest.json');
const strict = process.argv.includes('--strict');

// Expected addon set for a fully staged release build — must mirror
// ADDON_CRATES in scripts/build-native.mjs (13 addons). In strict mode with
// an expected triple every one of these `<name>.<triple>.node` files must be
// present; a partial set means the installer ships JS fallback silently.
const EXPECTED_ADDONS = [
  'secscan',
  'retrieval',
  'codegraph',
  'sandbox',
  'tokenizer',
  'docloader',
  'store',
  'patch',
  'pty',
  'engine',
  'orchestration',
  'routing',
  'memory-napi',
];

/**
 * Normalise an expected-triple argument: accepts a napi suffix
 * (`win32-x64-gnu`, `darwin-arm64`, `linux-x64-musl`) as-is, or a Rust
 * target triple (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`) mapped
 * through napiSuffixFromTriple. Returns null when neither form parses.
 */
function expectedSuffixFrom(value) {
  if (!value) return null;
  if (/^(win32|darwin|linux)-/.test(value)) return value;
  return napiSuffixFromTriple(value);
}

const tripleArgIndex = process.argv.indexOf('--triple');
const tripleArg = tripleArgIndex >= 0 ? process.argv[tripleArgIndex + 1] : null;
if (tripleArgIndex >= 0 && !tripleArg) {
  console.error('[audit-native-load] ERROR: --triple requires a value, e.g. --triple darwin-aarch64 or --triple aarch64-apple-darwin');
  process.exit(1);
}
const expectedTripleRaw = tripleArg ?? process.env.GHITA_EXPECTED_TRIPLE ?? null;
const expectedTriple = expectedSuffixFrom(expectedTripleRaw);
if (expectedTripleRaw && !expectedTriple) {
  console.error(
    `[audit-native-load] ERROR: cannot interpret expected triple "${expectedTripleRaw}" ` +
      '(expected a napi suffix like win32-x64-gnu/darwin-arm64/linux-x64-musl or a Rust triple like aarch64-apple-darwin).',
  );
  process.exit(1);
}

/** napi-rs platform suffix for the local Rust host (not a platform guess). */
function targetTriple() {
  return currentNapiSuffix();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const problems = [];
const notes = [];
const localTriple = targetTriple();
// The expected triple (G0-b) is the contract; the local host triple is only
// used to decide whether require() is safe to attempt on this machine.
const triple = expectedTriple ?? localTriple;

if (!triple) {
  problems.push(`Unsupported platform for napi addons: ${process.platform}/${process.arch}`);
}
if (expectedTriple && localTriple && expectedTriple !== localTriple) {
  notes.push(
    `Expected triple "${expectedTriple}" differs from local host "${localTriple}" — cross-target audit; require() probe skipped for non-host files.`,
  );
}

if (!existsSync(binariesDir)) {
  problems.push(
    `Missing ${binariesDir}. Run "pnpm build:native" before packaging — without it the installer ships no .node files.`,
  );
}

let manifest = null;
if (existsSync(manifestPath)) {
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    problems.push(`manifest.json is not valid JSON: ${err.message}`);
  }
} else {
  problems.push('Missing binaries/manifest.json — addon hashes cannot be verified.');
}

const stagedFiles = existsSync(binariesDir)
  ? readdirSync(binariesDir).filter((f) => f.endsWith('.node'))
  : [];

if (stagedFiles.length === 0 && existsSync(binariesDir)) {
  problems.push('No .node files staged in binaries/ — the installer would fall back to TypeScript.');
}

if (!existsSync(binariesDir)) {
  // problems already recorded above; nothing further can be checked on disk.
} else if (strict && expectedTriple) {
  // G0-b: strict + pinned triple ⇒ the FULL addon set for that triple must
  // be staged. Extra/missing/wrong-triple files are problems (below), and
  // only files matching the expected triple are require()-probed.
  for (const name of EXPECTED_ADDONS) {
    const want = `${name}.${expectedTriple}.node`;
    if (!stagedFiles.includes(want)) {
      problems.push(`Missing expected addon ${want} for triple ${expectedTriple} (strict set of ${EXPECTED_ADDONS.length} incomplete).`);
    }
  }
}

if (manifest) {
  if (manifest.targetTriple && triple && manifest.targetTriple !== triple) {
    problems.push(
      `manifest targetTriple "${manifest.targetTriple}" does not match expected triple "${triple}".`,
    );
  }
  const listed = new Set();
  for (const addon of manifest.addons ?? []) {
    listed.add(addon.file);
    const file = join(binariesDir, addon.file);
    if (!existsSync(file)) {
      problems.push(`manifest lists ${addon.file} but the file is missing.`);
      continue;
    }
    const actual = sha256(file);
    if (actual !== addon.sha256) {
      problems.push(
        `Hash mismatch for ${addon.file}: manifest ${addon.sha256.slice(0, 12)}… vs disk ${actual.slice(0, 12)}…`,
      );
    }
  }
  for (const file of stagedFiles) {
    if (!listed.has(file)) {
      notes.push(`Staged ${file} is not in the manifest (will not be verified).`);
    }
  }
}

// Only attempt require() on files for THIS host triple: loading a
// cross-compiled addon would abort the process instead of throwing. A file
// whose triple differs from the effective triple is a PROBLEM in strict
// mode with a pinned expected triple (G0-b) — never a silent "Skipping".
// Without a pin, mismatched files keep the old note-level behaviour.
const require = createRequire(import.meta.url);
let loaded = 0;
for (const file of stagedFiles) {
  const full = join(binariesDir, file);
  const fileTriple = /\.((?:win32|darwin|linux)-[A-Za-z0-9_-]+)\.node$/.exec(file)?.[1] ?? null;
  const effectiveTriple = triple ?? localTriple;
  if (effectiveTriple && fileTriple !== effectiveTriple) {
    const msg = `${file}: built for triple "${fileTriple ?? '(bare/unlabelled)'}" but expected "${effectiveTriple}".`;
    if (strict && expectedTriple) {
      problems.push(msg);
    } else {
      notes.push(`Skipping ${file}: built for a different ABI than ${effectiveTriple}.`);
    }
    continue;
  }
  if (expectedTriple && localTriple && fileTriple !== localTriple) {
    // Pinned-triple file on a different host: presence/hash were verified
    // above; require() here would load a foreign binary. Skip probe only.
    continue;
  }
  try {
    require(full);
    loaded++;
  } catch (err) {
    problems.push(`require() failed for ${file}: ${err.message}`);
  }
}

console.log(`[audit-native-load] target=${triple ?? 'unknown'}`);
console.log(`[audit-native-load] staged=${stagedFiles.length} loaded=${loaded}`);
for (const note of notes) console.log(`  note: ${note}`);
for (const problem of problems) console.error(`  PROBLEM: ${problem}`);

if (problems.length > 0 && strict) {
  console.error(`\n[audit-native-load] FAILED with ${problems.length} problem(s).`);
  process.exit(1);
}
if (problems.length > 0) {
  console.warn(`\n[audit-native-load] ${problems.length} problem(s) found (not strict).`);
  process.exit(0);
}
console.log('\n[audit-native-load] OK — every staged addon is present, hashed and loadable.');
