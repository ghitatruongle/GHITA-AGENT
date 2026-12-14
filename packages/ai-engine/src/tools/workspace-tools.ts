import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  FileEditCheckpointer,
  assertEditablePath,
  atomicWriteFileSync,
  withTagHeader,
} from './edit-guard.js';
import { diagnosticsAfterWrite } from './diagnostics.js';
import { spawn } from 'node:child_process';
import { tryLoadPtyNative } from '@ghita/native-bridge';

// Declaring global workspace root for typescript awareness
declare global {
  var ghitaWorkspaceRoot: string | undefined;
  var approveCommandHandler: ((command: string) => Promise<boolean>) | null;
  var approveFileWriteHandler: ((operation: string, filePath: string) => Promise<boolean>) | null;
  var agentPermissionMode: 'custom' | 'auto';
  // Track R1 P3: live PTY runs from stream mode (id → kill()) so an aborted
  // agent run can tear down PTY children exactly like __activeChildProcs.
  var ghitaActivePtyKills: Map<string, () => void> | undefined;
  // Optional incremental output hook for stream mode (sidecar wiring later).
  var commandStreamHandler: ((id: string, chunk: string) => void) | undefined;
}

// Global approval hook for terminal commands
globalThis.approveCommandHandler = globalThis.approveCommandHandler || null;
// Global approval hook for file write operations
globalThis.approveFileWriteHandler = globalThis.approveFileWriteHandler || null;
// Global permission mode: 'custom' = confirm everything, 'auto' = only dangerous ops
globalThis.agentPermissionMode = globalThis.agentPermissionMode || 'custom';

/**
 * Check if a command is considered dangerous (needs approval even in auto mode)
 */
function isDangerousCommand(command: string): boolean {
  const dangerousPatterns = [
    /npm\s+(install|uninstall|update|publish)/i,
    /pnpm\s+(add|install|remove|update|publish)/i,
    /yarn\s+(add|install|remove|publish)/i,
    /pip\s+(install|uninstall)/i,
    /cargo\s+(install|publish)/i,
    /curl\s+/i,
    /wget\s+/i,
    /git\s+(push|force|reset\s+--hard|clean|checkout\s+\.)/i,
    /rm\s+-rf/i,
    /chmod\s+777/i,
    /sudo\s+/i,
    /docker\s+(run|pull|push)/i,
    /ssh\s+/i,
    /scp\s+/i,
    /format\s+/i,
    /del\s+\/[sfq]/i,
  ];
  return dangerousPatterns.some((p) => p.test(command));
}

/**
 * Tokenize a shell-style command line, respecting single quotes, double quotes,
 * and backslash escapes. Returns an array of arguments (whitespace-separated
 * tokens with quoting stripped). Throws on unterminated quotes.
 *
 * Examples:
 *   `echo hello`                    -> ['echo', 'hello']
 *   `echo "hello world"`            -> ['echo', 'hello world']
 *   `git log --pretty=format:'%H'`  -> ['git', 'log', '--pretty=format:&#37;H']
 *   `cmd "a\"b"`                    -> ['cmd', 'a"b']
 */
