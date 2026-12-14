//! Port of the `AdaptiveRouter` CORE from
//! `packages/ai-engine/src/router/adaptive.ts`: complexity factor extraction,
//! weighted scoring, tier thresholds, and tier→model-class mapping.
//!
//! STATELESS — the stateful bits in TS (classStats success tracking via
//! reportOutcome/getSuccessRate, modelMap/providerMap runtime overrides,
//! debug logging) stay in TypeScript. This module is pure functions of the
//! message list + config, parity-tested against the TS formulas.
//!
//! Parity notes (verified against adaptive.ts):
//! - promptLength uses UTF-16 code-unit count to match JS `string.length`.
//!   (adaptive.ts:291)
//! - hasCodeBlocks ⇔ >=2 ``` fences (same as recommend). (adaptive.ts:293)
//! - languageDiversity = uniqueWords / totalWords over whitespace-split
//!   lowercased text. (adaptive.ts:304-307)
//! - requiresCodeGeneration = hasCodeBlocks || CODE_KEYWORDS hits > 2.
//!   (adaptive.ts:300-301)
//! - computeScore weights: len/5000*0.2 + count/20*0.1 + codeBlocks*0.1 +
//!   reasoning/5*0.15 + diversity*0.1 + codeGen*0.1 + structured*0.05 +
//!   creativity*0.05 + systemPrompt*0.05 + depth/10*0.05, clamped 0..1.
//!   (adaptive.ts:326-361)
//! - scoreToTier thresholds: trivial<=0.15, simple<=0.35, moderate<=0.6,
//!   complex<=0.8, else expert. (adaptive.ts:55-61,365-371)
//! - tierToModelClass: score>=forcePremiumAbove(0.9) ⇒ premium; else
//!   trivial→fast, simple→standard, moderate→capable, complex→premium,
//!   expert→frontier. (adaptive.ts:373-389)

use serde::{Deserialize, Serialize};

/// REASONING_KEYWORDS (adaptive.ts:81-103).
const REASONING_KEYWORDS: &[&str] = &[
    "explain", "analyze", "reason", "think step", "compare", "evaluate", "pros and cons",
    "trade-off", "tradeoff", "diagnose", "debug", "architect", "design pattern", "complex",
    "multi-step", "algorithm", "prove", "derive", "calculate", "optimize", "refactor",
];

/// CREATIVITY_KEYWORDS (adaptive.ts:105-120).
const CREATIVITY_KEYWORDS: &[&str] = &[
    "write a story", "creative", "brainstorm", "imagine", "poem", "fiction", "narrative",
    "dialogue", "script", "blog post", "essay", "marketing copy", "slogan", "tagline",
];

/// CODE_KEYWORDS (adaptive.ts:122-146).
const CODE_KEYWORDS: &[&str] = &[
    "function", "class", "implement", "code", "program", "algorithm", "refactor", "debug", "api",
    "endpoint", "component", "module", "import", "export", "typescript", "javascript", "python",
    "rust", "database", "sql", "query", "schema", "migration",
];

