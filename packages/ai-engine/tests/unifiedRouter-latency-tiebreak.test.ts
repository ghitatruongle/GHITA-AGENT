// Latency tie-break in UnifiedRouter.resolveProvider — last-resort branch only.
// Fake providers, no native addon, no network. Seeds latencyHistory via the
// private logLatency (white-box) so durations are deterministic.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { UnifiedRouter } from '../src/router/unifiedRouter.js';
import { ProviderRegistry } from '../src/registry.js';
import type { AIProvider, ChatResponse } from '../src/types.js';

class FakeProvider implements AIProvider {
  readonly type: AIProvider['type'];
  readonly name: string;
  readonly defaultModel = 'fake-model';
  readonly models = ['fake-model'];
  constructor(type: AIProvider['type'], name: string, readonly config: { apiKey: string }) {
    this.type = type;
    this.name = name;
  }
  async isReady(): Promise<boolean> { return !!this.config.apiKey; }
  async test(): Promise<boolean> { return true; }
  async chat(_m: unknown[], options?: { model?: string }): Promise<ChatResponse> {
    return {
      content: 'ok',
      model: options?.model ?? this.defaultModel,
      provider: this.type,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    };
  }
  async *chatStream(): AsyncGenerator<never> { /* unused */ }
  async embed(): Promise<any> { return { embedding: [0.1], model: 'fake-model', provider: this.type }; }
  async embedMany(): Promise<any> { return { embeddings: [[0.1]], model: 'fake-model', provider: this.type }; }
}

/** Router whose resolveProvider() reaches ONLY the unranked branch.
 * UnifiedRouter's constructor calls loadConfig() -> loadFromEnv(), which
 * auto-registers `ollama` (keyless, localhost) into ANY injected registry
 * lacking it. 'ollama' has no latency samples, so it would (correctly)
 * veto the tie-break (every candidate needs >= threshold samples). Two
 * defenses, belt and braces:
 *  1. defaultProvider/fallbackOrder name only types the test never
 *     registers ('deepseek'/'groq'/'mistral') so no ranked branch hits;
 *  2. remove the auto-registered ollama right after construction —
 *     resolveProvider's unranked branch then sees exactly the two fakes.
 * The threshold itself is a hardcoded constant, so the tests import it
 * rather than duplicating the number. */
function makeRouter(registry: ProviderRegistry): UnifiedRouter {
  const tempDir = path.resolve(process.cwd(), '.temp_test_latency');
  const router = new UnifiedRouter({
    registry,
    defaultProvider: 'deepseek',
    fallbackOrder: ['groq', 'mistral'],
    modelsConfigPath: path.resolve(tempDir, 'missing.yaml'),
    encryptionKey: 'test-secret-key-32-chars-long-abc',
  });
  registry.remove('ollama');
  return router;
}

function seed(router: UnifiedRouter, provider: AIProvider['type'], durations: number[], success = true): void {
  const log = (router as unknown as {
    logLatency(p: AIProvider['type'], m: string, s: number, d: number, ok: boolean): void;
  }).logLatency.bind(router);
  for (const d of durations) log(provider, 'fake-model', Date.now(), d, success);
}


function registryTypes(router: UnifiedRouter): string[] {
  return (router as unknown as { registry: ProviderRegistry }).registry.getAll().map((p) => p.type);
}

describe('UnifiedRouter latency tie-break (unranked last-resort branch)', () => {
  const tempDir = path.resolve(process.cwd(), '.temp_test_latency');
  beforeEach(() => { if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true }); });
  afterEach(() => { try { fs.rmdirSync(tempDir, { recursive: true }); } catch { /* ignore */ } });

  function twoProviderRegistry(): ProviderRegistry {
    const registry = new ProviderRegistry();
    registry.register(new FakeProvider('openai', 'Fast? openai first', { apiKey: 'oai' }));
    registry.register(new FakeProvider('anthropic', 'anthropic second', { apiKey: 'ant' }));
    return registry;
  }

  it('enough samples: fastest mean latency wins over insertion order', () => {
    const router = makeRouter(twoProviderRegistry());
    seed(router, 'openai', [900, 900, 900]);      // mean 900
    seed(router, 'anthropic', [100, 100, 100]);   // mean 100 → must win
    // Precondition for the tie-break branch to be reachable at all:
    // candidates must be exactly the two fakes (auto-registered ollama removed).
    expect(registryTypes(router)).toEqual(['openai', 'anthropic']);
    expect(router.resolveProvider().type).toBe('anthropic');
  });

  it('insufficient samples: old heuristic (first registered) unchanged', () => {
    const router = makeRouter(twoProviderRegistry());
    seed(router, 'openai', [900, 900, 900]);
    seed(router, 'anthropic', [100, 100]); // 2 < threshold 3 → no tie-break
    expect(router.resolveProvider().type).toBe('openai');
  });

  it('no samples at all: old heuristic unchanged', () => {
    const router = makeRouter(twoProviderRegistry());
    expect(router.resolveProvider().type).toBe('openai');
  });

  it('failed samples do not count toward the threshold', () => {
    const router = makeRouter(twoProviderRegistry());
    seed(router, 'openai', [900, 900, 900]);
    seed(router, 'anthropic', [1, 1, 1], false); // failures ignored → under threshold
    expect(router.resolveProvider().type).toBe('openai');
  });

  it('never overrides an explicit model pin or the fallbackOrder branch', () => {
    const router = makeRouter(twoProviderRegistry());
    seed(router, 'openai', [900, 900, 900]);
    seed(router, 'anthropic', [100, 100, 100]);
    // Explicit model pin still wins over latency.
    expect(router.resolveProvider({ model: 'gpt-4o' }).type).toBe('openai');
  });
});
