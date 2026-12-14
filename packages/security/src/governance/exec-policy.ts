// Parse a shell command the agent is about to run and evaluate it against a
// policy rule set BEFORE spawning (pattern: codex-rs `execpolicy` — the
// command is inspected, never trusted). Compound commands (&&, ||, ;, |) are
// split and every segment must pass. `deny` wins over `ask`, `ask` over the
// default allow — matching the deny-default governance posture.

/** Segment of a (possibly compound) shell command after splitting. */
export interface CommandSegment {
  /** Raw segment text (trimmed). */
  raw: string;
  /** Whitespace/quote-aware tokens. */
  tokens: string[];
  /** First token normalised to a bare binary name (basename, no extension). */
  binary: string;
}

export type ExecPolicyEffect = 'allow' | 'deny' | 'ask';

export interface ExecPolicyRule {
  id: string;
  effect: ExecPolicyEffect;
  /** Binary the rule applies to (e.g. 'git', 'rm', 'curl', 'format'). */
  binary: string;
  /**
   * Subcommand sequence that must appear right after the binary
   * (e.g. ['push'] for `git push …`). Empty = any usage of the binary.
   */
  subcommands?: string[];
  /** When set, the rule only fires if some argument matches this pattern. */
  argPattern?: RegExp;
  /** Deny/ask message shown to the model/user. */
  reason: string;
}

export interface ExecPolicyVerdict {
  decision: ExecPolicyEffect;
  matchedRule: ExecPolicyRule | null;
  /** Segment that triggered the verdict (null when allowed by default). */
  segment: CommandSegment | null;
  reason?: string;
}

/**
 * Sensible deny-default set. Focused on unambiguous destructive flags —
 * broader capability control stays with PolicyEngine rules/hooks.
 */
export const DEFAULT_EXEC_RULES: ExecPolicyRule[] = [
  {
    id: 'git-force-push',
    effect: 'deny',
    binary: 'git',
    subcommands: ['push'],
    argPattern: /(^|\s)(--force(=\S+)?|-f)(\s|$)/,
    reason:
      'git push --force can destroy remote history; push without force or use --force-with-lease behind explicit approval.',
  },
  {
    id: 'git-force-with-lease',
    effect: 'ask',
    binary: 'git',
    subcommands: ['push'],
    argPattern: /(^|\s)--force-with-lease(=\S+)?(\s|$)/,
    reason: 'git push --force-with-lease rewrites remote history; requires explicit user approval.',
  },
  {
    id: 'rm-root-recursive',
    effect: 'deny',
    binary: 'rm',
    // Both halves must be present, but not necessarily in one token: `-rf`,
    // `-r -f`, `--recursive --force` and `-R` (recursive alias) all match,
    // while `-r` or `-f` alone still does not. The two lookaheads each
    // require a recursive token and a force token somewhere in the args.
    argPattern:
      /^(?=.*(?:^|\s)(?:--recursive(?:=\S+)?|-(?![-])[a-zA-Z]*[rR][a-zA-Z]*)(?:\s|$))(?=.*(?:^|\s)(?:--force(?:=\S+)?|-(?![-])[a-zA-Z]*[fF][a-zA-Z]*)(?:\s|$)).*$/,
    reason: 'recursive forced rm is destructive; delete precise paths instead.',
  },
  {
    id: 'disk-wipe',
    effect: 'deny',
    binary: 'dd',
    argPattern: /of=\/dev\/(disk|sd|nvme|hd)/,
    reason: 'dd writing to raw block devices can destroy disks.',
  },
  {
    id: 'mkfs',
    effect: 'deny',
    binary: 'mkfs',
    reason: 'filesystem creation formats a target device.',
  },
  {
    id: 'shutdown',
    effect: 'deny',
    binary: 'shutdown',
    reason: 'host shutdown is outside the agent sandbox.',
  },
  {
    id: 'reboot',
    effect: 'deny',
    binary: 'reboot',
    reason: 'host reboot is outside the agent sandbox.',
  },
  {
    id: 'win-format',
    effect: 'deny',
    binary: 'format',
    reason: 'disk format command is destructive.',
  },
  {
    id: 'win-diskpart',
    effect: 'deny',
    binary: 'diskpart',
    reason: 'diskpart partition editing is outside agent permissions.',
  },
  {
    id: 'win-bcdedit',
    effect: 'deny',
    binary: 'bcdedit',
    reason: 'boot configuration editing is blocked.',
  },
  {
    id: 'win-vssadmin',
    effect: 'deny',
    binary: 'vssadmin',
    argPattern: /delete\s+shadows/i,
    reason: 'shadow copy deletion is blocked.',
  },
  {
    id: 'win-wevtutil',
    effect: 'deny',
    binary: 'wevtutil',
    argPattern: /\bcl\b/i,
    reason: 'event log clearing is blocked.',
  },
];

/** Split a command line on shell separators (&&, ||, ;, |) outside quotes. */
export function splitCompound(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Tokenise a single command segment respecting single/double quotes. */
export function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) {
        quote = undefined;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function binaryName(token: string): string {
  const normalised = token.replaceAll('\\', '/');
  const base = normalised.split('/').pop() ?? token;
  // Windows: strip extension so C:\Program Files\Git\bin\git.exe → git
  const withoutExt = base.replace(/\.(exe|cmd|bat|com)$/i, '');
  return withoutExt.toLowerCase();
}

/**
 * Env-assignment prefix (`FOO=bar cmd …`, `FOO="a b" cmd …`): after quote-aware
 * tokenisation a quoted value is already one token, so this matches the
 * token text. Only shell-legal names count. Known limit (static parse):
 * `FOO=$x rm …` is still skipped — `$x`'s value is unknowable here, but the
 * token after the prefix is the real binary either way. A segment of ONLY
 * assignments (`FOO=bar`) is a no-op in shell, so no binary remains.
 */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function skipEnvAssignments(tokens: string[]): number {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index] ?? '')) index += 1;
  return index;
}

