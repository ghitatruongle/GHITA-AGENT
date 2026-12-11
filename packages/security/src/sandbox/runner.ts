// Multi-platform sandbox executor combining:
// 1. Pre-execution command policy checking (`checkCommand`)
// 2. Native OS sandbox enforcement (`ghita-sandbox` addon)
// 3. Fallback to child_process with timeout and env scrubbing

import { spawnSync } from 'node:child_process';
import { loadNative } from '@ghita/native-bridge';
import { checkCommand } from '../governance/exec-policy.js';
import type { ExecPolicyRule } from '../governance/exec-policy.js';

export type SandboxProfileType = 'workspace' | 'read-only' | 'strict';

export interface SandboxRunnerOptions {
  profile?: SandboxProfileType;
  workspace?: string;
  denyGlobs?: string[];
  envAllow?: string[];
  timeoutMs?: number;
  memoryLimitMb?: number;
  processLimit?: number;
  /** ReadOnly/Strict: commit overlay writes về workspace thay vì rollback (R2). */
  overlayCommit?: boolean;
  /** IO write budget MB — vượt → kill với violation `io-budget` (R2). */
  ioWriteLimitMb?: number;
  execRules?: ExecPolicyRule[];
}

export interface SandboxViolationInfo {
  reason: string;
  detail: string;
}

export interface SandboxExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  enforcement: 'landlock' | 'seatbelt' | 'restricted-token' | 'supervised' | 'fallback-js';
  violations: SandboxViolationInfo[];
  blocked: boolean;
  requiresApproval?: boolean;
  /** Lifecycle cuối (R2 state machine): completed | timed-out | killed | … */
  state?: string;
  /** Overlay session dir (ReadOnly/Strict) — relative writes đổ vào đây. */
  overlayDir?: string | null;
  /** True khi overlay được commit về workspace thay vì rollback. */
  overlayCommitted?: boolean;
}

/**
 * Sandbox policy config (Track R2): nguồn khai báo profile + denyGlobs cho
 * sandbox runtime — consumer (packages/agents hook, hosts) đọc từ đây thay
 * vì hard-code. `denyGlobs` merge với {@link DEFAULT_SANDBOX_DENY_GLOBS}.
 */
export interface SandboxPolicyConfig {
  profile: SandboxProfileType;
  /** Extra deny globs từ policy (vd secrets, credentials). */
  denyGlobs?: string[];
  timeoutMs?: number;
  envAllow?: string[];
  memoryLimitMb?: number;
  processLimit?: number;
}

/**
 * Deny set mặc định — secrets/credentials không bao giờ được sandbox đọc.
 * Merge với policy config bằng {@link resolveSandboxPolicy}.
 */
export const DEFAULT_SANDBOX_DENY_GLOBS: string[] = [
  '**/*.pem',
  '**/*.key',
  '**/.ssh/**',
  '**/.env',
  '**/.env.*',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/credentials.json',
];

/**
 * Merge policy config thành `SandboxRunnerOptions`: denyGlobs = defaults ∪
 * config (dedupe, case-insensitive theo chuẩn glob của addon — lowercase).
 * `includeDefaultDenyGlobs: false` tắt phần defaults.
 */
export function resolveSandboxPolicy(
  config: SandboxPolicyConfig,
  includeDefaultDenyGlobs = true,
): SandboxRunnerOptions {
  const configured = config.denyGlobs ?? [];
  const merged = includeDefaultDenyGlobs
    ? [...new Set([...DEFAULT_SANDBOX_DENY_GLOBS, ...configured])]
    : [...new Set(configured)];
  return {
    profile: config.profile,
    denyGlobs: merged,
    timeoutMs: config.timeoutMs,
    envAllow: config.envAllow,
    memoryLimitMb: config.memoryLimitMb,
    processLimit: config.processLimit,
  };
}

