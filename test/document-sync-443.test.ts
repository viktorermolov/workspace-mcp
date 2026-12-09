import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { DOCUMENT_SYNC_STALE_DAYS, documentSyncStale, ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Synced = { kind: string; agent: string | null; name: string | null; platform: string | null } | null;
type Doc = {
  id: string; rev: number; version: number; body?: string; updated_at: string;
  synced_at: string | null; synced_by: Synced; sync_stale: boolean; unchanged?: boolean;
};
type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type ListRow = {
  type: string; id: string; title: string; version: number; archived: boolean; sync_stale: boolean; updated_at: string;
  attached_to: { type: string; slug?: string; name?: string };
  updated_by: Synced;
};

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

test('a document is stale only after the threshold, and never when archived or never synced by an agent', () => {
  assert.equal(DOCUMENT_SYNC_STALE_DAYS, 14);
  const at = Date.parse('2026-12-20T00:00:00.000Z');
  const syncedDaysBefore = (n: number) => new Date(at - n * DAY).toISOString();
  assert.equal(documentSyncStale({ synced_at: syncedDaysBefore(13), archived_at: null }, at), false);
  assert.equal(documentSyncStale({ synced_at: syncedDaysBefore(14), archived_at: null }, at), false);
  assert.equal(documentSyncStale({ synced_at: new Date(at - 14 * DAY - 1000).toISOString(), archived_at: null }, at), true);
  assert.equal(documentSyncStale({ synced_at: syncedDaysBefore(21), archived_at: null }, at), true);
  assert.equal(documentSyncStale({ synced_at: syncedDaysBefore(21), archived_at: syncedDaysBefore(1) }, at), false);
  assert.equal(documentSyncStale({ synced_at: null, archived_at: null }, at), false);
});

test('migration 36 backfills the sync from the latest agent save the log holds', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 35)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    const member = ensureOwnerMember(db).id;
    for (const id of ['doc_agent', 'doc_conn', 'doc_owner']) {
      run(db, `INSERT INTO document (id, member_id, title, kind, scope_type, scope_id, rev, created_at, updated_at)
               VALUES (?, ?, ?, 'note', 'workspace', NULL, 1, ?, ?)`, id, member, id, at, at);
    }
    const event = (entity: string, kind: string, action: string, when: string, agent: string | null, connection: string | null) =>
      run(db, `INSERT INTO event (member_id, at, actor_kind, connection_id, agent, entity_type, entity_id, action, summary)
               VALUES (?, ?, ?, ?, ?, 'document', ?, ?, 's')`, member, when, kind, connection, agent, entity, action);
    event('doc_agent', 'agent', 'document.created', '2026-11-01T00:00:00.000Z', 'ada', 'cli_grok');
    event('doc_agent', 'agent', 'document.updated', '2026-11-05T00:00:00.000Z', 'bea', 'cli_grok');
    event('doc_agent', 'owner', 'document.updated', '2026-11-09T00:00:00.000Z', null, null);
    event('doc_agent', 'agent', 'document.archived', '2026-11-10T00:00:00.000Z', 'ada', 'cli_grok');
    event('doc_conn', 'agent', 'document.created', '2026-11-02T00:00:00.000Z', null, 'cli_claude');
    event('doc_owner', 'owner', 'document.created', '2026-11-03T00:00:00.000Z', null, null);

    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id > 35).length);
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 36')!.name, 'document-sync');
    const sync = (id: string) => get<{ synced_at: string | null; synced_by: string | null; rev: number; updated_at: string }>(
      db, 'SELECT synced_at, synced_by, rev, updated_at FROM document WHERE id = ?', id)!;
    const plain = (id: string) => ({ ...sync(id) });
    assert.deepEqual(plain('doc_agent'), { synced_at: '2026-11-05T00:00:00.000Z', synced_by: 'agent:bea', rev: 1, updated_at: at });
    assert.deepEqual(plain('doc_conn'), { synced_at: '2026-11-02T00:00:00.000Z', synced_by: 'connection:cli_claude', rev: 1, updated_at: at });
    assert.deepEqual(plain('doc_owner'), { synced_at: null, synced_by: null, rev: 1, updated_at: at });
  } finally {
    db.close();
  }
});