export function tokenizeShellCommand(input: string): string[] {
  // Reject unsupported shell constructs that could execute arbitrary code
  if (input.includes('`') || input.includes("$'") || input.includes('$(')) {
    throw new Error(
      'Unsupported shell syntax detected: backticks, command substitution ($()), or ANSI-C quotes are not allowed.',
    );
  }
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < input.length) {
        // Backslash escapes the next char inside double quotes (preserves it literally)
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      // Backslash escapes the next char outside any quotes
      current += input[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw new Error('Unterminated quote in command');
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Validates that the targeted path lies inside the workspace sandbox
 */
export function ensureInSandbox(filePath: string, sandboxRoot?: string): string {
  const root = sandboxRoot || globalThis.ghitaWorkspaceRoot || process.env.GHITA_WORKSPACE;
  if (!root) {
    throw new Error('No active workspace directory set. Please select a workspace folder first.');
  }
  const resolvedRoot = path.resolve(root);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Workspace sandbox does not exist or is not a directory: "${resolvedRoot}".`);
  }
  const canonicalRoot = fs.realpathSync.native(resolvedRoot);
  // If absolute path, resolve directly; if relative, resolve relative to resolvedRoot
  const resolvedPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(resolvedRoot, filePath);

  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(
      `Security Exception: Access denied. Path "${resolvedPath}" lies outside the active workspace sandbox "${resolvedRoot}".`,
    );
  }

  // Lexical containment is insufficient when a workspace entry is a symlink or
  // junction pointing outside the workspace. Resolve the target itself when it
  // exists, otherwise resolve its nearest existing ancestor before any write.
  let existingAncestor = resolvedPath;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    existingAncestor = parent;
  }
  const canonicalAncestor = fs.realpathSync.native(existingAncestor);
  const canonicalRelative = path.relative(canonicalRoot, canonicalAncestor);
  if (
    canonicalRelative === '..' ||
    canonicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(canonicalRelative)
  ) {
    throw new Error(
      `Security Exception: Access denied. Path "${resolvedPath}" escapes the workspace through a symbolic link or junction.`,
    );
  }
  return resolvedPath;
}

/**
 * 1. list_dir tool implementation
 */
const LIST_DIR_MAX_ENTRIES = 500;

export async function listDirectory(args: { recursive?: boolean; path?: string }): Promise<string> {
  const targetDir = args.path ? ensureInSandbox(args.path) : ensureInSandbox('.');

  interface FileEntry {
    path: string;
    isDirectory: boolean;
    size?: number;
  }

  const results: FileEntry[] = [];
  let truncated = false;
  // Resolve the sandbox root once — the old loop re-ran existsSync/statSync/
  // realpathSync for EVERY entry just to compute a relative path.
  const sandboxRoot = ensureInSandbox('.');

  function walk(currentDir: string, depth = 0) {
    if (results.length >= LIST_DIR_MAX_ENTRIES || (args.recursive && depth > 12)) {
      truncated = true;
      return;
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= LIST_DIR_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      const fullPath = path.join(currentDir, entry.name);
      // Skip typical noise folders
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'dist' ||
        entry.name === '.turbo' ||
        entry.name === 'build' ||
        entry.name === '.cxx'
      ) {
        continue;
      }

      const relPath = path.relative(sandboxRoot, fullPath);

      if (entry.isDirectory()) {
        results.push({ path: relPath, isDirectory: true });
        if (args.recursive) {
          walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        results.push({ path: relPath, isDirectory: false, size: stat.size });
      }
    }
  }

  walk(targetDir);
  // Compact JSON — pretty-printing a multi-entry listing multiplied the
  // payload shipped into the LLM context.
  const suffix = truncated
    ? `\n[Truncated at ${LIST_DIR_MAX_ENTRIES} entries — narrow the path or drop "recursive".]`
    : '';
  return JSON.stringify(results) + suffix;
}

/**
 * 2. read_file tool implementation
 */

// frontend uses. Without this an agent reading a huge file would OOM the
// sidecar; the cap mirrors the editor's truncated-preview behaviour.
const READ_FILE_MAX_BYTES = 5 * 1024 * 1024;

export async function readFile(args: {
  filePath: string;
  startLine?: number;
  endLine?: number;
}): Promise<string> {
  const fullPath = ensureInSandbox(args.filePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`File not found: ${args.filePath}`);
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${args.filePath}`);
  }
  if (stat.size > READ_FILE_MAX_BYTES) {
    throw new Error(
      `File too large to read (${stat.size} bytes, max ${READ_FILE_MAX_BYTES}). ` +
        `Use grep_search or ask the user to split the file.`,
    );
  }

  const content = fs.readFileSync(fullPath, 'utf8');
  // Track 3.1 — header [path#TAG] (oh-my-pi): model edit bằng tag này; tag
  // hash TOÀN BỘ file kể cả khi read theo dải dòng, vì edit đụng cả file.
  const relForTag = path.relative(ensureInSandbox('.'), fullPath);
  const tagged = withTagHeader(relForTag, content);
  if (args.startLine === undefined && args.endLine === undefined) {
    return tagged;
  }

  const lines = content.split('\n');
  const start = Math.max(1, args.startLine ?? 1);
  const end = Math.min(lines.length, args.endLine ?? lines.length);

  const extractedLines = lines.slice(start - 1, end);
  return `${tagged.split('\n')[0]}\n${extractedLines.join('\n')}`;
}

