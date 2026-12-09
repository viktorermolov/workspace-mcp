import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { registerOwner, startService } from '../test/helpers/harness.ts';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
}

test('Documents & rules hub lists, filters, states and screenshots (#357)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser: owner } = await registerOwner(env);
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: 'Ship carefully.' } });
    await owner.json('/api/owner/documents', { json: { title: 'Launch guide', body: 'Ship the hub.', kind: 'guide' } });
    const working = await owner.json<{ rev: number }>('/api/owner/entity/rules');
    await owner.json('/api/owner/rules', { json: { text: 'Prefer English UI copy.', rev: working.rev, note: 'hub fixture' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await page.goto(`${env.base}/documents`);
    const header = page.locator('main .page-head-featured');
    await expect(header.getByRole('heading', { name: 'Documents & rules', exact: true })).toBeVisible();
    await expect(header.locator('.page-subtitle')).toContainText('Working rules, role instructions and documents');

    const filters = page.getByRole('group', { name: 'Documents and rules filter' });
    await expect(filters.getByRole('link', { name: 'All', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(filters.getByRole('link', { name: 'Strategy', exact: true })).toHaveCount(0);
    for (const label of ['All', 'Documents', 'Rules', 'Instructions']) {
      expect((await filters.getByRole('link', { name: label, exact: true }).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }

    const list = page.locator('ul.docs-hub-list');
    await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();
    await expect(list.getByRole('link', { name: /Working rules/ })).toBeVisible();
    await expect(list.getByRole('link', { name: /Builder/ })).toHaveCount(0);

    const docRow = list.getByRole('link', { name: /Launch guide/ });
    await expect(docRow.locator('.routine-row-icon')).toHaveCSS('width', '36px');
    await expect(docRow.locator('.overview-chevron')).toHaveText('›');
    expect((await docRow.boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await filters.getByRole('link', { name: 'Documents', exact: true }).click();
    await expect(page).toHaveURL(/\/documents\?filter=documents$/);
    await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();
    await expect(list.getByRole('link', { name: /Working rules/ })).toHaveCount(0);

    await filters.getByRole('link', { name: 'Rules', exact: true }).click();
    await expect(list.getByRole('link', { name: /Working rules/ })).toBeVisible();
    await expect(list.getByRole('link', { name: /Launch guide/ })).toHaveCount(0);
    await expect(list.getByRole('link', { name: /Working rules/ })).toHaveAttribute('href', '/read/rules');

    await filters.getByRole('link', { name: 'Instructions', exact: true }).click();
    await expect(list.getByRole('link', { name: /Builder/ })).toHaveAttribute('href', '/read/role/builder');
    await list.getByRole('link', { name: /Builder/ }).click();
    await expect(page).toHaveURL(/\/read\/role\/builder/);
    await page.goto(`${env.base}/documents`);
    await list.getByRole('link', { name: /Launch guide/ }).click();
    await expect(page).toHaveURL(/\/documents\/doc_/);
    await page.getByRole('link', { name: 'Back to Documents', exact: true }).click();
    await expect(page).toHaveURL(/\/documents$/);

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${env.base}/documents`);
      await setTheme(page, theme);
      await page.reload();
      await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();
      await expect(list.getByRole('link', { name: /Working rules/ })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      if (phone) {
        const tab = (await page.locator('.tabbar').boundingBox())!;
        expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
        const last = list.locator('a.docs-hub-row').last();
        const box = (await last.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(tab.y + 1);
      }
      await page.screenshot({
        path: `docs/screenshots/357/documents-hub-${info.project.name}-${theme}.png`,
        fullPage: false,
      });
    }

    const failDocs = async (route: import('@playwright/test').Route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('type') === 'document') {
        await route.fulfill({ status: 503, json: { message: 'Temporary hub fixture error' } });
        return;
      }
      await route.continue();
    };
    await page.route('**/api/owner/search*', failDocs);
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('Temporary hub fixture error');
    await expect(filters.getByRole('link', { name: 'All', exact: true })).toBeVisible();
    await page.unroute('**/api/owner/search*', failDocs);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();

    await filters.getByRole('link', { name: 'Documents', exact: true }).click();
    const doc = await owner.json<{ results: { id: string }[] }>('/api/owner/search?type=document&limit=1');
    const docId = doc.results[0]!.id;
    await owner.json('/api/owner/archive', { json: { type: 'document', id: docId } });
    await page.reload();
    await expect(page.locator('.empty')).toContainText('No documents yet.');
    await expect(filters).toBeVisible();
    await page.getByLabel('include archived').check();
    await expect(page).toHaveURL(/filter=documents/);
    await expect(page).toHaveURL(/archived=1/);
    await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();
  } finally {
    await env.close();
  }
});
