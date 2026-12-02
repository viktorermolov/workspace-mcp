import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('Team map is reachable from primary navigation and shows the reporting tree', async ({ page, context }, info) => {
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
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();

    const nav = page.locator(phone ? 'nav.tabbar' : 'nav.sidebar');
    if (phone) {
      await expect(nav.locator('a > span:first-of-type')).toHaveText(['Overview', 'Tasks', 'Team map', 'Changes', 'More']);
      for (const tab of await nav.locator('a').all()) {
        const box = (await tab.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(56);
        const label = tab.locator('span').first();
        expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
    } else {
      const labels = await nav.locator('.sidebar-links > a').evaluateAll(
        (els, count) => els.slice(0, count).map((el) => el.textContent?.replace(/\s+/g, ' ').trim() ?? ''),
        DESKTOP_PRIMARY_LABELS.length,
      );
      expect(labels).toEqual(DESKTOP_PRIMARY_LABELS);
    }

    await nav.getByRole('link', { name: 'Team map', exact: true }).click();
    await expect(page).toHaveURL(/\/map$/);
    await expect(page.getByRole('heading', { name: 'Team map', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Team map', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'More', exact: true })).not.toHaveClass(/on/);

    const graph = page.locator('.graph');
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-layout', 'tree');
    const editor = (await page.locator('.graph-card[data-slug="editor"]').boundingBox())!;
    const writer = (await page.locator('.graph-card[data-slug="writer"]').boundingBox())!;
    expect(writer.y, 'child sits below its parent').toBeGreaterThan(editor.y);
    expect(writer.x, 'child is indented under its parent').toBeGreaterThan(editor.x);

    if (phone) {
      await nav.getByRole('link', { name: 'More', exact: true }).click();
      await expect(page).toHaveURL(/\/more$/);
      const moreLinks = page.locator('main .nav-list a');
      await expect(moreLinks.first()).toHaveAttribute('href', '/routines');
      await expect(moreLinks.first()).toContainText('Routines');
      await expect(page.locator('main .nav-list a[href="/map"]')).toHaveCount(0);

      await moreLinks.first().click();
      await expect(page).toHaveURL(/\/routines$/);
      await expect(page.getByRole('heading', { name: 'Routines', exact: true })).toBeVisible();
      await expect(nav.getByRole('link', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(nav.getByRole('link', { name: 'Team map', exact: true })).not.toHaveClass(/on/);
    } else {
      await nav.getByRole('link', { name: 'More', exact: true }).click();
      await expect(page.locator('main .nav-list a[href="/map"]')).toHaveCount(0);
      await expect(page.locator('main .nav-list a').first()).toHaveAttribute('href', '/routines');
    }
  } finally {
    await server.close();
  }
});

const DESKTOP_PRIMARY_LABELS = ['Overview', 'Tasks', 'Projects', 'Team map', 'Routines', 'Changes'];
