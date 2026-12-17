import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { requestWaitingOn } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Party = { kind: 'agent'; slug: string; name: string | null; platform: string | null } | { kind: 'role'; slug: string; name: string };
interface Request {
  id: string;
  title: string;
  short_id: string | null;
  status: string;
  project: { slug: string; name: string } | null;
  from: Party;
  to: Party | null;
  waiting_on: Party | null;
  state: 'open' | 'answered' | 'cancelled';
  created_at: string;
}
type List = { total: number; items: Request[] };
type Client = Awaited<ReturnType<typeof connectAgent>>['client'];

// Example data only: made-up agents on example platforms.
describe('requests between agents on the owner pages (#444)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  let home: Client;
  let projectId = '';
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const task: Record<string, { id: string; rev: number }> = {};

  const team = () => owner.json<{ requests: List }>('/api/owner/team');
  const titles = (l: List) => l.items.map((r) => r.title);
  const ownerSave = async (id: string, fields: Record<string, unknown>) => {
    const cur = await owner.json<{ rev: number }>(`/api/owner/entity/task/${id}`);
    return owner.json(`/api/owner/tasks`, { json: { id, rev: cur.rev, ...fields } });
  };

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    for (const [name, slug] of [['Lead', 'lead'], ['Builder', 'builder'], ['Design', 'design'], ['Checker', 'checker']]) {
      await owner.json('/api/owner/roles', { json: { name, slug } });
    }
    grok = (await connectAgent(env, owner, 'Grok')).client;
    home = (await connectAgent(env, owner, 'Home server')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = (n: string) => encodeURIComponent(list.connections.find((c) => c.name === n)!.client_id);
    await owner.json(`/api/owner/connections/${id('Grok')}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json(`/api/owner/connections/${id('Home server')}/roles`, { json: { roles: ['builder'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: decodeURIComponent(id('Grok')), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Ben', platform: decodeURIComponent(id('Grok')), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform: decodeURIComponent(id('Home server')), roles: ['builder'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Ivy', platform: decodeURIComponent(id('Home server')), roles: ['builder'] } });
    projectId = (await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Acme', slug: 'acme', key: 'ACM' } })).id;

    const ask = async (key: string, args: Record<string, unknown>) => {
      task[key] = await call(grok, 'save_task', { ...args, ...ada });
    };
    await ask('toHal', { title: 'Build the parser', role: 'builder', for_agent: 'hal' });
    await ask('toBuilders', { title: 'Any builder: fix the cache', role: 'builder', for_agent: '*' });
    await ask('toDesign', { title: 'Draw the icon', role: 'design' });
    await ask('toBen', { title: 'Review the plan', role: 'lead', for_agent: 'ben', project: 'acme' });
    await ask('checked', { title: 'Ship the fix', role: 'builder', for_agent: 'hal', reviewer: 'checker' });
    await ask('unchecked', { title: 'Write the notes', role: 'builder', for_agent: 'hal' });
    await ask('answered', { title: 'Answer the question', role: 'builder', for_agent: 'hal' });
    await ask('dropped', { title: 'Old idea', role: 'builder', for_agent: 'hal' });
    await ask('hidden', { title: 'Archived ask', role: 'builder', for_agent: 'hal' });
    await ask('self', { title: 'Plan the sprint', role: 'lead', for_agent: 'ada' });
    await owner.json('/api/owner/tasks', { json: { title: 'Owner chore', role: 'builder', for_agent: 'hal' } });

    await ownerSave(task.checked!.id, { status: 'in_review' });
    await ownerSave(task.unchecked!.id, { status: 'in_review' });
    await ownerSave(task.answered!.id, { status: 'done', result: 'Done.' });
    await ownerSave(task.dropped!.id, { status: 'cancelled' });
    await owner.json('/api/owner/archive', { json: { type: 'task', id: task.hidden!.id } });
  });
  after(() => env.close());

  it('waits on the addressee, then the reviewer role or the requester in review, and on nobody once finished', () => {
    for (const s of ['open', 'in_progress', 'blocked'] as const) assert.equal(requestWaitingOn(s, true), 'addressee');
    assert.equal(requestWaitingOn('in_review', true), 'reviewer');
    assert.equal(requestWaitingOn('in_review', false), 'requester');
    assert.equal(requestWaitingOn('done', true), null);
    assert.equal(requestWaitingOn('cancelled', false), null);
  });

  it('lists every open request on the Team page, longest waiting first, with the same total as Home', async () => {
    const { requests } = await team();
    assert.deepEqual(titles(requests), ['Build the parser', 'Any builder: fix the cache', 'Draw the icon', 'Review the plan', 'Ship the fix', 'Write the notes']);
    assert.equal(requests.total, 6);
    const overview = await owner.json<{ agent_requests: { open: number } }>('/api/owner/overview');
    assert.equal(overview.agent_requests.open, requests.total, 'one rule for the count');

    const byTitle = new Map(requests.items.map((r) => [r.title, r]));
    const parser = byTitle.get('Build the parser')!;
    assert.deepEqual(parser.from, { kind: 'agent', slug: 'ada', name: 'Ada', platform: 'Grok' });
    assert.deepEqual(parser.to, { kind: 'agent', slug: 'hal', name: 'Hal', platform: 'Home server' });
    assert.deepEqual(parser.waiting_on, parser.to);
    assert.equal(parser.state, 'open');
    assert.deepEqual(byTitle.get('Any builder: fix the cache')!.to, { kind: 'role', slug: 'builder', name: 'Builder' });
    assert.deepEqual(byTitle.get('Draw the icon')!.waiting_on, { kind: 'role', slug: 'design', name: 'Design' });
    assert.deepEqual(byTitle.get('Ship the fix')!.waiting_on, { kind: 'role', slug: 'checker', name: 'Checker' }, 'in review: the reviewer role');
    assert.deepEqual(byTitle.get('Write the notes')!.waiting_on, { kind: 'agent', slug: 'ada', name: 'Ada', platform: 'Grok' }, 'in review without a reviewer: the requester');
    const plan = byTitle.get('Review the plan')!;
    assert.deepEqual(plan.project, { slug: 'acme', name: 'Acme' });
    assert.match(plan.short_id ?? '', /^#ACM-\d+$/);
  });

  it('shows the banner facts on the task, also once it is answered or cancelled', async () => {
    const view = (id: string) => owner.json<{ request: Request | null }>(`/api/owner/entity/task/${id}`);
    const answered = (await view(task.answered!.id)).request!;
    assert.equal(answered.state, 'answered');
    assert.equal(answered.waiting_on, null);
    assert.equal((await view(task.dropped!.id)).request!.state, 'cancelled');
    assert.equal((await view(task.hidden!.id)).request!.state, 'open', 'an archived request is still a request on its page');
    assert.equal((await view(task.self!.id)).request, null, 'addressed to the creator itself');
    const viaMcp = await call(home, 'get', { type: 'task', id: task.toHal!.id, claimed_role: 'builder', agent: 'hal' });
    assert.ok(!('request' in viaMcp), 'the banner facts are owner-only');
  });

  it('lists only the project\'s open requests on its page', async () => {
    const project = await owner.json<{ requests: List }>(`/api/owner/entity/project/${projectId}`);
    assert.deepEqual(titles(project.requests), ['Review the plan']);
    assert.equal(project.requests.total, 1);
  });

  it('splits an agent\'s open requests into asked by it and asked of it, roles it takes included', async () => {
    const agent = (slug: string) => owner.json<{ requests: { asked_by: List; asked_of: List } }>(`/api/owner/agents/${slug}`);
    const adaPage = await agent('ada');
    assert.equal(adaPage.requests.asked_by.total, 6);
    assert.deepEqual(titles(adaPage.requests.asked_of), []);
    const hal = await agent('hal');
    assert.deepEqual(titles(hal.requests.asked_by), []);
    assert.deepEqual(titles(hal.requests.asked_of), ['Build the parser', 'Any builder: fix the cache', 'Ship the fix', 'Write the notes']);
    assert.deepEqual(titles((await agent('ivy')).requests.asked_of), ['Any builder: fix the cache']);
    assert.deepEqual(titles((await agent('ben')).requests.asked_of), ['Review the plan']);
  });

  it('lets the owner comment on a request, and drops a finished request from the open lists', async () => {
    const id = task.toBen!.id;
    await owner.json(`/api/owner/tasks/${id}/comment`, { json: { body: 'Please keep it short.' } });
    const comments = (await owner.json<{ comments: { body: string }[] }>(`/api/owner/entity/task/${id}`)).comments;
    assert.equal(comments.at(-1)?.body, 'Please keep it short.');
    await ownerSave(id, { status: 'done', result: 'Done.' });
    assert.equal((await team()).requests.total, 5);
    assert.equal((await owner.json<{ requests: List }>(`/api/owner/entity/project/${projectId}`)).requests.total, 0);
  });
});

// Example data only: made-up agents on example platforms.
describe('archived agents and the list cap (#444)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const agentPage = (slug: string) => owner.json<{ requests: { asked_by: List; asked_of: List } }>(`/api/owner/agents/${slug}`);

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    for (const [name, slug] of [['Lead', 'lead'], ['Builder', 'builder']]) {
      await owner.json('/api/owner/roles', { json: { name, slug } });
    }
    grok = (await connectAgent(env, owner, 'Grok')).client;
    await connectAgent(env, owner, 'Home server');
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = (n: string) => list.connections.find((c) => c.name === n)!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Grok'))}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Home server'))}/roles`, { json: { roles: ['builder'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: id('Grok'), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform: id('Home server'), roles: ['builder'] } });
  });
  after(() => env.close());

  it('drops role-addressed requests from an archived agent\'s page and keeps those addressed to it by name', async () => {
    await call(grok, 'save_task', { title: 'Any builder: fix the cache', role: 'builder', for_agent: '*', ...ada });
    await call(grok, 'save_task', { title: 'Build the parser', role: 'builder', for_agent: 'hal', ...ada });
    assert.deepEqual((await agentPage('hal')).requests.asked_of.items.map((r) => r.title), ['Any builder: fix the cache', 'Build the parser']);

    await owner.json('/api/owner/agents/hal/archive', { json: {} });
    const askedOf = (await agentPage('hal')).requests.asked_of;
    assert.deepEqual(askedOf.items.map((r) => r.title), ['Build the parser'], 'an archived agent stops taking roles');
    assert.equal(askedOf.total, 1);
    const roleOnly = (await owner.json<{ requests: List }>('/api/owner/team')).requests.items.filter((r) => r.title === 'Any builder: fix the cache');
    assert.equal(roleOnly.length, 1, 'the role-addressed request is still open on the Team page');
  });

  it('shows at most 10 open requests with the exact total', async () => {
    const existing = (await owner.json<{ requests: List }>('/api/owner/team')).requests.total;
    for (let i = existing; i < 11; i++) await call(grok, 'save_task', { title: `Ask ${i}`, role: 'builder', for_agent: '*', ...ada });
    const { requests } = await owner.json<{ requests: List }>('/api/owner/team');
    assert.equal(requests.total, 11);
    assert.equal(requests.items.length, 10);
    assert.equal((await owner.json<{ agent_requests: { open: number } }>('/api/owner/overview')).agent_requests.open, 11);
    const askedBy = (await agentPage('ada')).requests.asked_by;
    assert.equal(askedBy.total, 11);
    assert.equal(askedBy.items.length, 10);
  });
});
