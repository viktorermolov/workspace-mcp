/** Same cap as better-auth 1.7.28's default in-memory rate-limit Map. */
const MEMORY_STORE_MAX_ENTRIES = 100_000;

/**
 * Per-auth-instance memory store for better-auth rate limits.
 * better-auth's built-in `storage: "memory"` uses a module-level Map shared by
 * every `betterAuth()` call in the process, so parallel in-process test services
 * would share one passkey-registration budget. Each createAuth gets its own store.
 *
 * Prunes expired keys on each consume and caps the Map at 100,000 entries, matching
 * better-auth 1.7.28's default memory backend.
 */
export function createMemoryRateLimitStorage(opts?: {
  maxEntries?: number;
  now?: () => number;
}) {
  const maxEntries = opts?.maxEntries ?? MEMORY_STORE_MAX_ENTRIES;
  const clock = opts?.now ?? Date.now;
  const store = new Map<string, { count: number; lastRequest: number; expiresAt: number }>();

  function prune(now: number) {
    for (const [key, entry] of store) {
      if (now >= entry.expiresAt) store.delete(key);
    }
    if (store.size <= maxEntries) return;
    const overflow = store.size - maxEntries;
    let removed = 0;
    for (const key of store.keys()) {
      store.delete(key);
      if (++removed >= overflow) break;
    }
  }

  return {
    /** Entry count after the last consume's prune; for tests. */
    size() {
      return store.size;
    },
    async consume(key: string, rule: { window: number; max: number }) {
      const now = clock();
      prune(now);
      const windowMs = rule.window * 1000;
      const entry = store.get(key);
      const active = entry && now < entry.expiresAt ? entry : undefined;

      if (!active || now - active.lastRequest >= windowMs) {
        store.set(key, { count: 1, lastRequest: now, expiresAt: now + windowMs });
        return { allowed: true as const, retryAfter: null };
      }
      if (active.count >= rule.max) {
        return {
          allowed: false as const,
          retryAfter: Math.max(1, Math.ceil((active.lastRequest + windowMs - now) / 1000)),
        };
      }
      store.set(key, {
        count: active.count + 1,
        lastRequest: now,
        expiresAt: now + windowMs,
      });
      return { allowed: true as const, retryAfter: null };
    },
  };
}
