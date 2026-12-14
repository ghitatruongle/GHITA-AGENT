// Shared heuristic token estimator (no native BPE).
//
// This is the single core formerly duplicated as one-off helpers in
// @ghita/code-graph (repo-map) and @ghita/ingest (splitters). It intentionally
// stays pure-TS heuristic: packages that need exact BPE counts keep their own
// native bridge (e.g. ai-engine's tokenizer). Keeping this module dependency-
// free (no imports at all) guarantees no package cycle: code-graph and ingest
// already depend on @ghita/shared, and shared never imports them back.

/** Default chars-per-token ratio for the heuristic estimator. */
export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * Rough token estimate: ~4 chars per token, rounded up.
 * Empty text estimates to 0 tokens.
 */
export function estimateTokens(text: string, charsPerToken: number = DEFAULT_CHARS_PER_TOKEN): number {
  if (!text) return 0;
  const ratio = charsPerToken > 0 ? charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  return Math.ceil(text.length / ratio);
}

/**
 * Token estimate clamped to a minimum of 1 (for chunk metadata, where an
 * empty/whitespace chunk still carries a nominal cost). Uses round-to-nearest
 * like the former ingest splitter helper, so large texts cost the same as
 * before (`Math.round`) while tiny inputs stay >= 1 via the clamp.
 */
export function estimateTokensMinOne(
  text: string,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): number {
  const ratio = charsPerToken > 0 ? charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  return Math.max(1, Math.round(text.length / ratio));
}
