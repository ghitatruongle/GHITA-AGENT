#!/usr/bin/env node

// Builds all napi-rs addons for the current platform:
//   crates/secscan · crates/retrieval · crates/codegraph · packages/memory/rust-napi
// Outputs land next to each crate dir (*.node) where @ghita/native-bridge and
// the memory loader probe for them.
// Usage: node scripts/build-native.mjs [--skip-tests] [--disk-check-only] [--stage-only] [--target <triple>]

import { execSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { currentNapiSuffix, napiSuffixFromTriple } from './lib/napi-target.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skipTests = process.argv.includes('--skip-tests');
const diskCheckOnly = process.argv.includes('--disk-check-only');
// Re-stage already-built `.node` files without rebuilding. Useful after a
// `cargo test` run, and in CI when the addons came out of the cache.
const stageOnly = process.argv.includes('--stage-only');
// Optional explicit Rust target triple (G0-a), e.g. `--target aarch64-apple-darwin`.
// When given it is passed to every `napi build` and staging fails hard on any
// addon that does not match it — a release job must never silently proceed
// with host-triple (or foreign) addons. Missing value or unmappable triple is
// a hard error (exit 1), not a warn-continue.
const targetArgIndex = process.argv.indexOf('--target');
const targetTripleArg = targetArgIndex >= 0 ? process.argv[targetArgIndex + 1] : null;
if (targetArgIndex >= 0 && !targetTripleArg) {
  console.error('[build-native] ERROR: --target requires a value, e.g. --target x86_64-pc-windows-msvc');
  process.exit(1);
}
const requiredSuffix = targetTripleArg ? napiSuffixFromTriple(targetTripleArg) : null;
if (targetTripleArg && !requiredSuffix) {
  console.error(
    `[build-native] ERROR: cannot map --target "${targetTripleArg}" to a napi suffix ` +
      '(expected e.g. x86_64-pc-windows-msvc, aarch64-apple-darwin, x86_64-unknown-linux-gnu/-musl).',
  );
  process.exit(1);
}

/** Abort build when the workspace drive is close to full (plan v0.0.2-preview GC#5).
 *  Warn-only during real builds; `--disk-check-only` exits 3 when below the floor. */
function getFreeBytes(driveRoot) {
  if (process.platform === 'win32') {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `(Get-PSDrive ${JSON.stringify(driveRoot.slice(0, 1))}).Free`], { encoding: 'utf8' });
    return Number(out.trim());
  }
  const out = execFileSync('df', ['-k', driveRoot], { encoding: 'utf8' });
  const line = out.trim().split('\n').pop();
  return Number(line.trim().split(/\s+/)[3]) * 1024;
}

function assertDiskGuard() {
  const free = getFreeBytes(root);
  const freeGB = (free / 1024 ** 3).toFixed(1);
  console.log(`[disk-guard] free on workspace drive: ${freeGB} GB`);
  if (free < 12 * 1024 ** 3) {
    const msg = `[disk-guard] WARNING: only ${freeGB} GB free (< 12 GB floor) — clean crates/target or src-tauri/target before heavy builds`;
    console.log(msg);
    if (diskCheckOnly) {
      console.error(msg);
      process.exit(3);
    }
  }
}

/** crates that build the napi surface behind the `addon` feature. */
const ADDON_CRATES = [
  { name: 'secscan', dir: 'crates/secscan', args: ['--features', 'addon'] },
  { name: 'retrieval', dir: 'crates/retrieval', args: ['--features', 'addon'] },
  { name: 'codegraph', dir: 'crates/codegraph', args: ['--features', 'addon'] },
  { name: 'sandbox', dir: 'crates/sandbox', args: ['--features', 'addon'] },
  { name: 'tokenizer', dir: 'crates/tokenizer', args: ['--features', 'addon'] },
  { name: 'docloader', dir: 'crates/docloader', args: ['--features', 'addon'] },
  { name: 'store', dir: 'crates/store', args: ['--features', 'addon,vec'] },
  { name: 'patch', dir: 'crates/patch', args: ['--features', 'addon'] },
  { name: 'pty', dir: 'crates/pty', args: ['--features', 'addon'] },
  { name: 'engine', dir: 'crates/engine', args: ['--features', 'full'] },
  { name: 'orchestration', dir: 'crates/orchestration', args: ['--features', 'addon'] },
  { name: 'routing', dir: 'crates/routing', args: ['--features', 'addon'] },
  // memory addon lives in the package tree (its own Cargo.lock, no features)
  { name: 'memory-napi', dir: 'packages/memory/rust-napi', args: [] },
];

