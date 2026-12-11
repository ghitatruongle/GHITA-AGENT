//! Port of the `DynamicFallbackRouter` DECISION CORE from
//! `packages/ai-engine/src/router/fallback.ts`: circuit-breaker state
//! transitions, exponential backoff, retryable-error classification, and
//! fallback-chain target scoring.
//!
//! SCOPE — what moves to Rust vs stays in TS:
//! - RUST (this module): the pure, deterministic decision logic. Circuit
//!   transitions are modelled as functions over an explicit `CircuitBreakerState`
//!   (TS owns the per-target state map and passes `now_ms` in, so the Rust side
//!   stays stateless and parity-testable). Backoff, retryable-error matching,
//!   target scoring, success-rate are pure.
//! - TS (stays): `execute(fn)` (calls the real async LLM request), `sleep`,
//!   `Math.random` jitter (non-deterministic), the health-map storage, and the
//!   onFailover/onCircuitOpen callbacks. TS calls into Rust for each decision.
//!
//! Parity notes (verified against fallback.ts):
//! - on_failure mirrors reportFailure (:352-375): closed && consecutive >=
//!   failureThreshold ⇒ open; half-open ⇒ open; both fire onCircuitOpen.
//! - on_success mirrors reportSuccess (:332-349): reset consecutive; half-open
//!   ⇒ halfOpenSuccesses++, close when >= halfOpenProbes.
//! - check_circuit_open mirrors isCircuitOpen (:266-281): open && now >=
//!   openedUntil ⇒ transition to half-open (reset probes), return false.
//! - calculate_backoff mirrors :445-453 WITHOUT jitter (jitter needs
//!   Math.random → TS): min(base * 2^attempt, max).
//! - is_retryable_error mirrors :433-443: message contains a retryable status
//!   code, or timeout/econnrefused/enotfound.
//! - target_score mirrors :467-480: open ⇒ -1; else successRate*0.7 +
//!   (weight/10)*0.3.
//! - success_rate mirrors :378-383: empty window ⇒ 1.0; else successes/total.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CircuitStateKind {
    Closed,
    Open,
    HalfOpen,
}

/// CircuitBreakerConfig (fallback.ts:22-41). Defaults: failureThreshold 3,
/// openDurationMs 30000, halfOpenProbes 1, failureRateThreshold 0 (disabled),
/// minimumRequests 5. successWindow defaults to 20 (DynamicFallbackConfig).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CircuitBreakerConfig {
    pub failure_threshold: u32,
    pub open_duration_ms: i64,
    pub half_open_probes: u32,
    #[serde(default)]
    pub failure_rate_threshold: f64,
    #[serde(default)]
    pub minimum_requests: u32,
    #[serde(default = "default_success_window")]
    pub success_window: usize,
}

fn default_success_window() -> usize {
    20
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            failure_threshold: 3,
            open_duration_ms: 30_000,
            half_open_probes: 1,
            failure_rate_threshold: 0.0,
            minimum_requests: 5,
            success_window: 20,
        }
    }
}

/// Per-target breaker state (mirrors the internal TargetHealth, fallback.ts:121-131,
/// minus the display-only lastSuccessAt/lastFailureAt which TS tracks for
/// getCircuitStatus). TS owns the map of these; Rust computes transitions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CircuitBreakerState {
    pub consecutive_failures: u32,
    pub total_failures: u32,
    pub total_successes: u32,
    pub recent_results: Vec<bool>,
    pub circuit_state: CircuitStateKind,
    pub circuit_opened_until: i64,
    pub half_open_successes: u32,
}

impl Default for CircuitBreakerState {
    fn default() -> Self {
        Self {
            consecutive_failures: 0,
            total_failures: 0,
            total_successes: 0,
            recent_results: Vec::new(),
            circuit_state: CircuitStateKind::Closed,
            circuit_opened_until: 0,
            half_open_successes: 0,
        }
    }
}

fn push_window(window: &mut Vec<bool>, value: bool, max: usize) {
    window.push(value);
    if window.len() > max {
        window.remove(0);
    }
}

/// Result of a failure transition: the (mutated) state + whether the
/// onCircuitOpen callback should fire.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailureTransition {
    pub state: CircuitBreakerState,
    pub fired: bool,
}

