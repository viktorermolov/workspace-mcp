import { resolve } from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Small leftovers of the Home UX pass (#504, #506, #508): Mark as read on Home, no raw id on a phone, tiles, Workload text. */

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('Home rows can be marked read; phone task header, tiles and Workload text fit (#504, #506, #508)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: 'Build things.' } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder'], confirm: true } });
    const agent = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Coordinator of the very long agent name', platform, roles: ['builder'] } });
    await owner.json('/api/owner/projects', { json: { name: 'Clipstay', slug: 'clipstay' } });
    await call(client, 'save_task', { title: 'Choose the launch date', role: 'builder', project: 'clipstay', for_owner: true, for_agent: '*', claimed_role: 'builder', agent: 'coordinator-of-the-very-long-agent-name' });
    const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the press release', role: 'builder', project: 'clipstay', for_agent: '*' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await test.step('Home: "Mark as read" on a Waiting for you row, and tiles that do not overlap', async () => {
      await page.goto(env.base);
      const waiting = page.locator('.home-waiting');
      await expect(waiting.getByText('Choose the launch date')).toBeVisible();
      const read = waiting.getByRole('button', { name: 'Mark as read' }).first();
      if (phone) expect((await read.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
      const checkTiles = async () => {
        const tiles = await page.locator('.home-tile').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
        for (let i = 0; i < tiles.length; i++) {
          for (let j = i + 1; j < tiles.length; j++) {
            const a = tiles[i], b = tiles[j];
            expect(a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5, `tiles ${i} and ${j} overlap`).toBe(false);
          }
          expect(await page.locator('.home-tile').nth(i).evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
        }
      };
      // The tiles come from their own request: wait for every section to load, as an empty tile list overlaps nothing.
      await pageLoaded(page);
      await expect(page.locator('.home-tile')).toHaveCount(4);
      await checkTiles();
      if (phone) {
        await page.setViewportSize({ width: 320, height: 700 });
        await checkTiles();
        await noSideScroll(page);
        await page.setViewportSize({ width: 375, height: 812 });
      }
      await noSideScroll(page);
      await read.click();
      await expect(waiting.getByText('Choose the launch date')).toHaveCount(0);
    });

    await test.step('Task header: no raw id on a phone', async () => {
      await page.goto(`${env.base}/tasks/${task.id}`);
      // Wait for the task's own title, not the "Task" placeholder: before the task loads the id is absent,
      // so the phone's toBeHidden() would pass without checking anything.
      await expect(page.getByRole('heading', { level: 1, name: 'Write the press release', exact: true })).toBeVisible();
      const id = page.locator('.task-detail-summary code');
      if (phone) await expect(id).toBeHidden();
      else await expect(id).toBeVisible();
    });

    await test.step('Agent page: the Workload explanation is folded and the page does not scroll sideways', async () => {
      await page.goto(`${env.base}/agents/${agent.id}`);
      const section = page.locator('.workload-detail');
      await expect(section).toBeVisible();
      const details = section.locator('details');
      await expect(details).toBeVisible();
      await expect(details.locator('.workload-explain')).toBeHidden();
      await details.locator('summary').click();
      await expect(details.locator('.workload-explain')).toBeVisible();
      await noSideScroll(page);
    });
  } finally {
    await env.close();
  }
});