function sh(cmd, opts = {}) {
  console.log(`\n$ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', ...opts });
}

assertDiskGuard();

if (!stageOnly) {
  if (!skipTests) {
    console.log('== cargo test (workspace) ==');
    sh('cargo test --workspace', { cwd: join(root, 'crates'), env: { ...process.env, RUST_MIN_STACK: '134217728', CARGO_BUILD_JOBS: '1' } });
    console.log('\n== cargo test (memory addon) ==');
    sh('cargo test', { cwd: join(root, 'packages/memory/rust-napi') });
  }

  for (const crate of ADDON_CRATES) {
    const cwd = join(root, crate.dir);
    const featureArgs = crate.args.join(' ');
    // Cross-target builds (e.g. macOS matrix on an Intel runner) must name the
    // triple explicitly; without --target napi builds for the host only.
    const targetFlag = targetTripleArg ? ` --target ${targetTripleArg}` : '';
    console.log(`\n== napi build ${crate.name} (${crate.dir})${targetTripleArg ? ` [target=${targetTripleArg}]` : ''} ==`);
    sh(
      `pnpm --filter @ghita/memory exec napi build --cwd "${cwd.replaceAll('\\', '/')}" --platform --release${targetFlag} ${featureArgs}`,
      { cwd: root },
    );
  }
}

// ---------------------------------------------------------------------------
// Stage the built addons for the Tauri installer.
//
// napi drops `*.node` next to each crate, which is fine for `pnpm dev` but
// invisible to `tauri build`: the installer only ships what
// `tauri.conf.json` lists under `bundle.resources`. Without this step every
// LOC of Rust we add stays on the developer machine, and the shipped app
// silently falls back to the TypeScript implementation.
//
// NOTE: once this staging has run, `cargo test` in apps/desktop/src-tauri can
// fail with `collect2.exe: error: ld returned 5` (ERROR_ACCESS_DENIED) on
// Windows. The Tauri build script embeds `bundle.resources` into
// libresource.a, and `cargo test` links the lib-test and bin-test binaries in
// parallel — two copies of ~112 MB of addons plus the ~1 GB Tauri binary at
// once. Use `cargo test --lib` and `cargo test --test ipc_e2e` (or set
// CARGO_BUILD_JOBS=1) after staging. CI builds each target in a fresh job and
// is unaffected.
// ---------------------------------------------------------------------------
const BINARIES_DIR = join(root, 'apps/desktop/src-tauri/binaries');
const MANIFEST_PATH = join(BINARIES_DIR, 'manifest.json');

/**
 * napi's platform suffix, asked from rustc so a mingw/gnu toolchain does not
 * get its artifacts staged under an `-msvc` name the loader will never find.
 */
function platformSuffix() {
  // An explicit --target wins over the host probe: staging must use the
  // suffix the build was asked for, not whatever this machine happens to be.
  return requiredSuffix ?? currentNapiSuffix();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** napi target triple embedded in an artifact name, e.g. `win32-x64-gnu`. */
const TRIPLE_RE = /\.(win32|darwin|linux)-[A-Za-z0-9_-]+\.node$/;

function stageAddons() {
  mkdirSync(BINARIES_DIR, { recursive: true });
  const suffix = platformSuffix();
  const staged = [];

  for (const crate of ADDON_CRATES) {
    const dir = join(root, crate.dir);
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.node'));
    } catch {
      console.warn(`[stage] ${crate.dir} missing — skipped`);
      continue;
    }

    // Prefer the build matching this machine's ABI. Stale leftovers of the
    // OTHER ABI (an `-msvc` build from before a toolchain switch sitting next
    // to a fresh `-gnu` one) must never be staged: the loader would keep
    // running the old binary. When nothing matches this machine, fall back to
    // a file carrying a DIFFERENT triple under its OWN name — honest
    // labelling; never rename an msvc build to a .gnu name — or, as a last
    // resort, to a bare `index.node` of unverified ABI.
    const preferred = files.filter((f) => f.includes(suffix));
    let pick = null;
    let pickTriple = suffix;
    if (preferred.length > 0) {
      pick = preferred[0];
    } else if (requiredSuffix) {
      // G0-a: an explicit --target is a hard contract. A missing/wrong-triple
      // build is a failed release build, not a warn-continue — exit 1 instead
      // of staging a foreign or unverified-ABI file under a release name.
      console.error(
        `[stage] ERROR: no ${requiredSuffix} build for ${crate.name} (expected "${crate.name}.${requiredSuffix}.node"); ` +
          `found: ${files.join(', ') || '(none)'}. Aborting — rebuild/restage for --target ${targetTripleArg}.`,
      );
      process.exit(1);
    } else {
      const foreign = files.find((f) => TRIPLE_RE.test(f));
      const bare = files.find((f) => !TRIPLE_RE.test(f));
      if (foreign) {
        pick = foreign;
        pickTriple = TRIPLE_RE.exec(foreign)[0].slice(1, -'.node'.length);
        console.warn(
          `[stage] WARNING: no ${suffix} build for ${crate.name}; staging ${pick} under its own triple (${pickTriple}). Rebuild with the machine toolchain.`,
        );
      } else if (bare) {
        // G0-a: a bare index.node has unverified ABI — refuse to label it
        // with a guessed suffix. Exit 1 instead of the old warn-continue.
        console.error(
          `[stage] ERROR: no target-triple build for ${crate.name}; refusing to stage bare ${pick} ` +
            `(ABI unverified${suffix ? `, would be labelled ${crate.name}.${suffix}.node` : ', napi suffix unresolved'}). ` +
            'Rebuild with `pnpm build:native` or pass --target <triple>.',
        );
        process.exit(1);
      }
    }
    if (!pick) {
      // G0-a: nothing staged for a crate is a hard failure (was warn-skip,
      // which silently produced incomplete installers).
      console.error(
        `[stage] ERROR: no .node produced for ${crate.name} — aborting (found: ${files.join(', ') || '(none)'}).`,
      );
      process.exit(1);
    }

    // Normalise the on-disk name to `<name>.<target-triple>.node` so the
    // loader never has to guess between a .gnu and a .msvc build.
    const stagedName = `${crate.name}.${pickTriple}.node`;
    const src = join(dir, pick);
    const target = join(BINARIES_DIR, stagedName);
    copyFileSync(src, target);
    staged.push({
      name: crate.name,
      file: stagedName,
      targetTriple: pickTriple,
      sha256: sha256(target),
      bytes: statSync(target).size,
    });
    console.log(`[stage] ${crate.name} -> ${target}`);

    // Prune stale variants of the SAME crate (other ABI triples, or a bare
    // `<name>.node`) so binaries/ never accumulates an old copy the loader
    // could pick up instead of the freshly staged one. binaries/ is gitignored
    // build output and the manifest lists exactly what remains.
    for (const existing of readdirSync(BINARIES_DIR)) {
      if (!existing.endsWith('.node')) continue;
      if (existing !== stagedName && existing.startsWith(`${crate.name}.`)) {
        rmSync(join(BINARIES_DIR, existing));
        console.log(`[stage] pruned stale ${existing}`);
      }
    }
  }

  writeFileSync(
    MANIFEST_PATH,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        targetTriple: suffix,
        ...(targetTripleArg ? { rustTarget: targetTripleArg } : {}),
        addons: staged,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\n[stage] ${staged.length} addon(s) staged; manifest -> ${MANIFEST_PATH}`);
}

stageAddons();

console.log('\nAll native addons built.');

// NOTE: the CPU bench gate is non-blocking on push (see build-native.yml) —
// shared-runner micro-bench variance; blocking only in quality-gates (PR/nightly).
