import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleAdminRequest } from '../src/auth/admin-channel.ts';
import { startService } from './helpers/harness.ts';

/** Posts a code to the sign-in/setup code check, the way the setup page does. */
async function verify(base: string, code: string): Promise<{ status: number; body: { error?: string; message?: string; purpose?: string } }> {
  const r = await fetch(`${base}/api/setup/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ code }),
  });
  return { status: r.status, body: (await r.json()) as { error?: string; message?: string; purpose?: string } };
}

describe('setup and recovery code check: brute-force limit', () => {
  it('answers the 11th attempt within a minute with 429, even when the code is right', async () => {
    const env = await startService();
    try {
      const issued = handleAdminRequest(env.svc.db, { cmd: 'issue-code', purpose: 'setup' });
      assert.ok(issued.ok);
      // Ten wrong guesses are each answered as wrong, not as limited.
      for (let i = 0; i < 10; i++) {
        const r = await verify(env.base, `WRONG-CODE-${i}`);
        assert.equal(r.status, 400, `guess ${i + 1}`);
        assert.equal(r.body.error, 'invalid');
      }
      // The next attempt is refused before the code is looked at, so a correct guess does not get through.
      const blocked = await verify(env.base, issued.code);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.body.error, 'rate_limited');
      assert.match(blocked.body.message ?? '', /Try again in \d+ s/);
    } finally {
      await env.close();
    }
  });

  it('accepts the right code while the attempts are under the limit', async () => {
    const env = await startService();
    try {
      const issued = handleAdminRequest(env.svc.db, { cmd: 'issue-code', purpose: 'setup' });
      assert.ok(issued.ok);
      for (let i = 0; i < 9; i++) assert.equal((await verify(env.base, `WRONG-CODE-${i}`)).status, 400);
      const ok = await verify(env.base, issued.code);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.purpose, 'setup');
    } finally {
      await env.close();
    }
  });
});
