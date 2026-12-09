import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AGENT_LIST_CURRENT_TASKS } from '../src/domain/agents.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type ListAgent = {
  slug: string;
  last_activity_at: string | null;
  current_tasks: { id: string; title: string }[];
  current_task_count: number;
};

type MapAgent = {
  slug: string;
  last_activity_at: string | null;
  current_tasks: { id: string; title: string }[];
};

describe('agent last activity and current tasks on Platforms and Map (#291)', () => {
  let env: TestEnv;
  let owner: Browser;
  let beaClient: Awaited<ReturnType<typeof connectAgent>>['client'];

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    beaClient = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
      json: { roles: ['developer'], confirm: true },
    });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['developer'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Bea', platform: grokId, roles: ['developer'] } });
  });

  after(async () => {
    await env.close();
  });

  it('after an agent claims and comments over MCP, Platforms and Map show the time and task', async () => {
    const beforeAgents = await owner.json<{ agents: ListAgent[] }>('/api/owner/agents');
    const adaBefore = beforeAgents.agents.find((a) => a.slug === 'ada')!;
    const beaBefore = beforeAgents.agents.find((a) => a.slug === 'bea')!;
    assert.equal(adaBefore.last_activity_at, null);
    assert.deepEqual(adaBefore.current_tasks, []);
    assert.equal(beaBefore.last_activity_at, null);
    assert.deepEqual(beaBefore.current_tasks, []);

    const open = await call<{ id: string }>(beaClient, 'save_task', {
      title: 'Ship agent activity',
      role: 'developer',
      for_agent: 'bea',
      claimed_role: 'developer',
      agent: 'bea',
    });
    await call(beaClient, 'claim_task', { id: open.id, claimed_role: 'developer', agent: 'bea' });
    await call(beaClient, 'comment_task', { id: open.id, body: 'Working on it', claimed_role: 'developer', agent: 'bea' });

    // Cap at N newest in-progress claims; older ones stay off the list.
    const extras: string[] = [];
    for (let i = 0; i < AGENT_LIST_CURRENT_TASKS; i++) {
      const t = await call<{ id: string }>(beaClient, 'save_task', {
        title: `Extra claim ${i + 1}`,
        role: 'developer',
        for_agent: 'bea',
        claimed_role: 'developer',
        agent: 'bea',
      });
      await call(beaClient, 'claim_task', { id: t.id, claimed_role: 'developer', agent: 'bea' });
      extras.push(t.id);
    }

    const agents = await owner.json<{ agents: ListAgent[] }>('/api/owner/agents');
    const ada = agents.agents.find((a) => a.slug === 'ada')!;
    const bea = agents.agents.find((a) => a.slug === 'bea')!;
    assert.equal(ada.last_activity_at, null);
    assert.deepEqual(ada.current_tasks, []);
    assert.ok(bea.last_activity_at);
    assert.equal(bea.current_tasks.length, AGENT_LIST_CURRENT_TASKS);
    assert.deepEqual(new Set(bea.current_tasks.map((t) => t.id)), new Set(extras));
    assert.ok(!bea.current_tasks.some((t) => t.id === open.id));
    assert.ok(bea.current_tasks.every((t) => typeof t.title === 'string' && t.title.length > 0));
    // The list is capped; the count is exact, so Home's "and N more" is real (#448).
    assert.equal(ada.current_task_count, 0);
    assert.equal(bea.current_task_count, AGENT_LIST_CURRENT_TASKS + 1);
    const team = await owner.json<{ agents: ListAgent[] }>('/api/owner/team');
    const teamBea = team.agents.find((a) => a.slug === 'bea')!;
    assert.equal(teamBea.current_task_count, AGENT_LIST_CURRENT_TASKS + 1);
    assert.deepEqual(teamBea.current_tasks, bea.current_tasks);

    const map = await owner.json<{ platforms: { name: string; agents: MapAgent[] }[] }>('/api/owner/map');
    const platform = map.platforms.find((p) => p.name === 'Grok')!;
    const mapAda = platform.agents.find((a) => a.slug === 'ada')!;
    const mapBea = platform.agents.find((a) => a.slug === 'bea')!;
    assert.equal(mapAda.last_activity_at, null);
    assert.deepEqual(mapAda.current_tasks, []);
    assert.equal(mapBea.last_activity_at, bea.last_activity_at);
    assert.deepEqual(mapBea.current_tasks, bea.current_tasks);
  });
});
