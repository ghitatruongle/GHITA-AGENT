import * as crypto from 'node:crypto';
import type {
  CacheEntry,
  LRUCacheConfig,
  CacheInvalidationEvent,
  CacheEventListener,
  CacheStats,
} from './types.js';

const DEFAULT_CONFIG: LRUCacheConfig = {
  maxSize: 1000,
  defaultTTL: 5 * 60 * 1000, // 5 minutes
  evictionPolicy: 'lru',
  refreshOnAccess: false,
  cleanupInterval: 60_000,
  maxMemoryBytes: 0,
};

/**
 * LRU cache with TTL expiration and event-driven invalidation.
 * Uses a doubly-linked list for O(1) LRU operations.
 *
 * The list nodes live in `map` (each CacheEntry carries prev/next), so no
 * parallel `string[]` ordering array is needed — that array made every access
 * O(n) via `indexOf` + `splice`, which defeats the point of an LRU cache.
 */
export class LRUCache<T = unknown> {
  private config: LRUCacheConfig;
  private map = new Map<string, CacheEntry<T>>();
  /** LRU end of the list (evicted first). */
  private head: CacheEntry<T> | null = null;
  /** MRU end of the list. */
  private tail: CacheEntry<T> | null = null;
  private listeners = new Map<string, Set<CacheEventListener>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private _stats: CacheStats;
  private globalListeners: CacheEventListener[] = [];
  
  private totalBytes = 0;

  constructor(config?: Partial<LRUCacheConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this._stats = this.emptyStats();

    if (this.config.cleanupInterval > 0) {
      this.cleanupTimer = setInterval(() => {
        this.evictExpired();
      }, this.config.cleanupInterval);
      // Allow process to exit even if timer is active
      if (
        this.cleanupTimer &&
        typeof this.cleanupTimer === 'object' &&
        'unref' in this.cleanupTimer
      ) {
        this.cleanupTimer.unref();
      }
    }
  }

  // --- Public API ---

  get(key: string): T | null {
    const entry = this.map.get(key);
    if (!entry) {
      this._stats.misses++;
      return null;
    }

    // Check TTL
    if (entry.expiresAt !== null && entry.expiresAt < Date.now()) {
      this.delete(key);
      this._stats.misses++;
      return null;
    }

    // Update access metadata
    entry.hitCount++;
    entry.lastAccessedAt = Date.now();
    if (this.config.refreshOnAccess && this.config.defaultTTL !== null) {
      entry.expiresAt = Date.now() + this.config.defaultTTL;
    }

    // Move to MRU position
    this.moveToMRU(key);

    this._stats.hits++;
    return entry.value;
  }

  set(
    key: string,
    value: T,
    options?: { ttl?: number; tags?: string[]; embedding?: number[] },
  ): void {
    const existing = this.map.get(key);
    const ttl = options?.ttl ?? this.config.defaultTTL;
    const size = this.estimateSize(value);

    const entry: CacheEntry<T> = {
      key,
      value,
      createdAt: Date.now(),
      expiresAt: ttl !== null ? Date.now() + ttl : null,
      hitCount: existing?.hitCount ?? 0,
      lastAccessedAt: Date.now(),
      size,
      tags: options?.tags ?? existing?.tags ?? [],
      embedding: options?.embedding ?? existing?.embedding,
    };

    if (existing) {
      this.totalBytes += size - (existing.size ?? 0);
      this.map.set(key, entry);
      // Keep the existing node position but refresh its pointers.
      entry.prev = existing.prev ?? null;
      entry.next = existing.next ?? null;
      if (entry.prev) entry.prev.next = entry;
      else this.head = entry;
      if (entry.next) entry.next.prev = entry;
      else this.tail = entry;
      this.moveToMRU(key);
    } else {
      
      while (this.map.size >= this.config.maxSize) {
        this.evictOne();
      }
      this.map.set(key, entry);
      this.appendToMRU(entry);
      this.totalBytes += size;
      if (this.config.maxMemoryBytes > 0) {
        let guard = 0;
        while (this.totalBytes > this.config.maxMemoryBytes && guard++ < 10_000) {
          this.evictOne();
        }
      }
    }

    this._stats.sets++;
  }

