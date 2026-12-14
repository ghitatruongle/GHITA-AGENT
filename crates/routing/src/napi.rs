//! napi bindings for ghita-routing.
//!
//! JSON string in/out — mirrors the `engine_complete(payload: String)` pattern
//! in crates/engine. Routing is a per-request decision path (not a tight loop),
//! so the JSON encode/decode overhead is acceptable and it avoids duplicating
//! `#[napi(object)]` structs for types that already derive Serialize/Deserialize
//! for the pure-Rust parity tests.
//!
//! The TS layer (recommend.ts) calls these native-first and keeps its existing
//! JS `ProviderRecommendationSystem` as the fallback when the addon is absent
//! or errors.

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::recommend::{self, Candidate, ScoringConfig};
use crate::adaptive::{self, AdaptiveConfig, Message};
use crate::fallback::{self, CircuitBreakerConfig, CircuitBreakerState};

/// Detect the task type from concatenated user-message text.
/// Mirrors `ProviderRecommendationSystem.detectTaskType`.
#[napi]
pub fn routing_detect_task_type(text: String) -> String {
    recommend::detect_task_type(&text)
}

/// Score + rank provider/model candidates for the detected task type.
/// Mirrors `ProviderRecommendationSystem.recommend` (stateless core).
///
/// JSON keys are SNAKE_CASE — the Candidate/ScoringConfig/RecommendResult
/// structs do NOT carry `#[serde(rename_all)]`, so serde uses the Rust field
/// names verbatim. The TS layer serializes/parses these snake_case keys; do
/// NOT "fix" them to camelCase or native parsing fails and silently falls back
/// to JS (the port becomes dead weight). (audit T7 #1)
/// - `candidates_json`: JSON array of `{provider, model, task_affinity, health,
///   input_cost_per_1k, output_cost_per_1k, preferred}`.
/// - `config_json`: `{quality_weight, cost_weight, health_weight,
///   max_cost_per_request}` (`max_cost_per_request` null = Infinity / no cap).
/// - returns JSON `{task_type, recommendations[], best}`.
#[napi]
pub fn routing_recommend(
    text: String,
    candidates_json: String,
    config_json: String,
) -> Result<String> {
    let candidates: Vec<Candidate> = serde_json::from_str(&candidates_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad candidates JSON: {e}")))?;
    let config: ScoringConfig = serde_json::from_str(&config_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad config JSON: {e}")))?;
    let result = recommend::recommend(&text, &candidates, &config);
    serde_json::to_string(&result)
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode result: {e}")))
}

/// Analyze conversation complexity → {tier, score, factors, suggestedModelClass}.
/// Mirrors `AdaptiveRouter.analyze` (adaptive.ts). JSON in/out:
/// - `messages_json`: array of `{role, content}`.
/// - `config_json`: `{forcePremiumAbove, thresholds?}` (thresholds null = defaults).
#[napi]
pub fn routing_analyze_complexity(
    messages_json: String,
    config_json: String,
) -> Result<String> {
    let messages: Vec<Message> = serde_json::from_str(&messages_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad messages JSON: {e}")))?;
    let config: AdaptiveConfig = serde_json::from_str(&config_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad config JSON: {e}")))?;
    let result = adaptive::analyze(&messages, &config);
    serde_json::to_string(&result)
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode result: {e}")))
}

// ---- fallback decision core (circuit breaker / backoff / retry / scoring) ----

/// Exponential backoff WITHOUT jitter: min(base * 2^attempt, max). TS applies
/// Math.random jitter on top when configured (non-deterministic, stays in TS).
#[napi]
pub fn routing_calculate_backoff(attempt: u32, base_delay_ms: f64, max_delay_ms: f64) -> f64 {
    fallback::calculate_backoff(attempt, base_delay_ms, max_delay_ms)
}

/// Classify an error message as retryable (contains a retryable status code or
/// timeout/econnrefused/enotfound). `retryable_statuses_json` = number array.
#[napi]
pub fn routing_is_retryable_error(message: String, retryable_statuses_json: String) -> Result<bool> {
    let statuses: Vec<i64> = serde_json::from_str(&retryable_statuses_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad statuses JSON: {e}")))?;
    Ok(fallback::is_retryable_error(&message, &statuses))
}

/// Composite fallback-chain target score: open ⇒ -1, else rate*0.7 + (weight/10)*0.3.
#[napi]
pub fn routing_target_score(success_rate: f64, weight: f64, circuit_open: bool) -> f64 {
    fallback::target_score(success_rate, weight, circuit_open)
}

/// Circuit-breaker failure transition. `state_json` = CircuitBreakerState,
/// `config_json` = CircuitBreakerConfig. Returns JSON `{state, fired}`.
#[napi]
pub fn routing_circuit_on_failure(
    state_json: String,
    now_ms: i64,
    config_json: String,
) -> Result<String> {
    let state: CircuitBreakerState = serde_json::from_str(&state_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad state JSON: {e}")))?;
    let config: CircuitBreakerConfig = serde_json::from_str(&config_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad config JSON: {e}")))?;
    let transition = fallback::on_failure(state, now_ms, &config);
    serde_json::to_string(&transition)
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode: {e}")))
}

/// Circuit-breaker success transition. Returns the new state JSON.
#[napi]
pub fn routing_circuit_on_success(state_json: String, config_json: String) -> Result<String> {
    let state: CircuitBreakerState = serde_json::from_str(&state_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad state JSON: {e}")))?;
    let config: CircuitBreakerConfig = serde_json::from_str(&config_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad config JSON: {e}")))?;
    let next = fallback::on_success(state, &config);
    serde_json::to_string(&next)
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode: {e}")))
}

/// Circuit-open check. Returns JSON `{isOpen, state}` (state may flip
/// Open→HalfOpen when the window elapsed).
#[napi]
pub fn routing_check_circuit_open(state_json: String, now_ms: i64) -> Result<String> {
    let state: CircuitBreakerState = serde_json::from_str(&state_json)
        .map_err(|e| Error::new(Status::InvalidArg, format!("bad state JSON: {e}")))?;
    let (is_open, next) = fallback::check_circuit_open(state, now_ms);
    serde_json::to_string(&serde_json::json!({ "isOpen": is_open, "state": next }))
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode: {e}")))
}