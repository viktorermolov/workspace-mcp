/**
 * Per-auth-instance memory store for better-auth rate limits.
 * better-auth's built-in `storage: "memory"` uses a module-level Map shared by
 * every `betterAuth()` call in the process, so parallel in-process test services
 * would share one passkey-registration budget. Each createAuth gets its own store.
 */
export function createMemoryRateLimitStorage() {
  const store = new Map<string, { count: number; lastRequest: number }>();
  return {
    async consume(key: string, rule: { window: number; max: number }) {
      const now = Date.now();
      const windowMs = rule.window * 1000;
      const entry = store.get(key);
      if (!entry || now - entry.lastRequest >= windowMs) {
        store.set(key, { count: 1, lastRequest: now });
        return { allowed: true as const, retryAfter: null };
      }
      if (entry.count >= rule.max) {
        return {
          allowed: false as const,
          retryAfter: Math.max(1, Math.ceil((entry.lastRequest + windowMs - now) / 1000)),
        };
      }
      entry.count += 1;
      entry.lastRequest = now;
      return { allowed: true as const, retryAfter: null };
    },
  };
}