/**
 * 3. write_file tool implementation
 */
export async function writeFile(args: { filePath: string; content: string }): Promise<string> {
  assertEditablePath(args.filePath);
  const fullPath = ensureInSandbox(args.filePath);
  const relPath = path.relative(ensureInSandbox('.'), fullPath);

  // In custom mode, ask for approval before writing
  if (globalThis.agentPermissionMode === 'custom' && globalThis.approveFileWriteHandler) {
    const approved = await globalThis.approveFileWriteHandler('write', relPath);
    if (!approved) {
      throw new Error(`Permission Denied: User rejected writing to "${relPath}".`);
    }
  }

  const parentDir = path.dirname(fullPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  // Track 3.3/3.4 — checkpoint + ghi nguyên tử.
  const checkpointer = new FileEditCheckpointer(`auto-${Date.now().toString(36)}`);
  checkpointer.captureBefore(fullPath);
  atomicWriteFileSync(fullPath, args.content);
  const diagnosticsNote = await diagnosticsAfterWrite(relPath);
  return `File written successfully to ${relPath}${diagnosticsNote ? ` — ${diagnosticsNote}` : ''}`;
}

/**
 * 4. replace_file_content tool implementation
 */
export async function replaceFileContent(args: {
  filePath: string;
  targetContent: string;
  replacementContent: string;
}): Promise<string> {
  assertEditablePath(args.filePath);
  const fullPath = ensureInSandbox(args.filePath);
  const relPath = path.relative(ensureInSandbox('.'), fullPath);

  if (!fs.existsSync(fullPath)) {
    throw new Error(`File not found: ${args.filePath}`);
  }

  // In custom mode, ask for approval before modifying
  if (globalThis.agentPermissionMode === 'custom' && globalThis.approveFileWriteHandler) {
    const approved = await globalThis.approveFileWriteHandler('modify', relPath);
    if (!approved) {
      throw new Error(`Permission Denied: User rejected modifying "${relPath}".`);
    }
  }

  const content = fs.readFileSync(fullPath, 'utf8');
  if (!content.includes(args.targetContent)) {
    throw new Error(
      'Target content not found in file. Please specify target content matching lines in the file exactly.',
    );
  }

  // Verify target is unique to avoid wrong replacement
  const firstIndex = content.indexOf(args.targetContent);
  const lastIndex = content.lastIndexOf(args.targetContent);
  if (firstIndex !== lastIndex) {
    throw new Error(
      'Multiple occurrences of target content found. Please provide a more unique target block (include surrounding lines).',
    );
  }

  const newContent =
    content.substring(0, firstIndex) +
    args.replacementContent +
    content.substring(firstIndex + args.targetContent.length);
  // Track 3.3/3.4 — checkpoint + ghi nguyên tử.
  const checkpointer2 = new FileEditCheckpointer(`auto-${Date.now().toString(36)}`);
  checkpointer2.captureBefore(fullPath);
  atomicWriteFileSync(fullPath, newContent);

  const diagnosticsNote2 = await diagnosticsAfterWrite(relPath);
  return `Successfully replaced content in ${relPath}${diagnosticsNote2 ? ` — ${diagnosticsNote2}` : ''}`;
}

/**
 * 5. grep_search tool implementation
 */
export async function grepSearch(args: { query: string }): Promise<string> {
  const sandbox = ensureInSandbox('.');

  interface Match {
    file: string;
    line: number;
    content: string;
  }

  const matches: Match[] = [];

  function search(currentDir: string) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'dist' ||
        entry.name === '.turbo' ||
        entry.name === 'build' ||
        entry.name === '.cxx'
      ) {
        continue;
      }

      if (entry.isDirectory()) {
        search(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        // Search text-like files only
        if (
          [
            '.ts',
            '.tsx',
            '.js',
            '.jsx',
            '.json',
            '.html',
            '.css',
            '.md',
            '.txt',
            '.yaml',
            '.yml',
            '.toml',
            '.mjs',
            '.cjs',
          ].includes(ext)
        ) {
          const content = fs.readFileSync(fullPath, 'utf8');
          if (content.includes(args.query)) {
            const lines = content.split(/\r?\n/);
            lines.forEach((lineContent, index) => {
              if (lineContent.includes(args.query)) {
                matches.push({
                  file: path.relative(sandbox, fullPath),
                  line: index + 1,
                  content: lineContent.trim(),
                });
              }
            });
          }
        }
      }
    }
  }

  search(sandbox);
  return JSON.stringify(matches.slice(0, 50), null, 2); // Cap matches at 50 to prevent context bloating
}

