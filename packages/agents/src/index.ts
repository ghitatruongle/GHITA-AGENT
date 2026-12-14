//
// The Agents package provides the orchestration layer for AI agent lifecycle
// management, multi-agent collaboration, and task execution pipelines.
//
// Key capabilities:
//
// - **ReAct Agent**: Reasoning + Acting agent with tool-use loops, structured
//   output schemas, and configurable max iterations.
// - **Flow Orchestration**: DAG-based workflow execution with typed step results,
//   conditional branching, and parallel/sequential processing modes.
// - **Task Delegation**: Pipeline for breaking complex tasks into subtasks
//   and delegating them to specialized agents.
// - **Multi-Agent Groups**: Create agent teams with shared memory, role-based
//   task assignment, and collaborative problem solving.
// - **Middleware Pipeline**: Pre/post model-call hooks for guardrails, logging,
//   cost tracking, and human-in-the-loop approval.
// - **Debate Engine**: Multi-perspective reasoning with Innovator, Devil's
//   Advocate, and Editor-in-Chief roles for robust decision making.
// - **Runnable Pipeline**: Composable data transformation pipeline with
//   streaming support, inspired by LangChain's LCEL.
// - **Storage Backends**: Pluggable persistence (in-memory, filesystem,
//   encoder-backed) for agent state and conversation history.
// - **Hub Integration**: Pull/push prompt templates from a shared hub
//   for team-wide reuse and versioning.
//
// @packageDocumentation
// @module @ghita/agents


/**
 * Message models and parser helpers for agent-to-LLM communications.
 */
export {
  HumanMessage,
  AIMessage,
  SystemMessage,
  ToolMessage,
  FunctionMessage,
  messageFromData,
} from './messages/message.js';
/** Types representing chat messages, roles, and media content blocks. */
export type {
  MessageRole,
  ContentType,
  ContentPart,
  ToolCall,
  MessageMetadata,
  BaseMessageData,
  HumanMessageData,
  AIMessageData,
  SystemMessageData,
  ToolMessageData,
  FunctionMessageData,
  MessageData,
} from './messages/types.js';
/** Abstract base class defining structural properties of a conversation message. */
export { BaseMessage } from './messages/message.js';

/** ReAct (Reasoning + Acting) Agent runtime orchestrating tool iteration execution. */
export {
  ReActAgent,
  ReActIterationLimitError,
  ReActResumeConfirmationRequiredError,
  createReActAgent,
} from './react/agent.js';
/** Options configuring ReAct runs, tool schemas, and callback hooks. */
export type {
  ReActAgentConfig,
  ReActTool,
  AgentAction,
  AgentFinish,
  AgentStep,
  CreateReActAgentInput,
  ReActAgentRunResult,
  ReActAgentCallbacks,
  ReActCheckpoint,
  ReActCheckpointStatus,
  ReActCheckpointWriter,
  StructuredOutputSchema,
  PolicyGuard,
  ToolPolicyRequest,
  ToolPolicyDecision,
} from './react/types.js';

/** Pipeline executing interceptors sequentially before and after agent model actions. */
export { MiddlewarePipeline } from './middleware/pipeline.js';

export {
  lastNObservations,
  tagToolCalls,
  cacheControl,
  truncateByTokens,
  applyHistoryProcessors,
} from './middleware/history-processors.js';
export type { HistoryProcessor, ProcessorContext } from './middleware/history-processors.js';
export { createHistoryProcessorMiddleware } from './middleware/history-processor-middleware.js';
/** Types representing agent execution middleware, metrics, and approval states. */
export type {
  AgentMiddleware,
  MiddlewareContext,
  PreModelResult,
  PostModelResult,
  AgentStepContext,
  AgentStepResult,
  HumanApprovalRequest,
  HumanApprovalResponse,
  MiddlewarePipelineConfig,
  MiddlewareMetric,
  MiddlewareStats,
} from './middleware/types.js';

/** Flow engine organizing complex workflows into structured DAG step chains. */
export { Flow, createStep } from './flow/flow.js';
/** Configurations controlling flow runs, contexts, and steps. */
export type {
  FlowStep,
  FlowStepResult,
  FlowContext,
  FlowConfig,
  FlowRunResult,
  FlowProcessMode,
} from './flow/types.js';

