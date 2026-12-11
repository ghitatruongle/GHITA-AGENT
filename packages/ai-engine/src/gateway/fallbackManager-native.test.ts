// Native routing-circuit wiring for FallbackManager (modelled on ingest's
// retrieval-cosine-native.test.ts):
// - with a contract-correct routing fake registered, circuit behaviour
//   (3 consecutive failures ⇒ unhealthy for 60s, success resets, re-arm on
//   further failures while unhealthy) equals the pure-JS path exactly —
//   including the half-open trap: an expired window must NOT become a
//   half-open probe state (this class has none);
// - with the circuit exports absent/throwing/malformed, results are still
//   the JS ones, and a malformed reply on a real call latches that export
//   off for the instance (later calls skip native entirely).
// The fake mirrors crates/routing/src/fallback.rs transitions; the real
// addon is never required (CI-safe either way). FallbackManager still opens
// an in-memory better-sqlite3 DB in its constructor, exactly like the
// existing tests in packages/ai-engine/tests/.

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { FallbackManager } from './fallbackManager.js';
import type { ChatResponse } from '../types.js';

interface FakeCircuitState {
  consecutive_failures: number;
  total_failures: number;
  total_successes: number;
  recent_results: boolean[];
  circuit_state: 'closed' | 'open' | 'halfopen';
  circuit_opened_until: number;
  half_open_successes: number;
}

interface FakeCircuitConfig {
  failure_threshold: number;
  open_duration_ms: number;
  half_open_probes: number;
  failure_rate_threshold: number;
  minimum_requests: number;
  success_window: number;
}

// Port of crates/routing/src/fallback.rs (on_failure/on_success/
// check_circuit_open), including the Open→HalfOpen flip on expiry.
function routingFake() {
  const onFailure = (stateJson: string, nowMs: number, configJson: string): string => {
    const state = JSON.parse(stateJson) as FakeCircuitState;
    const cfg = JSON.parse(configJson) as FakeCircuitConfig;
    state.total_failures += 1;
    state.consecutive_failures += 1;
    state.recent_results.push(false);
    if (state.recent_results.length > cfg.success_window) state.recent_results.shift();
    let fired = false;
    if (state.circuit_state === 'closed' && state.consecutive_failures >= cfg.failure_threshold) {
      state.circuit_state = 'open';
      state.circuit_opened_until = nowMs + cfg.open_duration_ms;
      fired = true;
    }
    if (state.circuit_state === 'halfopen') {
      state.circuit_state = 'open';
      state.circuit_opened_until = nowMs + cfg.open_duration_ms;
      fired = true;
    }
    return JSON.stringify({ state, fired });
  };
  const onSuccess = (stateJson: string, configJson: string): string => {
    const state = JSON.parse(stateJson) as FakeCircuitState;
    const cfg = JSON.parse(configJson) as FakeCircuitConfig;
    state.total_successes += 1;
    state.consecutive_failures = 0;
    state.recent_results.push(true);
    if (state.recent_results.length > cfg.success_window) state.recent_results.shift();
    if (state.circuit_state === 'halfopen') {
      state.half_open_successes += 1;
      if (state.half_open_successes >= cfg.half_open_probes) state.circuit_state = 'closed';
    }
    return JSON.stringify(state);
  };
  const checkOpen = (stateJson: string, nowMs: number): string => {
    const state = JSON.parse(stateJson) as FakeCircuitState;
    if (state.circuit_state === 'open') {
      if (nowMs >= state.circuit_opened_until) {
        state.circuit_state = 'halfopen';
        state.half_open_successes = 0;
        return JSON.stringify({ isOpen: false, state });
      }
      return JSON.stringify({ isOpen: true, state });
    }
    return JSON.stringify({ isOpen: false, state });
  };
  return { routingCircuitOnFailure: onFailure, routingCircuitOnSuccess: onSuccess, routingCheckCircuitOpen: checkOpen };
}

const budgetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghita-fallback-native-'));
const budgetConfigPath = path.join(budgetDir, 'budget.yaml');
fs.writeFileSync(
  budgetConfigPath,
  `budget:\n  max_cost_per_session: 1.0\n  max_cost_per_day: 5.0\n  alert_threshold_percent: 50.0\n`,
  'utf-8',
);