// T2-H6: hard cap on bytes accumulated per command-output stream (the PTY
// merged stream, and spawn stdout/stderr each). Basis: READ_FILE_MAX_BYTES
// above (5 MiB) is this file's existing per-payload ceiling, and command
// output lands in the same model context — so the same bound applies.
// Past the cap we keep the FIRST bytes, stop accumulating, but keep
// draining the stream so the child never blocks on a full pipe; the
// truncation marker mirrors LIST_DIR_MAX_ENTRIES' "[Truncated at …]" suffix.
const COMMAND_OUTPUT_MAX_BYTES = 5 * 1024 * 1024;
const COMMAND_OUTPUT_TRUNCATION_MARKER =
  `\n[Output truncated at ${COMMAND_OUTPUT_MAX_BYTES} bytes — remaining output was drained and discarded.]`;

interface CappedOutputAccumulator {
  text: string;
  bytes: number;
  truncated: boolean;
}

function createCappedOutputAccumulator(): CappedOutputAccumulator {
  return { text: '', bytes: 0, truncated: false };
}

/**
 * Append `chunk` while under the cap; past it, drop the data but still
 * consume the chunk (callers always invoke this per chunk, so the stream
 * keeps draining). Byte-exact below the cap; a multi-byte char split at
 * the boundary renders as U+FFFD, acceptable in a truncated tail.
 */
function appendCappedOutput(acc: CappedOutputAccumulator, chunk: string): void {
  if (acc.bytes >= COMMAND_OUTPUT_MAX_BYTES) {
    if (chunk.length > 0) acc.truncated = true;
    return;
  }
  const room = COMMAND_OUTPUT_MAX_BYTES - acc.bytes;
  const bytes = Buffer.from(chunk, 'utf8');
  if (bytes.length <= room) {
    acc.text += chunk;
    acc.bytes += bytes.length;
  } else {
    acc.text += bytes.subarray(0, room).toString('utf8');
    acc.bytes = COMMAND_OUTPUT_MAX_BYTES;
    acc.truncated = true;
  }
}

function cappedOutputSuffix(acc: CappedOutputAccumulator): string {
  return acc.truncated ? COMMAND_OUTPUT_TRUNCATION_MARKER : '';
}

/**
 * 6a. run_command stream mode via the ghita-pty native addon (Track R1 P3)
 *
 * Opt-in only: enabled when GHITA_AGENT_PTY_STREAM=1 (or 'true') in the
 * sidecar environment. When enabled AND the ghita-pty addon is built, the
 * command runs through a real PTY (ConPTY on Windows) — merged stdout/stderr,
 * correct ANSI/TUI behaviour, console-aware tree kill on timeout. Output still
 * aggregates into the tool's string result; chunks additionally flow to
 * `globalThis.commandStreamHandler` when the sidecar installs one. Without the
 * addon (or when disabled) runCommand keeps the buffered shell spawn below.
 */

function isPtyStreamModeEnabled(): boolean {
  const flag = process.env['GHITA_AGENT_PTY_STREAM'];
  return flag === '1' || flag === 'true';
}

