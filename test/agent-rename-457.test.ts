import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

interface AgentView {
  id: string;
  slug: string;
  former_slugs: string[];
  name: string;
  rev: number;
  unchanged?: boolean;
}

describe("an agent's short name can change (#457)", () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Awaited<ReturnType<typeof connectAgent>>['client'];
  let grokId: string;
  const save = (json: Record<string, unknown>) => owner.fetch('/api/owner/agents', { json });
  const agents = async () => (await owner.json<{ agents: (AgentView & { last_activity_at: string | null })[]; removed_slugs: string[] }>('/api/owner/agents'));
  const msg = async (res: Response) => ((await res.json()) as { message: string }).message;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Coordinator', slug: 'coordinator' } });
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    await owner.json('/api/owner/roles/coordinator/edit-any', { json: { edit_any: true } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    grokId = (await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections')).connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, { json: { roles: ['coordinator', 'developer'], confirm: true } });
    const ada = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['coordinator'] } });
    // Decision 0014: the orchestrator is the agent the owner marks.
    await owner.json(`/api/owner/agents/${encodeURIComponent(ada.id)}/orchestrator`, { json: { orchestrator: true } });
  });

  after(async () => {
    await env.close();
  });

  it('renames in one transaction: what the agent recorded follows it, the log keeps the old name and the agent keeps it as a former one', async () => {
    const bob = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Bob', platform: grokId, roles: ['developer'] } });
    const task = await call<{ id: string }>(grok, 'save_task', { title: 'Bob task', claimed_role: 'developer', agent: 'bob' });
    await call(grok, 'claim_task', { id: task.id, claimed_role: 'developer', agent: 'bob' });
    await call(grok, 'comment_task', { id: task.id, body: 'On it.', claimed_role: 'developer', agent: 'bob' });
    await call(grok, 'checkpoint', { role: 'developer', done: 'Coded', stopped_at: 'x', next: 'y', claimed_role: 'developer', agent: 'bob' });
    const logged = get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE agent = 'bob'")!.n;
    assert.ok(logged >= 4);

    const res = await save({ id: bob.id, rev: bob.rev, slug: 'robert' });
    assert.equal(res.status, 200, await res.clone().text());
    const renamed = (await res.json()) as AgentView;
    assert.equal(renamed.slug, 'robert');
    assert.deepEqual(renamed.former_slugs, ['bob']);
    assert.equal(renamed.rev, bob.rev + 1);

    // What is stored in rows the agent may still change moves with it, so a claim stays the agent's own.
    const row = get<{ claimed_agent: string; creator_agent: string }>(env.svc.db, 'SELECT claimed_agent, creator_agent FROM task WHERE id = ?', task.id)!;
    assert.deepEqual({ ...row }, { claimed_agent: 'robert', creator_agent: 'robert' });
    assert.equal(get<{ agent: string }>(env.svc.db, 'SELECT agent FROM task_comment WHERE task_id = ?', task.id)!.agent, 'robert');
    assert.equal(get<{ agent: string }>(env.svc.db, "SELECT agent FROM checkpoint WHERE done = 'Coded'")!.agent, 'robert');
    // The log is append-only and keeps the old name, but the agent's activity still finds it.
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE agent = 'bob'")!.n, logged);
    const activity = await owner.json<{ items: { id: number }[] }>('/api/owner/agents/robert/activity');
    assert.equal(activity.items.length, logged);
    const detail = await owner.json<{ recent: unknown[]; tasks_claimed: unknown[] }>('/api/owner/agents/robert');
    assert.ok(detail.recent.length >= 4);
    assert.equal(detail.tasks_claimed.length, 1);
    const listed = (await agents()).agents.find((a) => a.id === bob.id)!;
    assert.ok(listed.last_activity_at);
    const filtered = await owner.json<{ events: { agent: string | null }[] }>('/api/owner/log/latest?who=agent:robert');
    assert.equal(filtered.events.filter((e) => e.agent === 'bob').length, logged);

    // The rename is logged once, with the old name, and cannot be rolled back as an assignment change.
    const ev = get<{ summary: string; data: string }>(env.svc.db, "SELECT summary, data FROM event WHERE action = 'agent.updated' AND entity_id = ? ORDER BY id DESC", bob.id)!;
    const data = JSON.parse(ev.data) as { changed: string[]; slug: string; previous_slug: string; irreversible: boolean; before: { slug: string }; after: { slug: string } };
    assert.match(ev.summary, /updated: slug/);
    assert.deepEqual([data.changed, data.slug, data.previous_slug, data.irreversible, data.before.slug, data.after.slug], [['slug'], 'robert', 'bob', true, 'bob', 'robert']);
  });

  it('the old name still names the agent, is recorded as the new one, and is not given to another agent', async () => {
    assert.equal((await owner.json<AgentView>('/api/owner/agents/bob')).slug, 'robert');
    const t = await call<{ id: string }>(grok, 'save_task', { title: 'Called by the old name', claimed_role: 'developer', agent: 'bob' });
    assert.equal(get<{ agent: string }>(env.svc.db, "SELECT agent FROM event WHERE entity_id = ? AND action = 'task.created'", t.id)!.agent, 'robert');

    const taken = await save({ name: 'Another', slug: 'bob', platform: grokId });
    assert.equal(taken.status, 409);
    // A slug made from the name steps over it, and it is not offered as a removed agent's.
    const second = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Bob', platform: grokId } });
    assert.equal(second.slug, 'bob-2');
    assert.ok(!(await agents()).removed_slugs.includes('bob'));
    await owner.json(`/api/owner/agents/${second.id}`, { method: 'DELETE' });
  });

  it('follows the rules for a new agent\'s short name', async () => {
    const robert = (await agents()).agents.find((a) => a.slug === 'robert')!;
    const attempt = async (slug: string, extra: Record<string, unknown> = {}) => save({ id: robert.id, rev: robert.rev, slug, ...extra });
    const badFormat = await attempt('Robert 2');
    assert.equal(badFormat.status, 400);
    assert.match(await msg(badFormat), /slug must be lowercase/);
    const used = await attempt('ada');
    assert.equal(used.status, 409);
    assert.match(await msg(used), /already used by the agent "Ada"/);

    // An archived agent's short name is refused, with the way back.
    const cat = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Cat', platform: grokId } });
    await owner.json(`/api/owner/agents/${cat.id}/archive`, { json: {} });
    const archived = await attempt('cat');
    assert.equal(archived.status, 409);
    assert.match(await msg(archived), /archived agent "Cat".*restore/);

    // A removed agent's short name needs the owner's say-so: reuse_slug.
    const dan = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Dan', platform: grokId } });
    await call(grok, 'save_task', { title: 'By Dan', claimed_role: 'developer', agent: 'dan' }).catch(() => undefined);
    await owner.json('/api/owner/agents', { json: { id: dan.id, rev: dan.rev, name: 'Dan 2' } });
    await owner.json(`/api/owner/agents/${dan.id}/archive`, { json: {} });
    await owner.json(`/api/owner/agents/${dan.id}`, { method: 'DELETE' });
    assert.ok((await agents()).removed_slugs.includes('dan'));
    const removed = await attempt('dan');
    assert.equal(removed.status, 409);
    assert.match(await msg(removed), /belonged to a removed agent/);
    const given = await attempt('dan', { reuse_slug: true });
    assert.equal(given.status, 200, await given.clone().text());
    assert.equal(((await given.json()) as AgentView).slug, 'dan');

    // The same short name again is not a change.
    const current = (await agents()).agents.find((a) => a.id === robert.id)!;
    const same = (await (await save({ id: current.id, rev: current.rev, slug: 'dan' })).json()) as AgentView;
    assert.equal(same.unchanged, true);
  });

  it('an agent can take back a short name it had before', async () => {
    const dan = (await agents()).agents.find((a) => a.slug === 'dan')!;
    assert.ok(dan.former_slugs.includes('robert') && dan.former_slugs.includes('bob'));
    const back = await save({ id: dan.id, rev: dan.rev, slug: 'bob' });
    assert.equal(back.status, 200, await back.clone().text());
    const view = (await back.json()) as AgentView;
    assert.equal(view.slug, 'bob');
    assert.ok(view.former_slugs.includes('robert') && view.former_slugs.includes('dan') && !view.former_slugs.includes('bob'));
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM agent_slug_alias WHERE slug = 'bob'")!.n, 0);
    assert.equal(get<{ claimed_agent: string }>(env.svc.db, "SELECT claimed_agent FROM task WHERE title = 'Bob task'")!.claimed_agent, 'bob');
  });

  it('the orchestrator may rename over MCP; another agent may not; the agent cannot be renamed through an unmanaged platform call', async () => {
    const bob = (await agents()).agents.find((a) => a.slug === 'bob')!;
    const asCoord = (extra: Record<string, unknown>) => ({ claimed_role: 'coordinator', agent: 'ada', ...extra });
    const renamed = await call<AgentView>(grok, 'save_agent', asCoord({ id: bob.id, rev: bob.rev, slug: 'rob' }));
    assert.equal(renamed.slug, 'rob');
    const ev = get<{ actor_kind: string; agent: string | null; claimed_role: string | null }>(env.svc.db, "SELECT actor_kind, agent, claimed_role FROM event WHERE action = 'agent.updated' ORDER BY id DESC")!;
    assert.deepEqual({ ...ev }, { actor_kind: 'agent', agent: 'ada', claimed_role: 'coordinator' });
    await assert.rejects(
      call(grok, 'save_agent', { id: bob.id, rev: renamed.rev, slug: 'rob2', claimed_role: 'developer', agent: 'rob' }),
      (e) => err(e).error === 'forbidden',
    );
    assert.equal(get<{ slug: string }>(env.svc.db, 'SELECT slug FROM agent WHERE id = ?', bob.id)!.slug, 'rob');
  });

  it('is not locked when role checks are enforced: the owner and the orchestrator rename in either mode (decision 0014)', async () => {
    const rob = (await agents()).agents.find((a) => a.slug === 'rob')!;
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
    // Sending the same short name back is not a change; the other change goes through.
    const name = await save({ id: rob.id, rev: rob.rev, slug: 'rob', name: 'Robert' });
    assert.equal(name.status, 200, await name.clone().text());
    const named = (await name.json()) as AgentView;
    assert.equal(named.slug, 'rob');
    assert.equal(named.name, 'Robert');
    // The owner renames while checks are enforced.
    const byOwner = await save({ id: rob.id, rev: named.rev, slug: 'rob-3' });
    assert.equal(byOwner.status, 200, await byOwner.clone().text());
    const renamed = (await byOwner.json()) as AgentView;
    assert.equal(renamed.slug, 'rob-3');
    assert.ok(renamed.former_slugs.includes('rob'));
    // So does the orchestrator over MCP; another agent still may not.
    const asCoord = { claimed_role: 'coordinator', agent: 'ada' };
    await assert.rejects(
      call(grok, 'save_agent', { id: rob.id, rev: renamed.rev, slug: 'rob-5', claimed_role: 'developer', agent: 'rob-3' }),
      (e) => err(e).error === 'forbidden',
    );
    const byOrchestrator = await call<AgentView>(grok, 'save_agent', { id: rob.id, rev: renamed.rev, slug: 'rob-4', ...asCoord });
    assert.equal(byOrchestrator.slug, 'rob-4');
    assert.ok(byOrchestrator.former_slugs.includes('rob-3'));
    assert.equal(get<{ slug: string }>(env.svc.db, 'SELECT slug FROM agent WHERE id = ?', rob.id)!.slug, 'rob-4');
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
  });

  it('deleting the agent drops its former names; the ones with history stay reserved as a removed agent\'s', async () => {
    const agent = (await agents()).agents.find((a) => a.slug === 'rob-4')!;
    assert.deepEqual(agent.former_slugs.sort(), ['bob', 'dan', 'robert', 'rob', 'rob-3'].sort());
    await owner.json(`/api/owner/agents/${agent.id}`, { method: 'DELETE' });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent_slug_alias WHERE agent_id = ?', agent.id)!.n, 0);
    const removed = (await agents()).removed_slugs;
    assert.ok(removed.includes('bob'));
    assert.deepEqual(all(env.svc.db, 'SELECT 1 FROM agent WHERE slug = ?', 'bob'), []);
  });
});
