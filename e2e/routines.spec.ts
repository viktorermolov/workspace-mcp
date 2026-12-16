import { expect, test, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('owner routines: list, filters, details, create/edit, pause/resume, comments and archive', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator' } });
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base + '/routines');
    await expect(page.getByText('No routines yet.')).toBeVisible();

    const failList = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { message: 'Temporary fixture error' } });
    await page.route(/\/api\/owner\/routines(\?.*)?$/, failList);
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('Temporary fixture error');
    await page.unroute(/\/api\/owner\/routines(\?.*)?$/, failList);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('No routines yet.')).toBeVisible();

    await page.getByRole('link', { name: 'New routine' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Check synthetic queue');
    await page.getByRole('region', { name: 'New routine' }).getByRole('combobox', { name: 'Role', exact: true }).selectOption('operator');
    await page.getByLabel('Schedule', { exact: true }).fill('Weekdays at 8 am');
    await page.getByLabel('Timezone', { exact: true }).fill('America/Los_Angeles');
    await page.getByRole('button', { name: 'Create routine' }).click();
    await expect(page.getByRole('heading', { name: 'Check synthetic queue' })).toBeVisible();
    await expect(page).toHaveURL(/\/routines\/rtn_/);

    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    const get = () => owner.json<{ id: string; name: string; rev: number; status: string; archived: boolean }>(`/api/owner/routines/${id}`);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('Synthetic queue check');
    await page.getByRole('button', { name: 'Save routine' }).click();
    await expect(page.getByRole('heading', { name: 'Synthetic queue check' })).toBeVisible();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect.poll(async () => (await get()).status).toBe('paused');
    if (info.project.name === 'desktop') await expect(page.getByRole('button', { name: 'Paused', exact: true })).toHaveAccessibleDescription('1 item');
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect.poll(async () => (await get()).status).toBe('enabled');

    const r = await get();
    const externalId = 'ext-' + 'sample'.repeat(24);
    await owner.json('/api/owner/routines', { json: {
      id, rev: r.rev, last_run_at: '2026-11-29T05:00:00.000Z', last_run_result: 'No queued synthetic work.', external_id: externalId,
    } });
    await page.reload();
    await expect(page.locator('.routine-fields .routine-result')).toHaveText('No queued synthetic work.');
    await expect(page.getByRole('heading', { name: 'Last runs' })).toBeVisible();
    await expect(page.getByText('External ID', { exact: true })).toBeVisible();
    await expect(page.getByText(externalId, { exact: true })).toBeVisible();
    // The prompt (#540): empty at first, then shown with its version and a link to the history, in the owner's page.
    await expect(page.getByRole('heading', { name: 'Prompt', exact: true })).toBeVisible();
    await expect(page.getByText('No prompt yet.')).toBeVisible();
    const afterRun = await get();
    const prompt = 'Check the synthetic queue.\n' + 'Report anything stuck.\n'.repeat(80);
    await owner.json('/api/owner/routines', { json: { id, rev: afterRun.rev, prompt } });
    await page.reload();
    await expect(page.getByLabel('Routine prompt')).toContainText('Check the synthetic queue.');
    await expect(page.getByText(/^Version 1 ·/)).toBeVisible();
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('link', { name: 'Version history' }).click();
    await expect(page.getByRole('heading', { name: 'History: Synthetic queue check' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Versions', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Prompt', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByLabel(/Comment on/).fill('Synthetic owner comment');
    await page.getByRole('button', { name: 'Send comment' }).click();
    await expect(page.getByText('Synthetic owner comment')).toBeVisible();
    // Routine cards are hidden on the role page since decision 0014; the routine and its comment stay on its own page.
    await page.goto(server.base + '/roles/operator');
    await expect(page.getByRole('heading', { name: /^Instruction/ })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Synthetic queue check' })).toHaveCount(0);
    await expect(page.getByText('Synthetic owner comment')).toHaveCount(0);
    await page.goto(server.base + `/routines/${id}`);
    await expect(page.getByText('Synthetic owner comment')).toBeVisible();

    await owner.json('/api/owner/routines', { json: { name: 'Pause synthetic sync', role: 'writer', schedule: 'Weekends', status: 'paused' } });
    await page.goto(server.base + '/routines');
    // One chip row replaces the KPI tiles and the status switch (spec 3.10, #449): All 2, Failing 0, Paused 1, Archived.
    const chips = page.getByRole('group', { name: 'Routine filter' });
    await expect(chips.getByRole('button')).toHaveText(['All2', 'Failing0', 'Paused1', 'Archived']);
    await expect(page.getByRole('navigation', { name: 'Routine totals' })).toHaveCount(0);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      const ratios = await chips.locator('[aria-pressed=true]').evaluateAll((tiles) => tiles.map((tile) => {
        const style = getComputedStyle(tile);
        const luminance = (color: string) => color.match(/\d+/g)!.slice(0, 3)
          .map((x) => Number(x) / 255)
          .map((x) => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
          .reduce((total, x, i) => total + x * [.2126, .7152, .0722][i]!, 0);
        const a = luminance(style.color), b = luminance(style.backgroundColor);
        return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      }));
      expect(ratios).toHaveLength(1);
      for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
    await expect(page.getByRole('button', { name: 'Paused', exact: true })).toHaveAccessibleDescription('1 item');
    await chips.getByRole('button', { name: 'Paused', exact: true }).click();
    await expect(page).toHaveURL(/\/routines\?status=paused$/);
    await expect(page.getByRole('button', { name: 'Paused', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('link', { name: /Pause synthetic sync/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Synthetic queue check/ })).toHaveCount(0);
    await chips.getByRole('button', { name: 'Failing', exact: true }).click();
    await expect(page.getByText('No routines match these filters.')).toBeVisible();
    if (!phone) await expect(page.getByRole('combobox', { name: 'Agent' })).toHaveValue('');
    await chips.getByRole('button', { name: 'All', exact: true }).click();
    await expect(page.getByRole('link', { name: /Synthetic queue check/ })).toBeVisible();

    if (phone) {
      const row = page.getByRole('link', { name: /Synthetic queue check/ });
      await expect(row).toContainText('No agent');
      await expect(row).toContainText('Weekdays at 8 am, America/Los_Angeles');
      await expect(row).toContainText('Last run');
      await expect(row).toContainText('No queued synthetic work.');
      expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    if (process.env.WORKSPACE_ROUTINE_SCREENSHOTS === '1') {
      await page.screenshot({ path: info.outputPath('routines-list.png'), fullPage: true });
    }
    await page.getByRole('link', { name: /Synthetic queue check/ }).click();
    await expect(page.getByRole('heading', { name: 'Synthetic queue check' })).toBeVisible();
    if (process.env.WORKSPACE_ROUTINE_SCREENSHOTS === '1') {
      await page.screenshot({ path: info.outputPath('routine-detail.png'), fullPage: true });
    }
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(page).toHaveURL(/\/routines$/);
    await expect.poll(async () => (await get()).archived).toBe(true);
    await expect(page.getByRole('link', { name: /Synthetic queue check/ })).toHaveCount(0);
    const archivedFilter = chips.getByRole('button', { name: 'Archived', exact: true });
    expect((await archivedFilter.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await archivedFilter.click();
    await expect(page).toHaveURL(/\/routines\?archived=1$/);
    await expect(archivedFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('region', { name: 'Routine list' }).locator('.routine-status').filter({ hasText: 'Archived' }).filter({ visible: true })).toHaveCount(1);
    await page.getByRole('link', { name: /Synthetic queue check/ }).click();
    await expect(page).toHaveURL(new RegExp('/routines/' + id + '\\?archived=1$'));
    await expect(page.getByRole('region', { name: 'Synthetic queue check' }).getByText('Archived', { exact: true })).toBeVisible();
    await expect(page.getByText(externalId, { exact: true })).toBeVisible();
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/routines/' + id + '$'));
    await expect.poll(async () => (await get()).archived).toBe(false);
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
    await page.goto(server.base + '/routines?archived=1');
    await expect(page.getByText('No archived routines.')).toBeVisible();
    await page.goto(server.base + '/routines/rtn_missing');
    await expect(page.getByText('Routine not found.')).toBeVisible();
  } finally {
    await server.close();
  }
});
