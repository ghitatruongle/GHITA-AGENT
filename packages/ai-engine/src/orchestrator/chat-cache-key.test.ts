// T2-H7: semantic-cache keys must be scoped to provider/model/options so a
// response from one target is never replayed for another.
import { describe, it, expect } from 'vitest';
import { stableScopedChatCacheKey, resolveModelForCache } from './helpers.js';

const messages = [{ role: 'user' as const, content: 'hello gate 7' }];
const openai = { type: 'openai' as const, defaultModel: 'gpt-x' };
const anthropic = { type: 'anthropic' as const, defaultModel: 'claude-x' };

describe('stableScopedChatCacheKey (T2-H7)', () => {
  it('same messages, different provider → different key', async () => {
    const a = await stableScopedChatCacheKey({ provider: openai, model: 'gpt-x', messages });
    const b = await stableScopedChatCacheKey({
      provider: anthropic,
      model: 'claude-x',
      messages,
    });
    expect(a).not.toBe(b);
  });

  it('same messages, different model → different key', async () => {
    const a = await stableScopedChatCacheKey({ provider: openai, model: 'gpt-x', messages });
    const b = await stableScopedChatCacheKey({ provider: openai, model: 'gpt-y', messages });
    expect(a).not.toBe(b);
  });

  it('different temperature/maxTokens → different key', async () => {
    const base = await stableScopedChatCacheKey({ provider: openai, model: 'gpt-x', messages });
    const hot = await stableScopedChatCacheKey({
      provider: openai,
      model: 'gpt-x',
      messages,
      options: { temperature: 1 },
    });
    const capped = await stableScopedChatCacheKey({
      provider: openai,
      model: 'gpt-x',
      messages,
      options: { maxTokens: 128 },
    });
    expect(base).not.toBe(hot);
    expect(base).not.toBe(capped);
  });

  it('identical inputs → identical key', async () => {
    const a = await stableScopedChatCacheKey({
      provider: openai,
      model: 'gpt-x',
      messages,
      options: { temperature: 0.5, maxTokens: 256 },
    });
    const b = await stableScopedChatCacheKey({
      provider: openai,
      model: 'gpt-x',
      messages,
      options: { temperature: 0.5, maxTokens: 256 },
    });
    expect(a).toBe(b);
  });

  it('undefined options serialize consistently (absent ≡ explicit undefined)', async () => {
    const a = await stableScopedChatCacheKey({ provider: openai, model: 'gpt-x', messages });
    const b = await stableScopedChatCacheKey({
      provider: openai,
      model: 'gpt-x',
      messages,
      options: { temperature: undefined, maxTokens: undefined },
    });
    expect(a).toBe(b);
  });
});

describe('resolveModelForCache', () => {
  it('prefers options.model, then provider.defaultModel, then "default"', () => {
    expect(resolveModelForCache(openai, { model: 'gpt-y' })).toBe('gpt-y');
    expect(resolveModelForCache(openai)).toBe('gpt-x');
    expect(resolveModelForCache({ type: 'custom', defaultModel: '' })).toBe('default');
  });
});