  has(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== null && entry.expiresAt < Date.now()) {
      this.delete(key);
      return false;
    }
    return true;
  }

  delete(key: string): boolean {
    const entry = this.map.get(key);
    const existed = this.map.delete(key);
    if (existed) {
      if (entry) this.unlink(entry);
      this.totalBytes = Math.max(0, this.totalBytes - (entry?.size ?? 0));
      this._stats.deletes++;
    }
    return existed;
  }

  clear(): void {
    const keys = Array.from(this.map.keys());
    this.map.clear();
    this.head = null;
    this.tail = null;
    this.totalBytes = 0;
    if (keys.length > 0) {
      this.emit({ type: 'manual', keys });
    }
  }

  /** Invalidate all entries matching a tag */
  invalidateByTag(tag: string): string[] {
    const keys: string[] = [];
    for (const [key, entry] of this.map) {
      if (entry.tags.includes(tag)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      const entry = this.map.get(key);
      if (entry) {
        this.unlink(entry);
        this.map.delete(key);
      }
    }
    if (keys.length > 0) {
      this.emit({ type: 'tag', tag, keys });
    }
    return keys;
  }

  /** Invalidate all entries matching a regex pattern */
  invalidateByPattern(pattern: string | RegExp): string[] {
    const regex = typeof pattern === 'string' ? new RegExp(pattern) : pattern;
    const keys: string[] = [];
    for (const key of this.map.keys()) {
      if (regex.test(key)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      const entry = this.map.get(key);
      if (entry) {
        this.unlink(entry);
        this.map.delete(key);
      }
    }
    if (keys.length > 0) {
      this.emit({ type: 'pattern', pattern: regex.source, keys });
    }
    return keys;
  }

  /** Batch set multiple entries */
  setMany(entries: Array<{ key: string; value: T; ttl?: number; tags?: string[] }>): void {
    for (const e of entries) {
      this.set(e.key, e.value, { ttl: e.ttl, tags: e.tags });
    }
  }

  /** Batch get multiple entries */
  getMany(keys: string[]): Map<string, T> {
    const result = new Map<string, T>();
    for (const key of keys) {
      const val = this.get(key);
      if (val !== null) {
        result.set(key, val);
      }
    }
    return result;
  }

  /** Get all entries (snapshot) */
  entries(): CacheEntry<T>[] {
    return Array.from(this.map.values());
  }

  /** Get top-N most accessed keys */
  topKeys(n: number): Array<{ key: string; hitCount: number; value: T }> {
    return Array.from(this.map.values())
      .sort((a, b) => b.hitCount - a.hitCount)
      .slice(0, n)
      .map((e) => ({ key: e.key, hitCount: e.hitCount, value: e.value }));
  }

  get size(): number {
    return this.map.size;
  }

  get stats(): CacheStats {
    return { ...this._stats, size: this.map.size };
  }

  /** Subscribe to invalidation events */
  on(listener: CacheEventListener): () => void {
    this.globalListeners.push(listener);
    return () => {
      this.globalListeners = this.globalListeners.filter((l) => l !== listener);
    };
  }

  /** Subscribe to events for a specific event type */
  onEvent(type: string, listener: CacheEventListener): () => void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)?.add(listener);
    return () => {
      this.listeners.get(type)?.delete(listener);
    };
  }

  /** Stop the cleanup timer and release resources */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.listeners.clear();
    this.globalListeners = [];
  }

  // --- Private ---

  /** Detach an entry from the LRU list. O(1). */
  private unlink(entry: CacheEntry<T>): void {
    const { prev, next } = entry;
    if (prev) prev.next = next;
    else this.head = next ?? null;
    if (next) next.prev = prev;
    else this.tail = prev ?? null;
    entry.prev = null;
    entry.next = null;
  }

  /** Append an entry at the MRU end. O(1). */
  private appendToMRU(entry: CacheEntry<T>): void {
    entry.prev = this.tail;
    entry.next = null;
    if (this.tail) this.tail.next = entry;
    else this.head = entry;
    this.tail = entry;
  }

  /** Move an existing entry to the MRU end. O(1). */
  private moveToMRU(key: string): void {
    const entry = this.map.get(key);
    if (!entry) return;
    if (this.tail === entry) return;
    this.unlink(entry);
    this.appendToMRU(entry);
  }

  private evictOne(): void {
    if (!this.head) return;

    let victim: CacheEntry<T> | undefined;

    switch (this.config.evictionPolicy) {
      case 'lru':
      case 'fifo': {
        victim = this.head;
        break;
      }
      case 'lfu': {
        // Least-frequently-used still needs a scan; it is not the default path.
        let minHits = Infinity;
        for (let node: CacheEntry<T> | null | undefined = this.head; node; node = node.next) {
          if (node.hitCount < minHits) {
            minHits = node.hitCount;
            victim = node;
          }
        }
        break;
      }
    }

    if (victim) {
      this.unlink(victim);
      this.map.delete(victim.key);
      this.totalBytes = Math.max(0, this.totalBytes - (victim.size ?? 0));
      this._stats.evictions++;
      this.emit({ type: 'eviction', keys: [victim.key], reason: 'size' });
    }
  }

  memoryBytes(): number {
    return this.totalBytes;
  }

  private evictExpired(): void {
    const now = Date.now();
    const expiredKeys: string[] = [];

    for (const [key, entry] of this.map) {
      if (entry.expiresAt !== null && entry.expiresAt < now) {
        expiredKeys.push(key);
        this.unlink(entry);
        this.map.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - (entry.size ?? 0));
      }
    }

    if (expiredKeys.length > 0) {
      this.emit({ type: 'ttl', keys: expiredKeys });
    }
  }

  private emit(event: CacheInvalidationEvent): void {
    for (const listener of this.globalListeners) {
      try {
        listener(event);
      } catch {
        // Listener error should not break cache
      }
    }
    const typeListeners = this.listeners.get(event.type);
    if (typeListeners) {
      for (const listener of typeListeners) {
        try {
          listener(event);
        } catch {
          // Listener error should not break cache
        }
      }
    }
  }

  private estimateSize(value: unknown): number {
    try {
      const str = JSON.stringify(value);
      return str ? str.length * 2 : 64; // Rough UTF-16 estimate
    } catch {
      return 64;
    }
  }

  /** Generate a deterministic cache key from input */
  static hashKey(input: string, prefix?: string): string {
    const hash = crypto.createHash('sha256').update(input).digest('hex').substring(0, 16);
    return prefix ? `${prefix}:${hash}` : hash;
  }

  private emptyStats(): CacheStats {
    return {
      hits: 0,
      misses: 0,
      evictions: 0,
      sets: 0,
      deletes: 0,
      size: 0,
      hitRate: 0,
      averageLatencyMs: 0,
      semanticHits: 0,
      semanticMisses: 0,
    };
  }
}