interface SandboxNative {
  /**
   * LƯU Ý (R2): napi-rs camelCase-hóa tên field của `#[napi(object)]` ở CẢ
   * HAI chiều — keys phải là camelCase (denyGlobs, timeoutMs, memoryLimitMb,
   * processLimit, overlayCommit, ioWriteLimitMb). v1 truyền snake_case
   * (deny_globs, timeout_ms, …) nên các option đa từ bị addon bỏ qua âm thầm
   * — bug v1 được phát hiện khi wire P4.
   */
  spawnSandboxed(
    command: string,
    args: string[],
    options?: {
      profile?: string;
      workspace?: string;
      denyGlobs?: string[];
      envAllow?: string[];
      timeoutMs?: number;
      memoryLimitMb?: number;
      processLimit?: number;
      overlayCommit?: boolean;
      ioWriteLimitMb?: number;
    },
  ): {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    durationMs: number;
    enforcement: string;
    violations: Array<{ reason: string; detail: string }>;
    blocked: boolean;
    state?: string;
    /** napi-rs camelCase cho SandboxRunOutput.overlay_dir. */
    overlayDir?: string | null;
    overlayCommitted?: boolean;
  };
}

const sandboxBridge = () =>
  loadNative<SandboxNative>('sandbox', undefined as unknown as SandboxNative);

/**
 * Fallback env allowlist — mirror đúng semantics native: `BASE_ENV_ALLOW`
 * của Rust (`crates/sandbox/src/lib.rs:133`) ∪ `envAllow` của caller
 * (`scrub_env`, lib.rs:158). Keys không chứa secret nào; khớp key không phân
 * biệt hoa thường (Windows expose `Path`, không phải `PATH`).
 */
const FALLBACK_BASE_ENV_ALLOW: readonly string[] = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOME',
  'SHELL',
  'TMP',
  'TEMP',
  'TMPDIR',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'RUST_BACKTRACE',
  'RUST_LOG',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'NODE_PATH',
  'PNPM_HOME',
];

/**
 * Scrub env cho fallback JS: chỉ giữ `FALLBACK_BASE_ENV_ALLOW ∪ envAllow`
 * (đường cũ không truyền `env` → child kế thừa toàn bộ `process.env` gồm
 * secret — T3-H5). Marker `GHITA_SANDBOX_FALLBACK` để child/log nhận diện
 * đường fallback (mẫu `computer-use/src/sandbox.ts:337-342`), không ghi đè
 * giá trị thật nếu caller đã allowlist nó.
 */
