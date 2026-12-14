// Install flow: `plugins install <user>/<repo>[@tag]` — resolve source, parse
// the Claude plugin manifest, record into the LockfileManager.
// Fetching is injectable so CI/tests run offline; the default implementation
// uses git clone --depth 1.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, cpSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loadClaudePluginFromDir } from './claude-plugin.js';
import type { PluginManifest } from '../types.js';
import type { LockfileManager } from '../lockfile.js';
import { evaluateTrust, type TrustPolicy } from './trust.js';

export interface PluginSpec {
  repo: string;
  ref: string;
}

export interface PluginFetcher {
  (spec: PluginSpec, dest: string): Promise<void>;
}

export interface InstallResult {
  manifest: PluginManifest;
  sourceDir: string;
  installedTo?: string;
  warnings: string[];
  lockEntry?: unknown;
}

/** Parse `<user>/<repo>[@tag|@branch]` into a spec (scoped names supported). */
export function parsePluginSpec(input: string): PluginSpec {
  const trimmed = input.trim();
  const match = trimmed.match(/^(@[^@]+|[^@]+)@(.+)$/);
  if (match) {
    const [, repo, ref] = match;
    return { repo: repo ?? trimmed, ref: ref ?? 'main' };
  }
  return { repo: trimmed, ref: 'main' };
}

/** A git ref must not look like a flag or contain shell/path metacharacters. */
function assertSafeRef(ref: string): void {
  if (!/^[A-Za-z0-9._\/-]+$/.test(ref) || ref.startsWith('-') || ref.includes('..')) {
    throw new Error(`Unsafe git ref: ${ref}`);
  }
}

/** Owner/repo slugs only — this is what stops `--upload-pack=…` injection. */
function assertSafeRepoSlug(repo: string): void {
  // Accepts `owner/repo` or `@scope/name/repo` style, nothing else.
  if (!/^@?[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(repo)) {
    throw new Error(`Unsafe repository spec: ${repo}`);
  }
  if (repo.startsWith('-') || repo.includes('..')) {
    throw new Error(`Unsafe repository spec: ${repo}`);
  }
}

/** Default fetcher: shallow git clone of the repo at the given ref. */
export const gitCloneFetcher: PluginFetcher = async (spec, dest) => {
  assertSafeRef(spec.ref);
  // Arguments are passed as an array (never a shell string), but a ref or repo
  // that starts with `-` would still be parsed by git as an option, so both are
  // validated above before we get here.
  const isUrl = spec.repo.includes('://') || spec.repo.includes('github.com');
  if (isUrl) {
    let parsed: URL;
    try {
      parsed = new URL(spec.repo);
    } catch {
      throw new Error(`Unsafe repository URL: ${spec.repo}`);
    }
    if (!['https:', 'git+https:'].includes(parsed.protocol)) {
      throw new Error(`Only https git URLs are allowed (got ${parsed.protocol}).`);
    }
  } else {
    assertSafeRepoSlug(spec.repo);
  }
  const url = isUrl ? spec.repo : `https://github.com/${spec.repo}.git`;
  const res = spawnSync(
    'git',
    ['clone', '--depth', '1', '--branch', spec.ref, '--', url, dest],
    { stdio: 'pipe' },
  );
  if (res.status !== 0) {
    throw new Error(`git clone failed: ${res.stderr?.toString() || 'unknown error'}`);
  }
};

/** Copy files from source dir into the plugin install dir (skip .git). */
export function copyPluginFiles(sourceDir: string, destDir: string): string[] {
  mkdirSync(destDir, { recursive: true });
  const copied: string[] = [];
  const walk = (base: string, rel: string): void => {
    for (const name of readdirSync(base)) {
      if (name === '.git' || name === 'node_modules') continue;
      const full = join(base, name);
      const target = join(destDir, rel, name);
      // A cloned repo can contain symlinks that point outside the tree
      // (`../../../../.ssh/id_rsa`). Following them would copy the user's
      // private files into a plugin directory, so links are refused outright.
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        throw new Error(`Plugin contains a symbolic link, which is not allowed: ${join(rel, name)}`);
      }
      if (stats.isDirectory()) {
        mkdirSync(target, { recursive: true });
        walk(full, join(rel, name));
      } else {
        cpSync(full, target);
        copied.push(join(rel, name));
      }
    }
  };
  walk(sourceDir, '');
  return copied;
}

