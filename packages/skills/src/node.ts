import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { platform } from 'node:process';
import { createDefaultSkillRegistry, type SkillRuntimeAdapters } from './index.js';
import { PolicyEnforcer } from './governance/policy-enforcer.js';

export interface NodeSkillAdapterOptions {
  defaultCwd?: string;
  maxOutputBytes?: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

function resolveWorkspacePath(defaultCwd: string, requestedPath: string): string {
  const target = resolve(defaultCwd, requestedPath);
  const rel = relative(defaultCwd, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    return target;
  }

  throw new Error(`Path is outside the workspace: ${requestedPath}`);
}

/**
 * Split a command string into argv honoring single/double quotes, like the
 * tokenizer in commands/registry.ts (private there, so it cannot be reused
 * directly). Returns null when quoting is unbalanced or the string is empty.
 *
 * Limitation vs a real shell: inside double quotes, `\x` escapes only `"` and
 * `\`; other backslash sequences are kept verbatim (Windows paths survive).
 * Outside quotes a backslash is a literal character.
 */
function splitCommandArgv(command: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let hasCurrent = false;
  let quoteChar: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;
    if (quoteChar === "'") {
      if (ch === "'") quoteChar = null;
      else current += ch;
      continue;
    }
    if (quoteChar === '"') {
      if (ch === '"') {
        quoteChar = null;
      } else if (ch === '\\' && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      hasCurrent = true;
    } else if (/\s/.test(ch)) {
      if (hasCurrent) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
      }
    } else {
      current += ch;
      hasCurrent = true;
    }
  }

