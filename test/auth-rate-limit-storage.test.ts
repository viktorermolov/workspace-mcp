import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryRateLimitStorage } from '../src/auth/rate-limit-storage.ts';
import { registerOwner, startService } from './helpers/harness.ts';

describe('auth rate-limit storage', () => {
  it('keeps a rolling window per instance without sharing counts', async () => {
    const a = createMemoryRateLimitStorage();
    const b = createMemoryRateLimitStorage();
    const rule = { window: 60, max: 2 };
    assert.equal((await a.consume('ip:path', rule)).allowed, true);
    assert.equal((await a.consume('ip:path', rule)).allowed, true);
    assert.equal((await a.consume('ip:path', rule)).allowed, false);
    assert.equal((await b.consume('ip:path', rule)).allowed, true);
  });

  it('prunes entries past expiresAt on each consume', async () => {
    let now = 1_000;
    const store = createMemoryRateLimitStorage({ now: () => now });
    const rule = { window: 1, max: 5 };
    await store.consume('stale', rule);
    assert.equal(store.size(), 1);
    now = 2_000;
    await store.consume('fresh', rule);
    assert.equal(store.size(), 1);
    assert.equal((await store.consume('stale', rule)).allowed, true);
    assert.equal(store.size(), 2);
  });

  it('caps the Map at the configured max entries', async () => {
    let now = 1_000;
    const store = createMemoryRateLimitStorage({ maxEntries: 2, now: () => now });
    const rule = { window: 60, max: 1 };
    await store.consume('a', rule);
    assert.equal((await store.consume('a', rule)).allowed, false);
    await store.consume('b', rule);
    assert.equal(store.size(), 2);
    // Overflow is trimmed at the start of the next consume (better-auth 1.7.28).
    await store.consume('c', rule);
    assert.equal(store.size(), 3);
    await store.consume('d', rule);
    assert.equal(store.size(), 3);
    // Oldest key `a` was dropped by the cap, so a fresh consume is allowed again.
    assert.equal((await store.consume('a', rule)).allowed, true);
    assert.ok(store.size() <= 3);
  });

  it('lets many in-process services each register an owner passkey', async () => {
    // better-auth's default memory store is process-global with max 10
    // verify-registration / 60s. Twelve fresh services must each succeed.
    for (let i = 0; i < 12; i++) {
      const env = await startService({ adminChannel: false });
      try {
        await registerOwner(env);
      } finally {
        await env.close();
      }
    }
  });
});