/** Pipeline decomposing single tasks into smaller subtasks for team agents. */
export { TaskDelegationPipeline } from './orchestrator/pipeline.js';
/** Configs defining task decomposition plans and results. */
export type { DelegatedTask, PipelineConfig, PipelineResult } from './orchestrator/pipeline.js';

/** Adapters translating external agent definitions (LangGraph, OpenAI) to local agents. */
export { LangGraphAdapter } from './adapters/langgraph.js';
/** OpenAI-specific agent runner conversion middleware. */
export { OpenAIAgentsAdapter } from './adapters/openai-agents.js';
/** Types representing adapter interfaces and source engine configurations. */
export type {
  AgentAdapter,
  AdapterConvertedConfig,
  AdapterRunResult,
  LangGraphAgentConfig,
  LangGraphTool,
  LangGraphNode,
  LangGraphEdge,
  OpenAIAgentConfig,
  OpenAIAgentTool,
  OpenAIAgentResult,
} from './adapters/types.js';

/** Runnable transformer pipeline simplifying async data streams, inspired by LCEL. */
export { Runnable, LambdaRunnable, runnable, sequence, parallel } from './pipeline/runnable.js';
/** Configurations controlling pipeline transforms and streaming blocks. */
export type {
  RunnableConfig,
  StreamChunk,
  RunnableInput,
  TransformFn,
  StreamTransformFn,
} from './pipeline/types.js';

/** Pluggable storage mechanisms for maintaining agent state histories. */
export { InMemoryStorage } from './storage/memory.js';
/** Filesystem directory persistence engine for agent histories. */
export { FileSystemStorage } from './storage/filesystem.js';
/** Encoder-backed database translating state structures into binary streams. */
export { EncoderBackedStorage, JSONEncoder } from './storage/encoder.js';
/** Types defining storage backends and custom data serialization encoders. */
export type {
  StorageBackend,
  SerializedEntry,
  StorageOptions,
  EncoderFn,
  DecoderFn,
} from './storage/types.js';
export type { FileSystemStorageOptions } from './storage/filesystem.js';

/** Client communicating with a remote agent hub workspace. */
export { HubClient } from './hub/hub.js';
/** Configurations controlling prompt template indexing and search queries. */
export type {
  HubPrompt,
  HubConfig,
  HubSearchQuery,
  HubPushInput,
  HubCacheEntry,
} from './hub/types.js';

// --- Original exports below ---
// AgentManager/AgentGroupManager canonical implementation lives in
// runtime.ts (entry '@ghita/agents/runtime'); re-exported here (GĐ3-B gom
// trùng lặp runtime.ts vs index.ts) to keep the public API unchanged.

export const AGENTS_VERSION = '0.0.2-beta';

export {
  AgentManager,
  AgentGroupManager,
  createDefaultAgentManager,
  createDefaultAgentGroupManager,
} from './runtime.js';
export type {
  AgentMemoryLike,
  AgentRuntime,
  AgentRuntimeContext,
  AgentStatus,
  CreateAgentInput,
  CreateGroupInput,
  ManagedAgent,
  SkillRegistry,
} from './runtime.js';

export { SubagentSpawner } from './subagent/spawner.js';
export { AgentChannel } from './subagent/channel.js';
export { StateSyncManager } from './subagent/sync.js';
export type {
  SubagentSpawnInput,
  SubagentSpawnResult,
  SubagentState,
  SpawnerConfig,
  ChannelMessage,
  ChannelSubscription,
  StateSnapshot,
  StateDiff,
  SyncConfig,
} from './subagent/types.js';
export { CronScheduler } from './scheduler/cron.js';
export type { ScheduledTaskConfig, ScheduledTask } from './scheduler/types.js';

export { DebateEngine } from './orchestrator/debateEngine.js';
export type {
  DebateResult,
  DebateCallbacks,
  DebateEngineOptions,
} from './orchestrator/debateEngine.js';

export { GhitAgentClient } from './sdk/client.js';
export type { AgentSDKConfig, SendMessageOptions, AgentMessage } from './sdk/types.js';

export { AgentProtocolServer } from './protocol/ap.js';
export type { APTask, APStep, APArtifact } from './protocol/ap.js';
export { AgentRouter } from './router/router.js';
export type { ComplexityLevel, RouteResolution } from './router/router.js';

