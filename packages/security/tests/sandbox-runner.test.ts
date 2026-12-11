import { describe, it, expect } from 'vitest';
import { SandboxRunner, type SandboxRunnerOptions } from '../src/sandbox/runner.js';
import { registerNative, unregisterNative } from '@ghita/native-bridge';

/**
 * Ép đường fallback JS: đăng ký bridge rỗng (không có `spawnSandboxed`) thì
 * điều kiện native ở runner không thỏa → rơi xuống `spawnSync`. Đây là cách
 * deterministic để test fallback kể cả khi addon thật đã build trên máy.
 */
function forceFallback(): void {
  registerNative('sandbox', {});
}

/** Chạy lệnh in env của chính child để quan sát env đã scrub. */
const PRINT_ENV_CODE =
  "console.log(JSON.stringify({ keys: Object.keys(process.env), secret: process.env.GHITA_TEST_SECRET ?? null, allowed: process.env.GHITA_TEST_ALLOWED ?? null }))";

describe('SandboxRunner', () => {
  it('blocks destructive commands via execution policy before spawn', async () => {
    const runner = new SandboxRunner();
    const result = await runner.run('git', ['push', '--force', 'origin', 'main']);

    expect(result.blocked).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.violations.length).toBeGreaterThan(0);
    expect(result.violations[0]?.reason).toBe('exec-policy-deny');
    expect(result.stderr).toContain('governance:deny');
  });

  it('blocks Windows destructive commands (format, diskpart)', async () => {
    const runner = new SandboxRunner();
    const resFormat = await runner.run('format', ['C:']);
    expect(resFormat.blocked).toBe(true);
    expect(resFormat.violations[0]?.reason).toBe('exec-policy-deny');

    const resDiskpart = await runner.run('diskpart', []);
    expect(resDiskpart.blocked).toBe(true);
    expect(resDiskpart.violations[0]?.reason).toBe('exec-policy-deny');
  });

  it('runs safe commands through native bridge or fallback', async () => {
    const runner = new SandboxRunner();
    const result = await runner.run(process.platform === 'win32' ? 'cmd.exe' : 'echo', [
      ...(process.platform === 'win32' ? ['/C', 'echo sandbox_ok'] : ['sandbox_ok']),
    ]);

    expect(result.blocked).toBe(false);
    expect(result.stdout).toContain('sandbox_ok');
  });

  it('handles simulated native addon execution', async () => {
    registerNative('sandbox', {
      spawnSandboxed: (cmd: string, args: string[], _opts: unknown) => ({
        exitCode: 0,
        stdout: `mocked_${cmd}_${args.join('_')}`,
        stderr: '',
        durationMs: 12,
        enforcement: 'supervised',
        violations: [],
        blocked: false,
      }),
    });

    try {
      const runner = new SandboxRunner();
      const result = await runner.run('node', ['-v']);

      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe('mocked_node_-v');
      expect(result.enforcement).toBe('supervised');
    } finally {
      unregisterNative('sandbox');
    }
  });

  it('flags commands requiring confirmation (ask effect)', async () => {
    const runner = new SandboxRunner();
    // Simulate native runner for echo with ask flag
    registerNative('sandbox', {
      spawnSandboxed: () => ({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        durationMs: 5,
        enforcement: 'supervised',
        violations: [],
        blocked: false,
      }),
    });

    try {
      const result = await runner.run('git', ['push', '--force-with-lease', 'origin', 'main']);
      expect(result.requiresApproval).toBe(true);
    } finally {
      unregisterNative('sandbox');
    }
  });
});

// ---------------------------------------------------------------------------
// T3-H5 (đợt vá 3 / Trường 2): fallback fail-closed
// ---------------------------------------------------------------------------

