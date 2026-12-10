import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

describe('comment counts in the Tasks list (#505)', () => {
  let env: TestEnv;
  let owner: Browser;
  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
  });
  after(async () => {
    await env.close();
  });

  it('counts each task\'s comments, zero when it has none', async () => {
    const quiet = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Quiet task' } });
    const busy = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Busy task' } });
    await owner.json(`/api/owner/tasks/${busy.id}/comment`, { json: { body: 'First.' } });
    await owner.json(`/api/owner/tasks/${busy.id}/comment`, { json: { body: 'Second.' } });
    const list = await owner.json<{ tasks: { id: string; comment_count: number }[] }>('/api/owner/tasks');
    assert.equal(list.tasks.find((t) => t.id === quiet.id)!.comment_count, 0);
    assert.equal(list.tasks.find((t) => t.id === busy.id)!.comment_count, 2);
  });
});
