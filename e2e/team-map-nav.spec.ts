import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('Team map is reachable from Team and shows the reporting tree', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Editor', slug: 'editor', area: 'Editing' } });
    await owner.json('/api/owner/roles', {
      json: { name: 'Writer', slug: 'writer', area: 'Writing', parent: 'editor' },
    });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/');
    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    // Team map is no longer a destination of its own (spec 2.1): it opens from Team until the Team slice.
    const nav = page.locator(phone ? 'nav.tabbar' : 'nav.sidebar');
    await expect(nav.getByRole('link', { name: 'Team map', exact: true })).toHaveCount(0);
    await nav.getByRole('link', { name: 'Team', exact: true }).click();
    await expect(page).toHaveURL(/\/team$/);
    await expect(page.getByRole('heading', { name: 'Team', exact: true, level: 1 })).toBeVisible();
    await page.locator('main .page-actions').getByRole('link', { name: 'Team map', exact: true }).click();
    await expect(page).toHaveURL(/\/map$/);
    await expect(page.getByRole('heading', { name: 'Team map', exact: true, level: 1 })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'page');

    const graph = page.locator('.graph');
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-layout', 'tree');
    const editor = (await page.locator('.graph-card[data-slug="editor"]').boundingBox())!;
    const writer = (await page.locator('.graph-card[data-slug="writer"]').boundingBox())!;
    expect(writer.y, 'child sits below its parent').toBeGreaterThan(editor.y);
    expect(writer.x, 'child is indented under its parent').toBeGreaterThan(editor.x);
  } finally {
    await server.close();
  }
});