/// reportFailure transition (fallback.ts:352-375). Pure: takes the current
/// state + now_ms, returns the new state + whether the circuit-open callback
/// fires. `now_ms` is supplied by TS (Date.now()) so Rust stays deterministic.
pub fn on_failure(
    mut state: CircuitBreakerState,
    now_ms: i64,
    cfg: &CircuitBreakerConfig,
) -> FailureTransition {
    state.total_failures += 1;
    state.consecutive_failures += 1;
    push_window(&mut state.recent_results, false, cfg.success_window);

    let mut fired = false;
    // closed → open on reaching the consecutive-failure threshold
    if state.circuit_state == CircuitStateKind::Closed
        && state.consecutive_failures >= cfg.failure_threshold
    {
        state.circuit_state = CircuitStateKind::Open;
        state.circuit_opened_until = now_ms + cfg.open_duration_ms;
        fired = true;
    }
    // half-open failure → reopen (checked after the closed branch, matching TS
    // where a state already flipped to Open is no longer HalfOpen)
    if state.circuit_state == CircuitStateKind::HalfOpen {
        state.circuit_state = CircuitStateKind::Open;
        state.circuit_opened_until = now_ms + cfg.open_duration_ms;
        fired = true;
    }
    FailureTransition { state, fired }
}

/// reportSuccess transition (fallback.ts:332-349). Returns the new state.
pub fn on_success(mut state: CircuitBreakerState, cfg: &CircuitBreakerConfig) -> CircuitBreakerState {
    state.total_successes += 1;
    state.consecutive_failures = 0;
    push_window(&mut state.recent_results, true, cfg.success_window);
    if state.circuit_state == CircuitStateKind::HalfOpen {
        state.half_open_successes += 1;
        if state.half_open_successes >= cfg.half_open_probes {
            state.circuit_state = CircuitStateKind::Closed;
        }
    }
    state
}

/// isCircuitOpen transition (fallback.ts:266-281). Returns (is_open, new state):
/// an Open circuit whose window has elapsed flips to HalfOpen (probes reset)
/// and reports "not open" (a probe is allowed).
pub fn check_circuit_open(
    mut state: CircuitBreakerState,
    now_ms: i64,
) -> (bool, CircuitBreakerState) {
    if state.circuit_state == CircuitStateKind::Open {
        if now_ms >= state.circuit_opened_until {
            state.circuit_state = CircuitStateKind::HalfOpen;
            state.half_open_successes = 0;
            return (false, state);
        }
        return (true, state);
    }
    (false, state)
}

/// getSuccessRate (fallback.ts:378-383): empty window ⇒ 1.0.
pub fn success_rate(recent_results: &[bool]) -> f64 {
    if recent_results.is_empty() {
        return 1.0;
    }
    recent_results.iter().filter(|b| **b).count() as f64 / recent_results.len() as f64
}

/// targetScore (fallback.ts:467-480): open circuit ⇒ -1 (push to end); else
/// 70% success rate + 30% normalized weight.
pub fn target_score(success_rate: f64, weight: f64, circuit_open: bool) -> f64 {
    if circuit_open {
        return -1.0;
    }
    success_rate * 0.7 + (weight / 10.0) * 0.3
}

/// calculateBackoff WITHOUT jitter (fallback.ts:445-453): min(base * 2^attempt,
/// max). TS applies Math.random jitter on top when configured (non-deterministic,
/// stays in TS).
pub fn calculate_backoff(attempt: u32, base_delay_ms: f64, max_delay_ms: f64) -> f64 {
    let exp_delay = base_delay_ms * 2f64.powi(attempt as i32);
    exp_delay.min(max_delay_ms)
}

