import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Optional screenshots for review: set SCREENSHOT_DIR to a folder outside the repository. */
const SHOTS = process.env.SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      localStorage.setItem('theme', value);
      document.documentElement.setAttribute('data-theme', value);
    }, theme);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
}

test('the owner archives an agent on its page and restores it from the archived list (#439)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const lead = await create('roles', { name: 'Lead', slug: 'lead', instruction: 'Coordinate the team.' });
    const writing = await create('roles', { name: 'Writing', slug: 'writing', instruction: 'Write the guides.\nKeep them short.' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platform = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [lead.id, writing.id], confirm: true });
      await create('agents', { name: 'Ada', platform, roles: [lead.id] });
      await create('agents', { name: 'Zed', platform, roles: [writing.id] });

      await test.step('archive from the agent page, through its menu and a confirmation', async () => {
        await page.goto(`${env.base}/agents/zed`);
        await expect(page.getByRole('heading', { name: 'Zed', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Archive agent' })).toBeHidden();
        await page.getByRole('button', { name: 'More agent actions' }).click();
        const archive = page.getByRole('button', { name: 'Archive agent' });
        await expect(archive).toBeVisible();
        await shot(page, 'agent-page-archive');
        // Declining the question leaves the agent as it was.
        page.once('dialog', (d) => d.dismiss());
        await archive.click();
        await expect(page.getByRole('button', { name: 'Restore agent' })).toHaveCount(0);
        let question = '';
        page.once('dialog', (d) => {
          question = d.message();
          void d.accept();
        });
        await archive.click();
        await expect(page.getByRole('button', { name: 'Restore agent' })).toBeVisible();
        expect(question).toContain('Archive Zed?');
        await expect(page.getByRole('button', { name: 'Archive agent' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'More agent actions' })).toHaveCount(0);
        await expect(page.getByText('Archived', { exact: true }).first()).toBeVisible();
      });

      await test.step('Team hides it until archived agents are shown, and restores it', async () => {
        await page.goto(`${env.base}/team`);
        const count = page.locator('#agents .ui-section-count');
        await expect(count).toHaveText('1');
        const list = page.getByRole('list', { name: 'Agents on Example platform', exact: true });
        await expect(list.getByRole('link', { name: /Ada/ })).toBeVisible();
        await expect(list.getByRole('link', { name: /Zed/ })).toHaveCount(0);
        const toggle = page.getByRole('button', { name: /Archived agents \(1\)/ });
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        const archived = page.getByRole('list', { name: 'Archived agents', exact: true });
        await expect(archived.getByRole('link', { name: /Zed/ })).toHaveAttribute('href', '/agents/zed');
        const restore = archived.getByRole('button', { name: 'Restore Zed' });
        await restore.scrollIntoViewIfNeeded();
        expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(36);
        await pageLoaded(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
        await shot(page, 'agents-archived');
        await restore.click();
        await expect(list.getByRole('link', { name: /Zed/ })).toBeVisible();
        await expect(count).toHaveText('2');
        await expect(page.getByRole('button', { name: /Archived agents/ })).toHaveCount(0);
      });

      await test.step('a review comment by the orchestrator names its agent, not the owner', async () => {
        // Decision 0014: the owner marks the orchestrator; a role's edit_any no longer grants anything.
        await create('agents/ada/orchestrator', { orchestrator: true });
        const created = await call<{ id: string }>(client, 'create_review_comment', {
          target_type: 'role', target_id: writing.id, field: 'instruction', body: 'Add one example per guide.', line_start: 2, line_end: 2,
          claimed_role: 'lead', agent: 'ada',
        });
        // Inbox sections list only threads waiting on the owner or the owner's own (3.2); a thread's
        // address still opens it there as a linked thread (#370).
        await page.goto(`${env.base}/inbox#${created.id}`);
        await expect(page.getByRole('region', { name: 'Linked thread' })).toBeVisible();
        const card = page.locator('.comment-card, li, article').filter({ hasText: 'Add one example per guide.' }).first();
        await expect(card).toContainText('Ada · Example platform as @lead');
        await expect(card).not.toContainText('you ·');
        await shot(page, 'review-comment-agent');
      });

      if (phone) {
        const tab = (await page.locator('.tabbar').boundingBox())!;
        expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
      }
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
