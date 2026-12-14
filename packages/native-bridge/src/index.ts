// Native-first with JS fallback: `loadNative(name)` resolves a compiled napi
// addon (crates/<name>/target/release/index.node, production resource paths,
// or a caller-registered addon), returning the JS fallback when unavailable.

import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Non-Node environments (browser/WebView/happy-dom tests) do not have a
// file:-scheme import.meta.url; createRequire/fileURLToPath would throw at
// module scope. Degrade to a null require + empty root so loadNative falls
// back to the JS implementation instead of crashing on import.
let requireFn: ((id: string) => unknown) | null = null;
let repoRoot = '';
try {
  const requireAt = createRequire(import.meta.url);
  requireFn = (id) => requireAt(id);
  const here = fileURLToPath(new URL('.', import.meta.url));
  /** Monorepo root: packages/native-bridge/dist → ../../.. */
  repoRoot = resolve(here, '..', '..', '..');
} catch {
  requireFn = null;
  repoRoot = '';
}

export interface NativeModule {
  /** True when the native addon is loaded (false → using JS fallback). */
  native: boolean;
  /** The native module or the JS fallback implementation. */
  impl: unknown;
  /**
   * Reason when falling back (G2). Derived from the real require() error:
   * contains `not built` (missing) for backward compatibility, or
   * `wrong ABI` / `corrupt` for present-but-unloadable addons.
   */
  fallbackReason?: string;
  /** Machine-readable fallback class (G2): missing | corrupt | wrong-ABI. */
  fallbackKind?: 'missing' | 'corrupt' | 'wrong-ABI';
}

const registered = new Map<string, unknown>();

/** Register a pre-loaded native module (e.g. compiled via napi-rs). */
export function registerNative(name: string, module: unknown): void {
  registered.set(name, module);
}

/** Remove a registered native module (test isolation). */
export function unregisterNative(name: string): void {
  registered.delete(name);
}

/**
 * The napi-rs platform suffixes that could hold an addon for this machine, in
 * the order the running Node is most likely to load them.
 *
 * Windows has two ABIs: official Node.exe links the MSVC runtime, but napi
 * addons cross that boundary through a plain-C entry point
 * (`napi_register_module_v1`), so BOTH `-msvc` and `-gnu` builds load under
 * the same Node.exe (verified on the dev fleet: audit-native-load requires
 * the `-gnu` builds successfully). File order — not ABI compatibility —
 * therefore decides which build the app actually runs, and an old `-msvc`
 * leftover used to shadow a freshly rebuilt `-gnu` addon (two false-negative
 * incidents: codegraph and store ran stale code while the audit passed).
 *
 * `-gnu` is probed FIRST on Windows because this project's Windows toolchain
 * is MinGW: the msvc toolchain is broken on the dev box, so every `-msvc`
 * file left in the tree is an unverifiable stale leftover — even when its
 * mtime is newer than the `-gnu` build (observed: docloader, memory-napi).
 * Freshness ordering was deliberately rejected for that reason; ABI
 * preference is deterministic. On CI Windows runners only `-msvc` files
 * exist (fresh checkout, .node files are gitignored), so the gnu candidate
 * misses on existsSync and costs nothing — linux/macos orders are unchanged.
 * Returns an empty list on platforms napi does not name.
 */
function targetTriples(): string[] {
  if (typeof process === 'undefined') return [];
  const { platform, arch } = process;
  if (platform === 'win32') return [`win32-${arch}-gnu`, `win32-${arch}-msvc`];
  if (platform === 'darwin') return [`darwin-${arch}`];
  if (platform === 'linux') return [`linux-${arch}-gnu`, `linux-${arch}-musl`];
  return [];
}

/** Candidate addon paths for a crate (incl. platform-named *.node outputs and production resources). */
export function addonCandidates(name: string): string[] {
  const triples = targetTriples();
  const candidates = [
    join(repoRoot, 'crates', name, 'target', 'release', 'index.node'),
    join(repoRoot, 'crates', name, 'index.node'),
    join(repoRoot, 'crates', name, 'target', 'debug', 'index.node'),
    join(repoRoot, 'apps', 'desktop', 'src-tauri', 'binaries', `${name}.node`),
    join(repoRoot, 'dist', 'binaries', `${name}.node`),
  ];

  // In packaged Tauri / Electron environments
  if (
    typeof process !== 'undefined' &&
    (process as unknown as { resourcesPath?: string }).resourcesPath
  ) {
    const resPath = (process as unknown as { resourcesPath: string }).resourcesPath;
    // Packaging emits `<name>.<target-triple>.node`; try that first. Iterated
    // in reverse because unshift puts the LAST element up front, so the first
    // preferred triple ends up at the head of the list.
    for (const triple of [...triples].reverse()) {
      candidates.unshift(join(resPath, 'binaries', `${name}.${triple}.node`));
    }
    candidates.push(join(resPath, 'binaries', `${name}.node`));
    candidates.push(join(resPath, `${name}.node`));
  }

  // Resolve by target triple before scanning a directory. Older builds dropped
  // every ABI variant (`*.win32-x64-gnu.node` AND `*.win32-x64-msvc.node`) into
  // the same folder, and a blind readdir could pick the wrong one. The triple
  // loop below walks them in targetTriples() preference order (gnu before msvc
  // on Windows), so a stale `-msvc` leftover can never be probed ahead of the
  // `-gnu` build the machine's toolchain actually produces; `loadNative`'s
  // try/catch still falls through to the next candidate if a probe fails.
  if (triples.length > 0) {
    for (const triple of triples) {
      candidates.push(join(repoRoot, 'crates', name, `${name}.${triple}.node`));
      candidates.push(
        join(repoRoot, 'crates', name, 'target', 'release', `${name}.${triple}.node`),
      );
      candidates.push(join(repoRoot, 'apps', 'desktop', 'src-tauri', 'binaries', `${name}.${triple}.node`));
    }
    return candidates;
  }

  // Unknown platform: last-resort scan of whatever napi left behind.
  for (const dir of [
    join(repoRoot, 'crates', name),
    join(repoRoot, 'crates', name, 'target', 'release'),
  ]) {
    try {
      if (existsSync(dir)) {
        for (const file of readdirSync(dir)) {
          if (file.endsWith('.node')) candidates.push(join(dir, file));
        }
      }
    } catch {
      // dir missing — skip
    }
  }
  return candidates;
}

