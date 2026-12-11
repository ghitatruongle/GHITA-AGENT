//! Port of the `ProviderRecommendationSystem` CORE from
//! `packages/ai-engine/src/router/recommend.ts`: task-type detection (keyword
//! matching) + recommendation scoring/ranking.
//!
//! STATELESS by design — the stateful bits in TS (live `providerHealth` map,
//! `feedbackAffinity` EMA, `getModelPricing` table) are resolved in TypeScript
//! and passed in as `Candidate` fields, so this module is pure functions and
//! parity-testable. The TS layer calls native-first and keeps the JS class as
//! fallback.
//!
//! Parity notes (verified against recommend.ts):
//! - `detect_task_type` reproduces the JS `Map` insertion-order tie-break:
//!   TASK_TYPES order, only hits>0 recorded, code-block bonus added in place
//!   (or appended if absent), first strict-`>` max wins. (recommend.ts:311-348)
//! - code-block detection `/```[\s\S]*?```/` ⇔ "at least two ``` fences",
//!   BUT the bonus only applies when at least one keyword already hit
//!   (`scores.size === 0` returns 'general' first). (recommend.ts:329-336)
//! - `score_cost` reference is 0.04/1k tokens (gpt-4-turbo). (recommend.ts:518-524)
//! - composite score = taskAff*qualityWeight + costScore*costWeight +
//!   health*healthWeight + (preferred?0.05:0), clamped 0..1. (recommend.ts:387-394)
//! - cost skip when (input+output)*4 > maxCostPerRequest (~4k token avg). (recommend.ts:380)
//! - reasoning thresholds: aff>=0.85, cost>=0.8, health>=0.9, preferred. (recommend.ts:396-400)

use serde::{Deserialize, Serialize};

/// Task types in `TASK_KEYWORDS` definition order (recommend.ts:160-261).
/// Order is load-bearing: it reproduces the JS `Map` insertion order used for
/// the first-max tie-break in `detectTaskType`.
const TASK_TYPES: [&str; 11] = [
    "code-generation",
    "code-review",
    "debugging",
    "explanation",
    "refactoring",
    "creative-writing",
    "summarization",
    "translation",
    "data-extraction",
    "question-answering",
    "planning",
];

/// Keyword lists per task type, copied verbatim from `TASK_KEYWORDS`.
fn keywords(task: &str) -> &'static [&'static str] {
    match task {
        "code-generation" => &[
            "write code",
            "implement",
            "create function",
            "build",
            "generate code",
            "write a class",
            "create module",
            "develop",
            "program",
        ],
        "code-review" => &[
            "review",
            "code review",
            "check code",
            "audit",
            "best practices",
            "lint",
            "code quality",
        ],
        "debugging" => &[
            "debug",
            "fix bug",
            "error",
            "traceback",
            "stack trace",
            "not working",
            "crash",
            "exception",
            "broken",
        ],
        "explanation" => &[
            "explain",
            "what does",
            "how does",
            "describe",
            "walk me through",
            "understand",
            "break down",
        ],
        "refactoring" => &[
            "refactor",
            "improve code",
            "clean up",
            "restructure",
            "simplify",
            "optimize code",
            "rewrite",
        ],
        "creative-writing" => &[
            "write a story",
            "blog",
            "essay",
            "creative",
            "poem",
            "narrative",
            "fiction",
            "marketing copy",
        ],
        "summarization" => &[
            "summarize",
            "summary",
            "tldr",
            "key points",
            "brief overview",
            "condense",
            "shorten",
        ],
        "translation" => &[
            "translate",
            "translation",
            "in spanish",
            "in french",
            "in vietnamese",
            "in japanese",
            "in chinese",
            "localize",
        ],
        "data-extraction" => &[
            "extract",
            "parse",
            "pull data",
            "scrape",
            "find all",
            "list all",
            "get all",
            "json",
            "csv",
        ],
        "question-answering" => &[
            "what is",
            "how to",
            "why",
            "when",
            "where",
            "who",
            "can you tell me",
        ],
        "planning" => &[
            "plan",
            "architecture",
            "design",
            "roadmap",
            "strategy",
            "step by step",
            "approach",
            "break into tasks",
        ],
        _ => &[],
    }
}

