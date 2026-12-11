// v0.4.9 A2: Agent Governance — Public API

export { PolicyEngine, PolicyViolationError } from './policy-engine.js';
export type { PolicyEngineOptions } from './policy-engine.js';
export { DEFAULT_POLICY_RULES } from './default-rules.js';
export {
  COMMAND_RISK_RULES,
  evaluateCommandRisk,
  checkCommandRisk,
  checkCommandsRisk,
} from './command-rules.js';
export type { CommandRiskLevel, CommandRiskResult } from './command-rules.js';
export { checkOwaspAgentic } from './owasp-agentic.js';
export type { OwaspCheckOptions } from './owasp-agentic.js';

export {
  checkCommand,
  splitCompound,
  tokenize,
  parseSegment,
  DEFAULT_EXEC_RULES,
} from './exec-policy.js';
export type {
  CommandSegment,
  ExecPolicyEffect,
  ExecPolicyRule,
  ExecPolicyVerdict,
} from './exec-policy.js';
export type {
  PolicyEffect,
  PolicyDecision,
  PolicyRequest,
  PolicyRule,
  PolicyResult,
  PolicyRiskLevel,
  OwaspAgenticRiskId,
  GovernanceFinding,
  AgentActionContext,
} from './types.js';
