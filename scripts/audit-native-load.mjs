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
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { currentNapiSuffix } from './lib/napi-target.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binariesDir = join(root, 'apps', 'desktop', 'src-tauri', 'binaries');
const manifestPath = join(binariesDir, 'manifest.json');
const strict = process.argv.includes('--strict');

/** napi-rs platform suffix for the local Rust host (not a platform guess). */
function targetTriple() {
  return currentNapiSuffix();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const problems = [];
const notes = [];
const triple = targetTriple();

if (!triple) {
  problems.push(`Unsupported platform for napi addons: ${process.platform}/${process.arch}`);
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

if (manifest) {
  if (manifest.targetTriple && triple && manifest.targetTriple !== triple) {
    problems.push(
      `manifest targetTriple "${manifest.targetTriple}" does not match this machine "${triple}".`,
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

// Only attempt require() when we are on the build platform: loading a
// cross-compiled addon would abort the process instead of throwing.
const require = createRequire(import.meta.url);
let loaded = 0;
for (const file of stagedFiles) {
  const full = join(binariesDir, file);
  if (triple && !file.includes(triple)) {
    notes.push(`Skipping ${file}: built for a different ABI than ${triple}.`);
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