function buildFallbackEnv(envAllow?: string[]): Record<string, string> {
  const allow = new Set<string>(
    [...FALLBACK_BASE_ENV_ALLOW, ...(envAllow ?? [])].map((k) => k.toUpperCase()),
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && allow.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  env.GHITA_SANDBOX_FALLBACK ??= '1';
  return env;
}

/**
 * Trần output cho fallback `spawnSync` — 1 MiB/stream, cùng cap mà
 * `computer-use/src/sandbox.ts:222,376` dùng để cắt stdout/stderr. Không có
 * `maxBuffer` thì mặc định Node (1 MiB) và lỗi tràn không được phân loại.
 * Vượt trần → child bị kill, `proc.error.code === 'ENOBUFS'`.
 */
const FALLBACK_MAX_BUFFER_BYTES = 1_048_576;

export class SandboxRunner {
  private readonly defaultOptions: SandboxRunnerOptions;

  constructor(defaultOptions: SandboxRunnerOptions = {}) {
    this.defaultOptions = defaultOptions;
  }

  /**
   * Run a process safely inside the sandbox with pre-exec inspection and OS containment.
   */
  async run(
    command: string,
    args: string[] = [],
    options: SandboxRunnerOptions = {},
  ): Promise<SandboxExecutionResult> {
    const opts = { ...this.defaultOptions, ...options };
    const fullCommandLine = [command, ...args].join(' ');

    // 1. Pre-execution governance check
    const verdict = checkCommand(fullCommandLine, opts.execRules);
    if (verdict.decision === 'deny') {
      return {
        exitCode: null,
        stdout: '',
        stderr: `[governance:deny] ${verdict.reason ?? 'Command blocked by execution policy.'}`,
        durationMs: 0,
        enforcement: 'supervised',
        violations: [
          {
            reason: 'exec-policy-deny',
            detail: verdict.reason ?? `Command matches deny rule ${verdict.matchedRule?.id}`,
          },
        ],
        blocked: true,
      };
    }

    // 2. Execute via native addon if available
    const bridge = sandboxBridge();
    if (bridge.native && typeof bridge.impl?.spawnSandboxed === 'function') {
      try {
        const res = bridge.impl.spawnSandboxed(command, args, {
          profile: opts.profile ?? 'workspace',
          workspace: opts.workspace,
          denyGlobs: opts.denyGlobs,
          envAllow: opts.envAllow,
          timeoutMs: opts.timeoutMs ?? 120_000,
          memoryLimitMb: opts.memoryLimitMb,
          processLimit: opts.processLimit ?? 64,
          overlayCommit: opts.overlayCommit,
          ioWriteLimitMb: opts.ioWriteLimitMb,
        });

        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: res.durationMs,
          enforcement: (res.enforcement as SandboxExecutionResult['enforcement']) || 'supervised',
          violations: res.violations,
          blocked: res.blocked,
          requiresApproval: verdict.decision === 'ask',
          state: res.state,
          overlayDir: res.overlayDir ?? null,
          overlayCommitted: res.overlayCommitted,
        };
      } catch (err) {
        // Fall back to JS spawnSync
      }
    }

    // 3. Fallback pure-Node execution with timeout and working directory.
    //
    // FAIL-CLOSED cho verdict 'ask' (T3-H5): đường native giữ nguyên hiện
    // trạng — chạy lệnh và chỉ gắn `requiresApproval` (dòng native ở trên).
    // Fallback JS không có OS sandbox để dựa vào nên KHÔNG chạy lệnh 'ask':
    // trả blocked thay vì chạy rồi mới ghi cờ. Bất đối xứng native/fallback
    // này là chủ đích — xem bàn giao đợt vá 3 / Trường 2.
    if (verdict.decision === 'ask') {
      const detail =
        verdict.reason ??
        `Command requires approval (${verdict.matchedRule?.id ?? 'exec-policy-ask'}) and the native sandbox is unavailable; refusing to run unsandboxed.`;
      return {
        exitCode: null,
        stdout: '',
        stderr: `[governance:ask] ${detail}`,
        durationMs: 0,
        enforcement: 'fallback-js',
        violations: [{ reason: 'exec-policy-ask', detail }],
        blocked: true,
        requiresApproval: true,
      };
    }

    const start = Date.now();
    try {
      const proc = spawnSync(command, args, {
        cwd: opts.workspace ?? process.cwd(),
        // Env đã scrub ({@link buildFallbackEnv}) — TUYỆT ĐỐI không kế thừa
        // mặc định toàn bộ `process.env` như đường cũ (T3-H5).
        env: buildFallbackEnv(opts.envAllow),
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: FALLBACK_MAX_BUFFER_BYTES,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      // ENOBUFS = output vượt `maxBuffer` (spawnSync kill child và set
      // `error.code === 'ENOBUFS'`) — lỗi rõ ràng, không crash host.
      const bufferOverflow = (proc.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
      const spawnErrorDetail = proc.error
        ? bufferOverflow
          ? `output exceeded maxBuffer (${FALLBACK_MAX_BUFFER_BYTES} bytes): ${proc.error.message}`
          : proc.error.message
        : '';

      let stderrText = proc.stderr ?? '';
      if (proc.error && !stderrText.includes(proc.error.message)) {
        stderrText = stderrText ? `${stderrText}\n${spawnErrorDetail}` : spawnErrorDetail;
      }

      // spawnSync bufers ở mức byte; stdout dạng string có thể dài hơn cap
      // vài byte do Node giữ lại chunk cuối — cắt cứng tại đây để output
      // trả về không bao giờ vượt trần đã công bố.
      const cappedStdout = (proc.stdout ?? '').slice(0, FALLBACK_MAX_BUFFER_BYTES);
      return {
        exitCode: proc.status,
        stdout: cappedStdout,
        stderr: stderrText,
        durationMs: Date.now() - start,
        enforcement: 'fallback-js',
        violations: proc.error
          ? [{ reason: bufferOverflow ? 'output-overflow' : 'spawn-error', detail: spawnErrorDetail }]
          : [],
        blocked: false,
        // verdict đã bị chặn 'ask' ở đầu nhánh fallback (ask => early return
        // ở trên) nên tới đây chỉ còn 'allow' — false là giá trị đúng theo
        // narrowing, giữ tường minh thay vì so sánh chết bị TS2367 từ chối.
        requiresApproval: false,
      };
    } catch (e) {
      return {
        exitCode: null,
        stdout: '',
        stderr: e instanceof Error ? e.message : String(e),
        durationMs: Date.now() - start,
        enforcement: 'fallback-js',
        violations: [{ reason: 'spawn-exception', detail: String(e) }],
        blocked: false,
        requiresApproval: false,
      };
    }
  }
}
