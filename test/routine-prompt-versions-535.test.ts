import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Routine = { id: string; rev: number; prompt: string; prompt_version: number; unchanged?: boolean };

test('migration 41 keeps every version row and lets the version table hold routines', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 40)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    const member = ensureOwnerMember(db).id;
    for (const [n, type] of [[1, 'document'], [2, 'task']] as const) {
      run(db, `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, note, created_at)
               VALUES (?, ?, ?, ?, ?, 'owner', 'n', ?)`, member, type, `e${n}`, n, `body ${n}`, at);
    }
    assert.throws(() => run(db, `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, created_at)
                                 VALUES (?, 'routine', 'r1', 1, 'x', 'owner', ?)`, member, at));
    assert.equal(runAppMigrations(db), 6); // 41 (#535), 42 (#544), 43 (#555), 44 (agent/work-type model), 45 (task attached documents), then 46 (task assignment and closing facts)
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 41')!.name, 'routine-prompt-versions-rules-archive');
    assert.deepEqual(
      db.prepare('SELECT entity_type, entity_id, number, body, note FROM version ORDER BY id').all().map((r) => ({ ...r })),
      [
        { entity_type: 'document', entity_id: 'e1', number: 1, body: 'body 1', note: 'n' },
        { entity_type: 'task', entity_id: 'e2', number: 2, body: 'body 2', note: 'n' },
      ],
    );
    run(db, `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, created_at)
             VALUES (?, 'routine', 'r1', 1, 'x', 'owner', ?)`, member, at);
    assert.throws(() => run(db, "UPDATE version SET body = 'y' WHERE entity_id = 'r1'"), /immutable/);
    assert.throws(() => run(db, "DELETE FROM version WHERE entity_id = 'r1'"), /immutable/);
    assert.ok(get(db, "SELECT 1 FROM pragma_table_info('routine') WHERE name = 'current_version'"));
    assert.ok(get(db, "SELECT 1 FROM pragma_table_info('rules') WHERE name = 'archived_at'"));
    assert.ok(get(db, "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'connection_role_observation_from_version'"));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