export interface InstallerOptions {
  /** Where installed plugins live (e.g. ~/.ghita/plugins). */
  installDir: string;
  /** Lockfile manager (optional; locked entry recorded when provided). */
  lockfile?: LockfileManager;
  /** Injectable fetcher (default: gitCloneFetcher). */
  fetcher?: PluginFetcher;
  /**
   * Trust policy enforced before any file is copied. When set to
   * `trusted`/`verified`, the install must carry a signature that
   * `verifySignature` accepts — fail-closed, no signature means refuse.
   */
  trustPolicy?: TrustPolicy;
  /** Signature carried by the plugin manifest/catalog entry, if any. */
  signature?: string;
  /** Verifier injected by the caller (e.g. ed25519 against a pinned key). */
  verifySignature?: (payload: { pluginId: string; repo: string; ref: string; signature: string }) => boolean;
}

/**
 * Trust gate (fail-closed) run BEFORE copying anything into installDir:
 * a trusted/verified policy requires a present, accepted signature.
 * Shared by `install()` and `installFromLocalDir()` so the local path
 * cannot bypass the gate the remote path enforces.
 */
function assertTrustedPlugin(
  options: InstallerOptions,
  manifestId: string,
  repo: string,
  ref: string,
): void {
  const policy = options.trustPolicy;
  if (!policy) return;
  const signature = options.signature;
  const wantsVerified = policy.level === 'trusted' || policy.level === 'verified';
  if (wantsVerified) {
    if (!signature || !options.verifySignature) {
      throw new Error(
        `Refusing to install ${manifestId}: policy requires a verified signature but none was provided/accepted.`,
      );
    }
    const accepted = options.verifySignature({
      pluginId: manifestId,
      repo,
      ref,
      signature,
    });
    if (!accepted) {
      throw new Error(`Refusing to install ${manifestId}: signature verification failed.`);
    }
  }
  const trust = evaluateTrust(policy, { publisherId: repo, signature });
  if (trust.level === 'quarantined') {
    throw new Error(`Refusing to install ${manifestId}: ${trust.reason}`);
  }
}

export class PluginInstaller {
  constructor(private readonly options: InstallerOptions) {}

  /**
   * Install a plugin from `<user>/<repo>[@ref]`.
   */
  async install(specInput: string, pluginId?: string): Promise<InstallResult> {
    const spec = parsePluginSpec(specInput);
    const temp = resolve(tmpdir(), `ghita-plugin-${randomUUID().slice(0, 8)}`);
    mkdirSync(temp, { recursive: true });
    const fetcher = this.options.fetcher ?? gitCloneFetcher;

    try {
      await fetcher(spec, temp);
      const id =
        pluginId ??
        spec.repo
          .split('/')
          .pop()
          ?.replace(/[^a-z0-9._-]/gi, '-') ??
        'plugin';
      const { manifest, warnings } = loadClaudePluginFromDir(temp, id);
      if (!manifest) {
        return { manifest: undefined as unknown as PluginManifest, sourceDir: temp, warnings };
      }

      // Trust gate (fail-closed) BEFORE copying anything into installDir.
      assertTrustedPlugin(this.options, manifest.id, spec.repo, spec.ref);

      const dest = join(resolve(this.options.installDir), manifest.id);
      copyPluginFiles(temp, dest);

      let lockEntry: unknown;
      if (this.options.lockfile) {
        lockEntry = this.options.lockfile.upsertEntry(manifest, spec.repo);
      }

      return { manifest, sourceDir: temp, installedTo: dest, warnings, lockEntry };
    } finally {
      // Cleanup happens in the caller (tests may keep temp for inspection).
      if (existsSync(temp)) {
        // Kept: fetcher output may be useful for debugging; caller decides.
      }
    }
  }
}

/** Convenience: install from a local directory (offline tests). */
export async function installFromLocalDir(
  sourceDir: string,
  pluginId: string,
  options: InstallerOptions,
): Promise<InstallResult> {
  const { manifest, warnings } = loadClaudePluginFromDir(sourceDir, pluginId);
  if (!manifest) {
    return { manifest: undefined as unknown as PluginManifest, sourceDir, warnings };
  }
  // Same fail-closed trust gate as the remote path: a trusted/verified
  // policy must not be bypassable by installing from a local directory.
  assertTrustedPlugin(options, manifest.id, 'local', 'main');
  const dest = join(resolve(options.installDir), manifest.id);
  copyPluginFiles(sourceDir, dest);
  let lockEntry: unknown;
  if (options.lockfile) {
    lockEntry = options.lockfile.upsertEntry(manifest, 'local');
  }
  return { manifest, sourceDir, installedTo: dest, warnings, lockEntry };
}
