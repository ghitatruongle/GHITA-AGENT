/* eslint-disable @typescript-eslint/no-non-null-assertion -- non-null invariants are guaranteed by construction before access */

// Exponential backoff, circuit breaker, and dynamic chain reordering
//
// Native-first: pure, deterministic decisions (circuit-breaker transitions,
// backoff WITHOUT jitter, retryable-error classification, target scoring) are
// delegated to the `routing` napi addon (crates/routing/src/napi.rs). TS keeps
// all stateful/side-effecting work: the per-target health map, execute(fn),
// sleep, Math.random jitter, and the onFailover/onCircuitOpen callbacks. Every
// native call is wrapped in try/catch: addon absent or erroring → original JS
// logic runs unchanged.

import type { AIProviderType } from '@ghita/shared';
import { loadNative } from '@ghita/native-bridge';

// Circuit Breaker

/** Circuit breaker state for a single target (provider or model) */
export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerStatus {
  target: string;
  state: CircuitState;
  failureCount: number;
  successCount: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  openedUntil: number | null;
}

export interface CircuitBreakerConfig {
  /** Number of consecutive failures before opening the circuit (default: 3) */
  failureThreshold?: number;
  /** Time in ms the circuit stays open before entering half-open (default: 30_000) */
  openDurationMs?: number;
  /** Number of successful half-open probes to close the circuit (default: 1) */
  halfOpenProbes?: number;
  /** Success rate below which the circuit opens (0-1, default: 0 = disabled) */
  failureRateThreshold?: number;
  /** Minimum number of requests before failure rate is considered (default: 5) */
  minimumRequests?: number;
}

const DEFAULT_CB_CONFIG: Required<CircuitBreakerConfig> = {
  failureThreshold: 3,
  openDurationMs: 30_000,
  halfOpenProbes: 1,
  failureRateThreshold: 0,
  minimumRequests: 5,
};

// Retry Policy

export interface RetryPolicy {
  /** Maximum number of retry attempts (default: 2) */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff (default: 500) */
  baseDelayMs?: number;
  /** Maximum delay cap in ms (default: 10_000) */
  maxDelayMs?: number;
  /** Add random jitter to delay (default: true) */
  jitter?: boolean;
  /** HTTP status codes that are retryable (default: [429, 500, 502, 503, 504]) */
  retryableStatuses?: number[];
}

const DEFAULT_RETRY: Required<RetryPolicy> = {
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  jitter: true,
  retryableStatuses: [429, 500, 502, 503, 504],
};

// Fallback Target

/** A single entry in the fallback chain */
export interface FallbackTarget {
  id: string; // unique identifier (e.g. "openai:gpt-4o")
  provider: AIProviderType;
  model: string;
  /** Optional weight for priority ordering (higher = tried first, default 1) */
  weight?: number;
  /** Optional static cost estimate per 1k tokens (USD) */
  estimatedCostPer1k?: number;
}

// Fallback Execution

/** Result of executing through the fallback chain */
export interface FallbackResult<T> {
  result: T;
  target: FallbackTarget;
  attempts: AttemptRecord[];
  totalDurationMs: number;
}

/** Record of a single attempt against a target */
export interface AttemptRecord {
  target: FallbackTarget;
  success: boolean;
  durationMs: number;
  error?: string;
  retryCount: number;
}

// Configuration

export interface DynamicFallbackConfig {
  /** Ordered fallback chain (first = primary) */
  chain?: FallbackTarget[];
  /** Circuit breaker configuration */
  circuitBreaker?: CircuitBreakerConfig;
  /** Retry policy for individual attempts */
  retry?: RetryPolicy;
  /** Enable dynamic chain reordering based on recent success rates (default: true) */
  dynamicReorder?: boolean;
  /** Window size for success rate tracking (default: 20) */
  successWindow?: number;
  /** Emergency fallback target when all primary targets fail */
  emergencyTarget?: FallbackTarget;
  /** Callback invoked on each failover event */
  onFailover?: (from: FallbackTarget, to: FallbackTarget, error: Error) => void;
  /** Callback invoked when circuit opens */
  onCircuitOpen?: (target: string) => void;
}

// Internal: per-target health tracker

