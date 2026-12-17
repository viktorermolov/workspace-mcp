import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Phone layout fixes: tap targets (#320, #322), one h1 per page (#376) and the Activity rail (#396). */

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Every visible match is a hit area of at least 44 px (and `width` wide, when given). */
async function tappable(loc: Locator, width = 0) {
  expect(await loc.count()).toBeGreaterThan(0);
  // The 44 px rule is the phone's; a computer keeps its denser controls.
  if ((await loc.page().viewportSize())!.width >= 900) return;
  for (const el of await loc.all()) {
    const box = (await el.boundingBox())!;
    expect(box.height, await el.innerText()).toBeGreaterThanOrEqual(43.5);
    expect(box.width, await el.innerText()).toBeGreaterThanOrEqual(width - 0.5);
  }
}

async function capture(page: Page, name: string) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(dir, `320-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

const LONG = 'Coordinator of the very long agent name';

test('Tap targets, one h1 and a continuous Activity rail (#320, #322, #376, #396)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: '# Builder rules\n\nBuild things.' } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder'], confirm: true } });
    const agent = await owner.json<{ id: string; slug?: string }>('/api/owner/agents', { json: { name: LONG, platform, roles: ['builder'] } });
    await owner.json('/api/owner/projects', { json: { name: 'Clipstay', slug: 'clipstay' } });
    const asked = await call(client, 'save_task', { title: 'Choose the launch date', role: 'builder', project: 'clipstay', for_owner: true, for_agent: '*', claimed_role: 'builder', agent: 'coordinator-of-the-very-long-agent-name' });
    const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the press release', role: 'builder', project: 'clipstay', for_agent: '*' } });
    const doc = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Launch guide', body: '# Guide heading\n\nText.\n\n## Part two\n\nMore.', kind: 'guide', attach_to: { type: 'role', id: 'builder' } } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    void asked;

    await test.step('#320: the archived filter is a 44 px target on Tasks; Projects and Documents list no archived items (0014)', async () => {
      await page.goto(env.base + '/tasks');
      // On a phone the filters sit behind "Filters (n)": wait for that button, as the page renders after the load.
      if (phone) await page.getByRole('button', { name: /^Filters/ }).click();
      const check = page.locator('label.check', { hasText: 'archived' }).first();
      await expect(check).toBeVisible();
      await tappable(check);
      const box = await check.locator('input[type=checkbox]').boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(19.5);
      await noSideScroll(page);

      // Decision 0014 hides archived projects and documents from these lists, so they offer no archived filter.
      await page.goto(env.base + '/projects');
      await expect(page.getByRole('list', { name: 'Projects', exact: true }).getByRole('link', { name: 'Clipstay', exact: true })).toBeVisible();
      await expect(page.locator('label.check', { hasText: 'archived' })).toHaveCount(0);
      await noSideScroll(page);
      await page.goto(env.base + '/documents');
      await expect(page.getByRole('list', { name: 'Documents', exact: true }).getByRole('link', { name: /Launch guide/ })).toBeVisible();
      if (phone) await page.getByRole('button', { name: /^Filters/ }).click();
      await expect(page.getByRole('combobox', { name: 'Type', exact: true })).toBeVisible();
      await expect(page.locator('label.check', { hasText: 'archived' })).toHaveCount(0);
      await noSideScroll(page);
    });

    await test.step('#322: detail-page links and chips are 44 px; a long agent name wraps between words', async () => {
      await page.goto(`${env.base}/tasks/${task.id}`);
      // The page shows a placeholder "Task" heading until the task loads, and tappable() counts the facts once:
      // wait for the task's own title, so the facts below are on the page.
      await expect(page.getByRole('heading', { level: 1, name: 'Write the press release', exact: true })).toBeVisible();
      await tappable(page.locator('a.back'));
      await tappable(page.locator('.task-detail-facts dd a:visible'));
      await noSideScroll(page);
      await capture(page, 'task');

      await page.goto(`${env.base}/agents/${agent.id}`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Coordinator');
      const edit = page.getByRole('link', { name: 'Edit under its platform' });
      await tappable(edit);
      // The agent page shows no role chips since decision 0014 (agents are not given roles).
      await expect(page.locator('a.chip')).toHaveCount(0);
      await tappable(page.locator('a.back'));
      if (phone) {
        const h1 = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
        const editBox = (await edit.boundingBox())!;
        expect(editBox.y, 'the edit link is not in the title row').toBeGreaterThanOrEqual(h1.y + h1.height - 1);
        // Wrapped between words: no line holds a fragment of a word ("Coordinato" / "r").
        const lines = await page.getByRole('heading', { level: 1 }).evaluate((h) => {
          const r = document.createRange();
          const text = h.firstChild!;
          const out: string[] = [];
          let top = -1;
          let line = '';
          const s = text.textContent ?? '';
          for (let i = 0; i < s.length; i++) {
            r.setStart(text, i);
            r.setEnd(text, i + 1);
            const y = Math.round(r.getBoundingClientRect().top);
            if (top !== -1 && y !== top) { out.push(line.trim()); line = ''; }
            top = y;
            line += s[i];
          }
          out.push(line.trim());
          return out;
        });
        expect(lines.join(' ')).toBe(LONG);
      }
      await noSideScroll(page);
      await capture(page, 'agent');

      await page.goto(`${env.base}/projects/clipstay`);
      // Wait for the project's own name, not the "Project" placeholder, so the side-scroll check measures the loaded page.
      await expect(page.getByRole('heading', { level: 1, name: 'Clipstay', exact: true })).toBeVisible();
      await tappable(page.locator('a.back'));
      await noSideScroll(page);

      // The Map was folded into Team (/map redirects there): its platforms are Team's agent lists and its tree is
      // the Roles list, so their rows are the targets to check.
      await page.goto(`${env.base}/team`);
      const agentRows = page.getByRole('list', { name: 'Agents on Example platform', exact: true }).getByRole('link');
      await expect(agentRows.filter({ hasText: LONG })).toBeVisible();
      await tappable(agentRows);
      const roleRows = page.getByRole('list', { name: 'Roles', exact: true }).getByRole('link');
      await expect(roleRows.filter({ hasText: 'Builder' })).toBeVisible();
      await tappable(roleRows);
      await noSideScroll(page);
      await capture(page, 'team');
    });

    await test.step('#376: role and document pages have one h1', async () => {
      for (const [path, title] of [['/roles/builder', 'Builder'], [`/documents/${doc.id}`, 'Launch guide']]) {
        await page.goto(env.base + path);
        // Wait for the loaded page's own title: the "Role" or "Document" placeholder is a single h1 too.
        await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
      }
      await expect(page.getByRole('heading', { level: 2, name: 'Guide heading' })).toBeVisible();
      await expect(page.getByRole('heading', { level: 3, name: 'Part two' })).toBeVisible();
    });

    await test.step('#396: the log rail runs from node to node within a day', async () => {
      await page.goto(`${env.base}/activity`);
      const rows = page.locator('.log > li.log-event');
      await expect(rows.nth(2)).toBeVisible();
      const n = await rows.count();
      for (let i = 0; i < n - 1; i++) {
        const row = rows.nth(i);
        const line = await row.locator('.log-rail').evaluate((el) => {
          const after = getComputedStyle(el, '::after');
          const r = el.getBoundingClientRect();
          return { top: r.top + parseFloat(after.top), bottom: r.bottom - parseFloat(after.bottom), content: after.content };
        });
        expect(line.content).not.toBe('none');
        // The line meets the next event's node: no gap between the end of the line and the top of that node.
        const next = (await rows.nth(i + 1).locator('.log-node').boundingBox())!;
        expect(line.bottom).toBeGreaterThanOrEqual(next.y - 0.5);
        expect(line.bottom).toBeLessThanOrEqual(next.y + next.height + 0.5);
      }
      // No line below the last event.
      expect(await rows.nth(n - 1).locator('.log-rail').evaluate((el) => getComputedStyle(el, '::after').content)).toBe('none');
      await noSideScroll(page);
      await capture(page, 'activity');
    });
  } finally {
    await env.close();
  }
});