  if (quoteChar !== null) return null;
  if (hasCurrent) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

/**
 * True when a shell operator appears OUTSIDE quotes: `|`, `>`, `<`, `&`, `;`,
 * backtick, `$()`/`$(` and newline. Such commands genuinely need a shell
 * (pipe/redirect/chain/substitution) and are kept on the shell:true path.
 */
function hasUnquotedShellOperator(command: string): boolean {
  let quoteChar: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;
    if (quoteChar === "'") {
      if (ch === "'") quoteChar = null;
      continue;
    }
    if (quoteChar === '"') {
      if (ch === '\\' && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        i++; // `\"` and `\\` stay inside the quoted string
      } else if (ch === '"') {
        quoteChar = null;
      } else if (ch === '`' || (ch === '$' && command[i + 1] === '(')) {
        return true; // substitution still happens inside "..." in real shells
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
    } else if (ch === '`' || ch === '\n' || ch === '\r') {
      return true;
    } else if ('|><&;'.includes(ch)) {
      return true;
    } else if (ch === '$' && command[i + 1] === '(') {
      return true;
    }
  }
  return false;
}

function runProcess(
  command: string,
  options: {
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxOutputBytes: number;
  },
): Promise<{ exitCode: number; stdout: string; stderr: string; duration: number }> {
  const startedAt = Date.now();
  const policy = PolicyEnforcer.evaluateCommand(command);

  if (!policy.allowed) {
    return Promise.resolve({
      exitCode: 126,
      stdout: '',
      stderr: `Command blocked by security policy: ${policy.reason ?? 'unsafe command'}`,
      duration: Date.now() - startedAt,
    });
  }

  // No shell operators outside quotes → spawn argv directly so metacharacters
  // inside arguments are never interpreted by a shell. Commands that rely on
  // real shell features keep the legacy shell:true path.
  const argv = splitCommandArgv(command);
  if (argv !== null && !hasUnquotedShellOperator(command)) {
    const [program, ...args] = argv;
    if (!program) {
      return Promise.resolve({
        exitCode: 126,
        stdout: '',
        stderr: 'Command blocked by security policy: unsafe command',
        duration: Date.now() - startedAt,
      });
    }
    return runProcessArgv(program, args, options);
  }

  return new Promise((resolveProcess) => {
    // Windows note (verify đợt vá 3, reproduced on Node 24 / win32):
    // `spawn(command, {shell:true})` with a STRING command joins/quotes it
    // for cmd.exe, where a bare `;` outside quotes is NOT a command
    // separator — only the first segment runs and the rest is swallowed
    // as arguments to it. Passing ['/d','/s','/c', command] does NOT fix
    // it either: Node's Windows argv quoting wraps the whole string in
    // double quotes and cmd.exe then treats it as one quoted program name
    // (silent exit 0, no output). The form that actually runs a chain on
    // win32 is cmd.exe with the command as ONE argument after /c WITHOUT
    // /s and WITHOUT extra quoting layers — `spawn('cmd.exe', ['/c', cmd])`
    // still goes through libuv's quoting, so the reliable route is to
    // hand cmd.exe the command via its /c string exactly once:
    //   spawn('cmd.exe', ['/c', cmd])  — verified: runs `echo A & echo B`.
    // Semicolon chains remain a POSIX-ism: cmd.exe does not treat `;` as a
    // separator at all (it is an argument character there), so a `;`-joined
    // command on win32 executes only its first segment — identical to the
    // legacy shell:true behaviour before this patch. We therefore keep the
    // legacy spawn for win32 and only use the explicit interpreter form on
    // POSIX (where /bin/sh -c parses the full string, ; included).
    const needsShell =
      hasUnquotedShellOperator(command) || splitCommandArgv(command) === null;
    const child =
      platform === 'win32'
        ? spawn(command, {
            cwd: options.cwd,
            shell: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : needsShell
          ? spawn('/bin/sh', ['-c', command], {
              cwd: options.cwd,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
          : spawn(command, {
              cwd: options.cwd,
              shell: true,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
    monitorChildProcess(child, options, startedAt, resolveProcess);
  });
}

interface RunProcessOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes: number;
}

type ProcessResult = { exitCode: number; stdout: string; stderr: string; duration: number };

/// Spawn WITHOUT a shell — argv elements reach the OS verbatim, so shell
/// metacharacters in arguments ($(), backticks, &, |) are never interpreted.
function runProcessArgv(
  program: string,
  args: string[],
  options: RunProcessOptions,
): Promise<ProcessResult> {
  const startedAt = Date.now();
  return new Promise((resolveProcess) => {
    const child = spawn(program, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    monitorChildProcess(child, options, startedAt, resolveProcess);
  });
}

function monitorChildProcess(
  child: ReturnType<typeof spawn>,
  options: RunProcessOptions,
  startedAt: number,
  resolveProcess: (result: ProcessResult) => void,
): void {
  let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;

    const appendBounded = (
      current: string,
      chunk: Buffer,
      usedBytes: number,
      truncated: boolean,
    ): { value: string; usedBytes: number; truncated: boolean } => {
      if (truncated) return { value: current, usedBytes, truncated };
      const remaining = options.maxOutputBytes - usedBytes;
      if (remaining <= 0) {
        return {
          value: `${current}\n[output truncated at ${options.maxOutputBytes} bytes]`,
          usedBytes,
          truncated: true,
        };
      }

      const bytes = chunk.subarray(0, remaining);
      const next = current + bytes.toString('utf8');
      const nextUsedBytes = usedBytes + bytes.byteLength;
      if (chunk.byteLength > remaining) {
        return {
          value: `${next}\n[output truncated at ${options.maxOutputBytes} bytes]`,
          usedBytes: nextUsedBytes,
          truncated: true,
        };
      }
      return { value: next, usedBytes: nextUsedBytes, truncated: false };
    };

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      resolveProcess({
        exitCode,
        stdout,
        stderr,
        duration: Date.now() - startedAt,
      });
    };

    const timeout = windowlessSetTimeout(() => {
      child.kill();
      stderr += `\nCommand timed out after ${options.timeoutMs ?? 30000}ms.`;
      finish(124);
    }, options.timeoutMs ?? 30000);

    options.signal?.addEventListener(
      'abort',
      () => {
        child.kill();
        stderr += '\nCommand aborted.';
        finish(130);
      },
      { once: true },
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      const appended = appendBounded(stdout, chunk, stdoutBytes, stdoutTruncated);
      stdout = appended.value;
      stdoutBytes = appended.usedBytes;
      stdoutTruncated = appended.truncated;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const appended = appendBounded(stderr, chunk, stderrBytes, stderrTruncated);
      stderr = appended.value;
      stderrBytes = appended.usedBytes;
      stderrTruncated = appended.truncated;
    });

    child.on('error', (error) => {
      clearTimeout(timeout);
      stderr += error.message;
      finish(1);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      finish(code ?? 0);
    });
}

function windowlessSetTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  return setTimeout(callback, ms);
}

export function createNodeSkillAdapters(
  options: NodeSkillAdapterOptions = {},
): SkillRuntimeAdapters {
  const defaultCwd = options.defaultCwd ? resolve(options.defaultCwd) : process.cwd();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return {
    file: {
      readFile: async (path) => readFile(resolveWorkspacePath(defaultCwd, path), 'utf8'),
      writeFile: async (path, content) => {
        const target = resolveWorkspacePath(defaultCwd, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
      },
      listDirectory: async (path) => {
        const directory = resolveWorkspacePath(defaultCwd, path);
        const entries = await readdir(directory, { withFileTypes: true });
        return Promise.all(
          entries.map(async (entry) => {
            const fullPath = resolve(directory, entry.name);
            const details = await stat(fullPath);
            return {
              path: fullPath,
              name: entry.name,
              extension: extname(entry.name),
              size: details.size,
              isDirectory: entry.isDirectory(),
              modifiedAt: details.mtimeMs,
            };
          }),
        );
      },
    },
    terminal: {
      runCommand: (command, commandOptions) =>
        runProcess(command, {
          cwd: commandOptions?.cwd
            ? resolveWorkspacePath(defaultCwd, commandOptions.cwd)
            : defaultCwd,
          timeoutMs: commandOptions?.timeoutMs,
          signal: commandOptions?.signal,
          maxOutputBytes,
        }),
    },
    app: {
      openApp: async (target, args = []) => {
        // No shell involved: argv elements are passed directly to the OS so
        // metacharacters ($(), backticks, &, |) can never be re-interpreted.
        // Quotes/percent are rejected outright — they cannot appear safely in
        // a cross-platform argv without shell-level re-parsing.
        const unsafe = [target, ...args].find((a) => /["%`\n]/.test(a));
        if (unsafe !== undefined) {
          throw new Error(`openApp argument contains forbidden characters: ${unsafe}`);
        }
        if (platform === 'win32') {
          await runProcessArgv('cmd.exe', ['/d', '/s', '/c', 'start', '', target, ...args], {
            cwd: defaultCwd,
            timeoutMs: 5000,
            maxOutputBytes,
          });
        } else {
          await runProcessArgv(target, args, { cwd: defaultCwd, timeoutMs: 5000, maxOutputBytes });
        }
      },
      closeApp: async (target) => {
        if (/["%`\n]/.test(target)) {
          throw new Error(`closeApp target contains forbidden characters: ${target}`);
        }
        if (platform === 'win32') {
          await runProcessArgv('taskkill', ['/IM', target, '/T'], {
            cwd: defaultCwd,
            timeoutMs: 5000,
            maxOutputBytes,
          });
        } else {
          await runProcessArgv('pkill', ['-f', target], {
            cwd: defaultCwd,
            timeoutMs: 5000,
            maxOutputBytes,
          });
        }
      },
    },
  };
}

export function createNodeSkillRegistry(options: NodeSkillAdapterOptions = {}) {
  return createDefaultSkillRegistry(createNodeSkillAdapters(options));
}

export { SkillHub } from './registry/hub.js';

export { DocsGriller, createGrillMeCommand } from './engineering/docsGriller.js';
export type {
  DocEntry,
  GrillQuestion,
  GrillSession,
  Contradiction,
  DocsGrillerConfig,
} from './engineering/docsGriller.js';

export { SlashCommandRegistry } from './commands/registry.js';
export type { SlashCommand, SlashCommandFlag, ParsedArgs } from './commands/registry.js';
export { createBuiltinSlashCommands } from './commands/builtins.js';

export { DynamicSkillGenerator, createSkillsSyncCommand } from './registry/dynamicGenerator.js';

export { SkillCatalogClient } from './marketplace/catalog.js';
export { SkillInstaller } from './marketplace/installer.js';
export { SkillRatingsStore } from './marketplace/ratings.js';
export type {
  SkillManifest,
  InstalledSkill,
  SkillCatalog,
  CatalogFilters,
  SkillRating,
} from './marketplace/types.js';
