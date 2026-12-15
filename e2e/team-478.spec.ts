import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { run } from '../src/db/db.ts';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it. */
const SHOTS = process.env.SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const { width, height } = page.viewportSize()!;
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(SHOTS, `478-${name}-${width}x${height}-${theme}.png`), fullPage: false });
  }
}

const overflow = async (page: Page) => {
  await pageLoaded(page);
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
};

test('Team groups agents by platform, archives and restores them, and lists roles in their reporting line (#478)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = <T = any>(route: string, json: unknown) => browser.json<T>('/api/owner/' + route, { json });

    const lead = await create<{ id: string }>('roles', { name: 'Lead', slug: 'lead', instruction: 'Coordinate the team.' });
    const writer = await create<{ id: string }>('roles', { name: 'Writer', slug: 'writer', parent: lead.id });
    await create('roles', { name: 'Editor', slug: 'editor', parent: writer.id });
    await create(`roles/${encodeURIComponent(lead.id)}/edit-any`, { edit_any: true });
    for (const name of ['Example platform', 'Second platform']) await (await connectAgent(env, browser, name)).client.close();
    const { connections } = await browser.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = Object.fromEntries(connections.map((c) => [c.name, c.client_id]));
    for (const id of Object.values(platform)) {
      await create(`connections/${encodeURIComponent(id)}/roles`, { roles: ['lead', 'writer', 'editor'], confirm: true });
    }
    await create('agents', { name: 'Ada', platform: platform['Example platform'], roles: ['lead'] });
    await create('agents', { name: 'Bea', platform: platform['Example platform'], roles: ['writer'] });
    await create('agents', { name: 'Cy', platform: platform['Second platform'], roles: ['editor'] });
    const dee = await create<{ id: string }>('agents', { name: 'Dee', platform: platform['Example platform'], roles: [] });
    // An agent imported without a platform.
    run(env.svc.db, 'UPDATE agent SET client_id = NULL WHERE id = ?', dee.id);
    await create('tasks', { title: 'Draft the guide', role: 'writer' });
    await create('documents', { title: 'Style guide', body: 'Short sentences.', attach_to: { type: 'role', id: writer.id } });

    const example = page.getByRole('list', { name: 'Agents on Example platform', exact: true });
    const second = page.getByRole('list', { name: 'Agents on Second platform', exact: true });
    const roles = page.getByRole('list', { name: 'Roles', exact: true });

    await test.step('agents are grouped by platform, with unattached agents apart', async () => {
      await page.goto(`${env.base}/team`);
      await expect(page.getByRole('heading', { name: 'Team', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('#agents .ui-section-count')).toHaveText('4');
      for (const name of ['Example platform', 'Second platform']) {
        const block = page.locator('.team-platform').filter({ has: page.getByRole('heading', { name, exact: true, level: 3 }) });
        await expect(block.locator('.team-platform-head')).toContainText('Connected');
      }
      await expect(example.getByRole('link')).toHaveCount(2);
      await expect(example.getByRole('link', { name: /^Ada/ })).toHaveAttribute('href', '/agents/ada');
      await expect(example.getByRole('link', { name: /^Ada/ })).toContainText('Lead · Orchestrator');
      await expect(example.getByRole('link', { name: /^Ada/ })).toContainText('Idle');
      await expect(example.getByRole('link', { name: /^Bea/ })).toContainText('Writer');
      await expect(second.getByRole('link')).toHaveCount(1);
      await expect(second.getByRole('link', { name: /^Cy/ })).toContainText('Editor');
      await expect(page.getByRole('heading', { name: 'Not attached to a platform', level: 3 })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Agents not attached to a platform' }).getByRole('link', { name: /^Dee/ })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Attach in Platforms' })).toHaveAttribute('href', '/settings/platforms');
      await expect(page.getByRole('button', { name: /Archived agents/ })).toHaveCount(0);
      for (const row of await page.locator('.team-agent > a').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'team-agents');
    });

    await test.step('roles are indented under the role they report to, with the Orchestrator chip', async () => {
      await expect(page.locator('#roles .ui-section-count')).toHaveText('3');
      await expect(page.getByRole('region', { name: 'Roles' }).getByRole('link', { name: 'New role', exact: true })).toHaveAttribute('href', '/roles/new');
      const rows = await roles.locator('li').evaluateAll((els) => els.map((el) => ({
        href: el.querySelector('a')!.getAttribute('href'),
        indent: el.getAttribute('data-indent'),
        x: el.querySelector('.team-role-title')!.getBoundingClientRect().left,
      })));
      expect(rows.map((r) => r.href)).toEqual(['/roles/lead', '/roles/writer', '/roles/editor']);
      expect(rows.map((r) => r.indent)).toEqual([null, '1', '2']);
      expect(rows[1]!.x).toBeGreaterThan(rows[0]!.x);
      expect(rows[2]!.x).toBeGreaterThan(rows[1]!.x);
      const leadRow = roles.getByRole('link', { name: /^Lead/ });
      await expect(leadRow.locator('.team-chip-orchestrator')).toHaveText('Orchestrator');
      await expect(leadRow).toContainText('Ada · Example platform');
      await expect(roles.getByRole('link', { name: /^Writer/ }).locator('.team-chip-orchestrator')).toHaveCount(0);
      const writerRow = roles.getByRole('link', { name: /^Writer/ });
      await expect(writerRow).toContainText('Reports to Lead');
      await expect(writerRow).toContainText('Bea · Example platform');
      await expect(writerRow).toContainText('1 open task · 1 document');
      await expect(roles.getByRole('link', { name: /^Editor/ })).toContainText('Reports to Writer');
      await roles.scrollIntoViewIfNeeded();
      await shot(page, 'team-roles');
    });

    await test.step('Agents and Roles stack on a phone and sit side by side on a computer', async () => {
      const agents = (await page.locator('#agents').boundingBox())!;
      const rolesBox = (await page.locator('#roles').boundingBox())!;
      // Requests between agents (#444) comes before Roles: under Agents on a phone, atop the second column on a computer.
      const requestsBox = (await page.locator('#requests').boundingBox())!;
      await expect(page.locator('#requests')).toContainText('No open requests between agents.');
      expect(rolesBox.y, 'Roles comes after Requests').toBeGreaterThanOrEqual(requestsBox.y + requestsBox.height - 1);
      if (phone) {
        expect(rolesBox.y, 'Roles comes after Agents').toBeGreaterThanOrEqual(agents.y + agents.height - 1);
        expect(requestsBox.y, 'Requests comes after Agents').toBeGreaterThanOrEqual(agents.y + agents.height - 1);
        expect(Math.abs(rolesBox.x - agents.x)).toBeLessThanOrEqual(1);
        const tab = (await page.locator('.tabbar').boundingBox())!;
        expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
      } else {
        expect(rolesBox.x, 'Roles is to the right of Agents').toBeGreaterThanOrEqual(agents.x + agents.width);
        expect(Math.abs(rolesBox.x - requestsBox.x), 'Roles is in the same column as Requests').toBeLessThanOrEqual(1);
        expect(Math.abs(requestsBox.y - agents.y), 'the second column starts level with Agents').toBeLessThanOrEqual(1);
        expect(agents.width, 'Agents is the wider column').toBeGreaterThan(rolesBox.width);
      }
      expect(await overflow(page)).toBeLessThanOrEqual(1);
    });

    await test.step('an agent is archived from its page, after a confirmation, and restored from Team', async () => {
      await example.getByRole('link', { name: /^Bea/ }).click();
      await expect(page).toHaveURL(/\/agents\/bea$/);
      await expect(page.getByRole('heading', { name: 'Bea', exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Back to Team', exact: true })).toHaveAttribute('href', '/team');
      await page.getByRole('button', { name: 'More agent actions' }).click();
      const archive = page.getByRole('button', { name: 'Archive agent' });
      await expect(archive).toBeVisible();
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'agent-menu');
      let question = '';
      page.once('dialog', (d) => {
        question = d.message();
        void d.accept();
      });
      await archive.click();
      await expect(page.getByRole('button', { name: 'Restore agent' })).toBeVisible();
      expect(question).toBe('Archive Bea? It stops taking roles and tasks until you restore it. Its tasks and history stay.');

      await page.getByRole('link', { name: 'Back to Team', exact: true }).click();
      await expect(page).toHaveURL(/\/team$/);
      await expect(page.locator('#agents .ui-section-count')).toHaveText('3');
      await expect(example.getByRole('link', { name: /^Bea/ })).toHaveCount(0);
      await expect(roles.getByRole('link', { name: /^Writer/ })).toContainText('No agents take it');
      const toggle = page.getByRole('button', { name: /Archived agents \(1\)/ });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const archived = page.getByRole('list', { name: 'Archived agents', exact: true });
      await expect(archived.getByRole('link', { name: /Bea/ })).toHaveAttribute('href', '/agents/bea');
      const restore = archived.getByRole('button', { name: 'Restore Bea' });
      await restore.scrollIntoViewIfNeeded();
      expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'team-archived');
      await restore.click();
      await expect(example.getByRole('link', { name: /^Bea/ })).toBeVisible();
      await expect(page.locator('#agents .ui-section-count')).toHaveText('4');
      await expect(page.getByRole('button', { name: /Archived agents/ })).toHaveCount(0);
      await expect(roles.getByRole('link', { name: /^Writer/ })).toContainText('Bea · Example platform');
    });

    await test.step('old Team addresses open Team', async () => {
      for (const [from, to] of [
        ['/map', '/team'],
        ['/agents', '/team'],
        ['/roles', '/team#roles'],
        ['/agents?tab=roles', '/team#roles'],
        ['/team?tab=roles', '/team#roles'],
      ] as const) {
        await page.goto(env.base + from);
        await expect(page).toHaveURL(env.base + to);
        await expect(page.getByRole('heading', { name: 'Team', exact: true, level: 1 })).toBeVisible();
      }
      // The Roles section is in view after the #roles redirect.
      await expect(page.getByRole('heading', { name: 'Roles', exact: true, level: 2 })).toBeInViewport();
    });
  } finally {
    await env.close();
  }
});
