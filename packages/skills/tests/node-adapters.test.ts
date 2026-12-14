import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNodeSkillAdapters, createNodeSkillRegistry } from '../src/node.js';
import { createDefaultSkillRegistry, type SkillRuntimeAdapters } from '../src/index.js';

const tempRoots: string[] = [];

async function createTempWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ghita-skills-'));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  // Windows: a just-killed child (timeout path) can hold the temp dir handle
  // briefly (EBUSY on rmdir). Retry a few times instead of failing the test
  // on cleanup — force:true already ignores a missing dir.
  await Promise.all(
    tempRoots.splice(0).map(async (root) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          await rm(root, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    }),
  );
});

describe('Node skill adapters', () => {
  it('uses defaultCwd as the workspace root for file skills', async () => {
    const root = await createTempWorkspace();
    await writeFile(join(root, 'README.md'), 'workspace read ok', 'utf8');

    const registry = createNodeSkillRegistry({ defaultCwd: root });
    const result = await registry.run('file.read', { input: { path: 'README.md' } });

    expect(result.success).toBe(true);
    expect(result.output).toBe('workspace read ok');
  });

  it('rejects file paths outside the workspace root', async () => {
    const root = await createTempWorkspace();
    const registry = createNodeSkillRegistry({ defaultCwd: root });

    const result = await registry.run('file.read', { input: { path: '../outside.txt' } });

    expect(result.success).toBe(false);
    expect(result.error).toContain('outside the workspace');
  });

  it('blocks destructive shell commands even after skill approval', async () => {
    const root = await createTempWorkspace();
    const registry = createNodeSkillRegistry({ defaultCwd: root });
    registry.setEnabled('terminal.run', true);

    const result = await registry.run('terminal.run', {
      approved: true,
      input: { command: 'rm -rf /' },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('blocked by security policy');
  });
});

describe('Node terminal adapter hardening (shell:true removal)', () => {
  it('still blocks destructive commands with exit code 126 before any spawn', async () => {
    const root = await createTempWorkspace();
    const adapters = createNodeSkillAdapters({ defaultCwd: root });

    const result = await adapters.terminal.runCommand!('rm -rf /');

    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain('blocked by security policy');
  });

  it('keeps ";"-chained commands on the shell path (win32: first segment only, legacy parity)', async () => {
    // Reproduced Node 24 / win32 (đợt vá 3 verify): cmd.exe does not treat
    // an unquoted ';' as a command separator at all — it is an argument
    // character. The legacy shell:true path therefore ran only the first
    // segment, and every alternative spawn form (/d /s /c with the whole
    // string as one argv) is quoting-wrapped by libuv into a silent no-op.
    // Full-chain behaviour is POSIX-only (/bin/sh -c). Assert exactly that:
    // first segment runs, rest is swallowed as its arguments.
    const root = await createTempWorkspace();
    const adapters = createNodeSkillAdapters({ defaultCwd: root });

    const result = await adapters.terminal.runCommand!(
      `node -e "require('fs').writeFileSync('first.txt','ok')" ; node -e "require('fs').writeFileSync('second.txt','ok')"`,
      { cwd: root },
    );

    expect(result.exitCode).toBe(0);
    const { access } = await import('node:fs/promises');
    await expect(access(join(root, 'first.txt'))).resolves.toBeUndefined();
    if (process.platform !== 'win32') {
      await expect(access(join(root, 'second.txt'))).resolves.toBeUndefined();
    } else {
      await expect(access(join(root, 'second.txt'))).rejects.toThrow();
    }
  });

  it('passes a quoted semicolon payload as one argv element to the program', async () => {
    const root = await createTempWorkspace();
    const adapters = createNodeSkillAdapters({ defaultCwd: root });

    const result = await adapters.terminal.runCommand!(
      `node -e "process.stdout.write(process.argv[1])" 'a;b'`,
      { cwd: root },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('a;b');
  });

  it('runs a plain argv-safe command and honors timeout', async () => {
    const root = await createTempWorkspace();
    const adapters = createNodeSkillAdapters({ defaultCwd: root });

    const ok = await adapters.terminal.runCommand!('node -e "process.stdout.write(String(1+1))"', {
      cwd: root,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe('2');

    const slow = await adapters.terminal.runCommand!('node -e "setTimeout(()=>{},5000)"', {
      cwd: root,
      timeoutMs: 300,
    });
    expect(slow.exitCode).toBe(124);
    expect(slow.stderr).toContain('timed out');
  });

  it('keeps the legacy shell path for commands using shell operators', async () => {
    const root = await createTempWorkspace();
    const adapters = createNodeSkillAdapters({ defaultCwd: root });

    const result = await adapters.terminal.runCommand!(
      'node -e "process.stdout.write(\'x\')" && node -e "process.stdout.write(\'y\')"',
      { cwd: root },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('x');
    expect(result.stdout).toContain('y');
  });
});

describe('Built-in terminal skill commands', () => {
  it('builds a safe compress.zip command for the active platform', async () => {
    let command = '';
    const adapters: SkillRuntimeAdapters = {
      terminal: {
        runCommand: async (cmd) => {
          command = cmd;
          return { exitCode: 0, stdout: '', stderr: '', duration: 1 };
        },
      },
    };

    const registry = createDefaultSkillRegistry(adapters);
    registry.setEnabled('compress.zip', true);
    const result = await registry.run('compress.zip', {
      input: { source: 'README.md', output: 'tmp/test-archive.zip' },
    });

    expect(result.success).toBe(true);
    if (process.platform === 'win32') {
      expect(command).toContain('Compress-Archive');
      expect(command).toContain("-LiteralPath 'README.md'");
      expect(command).toContain("-DestinationPath 'tmp/test-archive.zip'");
      expect(command).toContain('-Force');
    } else {
      expect(command).toBe("tar -czf 'tmp/test-archive.zip' 'README.md'");
    }
  });
});