describe('routine prompts, versions and rules-set archive (#535)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Client;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write things.' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    agent = (await connectAgent(env, owner, 'Grok')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grok = connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grok)}/roles`, { json: { roles: ['writer'], confirm: true } });
    await call(agent, 'start', { role: 'writer' });
  });

  // Only the owner or the orchestrator changes rules (#565); these rules tests act as a named orchestrator agent.
  let scribe: { claimed_role: string; agent: string } | undefined;
  async function orchestrator() {
    if (scribe) return scribe;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Grok')!.client_id;
    const made = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Scribe', platform, roles: ['writer'] } });
    await owner.json(`/api/owner/agents/${made.id}/orchestrator`, { json: { orchestrator: true } });
    scribe = { claimed_role: 'writer', agent: 'scribe' };
    return scribe;
  }

  after(async () => {
    await agent.close();
    await env.close();
  });

  const eventData = (id: string, action: string, match: (d: Record<string, unknown>) => boolean = () => true) =>
    env.svc.db.prepare('SELECT data FROM event WHERE entity_id = ? AND action = ? ORDER BY id').all(id, action)
      .map((r) => JSON.parse((r as { data: string }).data) as Record<string, unknown>).find(match)!;
  const save = (args: Record<string, unknown>) => call<Routine>(agent, 'save_routine', { claimed_role: 'writer', ...args });

  it('saves a long prompt, reads it back, and versions every change with author and note', async () => {
    const long = Array.from({ length: 2000 }, (_, i) => `Step ${i}: do the thing.`).join('\n');
    assert.ok(long.length > 30_000 && long.length <= 50_000);
    const r = await save({ name: 'Daily sync', role: 'writer', schedule: '0 9 * * *', prompt: long, note: 'First draft' });
    assert.equal(r.prompt, long);
    assert.equal(r.prompt_version, 1);
    const got = await call<Routine>(agent, 'get', { type: 'routine', id: r.id });
    assert.equal(got.prompt, long);

    const next = long.replace('Step 7:', 'Step seven:');
    const u = await save({ id: r.id, rev: r.rev, prompt: next, note: 'Reworded step 7' });
    assert.equal(u.prompt_version, 2);
    assert.equal(u.rev, r.rev + 1);

    const same = await save({ id: r.id, rev: u.rev, prompt: next, note: 'no change' });
    assert.equal(same.unchanged, true);
    assert.equal(same.prompt_version, 2);

    const other = await save({ id: r.id, rev: u.rev, schedule: '0 10 * * *' });
    assert.equal(other.prompt_version, 2);

    const list = await call<{ versions: { number: number; note: string | null; author: { connection: string; role: string } }[] }>(agent, 'versions', { type: 'routine', id: r.id });
    assert.deepEqual(list.versions.map((v) => [v.number, v.note]), [[2, 'Reworded step 7'], [1, 'First draft']]);
    assert.equal(list.versions[0]!.author.connection, 'Grok');
    assert.equal(list.versions[0]!.author.role, 'writer');
    const v1 = await call<{ body: string }>(agent, 'versions', { type: 'routine', id: r.id, action: 'get', number: 1 });
    assert.equal(v1.body, long);
    const cmp = await call<{ added: number; removed: number; diff: { op: string; text: string }[] }>(agent, 'versions', { type: 'routine', id: r.id, action: 'compare', from: 1, to: 2 });
    assert.equal(cmp.added, 1);
    assert.equal(cmp.removed, 1);
    assert.ok(cmp.diff.some((l) => l.op === '+' && l.text === 'Step seven: do the thing.'));
    assert.ok(cmp.diff.some((l) => l.op === '-' && l.text === 'Step 7: do the thing.'));

    const upd = eventData(r.id, 'routine.updated', (d) => d.version === 2);
    assert.deepEqual(upd.changed, ['prompt']);
    assert.equal(upd.version, 2);
    assert.equal(upd.note, 'Reworded step 7');
  });

  it('rolls a prompt back as a new version, and the owner API lists the versions', async () => {
    const r = await save({ name: 'Weekly', role: 'writer', schedule: 'Mondays', prompt: 'one' });
    const u = await save({ id: r.id, rev: r.rev, prompt: 'two', note: 'second' });
    await call(agent, 'rollback', { type: 'routine', id: r.id, to_version: 1, claimed_role: 'writer' });
    const got = await call<Routine>(agent, 'get', { type: 'routine', id: r.id });
    assert.equal(got.prompt, 'one');
    assert.equal(got.prompt_version, 3);
    assert.ok(got.rev > u.rev);
    const owned = await owner.json<{ versions: { number: number }[] }>(`/api/owner/versions/routine/${r.id}`);
    assert.deepEqual(owned.versions.map((v) => v.number), [3, 2, 1]);
  });

  it('keeps the limits: 50,000 characters of prompt, the old cap on schedule, and search finds the prompt', async () => {
    const ok = await save({ name: 'Big', role: 'writer', schedule: 'daily', prompt: 'x'.repeat(50_000) });
    assert.equal(ok.prompt.length, 50_000);
    await assert.rejects(save({ name: 'Too big', role: 'writer', schedule: 'daily', prompt: 'x'.repeat(50_001) }), ToolError);
    await assert.rejects(save({ name: 'Long schedule', role: 'writer', schedule: 'x'.repeat(2001) }), ToolError);
    await save({ name: 'Findable', role: 'writer', schedule: 'daily', prompt: 'Check the zebrafish dashboard' });
    const hits = await call<{ results: { type: string; title: string }[] }>(agent, 'search', { query: 'zebrafish', types: ['routine'] });
    assert.deepEqual(hits.results.map((h) => h.title), ['Findable']);
  });

  it('a routine without a prompt reads as empty at version 0', async () => {
    const r = await save({ name: 'Plain', role: 'writer', schedule: 'daily' });
    assert.equal(r.prompt, '');
    assert.equal(r.prompt_version, 0);
    const list = await call<{ versions: unknown[] }>(agent, 'versions', { type: 'routine', id: r.id });
    assert.deepEqual(list.versions, []);
  });

  it('archives and restores a rules set with a note, keeps it readable, and hides it from lists', async () => {
    const as = await orchestrator();
    const set = await call<{ id: string; slug: string; rev: number }>(agent, 'update_rules', { slug: 'atlas-rules', title: 'Atlas rules', text: 'Be kind.', project: 'atlas', ...as });
    const withSet = await call<{ instructions: { project_rules?: { slug: string }[] } }>(agent, 'start', { role: 'writer', project: 'atlas' });
    assert.deepEqual(withSet.instructions.project_rules?.map((r) => r.slug), ['atlas-rules']);

    const done = await call<{ archived: boolean }>(agent, 'archive', { type: 'rules', id: 'atlas-rules', note: 'Replaced by the new Atlas charter', ...as });
    assert.equal(done.archived, true);
    const after = await call<{ instructions: { project_rules?: { slug: string }[] } }>(agent, 'start', { role: 'writer', project: 'atlas' });
    assert.deepEqual(after.instructions.project_rules ?? [], []);
    const read = await call<{ text: string; archived: boolean }>(agent, 'get', { type: 'rules', id: set.id });
    assert.equal(read.archived, true);
    assert.equal(read.text, 'Be kind.');
    await assert.rejects(call(agent, 'update_rules', { id: set.id, text: 'Changed', rev: set.rev + 1, ...as }), ToolError);
    await assert.rejects(call(agent, 'update_rules', { slug: 'atlas-rules', title: 'Again', text: 'New', ...as }), ToolError);

    const log = await owner.json<{ events: { action: string; summary: string }[] }>(`/api/owner/log?entity_type=rules&entity_id=${set.id}`);
    assert.match(log.events.find((e) => e.action === 'rules.archived')!.summary, /archived: Replaced by the new Atlas charter/);
    assert.equal(eventData(set.id, 'rules.archived').note, 'Replaced by the new Atlas charter');

    await call(agent, 'archive', { type: 'rules', id: set.id, restore: true, ...as });
    const back = await call<{ instructions: { project_rules?: { slug: string }[] } }>(agent, 'start', { role: 'writer', project: 'atlas' });
    assert.deepEqual(back.instructions.project_rules?.map((r) => r.slug), ['atlas-rules']);
  });

  it('an archived rules set refuses rollback until restored', async () => {
    const as = await orchestrator();
    const set = await call<{ id: string; rev: number }>(agent, 'update_rules', { slug: 'frozen', title: 'Frozen', text: 'v1', ...as });
    await call(agent, 'update_rules', { id: set.id, text: 'v2', rev: set.rev, ...as });
    await call(agent, 'archive', { type: 'rules', id: set.id, ...as });
    await assert.rejects(call(agent, 'rollback', { type: 'rules', id: set.id, to_version: 1, ...as }), ToolError);
    await call(agent, 'archive', { type: 'rules', id: set.id, restore: true, ...as });
    await call(agent, 'rollback', { type: 'rules', id: set.id, to_version: 1, ...as });
  });

  it('permanently deleting a routine, or its role, removes the prompt versions too', async () => {
    const versionsOf = (id: string) => get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'routine' AND entity_id = ?", id)!.n;
    const a = await save({ name: 'Purge me', role: 'writer', schedule: 'daily', prompt: 'secret one' });
    await save({ id: a.id, rev: a.rev, prompt: 'secret two' });
    assert.equal(versionsOf(a.id), 2);
    await call(agent, 'archive', { type: 'routine', id: a.id, claimed_role: 'writer' });
    await owner.json('/api/owner/purge', { json: { type: 'routine', id: a.id } });
    assert.equal(versionsOf(a.id), 0);

    await owner.json('/api/owner/roles', { json: { name: 'Temp', slug: 'temp' } });
    const b = await call<Routine>(agent, 'save_routine', { name: 'Role routine', role: 'temp', schedule: 'daily', prompt: 'x', claimed_role: 'writer' });
    assert.equal(versionsOf(b.id), 1);
    await owner.json('/api/owner/archive', { json: { type: 'role', id: 'temp' } });
    await owner.json('/api/owner/purge', { json: { type: 'role', id: 'temp' } });
    assert.equal(versionsOf(b.id), 0);
  });

  it('refuses to archive the default working rules', async () => {
    const def = await call<{ id: string }>(agent, 'get', { type: 'rules' });
    await assert.rejects(call(agent, 'archive', { type: 'rules', id: def.id, claimed_role: 'writer' }), ToolError);
  });
});
