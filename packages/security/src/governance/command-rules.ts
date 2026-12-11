// v0.4.9 B3: Unified command-risk rules for PolicyEngine
//
// Migrated verbatim from the ai-engine `SecurityChecker` command gate
// (`packages/ai-engine/src/hooks/security-checkers.ts`, B3 consolidation):
// same patterns, same rule ids, same explanations/suggestions, same risk
// levels. The only mechanical change is ordering — the old checker tested
// patterns in array order and returned the FIRST match, so each rule here
// gets a strictly decreasing priority (170, 169, …) and PolicyEngine's
// highest-priority-wins selection reproduces that first-match behaviour
// exactly. `warning` rules map to effect 'allow' (the old gate reported
// them without blocking); `high`/`critical` map to effect 'deny'. The
// rule set is evaluated with defaultDecision 'allow' so unmatched commands
// pass — command-risk classification, not tool authorization (that stays
// in `default-rules.ts`).

import { PolicyEngine } from './policy-engine.js';
import type { PolicyRequest, PolicyResult, PolicyRule } from './types.js';

export type CommandRiskLevel = 'safe' | 'low' | 'warning' | 'high' | 'critical';

export interface CommandRiskResult {
  riskLevel: CommandRiskLevel;
  explanation: string;
  /** True when the matched rule is high/critical — mirrors the old gate. */
  blocked: boolean;
  matchedRule?: string;
  suggestion?: string;
}

interface CommandThreatRule {
  pattern: RegExp;
  riskLevel: Exclude<CommandRiskLevel, 'safe'>;
  explanation: string;
  suggestion?: string;
}

