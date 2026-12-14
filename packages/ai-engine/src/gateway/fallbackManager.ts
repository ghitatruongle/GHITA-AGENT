import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { loadNative } from '@ghita/native-bridge';
import type { ChatMessage, ChatOptions, ChatResponse } from '../types.js';

export interface BudgetConfig {
  maxCostPerSession: number;
  maxCostPerDay: number;
  alertThresholdPercent: number;
}

export interface CostRecord {
  id: string;
  sessionId: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
  success: number;
  errorMessage?: string;
  timestamp: Date;
}

export const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'gpt-4o': { input: 0.0025, output: 0.01 },
  'gpt-4o-mini': { input: 0.00015, output: 0.0006 },
  'claude-3-5-sonnet-latest': { input: 0.003, output: 0.015 },
  'claude-3-7-sonnet': { input: 0.003, output: 0.015 },
  'gemini-1.5-pro': { input: 0.00125, output: 0.00375 },
  'gemini-1.5-flash': { input: 0.000075, output: 0.0003 },
  'gemini-2.5-pro': { input: 0.00125, output: 0.00375 },
  'gemini-2.5-flash': { input: 0.000075, output: 0.0003 },
  'deepseek-chat': { input: 0.00014, output: 0.00028 },
  'deepseek-reasoner': { input: 0.00055, output: 0.00219 },
  'deepseek-r1': { input: 0.00055, output: 0.00219 },
  'gpt-4': { input: 0.03, output: 0.06 },
  'gpt-4-turbo': { input: 0.01, output: 0.03 },
  'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 },
  'claude-3-opus': { input: 0.015, output: 0.075 },
  'claude-3-haiku': { input: 0.00025, output: 0.00125 },
  ollama: { input: 0.0, output: 0.0 },
};

// ---- Native routing circuit breaker (crates/routing/src/napi.rs) ----
//
// Pure-transition exports; TS keeps the per-model Maps above. This class's
// breaker is simpler than the Rust machine (no half-open, no totals/window):
// threshold 3 consecutive failures ⇒ unhealthy for 60s, re-armed by every
// further failure; success resets. The config below passes those exact
// constants through (the Rust defaults of 3 / 30_000 stay untouched —
// open_duration_ms is overridden to 60_000 here).

const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_UNHEALTHY_MS = 60_000;

/** JS surface of the routing addon the circuit helpers use. All members
 * optional: an older/absent addon degrades each helper to its JS fallback. */
type RoutingCircuitOnFailureFn = (stateJson: string, nowMs: number, configJson: string) => string;
type RoutingCircuitOnSuccessFn = (stateJson: string, configJson: string) => string;
type RoutingCheckCircuitOpenFn = (stateJson: string, nowMs: number) => string;

interface RoutingNativeLike {
  routingCircuitOnFailure?: unknown;
  routingCircuitOnSuccess?: unknown;
  routingCheckCircuitOpen?: unknown;
}

/** Rust CircuitBreakerState (snake_case); circuit_state uses the serde
 * lowercase spelling ('halfopen', not TS's 'half-open'). */
interface NativeCircuitState {
  consecutive_failures: number;
  total_failures: number;
  total_successes: number;
  recent_results: boolean[];
  circuit_state: 'closed' | 'open' | 'halfopen';
  circuit_opened_until: number;
  half_open_successes: number;
}

/** routingCircuitOnFailure result. */
interface NativeFailureTransition {
  state: NativeCircuitState;
  fired: boolean;
}

/** routingCheckCircuitOpen result. */
interface NativeCircuitOpenCheck {
  isOpen: boolean;
  state: NativeCircuitState;
}

/** Rust CircuitBreakerConfig (snake_case) carrying this class's constants. */
const NATIVE_CIRCUIT_CONFIG: {
  failure_threshold: number;
  open_duration_ms: number;
  half_open_probes: number;
  failure_rate_threshold: number;
  minimum_requests: number;
  success_window: number;
} = {
  failure_threshold: CIRCUIT_FAILURE_THRESHOLD,
  open_duration_ms: CIRCUIT_UNHEALTHY_MS,
  half_open_probes: 1,
  failure_rate_threshold: 0,
  minimum_requests: 5,
  success_window: 20,
};

