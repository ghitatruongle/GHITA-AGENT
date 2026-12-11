// Native `scanSecrets` wiring for SecretDetector.detect:
// - with a contract-correct scanSecrets registered, detect() equals the pure
//   JS reference (findings incl. maskedValue, redactedContent, summary), with
//   lookaround rules still found by JS and merged in;
// - with scanSecrets throwing or returning malformed findings (wrong
//   length, shifted spans, NaN confidence), detect() falls back to the JS
//   path and the results are identical;
// - with the addon absent entirely, results are the JS ones, untouched.
// Deterministic isolation: beforeEach registers a NEUTRAL `{}` fake so any
// real secscan .node on the machine can never leak in — per-instance probing
// then sees no scanSecrets/scanFast and both legs stay on JS for the pure-JS
// reference runs. afterEach unregisters so nothing leaks between files.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import { SecretDetector } from '../src/enterprise/secret-detection.js';
import type { SecretPattern } from '../src/enterprise/secret-detection.js';

type FakeRule = {
  type: string;
  provider: string;
  pattern: string;
  flags?: string;
  confidence: number;
  description: string;
};

type FakeFinding = {
  type: string;
  provider: string;
  value: string;
  start: number;
  end: number;
  confidence: number;
  description: string;
  maskedValue: string;
};

// Port of SecretDetector.maskSecret (private) for the fake's maskedValue.
function maskSecretFake(value: string): string {
  if (value.length <= 8) return '*'.repeat(value.length);
  const showPrefix = Math.min(4, Math.floor(value.length * 0.2));
  const showSuffix = Math.min(4, Math.floor(value.length * 0.1));
  return (
    value.substring(0, showPrefix) +
    '*'.repeat(value.length - showPrefix - showSuffix) +
    value.substring(value.length - showSuffix)
  );
}

// Contract-correct scanSecrets: per rule, flags-aware JS regex loop with the
// allowlist + min-length 8 skips, mirroring the native addon's semantics.
function scanSecretsFake(content: string, rules: FakeRule[], allowlist: string[] = []): FakeFinding[] {
  const allow = new Set(allowlist);
  const findings: FakeFinding[] = [];
  for (const rule of rules) {
    const regex = new RegExp(rule.pattern, rule.flags ?? '');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const value = match[0];
      if (allow.has(value)) continue;
      if (value.length < 8) continue;
      findings.push({
        type: rule.type,
        provider: rule.provider,
        value,
        start: match.index,
        end: match.index + value.length,
        confidence: rule.confidence,
        description: rule.description,
        maskedValue: maskSecretFake(value),
      });
      if (value.length === 0) regex.lastIndex++;
    }
  }
  return findings;
}

const LOOKAROUND_PATTERN: SecretPattern = {
  type: 'custom',
  provider: 'custom',
  pattern: /(?<=token=)[A-Z0-9]{12,}/g,
  confidence: 0.85,
  description: 'Lookaround Token',
};

const SAMPLES = [
  'key sk-abc123def456ghi789jkl012 and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij1234 end',
  'password=SuperSecretPass123456 then AKIAIOSFODNN7EXAMPLE plain text',
  'nothing secret here, just prose about tokens and keys',
  // Uppercase input for a `gi` rule: scanFast (flag-blind) would miss it.
  'AWS_SECRET_ACCESS_KEY=Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3',
  'token=LOOKAROUNDKEY123 and sk-abc123def456ghi789jkl012 both present',
];

beforeEach(() => {
  registerNative('secscan', {} as never);
});

afterEach(() => {
  unregisterNative('secscan');
});

function jsReference(options?: { customPatterns?: SecretPattern[]; allowlist?: string[] }) {
  unregisterNative('secscan');
  registerNative('secscan', {} as never); // no exports — pure JS, addon-proof
  return new SecretDetector(options);
}