async function runViaPty(command: string, cwd: string, timeout: number): Promise<string | null> {
  let loaded;
  try {
    loaded = tryLoadPtyNative();
  } catch {
    return null;
  }
  if (!loaded.native || !loaded.impl) {
    return null; // addon not built → caller keeps the buffered fallback
  }
  const impl = loaded.impl;
  const id = `run_command_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const isWin = process.platform === 'win32';

  return new Promise<string | null>((resolve) => {
    const outputAcc = createCappedOutputAccumulator();
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    // v0.0.2-alpha integration: kill/grace timers sống trong một mảng khai báo
    // TRƯỚC finish — addons thật (như fake của R1 test) có thể gọi onExit ĐỒNG
    // BỘ ngay trong ptySpawn, tức là trước khi const graceTimer (cửa sổ grace
    // cuối hàm) được khởi tạo; một closure finish đọc const đó sẽ dính TDZ
    // ReferenceError và làm runViaPty rơi nhầm về buffered fallback.
    const timers: NodeJS.Timeout[] = [];

    const finish = () => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      globalThis.ghitaActivePtyKills?.delete(id);
      let result = '';
      if (outputAcc.text) result += `${outputAcc.text}${cappedOutputSuffix(outputAcc)}\n`;
      if (timedOut) {
        result += `ERROR: Command timed out after ${timeout}ms`;
      } else if (exitCode !== 0) {
        result += `ERROR: Command failed with code ${exitCode}`;
      }
      resolve(result || 'Command executed successfully with empty output.');
    };

    // Registry parity with __activeChildProcs: lets an aborted agent run kill
    // the PTY child tree.
    globalThis.ghitaActivePtyKills = globalThis.ghitaActivePtyKills || new Map();
    globalThis.ghitaActivePtyKills.set(id, () => {
      try {
        impl.ptyKill(id);
      } catch {
        /* ignore if already exited */
      }
    });

    timers.push(
      setTimeout(() => {
        timedOut = true;
        try {
          impl.ptyKill(id);
        } catch {
          /* ignore if already exited */
        }
      }, timeout),
    );

    try {
      impl.ptySpawn(
        id,
        isWin ? 'cmd.exe' : '/bin/sh',
        isWin ? ['/d', '/s', '/c', command] : ['-c', command],
        cwd,
        120,
        40,
        (_pid, chunk) => {
          // Accumulation is capped (T2-H6); the listener still receives every
          // chunk, and onData keeps firing so the PTY stream always drains.
          appendCappedOutput(outputAcc, chunk);
          const handler = globalThis.commandStreamHandler;
          if (typeof handler === 'function') {
            try {
              handler(id, chunk);
            } catch {
              /* listener errors must not break the run */
            }
          }
        },
        (_pid, code, _signal) => {
          exitCode = code;
          finish();
        },
      );
    } catch {
      // Spawn failure (broken/unavailable addon) → buffered fallback handles it.
      for (const timer of timers) clearTimeout(timer);
      globalThis.ghitaActivePtyKills?.delete(id);
      resolve(null);
      return;
    }

    // Last-resort guard: the tree kill must make onExit fire promptly; settle
    // regardless after a short grace window so the tool never hangs. The
    // grace used to be 10s, which made EVERY timeout (and every addon that
    // failed to fire onExit after a kill) take timeout+10s wall-clock; the
    // kill path is now verified to emit onExit (pty crate regression
    // tests), so 2s is ample headroom over the reader's EOF→on_exit path.
    timers.push(setTimeout(() => finish(), timeout + 2_000));
  });
}

/**
 * Split a command string into argv honoring single/double quotes, ported from
 * `splitCommandArgv` in packages/skills/src/node.ts (đợt vá 3) — kept local
 * because that helper is private to the skills package. Returns null when
 * quoting is unbalanced or the string is empty.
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
 * (pipe/redirect/chain/substitution) and stay on the shell spawn below.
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

/**
 * 6. run_command tool implementation
 */
export async function runCommand(args: { command: string; timeoutMs?: number }): Promise<string> {
  const sandbox = ensureInSandbox('.');
  const command = args.command?.trim();
  if (!command || command.length > 16_384 || command.includes('\0')) {
    throw new Error('Command must contain between 1 and 16,384 non-NUL characters.');
  }
  const requestedTimeout = Number(args.timeoutMs ?? 30_000);
  const timeout = Number.isFinite(requestedTimeout)
    ? Math.max(1_000, Math.min(300_000, Math.trunc(requestedTimeout)))
    : 30_000;

  // Security checks on commands
  const blockedTokens = ['rm -rf /', 'mkfs', 'dd if', 'shutdown', 'reboot', 'killall', 'format '];
  if (blockedTokens.some((token) => command.includes(token))) {
    throw new Error(
      `Security Exception: Command "${command}" contains unsafe operations and was blocked.`,
    );
  }

  // Check for command approval hook
  // In custom mode: always ask. In auto mode: only ask for dangerous commands.
  if (globalThis.approveCommandHandler) {
    const needsApproval =
      globalThis.agentPermissionMode === 'custom' || isDangerousCommand(command);
    if (needsApproval) {
      const approved = await globalThis.approveCommandHandler(command);
      if (!approved) {
        throw new Error(`Permission Denied: User rejected the execution of command "${command}".`);
      }
    }
  }

  // Track R1 P3: stream mode is opt-in via GHITA_AGENT_PTY_STREAM — run the
  // command through a real PTY when the native addon is available. The
  // buffered shell spawn below stays the default fallback, and the approval
  // flow above applies to both paths unchanged.
  if (isPtyStreamModeEnabled()) {
    const viaPty = await runViaPty(command, sandbox, timeout);
    if (viaPty !== null) {
      return viaPty;
    }
  }

  // Dispatch (đợt vá 5), ported from packages/skills/src/node.ts (đợt vá 3):
  // on win32 the legacy ComSpec `/d /s /c <command>` spawn is broken by
  // libuv's argv quoting whenever the command contains a double quote — the
  // whole string gets wrapped into one quoted argv for cmd.exe, which then
  // silently exits 0 without running anything (probe-verified on Node 24;
  // `spawn(command, {shell:true})` and `['/c', command]` misbehave the same
  // way, while `['/d','/s','/c', command]` is verified to run quote-free
  // commands, and a plain argv spawn `spawn('node', ['-e', script])` is
  // verified to run verbatim, `;` inside string literals included).
  //
  // So: when the command needs no shell (no operator outside quotes and the
  // string splits cleanly honoring quotes), spawn it as plain argv — program
  // is argv[0], the rest are args, cwd stays the sandbox. When it genuinely
  // needs a shell (pipe/redirect/&&/||/substitution, or unbalanced quotes),
  // keep the complete string in one audited shell invocation — tokenizing
  // and spawning only the first executable would silently skip the remainder
  // of compound commands. The shell branch keeps the verified
  // `['/d','/s','/c', command]` form on win32 (correct for the quote-free
  // commands that reach it) and `/bin/sh -c` on POSIX.
  //
  // Edge cases, decided deliberately:
  // - `$VAR` / `%VAR%` inside double quotes: a real shell would expand them;
  //   the argv path passes them literally. `$(...)`/backtick substitution
  //   inside quotes still routes to the shell via hasUnquotedShellOperator,
  //   but plain variable expansion does not — commands relying on it are a
  //   known argv-path limitation (accepted: correctness of running at all
  //   beats silent no-op; POSIX callers may still use the shell via an
  //   explicit `sh -c '...'`).
  // - `;` inside single quotes: hasUnquotedShellOperator ignores it and
  //   splitCommandArgv keeps it inside the token, so e.g.
  //   `node -e '...;...'` runs as ONE program with the `;` intact in the
  //   script argument — exactly what a shell would do, without cmd.exe
  //   ever seeing it. A bare `;` outside quotes routes to the shell branch
  //   (POSIX runs the chain; cmd.exe treats `;` as an argument char, the
  //   same legacy behaviour as before this patch).
  // - Unbalanced quotes: splitCommandArgv returns null → shell branch,
  //   unchanged from before (the shell reports the syntax error itself).
  // - win32 quote-free commands (incl. cmd.exe builtins like `echo`/`dir`,
  //   which have no executable for an argv spawn to run) keep the shell
  //   path: `['/d','/s','/c', command]` runs them correctly and libuv
  //   quoting never comes into play without a `"` in the string. Routing
  //   them to argv would turn working `echo ...` into ENOENT — a
  //   regression locked by workspace-tools.pty-stream.test.ts buffered
  //   cases. The argv branch exists for exactly the broken case: a `"`
  //   somewhere in the command. A quoted builtin like `echo "hi"` still
  //   has no executable to spawn, so it fails loudly (ENOENT through the
  //   'error' handler below) instead of the old silent empty exit 0 —
  //   loud failure beats false success. POSIX is unaffected either way:
  //   /bin/echo etc. resolve as argv[0].)
  // - timeout / killSignal / hardKillTimer below are untouched: the argv
  //   child gets the same options object as the shell child did.
  const argv = splitCommandArgv(command);
  const argvProgram = argv?.[0];
  const useArgvSpawn =
    argv !== null &&
    argvProgram !== undefined &&
    !hasUnquotedShellOperator(command) &&
    // win32: only the quote-bearing form is broken on the shell path (and
    // only it needs argv); quote-free commands run fine under cmd.exe,
    // builtins included — keep them there.
    (process.platform !== 'win32' || command.includes('"') || command.includes("'"));
  const spawnCmd = useArgvSpawn
    ? argvProgram
    : process.platform === 'win32'
      ? process.env['ComSpec'] || 'cmd.exe'
      : '/bin/sh';
  const spawnArgs = useArgvSpawn
    ? argv.slice(1)
    : process.platform === 'win32'
      ? ['/d', '/s', '/c', command]
      : ['-c', command];

  return new Promise((resolve) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: sandbox,
      timeout,
      // On Windows, SIGTERM is not meaningful - use default kill signal
      killSignal: process.platform === 'win32' ? undefined : 'SIGTERM',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, // Prevent console window flash on Windows
    });
    // Hard-kill fallback if the process ignores termination signal
    const hardKillTimer = setTimeout(() => {
      try {
        // On Windows, use taskkill /F /T to kill process tree
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        /* ignore if already exited */
      }
    }, timeout + 5000);
    // Register the child in a global registry so the sidecar can kill
    // orphaned child processes if the agent run is aborted (timeout,
    // user cancel, etc.).
    const registry = (globalThis as { __activeChildProcs?: Set<NodeJS.EventEmitter> })
      .__activeChildProcs;
    const emitter = child as unknown as NodeJS.EventEmitter;
    if (registry) registry.add(emitter);
    const stdoutAcc = createCappedOutputAccumulator();
    const stderrAcc = createCappedOutputAccumulator();
    // Handlers stay attached for the child's whole life even past the cap:
    // appendCappedOutput drops the bytes, the pipe keeps draining (T2-H6).
    (child.stdout as unknown as NodeJS.ReadableStream)?.on('data', (d: Buffer) => {
      appendCappedOutput(stdoutAcc, d.toString());
    });
    (child.stderr as unknown as NodeJS.ReadableStream)?.on('data', (d: Buffer) => {
      appendCappedOutput(stderrAcc, d.toString());
    });
    const renderOutput = (): string => {
      let output = '';
      if (stdoutAcc.text) output += `STDOUT:\n${stdoutAcc.text}${cappedOutputSuffix(stdoutAcc)}\n`;
      if (stderrAcc.text) output += `STDERR:\n${stderrAcc.text}${cappedOutputSuffix(stderrAcc)}\n`;
      return output;
    };
    emitter.on('error', (error: Error) => {
      clearTimeout(hardKillTimer);
      if (registry) registry.delete(emitter);
      return resolve(`${renderOutput()}ERROR: Command failed: ${error.message}`);
    });
    emitter.on('close', (code: number | null) => {
      clearTimeout(hardKillTimer);
      if (registry) registry.delete(emitter);
      const output = renderOutput();
      if (code !== 0) {
        return resolve(`${output}ERROR: Command failed with code ${code}`);
      }
      resolve(output || 'Command executed successfully with empty output.');
    });
  });
}