function loadRoutingNative(): RoutingNativeLike | null {
  try {
    const bridge = loadNative<RoutingNativeLike>('routing', undefined as unknown as RoutingNativeLike);
    return bridge?.native && typeof bridge.impl === 'object' ? bridge.impl : null;
  } catch {
    return null; // addon absent/broken — probe yields null, JS path runs
  }
}

/** Defensive shape check before trusting a native-computed state
 * (same contract as router/fallback.ts's isValidNativeCircuitState). */
function isValidNativeCircuitState(s: unknown): s is NativeCircuitState {
  if (typeof s !== 'object' || s === null) return false;
  const o = s as Record<string, unknown>;
  return (
    typeof o.consecutive_failures === 'number' &&
    Number.isFinite(o.consecutive_failures) &&
    typeof o.total_failures === 'number' &&
    typeof o.total_successes === 'number' &&
    Array.isArray(o.recent_results) &&
    o.recent_results.every((r) => typeof r === 'boolean') &&
    (o.circuit_state === 'closed' || o.circuit_state === 'open' || o.circuit_state === 'halfopen') &&
    typeof o.circuit_opened_until === 'number' &&
    Number.isFinite(o.circuit_opened_until) &&
    typeof o.half_open_successes === 'number'
  );
}

/** Encode this class's two Maps into the Rust state for one native call.
 * Mutations (fail/success) always encode 'closed' with the real counter so
 * Rust's closed→open transition fires exactly at the threshold and re-arms
 * on every further failure (Rust never refreshes the window from 'open') —
 * matching the JS semantics. Only the open-check encodes 'open' (when the
 * window is still armed); an expired window encodes 'closed' so Rust never
 * flips it to 'halfopen' (this class has no half-open state). */
function toNativeState(failures: number, unhealthyUntil: number, forOpenCheck: boolean): NativeCircuitState {
  return {
    consecutive_failures: failures,
    total_failures: 0,
    total_successes: 0,
    recent_results: [],
    circuit_state: forOpenCheck && unhealthyUntil > 0 ? 'open' : 'closed',
    circuit_opened_until: forOpenCheck ? unhealthyUntil : 0,
    half_open_successes: 0,
  };
}

/** Shape check for states written back into the Maps: valid Rust state,
 * never half-open output, counters sane (Rust counts are u32). */
function isValidNativeStateForMaps(s: unknown): s is NativeCircuitState {
  if (!isValidNativeCircuitState(s)) return false;
  return (
    s.consecutive_failures >= 0 &&
    s.circuit_opened_until >= 0 &&
    s.circuit_state !== 'halfopen'
  );
}

// Known-answer probes (modelled on semantic-dedup's probeCosineBatch): each
// export must be callable and return the exact transition the JS semantics
// require for a fixed input; anything else → null (JS fallback, re-probed
// next call until latched by a real call).

function probeRoutingCircuitOnFailure(impl: RoutingNativeLike | null): RoutingCircuitOnFailureFn | null {
  const fn = impl?.routingCircuitOnFailure;
  if (typeof fn !== 'function') return null;
  try {
    const probe = (fn as RoutingCircuitOnFailureFn)(
      JSON.stringify(toNativeState(1, 0, false)),
      1_000,
      JSON.stringify(NATIVE_CIRCUIT_CONFIG),
    );
    const parsed: unknown = JSON.parse(probe);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as NativeFailureTransition).fired !== 'boolean' ||
      !isValidNativeStateForMaps((parsed as NativeFailureTransition).state)
    ) {
      return null;
    }
    const next = (parsed as NativeFailureTransition).state;
    return next.consecutive_failures === 2 && next.circuit_opened_until === 0 ? (fn as RoutingCircuitOnFailureFn) : null;
  } catch {
    return null;
  }
}

function probeRoutingCircuitOnSuccess(impl: RoutingNativeLike | null): RoutingCircuitOnSuccessFn | null {
  const fn = impl?.routingCircuitOnSuccess;
  if (typeof fn !== 'function') return null;
  try {
    const probe = (fn as RoutingCircuitOnSuccessFn)(
      JSON.stringify(toNativeState(1, 0, false)),
      JSON.stringify(NATIVE_CIRCUIT_CONFIG),
    );
    const parsed: unknown = JSON.parse(probe);
    if (!isValidNativeStateForMaps(parsed)) return null;
    return parsed.consecutive_failures === 0 ? (fn as RoutingCircuitOnSuccessFn) : null;
  } catch {
    return null;
  }
}

