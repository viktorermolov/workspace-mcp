import { expect, test, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('task short number, reviewer, progress, checklist, and the old Mine address leads to Inbox', async ({ page, context }, info) => {
  const desktop = info.project.name === 'desktop';
  const viewport = desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 };
  await page.setViewportSize(viewport);
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    await owner.json('/api/owner/roles', { json: { name: 'QA Engineer', slug: 'qa' } });
    const project = await owner.json<{ id: string; key: string }>('/api/owner/projects', {
      json: { name: 'ClipStay', slug: 'clipstay', key: 'CS' },
    });
    expect(project.key).toBe('CS');
    const parent = await owner.json<{ id: string; rev: number; short_id: string; progress: number | null }>('/api/owner/tasks', {
      json: {
        title: 'Export the current project to PDF',
        project: 'clipstay',
        role: 'builder',
        reviewer: 'qa',
        for_owner: true,
        priority: 'high',
        due_date: '2026-11-30',
        description: 'Add PDF export with format and quality settings.',
      },
    });
    expect(parent.short_id).toBe('#CS-1');
    await owner.json('/api/owner/tasks', { json: { title: 'Write stylesheet', parent_id: parent.id, status: 'done', result: 'Stylesheet merged.', role: 'builder' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Wire export button', parent_id: parent.id, status: 'open', role: 'builder' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Agent-only task', project: 'clipstay', role: 'builder' } });
    const { client } = await connectAgent(server, owner, 'Grok platform');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'Grok platform')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder', 'qa'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['builder'] } });
      // Decision 0014: only the creator (here the owner), the addressee, the claimer or the orchestrator changes a
      // task, so the owner hands it to Ada.
      await owner.json('/api/owner/tasks', { json: { id: parent.id, rev: parent.rev, for_agent: 'ada' } });
    } finally {
      await client.close();
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    // The owner's tasks are in Inbox (#368). This one waits on Ada, so it is under "Waiting on agents"; the
    // agent-only task is only in "In progress" (#503).
    await page.goto(`${server.base}/inbox`);
    const waiting = page.getByRole('region', { name: 'Waiting on agents' });
    await waiting.getByRole('button', { name: /what agents still have to answer/ }).click();
    await expect(waiting.getByRole('link', { name: /Export the current project to PDF/ })).toBeVisible();
    await expect(page.locator('.inbox-group, .inbox-waiting').getByRole('link', { name: /Agent-only task/ })).toHaveCount(0);

    await page.goto(`${server.base}/tasks`);
    // Check the absence once the list has loaded, as the loading screen has no Task scope either.
    await expect(page.getByRole('link', { name: /Export the current project to PDF/ })).toContainText('#CS-1');
    await expect(page.getByRole('group', { name: 'Task scope' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Agent-only task/ })).toBeVisible();
    await page.getByRole('link', { name: /Export the current project to PDF/ }).click();
    await expect(page.getByRole('heading', { name: 'Export the current project to PDF', exact: true })).toBeVisible();
    await expect(page.locator('.task-detail-summary')).toContainText('#CS-1');
    await expect(page.locator('.task-detail-summary')).toContainText('For you');
    const facts = page.locator('.task-detail-facts');
    // A phone folds Reviewer and the other secondary facts under "More details" (spec 3.6).
    if (!desktop) await page.getByRole('button', { name: 'More details', exact: true }).click();
    await expect(facts.getByText('Reviewer', { exact: true })).toBeVisible();
    await expect(facts.getByRole('link', { name: '@qa' })).toHaveAttribute('href', '/roles/qa');
    await expect(facts.getByText('Due', { exact: true })).toBeVisible();
    // Progress and the subtasks are one Checklist section of the same page: no tab.
    await expect(page.getByRole('navigation', { name: 'Task view' })).toHaveCount(0);
    const checklist = page.getByRole('region', { name: 'Checklist' });
    await expect(checklist.locator('progress')).toHaveAttribute('value', '50');
    await expect(checklist.getByText('50%')).toBeVisible();
    await expect(checklist.getByRole('link', { name: 'Write stylesheet' })).toBeVisible();
    await expect(checklist.getByRole('link', { name: 'Wire export button' })).toBeVisible();
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The old Checklist tab address opens the same page at the checklist.
    await page.goto(`${server.base}/tasks/${parent.id}?tab=checklist`);
    await expect(page).toHaveURL(new RegExp(`/tasks/${parent.id}#checklist$`));
    await expect(checklist).toBeInViewport();

    // Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it.
    const shots = process.env.SCREENSHOT_DIR;
    if (shots) {
      mkdirSync(shots, { recursive: true });
      for (const theme of ['dark', 'light'] as const) {
        await page.goto(`${server.base}/tasks/${parent.id}`);
        await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
        await page.screenshot({ path: join(shots, `294-detail-${viewport.width}-${theme}.png`), fullPage: false });
      }
    }
    expect(info.project.name === 'desktop' || info.project.name === 'phone').toBeTruthy();
  } finally {
    await server.close();
  }
});
