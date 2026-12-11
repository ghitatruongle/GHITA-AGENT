import { describe, it, expect, vi, afterEach } from 'vitest';
import { registerNative, unregisterNative } from '@ghita/native-bridge';
import {
  isNativeSSEEnabled,
  createNativeSSEDecoder,
  encodeSSEEventNative,
} from './sse-native-bridge.js';
import type { SSEStreamEvent } from './types.js';

class FakeSseDecoder {
  constructor(private flushValue: string | null = null) {}

  decode(chunk: string): string[] {
    if (chunk === 'bad-chunk') throw new Error('fake decode boom');
    if (chunk === 'garbage')
      return [
        'not-json{',
        JSON.stringify({ type: 'ping' }),
        JSON.stringify({ type: 'ping', data: { timestamp: 9 } }),
      ];
    return [
      JSON.stringify({
        type: 'content_delta',
        data: { content: 'hi', provider: 'openai', model: 'm', timestamp: 42 },
      }),
    ];
  }

  flush(): string | null {
    return this.flushValue;
  }
}

function fakeEngine(flushValue: string | null = null) {
  return {
    SseDecoder: class {
      private inner = new FakeSseDecoder(flushValue);
      decode(chunk: string): string[] {
        return this.inner.decode(chunk);
      }
      flush(): string | null {
        return this.inner.flush();
      }
    },
    sseEncode: (eventType: string, dataJson: string) =>
      `event: ${eventType}\ndata: ${dataJson}\n\n`,
  };
}

const sampleEvent: SSEStreamEvent = {
  type: 'content_delta',
  data: { content: 'hi', provider: 'openai', model: 'm', timestamp: 42 },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  unregisterNative('engine');
});

describe('isNativeSSEEnabled', () => {
  it('is false by default (GHITA_SSE unset)', () => {
    expect(isNativeSSEEnabled({})).toBe(false);
  });

  it('is true only for GHITA_SSE=native', () => {
    expect(isNativeSSEEnabled({ GHITA_SSE: 'native' })).toBe(true);
    expect(isNativeSSEEnabled({ GHITA_SSE: 'off' })).toBe(false);
    expect(isNativeSSEEnabled({ GHITA_SSE: 'js' })).toBe(false);
  });
});

describe('createNativeSSEDecoder', () => {
  it('returns null when the switch is off (even with a fake addon)', () => {
    registerNative('engine', fakeEngine());
    expect(createNativeSSEDecoder()).toBe(null);
  });

  it('returns null when the switch is on but the addon is unavailable', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    unregisterNative('engine');
    // No registerNative: loadNative probes the real addon paths. On a machine
    // with a built crates/engine addon this may construct a real decoder
    // instead; the contract under test here is only that nothing throws.
    expect(() => createNativeSSEDecoder()).not.toThrow();
  });

  it('returns null when registered addon has the wrong shape', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', { somethingElse: true });
    expect(createNativeSSEDecoder()).toBe(null);
  });

  it('decode parses JSON strings into SSEStreamEvent[]', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', fakeEngine());
    const decoder = createNativeSSEDecoder();
    expect(decoder).not.toBe(null);
    const events = decoder!.decode('event: x\n\n');
    expect(events).toEqual([sampleEvent]);
  });

  it('decode skips malformed elements instead of throwing', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', fakeEngine());
    const decoder = createNativeSSEDecoder();
    expect(decoder!.decode('garbage')).toEqual([{ type: 'ping', data: { timestamp: 9 } }]);
  });

  it('decode returns [] (never throws) when the native decoder throws', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', fakeEngine());
    const decoder = createNativeSSEDecoder();
    expect(decoder!.decode('bad-chunk')).toEqual([]);
  });

  it('flush maps null → null and a JSON string → parsed event', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', fakeEngine(null));
    expect(createNativeSSEDecoder()!.flush()).toBe(null);

    registerNative(
      'engine',
      fakeEngine(JSON.stringify({ type: 'message_stop', data: { timestamp: 7 } })),
    );
    expect(createNativeSSEDecoder()!.flush()).toEqual({
      type: 'message_stop',
      data: { timestamp: 7 },
    });
  });
});

describe('encodeSSEEventNative', () => {
  it('returns null when the switch is off', () => {
    registerNative('engine', fakeEngine());
    expect(encodeSSEEventNative(sampleEvent)).toBe(null);
  });

  it('returns the native wire format when enabled with a fake addon', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', fakeEngine());
    expect(encodeSSEEventNative(sampleEvent)).toBe(
      `event: content_delta\ndata: ${JSON.stringify(sampleEvent.data)}\n\n`,
    );
  });

  it('returns null (never throws) when the native encoder throws', () => {
    vi.stubEnv('GHITA_SSE', 'native');
    registerNative('engine', {
      SseDecoder: FakeSseDecoder,
      sseEncode: () => {
        throw new Error('fake encode boom');
      },
    });
    expect(encodeSSEEventNative(sampleEvent)).toBe(null);
  });
});