describe('document sync on agent saves (#443)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Client;
  let roleId: string;
  let projectId: string;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    roleId = (await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write things.' } })).id;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    projectId = (await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } })).id;
    agent = (await connectAgent(env, owner, 'Grok')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grok = connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grok)}/roles`, { json: { roles: ['writer'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grok, roles: ['writer'] } });
    await call(agent, 'start', { agent: 'ada', role: 'writer' });
  });

  after(async () => {
    await agent.close();
    await env.close();
  });

  const save = (args: Record<string, unknown>) => call<Doc>(agent, 'save_document', { agent: 'ada', claimed_role: 'writer', ...args });
  const read = (id: string) => owner.json<Doc>(`/api/owner/entity/document/${id}`);

  it('an agent creating a document syncs it, with the agent and its platform', async () => {
    const d = await save({ title: 'Style guide', body: 'Short.', attach_to: { type: 'role', id: 'writer' } });
    assert.ok(d.synced_at);
    assert.equal(d.synced_at, d.updated_at);
    assert.deepEqual(d.synced_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    assert.equal(d.sync_stale, false);
  });

  it('an unchanged save bumps the sync but not rev, updated_at or the version, and is logged quietly', async () => {
    const d = await save({ title: 'Glossary', body: 'Terms.' });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(20), d.id);
    assert.equal((await read(d.id)).sync_stale, true);
    const cursor = (await call<{ cursor: number }>(agent, 'changes', { cursor: 0, limit: 200 })).cursor;

    const again = await save({ id: d.id, rev: d.rev, body: 'Terms.' });
    assert.equal(again.unchanged, true);
    assert.equal(again.rev, d.rev);
    assert.equal(again.version, d.version);
    assert.equal(again.updated_at, d.updated_at);
    assert.ok(Date.parse(again.synced_at!) > Date.now() - 60_000);
    assert.equal(again.sync_stale, false);
    const shown = await read(d.id);
    assert.equal(shown.synced_at, again.synced_at);
    assert.equal(shown.sync_stale, false);
    const versions = await owner.json<{ versions: unknown[] }>(`/api/owner/versions/document/${d.id}`);
    assert.equal(versions.versions.length, 1);

    // The owner's log shows the confirmation; agents' change feeds and the Inbox's Other changes do not.
    const log = await owner.json<{ events: { action: string; entity_id: string; summary: string }[] }>(`/api/owner/log?entity_type=document&entity_id=${d.id}`);
    assert.deepEqual(log.events.map((e) => e.action), ['document.created', 'document.synced']);
    assert.match(log.events[1]!.summary, /confirmed unchanged/);
    const feed = await call<{ events: { action: string }[] }>(agent, 'changes', { cursor, limit: 200 });
    assert.ok(!feed.events.some((e) => e.action === 'document.synced'));
    const inbox = await owner.json<{ other_changes: { items: { action?: string; summary?: string }[] } }>('/api/owner/inbox');
    assert.ok(!JSON.stringify(inbox.other_changes).includes('confirmed unchanged'));
    // The owner's change feed (GET /changes) leaves it out like the Inbox, and still lists the agent's real changes.
    const changes = await owner.json<{ items: { action: string; entity_id: string }[] }>('/api/owner/changes');
    assert.ok(!changes.items.some((e) => e.action === 'document.synced'));
    assert.ok(changes.items.some((e) => e.action === 'document.created' && e.entity_id === d.id));
  });

  it('a changed save bumps the sync and makes a new version', async () => {
    const d = await save({ title: 'Plan', body: 'One.' });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(30), d.id);
    const changed = await save({ id: d.id, rev: d.rev, body: 'Two.' });
    assert.equal(changed.unchanged, undefined);
    assert.equal(changed.version, d.version + 1);
    assert.equal(changed.rev, d.rev + 1);
    assert.equal(changed.synced_at, changed.updated_at);
    assert.equal(changed.sync_stale, false);
    // A save that changes only the title is an agent save too.
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(30), d.id);
    const renamed = await save({ id: d.id, rev: changed.rev, title: 'Plan B' });
    assert.equal(renamed.version, changed.version);
    assert.equal(renamed.sync_stale, false);
  });

  it("the owner's saves never count as a sync", async () => {
    const created = await owner.json<Doc>('/api/owner/documents', { json: { title: 'Owner note', body: 'Mine.' } });
    assert.equal(created.synced_at, null);
    assert.equal(created.synced_by, null);
    assert.equal(created.sync_stale, false);

    const d = await save({ title: 'Shared', body: 'Agent text.' });
    const old = daysAgo(20);
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', old, d.id);
    const edited = await owner.json<Doc>('/api/owner/documents', { json: { id: d.id, rev: d.rev, body: 'Owner text.' } });
    assert.equal(edited.version, d.version + 1);
    assert.equal(edited.synced_at, old);
    assert.equal(edited.sync_stale, true);
    const same = await owner.json<Doc>('/api/owner/documents', { json: { id: d.id, rev: edited.rev, body: 'Owner text.' } });
    assert.equal(same.unchanged, true);
    assert.equal(same.synced_at, old);
    const log = await owner.json<{ events: { action: string }[] }>(`/api/owner/log?entity_type=document&entity_id=${d.id}`);
    assert.ok(!log.events.some((e) => e.action === 'document.synced'));
  });

  it('MCP get shows when and by whom a document was synced, and whether it is stale', async () => {
    const d = await save({ title: 'Checklist', body: 'Check.' });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(15), d.id);
    const got = await call<Doc>(agent, 'get', { type: 'document', id: d.id });
    assert.equal(got.sync_stale, true);
    assert.deepEqual(got.synced_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(13), d.id);
    assert.equal((await call<Doc>(agent, 'get', { type: 'document', id: d.id })).sync_stale, false);
  });

  it('Team flags a role whose documents are not synced, and the role view brings every document', async () => {
    const team = () => owner.json<{ roles: { slug: string; documents: number; documents_stale: number }[] }>('/api/owner/team');
    const writer = async () => (await team()).roles.find((r) => r.slug === 'writer')!;
    const role = () => owner.json<{
      instruction: string; instruction_version: number; instruction_updated_by: Synced; instruction_updated_at: string | null;
      orchestrator: boolean; documents_stale: number; documents: (Doc & { title: string })[];
    }>(`/api/owner/entity/role/${roleId}`);
    assert.equal((await writer()).documents_stale, 0);
    const stale = await save({ title: 'Old copy', body: 'Old.', attach_to: { type: 'role', id: 'writer' } });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(21), stale.id);
    assert.equal((await writer()).documents_stale, 1);
    const view = await role();
    assert.equal(view.documents_stale, 1);
    assert.deepEqual(view.documents.map((d) => d.title), ['Old copy', 'Style guide']);
    assert.equal(view.documents[0]!.body, 'Old.');
    assert.equal(view.documents[0]!.sync_stale, true);
    assert.equal(view.instruction, 'Write things.');
    assert.equal(view.instruction_version, 1);
    assert.deepEqual(view.instruction_updated_by, { kind: 'owner', agent: null, name: null, platform: null });
    assert.ok(view.instruction_updated_at);
    assert.equal(view.orchestrator, false);
    // An archived document no longer counts, and is left out of the role's documentation.
    await owner.json('/api/owner/archive', { json: { type: 'document', id: stale.id } });
    assert.equal((await writer()).documents_stale, 0);
    assert.deepEqual((await role()).documents.map((d) => d.title), ['Style guide']);
  });

  it('lists every text with Type, Project and Show archived filters', async () => {
    await owner.json('/api/owner/rules', { json: { text: 'Be kind.' } });
    await owner.json('/api/owner/rules', { json: { slug: 'atlas-rules', title: 'Atlas rules', text: 'Ship.', project: 'atlas' } });
    await owner.json('/api/owner/roles', { json: { id: (await owner.json<{ id: string; rev: number }>('/api/owner/entity/role/writer')).id, rev: (await owner.json<{ rev: number }>('/api/owner/entity/role/writer')).rev, project: 'atlas' } });
    const brief = await save({ title: 'Atlas brief', body: 'Brief.', attach_to: { type: 'project', id: projectId } });
    run(env.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', daysAgo(25), brief.id);
    const list = (q = '') => owner.json<{ items: ListRow[]; project: { slug: string } | null }>(`/api/owner/documents${q}`);

    const all = (await list()).items;
    const key = (r: ListRow) => `${r.type}:${r.title}`;
    for (const k of ['rules:Working rules', 'rules:Atlas rules', 'instruction:Writer', 'document:Atlas brief', 'document:Style guide']) {
      assert.ok(all.some((r) => key(r) === k), `${k} is listed`);
    }
    // A role with no instruction has nothing to read; archived documents wait for Show archived.
    assert.ok(!all.some((r) => key(r) === 'instruction:Builder'));
    assert.ok(!all.some((r) => key(r) === 'document:Old copy'));
    assert.ok(all.every((r, i) => i === 0 || all[i - 1]!.updated_at >= r.updated_at), 'newest first');
    const briefRow = all.find((r) => r.title === 'Atlas brief')!;
    assert.deepEqual([briefRow.attached_to.type, briefRow.attached_to.name, briefRow.sync_stale], ['project', 'Atlas', true]);
    assert.deepEqual(briefRow.updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    assert.equal(all.find((r) => r.title === 'Writer')!.attached_to.name, 'Writer');

    assert.deepEqual([...new Set((await list('?type=rules')).items.map((r) => r.type))], ['rules']);
    assert.deepEqual([...new Set((await list('?type=instructions')).items.map((r) => r.type))], ['instruction']);
    assert.deepEqual([...new Set((await list('?type=documents')).items.map((r) => r.type))], ['document']);

    const atlas = await list('?project=atlas');
    assert.equal(atlas.project!.slug, 'atlas');
    assert.deepEqual(atlas.items.map(key).sort(), ['document:Atlas brief', 'instruction:Writer', 'rules:Atlas rules']);
    assert.deepEqual((await list('?project=atlas&type=documents')).items.map(key), ['document:Atlas brief']);
    assert.deepEqual((await list('?project=missing')).items, []);

    const archived = (await list('?archived=1')).items;
    const old = archived.find((r) => r.title === 'Old copy')!;
    assert.equal(old.archived, true);
    assert.equal(old.sync_stale, false);
  });
});
