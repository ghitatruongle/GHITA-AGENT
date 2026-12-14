// Complexity-based model selection for optimal cost/quality tradeoff

import type { AIProviderType } from '@ghita/shared';
import { loadNative } from '@ghita/native-bridge';
import type { ChatMessage, ChatOptions } from '../types.js';
import { getModelPricing, type ModelPricing } from '../cost/tracker.js';

// Complexity Analysis

/** Complexity tier that maps to a model class */
export type ComplexityTier = 'trivial' | 'simple' | 'moderate' | 'complex' | 'expert';

/** Result of analyzing a request's complexity */
export interface ComplexityAnalysis {
  tier: ComplexityTier;
  score: number; // 0-1 normalized complexity score
  factors: ComplexityFactors;
  suggestedModelClass: ModelClass;
}

/** Breakdown of individual complexity signals */
export interface ComplexityFactors {
  promptLength: number; // total chars across all messages
  messageCount: number; // number of messages in conversation
  hasCodeBlocks: boolean; // presence of fenced code blocks
  hasSystemPrompt: boolean; // whether a system prompt is included
  reasoningKeywords: number; // count of reasoning-suggestive keywords
  languageDiversity: number; // estimated vocabulary diversity (0-1)
  avgMessageLength: number; // average chars per message
  hasStructuredOutput: boolean; // user asks for JSON / XML / structured output
  multiTurnDepth: number; // number of assistant turns (conversation depth)
  requiresCreativity: boolean; // creative writing / brainstorm signals
  requiresCodeGeneration: boolean; // code generation signals
}

/** Model class from cheapest to most capable */
export type ModelClass = 'fast' | 'standard' | 'capable' | 'premium' | 'frontier';

// Configuration

export interface AdaptiveRouterConfig {
  /** Override thresholds for tier boundaries (defaults applied if omitted) */
  thresholds?: Partial<Record<ComplexityTier, number>>;
  /** Mapping from model class to preferred model name */
  modelMap?: Partial<Record<ModelClass, string>>;
  /** Mapping from model class to preferred provider */
  providerMap?: Partial<Record<ModelClass, AIProviderType>>;
  /** Minimum score to force premium regardless of other signals (0-1) */
  forcePremiumAbove?: number;
  /** Enable debug logging of complexity analysis */
  debug?: boolean;
}

// Default tier thresholds & model mappings

const DEFAULT_THRESHOLDS: Record<ComplexityTier, number> = {
  trivial: 0.15,
  simple: 0.35,
  moderate: 0.6,
  complex: 0.8,
  expert: 1.0,
};

const DEFAULT_MODEL_MAP: Record<ModelClass, string> = {
  fast: 'gpt-4o-mini',
  standard: 'gpt-4o',
  capable: 'claude-sonnet-4-20250514',
  premium: 'claude-opus-4-20250514',
  frontier: 'o3',
};

const DEFAULT_PROVIDER_MAP: Record<ModelClass, AIProviderType> = {
  fast: 'openai',
  standard: 'openai',
  capable: 'anthropic',
  premium: 'anthropic',
  frontier: 'openai',
};

// Reasoning / creativity / code keyword sets

const REASONING_KEYWORDS = [
  'explain',
  'analyze',
  'reason',
  'think step',
  'compare',
  'evaluate',
  'pros and cons',
  'trade-off',
  'tradeoff',
  'diagnose',
  'debug',
  'architect',
  'design pattern',
  'complex',
  'multi-step',
  'algorithm',
  'prove',
  'derive',
  'calculate',
  'optimize',
  'refactor',
];

const CREATIVITY_KEYWORDS = [
  'write a story',
  'creative',
  'brainstorm',
  'imagine',
  'poem',
  'fiction',
  'narrative',
  'dialogue',
  'script',
  'blog post',
  'essay',
  'marketing copy',
  'slogan',
  'tagline',
];

