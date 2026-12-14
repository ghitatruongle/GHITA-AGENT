// Native-first sandbox detection (v0.0.2-preview T3): tryDetectEnforcementNative
// hỏi enforcement tier thật từ ghita-sandbox addon.
//
// Fail-closed chọn lọc (G1, Nhóm Bảo mật chốt ở lượt G0): cổng THỰC THI lệnh
// (tryRunSandboxedNative) DENY rõ ràng — throw SandboxUnavailableError — khi
// native sandbox vắng/lỗi, thay vì trả null để caller chạy unsandboxed.
// tryDetectEnforcementNative giữ nguyên trả null (probe chẩn đoán/thông tin,
// không phải cổng thực thi; test hiện hữu khoá hành vi này). loadNative toàn
// cục KHÔNG bị fail-fast — fallback JS cho các cổng khác giữ nguyên.

import { loadNative, type NativeModule } from './index.js';

export type EnforcementTier = 'landlock' | 'seatbelt' | 'restricted-token' | 'supervised';

export interface SandboxDetectResult {
  enforcement: EnforcementTier;
  available: boolean;
}

interface NativeSandboxModule {
  detectEnforcement(): string;
  spawnSandboxed(
    command: string,
    args: string[],
    options: Record<string, unknown> | null,
  ): { enforcement: string } | null;
}

const FALLBACK: NativeSandboxModule = {
  detectEnforcement: () => 'supervised',
  spawnSandboxed: () => null,
};

/**
 * Thrown by tryRunSandboxedNative when the native sandbox addon is missing
 * or fails: the caller MUST treat this as DENY (do not spawn unsandboxed).
 * Distinct type so callers can tell "denied, do not run" from other errors.
 */
export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE' as const;
  /** Why the native sandbox was unavailable (loadNative fallbackReason). */
  readonly detail?: string;
  constructor(message: string, detail?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SandboxUnavailableError';
    this.detail = detail;
  }
}

export function tryDetectEnforcementNative(): SandboxDetectResult | null {
  const loaded = loadNative<NativeSandboxModule>('sandbox', FALLBACK);
  if (!loaded.native) return null;
  try {
    const enforcement = loaded.impl.detectEnforcement() as EnforcementTier;
    return { enforcement, available: enforcement !== 'supervised' };
  } catch {
    return null;
  }
}

export function tryRunSandboxedNative(
  profile: string,
  program: string,
  args: string[],
  cwd: string,
): unknown | null {
  const loaded: NativeModule & { impl: NativeSandboxModule } =
    loadNative<NativeSandboxModule>('sandbox', FALLBACK);
  if (!loaded.native) {
    // G1 fail-closed DENY: the command MUST NOT run unsandboxed just because
    // the addon is missing. Throw a typed denial instead of returning null
    // for the caller to interpret as "run without sandbox".
    throw new SandboxUnavailableError(
      'Refusing to run unsandboxed: native sandbox addon is unavailable',
      loaded.fallbackReason,
    );
  }
  try {
    return loaded.impl.spawnSandboxed(program, args, {
      profile,
      workspace: cwd,
    });
  } catch (err) {
    // G1 fail-closed: a spawn-time native failure is also DENY, never a
    // silent null that lets the caller fall through to an unsandboxed run.
    throw new SandboxUnavailableError(
      'Refusing to run unsandboxed: native sandbox spawn failed',
      err instanceof Error ? err.message : String(err),
      { cause: err },
    );
  }
}
