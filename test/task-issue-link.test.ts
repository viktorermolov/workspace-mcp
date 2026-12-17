import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DomainError } from '../src/domain/core.ts';
import { normalizeGithubIssue } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

const ISSUE_URL = 'https://github.com/viktorermolov/workspace-mcp/issues/209';

test('normalizeGithubIssue rejects URL/repo mismatch, number mismatch, a bad owner/name, and a non-http URL', () => {
  const rejects = (input: Parameters<typeof normalizeGithubIssue>[0], message: RegExp) => {
    assert.throws(() => normalizeGithubIssue(input), (e: unknown) => e instanceof DomainError && e.code === 'invalid' && message.test(e.message));
  };
  rejects({ url: ISSUE_URL, repo: 'other/repo' }, /repo does not match the issue URL/);
  rejects({ url: ISSUE_URL, number: 1 }, /number does not match the issue URL/);
  rejects({ repo: 'not-a-repo' }, /owner\/name/);
  rejects({ url: 'ftp://github.com/viktorermolov/workspace-mcp/issues/209' }, /http\(s\) URL/);
  rejects({ url: 'not a url' }, /http\(s\) URL/);
});

test('a task keeps an optional GitHub issue link, and start and search show the blocker', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Issue link platform')).client;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build the board.' } });

    const described = await call<{ id: string; github_issue: unknown }>(client, 'save_task', {
      title: 'Described only',
      role: 'dev',
      description: `See ${ISSUE_URL} in the text.`,
      status: 'blocked',
      blocking_reason: 'Waiting on the issue text, not a field.',
    });
    assert.equal(described.github_issue, null);
    const describedGet = await call<{ github_issue: unknown; description: string; blocking_reason: string }>(client, 'get', { type: 'task', id: described.id });
    assert.equal(describedGet.github_issue, null);
    assert.match(describedGet.description, /issues\/209/);
    assert.equal(describedGet.blocking_reason, 'Waiting on the issue text, not a field.');

    const linked = await call<{ id: string; rev: number; github_issue: { repo: string; number: number; url: string } | null }>(client, 'save_task', {
      title: 'Linked work',
      role: 'dev',
      status: 'blocked',
      blocking_reason: 'Needs the recorded issue.',
      priority: 'high',
      github_issue: { url: ISSUE_URL },
    });
    assert.deepEqual(linked.github_issue, { repo: 'viktorermolov/workspace-mcp', number: 209, url: ISSUE_URL });

    const got = await call<{ github_issue: { repo: string; number: number; url: string } | null }>(client, 'get', { type: 'task', id: linked.id });
    assert.deepEqual(got.github_issue, linked.github_issue);

    const started = await call<{ data: { open_tasks: Record<string, unknown>[] } }>(client, 'start', { role: 'dev' });
    const open = started.data.open_tasks.find((row) => row.id === linked.id);
    assert.ok(open);
    assert.equal(open.title, 'Linked work');
    assert.equal(open.status, 'blocked');
    assert.equal(open.priority, 'high');
    assert.equal(open.blocking_reason, 'Needs the recorded issue.');
    assert.equal(open.role, 'dev');
    assert.equal(open.project, null);
    assert.equal(open.for_agent, null);
    assert.equal(typeof open.updated_at, 'string');
    assert.deepEqual(open.github_issue, linked.github_issue);
    const textOnly = started.data.open_tasks.find((row) => row.id === described.id);
    assert.equal(textOnly?.github_issue, null);
    assert.equal(textOnly?.blocking_reason, 'Waiting on the issue text, not a field.');

    const searched = await call<{ results: Record<string, unknown>[] }>(client, 'search', { types: ['task'] });
    const found = searched.results.find((row) => row.id === linked.id);
    assert.ok(found);
    assert.equal(found.status, 'blocked');
    assert.equal(found.priority, 'high');
    assert.equal(found.blocking_reason, 'Needs the recorded issue.');
    assert.deepEqual(found.github_issue, linked.github_issue);
    assert.equal(searched.results.find((row) => row.id === described.id)?.github_issue, null);

    const cleared = await call<{ rev: number; github_issue: unknown }>(client, 'save_task', {
      id: linked.id,
      rev: linked.rev,
      github_issue: null,
    });
    assert.equal(cleared.github_issue, null);
    assert.ok(cleared.rev > linked.rev);
    const after = await call<{ github_issue: unknown }>(client, 'get', { type: 'task', id: linked.id });
    assert.equal(after.github_issue, null);
    await client.close();
  } finally {
    await env.close();
  }
});
