import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { saveRole } from '../src/domain/entities.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('desktop shell uses the authenticated owner, pins account security, and shares navigation counts', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    const { member_id: memberId } = await browser.json<{ member_id: string }>('/api/owner/me');
    run(env.svc.db, 'UPDATE member SET name = ? WHERE id = ?', 'Morgan Chen', memberId);
    const role = saveRole(env.svc.db, { kind: 'owner', memberId }, { name: 'Writer' });
    recordEvent(env.svc.db, { kind: 'agent', memberId, role: 'writer' }, 'role', role.id, 'role.updated', 'Writer role updated.');
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const top = page.getByRole('banner');
    const sidebar = page.locator('nav.sidebar');
    for (const theme of ['light', 'dark']) {
      await page.goto(env.base);
      await page.evaluate((value) => localStorage.setItem('theme', value), theme);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('main h1')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 375 : 1280);
      if (phone) {
        await expect(top).toHaveCount(0);
        await expect(sidebar).toBeHidden();
        const mobileSearch = page.getByRole('link', { name: 'Search', exact: true });
        expect((await mobileSearch.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await expect(page.locator('nav.tabbar').getByRole('link', { name: 'Changes', exact: true }).locator('.count')).toHaveText('1');
        await mobileSearch.click();
      } else {
        const groupLinks = sidebar.locator('.sidebar-links').getByRole('link');
        await expect(groupLinks).toHaveCount(15);
        for (const link of await groupLinks.all()) {
          await expect(link).toHaveAccessibleName(/\S/);
          await expect(link.locator('svg')).toHaveAttribute('aria-hidden', 'true');
          await expect(link.locator('svg')).toHaveCSS('width', '20px');
        }
        const account = sidebar.getByRole('link', { name: 'Account security for Morgan Chen' });
        await expect(account).toHaveText('MCMorgan ChenOwner');
        await expect(account).toBeInViewport({ ratio: 1 });
        const before = await account.boundingBox();
        await sidebar.locator('.sidebar-links').evaluate((node) => { node.scrollTop = node.scrollHeight; });
        expect(await account.boundingBox()).toEqual(before);
        const bell = top.getByRole('link', { name: 'Notifications' });
        await expect(bell).toHaveAccessibleDescription('1 pending item');
        await expect(sidebar.getByRole('link', { name: 'Changes', exact: true }).locator('.count')).toHaveText('1');
        await expect(bell.locator('.count')).toHaveText('1');
        await expect(top.getByRole('link', { name: 'Account security' })).toHaveText('MC');
        await bell.click();
        await expect(page).toHaveURL(/\/changes$/);
        await top.getByRole('link', { name: 'Search', exact: true }).click();
      }
      await expect(page).toHaveURL(/\/search$/);
      const input = page.getByRole('searchbox', { name: 'Search workspace' });
      if (phone) await expect(input).toHaveCSS('font-size', '16px');
      else {
        await page.goto(env.base);
        await expect(top.getByRole('link', { name: 'Search', exact: true })).toBeVisible();
        await page.keyboard.press('Control+k');
        await expect(page).toHaveURL(/\/search$/);
        await expect(input).toBeVisible();
        await page.keyboard.press('Meta+k');
        await expect(input).toBeFocused();
        await sidebar.getByRole('link', { name: 'Account security for Morgan Chen' }).click();
        await expect(page).toHaveURL(/\/passkeys$/);
      }
    }
  } finally {
    await env.close();
  }
});
