import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { get, run } from '../src/db/db.ts';
import { registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';
import {
  progressPercent, serverStageError, stageError, stageSetterLabel, STAGING_VERSION_REQUIRED, staleVersionDays, versionLine,
} from '../ui/src/project-stage.ts';

type Page = {
  id: string;
  open_tasks_total: number;
  documents_total: number;
  open_by_status: Record<string, number>;
  open_task_preview: { title: string; status: string; short_id: string | null; for_agent: string | null; agent_name: string | null }[];
  routines: { name: string; status: string; last_run_status: string | null }[];
  routines_total: number;
  github: { repos: number; open_issues_total: number; issues: { number: number; title: string; repo: string; url: string }[] };
};

describe('project page words (redesign spec 3.3–3.4, #441)', () => {
  it('builds the version line from the stage and both versions', () => {
    assert.equal(versionLine('on_staging', '1.2.0', '1.3.0'), 'Live 1.2.0 · Staging 1.3.0');
    assert.equal(versionLine('in_development', '1.2.0', '1.3.0'), 'Live 1.2.0 · Next 1.3.0');
    assert.equal(versionLine(null, '1.2.0', '1.3.0'), 'Live 1.2.0 · Next 1.3.0');
    assert.equal(versionLine('released', '2.0.0', null), 'Live 2.0.0');
    assert.equal(versionLine('idea', null, '0.1.0'), 'Next 0.1.0');
    assert.equal(versionLine('on_staging', null, '0.1.0'), 'Staging 0.1.0');
    assert.equal(versionLine('paused', null, null), '');
  });

  it('names who set the stage, also when the agent is no longer known', () => {
    assert.equal(stageSetterLabel(null), null);
    assert.equal(stageSetterLabel({ kind: 'owner', agent: null, name: null, platform: null }), 'you');
    assert.equal(stageSetterLabel({ kind: 'system', agent: null, name: null, platform: null }), 'the system');
    assert.equal(stageSetterLabel({ kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' }), 'Ada (Grok)');
    assert.equal(stageSetterLabel({ kind: 'agent', agent: 'ada', name: 'Ada', platform: null }), 'Ada');
    // An agent that no longer exists keeps its short name instead of a blank.
    assert.equal(stageSetterLabel({ kind: 'agent', agent: 'gone', name: null, platform: null }), 'gone');
    assert.equal(stageSetterLabel({ kind: 'agent', agent: null, name: null, platform: 'Home server' }), 'an agent on Home server');
    assert.equal(stageSetterLabel({ kind: 'agent', agent: null, name: null, platform: null }), 'an agent');
  });

  it('computes progress as done / (open + done), with none for a project without tasks', () => {
    assert.equal(progressPercent(5, 12), 71);
    assert.equal(progressPercent(0, 3), 100);
    assert.equal(progressPercent(4, 0), 0);
    assert.equal(progressPercent(0, 0), null);
  });

  it('asks for a version only when On staging has none', () => {
    assert.equal(stageError('on_staging', ''), STAGING_VERSION_REQUIRED);
    assert.equal(stageError('on_staging', '   '), STAGING_VERSION_REQUIRED);
    assert.equal(stageError('on_staging', '1.3.0'), null);
    assert.equal(stageError('in_development', ''), null);
    assert.equal(stageError('', ''), null);
  });
});

describe('owner project page data (#355)', () => {
  let env: TestEnv;
  let owner: Browser;
  let projectId = '';
  const page = (id: string) => owner.json<Page>(`/api/owner/entity/project/${id}`);

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release.' } });
    projectId = (await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas', key: 'ATL' } })).id;
    await owner.json('/api/owner/projects', { json: { name: 'Other', slug: 'other' } });
  });
  after(() => env.close());

  it('lists open tasks grouped Blocked, In review, In progress, Open, at most 10, with the count per status', async () => {
    const task = (title: string, status: string, project = 'atlas') =>
      owner.json('/api/owner/tasks', { json: { title, status, project, ...(status === 'blocked' ? { blocking_reason: 'Waiting for the export' } : {}), ...(status === 'done' ? { result: 'Done.' } : {}) } });
    for (let i = 0; i < 9; i++) await task(`Open ${i}`, 'open');
    await task('In progress 1', 'in_progress');
    await task('Review 1', 'in_review');
    await task('Blocked 1', 'blocked');
    await task('Blocked 2', 'blocked');
    await task('Finished', 'done');
    await task('Dropped', 'cancelled');
    await task('Elsewhere', 'blocked', 'other');
    const archived = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Archived', status: 'blocked', blocking_reason: 'Old', project: 'atlas' } });
    await owner.json('/api/owner/archive', { json: { type: 'task', id: archived.id } });

    const p = await page(projectId);
    assert.equal(p.open_tasks_total, 13);
    assert.deepEqual(p.open_by_status, { blocked: 2, in_review: 1, in_progress: 1, open: 9 });
    assert.equal(p.open_task_preview.length, 10);
    assert.deepEqual(p.open_task_preview.slice(0, 4).map((t) => t.status), ['blocked', 'blocked', 'in_review', 'in_progress']);
    assert.deepEqual(new Set(p.open_task_preview.slice(4).map((t) => t.status)), new Set(['open']));
    assert.ok(p.open_task_preview.every((t) => /^ATL-\d+$/.test(t.short_id ?? '')), 'rows carry their short id');
    assert.ok(!p.open_task_preview.some((t) => ['Finished', 'Dropped', 'Elsewhere', 'Archived'].includes(t.title)));
  });

  it('lists the project routines by name, without archived ones or other projects', async () => {
    const routine = (name: string, status: string, project: string | null) =>
      owner.json<{ id: string }>('/api/owner/routines', { json: { name, role: 'operator', schedule: 'Weekdays at 09:00', status, project } });
    await routine('Nightly build', 'enabled', 'atlas');
    await routine('Weekly report', 'paused', 'atlas');
    const failing = await routine('Backup check', 'enabled', 'atlas');
    const gone = await routine('Old sync', 'enabled', 'atlas');
    await routine('Other routine', 'enabled', 'other');
    run(env.svc.db, "UPDATE routine SET last_run_status = 'failed' WHERE id = ?", failing.id);
    await owner.json('/api/owner/archive', { json: { type: 'routine', id: gone.id } });

    const p = await page(projectId);
    assert.equal(p.routines_total, 3);
    assert.deepEqual(p.routines.map((r) => [r.name, r.status, r.last_run_status]), [
      ['Backup check', 'enabled', 'failed'],
      ['Nightly build', 'enabled', null],
      ['Weekly report', 'paused', null],
    ]);
  });

  it('shows the open GitHub issues of repositories mapped to the project, and none without a mapped repository', async () => {
    const before = await page(projectId);
    assert.deepEqual(before.github, { repos: 0, open_issues_total: 0, issues: [] });

    const { member_id: memberId } = get<{ member_id: string }>(env.svc.db, 'SELECT member_id FROM project WHERE id = ?', projectId)!;
    const at = '2026-12-01T00:00:00.000Z';
    run(env.svc.db, 'INSERT INTO github_repo (id, member_id, full_name, project_id, created_at) VALUES (901, ?, ?, ?, ?)', memberId, 'example/atlas', projectId, at);
    run(env.svc.db, 'INSERT INTO github_repo (id, member_id, full_name, project_id, created_at) VALUES (902, ?, ?, NULL, ?)', memberId, 'example/unmapped', at);
    const issue = (id: string, repo: number, n: number, title: string, state: string, updated: string) => run(env.svc.db,
      `INSERT INTO github_issue (id, member_id, repo_id, number, title, body, state, labels, url, created_at, updated_at, synced_at)
       VALUES (?, ?, ?, ?, ?, '', ?, '[]', ?, ?, ?, ?)`, id, memberId, repo, n, title, state, `https://github.example/issues/${n}`, at, updated, at);
    issue('gh_901_1', 901, 1, 'Older open issue', 'open', '2026-12-02T00:00:00.000Z');
    issue('gh_901_2', 901, 2, 'Newer open issue', 'open', '2026-12-03T00:00:00.000Z');
    issue('gh_901_3', 901, 3, 'Closed issue', 'closed', '2026-12-04T00:00:00.000Z');
    issue('gh_902_4', 902, 4, 'Unmapped issue', 'open', '2026-12-05T00:00:00.000Z');

    const p = await page(projectId);
    assert.equal(p.github.repos, 1);
    assert.equal(p.github.open_issues_total, 2);
    assert.deepEqual(p.github.issues.map((i) => [i.repo, i.number, i.title]), [
      ['example/atlas', 2, 'Newer open issue'],
      ['example/atlas', 1, 'Older open issue'],
    ]);
  });

  it('shows only the server\'s On staging refusal as the field message; other errors stay as they are', async () => {
    // The messages the save form receives, as the owner API returns them.
    const refusal = async (json: Record<string, unknown>) => {
      const r = await owner.fetch('/api/owner/projects', { json });
      assert.equal(r.status, 400);
      return ((await r.json()) as { message: string }).message;
    };
    const staging = await refusal({ name: 'Never staged', stage: 'on_staging' });
    assert.equal(serverStageError(staging), STAGING_VERSION_REQUIRED);
    for (const other of [
      await refusal({ name: 'Too long', stage: 'in_development', next_version: 'x'.repeat(51) }),
      await refusal({ name: 'Two lines', stage: 'on_staging', next_version: '1.0\n2.0' }),
      await refusal({ name: 'Not text', next_version: 7 }),
    ]) {
      assert.match(other, /next_version/);
      assert.equal(serverStageError(other), null, other);
    }
    assert.equal(serverStageError(null), null);
    assert.equal(serverStageError('Conflict: the project changed since you opened it'), null);
  });

  it('keeps the counts the page had before', async () => {
    await owner.json('/api/owner/documents', { json: { title: 'Release notes', body: 'Synthetic.', attach_to: { type: 'project', id: projectId } } });
    const p = await page(projectId);
    assert.equal(p.documents_total, 1);
    assert.equal(typeof p.open_tasks_total, 'number');
  });
});

describe('stale version flag (#555)', () => {
  const now = Date.parse('2026-12-16T12:00:00.000Z');
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  it('flags a version in flight that has stood for two weeks or more', () => {
    assert.equal(staleVersionDays('in_development', '1.0', null, ago(13), now), null);
    assert.equal(staleVersionDays('in_development', '1.0', null, ago(14), now), 14);
    assert.equal(staleVersionDays('on_staging', null, '1.1', ago(40), now), 40);
    assert.equal(staleVersionDays('released', '1.0', null, ago(40), now), 40);
    assert.equal(staleVersionDays(null, '1.0', null, ago(40), now), 40);
  });
  it('does not flag an idea, a paused project, a missing date or no version', () => {
    assert.equal(staleVersionDays('idea', '1.0', null, ago(40), now), null);
    assert.equal(staleVersionDays('paused', '1.0', null, ago(40), now), null);
    assert.equal(staleVersionDays('released', '1.0', null, null, now), null);
    assert.equal(staleVersionDays('released', null, null, ago(40), now), null);
  });
});
