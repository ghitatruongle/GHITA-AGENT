//! ghita-routing — Rust port of the model-router scoring core (T7 FULL).
//!
//! Mirrors `packages/ai-engine/src/router/{recommend,adaptive,fallback}.ts`.
//! The ported surface is the STATELESS algorithmic core: task-type detection
//! (keyword matching), recommendation scoring/ranking, complexity tiering, and
//! the circuit-breaker state transition. The STATEFUL parts (live health map,
//! feedback EMA, pricing table lookups) stay in TypeScript, which passes the
//! resolved values in — so the Rust side is pure functions and trivially
//! parity-testable. The TS layer calls native-first and falls back to the
//! existing JS implementation when the addon is absent or errors.

pub mod adaptive;
pub mod fallback;
pub mod recommend;

#[cfg(feature = "addon")]
mod napi;