interface TargetHealth {
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  recentResults: boolean[]; // true=success, false=failure (bounded window)
  circuitState: CircuitState;
  circuitOpenedUntil: number;
  halfOpenSuccesses: number;
  lastFailureAt: number;
  lastSuccessAt: number;
}

// Native routing addon (crates/routing/src/napi.rs) — pure decision core
//
// JSON wire shapes mirror the Rust structs (snake_case). IMPORTANT: Rust
// serializes CircuitStateKind::HalfOpen as "halfopen" (#[serde(rename_all =
// "lowercase")]), NOT TS's 'half-open' — the converters below map between the
// two spellings (verified against the staged addon binary).

/** JS surface of the routing addon. All members optional: an older/absent
 * addon degrades each call site to its JS fallback. */
interface RoutingNativeLike {
  /** Exponential backoff WITHOUT jitter: min(base * 2^attempt, max). */
  routingCalculateBackoff?(attempt: number, baseDelayMs: number, maxDelayMs: number): number;
  /** Retryable classification: retryable status substring, or timeout/network keyword. */
  routingIsRetryableError?(message: string, retryableStatusesJson: string): boolean;
  /** Composite target score: open ⇒ -1, else rate*0.7 + (weight/10)*0.3. */
  routingTargetScore?(successRate: number, weight: number, circuitOpen: boolean): number;
  /** Failure transition → JSON {state, fired}. */
  routingCircuitOnFailure?(stateJson: string, nowMs: number, configJson: string): string;
  /** Success transition → new CircuitBreakerState JSON. */
  routingCircuitOnSuccess?(stateJson: string, configJson: string): string;
  /** Open check → JSON {isOpen, state} (state may flip Open→HalfOpen; isOpen is camelCase). */
  routingCheckCircuitOpen?(stateJson: string, nowMs: number): string;
}

// Audit T7 #2: positive-only cache (matches recommend.ts) — a transient
// loadNative failure must not kill the native path for the process lifetime.
let routingNative: RoutingNativeLike | null = null;