function probeRoutingCheckCircuitOpen(impl: RoutingNativeLike | null): RoutingCheckCircuitOpenFn | null {
  const fn = impl?.routingCheckCircuitOpen;
  if (typeof fn !== 'function') return null;
  const call = fn as RoutingCheckCircuitOpenFn;
  try {
    // Fixed input: open window armed until 61_000 …
    const probe = call(JSON.stringify(toNativeState(3, 61_000, true)), 1_000);
    const parsed: unknown = JSON.parse(probe);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as NativeCircuitOpenCheck).isOpen !== 'boolean' ||
      !isValidNativeCircuitState((parsed as NativeCircuitOpenCheck).state)
    ) {
      return null;
    }
    // … must still be open (and must not flip to half-open) at 1_000 …
    if ((parsed as NativeCircuitOpenCheck).isOpen !== true) return null;
    if ((parsed as NativeCircuitOpenCheck).state.circuit_state === 'halfopen') return null;
    // … and must report not-open once expired (encoded 'closed' by us).
    const expired: unknown = JSON.parse(call(JSON.stringify(toNativeState(3, 0, true)), 1_000));
    if (
      typeof expired !== 'object' ||
      expired === null ||
      typeof (expired as NativeCircuitOpenCheck).isOpen !== 'boolean' ||
      !isValidNativeCircuitState((expired as NativeCircuitOpenCheck).state) ||
      (expired as NativeCircuitOpenCheck).isOpen !== false ||
      (expired as NativeCircuitOpenCheck).state.circuit_state === 'halfopen'
    ) {
      return null;
    }
    return call;
  } catch {
    return null;
  }
}

export class FallbackManager {
  private db: Database.Database | null = null;
  private dbPath: string;
  private sessionId: string;
  private budgetConfig!: BudgetConfig;
  private budgetConfigPath: string;
  private fallbackChain: string[] = [
    'claude-3-7-sonnet',
    'deepseek-r1',
    'gemini-2.5-pro',
    'ollama',
  ];

  private tiktokenEncoder: {
    encode: (text: string) => ArrayLike<number>;
    free?: () => void;
  } | null = null;

  // Model specific timeouts configuration in milliseconds (STT 16 Optimization)
  private modelTimeouts: Record<string, number> = {
    'gpt-4o-mini': 3000,
    'gemini-2.5-flash': 3000,
    'gemini-1.5-flash': 3000,
    'deepseek-chat': 5000,
    'claude-3-5-sonnet-latest': 10000,
    'claude-3-7-sonnet': 10000,
    'deepseek-r1': 15000,
  };

  // Health and Circuit Breaker Registry
  private consecutiveModelFailures = new Map<string, number>();
  private modelUnhealthyUntil = new Map<string, number>();

  // Native routing circuit breaker (crates/routing/src/napi.rs): pure
  // transitions probed lazily once per instance; see probeRoutingCircuit
  // below. undefined = not probed yet, fn = probed OK, null = latched off
  // (addon absent/broken, or a malformed reply — JS then runs unchanged).
  private nativeCircuitOnFailure: RoutingCircuitOnFailureFn | null | undefined;
  private nativeCircuitOnSuccess: RoutingCircuitOnSuccessFn | null | undefined;
  private nativeCheckCircuitOpen: RoutingCheckCircuitOpenFn | null | undefined;

  constructor(
    options: {
      dbPath?: string;
      sessionId?: string;
      budgetConfigPath?: string;
      fallbackChain?: string[];
    } = {},
  ) {
    this.dbPath = options.dbPath || ':memory:';
    this.sessionId = options.sessionId || `session-${Date.now()}`;
    this.budgetConfigPath =
      options.budgetConfigPath || path.resolve(process.cwd(), '.ghita', 'budget.yaml');
    if (options.fallbackChain) {
      this.fallbackChain = options.fallbackChain;
    }

    this.initDatabase();
    this.loadBudgetConfig();
    this.initTiktoken();
  }

  // SQLite Database Initialization
  