const CODE_KEYWORDS = [
  'function',
  'class',
  'implement',
  'code',
  'program',
  'algorithm',
  'refactor',
  'debug',
  'api',
  'endpoint',
  'component',
  'module',
  'import',
  'export',
  'typescript',
  'javascript',
  'python',
  'rust',
  'database',
  'sql',
  'query',
  'schema',
  'migration',
];

const STRUCTURED_OUTPUT_KEYWORDS = [
  'json',
  'xml',
  'yaml',
  'csv',
  'table',
  'structured',
  'array',
  'object',
  'schema',
  'format as',
];

// Native fast path (routing addon)
//
// crates/routing/src/adaptive.rs is a parity-audited port of the stateless JS
// core below (extractFactors → computeScore → scoreToTier → tierToModelClass).
// When the addon is built and registered we use it as the fast path; the JS
// pipeline stays as the always-working fallback. STATEFUL parts (classStats
// success tracking, modelMap/providerMap runtime overrides, debug logging,
// recommendModel/recommendProvider/adaptOptions/estimateCost/setModelMap)
// remain in TypeScript — they are never sent to Rust.

/** napi bindings exposed by the `routing` addon (camelCase function names). */
type RoutingNativeLike = {
  routingAnalyzeComplexity?: (messagesJson: string, configJson: string) => string;
};

// Audit T7 #2: positive-only cache (matches recommend.ts). Caching `null`
// permanently meant ONE transient loadNative failure (e.g. AV/file lock on
// Windows) killed the native path for the whole process lifetime. Re-probe
// until the addon is actually found; only cache the successful impl.
let routingNative: RoutingNativeLike | null = null;

function getRoutingNative(): RoutingNativeLike | null {
  if (routingNative) return routingNative;
  try {
    const bridge = loadNative<RoutingNativeLike>(
      'routing',
      undefined as unknown as RoutingNativeLike,
    );
    if (bridge?.native && typeof bridge.impl?.routingAnalyzeComplexity === 'function') {
      routingNative = bridge.impl;
    }
  } catch {
    // addon absent/broken — JS fallback stays the source of truth; re-probe next call
  }
  return routingNative;
}

const NATIVE_TIERS: readonly string[] = ['trivial', 'simple', 'moderate', 'complex', 'expert'];
const NATIVE_MODEL_CLASSES: readonly string[] = [
  'fast',
  'standard',
  'capable',
  'premium',
  'frontier',
];

/** Raw serde JSON shape from the Rust addon (snake_case field names). */
interface RawComplexityAnalysis {
  tier?: unknown;
  score?: unknown;
  factors?: unknown;
  suggested_model_class?: unknown;
}

// AdaptiveRouter

export class AdaptiveRouter {
  private thresholds: Record<ComplexityTier, number>;
  /**
   * Resolved thresholds snapshot for the Rust addon: non-null only when the
   * caller supplied threshold overrides (sent as the full 5-field record,
   * since Rust `Thresholds` requires all boundaries). null = use Rust defaults.
   */
  private thresholdsOverride: Record<ComplexityTier, number> | null;
  private modelMap: Record<ModelClass, string>;
  private providerMap: Record<ModelClass, AIProviderType>;
  private forcePremiumAbove: number;
  private debug: boolean;

  /** Historical record: model class → successes / total */
  private classStats = new Map<ModelClass, { success: number; total: number }>();

