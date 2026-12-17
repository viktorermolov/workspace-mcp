import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Author = { kind: string; agent?: string; agent_name?: string | null; connection: string | null; owner?: boolean };
type Review = { id: string; author: Author; replies?: { body: string; author: Author }[] };

// Example data only: made-up agents on an example platform.
describe('review threads in the owner API name agents by display name (#481)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  let roleId: string;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Plan the work.' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['lead'], confirm: true } });
    const ada = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Zed', platform, roles: ['lead'] } });
    roleId = (await owner.json<{ id: string }>('/api/owner/entity/role/lead')).id;
    // Only the orchestrator may open a thread over MCP: the agent the owner marks (decision 0014).
    await owner.json(`/api/owner/roles/${encodeURIComponent(roleId)}/edit-any`, { json: { edit_any: true } });
    await owner.json(`/api/owner/agents/${encodeURIComponent(ada.id)}/orchestrator`, { json: { orchestrator: true } });
  });
  after(async () => {
    await grok.close();
    await env.close();
  });

  it('adds agent_name to thread and reply authors, and null once the agent is deleted', async () => {
    const review = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: roleId, field: 'instruction', body: 'Say who reviews.' } });
    await call(grok, 'reply_review_comment', { id: review.id, body: 'Added.', claimed_role: 'lead', agent: 'ada' });
    await call(grok, 'reply_review_comment', { id: review.id, body: 'Checked.', status: 'answered', claimed_role: 'lead', agent: 'zed' });
    const own = await call<Review>(grok, 'create_review_comment', {
      target_type: 'role', target_id: roleId, field: 'instruction', body: 'Add an example.', claimed_role: 'lead', agent: 'ada',
    });

    const authors = (r: Review) => [r.author, ...(r.replies ?? []).map((x) => x.author)].map((a) => a.owner ? 'owner' : `${a.agent_name ?? null}/${a.agent}/${a.connection}`);
    // The thread opened by its address (the Inbox's linked thread) and the lists name each agent.
    assert.deepEqual(authors(await owner.json<Review>(`/api/owner/reviews/${review.id}`)), ['owner', 'Ada/ada/Grok', 'Zed/zed/Grok']);
    assert.deepEqual(authors(await owner.json<Review>(`/api/owner/reviews/${own.id}`)), ['Ada/ada/Grok']);
    const forRole = await owner.json<{ comments: Review[] }>(`/api/owner/reviews?target_type=role&target_id=${roleId}`);
    assert.deepEqual(authors(forRole.comments.find((c) => c.id === review.id)!), ['owner', 'Ada/ada/Grok', 'Zed/zed/Grok']);
    const everything = await owner.json<{ comments: Review[] }>('/api/owner/reviews?status=all');
    assert.deepEqual(authors(everything.comments.find((c) => c.id === own.id)!), ['Ada/ada/Grok']);

    // A deleted agent keeps its slug on what it wrote; its display name is gone, so the dashboard falls back to the slug.
    const zed = (await owner.json<{ agents: { id: string; slug: string }[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'zed')!;
    await owner.json(`/api/owner/agents/${zed.id}`, { method: 'DELETE' });
    assert.deepEqual(authors(await owner.json<Review>(`/api/owner/reviews/${review.id}`)), ['owner', 'Ada/ada/Grok', 'null/zed/Grok']);

    // MCP views of a thread are unchanged: agent_name is for the owner's dashboard.
    const viaMcp = await call<Review>(grok, 'get', { type: 'review_comment', id: review.id, claimed_role: 'lead', agent: 'ada' });
    assert.equal(viaMcp.replies?.length, 2);
    assert.ok(viaMcp.replies!.every((r) => !('agent_name' in r.author)), JSON.stringify(viaMcp.replies));
  });
});