  // Shared cost_logs schema for both the file DB and the :memory: fallback
  // DB: the catch branch must never leave a DB without the table, or every
  // SELECT from cost_logs would throw 'no such table'.
  private ensureCostLogsTable(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cost_logs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL,
        completion_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        cost REAL NOT NULL,
        success INTEGER NOT NULL,
        error_message TEXT,
        timestamp TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cost_logs_session ON cost_logs(session_id);
      CREATE INDEX IF NOT EXISTS idx_cost_logs_timestamp ON cost_logs(timestamp);
    `);
  }

  private initDatabase(): void {
    try {
      this.db = new Database(this.dbPath);
      this.db.pragma('journal_mode = WAL');
      this.ensureCostLogsTable(this.db);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Failover] SQLite failed to initialize: ${message}. Running with in-memory SQLite.`,
      );
      this.db = new Database(':memory:');
      this.ensureCostLogsTable(this.db);
    }
  }

  // Budget Configuration Loader
  
  public loadBudgetConfig(): void {
    const defaultBudget: BudgetConfig = {
      maxCostPerSession: 5.0, // $5.0 USD
      maxCostPerDay: 20.0, // $20.0 USD
      alertThresholdPercent: 50.0, // 50%
    };

    try {
      if (fs.existsSync(this.budgetConfigPath)) {
        const content = fs.readFileSync(this.budgetConfigPath, 'utf-8');
        const parsed = this.parseSimpleYaml(content);
        this.budgetConfig = {
          maxCostPerSession: parsed.max_cost_per_session ?? defaultBudget.maxCostPerSession,
          maxCostPerDay: parsed.max_cost_per_day ?? defaultBudget.maxCostPerDay,
          alertThresholdPercent:
            parsed.alert_threshold_percent ?? defaultBudget.alertThresholdPercent,
        };
      } else {
        this.budgetConfig = defaultBudget;
        
        this.writeDefaultBudgetFile();
      }
    } catch {
      this.budgetConfig = defaultBudget;
    }
  }

  private parseSimpleYaml(content: string): Record<string, number> {
    const result: Record<string, number> = {};
    const lines = content.split(/\r?\n/);
    let inBudget = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('budget:')) {
        inBudget = true;
        continue;
      }

      if (inBudget) {
        if (trimmed.includes(':')) {
          const [k, ...v] = trimmed.split(':');
          const key = (k ?? '').trim();
          const val = v.join(':').trim();
          result[key] = Number(val);
        }
      }
    }
    return result;
  }

  private writeDefaultBudgetFile(): void {
    try {
      const dir = path.dirname(this.budgetConfigPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const yamlContent = `# Cấu hình giới hạn ngân sách API cho GHITA
budget:
  max_cost_per_session: 5.0
  max_cost_per_day: 20.0
  alert_threshold_percent: 50.0
`;
      fs.writeFileSync(this.budgetConfigPath, yamlContent, 'utf-8');
    } catch {
      // ignore
    }
  }

  // Tiktoken Encoder Initialization
  
  private async initTiktoken(): Promise<void> {
    try {
      
      const { get_encoding } = await import('@dqbd/tiktoken' as string);
      this.tiktokenEncoder = get_encoding('cl100k_base');
    } catch {
      try {
        const { encodingForModel } = await import('js-tiktoken' as string);
        this.tiktokenEncoder = encodingForModel('gpt-4o');
      } catch {
        
        this.tiktokenEncoder = null;
      }
    }
  }

  public countTokens(text: string): number {
    if (this.tiktokenEncoder) {
      try {
        return this.tiktokenEncoder.encode(text).length;
      } catch {
        // ignore and fallback
      }
    }

    // Offline fallback (tiktoken unavailable): unicode (CJK/Vietnamese)
    // words tokenize far denser than ~4 chars/token, so they keep the
    // 1.5-char ratio; ASCII words use ceil(len/4) + 1 per word (HEAD).
    if (!text) return 0;

    let tokens = 0;
    for (const word of text.split(/\s+/)) {
      if (!word) continue;
      const hasUnicode = Array.from(word).some((char) => (char.codePointAt(0) ?? 0) > 127);
      if (hasUnicode) {
        tokens += Math.ceil(word.length / 1.5);
      } else {
        // HEAD formula per ASCII word: ceil(len/4) + 1 (space). The brief
        // estimateTokens(join) pass lost the +1 per word, and aggregating
        // before ceil also changes multi-word totals — restore per-word.
        tokens += Math.ceil(word.length / 4.0) + 1;
      }
    }
    return Math.max(1, tokens);
  }

  public countMessagesTokens(messages: ChatMessage[]): number {
    let count = 0;
    for (const msg of messages) {
      count += this.countTokens(msg.content);
      count += 4; // metadata overhead
    }
    return count + 3; // system instructions overhead
  }

  // Cost Calculation
  
  public calculateCost(model: string, promptTokens: number, completionTokens: number): number {
    
    const modelKey = model.split('/').pop()?.toLowerCase() || '';
    let pricing = MODEL_PRICING[modelKey];
    if (!pricing) {
      // Fallback to ollama pricing (free) for unknown models
      console.warn(
        `[FallbackManager] Unknown model "${modelKey}" – using ollama (free) pricing as fallback.`,
      );
      pricing = MODEL_PRICING['ollama'];
    }
    if (!pricing) return 0;

    const inputCost = (promptTokens / 1000) * (pricing.input ?? 0);
    const outputCost = (completionTokens / 1000) * (pricing.output ?? 0);
    return inputCost + outputCost;
  }

  // SQLite Cost Logging
  
  public logCost(record: Omit<CostRecord, 'id' | 'timestamp'>): void {
    if (!this.db) return;

    const id = `cost-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const timestamp = new Date().toISOString();

    try {
      const stmt = this.db.prepare(`
        INSERT INTO cost_logs (id, session_id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost, success, error_message, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        id,
        record.sessionId,
        record.provider,
        record.model,
        record.promptTokens,
        record.completionTokens,
        record.totalTokens,
        record.cost,
        record.success,
        record.errorMessage || null,
        timestamp,
      );

      this.checkBudgetAlerts();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Failover] Failed to write cost log: ${message}`);
    }
  }

  // Budget & Alert Checks
  
  public getSessionTotalCost(): number {
    if (!this.db) return 0;
    const row = this.db
      .prepare('SELECT SUM(cost) as total FROM cost_logs WHERE session_id = ? AND success = 1')
      .get(this.sessionId) as { total: number | null } | undefined;
    return row?.total ?? 0;
  }

  public getDayTotalCost(): number {
    if (!this.db) return 0;
    const todayStr = new Date().toISOString().split('T')[0];
    if (!todayStr) return 0;
    const row = this.db
      .prepare('SELECT SUM(cost) as total FROM cost_logs WHERE timestamp LIKE ? AND success = 1')
      .get(`${todayStr}%`) as { total: number | null } | undefined;
    return row?.total ?? 0;
  }

  public getBudgetConfig(): BudgetConfig {
    return { ...this.budgetConfig };
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public getFallbackChain(): string[] {
    return [...this.fallbackChain];
  }

  private checkBudgetAlerts(): void {
    const sessionCost = this.getSessionTotalCost();
    const dayCost = this.getDayTotalCost();

    const sessionLimit = this.budgetConfig.maxCostPerSession;
    const dayLimit = this.budgetConfig.maxCostPerDay;
    const alertPercent = this.budgetConfig.alertThresholdPercent / 100;

    if (sessionCost > sessionLimit * alertPercent) {
      const alertMsg = `⚠️ ALERT: Session cost $${sessionCost.toFixed(4)} has exceeded ${this.budgetConfig.alertThresholdPercent}% of limit ($${sessionLimit.toFixed(2)})!`;
      console.warn(alertMsg);
      this.triggerOltNotification(alertMsg);
    }

    if (dayCost > dayLimit * alertPercent) {
      const alertMsg = `⚠️ ALERT: Daily cost $${dayCost.toFixed(4)} has exceeded ${this.budgetConfig.alertThresholdPercent}% of limit ($${dayLimit.toFixed(2)})!`;
      console.warn(alertMsg);
      this.triggerOltNotification(alertMsg);
    }
  }

  private triggerOltNotification(message: string): void {
    
    const event = new CustomEvent('ghita-olt-notification', {
      detail: { message, timestamp: new Date() },
    });
    if (typeof globalThis !== 'undefined' && globalThis.dispatchEvent) {
      globalThis.dispatchEvent(event);
    }
  }

  // API Call execution with Fallback Manager
  
  /**
   * Execute a chat call against a list of fallback models with timeout
   * and circuit-breaker health tracking.
   *
   * SECURITY (audit fix 2.10): each call is wrapped in an `AbortController`
   * that is fired on timeout. The signal is forwarded to the call function
   * so underlying HTTP clients (fetch / axios / SDKs) can cancel their
   * request immediately instead of leaking in-flight sockets.
   *
   * The `callFn` parameter now accepts an optional second argument — the
   * AbortSignal. Existing callers that ignore the second argument continue
   * to work; new callers should propagate it to their HTTP client.
   */
  public async executeWithFailover(
    callFn: (model: string, signal?: AbortSignal) => Promise<ChatResponse>,
    messages: ChatMessage[],
    options?: ChatOptions,
  ): Promise<ChatResponse> {
    
    const currentSessionCost = this.getSessionTotalCost();
    if (currentSessionCost >= this.budgetConfig.maxCostPerSession) {
      throw new Error(
        `[BudgetExceeded] Session cost limit ($${this.budgetConfig.maxCostPerSession}) reached. Current: $${currentSessionCost.toFixed(4)}`,
      );
    }

    const currentDayCost = this.getDayTotalCost();
    if (currentDayCost >= this.budgetConfig.maxCostPerDay) {
      throw new Error(
        `[BudgetExceeded] Daily cost limit ($${this.budgetConfig.maxCostPerDay}) reached. Current: $${currentDayCost.toFixed(4)}`,
      );
    }

    const requestedModel = options?.model;
    const chain = requestedModel
      ? [requestedModel, ...this.fallbackChain.filter((m) => m !== requestedModel)]
      : this.fallbackChain;

    // Filter chain based on Circuit Breaker health status
    const healthyChain = chain.filter((model) => !this.isModelUnhealthy(model));
    const activeChain = healthyChain.length > 0 ? healthyChain : chain;

    const promptTokens = this.countMessagesTokens(messages);
    let _lastError: Error | null = null;

    for (let idx = 0; idx < activeChain.length; idx++) {
      const model = activeChain[idx];
      if (!model) continue;
      const timeoutMs = this.modelTimeouts[model] || 15000;

      // Per-attempt AbortController — fired on timeout so the HTTP request
      // is cancelled at the network layer instead of leaking a connection
      // while the timeout race rejects the wrapping promise.
      const ac = new AbortController();
      const timeoutHandle = setTimeout(() => {
        ac.abort(new Error(`[Timeout] API call to model ${model} exceeded limit of ${timeoutMs}ms`));
      }, timeoutMs);

      try {
        
        const callPromise = Promise.race([
          callFn(model, ac.signal),
          new Promise<never>((_, reject) => {
            // Also surface a Promise.race rejection so legacy callers that
            // don't pass the signal still see a timeout error promptly.
            ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
          }),
        ]);
        const response = await callPromise;
        clearTimeout(timeoutHandle);
        ac.abort(); // release resources; the call already resolved

        this.recordModelSuccess(model);

        const responsePromptTokens = response.usage?.promptTokens ?? promptTokens;
        const responseCompletionTokens =
          response.usage?.completionTokens ?? this.countTokens(response.content);
        const responseTotalTokens =
          response.usage?.totalTokens ?? responsePromptTokens + responseCompletionTokens;

        const cost = this.calculateCost(model, responsePromptTokens, responseCompletionTokens);

        this.logCost({
          sessionId: this.sessionId,
          provider: options?.agentRole || 'unknown-provider',
          model,
          promptTokens: responsePromptTokens,
          completionTokens: responseCompletionTokens,
          totalTokens: responseTotalTokens,
          cost,
          success: 1,
        });

        return response;
      } catch (err: unknown) {
        // Always release the timeout handle and the AbortController so a
        // hung HTTP request can't outlive the failover loop iteration.
        clearTimeout(timeoutHandle);
        if (!ac.signal.aborted) ac.abort();
        _lastError = err instanceof Error ? err : new Error(String(err));

        this.recordModelFailure(model);

        this.logCost({
          sessionId: this.sessionId,
          provider: options?.agentRole || 'unknown-provider',
          model,
          promptTokens,
          completionTokens: 0,
          totalTokens: promptTokens,
          cost: 0,
          success: 0,
          errorMessage: _lastError.message,
        });

        // Dynamic Backoff/Failover delay:
        
        const isRateLimit =
          _lastError.message?.includes('429') || _lastError.message?.includes('rate limit');
        const delayMs = isRateLimit ? 500 : 100;

        if (idx < activeChain.length - 1) {
          const warnMsg = `🔴 FAILOVER: Model ${model} failed. Error: ${_lastError.message}. Switching fallback in ${delayMs}ms...`;
          console.error(warnMsg);
          this.triggerOltNotification(warnMsg);
          await new Promise((r) => setTimeout(r, delayMs));
        } else {
          const warnMsg = `🔴 FAILOVER: Model ${model} failed. Error: ${_lastError.message}. No more models in primary chain.`;
          console.error(warnMsg);
          this.triggerOltNotification(warnMsg);
        }
      }
    }

    try {
      const localModel = 'ollama/qwen2.5-coder:1.5b';
      const warnMsg = `🚨 EMERGENCY: Cloud providers exhausted. Falling back to local Ollama!`;
      console.warn(warnMsg);
      this.triggerOltNotification(warnMsg);

      const response = await callFn(localModel);

      const responsePromptTokens = response.usage?.promptTokens ?? promptTokens;
      const responseCompletionTokens =
        response.usage?.completionTokens ?? this.countTokens(response.content);

      this.logCost({
        sessionId: this.sessionId,
        provider: options?.agentRole || 'ollama-fallback',
        model: localModel,
        promptTokens: responsePromptTokens,
        completionTokens: responseCompletionTokens,
        totalTokens: responsePromptTokens + responseCompletionTokens,
        cost: 0, // Ollama is free
        success: 1,
      });

      return response;
    } catch (localErr: unknown) {
      const localMessage = localErr instanceof Error ? localErr.message : String(localErr);
      throw new Error(
        `All remote providers and local Ollama fallback failed. Last error: ${localMessage}. Primary chain error: ${_lastError?.message || 'none'}`,
      );
    }
  }

  // Circuit-breaker health transitions: native-first (routing addon), JS
  // fallback verbatim (addon absent/broken → state Maps behave exactly as
  // before). This class has NO half-open state: healthy = unhealthyUntil
  // expired/absent (no transition on read), a failure at/over the threshold
  // re-arms the 60s window even while unhealthy, and a success always resets
  // the counter and clears the window. The native helpers encode that onto
  // the Rust closed/open machine (mutations always 'closed' with the real
  // counter; only the open-check encodes 'open', and half-open output is
  // rejected) — see the probe/encode comments below.

  private isModelUnhealthy(model: string): boolean {
    // Native-first: Rust evaluates the window (now < openedUntil ⇒ open).
    const checked = this.nativeCheckModelOpen(model);
    if (checked !== null) return checked;

    // ---- JS fallback (original logic; addon absent or errored) ----
    const unhealthyUntil = this.modelUnhealthyUntil.get(model) || 0;
    return unhealthyUntil > Date.now();
  }

  private recordModelSuccess(model: string): void {
    // Native-first: Rust computes the pure transition (reset counter).
    const cleared = this.nativeRecordModelSuccess(model);
    if (cleared) return;

    // ---- JS fallback (original logic; addon absent or errored) ----
    this.consecutiveModelFailures.set(model, 0);
    this.modelUnhealthyUntil.delete(model);
  }

  private recordModelFailure(model: string): void {
    // Native-first: Rust computes counter + the 60s window; the warning
    // message itself stays in TS so its wording is unchanged either way.
    const failed = this.nativeRecordModelFailure(model);
    if (failed) {
      if (failed >= CIRCUIT_FAILURE_THRESHOLD) {
        console.warn(
          `[CircuitBreaker] Model ${model} has failed ${failed} times consecutively. Marking as unhealthy for 60s.`,
        );
      }
      return;
    }

    // ---- JS fallback (original logic; addon absent or errored) ----
    const currentFailures = (this.consecutiveModelFailures.get(model) || 0) + 1;
    this.consecutiveModelFailures.set(model, currentFailures);
    if (currentFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.modelUnhealthyUntil.set(model, Date.now() + CIRCUIT_UNHEALTHY_MS);
      console.warn(
        `[CircuitBreaker] Model ${model} has failed ${currentFailures} times consecutively. Marking as unhealthy for 60s.`,
      );
    }
  }

  // Native routing circuit breaker (crates/routing/src/napi.rs) — pure
  // transitions; the two state Maps above stay the only stored health state
  // and this layer only translates in/out. Each export is probed lazily on
  // first use per instance (modelled on semantic-dedup's cosineBatch probe);
  // a failed probe latches that export off for the instance and every caller
  // then runs the JS fallback above. A throw/malformed reply on a real call
  // likewise latches the export off — never a partial state write.

  private getNativeCircuitOnFailure(): RoutingCircuitOnFailureFn | null {
    if (this.nativeCircuitOnFailure === undefined) {
      this.nativeCircuitOnFailure = probeRoutingCircuitOnFailure(loadRoutingNative());
    }
    return this.nativeCircuitOnFailure;
  }

  private getNativeCircuitOnSuccess(): RoutingCircuitOnSuccessFn | null {
    if (this.nativeCircuitOnSuccess === undefined) {
      this.nativeCircuitOnSuccess = probeRoutingCircuitOnSuccess(loadRoutingNative());
    }
    return this.nativeCircuitOnSuccess;
  }

  private getNativeCheckCircuitOpen(): RoutingCheckCircuitOpenFn | null {
    if (this.nativeCheckCircuitOpen === undefined) {
      this.nativeCheckCircuitOpen = probeRoutingCheckCircuitOpen(loadRoutingNative());
    }
    return this.nativeCheckCircuitOpen;
  }

  private nativeCheckModelOpen(model: string): boolean | null {
    const fn = this.getNativeCheckCircuitOpen();
    if (!fn) return null;
    try {
      const raw = fn(JSON.stringify(toNativeState(this.consecutiveModelFailures.get(model) || 0, this.modelUnhealthyUntil.get(model) || 0, true)), Date.now());
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as NativeCircuitOpenCheck).isOpen !== 'boolean' ||
        !isValidNativeCircuitState((parsed as NativeCircuitOpenCheck).state) ||
        (parsed as NativeCircuitOpenCheck).state.circuit_state === 'halfopen'
      ) {
        throw new Error('malformed routingCheckCircuitOpen reply');
      }
      return (parsed as NativeCircuitOpenCheck).isOpen;
    } catch {
      this.nativeCheckCircuitOpen = null; // latch off for this instance
      return null;
    }
  }

  private nativeRecordModelSuccess(model: string): boolean {
    const fn = this.getNativeCircuitOnSuccess();
    if (!fn) return false;
    try {
      const raw = fn(JSON.stringify(toNativeState(this.consecutiveModelFailures.get(model) || 0, 0, false)), JSON.stringify(NATIVE_CIRCUIT_CONFIG));
      const parsed: unknown = JSON.parse(raw);
      if (!isValidNativeStateForMaps(parsed)) {
        throw new Error('malformed routingCircuitOnSuccess reply');
      }
      this.consecutiveModelFailures.set(model, parsed.consecutive_failures);
      if (parsed.circuit_opened_until > 0) {
        this.modelUnhealthyUntil.set(model, parsed.circuit_opened_until);
      } else {
        this.modelUnhealthyUntil.delete(model);
      }
      return true;
    } catch {
      this.nativeCircuitOnSuccess = null; // latch off for this instance
      return false;
    }
  }

  /** Returns the model failure count after the transition, or null. */
  private nativeRecordModelFailure(model: string): number | null {
    const fn = this.getNativeCircuitOnFailure();
    if (!fn) return null;
    try {
      const now = Date.now();
      const raw = fn(JSON.stringify(toNativeState(this.consecutiveModelFailures.get(model) || 0, 0, false)), now, JSON.stringify(NATIVE_CIRCUIT_CONFIG));
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as NativeFailureTransition).fired !== 'boolean' ||
        !isValidNativeStateForMaps((parsed as NativeFailureTransition).state)
      ) {
        throw new Error('malformed routingCircuitOnFailure reply');
      }
      const next = (parsed as NativeFailureTransition).state;
      this.consecutiveModelFailures.set(model, next.consecutive_failures);
      if (next.circuit_opened_until > 0) {
        this.modelUnhealthyUntil.set(model, next.circuit_opened_until);
      } else {
        this.modelUnhealthyUntil.delete(model);
      }
      return next.consecutive_failures;
    } catch {
      this.nativeCircuitOnFailure = null; // latch off for this instance
      return null;
    }
  }

  public close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    if (this.tiktokenEncoder?.free) {
      this.tiktokenEncoder.free();
    }
  }
}
