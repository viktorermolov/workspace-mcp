import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `440-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('UX check of the built dashboard: wrapping, separators, alignment, wording and one failed request (#440)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
    await owner.json('/api/owner/roles', { json: { name: 'Assistant', slug: 'assistant' } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer', 'assistant'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform, roles: ['assistant'] } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
    await owner.json('/api/owner/projects', { json: { name: 'Home errands', slug: 'errands', kind: 'personal' } });
    const ada = { claimed_role: 'writer', agent: 'ada' };
    const hal = { claimed_role: 'assistant', agent: 'hal' };
    await call(client, 'save_task', { title: 'Choose the launch date', role: 'writer', project: 'atlas', for_owner: true, for_agent: '*', ...ada });
    await call(client, 'save_task', { title: 'Publish the page', role: 'writer', project: 'atlas', status: 'blocked', blocking_reason: 'Needs the domain key', for_agent: '*', ...ada });
    const press = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the press release', role: 'writer', project: 'atlas', for_agent: '*' } });
    await call(client, 'claim_task', { id: press.id, ...ada });
    await call(client, 'save_task', { title: 'Book the photographer', role: 'assistant', project: 'errands', ...hal });
    await owner.json('/api/owner/documents', { json: { title: 'Packing list', body: 'Socks and a charger.', attach_to: { type: 'project', id: 'errands' } } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const failed: string[] = [];
    page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${new URL(r.url()).pathname}`); });

    await test.step('Home: a board section heading keeps the agent name on one line', async () => {
      await page.goto(env.base);
      // Since decision 0014 Home is the board: one section per agent, no Personal card.
      await expect(page.getByRole('region', { name: 'Personal', exact: true })).toHaveCount(0);
      const heading = page.locator('section.board-agent h2', { hasText: 'Ada' });
      await expect(heading).toBeVisible();
      // One line of the section font, not "A" over "da".
      expect((await heading.boundingBox())!.height).toBeLessThan(34);
      await noSideScroll(page);
      await capture(page, 'home');
    });

    await test.step('Tasks: separators keep their spaces, and a picked-up task names the agent', async () => {
      await page.goto(env.base + '/tasks');
      const row = (title: string) => page.locator('.task-row', { hasText: title });
      await expect(row('Publish the page')).toContainText('#ATLA-2 · Atlas launch · Blocked');
      await expect(row('Publish the page')).toContainText('created by Ada');
      await expect(row('Write the press release')).toContainText('Picked up by Ada');
      await expect(row('Write the press release')).not.toContainText('No agent assigned');
      await expect(row('Choose the launch date')).toContainText('For you');
      await noSideScroll(page);
      await capture(page, 'tasks');
    });

    await test.step('Inbox: the list lines up with the page title', async () => {
      await page.goto(env.base + '/inbox');
      const title = await page.getByRole('heading', { name: 'Inbox', level: 1 }).boundingBox();
      const group = await page.getByRole('heading', { name: 'Needs you', level: 2 }).boundingBox();
      // The page icon sits left of the title, so the list starts at or just right of the icon, never indented by centring.
      expect(Math.abs(group!.x - (title!.x - (phone ? 52 : 56)))).toBeLessThanOrEqual(2);
      await noSideScroll(page);
      await capture(page, 'inbox');
    });

    await test.step('Project: no status note since 0014; the empty description names no tool', async () => {
      await page.goto(env.base + '/projects/atlas');
      await expect(page.getByRole('heading', { name: 'Atlas launch', level: 1 })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Description', exact: true }).locator('.empty')).toHaveText('No description yet.');
      await expect(page.getByText(/status note/i)).toHaveCount(0);
      await noSideScroll(page);
      await capture(page, 'project');
    });

    await test.step('Role: opened by its short name, no failed request; no "Agents:" line since 0014', async () => {
      failed.length = 0;
      await page.goto(env.base + '/roles/writer');
      await expect(page.getByRole('heading', { name: 'Writer', level: 1 })).toBeVisible();
      await expect(page.locator('.role-taken')).toHaveCount(0);
      await page.waitForLoadState('networkidle');
      expect(failed).toEqual([]);
      await noSideScroll(page);
      await capture(page, 'role');
    });

    await test.step('Agent: instruction lines do not start with a separator; activity is a spaced list', async () => {
      await page.goto(env.base + '/agents/ada');
      const meta = page.locator('.agent-accordion > summary .small').first();
      await expect(meta).toHaveText(/^Version \d+ · /);
      await noSideScroll(page);
      await capture(page, 'agent');
      await page.goto(env.base + '/agents/ada/activity');
      const items = page.locator('.agent-activity > li');
      await expect(items.first()).toBeVisible();
      // Each entry has room above and below and a rule between entries.
      const style = await items.nth(1).evaluate((el) => { const s = getComputedStyle(el); return { pad: parseFloat(s.paddingTop), rule: s.borderTopWidth }; });
      expect(style.pad).toBeGreaterThanOrEqual(8);
      expect(style.rule).toBe('1px');
      await noSideScroll(page);
      await capture(page, 'agent-activity');
    });

    await test.step('Activity: the same icon header as the other pages', async () => {
      await page.goto(env.base + '/activity');
      await expect(page.locator('.page-head .page-icon')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
      await noSideScroll(page);
      await capture(page, 'activity');
    });

    await test.step('Settings: the MCP address is on one line on a phone', async () => {
      await page.goto(env.base + '/settings');
      const address = page.locator('dl.facts code');
      await expect(address).toHaveText(`${env.base}/mcp`);
      expect((await address.boundingBox())!.height).toBeLessThan(32);
      await noSideScroll(page);
      await page.getByRole('heading', { name: 'This server' }).scrollIntoViewIfNeeded();
      await capture(page, 'settings');
    });
  } finally {
    await env.close();
  }
});
