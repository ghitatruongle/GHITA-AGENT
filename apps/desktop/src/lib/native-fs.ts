// These calls go through the Rust-side native fs commands (std::fs), which are
// NOT subject to the Tauri plugin-fs scope. This is what lets the file explorer
// and code editor open/edit files in ANY folder the user navigates to, without
// the silent "read failed" / "save failed" errors caused by the restricted
// $DOCUMENT/$DESKTOP/$DOWNLOAD scope.
//
// Reads are unrestricted. Mutations (write/mkdir/rename/remove) are gated by
// the Rust-side `FsScopeState`: the target must live under a folder the user
// approved through `fs_request_access` (a native dialog, persisted to
// `fs-scope.json`). That approval was previously unreachable — nothing in the
// renderer ever called it — so every save failed with "the user must approve
// access first". `withScope()` below performs the approval on demand: it
// re-runs the mutation once after a successful grant.

import { invoke } from '@tauri-apps/api/core';

export interface NativeFsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface NativeFsMetadata {
  isDirectory: boolean;
  size: number;
  modifiedMs: number;
}

export interface NativeFsReadText {
  content: string;
  encoding: string; // 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'latin-1'
  isBinary: boolean;
  /** True when the file exceeded the read cap and content is incomplete. */
  isTruncated: boolean;
}

/** Default cap for reading a file into the editor (5 MiB). */
export const NATIVE_FS_READ_CAP = 5 * 1024 * 1024;

/** Marker the Rust side puts in its out-of-scope error (see `ensure_fs_scoped`). */
const SCOPE_ERROR_MARKER = 'outside the granted filesystem scope';

function isScopeError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(SCOPE_ERROR_MARKER);
}

/** Parent directory of a path, handling both separators (Windows + POSIX). */
export function parentDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (index <= 0) return trimmed;
  // Keep drive roots intact: "C:\foo" -> "C:\"
  const head = trimmed.slice(0, index);
  return /^[A-Za-z]:$/.test(head) ? `${head}\\` : head;
}

/**
 * Ask the user (native dialog) to grant access to a folder. Resolves true when
 * granted. The grant covers the whole subtree and survives restarts.
 */
export async function fsRequestAccess(path: string): Promise<boolean> {
  return invoke<boolean>('fs_request_access', { path });
}

/** Folders the user has already approved. */
export async function fsScopeList(): Promise<string[]> {
  return invoke<string[]>('fs_scope_list');
}

/**
 * Run a scope-gated mutation, asking for folder access on the first refusal.
 *
 * `path` is the item being mutated; approval is requested for its parent
 * directory, which is what the user thinks about ("let GHITA edit files in
 * this project?"). Declining re-throws the original scope error so the caller's
 * message stays accurate.
 */
async function withScope<T>(path: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (!isScopeError(err)) throw err;
    const granted = await fsRequestAccess(parentDir(path));
    if (!granted) throw err;
    return await op();
  }
}

export async function fsReadDir(path: string): Promise<NativeFsEntry[]> {
  return invoke<NativeFsEntry[]>('fs_read_dir', { path });
}

export async function fsReadText(path: string, maxBytes?: number): Promise<NativeFsReadText> {
  return invoke<NativeFsReadText>('fs_read_text', {
    path,
    maxBytes: maxBytes ?? NATIVE_FS_READ_CAP,
  });
}

export async function fsWriteText(
  path: string,
  content: string,
  encoding?: string | null,
): Promise<void> {
  return withScope(path, () =>
    invoke<void>('fs_write_text', {
      path,
      content,
      encoding: encoding || null,
    }),
  );
}

export async function fsMetadata(path: string): Promise<NativeFsMetadata> {
  return invoke<NativeFsMetadata>('fs_metadata', { path });
}

export async function fsMkdir(path: string, recursive?: boolean): Promise<void> {
  return withScope(path, () => invoke<void>('fs_mkdir', { path, recursive: recursive ?? false }));
}

export async function fsRemove(path: string, recursive?: boolean): Promise<void> {
  return withScope(path, () => invoke<void>('fs_remove', { path, recursive: recursive ?? false }));
}

export async function fsRename(from: string, to: string): Promise<void> {
  // Both ends are checked by Rust; one grant on the destination side is enough
  // because the dialog is per-folder and the rename is refused atomically.
  return withScope(to, () => invoke<void>('fs_rename', { from, to }));
}