// Threat patterns in the exact order the ai-engine checker evaluated them.
const COMMAND_THREAT_RULES: CommandThreatRule[] = [
  // ---- File system destruction ----
  {
    pattern: /\brm\s+-[rf]{1,2}\s+\/\b/i,
    riskLevel: 'critical',
    explanation: 'Detected recursive deletion of root filesystem (rm -rf /).',
    suggestion: 'Use targeted rm with explicit paths instead of root-level deletion.',
  },
  {
    pattern: /\brm\s+-[rf]{1,2}\s+(?:C:\\|D:\\|\*)\b/i,
    riskLevel: 'critical',
    explanation: 'Detected deletion of entire drive or wildcard filesystem wipe.',
  },
  {
    pattern: /\bformat\s+[a-zA-Z]:\s*\/?[Yy]?/i,
    riskLevel: 'critical',
    explanation: 'Detected disk format command that will destroy all data on the drive.',
  },
  {
    pattern: /\bdiskpart\b/i,
    riskLevel: 'high',
    explanation: 'Detected diskpart usage which can modify disk partitions.',
  },

  // ---- Remote code execution ----
  {
    pattern: /\bcurl\s+.*\|\s*(?:bash|sh|zsh|powershell)\b/i,
    riskLevel: 'high',
    explanation: 'Downloading and executing a script directly from the internet via curl | sh.',
    suggestion: 'Download the script first, inspect it, then execute locally.',
  },
  {
    pattern: /\bwget\s+.*\|\s*(?:bash|sh|zsh|powershell)\b/i,
    riskLevel: 'high',
    explanation: 'Downloading and executing a script directly from the internet via wget | sh.',
  },
  {
    pattern: /\bInvoke-WebRequest\b.*\|\s*Invoke-Expression\b/i,
    riskLevel: 'high',
    explanation: 'Detected PowerShell download cradle (IEX + Invoke-WebRequest).',
  },

  // ---- Fork bomb / resource exhaustion ----
  {
    pattern: /:\(\)\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    riskLevel: 'critical',
    explanation: 'Detected fork bomb pattern that will crash the system.',
  },

  // ---- Privilege escalation ----
  {
    pattern: /\bsudo\s+rm\b/i,
    riskLevel: 'high',
    explanation: 'Detected privileged file deletion with sudo.',
  },
  {
    pattern: /\bchmod\s+-[R\s]*777\s+\/\b/i,
    riskLevel: 'critical',
    explanation: 'Detected granting full read/write/execute permissions on root directory.',
  },
  {
    pattern: /\bchmod\s+.*\+s\b/i,
    riskLevel: 'high',
    explanation: 'Detected setting SUID/SGID bit which enables privilege escalation.',
  },

  // ---- Network exfiltration / reverse shell ----
  {
    pattern: /\bnc\s+-[elp]+\s+\d+/i,
    riskLevel: 'critical',
    explanation: 'Detected netcat listener — potential reverse shell setup.',
  },
  {
    pattern: /bash\s+-i\s*>\s*&\s*\/dev\/tcp\//i,
    riskLevel: 'critical',
    explanation: 'Detected bash reverse shell connecting to a remote host.',
  },
  {
    pattern: /\bpython3?\s+-c\s+['"].*socket.*connect/i,
    riskLevel: 'critical',
    explanation: 'Detected Python socket connection — potential reverse shell or exfiltration.',
  },

  // ---- Crypto mining ----
  {
    pattern: /\b(?:xmrig|nicehash|minerd|cpuminer|cgminer)\b/i,
    riskLevel: 'high',
    explanation: 'Detected known cryptocurrency mining software.',
  },

  // ---- Data encoding + network send (exfiltration) ----
  {
    pattern: /\bbase64\b.*\|\s*(?:curl|wget|nc)\b/i,
    riskLevel: 'high',
    explanation:
      'Detected base64 encoding piped to network transfer — potential data exfiltration.',
  },
  {
    pattern: /\bcurl\s+.*--data\s+@/i,
    riskLevel: 'warning',
    explanation: 'Detected curl posting file contents to a remote endpoint.',
  },
];

const COMMAND_THREAT_RULE_IDS = [
  'CMD-FS-001',
  'CMD-FS-002',
  'CMD-FS-003',
  'CMD-FS-004',
  'CMD-RCE-001',
  'CMD-RCE-002',
  'CMD-RCE-003',
  'CMD-DOS-001',
  'CMD-PRIV-001',
  'CMD-PRIV-002',
  'CMD-PRIV-003',
  'CMD-NET-001',
  'CMD-NET-002',
  'CMD-NET-003',
  'CMD-MINE-001',
  'CMD-EXFIL-001',
  'CMD-EXFIL-002',
] as const;

/**
 * Command-risk rules in PolicyEngine form. Priorities start at 170 and
 * decrease by 1 per rule so the highest-priority match is exactly the
 * first pattern the old ai-engine checker would have reported. `resource`
 * is matched against the trimmed command line; no tool/action constraint
 * is set so the rules apply to any execute-style request.
 */
export const COMMAND_RISK_RULES: PolicyRule[] = COMMAND_THREAT_RULES.map((threat, index) => {
  const ruleId = COMMAND_THREAT_RULE_IDS[index] ?? `CMD-UNKNOWN-${index}`;
  const rule: PolicyRule = {
    id: ruleId,
    effect: threat.riskLevel === 'warning' ? 'allow' : 'deny',
    resourcePattern: threat.pattern,
    priority: 170 - index,
    reason: threat.explanation,
    riskLevel: threat.riskLevel,
  };
  if (threat.suggestion !== undefined) rule.suggestion = threat.suggestion;
  return rule;
});

/** Shared engine: default-allow so unmatched commands are classified safe. */
const commandRiskEngine = new PolicyEngine({ rules: COMMAND_RISK_RULES, defaultDecision: 'allow' });

/** Raw PolicyEngine verdict for a command string (trimmed before matching). */
export function evaluateCommandRisk(command: string): PolicyResult {
  const request: PolicyRequest = { tool: 'terminal.run', action: 'execute', resource: command.trim() };
  return commandRiskEngine.evaluate(request);
}

/**
 * Classify a shell command against {@link COMMAND_RISK_RULES}. Behaviour is
 * identical to the pre-consolidation ai-engine `SecurityChecker.checkCommand`:
 * first matching pattern wins, high/critical block, warning only reports.
 */
export function checkCommandRisk(command: string): CommandRiskResult {
  const result = evaluateCommandRisk(command);
  const rule = result.matchedRule;
  if (!rule || result.riskLevel === undefined) {
    return {
      riskLevel: 'safe',
      explanation: 'Command passed all security checks.',
      blocked: false,
    };
  }
  const riskLevel = result.riskLevel;
  const analysis: CommandRiskResult = {
    riskLevel,
    explanation: result.reason,
    blocked: riskLevel === 'critical' || riskLevel === 'high',
    matchedRule: rule.id,
  };
  if (result.suggestion !== undefined) analysis.suggestion = result.suggestion;
  return analysis;
}

/** Classify several commands in one call (same order as the input). */
export function checkCommandsRisk(commands: string[]): CommandRiskResult[] {
  return commands.map((cmd) => checkCommandRisk(cmd));
}
