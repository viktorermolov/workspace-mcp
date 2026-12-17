import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import type { Client } from '@modelcontextprotocol/client';
import { all, get } from '../src/db/db.ts';
import { buildExport } from '../src/backup/export.ts';
import { instructionsLength, TASK_INSTRUCTIONS_MAX } from '../src/domain/instructions.ts';
import { TASK_DOCUMENTS_MAX } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * Decision 0014 plan items: documents attached to a task (stored, shown, delivered in its instructions) and the
 * short working rules, which a task's instructions carry in place of the full rules cut to the limit.
 * Example values only.
 */

type Doc = { id: string; title: string; archived: boolean; attached: boolean };
type Instructions = {
  rules: string;
  rules_version: number;
  rules_short?: { version: number; note: string };
  documents?: { note: string; items: { id: string; title: string }[] };
  shortened?: string[];
};
type TaskRead = { id: string; rev: number; documents: Doc[]; instructions: Instructions };

const toolError = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ToolError, String(e));
    try {
      return JSON.parse(e.message) as { error: string; message: string };
    } catch {
      return { error: 'input', message: e.message };
    }
  }
  throw new Error('expected an error');
};

describe('documents attached to a task and the short working rules (0014)', () => {
  let env: TestEnv;
  let owner: Browser;
  let client: Client;
  let memberId = '';
  const docs: Record<string, string> = {};
  const mcp = <T = any>(agent: string, tool: string, args: Record<string, unknown> = {}) => call<T>(client, tool, { ...args, agent });
  const read = (id: string, agent = 'remy') => mcp<TaskRead>(agent, 'get', { type: 'task', id });
  const ownerTask = (id: string) => owner.json<{ documents: Doc[]; rev: number }>(`/api/owner/entity/task/${id}`);
  const lastChange = (taskId: string) => {
    const e = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE entity_type = 'task' AND entity_id = ? ORDER BY id DESC LIMIT 1", taskId)!;
    return JSON.parse(e.data) as { changes?: Record<string, { from: unknown; to: unknown }> };
  };

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    ({ client } = await connectAgent(env, owner, 'Alpha'));
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const cora = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Cora', platform: connections[0]!.client_id } });
    await owner.json('/api/owner/agents', { json: { name: 'Remy', platform: connections[0]!.client_id } });
    await owner.json(`/api/owner/agents/${cora.id}/orchestrator`, { json: { orchestrator: true } });
    await owner.json('/api/owner/roles', { json: { name: 'Code', instruction: 'Open a pull request for every change.' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas' } });
    for (const title of ['Style guide', 'Release checklist', 'Old plan']) {
      docs[title] = (await owner.json<{ id: string }>('/api/owner/documents', { json: { title, body: `${title} body.` } })).id;
    }
    await owner.json('/api/owner/archive', { json: { type: 'document', id: docs['Old plan'] } });
    memberId = (await owner.json<{ member_id: string }>('/api/owner/me')).member_id;
  });

  after(async () => {
    await client?.close();
    await env?.close();
  });

  it('stores attached documents, shows them on the task and delivers them in its instructions', async () => {
    const t = await owner.json<{ id: string }>('/api/owner/tasks', {
      json: { title: 'Update the docs page', role: 'code', project: 'atlas', for_agent: 'remy', documents: [docs['Style guide'], docs['Style guide']] },
    });
    const shown = await ownerTask(t.id);
    assert.deepEqual(shown.documents, [{ id: docs['Style guide'], title: 'Style guide', archived: false, attached: true }], 'duplicates collapse to one');

    const got = await read(t.id);
    assert.deepEqual(got.documents.map((d) => [d.title, d.attached]), [['Style guide', true]]);
    assert.deepEqual(got.instructions.documents!.items, [{ id: docs['Style guide'], title: 'Style guide' }]);
    assert.match(got.instructions.documents!.note, /get\(type: document, id\)/);

    // An agent changes the list; the log records the change and the version text names the documents.
    await mcp('remy', 'save_task', { id: t.id, rev: got.rev, documents: [docs['Release checklist'], docs['Style guide']] });
    assert.deepEqual(lastChange(t.id).changes!.documents, { from: [docs['Style guide']], to: [docs['Release checklist'], docs['Style guide']] });
    const text = get<{ body: string }>(env.svc.db, "SELECT v.body FROM version v JOIN task t ON t.current_version = v.id WHERE t.id = ?", t.id)?.body ?? '';
    assert.match(text, new RegExp(`documents:[\\s\\S]*${docs['Release checklist']}`));
    const again = await read(t.id);
    assert.deepEqual(again.instructions.documents!.items.map((d) => d.title), ['Release checklist', 'Style guide'], 'attached order is kept');
    assert.ok(instructionsLength(again.instructions as never) <= TASK_INSTRUCTIONS_MAX);

    // Saving without documents leaves them as they are; null clears them.
    await mcp('remy', 'save_task', { id: t.id, rev: again.rev, priority: 'high' });
    const kept = await read(t.id);
    assert.equal(kept.documents.length, 2);
    await mcp('remy', 'save_task', { id: t.id, rev: kept.rev, documents: null });
    const cleared = await read(t.id);
    assert.deepEqual(cleared.documents ?? [], []);
    assert.equal(cleared.instructions.documents, undefined);
  });

  it('rejects unknown, archived and too many documents', async () => {
    const t = await mcp<{ id: string; rev: number }>('cora', 'save_task', { title: 'Check the guide', for_agent: 'remy' });
    assert.equal((await toolError(mcp('cora', 'save_task', { id: t.id, rev: t.rev, documents: ['doc_unknown000'] }))).error, 'not_found');
    const archived = await toolError(mcp('cora', 'save_task', { id: t.id, rev: t.rev, documents: [docs['Old plan']] }));
    assert.equal(archived.error, 'invalid');
    assert.match(archived.message, /archived/);
    const many = Array.from({ length: TASK_DOCUMENTS_MAX + 1 }, (_, i) => `doc_example${i}`);
    assert.ok(await toolError(mcp('cora', 'save_task', { id: t.id, rev: t.rev, documents: many })));
    await assert.rejects(owner.json('/api/owner/tasks', { json: { id: t.id, rev: t.rev, documents: [docs['Old plan']] } }), /archived/);
  });

  it('keeps a document attached after it is archived, but leaves it out of the instructions', async () => {
    const extra = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Launch notes', body: 'Launch notes body.' } });
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Prepare the launch', for_agent: 'remy', documents: [extra.id, docs['Style guide']] } });
    await owner.json('/api/owner/archive', { json: { type: 'document', id: extra.id } });
    const got = await read(t.id);
    assert.deepEqual(got.documents.map((d) => [d.title, d.archived]), [['Launch notes', true], ['Style guide', false]]);
    assert.deepEqual(got.instructions.documents!.items.map((d) => d.title), ['Style guide']);
    // Saving the same list again is allowed: the archived one was already attached.
    const view = await ownerTask(t.id);
    await owner.json('/api/owner/tasks', { json: { id: t.id, rev: view.rev, documents: [extra.id, docs['Style guide']] } });
  });

  it('lists a document named by id in the task text after the attached ones, without attaching it', async () => {
    const t = await owner.json<{ id: string }>('/api/owner/tasks', {
      json: { title: 'Review the checklist', for_agent: 'remy', description: `Follow ${docs['Release checklist']} step by step.`, documents: [docs['Style guide']] },
    });
    const got = await read(t.id);
    assert.deepEqual(got.documents.map((d) => [d.title, d.attached]), [['Style guide', true], ['Release checklist', false]]);
    assert.deepEqual(got.instructions.documents!.items.map((d) => d.title), ['Style guide'], 'only attached documents go into the instructions');
  });

  it('exports the attached documents in the task front matter', async () => {
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Exported task with a guide', documents: [docs['Style guide']] } });
    const files = unzipSync(buildExport(env.svc.db, memberId).zip);
    const md = Object.entries(files).find(([name, data]) => name.startsWith('tasks/') && strFromU8(data).includes(`id: "${t.id}"`));
    assert.ok(md, 'the task has a readable file');
    assert.ok(strFromU8(md[1]).includes(`documents: ["${docs['Style guide']}"]`), strFromU8(md[1]));
  });

  it('delivers the short working rules when they are set, and the full rules cut to the limit otherwise', async () => {
    const full = 'Full working rules. ' + 'Keep every change small and tested. '.repeat(400);
    await owner.json('/api/owner/rules', { json: { text: full } });
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Fix the footer', role: 'code', for_agent: 'remy' } });

    // No short version: the full rules, cut, with a note on how to read them in full.
    let got = await read(t.id);
    assert.equal(got.instructions.rules_short, undefined);
    assert.match(got.instructions.rules, /^Full working rules\./);
    assert.ok(got.instructions.rules.endsWith('…'));
    assert.ok(got.instructions.shortened!.some((n) => /working rules are cut here/.test(n)));
    assert.ok(instructionsLength(got.instructions as never) <= TASK_INSTRUCTIONS_MAX);

    // A project-scoped "short" set is refused: the short version is workspace-wide.
    await assert.rejects(owner.json('/api/owner/rules', { json: { slug: 'short', project: 'atlas', text: 'Project rules.' } }));
    // Only the owner or the orchestrator sets it.
    await toolError(mcp('remy', 'update_rules', { slug: 'short', title: 'Short working rules', text: 'Remy rules.' }));
    const set = await mcp<{ id: string; rev: number }>('cora', 'update_rules', { slug: 'short', title: 'Short working rules', text: 'Small changes. Tests first.' });

    got = await read(t.id);
    assert.equal(got.instructions.rules, 'Small changes. Tests first.');
    assert.deepEqual(got.instructions.rules_short, { version: 1, note: got.instructions.rules_short!.note });
    assert.match(got.instructions.rules_short!.note, /full working rules apply too/);
    assert.equal(got.instructions.shortened, undefined, 'nothing is cut');
    assert.ok(got.instructions.rules_version >= 1, 'the full rules version is still named');

    // The owner edits it: a new version, logged; start still returns the full rules.
    await owner.json('/api/owner/rules', { json: { id: set.id, rev: set.rev, text: 'Small changes. Tests first. Close with a result.' } });
    got = await read(t.id);
    assert.equal(got.instructions.rules_short!.version, 2);
    assert.ok(all(env.svc.db, "SELECT 1 FROM event WHERE entity_type = 'rules' AND entity_id = ? AND action = 'rules.updated'", set.id).length >= 2);
    const started = await mcp<{ instructions: { working_rules: string } }>('remy', 'start', {});
    assert.match(started.instructions.working_rules, /^Full working rules\./);

    // An empty or archived short version falls back to the full rules.
    await mcp('cora', 'archive', { type: 'rules', id: set.id });
    got = await read(t.id);
    assert.equal(got.instructions.rules_short, undefined);
    assert.match(got.instructions.rules, /^Full working rules\./);
    await mcp('cora', 'archive', { type: 'rules', id: set.id, restore: true });
    const restored = await owner.json<{ rev: number }>(`/api/owner/entity/rules/${set.id}`);
    await owner.json('/api/owner/rules', { json: { id: set.id, rev: restored.rev, text: '   ' } });
    got = await read(t.id);
    assert.equal(got.instructions.rules_short, undefined);
  });
});
