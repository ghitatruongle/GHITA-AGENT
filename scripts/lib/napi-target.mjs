/**
 * Resolve the napi-rs artifact suffix for the *real* Rust host target.
 *
 * napi names artifacts `<crate>.<platform>-<arch>-<abi>.node`, e.g.
 * `win32-x64-gnu`. Guessing that from `process.platform` is wrong on Windows:
 * the same box can be `x86_64-pc-windows-msvc` or `x86_64-pc-windows-gnu`
 * depending on the toolchain, and staging under the wrong suffix means the
 * installer ships a file the loader never looks for.
 *
 * Resolution order:
 *   1. `rustc -vV` host triple  (authoritative, used in CI and dev shells)
 *   2. an addon already built in `crates/*` (works when rustc is off PATH)
 *   3. `process.platform`/`arch` (last resort)
 */

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCH = { x86_64: 'x64', aarch64: 'arm64', i686: 'ia32' };

/** Rust host triple from `rustc -vV`, or null when rustc is unavailable. */
export function rustHostTriple() {
  try {
    const out = execFileSync('rustc', ['-vV'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const line = out.split('\n').find((l) => l.startsWith('host: '));
    return line ? line.slice('host: '.length).trim() : null;
  } catch {
    return null;
  }
}

/** Map a Rust target triple to the napi-rs artifact suffix. */
export function napiSuffixFromTriple(triple) {
  if (!triple) return null;
  const parts = triple.split('-');
  const arch = ARCH[parts[0]] ?? parts[0];
  const os = parts[2];
  const abi = triple.endsWith('-msvc')
    ? 'msvc'
    : triple.endsWith('-gnu')
      ? 'gnu'
      : triple.endsWith('-musl')
        ? 'musl'
        : null;

  if (os === 'windows') return abi ? `win32-${arch}-${abi}` : null;
  if (os === 'darwin') return `darwin-${arch}`;
  // Linux ABI must come from the triple itself: a musl build labelled
  // `-gnu` would silently ship a file the glibc loader rejects. Unknown
  // ABI (null) is an explicit miss — never default to gnu (G0-a).
  if (os === 'linux') return abi ? `linux-${arch}-${abi}` : null;
  return null;
}

/**
 * Suffix of an addon that has already been built in `crates/*`.
 * Returns null when nothing has been built yet.
 */
export function suffixFromBuiltArtifacts(root) {
  let entries;
  try {
    entries = readdirSync(join(root, 'crates'), { withFileTypes: true });
  } catch {
    return null;
  }
  const counts = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let files;
    try {
      files = readdirSync(join(root, 'crates', entry.name));
    } catch {
      continue;
    }
    for (const file of files) {
      // `<crate>.<suffix>.node`
      const match = /^.+?\.((?:win32|darwin|linux)-.+)\.node$/.exec(file);
      if (!match) continue;
      counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return null;
  // Most build products wins; ties are broken deterministically.
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/** Suffix for the current machine, falling back to process.platform. */
export function currentNapiSuffix(root) {
  const fromRust = napiSuffixFromTriple(rustHostTriple());
  if (fromRust) return fromRust;

  const workspaceRoot =
    root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const fromDisk = suffixFromBuiltArtifacts(workspaceRoot);
  if (fromDisk) return fromDisk;

  const arch = ARCH[process.arch] ?? process.arch;
  if (process.platform === 'win32') return `win32-${arch}-msvc`;
  if (process.platform === 'darwin') return `darwin-${arch}`;
  // No gnu guess on Linux (G0-a): without rustc or a built artifact we
  // cannot know glibc-vs-musl — return null and let callers fail loudly.
  if (process.platform === 'linux') return null;
  return null;
}