function getRoutingNative(): RoutingNativeLike | null {
  if (routingNative) return routingNative;
  try {
    const bridge = loadNative<RoutingNativeLike>(
      'routing',
      undefined as unknown as RoutingNativeLike,
    );
    if (bridge?.native && typeof bridge.impl === 'object') {
      routingNative = bridge.impl;
    }
  } catch {
    // addon absent/broken — re-probe next call
  }
  return routingNative;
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

/** Rust CircuitBreakerConfig (snake_case). */
interface NativeCircuitConfig {
  failure_threshold: number;
  open_duration_ms: number;
  half_open_probes: number;
  failure_rate_threshold: number;
  minimum_requests: number;
  success_window: number;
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

/** Defensive shape check before writing a native-computed state into the
 * health map (a malformed payload must fall back to JS, never corrupt state). */
function isValidNativeCircuitState(s: unknown): s is NativeCircuitState {
  if (typeof s !== 'object' || s === null) return false;
  const o = s as Record<string, unknown>;
  return (
    typeof o.consecutive_failures === 'number' &&
    typeof o.total_failures === 'number' &&
    typeof o.total_successes === 'number' &&
    Array.isArray(o.recent_results) &&
    (o.circuit_state === 'closed' ||
      o.circuit_state === 'open' ||
      o.circuit_state === 'halfopen') &&
    typeof o.circuit_opened_until === 'number' &&
    typeof o.half_open_successes === 'number'
  );
}

function toNativeCircuitState(h: TargetHealth): NativeCircuitState {
  return {
    consecutive_failures: h.consecutiveFailures,
    total_failures: h.totalFailures,
    total_successes: h.totalSuccesses,
    recent_results: [...h.recentResults],
    circuit_state: h.circuitState === 'half-open' ? 'halfopen' : h.circuitState,
    circuit_opened_until: h.circuitOpenedUntil,
    half_open_successes: h.halfOpenSuccesses,
  };
}

/** Write a native-computed state back into the TS health map. Display-only
 * lastFailureAt/lastSuccessAt are owned by TS (getCircuitStatus) and are NOT
 * part of the Rust state — left untouched here. */
function applyNativeCircuitState(h: TargetHealth, next: NativeCircuitState): void {
  h.consecutiveFailures = next.consecutive_failures;
  h.totalFailures = next.total_failures;
  h.totalSuccesses = next.total_successes;
  h.recentResults = [...next.recent_results];
  h.circuitState = next.circuit_state === 'halfopen' ? 'half-open' : next.circuit_state;
  h.halfOpenSuccesses = next.half_open_successes;
  h.circuitOpenedUntil = next.circuit_opened_until;
}

// DynamicFallbackRouter

export class DynamicFallbackRouter {
  private chain: FallbackTarget[];
  private cbConfig: Required<CircuitBreakerConfig>;
  private retryConfig: Required<RetryPolicy>;
  private dynamicReorder: boolean;
  private successWindow: number;
  private emergencyTarget: FallbackTarget | null;
  private onFailover?: DynamicFallbackConfig['onFailover'];
  private onCircuitOpen?: DynamicFallbackConfig['onCircuitOpen'];

  /** Per-target health tracking */
  private health = new Map<string, TargetHealth>();

  constructor(config: DynamicFallbackConfig = {}) {
    this.chain = config.chain ?? [];
    this.cbConfig = { ...DEFAULT_CB_CONFIG, ...config.circuitBreaker };
    this.retryConfig = { ...DEFAULT_RETRY, ...config.retry };
    this.dynamicReorder = config.dynamicReorder ?? true;
    this.successWindow = config.successWindow ?? 20;
    this.emergencyTarget = config.emergencyTarget ?? null;
    this.onFailover = config.onFailover;
    this.onCircuitOpen = config.onCircuitOpen;
  }

  // Chain Management
  
  /** Set the full fallback chain */
  setChain(chain: FallbackTarget[]): void {
    this.chain = [...chain];
  }

  /** Add a target to the chain */
  addTarget(target: FallbackTarget): void {
    this.chain.push(target);
  }

  /** Remove a target from the chain by id */
  removeTarget(id: string): boolean {
    const idx = this.chain.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.chain.splice(idx, 1);
    return true;
  }

  /** Get the current chain (possibly reordered) */
  getChain(): FallbackTarget[] {
    if (this.dynamicReorder) return this.reorderChain();
    return [...this.chain];
  }

  /** Set the emergency fallback target */
  setEmergencyTarget(target: FallbackTarget): void {
    this.emergencyTarget = target;
  }

  // Execution with Fallback
  
  /**
   * Execute a function through the fallback chain.
   * Tries each target in order, with retries and circuit breaking.
   */
  async execute<T>(fn: (target: FallbackTarget) => Promise<T>): Promise<FallbackResult<T>> {
    const startTime = Date.now();
    const activeChain = this.getChain();
    const attempts: AttemptRecord[] = [];

    for (let i = 0; i < activeChain.length; i++) {
      const target = activeChain[i];
      if (!target) continue;

      // Check circuit breaker
      if (this.isCircuitOpen(target.id)) {
        attempts.push({
          target,
          success: false,
          durationMs: 0,
          error: `Circuit open for ${target.id}`,
          retryCount: 0,
        });
        continue;
      }

      // Try this target with retries
      const attemptResult = await this.executeWithRetry(fn, target);
      attempts.push(...attemptResult.attempts);

      if (attemptResult.success) {
        return {
          result: attemptResult.value!,
          target,
          attempts,
          totalDurationMs: Date.now() - startTime,
        };
      }

      // Notify failover callback
      const nextTarget = activeChain[i + 1];
      if (nextTarget && this.onFailover && attemptResult.lastError) {
        this.onFailover(target, nextTarget, attemptResult.lastError);
      }
    }

    // All primary targets exhausted — try emergency target
    if (this.emergencyTarget) {
      const emergencyResult = await this.executeWithRetry(fn, this.emergencyTarget);
      attempts.push(...emergencyResult.attempts);

      if (emergencyResult.success) {
        return {
          result: emergencyResult.value!,
          target: this.emergencyTarget,
          attempts,
          totalDurationMs: Date.now() - startTime,
        };
      }
    }

    // Total failure
    const lastError =
      attempts.length > 0
        ? (attempts[attempts.length - 1]?.error ?? 'Unknown error')
        : 'No targets in fallback chain';

    throw new Error(
      `[DynamicFallback] All ${attempts.length} attempts across ${activeChain.length} targets failed. Last error: ${lastError}`,
    );
  }

  // Circuit Breaker
  
  /** Check if a target's circuit is currently open */
  isCircuitOpen(targetId: string): boolean {
    const h = this.health.get(targetId);
    if (!h) return false;

    // Native-first: Rust evaluates the open window and may flip Open →
    // HalfOpen (resetting probes); TS writes the new state back into the map.
    const checked = this.nativeCheckCircuitOpen(h);
    if (checked) {
      applyNativeCircuitState(h, checked.state);
      return checked.isOpen;
    }

    // ---- JS fallback (original logic; addon absent or errored) ----
    if (h.circuitState === 'open') {
      if (Date.now() >= h.circuitOpenedUntil) {
        // Transition to half-open
        h.circuitState = 'half-open';
        h.halfOpenSuccesses = 0;
        return false;
      }
      return true;
    }

    return false;
  }

  /** Get circuit breaker status for all tracked targets */
  getCircuitStatus(): CircuitBreakerStatus[] {
    const statuses: CircuitBreakerStatus[] = [];
    const now = Date.now();

    for (const [target, h] of this.health) {
      let state: CircuitState = h.circuitState;
      if (state === 'open' && now >= h.circuitOpenedUntil) {
        state = 'half-open';
      }

      statuses.push({
        target,
        state,
        failureCount: h.consecutiveFailures,
        successCount: h.totalSuccesses,
        lastFailureAt: h.lastFailureAt || null,
        lastSuccessAt: h.lastSuccessAt || null,
        openedUntil: h.circuitState === 'open' ? h.circuitOpenedUntil : null,
      });
    }

    return statuses;
  }

  /** Manually reset a target's circuit breaker */
  resetCircuit(targetId: string): void {
    const h = this.health.get(targetId);
    if (h) {
      h.circuitState = 'closed';
      h.consecutiveFailures = 0;
      h.circuitOpenedUntil = 0;
      h.halfOpenSuccesses = 0;
    }
  }

  /** Reset all circuit breakers */
  resetAllCircuits(): void {
    for (const h of this.health.values()) {
      h.circuitState = 'closed';
      h.consecutiveFailures = 0;
      h.circuitOpenedUntil = 0;
      h.halfOpenSuccesses = 0;
    }
  }

  // Health Reporting
  
  /** Report a successful request to a target */
  reportSuccess(targetId: string): void {
    const h = this.getOrCreateHealth(targetId);

    // Native-first: Rust computes the pure transition (counters, recent-results
    // window, half-open → closed); TS keeps the map + display timestamps.
    const next = this.nativeCircuitOnSuccess(h);
    if (next) {
      applyNativeCircuitState(h, next);
      h.lastSuccessAt = Date.now();
      return;
    }

    // ---- JS fallback (original logic; addon absent or errored) ----
    h.totalSuccesses++;
    h.lastSuccessAt = Date.now();
    h.consecutiveFailures = 0;

    // Update recent results window
    h.recentResults.push(true);
    if (h.recentResults.length > this.successWindow) h.recentResults.shift();

    // Half-open → closed transition
    if (h.circuitState === 'half-open') {
      h.halfOpenSuccesses++;
      if (h.halfOpenSuccesses >= this.cbConfig.halfOpenProbes) {
        h.circuitState = 'closed';
      }
    }
  }

  /** Report a failed request to a target */
  reportFailure(targetId: string): void {
    const h = this.getOrCreateHealth(targetId);
    const now = Date.now();

    // Native-first: Rust computes the pure transition (counters, window,
    // closed → open on threshold, half-open → reopen) plus whether the
    // onCircuitOpen callback should fire. The callback itself stays in TS.
    const transition = this.nativeCircuitOnFailure(h, now);
    if (transition) {
      applyNativeCircuitState(h, transition.state);
      h.lastFailureAt = now;
      if (transition.fired) this.onCircuitOpen?.(targetId);
      return;
    }

    // ---- JS fallback (original logic; addon absent or errored) ----
    h.totalFailures++;
    h.consecutiveFailures++;
    h.lastFailureAt = Date.now();

    // Update recent results window
    h.recentResults.push(false);
    if (h.recentResults.length > this.successWindow) h.recentResults.shift();

    // Check if circuit should open
    if (h.circuitState === 'closed' && h.consecutiveFailures >= this.cbConfig.failureThreshold) {
      h.circuitState = 'open';
      h.circuitOpenedUntil = Date.now() + this.cbConfig.openDurationMs;
      this.onCircuitOpen?.(targetId);
    }

    // Half-open failure → reopen
    if (h.circuitState === 'half-open') {
      h.circuitState = 'open';
      h.circuitOpenedUntil = Date.now() + this.cbConfig.openDurationMs;
      this.onCircuitOpen?.(targetId);
    }
  }

  /** Get success rate for a target (0-1, returns 1.0 if no data) */
  getSuccessRate(targetId: string): number {
    const h = this.health.get(targetId);
    if (!h || h.recentResults.length === 0) return 1.0;
    const successes = h.recentResults.filter(Boolean).length;
    return successes / h.recentResults.length;
  }

  // Private: retry logic
  
  private async executeWithRetry<T>(
    fn: (target: FallbackTarget) => Promise<T>,
    target: FallbackTarget,
  ): Promise<{ success: boolean; value?: T; attempts: AttemptRecord[]; lastError?: Error }> {
    const attempts: AttemptRecord[] = [];

    for (let attempt = 0; attempt <= this.retryConfig.maxRetries; attempt++) {
      const start = Date.now();
      try {
        const value = await fn(target);
        const durationMs = Date.now() - start;

        this.reportSuccess(target.id);
        attempts.push({ target, success: true, durationMs, retryCount: attempt });

        return { success: true, value, attempts };
      } catch (err: unknown) {
        const durationMs = Date.now() - start;
        const error = err instanceof Error ? err : new Error(String(err));
        const isRetryable = this.isRetryableError(error);

        attempts.push({
          target,
          success: false,
          durationMs,
          error: error.message,
          retryCount: attempt,
        });

        // Don't retry non-retryable errors
        if (!isRetryable || attempt >= this.retryConfig.maxRetries) {
          this.reportFailure(target.id);
          return { success: false, attempts, lastError: error };
        }

        // Exponential backoff with optional jitter
        const delay = this.calculateBackoff(attempt);
        await this.sleep(delay);
      }
    }

    // Should not reach here, but safety net
    this.reportFailure(target.id);
    return { success: false, attempts };
  }

  private isRetryableError(error: Error): boolean {
    // Native-first: pure substring/keyword classification over the message.
    const routing = getRoutingNative();
    if (routing?.routingIsRetryableError) {
      try {
        const v = routing.routingIsRetryableError(
          error.message,
          JSON.stringify(this.retryConfig.retryableStatuses),
        );
        if (typeof v === 'boolean') return v;
      } catch {
        // native error → JS fallback
      }
    }

    // ---- JS fallback (original logic) ----
    const msg = error.message.toLowerCase();
    for (const status of this.retryConfig.retryableStatuses) {
      if (msg.includes(String(status))) return true;
    }
    // Also retry on timeout and network errors
    if (msg.includes('timeout') || msg.includes('econnrefused') || msg.includes('enotfound')) {
      return true;
    }
    return false;
  }

  private calculateBackoff(attempt: number): number {
    // Native-first: Rust computes min(base * 2^attempt, max) — WITHOUT jitter.
    const capped = this.computeBackoffCapped(attempt);
    if (this.retryConfig.jitter) {
      // Full jitter: random between 0 and capped. Math.random is
      // non-deterministic and stays in TS (Rust must remain parity-testable).
      return Math.floor(Math.random() * capped);
    }
    return capped;
  }

  private computeBackoffCapped(attempt: number): number {
    const routing = getRoutingNative();
    if (routing?.routingCalculateBackoff) {
      try {
        const v = routing.routingCalculateBackoff(
          attempt,
          this.retryConfig.baseDelayMs,
          this.retryConfig.maxDelayMs,
        );
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
      } catch {
        // native error → JS fallback
      }
    }

    // ---- JS fallback (original logic) ----
    const expDelay = this.retryConfig.baseDelayMs * Math.pow(2, attempt);
    return Math.min(expDelay, this.retryConfig.maxDelayMs);
  }

  // Private: dynamic chain reordering
  
  private reorderChain(): FallbackTarget[] {
    const now = Date.now();
    return [...this.chain].sort((a, b) => {
      const scoreA = this.targetScore(a, now);
      const scoreB = this.targetScore(b, now);
      return scoreB - scoreA; // Higher score first
    });
  }

  /** Compute a composite score for a target (higher = better) */
  private targetScore(target: FallbackTarget, _now: number): number {
    const h = this.health.get(target.id);

    // If circuit is open, push to end. TS reads the health map directly (no
    // state flip — matches the original non-mutating check) and passes the
    // flag to Rust, which owns the scoring formula.
    const circuitOpen =
      h !== undefined && h.circuitState === 'open' && Date.now() < h.circuitOpenedUntil;
    const successRate = this.getSuccessRate(target.id);
    const weight = target.weight ?? 1;

    // Native-first: pure composite score (open ⇒ -1, else rate*0.7 + (weight/10)*0.3).
    const routing = getRoutingNative();
    if (routing?.routingTargetScore) {
      try {
        const v = routing.routingTargetScore(successRate, weight, circuitOpen);
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // native error → JS fallback
      }
    }

    if (circuitOpen) return -1;

    // ---- JS fallback (original logic): 70% success rate + 30% weight (normalized) ----
    return successRate * 0.7 + (weight / 10) * 0.3;
  }

  // Helpers
  
  /** CircuitBreakerConfig in the Rust snake_case wire shape. */
  private nativeCircuitConfig(): NativeCircuitConfig {
    return {
      failure_threshold: this.cbConfig.failureThreshold,
      open_duration_ms: this.cbConfig.openDurationMs,
      half_open_probes: this.cbConfig.halfOpenProbes,
      failure_rate_threshold: this.cbConfig.failureRateThreshold,
      minimum_requests: this.cbConfig.minimumRequests,
      success_window: this.successWindow,
    };
  }

  /** Native routingCircuitOnSuccess; null when the addon is absent or the
   * call fails / returns an unexpected shape (→ JS fallback). */
  private nativeCircuitOnSuccess(h: TargetHealth): NativeCircuitState | null {
    const routing = getRoutingNative();
    if (!routing?.routingCircuitOnSuccess) return null;
    try {
      const raw = routing.routingCircuitOnSuccess(
        JSON.stringify(toNativeCircuitState(h)),
        JSON.stringify(this.nativeCircuitConfig()),
      );
      const parsed: unknown = JSON.parse(raw);
      return isValidNativeCircuitState(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Native routingCircuitOnFailure; null on absent addon / error / bad shape. */
  private nativeCircuitOnFailure(h: TargetHealth, now: number): NativeFailureTransition | null {
    const routing = getRoutingNative();
    if (!routing?.routingCircuitOnFailure) return null;
    try {
      const raw = routing.routingCircuitOnFailure(
        JSON.stringify(toNativeCircuitState(h)),
        now,
        JSON.stringify(this.nativeCircuitConfig()),
      );
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as NativeFailureTransition).fired === 'boolean' &&
        isValidNativeCircuitState((parsed as NativeFailureTransition).state)
      ) {
        return parsed as NativeFailureTransition;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Native routingCheckCircuitOpen; null on absent addon / error / bad shape. */
  private nativeCheckCircuitOpen(h: TargetHealth): NativeCircuitOpenCheck | null {
    const routing = getRoutingNative();
    if (!routing?.routingCheckCircuitOpen) return null;
    try {
      const raw = routing.routingCheckCircuitOpen(
        JSON.stringify(toNativeCircuitState(h)),
        Date.now(),
      );
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as NativeCircuitOpenCheck).isOpen === 'boolean' &&
        isValidNativeCircuitState((parsed as NativeCircuitOpenCheck).state)
      ) {
        return parsed as NativeCircuitOpenCheck;
      }
      return null;
    } catch {
      return null;
    }
  }

  private getOrCreateHealth(targetId: string): TargetHealth {
    let h = this.health.get(targetId);
    if (!h) {
      h = {
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        recentResults: [],
        circuitState: 'closed',
        circuitOpenedUntil: 0,
        halfOpenSuccesses: 0,
        lastFailureAt: 0,
        lastSuccessAt: 0,
      };
      this.health.set(targetId, h);
    }
    return h;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