/// STRUCTURED_OUTPUT_KEYWORDS (adaptive.ts:148-159).
const STRUCTURED_OUTPUT_KEYWORDS: &[&str] = &[
    "json", "xml", "yaml", "csv", "table", "structured", "array", "object", "schema", "format as",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ComplexityTier {
    Trivial,
    Simple,
    Moderate,
    Complex,
    Expert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelClass {
    Fast,
    Standard,
    Capable,
    Premium,
    Frontier,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComplexityFactors {
    pub prompt_length: usize,
    pub message_count: usize,
    pub has_code_blocks: bool,
    pub has_system_prompt: bool,
    pub reasoning_keywords: usize,
    pub language_diversity: f64,
    pub avg_message_length: f64,
    pub has_structured_output: bool,
    pub multi_turn_depth: usize,
    pub requires_creativity: bool,
    pub requires_code_generation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComplexityAnalysis {
    pub tier: ComplexityTier,
    pub score: f64,
    pub factors: ComplexityFactors,
    pub suggested_model_class: ModelClass,
}

/// Tier boundary thresholds (DEFAULT_THRESHOLDS, adaptive.ts:55-61).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Thresholds {
    pub trivial: f64,
    pub simple: f64,
    pub moderate: f64,
    pub complex: f64,
    pub expert: f64,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            trivial: 0.15,
            simple: 0.35,
            moderate: 0.6,
            complex: 0.8,
            expert: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdaptiveConfig {
    /// Score at/above which premium is forced regardless of tier (TS default 0.9).
    pub force_premium_above: f64,
    /// Tier boundary overrides (None = DEFAULT_THRESHOLDS).
    #[serde(default)]
    pub thresholds: Option<Thresholds>,
}

impl Default for AdaptiveConfig {
    fn default() -> Self {
        Self {
            force_premium_above: 0.9,
            thresholds: None,
        }
    }
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

fn count_hits(text: &str, keywords: &[&str]) -> usize {
    keywords.iter().filter(|kw| text.contains(**kw)).count()
}

fn count_fences(text: &str) -> usize {
    text.matches("```").count()
}

fn extract_factors(messages: &[Message]) -> ComplexityFactors {
    let all_text: String = messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let lower = all_text.to_lowercase();

    // JS string.length = UTF-16 code units.
    let prompt_length = all_text.encode_utf16().count();
    let message_count = messages.len();
    let has_code_blocks = count_fences(&lower) >= 2;
    let has_system_prompt = messages.iter().any(|m| m.role == "system");
    let avg_message_length = if message_count > 0 {
        prompt_length as f64 / message_count as f64
    } else {
        0.0
    };
    let multi_turn_depth = messages.iter().filter(|m| m.role == "assistant").count();

    let reasoning_keywords = count_hits(&lower, REASONING_KEYWORDS);
    let requires_creativity = count_hits(&lower, CREATIVITY_KEYWORDS) > 0;
    let requires_code_generation = has_code_blocks || count_hits(&lower, CODE_KEYWORDS) > 2;
    let has_structured_output = count_hits(&lower, STRUCTURED_OUTPUT_KEYWORDS) > 0;

    let words: Vec<&str> = lower.split_whitespace().filter(|w| !w.is_empty()).collect();
    let unique: std::collections::HashSet<&str> = words.iter().copied().collect();
    let language_diversity = if !words.is_empty() {
        unique.len() as f64 / words.len() as f64
    } else {
        0.0
    };

    ComplexityFactors {
        prompt_length,
        message_count,
        has_code_blocks,
        has_system_prompt,
        reasoning_keywords,
        language_diversity,
        avg_message_length,
        has_structured_output,
        multi_turn_depth,
        requires_creativity,
        requires_code_generation,
    }
}

fn compute_score(f: &ComplexityFactors) -> f64 {
    let mut score = 0.0;
    score += clamp(f.prompt_length as f64 / 5000.0, 0.0, 1.0) * 0.2;
    score += clamp(f.message_count as f64 / 20.0, 0.0, 1.0) * 0.1;
    if f.has_code_blocks {
        score += 0.1;
    }
    score += clamp(f.reasoning_keywords as f64 / 5.0, 0.0, 1.0) * 0.15;
    score += f.language_diversity * 0.1;
    if f.requires_code_generation {
        score += 0.1;
    }
    if f.has_structured_output {
        score += 0.05;
    }
    if f.requires_creativity {
        score += 0.05;
    }
    if f.has_system_prompt {
        score += 0.05;
    }
    score += clamp(f.multi_turn_depth as f64 / 10.0, 0.0, 1.0) * 0.05;
    clamp(score, 0.0, 1.0)
}

fn score_to_tier(score: f64, t: &Thresholds) -> ComplexityTier {
    if score <= t.trivial {
        ComplexityTier::Trivial
    } else if score <= t.simple {
        ComplexityTier::Simple
    } else if score <= t.moderate {
        ComplexityTier::Moderate
    } else if score <= t.complex {
        ComplexityTier::Complex
    } else {
        ComplexityTier::Expert
    }
}

fn tier_to_model_class(tier: ComplexityTier, score: f64, force_premium_above: f64) -> ModelClass {
    if score >= force_premium_above {
        return ModelClass::Premium;
    }
    match tier {
        ComplexityTier::Trivial => ModelClass::Fast,
        ComplexityTier::Simple => ModelClass::Standard,
        ComplexityTier::Moderate => ModelClass::Capable,
        ComplexityTier::Complex => ModelClass::Premium,
        ComplexityTier::Expert => ModelClass::Frontier,
    }
}

/// Analyze conversation complexity → tier + score + factors + suggested class.
/// Mirrors `AdaptiveRouter.analyze` (adaptive.ts:186-202). `config` supplies
/// forcePremiumAbove + threshold overrides (TS maps suggestedModelClass → model
/// name via its own runtime modelMap; that lookup stays in TS).
pub fn analyze(messages: &[Message], config: &AdaptiveConfig) -> ComplexityAnalysis {
    let factors = extract_factors(messages);
    let score = compute_score(&factors);
    let thresholds = config.thresholds.clone().unwrap_or_default();
    let tier = score_to_tier(score, &thresholds);
    let suggested_model_class = tier_to_model_class(tier, score, config.force_premium_above);
    ComplexityAnalysis {
        tier,
        score,
        factors,
        suggested_model_class,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }
    fn msg(role: &str, content: &str) -> Message {
        Message {
            role: role.into(),
            content: content.into(),
        }
    }

    #[test]
    fn trivial_greeting_maps_to_fast() {
        // "hi": prompt_length=2, count=1, diversity=1.0, no other signals.
        // score = 2/5000*0.2 + 1/20*0.1 + 1.0*0.1 = 0.00008 + 0.005 + 0.1 = 0.10508
        let r = analyze(&[msg("user", "hi")], &AdaptiveConfig::default());
        assert!(approx(r.score, 0.10508), "score={}", r.score);
        assert_eq!(r.tier, ComplexityTier::Trivial);
        assert_eq!(r.suggested_model_class, ModelClass::Fast);
        assert!(!r.factors.has_code_blocks);
        assert_eq!(r.factors.message_count, 1);
    }

    #[test]
    fn empty_messages_zero_score() {
        let r = analyze(&[], &AdaptiveConfig::default());
        assert!(approx(r.score, 0.0));
        assert_eq!(r.tier, ComplexityTier::Trivial);
        assert_eq!(r.factors.language_diversity, 0.0);
    }

    #[test]
    fn code_block_and_reasoning_raise_score_and_tier() {
        // Long-ish prompt with code block + reasoning + system + structured output.
        let msgs = vec![
            msg(
                "system",
                "You are a careful engineer. explain the algorithm and analyze trade-offs.",
            ),
            msg(
                "user",
                "implement a function to ```rust\nfn f(){}\n``` and format as json, compare the options",
            ),
            msg("assistant", "sure"),
        ];
        let r = analyze(&msgs, &AdaptiveConfig::default());
        assert!(r.factors.has_code_blocks);
        assert!(r.factors.has_system_prompt);
        assert!(r.factors.has_structured_output);
        assert!(r.factors.requires_code_generation);
        assert!(r.factors.reasoning_keywords >= 3); // explain, analyze, compare, algorithm...
        assert_eq!(r.factors.multi_turn_depth, 1);
        // Rich input must score higher than the trivial greeting.
        assert!(r.score > 0.10508, "score={}", r.score);
        // tier must be above trivial
        assert_ne!(r.tier, ComplexityTier::Trivial);
    }

    #[test]
    fn force_premium_overrides_tier() {
        // A config with forcePremiumAbove = 0.0 forces premium for ANY score.
        let cfg = AdaptiveConfig {
            force_premium_above: 0.0,
            thresholds: None,
        };
        let r = analyze(&[msg("user", "hi")], &cfg);
        assert_eq!(r.suggested_model_class, ModelClass::Premium);
    }

    #[test]
    fn tier_boundaries() {
        let t = Thresholds::default();
        assert_eq!(score_to_tier(0.15, &t), ComplexityTier::Trivial); // <= trivial
        assert_eq!(score_to_tier(0.16, &t), ComplexityTier::Simple); // > trivial, <= simple
        assert_eq!(score_to_tier(0.35, &t), ComplexityTier::Simple);
        assert_eq!(score_to_tier(0.6, &t), ComplexityTier::Moderate);
        assert_eq!(score_to_tier(0.8, &t), ComplexityTier::Complex);
        assert_eq!(score_to_tier(0.9, &t), ComplexityTier::Expert); // > complex
    }

    #[test]
    fn tier_to_class_mapping() {
        assert_eq!(tier_to_model_class(ComplexityTier::Trivial, 0.1, 0.9), ModelClass::Fast);
        assert_eq!(tier_to_model_class(ComplexityTier::Simple, 0.3, 0.9), ModelClass::Standard);
        assert_eq!(tier_to_model_class(ComplexityTier::Moderate, 0.5, 0.9), ModelClass::Capable);
        assert_eq!(tier_to_model_class(ComplexityTier::Complex, 0.7, 0.9), ModelClass::Premium);
        assert_eq!(tier_to_model_class(ComplexityTier::Expert, 0.95, 0.9), ModelClass::Premium); // forced (0.95>=0.9)
        // expert without force:
        assert_eq!(tier_to_model_class(ComplexityTier::Expert, 0.85, 0.9), ModelClass::Frontier);
    }

    #[test]
    fn utf16_length_parity() {
        // JS string.length counts UTF-16 code units; an astral char (emoji) = 2.
        let r = analyze(&[msg("user", "a\u{1F600}b")], &AdaptiveConfig::default());
        // "a😀b" = a(1) + 😀(2 UTF-16 units) + b(1) = 4
        assert_eq!(r.factors.prompt_length, 4);
    }
}