/**
 * Classify a failed require() of a .node candidate (G2 — real diagnosis
 * instead of one hardcoded "not built" string). Signals are checked in a
 * deliberate order because Node's messages overlap:
 *  1. wrong-ABI — the file IS a native binary but for another arch/ABI:
 *     explicit arch words ("wrong architecture", "bad CPU type",
 *     "wrong ELF class"/"invalid ELF header", "%1 is not a valid Win32
 *     application", Win32 error 193 ERROR_BAD_EXE_FORMAT). Plain
 *     "not a valid Win32 application" does NOT qualify on its own: Node
 *     emits it for ANY non-PE file (e.g. a truncated or text stub), so
 *     it is treated as corrupt unless an arch signal accompanies it.
 *  2. missing — ENOENT-shaped (file vanished between existsSync and
 *     require; defensive — normally unreachable).
 *  3. corrupt — everything else: non-PE/truncated/empty content,
 *     ERR_DLOPEN_FAILED without arch signals (incl. Win32 126/127 =
 *     missing dependency / entry point), parse errors, or a napi version
 *     mismatch (NODE_MODULE_VERSION / "compiled against a different
 *     Node.js version"). Rebuild cleanly.
 */
function classifyLoadFailure(err: unknown): 'missing' | 'corrupt' | 'wrong-ABI' {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err ?? '');
  const hasArchSignal =
    /wrong (architecture|ELF class)|invalid ELF|bad CPU type|Mach-O|%1 is not a valid Win32 application|error code 193\b/i.test(
      message,
    );
  if (code === 'ERR_DLOPEN_FAILED' && hasArchSignal) return 'wrong-ABI';
  if (code === 'ENOENT') return 'missing';
  return 'corrupt';
}

/**
 * Load a native addon by name; returns the fallback when unavailable.
 * Example: `loadNative('secscan', jsFallback)`.
 *
 * Fallback behaviour is unchanged (JS fallback returned, never throws);
 * only the diagnosis improves (G2): `fallbackReason` + `fallbackKind`
 * now distinguish missing / corrupt / wrong-ABI from the real require()
 * errors instead of always claiming "not built".
 */
export function loadNative<T>(name: string, fallback: T): NativeModule & { impl: T } {
  if (registered.has(name)) {
    return { native: true, impl: registered.get(name) as T };
  }
  const attempts: Array<{ path: string; kind: 'corrupt' | 'wrong-ABI' | 'missing'; message: string }> = [];
  for (const candidate of addonCandidates(name)) {
    if (!existsSync(candidate) || !requireFn) continue;
    try {
      // .node is CJS; require() it directly.
      const mod = requireFn(candidate) as T;
      registered.set(name, mod);
      return { native: true, impl: mod };
    } catch (err) {
      attempts.push({
        path: candidate,
        kind: classifyLoadFailure(err),
        message: err instanceof Error ? err.message : String(err),
      });
      // fall through to the next candidate / fallback
    }
  }
  if (attempts.length > 0) {
    // A present-but-unloadable addon outranks "missing": report the first
    // candidate's real failure so operators stop rebuilding blindly.
    const first = attempts[0] as (typeof attempts)[number];
    const label =
      first.kind === 'wrong-ABI' ? 'wrong ABI' : first.kind === 'missing' ? 'not built' : 'corrupt';
    return {
      native: false,
      impl: fallback,
      fallbackKind: first.kind,
      fallbackReason: `native addon "${name}" ${label} (${first.path}): ${first.message}`,
    };
  }
  return {
    native: false,
    impl: fallback,
    fallbackKind: 'missing',
    fallbackReason: `native addon "${name}" not built (crates/${name}/target/release/index.node missing)`,
  };
}

/** True when any addon candidate file exists on disk. */
export function isAddonBuilt(name: string): boolean {
  return addonCandidates(name).some((c) => existsSync(c));
}

export const NATIVE_BRIDGE_VERSION = '0.0.2';

export * from './patch.js';
export * from './pty-native.js';
export * from './sandbox-native.js';
export * from './vecstore.js';