export { WorkflowAgent } from './workflow/engine.js';
export type { WorkflowStep, WorkflowCallbacks } from './workflow/engine.js';

export {
  ASTLockEngine,
  ASTLockMiddleware,
  buildHierarchy,
  computeSemanticHash,
  loadASTLockConfig,
} from './checker/astLock.js';
export type { HierarchicalSymbol, ASTLockConfig } from './checker/astLock.js';

export { GitSafePointManager, GitSafePointMiddleware } from './git/workflow.js';

export { MarkdownRulesChecker, MarkdownChecksMiddleware } from './checker/markdownRules.js';
export type { MarkdownRule, CheckIssue } from './checker/markdownRules.js';

// --- Instinct System (ECC & Superpowers Inspired) ---
export {
  InstinctEngine,
  BUILTIN_INSTINCTS,
  type InstinctRule,
  type InstinctContext,
} from './instincts/instinct-engine.js';

// --- Super-Agent Modules (v0.2.5) ---
export {
  AutoRepairGate,
  type TestRunResult,
  type RepairAttempt,
  type AutoRepairOptions,
} from './checker/autoRepairGate.js';
export { SwarmSpawner, type SwarmTask, type SwarmTaskResult } from './subagent/swarmSpawner.js';
export { DAGDecomposer, type DAGTaskNode } from './autogpt/dag-decomposer.js';

// 0.0.1-beta (H2): engine Crew + block-graph vào public API để sidecar wire
// socket -> engine (crew_run / workflow_run). Xem docs/plans/2026-11-05-hotfix-0.0.1-beta.md.
export { Crew, CrewTaskTimeoutError, isTransientLlmError } from './crew/crew.js';
export { createReActCrewTaskExecutor, extractCrewUsageSample } from './crew/executor.js';
export { CrewPlanner, llmCallToPlanner } from './crew/planner.js';
export { createAgentMemoryBridge } from './crew/memory.js';
export { createDefaultBlockRegistry } from './blocks/builtins.js';
export { BlockRegistry } from './blocks/registry.js';
export {
  createRunInSandbox,
  SandboxRunError,
  type RunInSandboxOptions,
} from './blocks/sandbox-hook.js';
export { GraphExecutor } from './autogpt/executor.js';
export { GraphLibraryStore } from './autogpt/store.js';
export { validateGraph, INPUT_BLOCK_NAME, OUTPUT_BLOCK_NAME } from './autogpt/graph.js';
export {
  RunEventLog,
  GapTolerantSeqCursor,
  StreamingDeltaBatcher,
  ReconnectPolicy,
  ConfirmationGate,
  DoomLoopGate,
  RunStopController,
} from './runtime/index.js';
export {
  CrewAIOrchestrator,
  type CrewMember,
  type CrewTaskSpec,
} from './crew/crewai-orchestrator.js';

// v0.4.9 A3: Agent Work Loop harness (evidence-bounded evaluation)
export {
  WorkLoopEvaluator,
  checkToDimension,
  applyRepairProgress,
  renderSessionReport,
} from './harness/index.js';
export type {
  WorkLoopDimension,
  WorkLoopCheckId,
  EvidenceState,
  CheckResult,
  WorkLoopFinding,
  TaskEpisode,
  DimensionScore,
  WorkLoopReview,
} from './harness/index.js';

export * from './track5/index.js';

export * from './hooks/index.js';

export * from './headless/index.js';

export * from './mailbox/index.js';

export {
  createSummarizationMiddleware,
  createContextEditingMiddleware,
  createToolErrorRecoveryMiddleware,
  createPiiRedactionMiddleware,
} from './middleware/context-middleware.js';

export * from './interjection/index.js';

export * from './routing/index.js';

export {
  AdvancedWorkflowEngine,
  type AdvancedWorkflowStep,
  type AdvancedWorkflowCallbacks,
  type AdvancedWorkflowOptions,
  type WorkflowRunResult,
  type StepStatus,
  type RetryPolicy,
  type StepContext,
} from './workflow/workflow-advanced.js';
export { runWithRetry, createHeuristicReviewer, createLlmReviewer } from './retry-agent.js';
export type { ReviewerVerdict, ReviewerFn, RetryAgentConfig } from './retry-agent.js';

export { createInitialState, agentRunReducer, replayEvents } from './reducer.js';
export type { AgentRunEvent, AgentRunState } from './reducer.js';