/// Detect the task type from concatenated user-message text (already joined;
/// lowercasing happens here). Mirrors `detectTaskType` (recommend.ts:311-348).
/// Returns "general" when no keyword hits (code-block bonus is then irrelevant,
/// matching the early `scores.size === 0` return).
pub fn detect_task_type(text: &str) -> String {
    let lower = text.to_lowercase();

    // Record hits in TASK_TYPES order (only tasks with hits>0), mirroring the
    // JS Map insertion order that drives the tie-break below.
    let mut order: Vec<&'static str> = Vec::new();
    let mut hits: Vec<usize> = Vec::new();
    for task in TASK_TYPES.iter() {
        let mut h = 0usize;
        for kw in keywords(task) {
            if lower.contains(kw) {
                h += 1;
            }
        }
        if h > 0 {
            order.push(*task);
            hits.push(h);
        }
    }
    if order.is_empty() {
        return "general".to_string();
    }

    // Code-block bonus: /```[\s\S]*?```/ ⇔ at least two ``` fences. Added to
    // code-generation IN PLACE if present, else appended (JS Map.set semantics).
    let fences = lower.matches("```").count();
    if fences >= 2 {
        match order.iter().position(|t| *t == "code-generation") {
            Some(pos) => hits[pos] += 2,
            None => {
                order.push("code-generation");
                hits.push(2);
            }
        }
    }

    // First strict-`>` maximum (JS `if (score > bestScore)` tie-break).
    let mut best_idx = 0usize;
    let mut best_score = hits[0];
    for i in 1..hits.len() {
        if hits[i] > best_score {
            best_score = hits[i];
            best_idx = i;
        }
    }
    order[best_idx].to_string()
}

/// One provider/model candidate with the stateful lookups already resolved by
/// TS (affinity, health, pricing, preference).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Candidate {
    pub provider: String,
    pub model: String,
    /// 0-1 task affinity (TS getTaskAffinity, incl. feedback EMA).
    pub task_affinity: f64,
    /// 0-1 provider health (TS getProviderHealth, default 1.0).
    pub health: f64,
    pub input_cost_per_1k: f64,
    pub output_cost_per_1k: f64,
    pub preferred: bool,
}

