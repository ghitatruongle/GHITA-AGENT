// Shared helper functions for skill implementations.
// Extracted from index.ts for reuse across skill modules.

import { platform } from 'node:process';
import type { SkillResult } from '@ghita/shared';

/** Create a successful skill result. */
export function ok(output: string, data?: unknown): SkillResult {
  return { success: true, output, data: data !== undefined ? data : output };
}

/** Create a failed skill result. */
export function fail(error: string, data?: unknown): SkillResult {
  return { success: false, error, data };
}

/** Read a string value from a parameter map. */
export function readString(
  input: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = input?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** Read a numeric value from a parameter map. */
export function readNumber(
  input: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = input?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

/** Read a string array from a parameter map. */
export function readStringArray(
  input: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  const value = input?.[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length === value.length ? strings : undefined;
}

/** Read a boolean value from a parameter map. */
export function readBoolean(
  input: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = input?.[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return undefined;
}

/**
 * Escape one argument so it survives as exactly one argv element.
 *
 * The terminal adapter only accepts a command STRING (types.ts TerminalSkillAdapter),
 * so callers cannot avoid the shell here — the string is escaped instead.
 * node.ts splits the command back into argv before spawning (splitCommandArgv),
 * which keeps metacharacters inert; if the command ever reaches a real shell
 * (node.ts falls back to shell:true for commands with unquoted operators), the
 * quoting below remains valid POSIX sh / cmd.exe syntax.
 *
 * - POSIX: single quotes are fully literal; embedded single quotes use the
 *   standard close-escape-reopen idiom (`'\''`).
 * - win32 (cmd.exe): single quotes are NOT quoting there, so wrap in double
 *   quotes instead. cmd.exe expands `%VAR%` even inside double quotes and the
 *   `"..."` form is the argv quoting that spawn()'s Windows parsing honors.
 *   `%` cannot be escaped on cmd.exe, so it is rejected outright; `"` and
 *   newlines are likewise unrepresentable safely.
 */
export function escapeShellArg(arg: string): string {
  if (platform === 'win32') {
    if (/["\r\n]/.test(arg)) {
      throw new Error('escapeShellArg: win32 argument contains a character that cannot be quoted safely');
    }
    if (arg.includes('%')) {
      throw new Error('escapeShellArg: win32 argument contains %, which cmd.exe expands unescapably');
    }
    // Double every backslash: node.ts's argv splitter unescapes `\\` -> `\`
    // inside double quotes (a lone leading `\\` of a UNC path would collapse
    // otherwise), and CRT argv parsing collapses `\\` the same way. cmd.exe
    // itself does not process backslashes.
    return `"${arg.replace(/\\/g, '\\\\')}"`;
  }
  if (!arg) return "''";
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Escape a string for safe usage in PowerShell commands. */
export function escapePowerShellString(arg: string): string {
  if (!arg) return "''";
  return `'${arg.replace(/'/g, "''")}'`;
}

/** Return a skill result indicating a missing adapter. */
export function missingAdapter(name: string): SkillResult {
  return fail(`${name} adapter is not available in this runtime.`);
}
