// Native wiring for ProviderRecommendationSystem.detectTaskType
// (routingDetectTaskType — audit routing, modelled on
// cache/semantic-dedup-native.test.ts):
// - with the addon registered, detectTaskType() delegates to
//   routingDetectTaskType and returns its verdict verbatim (incl. 'general');
// - with routingDetectTaskType absent, throwing, or returning an implausible
//   value, the original JS keyword scan runs unchanged (behaviour-identical
//   fallback).
// recommend.ts caches the resolved addon object (positive-only), so ONE fake
// object is registered before the first detectTaskType() call and each test
// flips its behaviour via `mode`. Fakes are hand-rolled → CI-safe with or
// without a built crates/routing addon.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerNative } from '@ghita/native-bridge';
import { ProviderRecommendationSystem } from './recommend.js';
import type { ChatMessage } from '../types.js';

const user = (content: string): ChatMessage[] => [{ role: 'user', content }];

type DetectMode = 'verdict' | 'throw' | 'implausible' | 'absent';
let mode: DetectMode = 'verdict';
let verdict = 'debugging';
const detectSpy = vi.fn((_text: string): string => {
  if (mode === 'throw') throw new Error('addon boom');
  if (mode === 'implausible') return 'not-a-task-type';
  return verdict;
});

// The cached addon object is held by reference in recommend.ts, so deleting
// routingDetectTaskType in 'absent' mode is observed by later calls.
const fakeRouting: Record<string, unknown> = {
  routingDetectTaskType: (text: string) => detectSpy(text),
};
registerNative('routing', fakeRouting as never);

beforeEach(() => {
  mode = 'verdict';
  verdict = 'debugging';
  detectSpy.mockClear();
  fakeRouting.routingDetectTaskType = (text: string) => detectSpy(text);
});

describe('ProviderRecommendationSystem.detectTaskType native wiring', () => {
  it('delegates to routingDetectTaskType when the addon provides it', () => {
    const system = new ProviderRecommendationSystem();

    expect(system.detectTaskType(user('anything at all'))).toBe('debugging');
    expect(detectSpy).toHaveBeenCalledTimes(1);
    expect(detectSpy).toHaveBeenCalledWith('anything at all');
  });

  it('passes the joined RAW user text (Rust lowercases internally)', () => {
    verdict = 'explanation';
    const system = new ProviderRecommendationSystem();

    const result = system.detectTaskType([
      { role: 'system', content: 'ignore me debug error' },
      { role: 'user', content: 'Please EXPLAIN this' },
      { role: 'assistant', content: 'ignore me too' },
      { role: 'user', content: 'Second Part' },
    ]);

    expect(result).toBe('explanation');
    expect(detectSpy).toHaveBeenCalledWith('Please EXPLAIN this Second Part');
  });

  it('returns general verbatim from native for keyword-free text', () => {
    verdict = 'general';
    const system = new ProviderRecommendationSystem();

    // JS alone would also say 'general' here — the point is the native call
    // is taken and trusted for the empty-keyword case too.
    expect(system.detectTaskType(user('hello there'))).toBe('general');
    expect(detectSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the JS scan when routingDetectTaskType throws', () => {
    mode = 'throw';
    const system = new ProviderRecommendationSystem();

    expect(system.detectTaskType(user('debug this error and fix bug crash'))).toBe('debugging');
    expect(system.detectTaskType(user('please explain how does this work'))).toBe('explanation');
    expect(system.detectTaskType(user('hello there'))).toBe('general');
  });

  it('falls back to the JS scan on an implausible native verdict', () => {
    mode = 'implausible';
    const system = new ProviderRecommendationSystem();

    expect(system.detectTaskType(user('debug this error and fix bug crash'))).toBe('debugging');
  });

  it('falls back to the JS scan when routingDetectTaskType is absent', () => {
    delete fakeRouting.routingDetectTaskType;
    const system = new ProviderRecommendationSystem();

    expect(system.detectTaskType(user('implement write code now'))).toBe('code-generation');
    expect(system.detectTaskType(user('hello there'))).toBe('general');
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it('short-circuits to general with no user messages (native untouched)', () => {
    const system = new ProviderRecommendationSystem();

    expect(system.detectTaskType([])).toBe('general');
    expect(system.detectTaskType([{ role: 'system', content: 'debug error' }])).toBe('general');
    expect(detectSpy).not.toHaveBeenCalled();
  });
});