describe('SecretDetector native scanSecrets (probe+fallback)', () => {
  it('matches the JS reference exactly when scanSecrets is contract-correct', () => {
    const options = { customPatterns: [LOOKAROUND_PATTERN] };
    registerNative('secscan', { scanSecrets: scanSecretsFake } as never);
    const native = new SecretDetector(options);
    const js = jsReference(options);

    for (const sample of SAMPLES) {
      expect(native.detect(sample), `native != JS for: ${sample}`).toEqual(js.detect(sample));
    }
    // The uppercase `gi` sample must be caught on BOTH paths — this is the
    // false-negative the flag-blind scanFast pre-filter used to swallow.
    expect(js.detect(SAMPLES[3]!).detected).toBe(true);
    expect(native.detect(SAMPLES[3]!).detected).toBe(true);
  });

  it('routes only compatible rules to native and passes the allowlist through', () => {
    const scanSecrets = vi.fn(scanSecretsFake);
    registerNative('secscan', { scanSecrets } as never);
    const detector = new SecretDetector({
      customPatterns: [LOOKAROUND_PATTERN],
      allowlist: ['sk-abc123def456ghi789jkl012'],
    });

    detector.detect('token=LOOKAROUNDKEY123');

    expect(scanSecrets).toHaveBeenCalledTimes(1);
    const firstCall = scanSecrets.mock.calls[0];
    expect(firstCall).toBeDefined();
    const [content, rules, allowlist] = firstCall!;
    expect(content).toBe('token=LOOKAROUNDKEY123');
    expect(Array.isArray(rules)).toBe(true);
    for (const rule of rules as FakeRule[]) {
      expect(rule).toMatchObject({
        type: expect.any(String),
        provider: expect.any(String),
        pattern: expect.any(String),
        confidence: expect.any(Number),
        description: expect.any(String),
      });
      expect(rule.pattern).not.toMatch(/\(\?[<=!]/);
    }
    expect(allowlist).toEqual(['sk-abc123def456ghi789jkl012']);
  });

  it('finds lookaround custom patterns via JS and merges them in order', () => {
    registerNative('secscan', { scanSecrets: scanSecretsFake } as never);
    const native = new SecretDetector({ customPatterns: [LOOKAROUND_PATTERN] });
    const js = jsReference({ customPatterns: [LOOKAROUND_PATTERN] });

    const sample = 'token=LOOKAROUNDKEY123 and sk-abc123def456ghi789jkl012';
    const nativeResult = native.detect(sample);
    expect(nativeResult).toEqual(js.detect(sample));
    expect(nativeResult.findings.map((f) => f.description)).toEqual([
      'Lookaround Token',
      'OpenAI API Key',
    ]);
    expect(nativeResult.findings[0]!.provider).toBe('custom');
  });

  it('falls back to JS when scanSecrets throws (e.g. a regex-crate-rejected pattern)', () => {
    const js = jsReference();
    const sample = SAMPLES[0]!;

    registerNative('secscan', {
      scanSecrets: () => {
        throw new Error('secscan: pattern unsupported');
      },
    } as never);
    const throwing = new SecretDetector();
    expect(throwing.detect(sample)).toEqual(js.detect(sample));
    // Latched off: a second scan must not call native again.
    const throwingSpy = vi.fn(() => {
      throw new Error('secscan: pattern unsupported');
    });
    registerNative('secscan', { scanSecrets: throwingSpy } as never);
    const latched = new SecretDetector();
    expect(latched.detect(sample)).toEqual(js.detect(sample));
    const callsAfterLatch = throwingSpy.mock.calls.length;
    latched.detect(sample);
    expect(throwingSpy.mock.calls.length).toBe(callsAfterLatch);
  });

  it('falls back to JS when findings are malformed (length, shifted span, NaN confidence)', () => {
    const js = jsReference();
    const sample = 'key sk-abc123def456ghi789jkl012 end';
    const expected = js.detect(sample);

    // value longer than end-start.
    const badLength = new SecretDetector();
    registerNative('secscan', {
      scanSecrets: (content: string) => {
        const good = scanSecretsFake(content, [
          {
            type: 'api_key',
            provider: 'openai',
            pattern: '\\bsk-[A-Za-z0-9]{20,}\\b',
            flags: 'g',
            confidence: 0.9,
            description: 'OpenAI API Key',
          },
        ]);
        return good.map((f) => (f.value += 'x'));
      },
    } as never);
    expect(badLength.detect(sample)).toEqual(expected);

    // Span shifted by one (value no longer the content slice at [start,end)).
    const shifted = new SecretDetector();
    registerNative('secscan', {
      scanSecrets: (content: string) => {
        const good = scanSecretsFake(content, [
          {
            type: 'api_key',
            provider: 'openai',
            pattern: '\\bsk-[A-Za-z0-9]{20,}\\b',
            flags: 'g',
            confidence: 0.9,
            description: 'OpenAI API Key',
          },
        ]);
        return good.map((f) => ({ ...f, start: f.start + 1, end: f.end + 1 }));
      },
    } as never);
    expect(shifted.detect(sample)).toEqual(expected);

    // NaN confidence.
    const nanConfidence = new SecretDetector();
    registerNative('secscan', {
      scanSecrets: (content: string) => {
        const good = scanSecretsFake(content, [
          {
            type: 'api_key',
            provider: 'openai',
            pattern: '\\bsk-[A-Za-z0-9]{20,}\\b',
            flags: 'g',
            confidence: 0.9,
            description: 'OpenAI API Key',
          },
        ]);
        return good.map((f) => ({ ...f, confidence: Number.NaN }));
      },
    } as never);
    expect(nanConfidence.detect(sample)).toEqual(expected);

    // Not an array at all.
    const notArray = new SecretDetector();
    registerNative('secscan', { scanSecrets: () => ({}) } as never);
    expect(notArray.detect(sample)).toEqual(expected);
  });

  it('suppresses allowlisted values through the native path', () => {
    registerNative('secscan', { scanSecrets: scanSecretsFake } as never);
    const options = { allowlist: ['sk-abc123def456ghi789jkl012'] };
    const native = new SecretDetector(options);
    const js = jsReference(options);

    const result = native.detect('key=sk-abc123def456ghi789jkl012 done');
    expect(result).toEqual(js.detect('key=sk-abc123def456ghi789jkl012 done'));
    expect(result.detected).toBe(false);
  });

  it('returns the JS result untouched when the addon is absent', () => {
    const empty = new SecretDetector();
    const sample = SAMPLES[0]!;
    const result = empty.detect(sample);
    expect(result.detected).toBe(true);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result).toEqual(
      new SecretDetector().detect(sample),
    );
  });

  it('native empty findings match the JS no-secrets result', () => {
    registerNative('secscan', { scanSecrets: () => [] } as never);
    const native = new SecretDetector();
    const js = jsReference();
    const benign = 'ordinary prose without credentials';
    expect(native.detect(benign)).toEqual(js.detect(benign));
    expect(native.detect(benign).detected).toBe(false);
  });
});