interface ManagerInternals {
  consecutiveModelFailures: Map<string, number>;
  modelUnhealthyUntil: Map<string, number>;
}

function makeManager(): FallbackManager {
  return new FallbackManager({
    dbPath: ':memory:',
    budgetConfigPath,
    fallbackChain: ['model-a', 'model-b'],
  });
}

function okResponse(model: string): ChatResponse {
  return {
    content: `ok from ${model}`,
    model,
    provider: 'test',
    usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    finishReason: 'stop',
  } as ChatResponse;
}

// Drives one manager through a fixed scenario: model-a fails `failures`
// times (model-b succeeds and returns), then — still inside the window —
// model-b is forced to fail too so model-a gets attempted again (via the
// all-unhealthy fallback chain) and must re-arm its 60s window on that
// failure; after +59s it must still be bypassed, after +61s tried again.
async function runScenario(manager: FallbackManager) {
  const internals = manager as unknown as ManagerInternals;
  let aFails = true;
  const callFn = vi.fn(async (model: string): Promise<ChatResponse> => {
    if (model === 'model-a' && aFails) throw new Error('model-a boom');
    return okResponse(model);
  });
  const callBFails = vi.fn(async (model: string): Promise<ChatResponse> => {
    if (model === 'model-b') throw new Error('model-b boom');
    return okResponse(model);
  });
  const triedA = () => callFn.mock.calls.some((c) => c[0] === 'model-a');

  // 3 failures of A (B succeeds) ⇒ exactly 60s unhealthy from the 3rd fail.
  let fakeTime = 1_000_000;
  const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeTime);
  try {
    await manager.executeWithFailover(callFn, []);
    await manager.executeWithFailover(callFn, []);
    await manager.executeWithFailover(callFn, []);
    const failuresAfter3 = internals.consecutiveModelFailures.get('model-a');
    const untilAfter3 = internals.modelUnhealthyUntil.get('model-a');

    // 4th call: A bypassed entirely.
    callFn.mockClear();
    await manager.executeWithFailover(callFn, []);
    const bypassedWithinWindow = !triedA();

    // Inside A's window, fail B 3× too (A is filtered; the emergency Ollama
    // call succeeds so each execute resolves). Now BOTH models are
    // unhealthy, so the next execute falls back to the full chain and A is
    // attempted again — its 4th failure must RE-ARM the window (the JS
    // semantics the Rust 'open' state must not suppress). B then succeeds
    // in that same execute, which resets B healthy.
    fakeTime += 30_000;
    await manager.executeWithFailover(callBFails, []);
    await manager.executeWithFailover(callBFails, []);
    await manager.executeWithFailover(callBFails, []);
    await manager.executeWithFailover(callFn, []);
    const untilAfter4 = internals.modelUnhealthyUntil.get('model-a');

    // 59s after the re-arm A is still bypassed; 61s after it is tried again.
    fakeTime += 59_000;
    callFn.mockClear();
    await manager.executeWithFailover(callFn, []);
    const bypassedAt59sAfterRearm = !triedA();
    fakeTime += 2_000;
    callFn.mockClear();
    await manager.executeWithFailover(callFn, []);
    const triedAfterExpiry = triedA();

    // A success resets the counter and clears any window. Note the abuse
    // above already drove A to 5 consecutive failures (3 + re-arm via the
    // all-unhealthy chain + the post-expiry attempt at fakeTime 1_091_000
    // joins consecutively), so this success execute must run A again and
    // the reset is observed after it. The triedAfterExpiry probe at
    // 1_091_000 itself is the 5th failure (A fails, B succeeds) — verify
    // the counter trajectory explicitly instead of assuming a reset that
    // never had a succeeding A call.
    const failuresAfterExpiry = internals.consecutiveModelFailures.get('model-a');
    // That post-expiry attempt was A's 5th consecutive failure, which itself
    // re-armed the window to fakeTime+60s. Advance past it so the reset
    // execute actually reaches model-a (otherwise A is filtered out and
    // model-b answers, leaving the counter at 5).
    fakeTime += 61_000;
    aFails = false;
    await manager.executeWithFailover(callFn, []);
    const reset = {
      failures: internals.consecutiveModelFailures.get('model-a'),
      unhealthyUntil: internals.modelUnhealthyUntil.get('model-a'),
    };

    return { failuresAfter3, untilAfter3, bypassedWithinWindow, untilAfter4, bypassedAt59sAfterRearm, triedAfterExpiry, failuresAfterExpiry, reset };
  } finally {
    dateSpy.mockRestore();
  }
}