/** Parse one segment into tokens + normalised binary. */
export function parseSegment(raw: string): CommandSegment {
  const tokens = tokenize(raw);
  const binaryToken = tokens[skipEnvAssignments(tokens)];
  return { raw, tokens, binary: binaryToken ? binaryName(binaryToken) : '' };
}

const EFFECT_PRECEDENCE: Record<ExecPolicyEffect, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * Where the subcommand sequence starts in a segment's args. For `git`, global
 * options precede the subcommand and must be skipped or the subcommand
 * comparison misses (`git -c core.pager=… push --force` previously evaded
 * the force-push rule, whose subcommands were compared against
 * `-c, core.pager=…`). Skipped forms: separated `-c <kv>` / `-C <path>`
 * (consume the next token), attached `-c<kv>` / `-C<path>`, joined
 * `--git-dir=<x>` (and separated `--git-dir <x>`), and bare `--no-pager`.
 * Other binaries keep the historical args[0..] comparison untouched.
 */
function subcommandStart(segment: CommandSegment): number {
  if (segment.binary !== 'git') return 0;
  const args = segment.tokens.slice(skipEnvAssignments(segment.tokens) + 1);
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? '';
    // Value-taking globals in separated form consume the following token.
    if (
      (token === '-c' || token === '-C' || token === '--git-dir') &&
      index + 1 < args.length
    ) {
      index += 2;
      continue;
    }
    // Attached/joined value forms and bare boolean globals consume one token.
    if (
      (token.length > 2 && (token.startsWith('-c') || token.startsWith('-C'))) ||
      token.startsWith('--git-dir=') ||
      token === '--no-pager' ||
      token.startsWith('--no-pager=')
    ) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

/**
 * Command substitution present outside single quotes? `$(…)` and backticks
 * run a nested command the static parse cannot see, so the segment can never
 * be a plain allow. Arithmetic `$((…))` also matches `$(` here — deliberately
 * conservative (it can index arrays / expand `$VAR`); the cost is an `ask`
 * for a benign arithmetic expansion, never a missed nested command.
 */
function hasCommandSubstitution(raw: string): boolean {
  let inSingleQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'") {
      inSingleQuotes = !inSingleQuotes;
      continue;
    }
    if (inSingleQuotes) continue;
    if (ch === '`') return true;
    if (ch === '$' && raw[i + 1] === '(') return true;
  }
  return false;
}

function evaluateSegment(segment: CommandSegment, rules: ExecPolicyRule[]): ExecPolicyVerdict {
  const args = segment.tokens.slice(skipEnvAssignments(segment.tokens) + 1);
  const argsText = args.join(' ');
  // Substitution floor (see hasCommandSubstitution): EFFECT_PRECEDENCE
  // already enforces deny > ask > allow, so a deny rule on the outer binary
  // still wins, and this only raises a would-be allow to ask. (matchedRule
  // stays null: no single rule owns this verdict.)
  let verdict: ExecPolicyVerdict = hasCommandSubstitution(segment.raw)
    ? {
        decision: 'ask',
        matchedRule: null,
        segment,
        reason:
          'command substitution ($(…) or backticks) can run a nested command the static policy cannot inspect; explicit approval required.',
      }
    : { decision: 'allow', matchedRule: null, segment: null };
  for (const rule of rules) {
    // Binary family match: a rule for `mkfs` also covers `mkfs.ext4`,
    // `mkfs.vfat`, … (variant binaries share the same capability).
    const binaryMatch =
      segment.binary === rule.binary || segment.binary.startsWith(`${rule.binary}.`);
    if (!binaryMatch) continue;
    if (rule.subcommands && rule.subcommands.length > 0) {
      const start = subcommandStart(segment);
      const actualSub = args.slice(start, start + rule.subcommands.length);
      const subMatch =
        actualSub.length === rule.subcommands.length &&
        rule.subcommands.every((sub, index) => (actualSub[index] ?? '').toLowerCase() === sub);
      if (!subMatch) continue;
    }
    if (rule.argPattern && !rule.argPattern.test(argsText)) continue;
    if (EFFECT_PRECEDENCE[rule.effect] > EFFECT_PRECEDENCE[verdict.decision]) {
      verdict = { decision: rule.effect, matchedRule: rule, segment, reason: rule.reason };
    }
  }
  return verdict;
}

/**
 * Evaluate a full command line (all compound segments) against the rules.
 * The most severe verdict across segments wins.
 */
export function checkCommand(
  command: string,
  rules: ExecPolicyRule[] = DEFAULT_EXEC_RULES,
): ExecPolicyVerdict {
  const segments = splitCompound(command).map(parseSegment);
  let final: ExecPolicyVerdict = { decision: 'allow', matchedRule: null, segment: null };
  for (const verdict of segments.map((segment) => evaluateSegment(segment, rules))) {
    if (EFFECT_PRECEDENCE[verdict.decision] > EFFECT_PRECEDENCE[final.decision]) {
      final = verdict;
    }
  }
  return final;
}
