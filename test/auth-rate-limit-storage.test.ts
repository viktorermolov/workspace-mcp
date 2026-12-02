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