afterEach(() => {
  unregisterNative('routing');
  vi.restoreAllMocks();
});

describe('FallbackManager native routing circuit', () => {
  it('matches the JS path exactly when the routing circuit fake is present', async () => {
    const jsManager = makeManager();
    const js = await runScenario(jsManager);
    jsManager.close();

    registerNative('routing', routingFake() as never);
    const nativeManager = makeManager();
    const native = await runScenario(nativeManager);
    nativeManager.close();

    expect(native).toEqual(js);

    // The exact JS semantics, pinned (not just JS == native):
    expect(js.failuresAfter3).toBe(3);
    expect(js.untilAfter3).toBe(1_000_000 + 60_000); // 3rd failure at fakeTime 1_000_000
    expect(js.bypassedWithinWindow).toBe(true);
    expect(js.untilAfter4).toBe(1_030_000 + 60_000); // re-armed at fakeTime 1_030_000 (B-fail phase), not the original window
    expect(js.bypassedAt59sAfterRearm).toBe(true);
    expect(js.triedAfterExpiry).toBe(true);
    // Post-expiry attempt is A's 5th consecutive failure (3 initial + the
    // re-arm attempt inside the both-unhealthy execute + this one).
    expect(js.failuresAfterExpiry).toBe(5);
    expect(js.reset.failures).toBe(0);
    expect(js.reset.unhealthyUntil).toBeUndefined();
  });

  it('probes each circuit export once per instance, then one call per transition', async () => {
    const fake = routingFake();
    const spies = {
      routingCircuitOnFailure: vi.fn(fake.routingCircuitOnFailure),
      routingCircuitOnSuccess: vi.fn(fake.routingCircuitOnSuccess),
      routingCheckCircuitOpen: vi.fn(fake.routingCheckCircuitOpen),
    };
    registerNative('routing', spies as never);
    const manager = makeManager();
    try {
      const callFn = vi.fn(async (model: string): Promise<ChatResponse> => okResponse(model));
      await manager.executeWithFailover(callFn, []);
      // Probe is lazy on FIRST USE of each export: with an all-success
      // execute, routingCircuitOnFailure is never probed at all (its
      // getter is only called from recordModelFailure). The other two
      // exports probe on first use: check = probe(2) + 2 real chain
      // checks; success = probe(1) + 1 real transition.
      expect(spies.routingCheckCircuitOpen).toHaveBeenCalledTimes(4); // probe(2 calls: open+expired) + 2 real
      expect(spies.routingCircuitOnSuccess).toHaveBeenCalledTimes(2); // probe + 1 real
      expect(spies.routingCircuitOnFailure).toHaveBeenCalledTimes(0); // never used -> never probed
      await manager.executeWithFailover(callFn, []);
      expect(spies.routingCheckCircuitOpen).toHaveBeenCalledTimes(6); // cached probe; +2 real
      expect(spies.routingCircuitOnSuccess).toHaveBeenCalledTimes(3); // cached probe; +1 real
      expect(spies.routingCircuitOnFailure).toHaveBeenCalledTimes(0); // still untouched
    } finally {
      manager.close();
    }
  });

  it('passes the 60s cooldown through the config (Rust default is 30s)', async () => {
    const fake = routingFake();
    const seenConfigs: string[] = [];
    registerNative('routing', {
      routingCircuitOnFailure: (s: string, now: number, c: string) => {
        seenConfigs.push(c);
        return fake.routingCircuitOnFailure(s, now, c);
      },
      routingCircuitOnSuccess: fake.routingCircuitOnSuccess,
      routingCheckCircuitOpen: fake.routingCheckCircuitOpen,
    } as never);
    const manager = makeManager();
    try {
      const fail = vi.fn(async (model: string): Promise<ChatResponse> => {
        if (model === 'model-a') throw new Error('model-a boom');
        return okResponse(model);
      });
      await manager.executeWithFailover(fail, []);
      expect(seenConfigs.length).toBeGreaterThan(0);
      const cfg = JSON.parse(seenConfigs[seenConfigs.length - 1] ?? '{}') as FakeCircuitConfig;
      expect(cfg.failure_threshold).toBe(3);
      expect(cfg.open_duration_ms).toBe(60_000);
    } finally {
      manager.close();
    }
  });

  it('falls back to JS when the circuit exports are absent from the addon', async () => {
    const jsManager = makeManager();
    const js = await runScenario(jsManager);
    jsManager.close();

    registerNative('routing', {} as never);
    const noCircuitManager = makeManager();
    const noCircuit = await runScenario(noCircuitManager);
    noCircuitManager.close();

    expect(noCircuit).toEqual(js);
  });

  it('falls back to JS and latches off when a real native call throws', async () => {
    const jsManager = makeManager();
    const js = await runScenario(jsManager);
    jsManager.close();

    const fake = routingFake();
    let failureCalls = 0;
    const throwingOnFailure = (s: string, now: number, c: string): string => {
      failureCalls += 1;
      if (failureCalls > 1) throw new Error('addon boom'); // probe (call 1) passes
      return fake.routingCircuitOnFailure(s, now, c);
    };
    registerNative('routing', {
      routingCircuitOnFailure: throwingOnFailure,
      routingCircuitOnSuccess: fake.routingCircuitOnSuccess,
      routingCheckCircuitOpen: fake.routingCheckCircuitOpen,
    } as never);
    const manager = makeManager();
    const result = await runScenario(manager);
    expect(result).toEqual(js);
    // Latched: later failures never call the native export again.
    const callsAfterLatch = failureCalls;
    expect(callsAfterLatch).toBe(2); // probe + first real call
    manager.close();
  });

  it('falls back to JS and latches off when a real native reply is malformed', async () => {
    const jsManager = makeManager();
    const js = await runScenario(jsManager);
    jsManager.close();

    const fake = routingFake();
    let successCalls = 0;
    const malformedOnSuccess = (s: string, c: string): string => {
      successCalls += 1;
      if (successCalls > 1) return '{"consecutive_failures":"oops"}'; // probe (call 1) passes
      return fake.routingCircuitOnSuccess(s, c);
    };
    registerNative('routing', {
      routingCircuitOnFailure: fake.routingCircuitOnFailure,
      routingCircuitOnSuccess: malformedOnSuccess,
      routingCheckCircuitOpen: fake.routingCheckCircuitOpen,
    } as never);
    const manager = makeManager();
    const result = await runScenario(manager);
    expect(result).toEqual(js);
    expect(successCalls).toBe(2); // probe + first real call, then latched off
    manager.close();
  });

  it('rejects half-open native output instead of adopting a half-open state', async () => {
    // A fake whose check-open flips an expired Open to 'halfopen' — exactly
    // what the real addon does — must never be adopted by this class (its
    // expired window is simply healthy). Encoding open-checks as 'closed'
    // when expired keeps the real addon out of that branch; here a fake
    // that always answers half-open must fail validation and fall to JS.
    const jsManager = makeManager();
    const js = await runScenario(jsManager);
    jsManager.close();

    const fake = routingFake();
    registerNative('routing', {
      routingCircuitOnFailure: fake.routingCircuitOnFailure,
      routingCircuitOnSuccess: fake.routingCircuitOnSuccess,
      routingCheckCircuitOpen: (s: string, now: number): string => {
        const parsed = JSON.parse(fake.routingCheckCircuitOpen(s, now)) as {
          isOpen: boolean;
          state: FakeCircuitState;
        };
        parsed.state.circuit_state = 'halfopen';
        return JSON.stringify(parsed);
      },
    } as never);
    const manager = makeManager();
    const result = await runScenario(manager);
    expect(result).toEqual(js);
    manager.close();
  });
});
