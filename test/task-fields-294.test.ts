import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Task = {
  id: string;
  rev: number;
  title: string;
  status: string;
  project: string | null;
  number: number | null;
  short_id: string | null;
  reviewer: string | null;
  for_owner: boolean;
  progress: number | null;
  subtasks: { id: string; title: string; status: string }[];
};

type Project = {
  id: string;
  slug: string;
  key: string;
  rev: number;
};

type Tree = {
  tasks: { id: string; short_id: string | null; for_owner: boolean; progress: number | null }[];
};

describe('task short number, reviewer, progress, checklist-as-subtasks, and Mine (#294)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Awaited<ReturnType<typeof connectAgent>>['client'];

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    await owner.json('/api/owner/roles', { json: { name: 'QA Engineer', slug: 'qa' } });
    const connected = await connectAgent(env, owner, 'Grok');
    agent = connected.client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
      json: { roles: ['builder', 'qa'], confirm: true },
    });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['builder'] } });
  });

  after(async () => {
    await env.close();
  });

  it('assigns a project key and sequential short numbers, stores reviewer and for_owner, and computes progress from subtasks', async () => {
    const project = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'ClipStay', slug: 'clipstay', key: 'CS' },
    });
    assert.equal(project.key, 'CS');

    const parent = await call<Task>(agent, 'save_task', {
      title: 'Export to PDF',
      role: 'builder',
      project: 'clipstay',
      for_agent: 'ada',
      reviewer: 'qa',
      for_owner: true,
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.equal(parent.number, 1);
    assert.equal(parent.short_id, '#CS-1');
    assert.equal(parent.reviewer, 'qa');
    assert.equal(parent.for_owner, true);
    assert.equal(parent.progress, null);

    const second = await call<Task>(agent, 'save_task', {
      title: 'Second task',
      project: 'clipstay',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.equal(second.number, 2);
    assert.equal(second.short_id, '#CS-2');
    assert.equal(second.for_owner, false);
    assert.equal(second.reviewer, null);

    const childDone = await call<Task>(agent, 'save_task', {
      title: 'Write stylesheet',
      parent_id: parent.id,
      status: 'done',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.ok(childDone.id);
    await call<Task>(agent, 'save_task', {
      title: 'Wire export button',
      parent_id: parent.id,
      status: 'open',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });

    const got = await call<Task>(agent, 'get', { type: 'task', id: parent.id });
    assert.equal(got.progress, 50);
    assert.equal(got.subtasks.length, 2);
    assert.equal(got.short_id, '#CS-1');
    assert.equal(got.reviewer, 'qa');

    const mine = await owner.json<Tree>('/api/owner/tasks?mine=1');
    assert.ok(mine.tasks.some((t) => t.id === parent.id));
    assert.ok(mine.tasks.every((t) => t.for_owner));
    assert.equal(mine.tasks.find((t) => t.id === parent.id)?.short_id, '#CS-1');
    assert.equal(mine.tasks.find((t) => t.id === parent.id)?.progress, 50);

    const all = await owner.json<Tree>('/api/owner/tasks');
    assert.ok(all.tasks.length > mine.tasks.length);

    const entity = await owner.json<Task>(`/api/owner/entity/task/${encodeURIComponent(parent.id)}`);
    assert.equal(entity.short_id, '#CS-1');
    assert.equal(entity.reviewer, 'qa');
    assert.equal(entity.for_owner, true);
    assert.equal(entity.progress, 50);
  });

  it('derives a project key from the slug when key is omitted', async () => {
    const project = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'Page Stay', slug: 'pagestay' },
    });
    assert.match(project.key, /^[A-Z0-9]{2,5}$/);
    const task = await owner.json<Task>('/api/owner/tasks', {
      json: { title: 'Owner-created', project: 'pagestay', for_owner: true },
    });
    assert.equal(task.number, 1);
    assert.equal(task.short_id, `#${project.key}-1`);
  });
});
