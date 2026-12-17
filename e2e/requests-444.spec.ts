import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function shot(page: Page, name: string, scrollTo?: Locator) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  const { width, height } = page.viewportSize()!;
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `444-${name}-${width}x${height}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

const overflow = async (page: Page) => {
  await pageLoaded(page);
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
};
const box = async (l: Locator) => (await l.boundingBox())!;

// Example data only: made-up agents on an example platform.
test('requests between agents on Team, Task, Project, Agent and the Home board (#444, 0014)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = <T = any>(route: string, json: unknown) => browser.json<T>('/api/owner/' + route, { json });

    for (const [name, slug] of [['Lead', 'lead'], ['Builder', 'builder'], ['Checker', 'checker']]) await create('roles', { name, slug });
    const { client } = await connectAgent(env, browser, 'Example platform');
    const ids: Record<string, string> = {};
    try {
      const { connections } = await browser.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
      await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: ['lead', 'builder'], confirm: true });
      await create('agents', { name: 'Otto', platform, roles: ['lead'] });
      await create('agents', { name: 'Ada', platform, roles: ['builder'] });
      await create('projects', { name: 'Acme', slug: 'acme', key: 'ACM' });
      const otto = { claimed_role: 'lead', agent: 'otto' };
      const ask = async (key: string, args: Record<string, unknown>) => {
        ids[key] = (await call<{ id: string }>(client, 'save_task', { role: 'builder', ...args, ...otto })).id;
      };
      await ask('parser', { title: 'Build the parser', for_agent: 'ada', project: 'acme' });
      await ask('cache', { title: 'Tidy the cache', for_agent: '*' });
      await ask('fix', { title: 'Ship the fix', for_agent: 'ada', reviewer: 'checker' });
      await ask('answered', { title: 'Answer the question', for_agent: 'ada' });
      for (const [key, status] of [['fix', 'in_review'], ['answered', 'done']] as const) {
        const { rev } = await browser.json<{ rev: number }>(`/api/owner/entity/task/${ids[key]}`);
        await create('tasks', { id: ids[key], rev, status, ...(status === 'done' ? { result: 'Answered in the task.' } : {}) });
      }
    } finally {
      await client.close();
    }

    const requests = page.getByRole('list', { name: 'Requests between agents', exact: true });

    await test.step('Team lists the open requests beside the agents, above the roles', async () => {
      await page.goto(`${env.base}/team`);
      const section = page.locator('#requests');
      await expect(section.getByRole('heading', { name: 'Requests between agents', level: 2 })).toBeVisible();
      await expect(section.locator('.ui-section-count')).toHaveText('3');
      await expect(section.getByRole('link', { name: 'All requests' })).toHaveAttribute('href', '/tasks?from=agents');
      await expect(requests.getByRole('link')).toHaveCount(3);
      const parser = requests.getByRole('link', { name: /Build the parser/ });
      await expect(parser).toHaveAttribute('href', `/tasks/${ids.parser}`);
      await expect(parser).toContainText('Otto → Ada · waiting on Ada · Acme · asked');
      await expect(requests.getByRole('link', { name: /Tidy the cache/ })).toContainText('Otto → Builder (role) · waiting on Builder (role)');
      await expect(requests.getByRole('link', { name: /Ship the fix/ })).toContainText('Otto → Ada · waiting on Checker (role) to check');
      await expect(requests.getByRole('link', { name: /Answer the question/ })).toHaveCount(0);
      for (const row of await requests.locator('li > a').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);

      const agents = await box(page.locator('#agents'));
      const reqBox = await box(section);
      const roles = await box(page.locator('#roles'));
      expect(roles.y, 'Roles comes after Requests').toBeGreaterThanOrEqual(reqBox.y + reqBox.height - 1);
      if (phone) {
        expect(reqBox.y, 'Requests comes after Agents').toBeGreaterThanOrEqual(agents.y + agents.height - 1);
        expect(Math.abs(reqBox.x - agents.x)).toBeLessThanOrEqual(1);
      } else {
        expect(reqBox.x, 'Requests is to the right of Agents').toBeGreaterThanOrEqual(agents.x + agents.width);
        expect(Math.abs(reqBox.y - agents.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(roles.x - reqBox.x)).toBeLessThanOrEqual(1);
      }
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'team', section);
    });

    await test.step('a request opens its task with the banner first, and the owner can comment on it', async () => {
      await requests.getByRole('link', { name: /Build the parser/ }).click();
      await expect(page).toHaveURL(new RegExp(`/tasks/${ids.parser}$`));
      const banner = page.getByRole('note').filter({ hasText: 'Request from' });
      await expect(banner).toHaveText('Request from Otto to Ada · waiting on Ada');
      const facts = await box(page.getByRole('complementary', { name: 'Facts' }));
      const bannerBox = await box(banner);
      if (phone) {
        expect(facts.y, 'the banner comes before the facts').toBeGreaterThanOrEqual(bannerBox.y + bannerBox.height - 1);
      } else {
        expect(facts.x, 'the banner is over the left column').toBeGreaterThanOrEqual(bannerBox.x + bannerBox.width);
        expect(Math.abs(facts.y - bannerBox.y)).toBeLessThanOrEqual(1);
        const description = await box(page.getByRole('region', { name: 'Description' }));
        expect(description.y, 'the description follows the banner').toBeGreaterThan(bannerBox.y + bannerBox.height - 1);
        expect(description.y - (bannerBox.y + bannerBox.height), 'no gap from the facts card').toBeLessThan(60);
      }
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'task');

      const conversation = page.getByRole('region', { name: 'Conversation' });
      await page.getByRole('textbox', { name: 'Add a comment' }).fill('Please keep the parser small.');
      await conversation.getByRole('button', { name: 'Comment', exact: true }).click();
      await expect(conversation.locator('.comments > li').last()).toContainText('Please keep the parser small.');
      await expect(banner).toHaveText('Request from Otto to Ada · waiting on Ada');
    });

    await test.step('the banner names the reviewer while in review, and says Answered once done', async () => {
      await page.goto(`${env.base}/tasks/${ids.fix}`);
      await expect(page.getByRole('note').filter({ hasText: 'Request from' })).toHaveText('Request from Otto to Ada · waiting on Checker (role) to check');
      await page.goto(`${env.base}/tasks/${ids.answered}`);
      await expect(page.getByRole('note').filter({ hasText: 'Request from' })).toHaveText('Request from Otto to Ada · Answered');
    });

    await test.step('"All requests" opens Tasks created by any agent', async () => {
      await page.goto(`${env.base}/team#requests`);
      await page.locator('#requests').getByRole('link', { name: 'All requests' }).click();
      await expect(page).toHaveURL(/\/tasks\?(.*&)?from=agents(&|$)/);
      await expect(page.getByRole('combobox', { name: 'Created by', exact: true, includeHidden: true })).toHaveValue('agents');
      await expect(page.getByRole('link', { name: /Build the parser/ }).first()).toBeVisible();
    });

    await test.step('the project page lists its open requests', async () => {
      await page.goto(`${env.base}/projects/acme`);
      const section = page.getByRole('region', { name: 'Requests between agents' });
      await expect(section.locator('.ui-section-count')).toHaveText('1');
      const list = page.getByRole('list', { name: 'Requests between agents in Acme' });
      await expect(list.getByRole('link')).toHaveCount(1);
      await expect(list.getByRole('link', { name: /Build the parser/ })).toContainText('Otto → Ada · waiting on Ada · asked');
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'project', section);
    });

    await test.step('the agent page splits requests asked by it and asked of it', async () => {
      await page.goto(`${env.base}/agents/ada`);
      const section = page.locator('#requests');
      await expect(section.getByRole('heading', { name: 'Requests', exact: true, level: 2 })).toBeVisible();
      await expect(section.getByRole('list', { name: 'Asked of this agent' }).getByRole('link')).toHaveText([/Build the parser/, /Tidy the cache/, /Ship the fix/]);
      await expect(section).toContainText('This agent has no open request to other agents.');
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'agent', section);
      await page.goto(`${env.base}/agents/otto`);
      await expect(page.locator('#requests').getByRole('list', { name: 'Asked by this agent' }).getByRole('link')).toHaveCount(3);
      await expect(page.locator('#requests')).toContainText('No open request from another agent is waiting for this agent.');
    });

    await test.step('Home is the board (0014): a request sits under the agent that holds it, from the agent that asked', async () => {
      await page.goto(env.base);
      await expect(page.getByRole('region', { name: 'Current work', exact: true })).toHaveCount(0);
      await expect(page.getByRole('link', { name: /requests between agents are waiting/ })).toHaveCount(0);
      const ada = page.locator('section.board-agent').filter({ has: page.getByRole('heading', { name: 'Ada', exact: true }) });
      for (const title of ['Build the parser', 'Ship the fix']) {
        const row = ada.locator('.board-task').filter({ has: page.getByRole('link', { name: new RegExp(title) }) });
        await expect(row.locator('.board-task-line')).toContainText('From Otto');
      }
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await shot(page, 'home', ada);
      // Team, opened by its address, still lists the requests.
      await page.goto(`${env.base}/team#requests`);
      await expect(page.getByRole('heading', { name: 'Requests between agents', level: 2 })).toBeInViewport();
    });
  } finally {
    await env.close();
  }
});
