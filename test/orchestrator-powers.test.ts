import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * #439: the orchestrator (a role with edit_any, confirmed for its platform) can do what the owner does in
 * the workspace, except choosing who is orchestrator. Every opened power is checked in warning mode (the
 * default), where an ordinary agent or a spoofed orchestrator claim must still be refused.
 */

const API = 'https://github.test/api';
const TOKEN = 'ghp_fake_token_for_orchestrator_tests';

function fakeGithub(seen: { url: string; method: string }[]) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    seen.push({ url: url.toString(), method: init?.method ?? 'GET' });
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ message: 'Bad credentials' }, { status: 401 });
    const p = url.pathname.replace('/api', '');
    if (p === '/user') return Response.json({ login: 'octo-tester' });
    if (p === '/repos/example/tools/issues') return Response.json([]);
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
}

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
const error = (e: unknown) => JSON.parse((e as Error).message) as { error: string; message: string };
const forbidden = (pattern?: RegExp) => (e: unknown) => error(e).error === 'forbidden' && (!pattern || pattern.test(error(e).message));

describe('orchestrator powers (#439)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let draft: Client;
  let hubId: string;
  let fieldId: string;
  const seen: { url: string; method: string }[] = [];
  const boss = { claimed_role: 'chief', agent: 'boss' };
  const worker = { claimed_role: 'worker', agent: 'wally' };
  // Spoofed orchestrator claims: a platform whose confirmed list lacks chief, a platform with no confirmed
  // list, and an agent on the orchestrator's own platform that may not take chief.
  const spoofs = () => [
    { client: field, args: { claimed_role: 'chief', agent: 'wally' } },
    { client: draft, args: { claimed_role: 'chief' } },
    { client: hub, args: { claimed_role: 'chief', agent: 'hana' } },
  ];

  before(async () => {
    env = await startService({ env: { GITHUB_API_URL: API }, fetchImpl: fakeGithub(seen) as typeof fetch });
    owner = (await registerOwner(env)).browser;
    hub = (await connectAgent(env, owner, 'Hub')).client;
    field = (await connectAgent(env, owner, 'Field')).client;
    draft = (await connectAgent(env, owner, 'Draft')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    hubId = connections.find((c) => c.name === 'Hub')!.client_id;
    fieldId = connections.find((c) => c.name === 'Field')!.client_id;
    await owner.json('/api/owner/projects', { json: { name: 'Atlas' } });
    await owner.json('/api/owner/roles', { json: { name: 'Chief', instruction: 'Run the workspace.' } });
    await owner.json('/api/owner/roles', { json: { name: 'Worker', instruction: 'Do the work.\nReport back.' } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(hubId)}/roles`, { json: { roles: ['chief', 'worker'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(fieldId)}/roles`, { json: { roles: ['worker'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Boss', platform: hubId, roles: ['chief', 'worker'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hana', platform: hubId, roles: ['worker'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Wally', platform: fieldId, roles: ['worker'] } });
    const settings = await owner.json<{ role_enforcement: string }>('/api/owner/connections');
    assert.equal(settings.role_enforcement, 'warn');
  });

  after(async () => {
    for (const c of [hub, field, draft]) await c?.close();
    await env?.close();
  });

  it('lets any agent create roles until an orchestrator role exists, then only the owner and the orchestrator', async () => {
    // Bootstrap: Chief has no edit_any yet, so there is no orchestrator and any agent may create roles.
    const early = await call<{ slug: string }>(field, 'save_role', { name: 'Scout', ...worker });
    assert.equal(early.slug, 'scout');
    const chief = await owner.json<{ id: string }>('/api/owner/entity/role/chief');
    await owner.json(`/api/owner/roles/${encodeURIComponent(chief.id)}/edit-any`, { json: { edit_any: true } });

    const before = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM role')!.n;
    await assert.rejects(call(field, 'save_role', { name: 'Late', ...worker }), forbidden(/only the owner or the orchestrator/));
    for (const s of spoofs()) await assert.rejects(call(s.client, 'save_role', { name: 'Spoofed', ...s.args }), forbidden());
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM role')!.n, before, 'a refused create writes nothing');

    const made = await call<{ slug: string; edit_any: boolean }>(hub, 'save_role', { name: 'Writer', instruction: 'Write.', ...boss });
    assert.equal(made.slug, 'writer');
    assert.equal(made.edit_any, false);
    const ev = get<{ agent: string; claimed_role: string }>(env.svc.db, "SELECT agent, claimed_role FROM event WHERE action = 'role.created' ORDER BY id DESC LIMIT 1")!;
    assert.deepEqual({ ...ev }, { agent: 'boss', claimed_role: 'chief' });
    // Owner-only stays owner-only: edit_any is not even an MCP argument, on create or update.
    await assert.rejects(call(hub, 'save_role', { name: 'Deputy', edit_any: true, ...boss }), (e) => error(e).error === 'invalid' && /no argument "edit_any"/.test(error(e).message));
    const writer = await owner.json<{ id: string; rev: number }>('/api/owner/entity/role/writer');
    await assert.rejects(call(hub, 'save_role', { id: writer.id, rev: writer.rev, edit_any: true, ...boss }), (e) => error(e).error === 'invalid');
    await assert.rejects(call(hub, 'archive', { type: 'role', id: 'chief', ...boss }), forbidden(/only the owner can archive or restore an edit_any role/));
  });

  it('lets the orchestrator set role bindings, except on a role with edit_any', async () => {
    const scout = await owner.json<{ id: string; rev: number }>('/api/owner/entity/role/scout');
    await assert.rejects(call(field, 'save_role', { id: scout.id, rev: scout.rev, project: 'atlas', ...worker }), forbidden(/role bindings/));
    for (const s of spoofs()) await assert.rejects(call(s.client, 'save_role', { id: scout.id, rev: scout.rev, project: 'atlas', ...s.args }), forbidden());
    const bound = await call<{ rev: number; project: { slug: string } | null; bound_agent: { slug: string } | null }>(hub, 'save_role', { id: scout.id, rev: scout.rev, project: 'atlas', bound_agent: 'hana', ...boss });
    assert.equal(bound.project?.slug, 'atlas');
    assert.equal(bound.bound_agent?.slug, 'hana');
    const cleared = await call<{ bound_agent: unknown }>(hub, 'save_role', { id: scout.id, rev: bound.rev, bound_agent: null, ...boss });
    assert.equal(cleared.bound_agent, null);

    // Binding the orchestrator role decides who is orchestrator: owner only.
    const chief = await owner.json<{ id: string; rev: number }>('/api/owner/entity/role/chief');
    await assert.rejects(call(hub, 'save_role', { id: chief.id, rev: chief.rev, bound_agent: 'boss', ...boss }), forbidden(/only the owner can change the bindings of a role allowed to edit any item/));
    await assert.rejects(call(hub, 'save_role', { id: chief.id, rev: chief.rev, project: 'atlas', ...boss }), forbidden());
    const byOwner = await owner.json<{ rev: number; project: { slug: string } | null }>('/api/owner/roles', { json: { id: chief.id, rev: chief.rev, project: 'atlas' } });
    assert.equal(byOwner.project?.slug, 'atlas');
    await owner.json('/api/owner/roles', { json: { id: chief.id, rev: byOwner.rev, project: null } });
  });

  it('lets the orchestrator create, resolve and reopen review comments, recorded under its agent', async () => {
    const worker_ = await owner.json<{ id: string }>('/api/owner/entity/role/worker');
    const input = { target_type: 'role', target_id: worker_.id, field: 'instruction', body: 'Say when you report back.', line_start: 2, line_end: 2 };
    await assert.rejects(call(field, 'create_review_comment', { ...input, ...worker }), forbidden(/only the owner or the orchestrator/));
    for (const s of spoofs()) await assert.rejects(call(s.client, 'create_review_comment', { ...input, ...s.args }), forbidden());
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM review_comment')!.n, 0);

    type Comment = { id: string; rev: number; status: string; quote: string; author: { kind: string; connection: string | null; role: string | null; agent?: string; owner: boolean } };
    const c = await call<Comment>(hub, 'create_review_comment', { ...input, ...boss });
    assert.equal(c.status, 'open');
    assert.equal(c.quote, 'Report back.');
    assert.deepEqual(c.author, { kind: 'agent', connection: 'Hub', role: 'chief', agent: 'boss', owner: false });
    // The dashboard shows the agent as the author, not the owner.
    const shown = await owner.json<Comment>(`/api/owner/reviews/${encodeURIComponent(c.id)}`);
    assert.equal(shown.author.owner, false);
    assert.equal(shown.author.agent, 'boss');
    // The responsible role sees it in start like an owner comment.
    const start = await call<{ data: { review_comments?: { id: string }[] } }>(field, 'start', { role: 'worker', agent: 'wally' });
    assert.ok(start.data.review_comments?.some((x) => x.id === c.id));

    const answered = await call<Comment>(field, 'reply_review_comment', { id: c.id, body: 'Added a line.', status: 'answered', ...worker });
    assert.equal(answered.status, 'answered');
    await assert.rejects(call(field, 'reply_review_comment', { id: c.id, body: 'Closing.', status: 'resolved', ...worker }), forbidden(/resolve or reopen/));
    for (const s of spoofs()) await assert.rejects(call(s.client, 'reply_review_comment', { id: c.id, body: 'Closing.', status: 'resolved', ...s.args }), forbidden());
    const resolved = await call<Comment>(hub, 'reply_review_comment', { id: c.id, body: 'Looks right, closing.', status: 'resolved', ...boss });
    assert.equal(resolved.status, 'resolved');
    const reopened = await call<Comment & { replies: { author: { agent?: string } }[] }>(hub, 'reply_review_comment', { id: c.id, body: 'One more thing.', status: 'open', ...boss });
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.replies.at(-1)?.author.agent, 'boss');
    const actions = all<{ action: string; agent: string | null }>(env.svc.db, "SELECT action, agent FROM event WHERE entity_type = 'review_comment' ORDER BY id").map((e) => `${e.action}:${e.agent}`);
    assert.deepEqual(actions, ['review.commented:boss', 'review.answered:wally', 'review.resolved:boss', 'review.reopened:boss']);
  });

  it('lets the orchestrator add and configure a mirrored repository without seeing the token', async () => {
    await assert.rejects(call(hub, 'set_repo', { full_name: 'example/tools', ...boss }), (e) => error(e).error === 'invalid' && /GitHub is not connected/.test(error(e).message));
    await owner.json('/api/owner/github/token', { json: { token: TOKEN } });
    seen.length = 0;

    await assert.rejects(call(field, 'set_repo', { full_name: 'example/tools', ...worker }), forbidden(/only the owner or the orchestrator/));
    for (const s of spoofs()) await assert.rejects(call(s.client, 'set_repo', { full_name: 'example/tools', ...s.args }), forbidden());
    for (const bad of ['../tools', 'example/..', 'example/.', 'no-slash']) {
      await assert.rejects(call(hub, 'set_repo', { full_name: bad, ...boss }), (e) => error(e).error === 'invalid', bad);
    }
    assert.equal(get(env.svc.db, 'SELECT 1 FROM github_repo'), undefined);

    type Repo = { id: number; full_name: string; project: string | null; default_role: string | null; assigners: string[]; created: boolean };
    const added = await call<Repo>(hub, 'set_repo', { full_name: 'example/tools', project: 'atlas', default_role: 'worker', assigners: ['worker'], ...boss });
    assert.deepEqual({ ...added, id: 0 }, { id: 0, full_name: 'example/tools', project: 'atlas', default_role: 'worker', assigners: ['worker'], created: true, created_at: (added as Repo & { created_at: string }).created_at, last_synced_at: null });
    assert.ok(!JSON.stringify(added).includes(TOKEN));
    assert.equal(seen.length, 0, 'adding a repository over MCP sends no request by itself');
    const updated = await call<Repo>(hub, 'set_repo', { full_name: 'Example/Tools', default_role: null, assigners: [], ...boss });
    assert.equal(updated.created, false);
    assert.equal(updated.id, added.id);
    assert.equal(updated.default_role, null);
    assert.deepEqual(updated.assigners, []);
    await assert.rejects(call(field, 'set_repo', { full_name: 'example/tools', default_role: 'worker', ...worker }), forbidden());
    const actions = all<{ action: string; agent: string | null }>(env.svc.db, "SELECT action, agent FROM event WHERE entity_type = 'github' ORDER BY id").map((e) => `${e.action}:${e.agent}`);
    assert.deepEqual(actions, ['github.connected:null', 'github.repo_added:boss', 'github.repo_default_role:boss', 'github.repo_assigners:boss', 'github.repo_default_role:boss', 'github.repo_assigners:boss']);

    // The owner's sync then reads the repository from the configured GitHub API, with GET only.
    await owner.json('/api/owner/github/sync', { method: 'POST' });
    assert.ok(seen.length > 0);
    assert.ok(seen.every((r) => r.method === 'GET' && r.url.startsWith(`${API}/`)));
    // Connecting, disconnecting, removing a repository and sync stay off MCP.
    const tools = (await hub.listTools()).tools.map((t) => t.name);
    for (const name of tools) assert.doesNotMatch(name, /github|token|webhook|remove_repo|sync/);
  });

  it('archives and restores an agent from the owner API, and keeps self-archive refused for the orchestrator', async () => {
    const hana = await owner.json<{ id: string }>('/api/owner/agents/hana');
    const archived = await owner.json<{ archived: boolean }>(`/api/owner/agents/${encodeURIComponent(hana.id)}/archive`, { method: 'POST' });
    assert.equal(archived.archived, true);
    const restored = await owner.json<{ archived: boolean }>(`/api/owner/agents/${encodeURIComponent(hana.id)}/restore`, { method: 'POST' });
    assert.equal(restored.archived, false);
    await assert.rejects(call(hub, 'archive_agent', { id: 'boss', ...boss }), forbidden(/cannot archive itself/));
  });
});