  constructor(config: AdaptiveRouterConfig = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...config.thresholds };
    this.thresholdsOverride = config.thresholds ? { ...this.thresholds } : null;
    this.modelMap = { ...DEFAULT_MODEL_MAP, ...config.modelMap };
    this.providerMap = { ...DEFAULT_PROVIDER_MAP, ...config.providerMap };
    this.forcePremiumAbove = config.forcePremiumAbove ?? 0.9;
    this.debug = config.debug ?? false;
  }

  // Public API
  
  /**
   * Analyze the complexity of a conversation and return a full analysis.
   *
   * Native-first: when the Rust `routing` addon is available, its
   * parity-audited analyze() is used (crates/routing/src/adaptive.rs). Any
   * miss — addon absent, call throws, or unexpected response shape — falls
   * back to the original JS pipeline (analyzeWithJs), which is kept intact as
   * the always-working source of truth.
   */
  analyze(messages: ChatMessage[], _options?: ChatOptions): ComplexityAnalysis {
    const analysis = this.tryNativeAnalyze(messages) ?? this.analyzeWithJs(messages);

    if (this.debug) {
      console.info(
        `[AdaptiveRouter] score=${analysis.score.toFixed(3)} tier=${analysis.tier} class=${analysis.suggestedModelClass}`,
        analysis.factors,
      );
    }

    return analysis;
  }

  /**
   * JS complexity pipeline — the original logic, unchanged. Used as fallback
   * whenever the native path is unavailable or rejects the input.
   */
  private analyzeWithJs(messages: ChatMessage[]): ComplexityAnalysis {
    const factors = this.extractFactors(messages);
    const score = this.computeScore(factors);
    const tier = this.scoreToTier(score);
    const suggestedModelClass = this.tierToModelClass(tier, score);

    const analysis: ComplexityAnalysis = { tier, score, factors, suggestedModelClass };
    return analysis;
  }

  /**
   * Native-first path: call `routingAnalyzeComplexity` on the `routing` addon
   * and map its snake_case JSON into the TS `ComplexityAnalysis` shape.
   * Returns null on ANY failure (addon missing, exception, invalid JSON,
   * unexpected/invalid field types) so the caller falls back to JS.
   */
  private tryNativeAnalyze(messages: ChatMessage[]): ComplexityAnalysis | null {
    const routing = getRoutingNative();
    if (!routing?.routingAnalyzeComplexity) return null;
    // Audit T7 #3: JSON.stringify maps Infinity/NaN forcePremiumAbove to null,
    // but Rust AdaptiveConfig.force_premium_above is a required f64 (not Option)
    // → deserialize throws → silent JS fallback (native lost for an otherwise
    // valid config). Non-finite can't cross the boundary; fall back to JS (which
    // handles Infinity/NaN natively) instead of sending invalid JSON.
    if (!Number.isFinite(this.forcePremiumAbove)) return null;

    try {
      const messagesJson = JSON.stringify(
        messages.map((m) => ({ role: m.role, content: m.content })),
      );
      const configJson = JSON.stringify({
        force_premium_above: this.forcePremiumAbove,
        thresholds: this.thresholdsOverride ? { ...this.thresholdsOverride } : null,
      });

      const raw = JSON.parse(
        routing.routingAnalyzeComplexity(messagesJson, configJson),
      ) as RawComplexityAnalysis;

      const { tier, score, suggested_model_class: modelClass, factors } = raw;
      if (
        typeof tier !== 'string' ||
        !NATIVE_TIERS.includes(tier) ||
        typeof score !== 'number' ||
        !Number.isFinite(score) ||
        typeof modelClass !== 'string' ||
        !NATIVE_MODEL_CLASSES.includes(modelClass) ||
        typeof factors !== 'object' ||
        factors === null
      ) {
        return null;
      }

      const f = factors as Record<string, unknown>;
      const num = (v: unknown): number | null =>
        typeof v === 'number' && Number.isFinite(v) ? v : null;
      const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

      const promptLength = num(f.prompt_length);
      const messageCount = num(f.message_count);
      const hasCodeBlocks = bool(f.has_code_blocks);
      const hasSystemPrompt = bool(f.has_system_prompt);
      const reasoningKeywords = num(f.reasoning_keywords);
      const languageDiversity = num(f.language_diversity);
      const avgMessageLength = num(f.avg_message_length);
      const hasStructuredOutput = bool(f.has_structured_output);
      const multiTurnDepth = num(f.multi_turn_depth);
      const requiresCreativity = bool(f.requires_creativity);
      const requiresCodeGeneration = bool(f.requires_code_generation);

      if (
        promptLength === null ||
        messageCount === null ||
        hasCodeBlocks === null ||
        hasSystemPrompt === null ||
        reasoningKeywords === null ||
        languageDiversity === null ||
        avgMessageLength === null ||
        hasStructuredOutput === null ||
        multiTurnDepth === null ||
        requiresCreativity === null ||
        requiresCodeGeneration === null
      ) {
        return null;
      }

      return {
        tier: tier as ComplexityTier,
        score,
        factors: {
          promptLength,
          messageCount,
          hasCodeBlocks,
          hasSystemPrompt,
          reasoningKeywords,
          languageDiversity,
          avgMessageLength,
          hasStructuredOutput,
          multiTurnDepth,
          requiresCreativity,
          requiresCodeGeneration,
        },
        suggestedModelClass: modelClass as ModelClass,
      };
    } catch {
      // addon threw (bad input, encode error, native crash) — fall back to JS
      return null;
    }
  }

  /**
   * Convenience: get the recommended model name for a set of messages.
   */
  recommendModel(messages: ChatMessage[], options?: ChatOptions): string {
    // If the caller explicitly requests a model, respect it
    if (options?.model) return options.model;
    const { suggestedModelClass } = this.analyze(messages, options);
    return this.modelMap[suggestedModelClass];
  }

  /**
   * Convenience: get the recommended provider type for a set of messages.
   */
  recommendProvider(messages: ChatMessage[], options?: ChatOptions): AIProviderType {
    const { suggestedModelClass } = this.analyze(messages, options);
    return this.providerMap[suggestedModelClass];
  }

  /**
   * Build ChatOptions enriched with the recommended model.
   */
  adaptOptions(messages: ChatMessage[], options?: ChatOptions): ChatOptions {
    const analysis = this.analyze(messages, options);
    return {
      ...options,
      model: options?.model ?? this.modelMap[analysis.suggestedModelClass],
    };
  }

  /**
   * Report whether a previous request using the given model class succeeded.
   * Used to refine future recommendations via class-level success tracking.
   */
  reportOutcome(modelClass: ModelClass, success: boolean): void {
    const stats = this.classStats.get(modelClass) ?? { success: 0, total: 0 };
    stats.total += 1;
    if (success) stats.success += 1;
    this.classStats.set(modelClass, stats);
  }

  /**
   * Get success rate for a model class (returns 1.0 if no data).
   */
  getSuccessRate(modelClass: ModelClass): number {
    const stats = this.classStats.get(modelClass);
    if (!stats || stats.total === 0) return 1.0;
    return stats.success / stats.total;
  }

  /**
   * Get all class-level stats for dashboard / observability.
   */
  getClassStats(): Map<ModelClass, { success: number; total: number }> {
    return new Map(this.classStats);
  }

  /**
   * Get the estimated cost per 1k tokens for the recommended model.
   */
  estimateCost(
    messages: ChatMessage[],
    options?: ChatOptions,
  ): { model: string; pricing: ModelPricing } {
    const model = this.recommendModel(messages, options);
    return { model, pricing: getModelPricing(model) };
  }

  /**
   * Override the model map at runtime (e.g. for A/B testing).
   */
  setModelMap(partial: Partial<Record<ModelClass, string>>): void {
    Object.assign(this.modelMap, partial);
  }

  /**
   * Override the provider map at runtime.
   */
  setProviderMap(partial: Partial<Record<ModelClass, AIProviderType>>): void {
    Object.assign(this.providerMap, partial);
  }

  // Private: factor extraction
  
  private extractFactors(messages: ChatMessage[]): ComplexityFactors {
    const allText = messages.map((m) => m.content).join('\n');
    const lowerText = allText.toLowerCase();

    const promptLength = allText.length;
    const messageCount = messages.length;
    const hasCodeBlocks = /```[\s\S]*?```/.test(allText);
    const hasSystemPrompt = messages.some((m) => m.role === 'system');
    const avgMessageLength = messageCount > 0 ? promptLength / messageCount : 0;
    const multiTurnDepth = messages.filter((m) => m.role === 'assistant').length;

    const reasoningKeywords = this.countKeywordHits(lowerText, REASONING_KEYWORDS);
    const requiresCreativity = this.countKeywordHits(lowerText, CREATIVITY_KEYWORDS) > 0;
    const requiresCodeGeneration =
      hasCodeBlocks || this.countKeywordHits(lowerText, CODE_KEYWORDS) > 2;
    const hasStructuredOutput = this.countKeywordHits(lowerText, STRUCTURED_OUTPUT_KEYWORDS) > 0;

    // Simple vocabulary diversity heuristic: unique words / total words
    const words = lowerText.split(/\s+/).filter(Boolean);
    const uniqueWords = new Set(words);
    const languageDiversity = words.length > 0 ? uniqueWords.size / words.length : 0;

    return {
      promptLength,
      messageCount,
      hasCodeBlocks,
      hasSystemPrompt,
      reasoningKeywords,
      languageDiversity,
      avgMessageLength,
      hasStructuredOutput,
      multiTurnDepth,
      requiresCreativity,
      requiresCodeGeneration,
    };
  }

  // Private: score computation
  
  private computeScore(f: ComplexityFactors): number {
    let score = 0;

    // 1. Prompt length contribution (0-0.20)
    //    Short prompts (<100 chars) = trivial, very long (>5000) = complex+
    score += this.clamp(f.promptLength / 5000, 0, 1) * 0.2;

    // 2. Message count / multi-turn depth (0-0.10)
    score += this.clamp(f.messageCount / 20, 0, 1) * 0.1;

    // 3. Code blocks present (0.10)
    if (f.hasCodeBlocks) score += 0.1;

    // 4. Reasoning keywords (0-0.15)
    score += this.clamp(f.reasoningKeywords / 5, 0, 1) * 0.15;

    // 5. Language diversity (0-0.10)
    score += f.languageDiversity * 0.1;

    // 6. Code generation request (0.10)
    if (f.requiresCodeGeneration) score += 0.1;

    // 7. Structured output requested (0.05)
    if (f.hasStructuredOutput) score += 0.05;

    // 8. Creativity (0.05)
    if (f.requiresCreativity) score += 0.05;

    // 9. System prompt present (0.05) — suggests structured agent usage
    if (f.hasSystemPrompt) score += 0.05;

    // 10. Multi-turn depth (0-0.05)
    score += this.clamp(f.multiTurnDepth / 10, 0, 1) * 0.05;

    return this.clamp(score, 0, 1);
  }

  // Private: tier & class mapping
  
  private scoreToTier(score: number): ComplexityTier {
    if (score <= this.thresholds.trivial) return 'trivial';
    if (score <= this.thresholds.simple) return 'simple';
    if (score <= this.thresholds.moderate) return 'moderate';
    if (score <= this.thresholds.complex) return 'complex';
    return 'expert';
  }

  private tierToModelClass(tier: ComplexityTier, score: number): ModelClass {
    // Force premium for very high scores regardless of tier
    if (score >= this.forcePremiumAbove) return 'premium';

    switch (tier) {
      case 'trivial':
        return 'fast';
      case 'simple':
        return 'standard';
      case 'moderate':
        return 'capable';
      case 'complex':
        return 'premium';
      case 'expert':
        return 'frontier';
    }
  }

  // Helpers
  
  private countKeywordHits(text: string, keywords: string[]): number {
    let hits = 0;
    for (const kw of keywords) {
      if (text.includes(kw)) hits++;
    }
    return hits;
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
  }
}