/// Scoring config. `max_cost_per_request` is `None` for TS `Infinity`
/// (JSON cannot carry Infinity; TS passes null). Weights mirror the TS
/// defaults 0.5 / 0.3 / 0.2 when the caller does not override.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoringConfig {
    pub quality_weight: f64,
    pub cost_weight: f64,
    pub health_weight: f64,
    #[serde(default)]
    pub max_cost_per_request: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoredRecommendation {
    pub provider: String,
    pub model: String,
    pub score: f64,
    pub reasoning: Vec<String>,
    pub task_affinity: f64,
    pub provider_health: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecommendResult {
    pub task_type: String,
    pub recommendations: Vec<ScoredRecommendation>,
    pub best: Option<ScoredRecommendation>,
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

/// Cost-efficiency score: cheaper ⇒ higher. Reference 0.04/1k (recommend.ts:518-524).
fn score_cost(input_cost_per_1k: f64, output_cost_per_1k: f64) -> f64 {
    let total = input_cost_per_1k + output_cost_per_1k;
    const REFERENCE: f64 = 0.04;
    1.0 - clamp(total / REFERENCE, 0.0, 1.0)
}

/// Score + rank candidates for the task detected from `text`. Mirrors
/// `recommend()` (recommend.ts:353-423). `text` is the joined user-message
/// content; `candidates` MUST be supplied in the order TS would iterate
/// (available providers × their models) so stable-sort tie-breaks match.
pub fn recommend(text: &str, candidates: &[Candidate], config: &ScoringConfig) -> RecommendResult {
    let task_type = detect_task_type(text);
    let mut recs: Vec<ScoredRecommendation> = Vec::new();

    for c in candidates {
        let estimated_per_1k = c.input_cost_per_1k + c.output_cost_per_1k;
        // Cost constraint: skip models whose ~4k-token estimate exceeds max.
        if let Some(max) = config.max_cost_per_request {
            if estimated_per_1k * 4.0 > max {
                continue;
            }
        }
        let cost_score = score_cost(c.input_cost_per_1k, c.output_cost_per_1k);
        let preferred_boost = if c.preferred { 0.05 } else { 0.0 };
        let score = clamp(
            c.task_affinity * config.quality_weight
                + cost_score * config.cost_weight
                + c.health * config.health_weight
                + preferred_boost,
            0.0,
            1.0,
        );

        let mut reasoning: Vec<String> = Vec::new();
        if c.task_affinity >= 0.85 {
            reasoning.push(format!("Strong affinity for {task_type}"));
        }
        if cost_score >= 0.8 {
            reasoning.push("Cost-efficient".to_string());
        }
        if c.health >= 0.9 {
            reasoning.push("High availability".to_string());
        }
        if c.preferred {
            reasoning.push("Preferred provider".to_string());
        }

        recs.push(ScoredRecommendation {
            provider: c.provider.clone(),
            model: c.model.clone(),
            score,
            reasoning,
            task_affinity: c.task_affinity,
            provider_health: c.health,
        });
    }

    // Stable sort, score descending (JS Array.sort is stable; ties keep input
    // order — hence the contract that TS supplies candidates in iteration order).
    recs.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let best = recs.first().cloned();
    RecommendResult {
        task_type,
        recommendations: recs,
        best,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    // ---- detect_task_type parity (recommend.ts:311-348) ----

    #[test]
    fn detects_debugging() {
        // keywords hit: debug, error, crash, fix bug = 4
        assert_eq!(detect_task_type("debug this error and fix bug crash"), "debugging");
    }

    #[test]
    fn detects_explanation() {
        // explain, how does = 2
        assert_eq!(detect_task_type("please explain how does this work"), "explanation");
    }

    #[test]
    fn detects_code_generation() {
        // implement, write code = 2
        assert_eq!(detect_task_type("implement write code now"), "code-generation");
    }

    #[test]
    fn empty_returns_general() {
        assert_eq!(detect_task_type(""), "general");
    }

    #[test]
    fn code_block_bonus_requires_keyword_hit() {
        // "review" hits code-review (1); no code block → code-review wins
        assert_eq!(detect_task_type("review this code"), "code-review");
        // code block ALONE (no keyword) → scores empty → 'general' (bonus never applies)
        assert_eq!(detect_task_type("```python```"), "general");
        // keyword + code block → code-generation gets +2
        assert_eq!(detect_task_type("implement ```x```"), "code-generation");
    }

    #[test]
    fn first_max_tiebreak_follows_task_order() {
        // "review" → code-review, "error" → debugging. Both hit=1 (a tie).
        // code-review is defined BEFORE debugging in TASK_KEYWORDS
        // (recommend.ts:172 vs :181), so it is inserted into the JS Map first
        // and wins the strict-`>` first-max scan.
        assert_eq!(detect_task_type("review the error"), "code-review");
    }

    // ---- score_cost parity (recommend.ts:518-524) ----

    #[test]
    fn score_cost_reference() {
        assert!(approx(score_cost(0.01, 0.02), 0.25)); // (0.03/0.04)=0.75 → 1-0.75
        assert!(approx(score_cost(0.0, 0.0), 1.0)); // cheapest → 1
        assert!(approx(score_cost(0.1, 0.1), 0.0)); // 0.2/0.04=5 clamp 1 → 0
    }

    // ---- recommend() scoring parity (recommend.ts:353-423) ----

    fn cfg() -> ScoringConfig {
        ScoringConfig {
            quality_weight: 0.5,
            cost_weight: 0.3,
            health_weight: 0.2,
            max_cost_per_request: None,
        }
    }

    #[test]
    fn composite_score_and_reasoning() {
        let cands = vec![Candidate {
            provider: "openai".into(),
            model: "gpt-4o".into(),
            task_affinity: 0.9,
            health: 1.0,
            input_cost_per_1k: 0.01,
            output_cost_per_1k: 0.02,
            preferred: false,
        }];
        let r = recommend("explain how does", &cands, &cfg());
        assert_eq!(r.task_type, "explanation");
        assert_eq!(r.recommendations.len(), 1);
        let top = r.recommendations[0].clone();
        // 0.9*0.5 + 0.25*0.3 + 1.0*0.2 + 0 = 0.45+0.075+0.2 = 0.725
        assert!(approx(top.score, 0.725), "score={}", top.score);
        assert_eq!(
            top.reasoning,
            vec!["Strong affinity for explanation", "High availability"]
        );
        assert!(r.best.is_some());
    }

    #[test]
    fn preferred_boost_applied() {
        let base = Candidate {
            provider: "openai".into(),
            model: "gpt-4o".into(),
            task_affinity: 0.9,
            health: 1.0,
            input_cost_per_1k: 0.01,
            output_cost_per_1k: 0.02,
            preferred: false,
        };
        let mut pref = base.clone();
        pref.preferred = true;
        let r = recommend("explain how does", &[base, pref], &cfg());
        // preferred adds 0.05 → ranks first; reasoning gains "Preferred provider"
        assert_eq!(r.recommendations[0].model, "gpt-4o");
        assert!(r.recommendations[0].reasoning.contains(&"Preferred provider".to_string()));
    }

    #[test]
    fn cost_constraint_skips_expensive() {
        let cands = vec![Candidate {
            provider: "openai".into(),
            model: "gpt-4-turbo".into(),
            task_affinity: 0.9,
            health: 1.0,
            input_cost_per_1k: 0.05,
            output_cost_per_1k: 0.05, // (0.10)*4 = 0.40 > 0.10 → skip
            preferred: false,
        }];
        let mut c = cfg();
        c.max_cost_per_request = Some(0.10);
        let r = recommend("explain how does", &cands, &c);
        assert!(r.recommendations.is_empty());
        assert!(r.best.is_none());
    }

    #[test]
    fn sorts_by_score_descending() {
        let cheap = Candidate {
            provider: "a".into(),
            model: "cheap".into(),
            task_affinity: 1.0,
            health: 1.0,
            input_cost_per_1k: 0.0,
            output_cost_per_1k: 0.0, // cost_score 1.0 → score 1.0
            preferred: false,
        };
        let pricey = Candidate {
            provider: "b".into(),
            model: "pricey".into(),
            task_affinity: 0.5,
            health: 0.5,
            input_cost_per_1k: 0.05,
            output_cost_per_1k: 0.05, // cost_score 0 → lower score
            preferred: false,
        };
        let r = recommend("explain how does", &[pricey.clone(), cheap.clone()], &cfg());
        assert_eq!(r.recommendations[0].model, "cheap");
        assert!(approx(r.recommendations[0].score, 1.0));
        assert_eq!(r.recommendations[1].model, "pricey");
    }
}