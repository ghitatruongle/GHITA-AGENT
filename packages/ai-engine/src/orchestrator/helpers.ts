/**
 * Compute a stable cache key for a chat history.
 *
 * Uses Web Crypto's SHA-256 over a canonical JSON encoding (object keys
 * are sorted) so that two histories differing only in key order produce
 * the same hash. Falls back to a plain JSON string on environments
 * without `globalThis.crypto.subtle` (older Node test runners).
 */
export async function stableMessageKey(
  messages: ReadonlyArray<{
    role: string;
    content: string | unknown;
    name?: string;
    toolCallId?: string;
  }>,
): Promise<string> {
  const canonical = JSON.stringify(messages, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        out[key] = (v as Record<string, unknown>)[key];
      }
      return out;
    }
    return v;
  });

  // Node 20+ and modern browsers expose globalThis.crypto.subtle
  const subtle = (
    globalThis as {
      crypto?: { subtle?: { digest: (algo: string, data: Uint8Array) => Promise<ArrayBuffer> } };
    }
  ).crypto?.subtle;
  if (subtle) {
    try {
      const enc = new TextEncoder().encode(canonical);
      const digest = await subtle.digest('SHA-256', enc);
      const bytes = new Uint8Array(digest);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `sha256:${hex}`;
    } catch {
      // fall through
    }
  }
  return `plain:${canonical}`;
}

/**
 * Resolve the model a provider will actually use for a request.
 *
 * Providers resolve their model internally via a protected `getModel`
 * (`options.model || config.defaultModel || defaultModel`). When that
 * method is reachable at runtime we reuse it so the cache scope matches
 * the model the provider really ran; otherwise fall back to
 * `options.model || provider.defaultModel || 'default'`. Never derived
 * from a cached response.
 */
export function resolveModelForCache(
  provider: { type: string; defaultModel?: string },
  options?: { model?: string },
): string {
  try {
    const getModel = (
      provider as unknown as { getModel?: (o?: { model?: string }) => string }
    ).getModel;
    if (typeof getModel === 'function') {
      const resolved = getModel.call(provider, options);
      if (resolved) return resolved;
    }
  } catch {
    // fall through to the plain resolution below
  }
  return options?.model || provider.defaultModel || 'default';
}

/**
 * Scoped semantic-cache key for a chat request (T2-H7).
 *
 * The bare message hash is NOT enough: a cached response produced by one
 * provider/model (or with different sampling options) must never be
 * replayed for a different target. This key binds the message hash to the
 * resolved provider type, the resolved model, and the output-affecting
 * options present on the request. Fields left undefined are serialized as
 * null consistently, so "absent" and "explicit undefined" collide (as they
 * should) while any concrete difference produces a different key.
 */
export async function stableScopedChatCacheKey(input: {
  provider: { type: string; defaultModel?: string };
  model: string;
  messages: ReadonlyArray<{
    role: string;
    content: string | unknown;
    name?: string;
    toolCallId?: string;
  }>;
  options?: {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    stop?: string[];
    tools?: unknown;
    toolChoice?: string;
  };
}): Promise<string> {
  const messageKey = await stableMessageKey(input.messages);
  const scope = {
    provider: input.provider.type,
    model: input.model,
    messageKey,
    temperature: input.options?.temperature ?? null,
    maxTokens: input.options?.maxTokens ?? null,
    topP: input.options?.topP ?? null,
    stop: input.options?.stop ?? null,
    tools: input.options?.tools ?? null,
    toolChoice: input.options?.toolChoice ?? null,
  };
  return stableMessageKey([{ role: 'cache-scope', content: scope }]);
}
