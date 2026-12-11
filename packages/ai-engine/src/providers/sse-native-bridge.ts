// GĐ2-B — thin TypeScript bridge to the native (Rust/napi) SSE codec.
// Opt-in only: GHITA_SSE=native enables it; by default the pure-JS
// SSEDecoder/SSEEncoder in ./sse-stream.js remain the primary path and are
// untouched by this module. Every entry point degrades to null when the
// switch is off or the `engine` addon is missing / has the wrong shape, so
// callers can fall back to the JS implementation.

import { loadNative } from '@ghita/native-bridge';
import type { SSEStreamEvent } from './types.js';

/** Native impl shape, per the Rust contract (crates/engine). */
export interface SseNativeDecoderInstance {
  decode(chunk: string): string[];
  flush(): string | null;
}

export interface SseNativeModule {
  SseDecoder: new () => SseNativeDecoderInstance;
  sseEncode(eventType: string, dataJson: string): string;
}

/**
 * True only when GHITA_SSE is exactly 'native' (case-insensitive), mirroring
 * isRustEngineEnabled() in ../rig-bridge.js. Any other value — including
 * unset — keeps the JS path.
 */
export function isNativeSSEEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.GHITA_SSE ?? '').toLowerCase() === 'native';
}

function hasNativeShape(mod: unknown): mod is SseNativeModule {
  if (typeof mod !== 'object' || mod === null) return false;
  const m = mod as Partial<SseNativeModule>;
  return typeof m.SseDecoder === 'function' && typeof m.sseEncode === 'function';
}

/** Load the `engine` addon, or null when disabled / unavailable / misshapen. */
function loadSseNative(): SseNativeModule | null {
  const loaded = loadNative<SseNativeModule | undefined>('engine', undefined);
  if (!loaded.native) return null;
  return hasNativeShape(loaded.impl) ? loaded.impl : null;
}

/** Parse one `{"type":...,"data":...}` JSON string; null on any malformation. */
function parseNativeEvent(raw: string): SSEStreamEvent | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; data?: unknown };
    if (typeof parsed?.type !== 'string' || parsed.data === null || parsed.data === undefined) {
      return null;
    }
    return parsed as unknown as SSEStreamEvent;
  } catch {
    return null;
  }
}

/**
 * Create a decoder backed by the native SseDecoder class.
 * Returns null when GHITA_SSE is off, the addon is unavailable/misshapen, or
 * construction throws — the caller keeps using the JS SSEDecoder.
 * decode()/flush() never throw: malformed JSON elements from Rust are
 * skipped, and a throwing native call yields [] / null respectively.
 */
export function createNativeSSEDecoder(): {
  decode(chunk: string): SSEStreamEvent[];
  flush(): SSEStreamEvent | null;
} | null {
  if (!isNativeSSEEnabled()) return null;
  const mod = loadSseNative();
  if (!mod) return null;

  let decoder: SseNativeDecoderInstance;
  try {
    decoder = new mod.SseDecoder();
  } catch {
    return null;
  }
  if (typeof decoder?.decode !== 'function' || typeof decoder?.flush !== 'function') {
    return null;
  }

  return {
    decode(chunk: string): SSEStreamEvent[] {
      let parts: string[];
      try {
        parts = decoder.decode(chunk);
      } catch {
        return [];
      }
      if (!Array.isArray(parts)) return [];
      const events: SSEStreamEvent[] = [];
      for (const part of parts) {
        if (typeof part !== 'string') continue;
        const event = parseNativeEvent(part);
        if (event) events.push(event);
      }
      return events;
    },
    flush(): SSEStreamEvent | null {
      let raw: string | null;
      try {
        raw = decoder.flush();
      } catch {
        return null;
      }
      if (typeof raw !== 'string') return null;
      return parseNativeEvent(raw);
    },
  };
}

/**
 * Encode one event via the native sseEncode().
 * Returns null when GHITA_SSE is off or the addon is unavailable/misshapen,
 * or when the native call throws/non-string — the caller uses the JS
 * SSEEncoder.encode() instead.
 */
export function encodeSSEEventNative(event: SSEStreamEvent): string | null {
  if (!isNativeSSEEnabled()) return null;
  const mod = loadSseNative();
  if (!mod) return null;
  try {
    const wire = mod.sseEncode(event.type, JSON.stringify(event.data));
    return typeof wire === 'string' ? wire : null;
  } catch {
    return null;
  }
}