describe('SandboxRunner fallback (JS) — env scrub + maxBuffer + ask fail-closed', () => {
  it('(i) không truyền secret của host xuống env của child', async () => {
    forceFallback();
    process.env.GHITA_TEST_SECRET = 'do-not-leak-me';
    try {
      const runner = new SandboxRunner();
      const result = await runner.run(process.execPath, ['-e', PRINT_ENV_CODE]);

      expect(result.enforcement).toBe('fallback-js');
      expect(result.blocked).toBe(false);
      const printed = JSON.parse(result.stdout) as {
        keys: string[];
        secret: string | null;
        allowed: string | null;
      };
      expect(printed.secret).toBeNull();
      expect(printed.keys).not.toContain('GHITA_TEST_SECRET');
      // Marker fallback luôn có để child/log nhận diện đường chạy.
      expect(printed.keys).toContain('GHITA_SANDBOX_FALLBACK');
    } finally {
      delete process.env.GHITA_TEST_SECRET;
      unregisterNative('sandbox');
    }
  });

  it('(i-bis) envAllow của caller được tôn trọng (cộng vào base allowlist)', async () => {
    forceFallback();
    process.env.GHITA_TEST_SECRET = 'still-hidden';
    process.env.GHITA_TEST_ALLOWED = 'explicitly-allowed';
    try {
      const runner = new SandboxRunner();
      const result = await runner.run(process.execPath, ['-e', PRINT_ENV_CODE], {
        envAllow: ['GHITA_TEST_ALLOWED'],
      } satisfies SandboxRunnerOptions);

      expect(result.enforcement).toBe('fallback-js');
      const printed = JSON.parse(result.stdout) as {
        secret: string | null;
        allowed: string | null;
      };
      // Key caller allow đi qua; key không allow vẫn bị scrub (allowlist
      // của caller là phần cộng thêm, không nới trần base).
      expect(printed.allowed).toBe('explicitly-allowed');
      expect(printed.secret).toBeNull();
    } finally {
      delete process.env.GHITA_TEST_SECRET;
      delete process.env.GHITA_TEST_ALLOWED;
      unregisterNative('sandbox');
    }
  });

  it('(ii) output vượt maxBuffer bị cắt với violation rõ ràng, không crash host', async () => {
    forceFallback();
    try {
      const runner = new SandboxRunner();
      // ~2 MiB vào stdout — vượt cap 1 MiB của fallback => ENOBUFS.
      const result = await runner.run(process.execPath, [
        '-e',
        "process.stdout.write('x'.repeat(2 * 1024 * 1024))",
      ]);

      expect(result.enforcement).toBe('fallback-js');
      expect(result.blocked).toBe(false);
      // spawnSync cắt ở biên byte của buffer — nới vài byte biên cho chắc.
      expect(result.stdout.length).toBeLessThanOrEqual(1_048_576);
      expect(result.violations.some((v) => v.reason === 'output-overflow')).toBe(true);
      expect(result.stderr).toContain('maxBuffer');
    } finally {
      unregisterNative('sandbox');
    }
  }, 30_000);

  it('(iii) verdict ask bị chặn ở fallback — lệnh không chạy', async () => {
    forceFallback();
    try {
      // Rule ask tùy biến qua execRules để ép verdict 'ask' trên chính node
      // process (rule mặc định không có rule ask nào khớp `node`).
      const askRunner = new SandboxRunner({
        execRules: [
          {
            id: 'test-ask-node',
            effect: 'ask',
            binary: 'node',
            reason: 'test: node requires approval',
          },
        ],
      });
      const blocked = await askRunner.run('node', [
        '-e',
        "console.log('SHOULD_NOT_RUN')",
      ]);

      expect(blocked.blocked).toBe(true);
      expect(blocked.exitCode).toBeNull();
      expect(blocked.enforcement).toBe('fallback-js');
      expect(blocked.requiresApproval).toBe(true);
      expect(blocked.stdout).not.toContain('SHOULD_NOT_RUN');
      expect(blocked.stderr).toContain('governance:ask');
      expect(blocked.violations.some((v) => v.reason === 'exec-policy-ask')).toBe(true);
    } finally {
      unregisterNative('sandbox');
    }
  });

  it('(iv) deny vẫn chặn như cũ trước khi chạm fallback', async () => {
    forceFallback();
    try {
      const runner = new SandboxRunner();
      const result = await runner.run('git', ['push', '--force', 'origin', 'main']);

      expect(result.blocked).toBe(true);
      expect(result.exitCode).toBeNull();
      expect(result.violations[0]?.reason).toBe('exec-policy-deny');
    } finally {
      unregisterNative('sandbox');
    }
  });

  it('(v) đường native không bị đụng: ask vẫn chạy + requiresApproval (fake bridge)', async () => {
    registerNative('sandbox', {
      spawnSandboxed: () => ({
        exitCode: 0,
        stdout: 'native-ran',
        stderr: '',
        durationMs: 5,
        enforcement: 'supervised',
        violations: [],
        blocked: false,
      }),
    });

    try {
      const runner = new SandboxRunner({
        execRules: [
          {
            id: 'test-ask-node',
            effect: 'ask',
            binary: 'node',
            reason: 'test: node requires approval',
          },
        ],
      });
      const result = await runner.run('node', ['-e', "console.log('x')"]);

      // Bất đối xứng chủ đích (xem comment ở runner.ts nhánh fallback):
      // native chạy lệnh + gắn requiresApproval; fallback chặn hẳn.
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe('native-ran');
      expect(result.requiresApproval).toBe(true);
    } finally {
      unregisterNative('sandbox');
    }
  });
});