/// isRetryableError (fallback.ts:433-443): message (lowercased) contains any
/// retryable status code, or a timeout/network keyword.
pub fn is_retryable_error(message: &str, retryable_statuses: &[i64]) -> bool {
    let msg = message.to_lowercase();
    for status in retryable_statuses {
        if msg.contains(&status.to_string()) {
            return true;
        }
    }
    msg.contains("timeout") || msg.contains("econnrefused") || msg.contains("enotfound")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }
    fn cfg() -> CircuitBreakerConfig {
        CircuitBreakerConfig::default()
    }

    #[test]
    fn failure_threshold_opens_circuit() {
        let c = cfg(); // failure_threshold 3, open_duration 30000
        let mut s = CircuitBreakerState::default();
        // 2 failures → still closed, no fire
        let r1 = on_failure(s.clone(), 1_000, &c);
        assert_eq!(r1.state.circuit_state, CircuitStateKind::Closed);
        assert!(!r1.fired);
        let r2 = on_failure(r1.state.clone(), 2_000, &c);
        assert_eq!(r2.state.circuit_state, CircuitStateKind::Closed);
        assert!(!r2.fired);
        // 3rd failure → open, fired, opened_until = now + 30000
        let r3 = on_failure(r2.state, 3_000, &c);
        assert_eq!(r3.state.circuit_state, CircuitStateKind::Open);
        assert!(r3.fired);
        assert_eq!(r3.state.circuit_opened_until, 33_000);
        assert_eq!(r3.state.consecutive_failures, 3);
    }

    #[test]
    fn half_open_success_closes_circuit() {
        let c = cfg(); // half_open_probes 1
        let mut s = CircuitBreakerState::default();
        s.circuit_state = CircuitStateKind::HalfOpen;
        s.half_open_successes = 0;
        let after = on_success(s, &c);
        assert_eq!(after.circuit_state, CircuitStateKind::Closed);
        assert_eq!(after.consecutive_failures, 0);
    }

    #[test]
    fn half_open_failure_reopens() {
        let c = cfg();
        let mut s = CircuitBreakerState::default();
        s.circuit_state = CircuitStateKind::HalfOpen;
        let r = on_failure(s, 5_000, &c);
        assert_eq!(r.state.circuit_state, CircuitStateKind::Open);
        assert!(r.fired);
        assert_eq!(r.state.circuit_opened_until, 35_000);
    }

    #[test]
    fn check_open_window_elapsed_flips_to_half_open() {
        let mut s = CircuitBreakerState::default();
        s.circuit_state = CircuitStateKind::Open;
        s.circuit_opened_until = 10_000;
        // still open before window
        let (open, st) = check_circuit_open(s.clone(), 9_000);
        assert!(open);
        assert_eq!(st.circuit_state, CircuitStateKind::Open);
        // window elapsed → half-open, probe allowed
        let (open2, st2) = check_circuit_open(s, 10_000);
        assert!(!open2);
        assert_eq!(st2.circuit_state, CircuitStateKind::HalfOpen);
        assert_eq!(st2.half_open_successes, 0);
    }

    #[test]
    fn backoff_exponential_and_capped() {
        // base 500, max 10000: attempt 0→500, 1→1000, 2→2000, ... cap at 10000
        assert!(approx(calculate_backoff(0, 500.0, 10_000.0), 500.0));
        assert!(approx(calculate_backoff(1, 500.0, 10_000.0), 1000.0));
        assert!(approx(calculate_backoff(2, 500.0, 10_000.0), 2000.0));
        assert!(approx(calculate_backoff(10, 500.0, 10_000.0), 10_000.0)); // capped
    }

    #[test]
    fn retryable_error_classification() {
        let statuses = vec![429, 500, 502, 503, 504];
        assert!(is_retryable_error("HTTP 429 too many requests", &statuses));
        assert!(is_retryable_error("request timeout", &statuses));
        assert!(is_retryable_error("ECONNREFUSED", &statuses)); // lowercased match
        assert!(!is_retryable_error("HTTP 400 bad request", &statuses));
        assert!(!is_retryable_error("invalid api key", &statuses));
    }

    #[test]
    fn target_score_and_success_rate() {
        assert!(approx(target_score(1.0, 1.0, false), 0.73)); // 1.0*0.7 + (1/10)*0.3
        assert!(approx(target_score(0.5, 1.0, false), 0.38)); // 0.35 + 0.03
        assert!(approx(target_score(1.0, 1.0, true), -1.0)); // open → -1
        assert!(approx(success_rate(&[]), 1.0)); // empty → 1.0
        assert!(approx(success_rate(&[true, false, true]), 2.0 / 3.0));
    }

    #[test]
    fn success_window_is_bounded() {
        let c = CircuitBreakerConfig {
            success_window: 3,
            ..Default::default()
        };
        let mut s = CircuitBreakerState::default();
        for _ in 0..5 {
            s = on_success(s, &c);
        }
        assert_eq!(s.recent_results.len(), 3); // capped at window
        assert!(s.recent_results.iter().all(|b| *b));
    }
}