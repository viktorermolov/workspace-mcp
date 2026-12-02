import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('task short number, reviewer, progress, checklist and Mine filter', async ({ page, context }, info) => {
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
    await owner.json('/api/owner/tasks', { json: { title: 'Write stylesheet', parent_id: parent.id, status: 'done', role: 'builder' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Wire export button', parent_id: parent.id, status: 'open', role: 'builder' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Agent-only task', project: 'clipstay', role: 'builder' } });
    const { client } = await connectAgent(server, owner, 'Grok platform');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'Grok platform')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder', 'qa'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['builder'] } });
      await call(client, 'save_task', { id: parent.id, rev: parent.rev, for_agent: 'ada', claimed_role: 'builder', agent: 'ada' });
    } finally {
      await client.close();
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(`${server.base}/tasks`);
    const scope = page.getByRole('group', { name: 'Task scope' });
    await expect(scope.getByRole('button', { name: /^All/i })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('link', { name: /Export the current project to PDF/ })).toContainText('#CS-1');
    await scope.getByRole('button', { name: /^Mine/i }).click();
    await expect(page).toHaveURL(/mine=1/);
    await expect(page.getByRole('link', { name: /Export the current project to PDF/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Agent-only task/ })).toHaveCount(0);

    await page.getByRole('link', { name: /Export the current project to PDF/ }).click();
    await expect(page.getByRole('heading', { name: 'Export the current project to PDF', exact: true })).toBeVisible();
    await expect(page.locator('.task-detail-summary')).toContainText('#CS-1');
    const facts = page.locator('.task-detail-facts');
    await expect(facts.getByText('Reviewer', { exact: true })).toBeVisible();
    await expect(facts.getByRole('link', { name: '@qa' })).toHaveAttribute('href', '/roles/qa');
    await expect(facts.getByText('Progress', { exact: true })).toBeVisible();
    await expect(facts.locator('progress')).toHaveAttribute('value', '50');
    await expect(facts.getByText('50%')).toBeVisible();
    const tabs = page.getByRole('navigation', { name: 'Task view' });
    await expect(tabs.getByRole('link', { name: 'Details', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: /^Checklist/ })).toBeVisible();
    await tabs.getByRole('link', { name: /^Checklist/ }).click();
    await expect(page).toHaveURL(/tab=checklist/);
    await expect(page.getByRole('heading', { name: 'Checklist' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Write stylesheet' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Wire export button' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const shotDir = resolve('docs/screenshots/294');
    mkdirSync(shotDir, { recursive: true });
    const capture = async (path: string, theme: 'dark' | 'light', url: string) => {
      await page.goto(url);
      await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
      await page.screenshot({ path, fullPage: false });
    };
    for (const theme of ['dark', 'light'] as const) {
      const prefix = `${shotDir}/${desktop ? 'desktop' : 'phone'}`;
      await capture(`${prefix}-mine-${theme}.png`, theme, `${server.base}/tasks?mine=1`);
      await capture(`${prefix}-detail-${theme}.png`, theme, `${server.base}/tasks/${parent.id}`);
      await capture(`${prefix}-checklist-${theme}.png`, theme, `${server.base}/tasks/${parent.id}?tab=checklist`);
    }
    expect(info.project.name === 'desktop' || info.project.name === 'phone').toBeTruthy();
  } finally {
    await server.close();
  }
});
