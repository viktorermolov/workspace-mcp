import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const DAY = 86_400_000;

/** Picks a Documents filter: in the row on a computer, in the "Filters" sheet on a phone. */
async function pick(page: Page, phone: boolean, apply: () => Promise<unknown>) {
  if (phone) {
    const toggle = page.locator('.ui-filter-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  }
  await apply();
  if (phone) await page.locator('.ui-filter-done').click();
}

test('Documents, document, rules and role pages with sync lines, and the Reading redirects (#443)', async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.\n\nKeep it short.' } });
    await owner.json('/api/owner/rules', { json: { text: 'Prefer plain English.\n\nAsk before deleting anything.', note: 'fixture' } });
    const { client } = await connectAgent(server, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const platform = connections[0]!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
    let handbook: string;
    let notes: string;
    try {
      handbook = (await call<{ id: string }>(client, 'save_document', {
        title: 'Writer handbook', kind: 'guide', body: 'Use plain words.\n\nOne idea per sentence.', attach_to: { type: 'role', id: 'writer' },
      })).id;
      const saved = await call<{ id: string; rev: number }>(client, 'save_document', { title: 'Launch notes', kind: 'note', body: 'The launch is on Friday.' });
      notes = saved.id;
      // Saving the same body again only confirms the copy: the sync moves, the version does not.
      const again = await call<{ version: number; unchanged?: boolean }>(client, 'save_document', { id: notes, rev: saved.rev, body: 'The launch is on Friday.' });
      expect(again.unchanged).toBe(true);
      expect(again.version).toBe(1);
    } finally {
      await client.close();
    }
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    await owner.json('/api/owner/documents', { json: { title: 'Atlas brief', kind: 'spec', body: 'Ship the export.', attach_to: { type: 'project', id: 'atlas' } } });
    // The handbook's copy was last confirmed three weeks ago.
    run(server.svc.db, 'UPDATE document SET synced_at = ? WHERE id = ?', new Date(Date.now() - 21 * DAY).toISOString(), handbook);
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const overflow = async () => {
      await pageLoaded(page);
      return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    };

    // Documents: every text agents work from, with what it is attached to. Sync lines are hidden since decision 0014.
    await page.goto(`${server.base}/documents`);
    await expect(page.getByRole('heading', { name: 'Documents', exact: true, level: 1 })).toBeVisible();
    await expect(page.locator('main .page-head-featured .page-subtitle')).toContainText('Working rules, role instructions and documents');
    await expect(page.locator('.page-actions').getByRole('button', { name: 'New document' })).toBeVisible();
    const list = page.getByRole('list', { name: 'Documents' });
    const row = (title: string | RegExp) => list.getByRole('link', { name: title });
    await expect(row(/Working rules/)).toHaveAttribute('href', '/rules');
    await expect(row(/Launch notes/).locator('.ui-list-row-chevron')).toHaveText('›');
    // With documents listed there is no empty text.
    await expect(page.locator('.empty')).toHaveCount(0);
    await expect(row(/Writer handbook/)).toContainText('Role: Writer');
    await expect(row(/Writer handbook/)).not.toContainText('synced');
    await expect(row(/Launch notes/)).toContainText('Workspace');
    await expect(row(/Launch notes/)).not.toContainText('Synced');
    await expect(row(/Atlas brief/)).toContainText('Project: Atlas');
    await expect(row(/Atlas brief/)).toContainText('Updated by you');
    await expect(row(/^Writer/).filter({ hasText: 'Role instruction' })).toHaveAttribute('href', '/roles/writer');
    expect((await row(/Launch notes/).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await overflow()).toBeLessThanOrEqual(1);
    if (phone) {
      // The tab bar sits at the viewport bottom, and the last row scrolls clear above it.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const tab = (await page.locator('.tabbar').boundingBox())!;
      expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
      const last = (await list.locator('.ui-list-row').last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(tab.y + 1);
      await page.evaluate(() => window.scrollTo(0, 0));
    }

    await pick(page, phone, () => page.getByRole('combobox', { name: 'Type', exact: true }).selectOption({ label: 'Role instructions' }));
    await expect(page).toHaveURL(/\/documents\?type=instructions$/);
    await expect(row(/Role instruction/)).toBeVisible();
    await expect(row(/Launch notes/)).toHaveCount(0);
    await pick(page, phone, () => page.getByRole('combobox', { name: 'Type', exact: true }).selectOption({ label: 'Working rules' }));
    await expect(page).toHaveURL(/\/documents\?type=rules$/);
    await expect(row(/Working rules/)).toBeVisible();
    await expect(row(/Launch notes/)).toHaveCount(0);
    await expect(row(/Role instruction/)).toHaveCount(0);
    await pick(page, phone, async () => {
      await page.getByRole('combobox', { name: 'Type', exact: true }).selectOption({ label: 'All' });
      await page.getByRole('combobox', { name: 'Project', exact: true }).selectOption({ label: 'Atlas' });
    });
    await expect(page).toHaveURL(/\/documents\?project=atlas$/);
    await expect(row(/Atlas brief/)).toBeVisible();
    await expect(row(/Launch notes/)).toHaveCount(0);
    await page.goto(`${server.base}/documents?type=rules&project=atlas`);
    await expect(page.locator('.empty')).toHaveText('Nothing matches these filters.');

    await owner.json('/api/owner/archive', { json: { type: 'document', id: notes } });
    await page.goto(`${server.base}/documents`);
    // Wait for the list to load before checking an absence, which the loading screen would pass too.
    await expect(row(/Working rules/)).toBeVisible();
    await expect(row(/Launch notes/)).toHaveCount(0);
    // Archived documents are not listed (0014): no Show archived, and the old address lists active ones only.
    await expect(page.getByLabel('Show archived')).toHaveCount(0);
    await page.goto(`${server.base}/documents?archived=1`);
    await expect(row(/Working rules/)).toBeVisible();
    await expect(row(/Launch notes/)).toHaveCount(0);
    await owner.json('/api/owner/archive', { json: { type: 'document', id: notes, restore: true } });

    // The document page renders the text and its version line, with no sync line (0014); Edit is the same page.
    await page.goto(`${server.base}/documents/${handbook}`);
    await expect(page.getByRole('heading', { name: 'Writer handbook', level: 1 })).toBeVisible();
    await expect(page.locator('.ui-version-line')).toContainText('Version 1 · updated by');
    await expect(page.locator('.ui-doc-sync')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('Not synced');
    await expect(page.locator('.md').getByText('One idea per sentence.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Version history' })).toHaveAttribute('href', `/history/document/${handbook}`);
    await page.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('button', { name: 'Archive document' })).toBeVisible();
    // The menu listens for Escape in an effect that runs after the next paint, the same effect that moves focus
    // to its first item: wait for that focus, or Escape can arrive first and leave the menu over the text.
    await expect(page.getByRole('button', { name: 'Archive document' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Archive document' })).toBeHidden();
    await page.locator('.md-commentable [data-lines]').filter({ hasText: 'Use plain words.' }).click();
    await page.getByRole('toolbar', { name: 'Paragraph' }).getByRole('button', { name: 'Comment' }).click();
    await expect(page.getByLabel('Your comment')).toBeFocused();
    await page.getByLabel('Your comment').fill('Add an example.');
    await page.getByRole('button', { name: 'Add comment' }).click();
    await expect(page.locator('.review-card .review-body').getByText('Add an example.')).toBeVisible();

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Editor' }).getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    // The editor takes the text's place; the kind and version lines stay.
    await expect(page.locator('.ui-version-line')).toContainText('Version 1 · updated by');
    await expect(page.locator('.ui-doc-sync')).toHaveCount(0);
    await expect(page.locator('main').getByText('guide · Role: Writer')).toBeVisible();
    await page.getByLabel(/^Text/).fill('Use plain words.\n\nOne idea per sentence.\n\nRead it aloud.');
    // Leaving with unsaved input asks first; dismissing keeps the editor.
    page.once('dialog', (d) => void d.dismiss());
    await page.getByRole('link', { name: /Back to/ }).first().click();
    await expect(page.getByLabel(/^Text/)).toBeVisible();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.ui-version-line')).toContainText('Version 2 · updated by you');
    await expect(page.locator('.ui-doc-sync')).toHaveCount(0);
    await page.goto(`${server.base}/documents/${handbook}?v=1`);
    await expect(page.getByText('You are viewing version 1.')).toBeVisible();
    await expect(page.locator('.md').first().getByText('Read it aloud.')).toHaveCount(0);

    await page.goto(`${server.base}/documents/${notes}`);
    await expect(page.locator('.md').first()).toBeVisible();
    await expect(page.locator('.ui-doc-sync')).toHaveCount(0);
    await page.getByRole('link', { name: 'Back to Documents', exact: true }).first().click();
    await expect(page).toHaveURL(`${server.base}/documents`);

    // The role page: its documentation in one place.
    await page.goto(`${server.base}/roles/writer`);
    await expect(page.getByRole('heading', { name: 'Writer', exact: true, level: 1 })).toBeVisible();
    await expect(page.locator('.role-facts')).toContainText('@writer');
    // Who takes a role is not shown since decision 0014.
    await expect(page.locator('.role-taken')).toHaveCount(0);
    const instruction = page.locator('.role-instruction');
    await expect(instruction.locator('.ui-version-line')).toContainText('Version 1 · updated by');
    await expect(instruction.locator('.md').getByText('Keep it short.')).toBeVisible();
    const block = page.locator('.role-documents details').filter({ hasText: 'Writer handbook' });
    await expect(block.locator('summary')).toContainText('guide · version 2');
    await expect(block.locator('summary')).not.toContainText('synced');
    await block.locator('summary').click();
    await expect(block.getByText('Read it aloud.')).toBeVisible();
    await expect(block.getByRole('link', { name: 'Open', exact: true })).toHaveAttribute('href', `/documents/${handbook}`);
    expect(await overflow()).toBeLessThanOrEqual(1);

    // Team no longer marks a role whose documents went unsynced (0014).
    await page.goto(`${server.base}/team#roles`);
    const writerRole = page.getByRole('list', { name: 'Roles', exact: true }).getByRole('link', { name: /^Writer/ });
    await expect(writerRole).toContainText('document');
    await expect(writerRole).not.toContainText('not synced');

    // The agent page groups its documents, with no sync lines.
    await page.goto(`${server.base}/agents/ada`);
    const groups = page.locator('.agent-doc-groups');
    await expect(groups.locator('.agent-doc-group').filter({ hasText: 'Workspace' })).toBeVisible();
    await expect(groups).not.toContainText(/Not synced|Synced by/);

    // The rules page renders the rules. (Reading's old addresses are covered once, in test/workspace-nav.test.ts.)
    await page.goto(`${server.base}/documents/${handbook}?v=1`);
    await expect(page.getByText('You are viewing version 1.')).toBeVisible();
    await page.goto(`${server.base}/rules`);
    await expect(page.getByRole('heading', { name: 'Working rules', level: 1 })).toBeVisible();
    await expect(page.locator('.md').getByText('Ask before deleting anything.')).toBeVisible();
    await expect(page.locator('.ui-version-line')).toContainText('Version 1 · updated by you');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByLabel(/^Rules/)).toBeVisible();
    await expect(page.locator('.ui-version-line')).toContainText('Version 1 · updated by you');
    await page.getByRole('group', { name: 'Editor' }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
    // Reading is no longer a destination.
    await expect(page.getByRole('link', { name: 'Reading', exact: true })).toHaveCount(0);

    // Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it.
    const shots = process.env.SCREENSHOT_DIR;
    if (shots) {
      mkdirSync(shots, { recursive: true });
      const captures = [
        ['documents', '/documents', null],
        ['document', `/documents/${handbook}`, null],
        ['rules', '/rules', null],
        ['role', '/roles/writer', '.role-documents'],
        ['team-roles', '/team#roles', '#roles'],
        ['agent-documents', '/agents/ada', '.agent-doc-groups'],
      ] as const;
      const width = page.viewportSize()!.width;
      for (const [name, url, focus] of captures) {
        await page.goto(server.base + url);
        await expect(page.locator('main h1')).toBeVisible();
        // The top of the page, then the affected section when it starts below the fold.
        for (const part of focus ? ['top', 'section'] : ['top']) {
          if (part === 'section') await page.locator(focus!).first().scrollIntoViewIfNeeded();
          for (const theme of ['light', 'dark'] as const) {
            await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
            await page.screenshot({ path: join(shots, `443-${name}${part === 'section' ? '-section' : ''}-${width}-${theme}.png`), fullPage: false });
          }
        }
      }
    }
  } finally {
    await server.close();
  }
});

test('Documents says when there are no documents yet, and recovers from a load error (#443)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const spec = 'No documents yet. Agents add them as they work, or use New document.';
    const list = page.getByRole('list', { name: 'Documents' });

    // A new workspace lists only its working rules, which exist before anything is written: no documents yet.
    await page.goto(`${server.base}/documents`);
    await expect(list.getByRole('link', { name: /Working rules/ })).toBeVisible();
    await expect(page.locator('.empty')).toHaveText(spec);
    await page.goto(`${server.base}/documents?type=documents`);
    await expect(page.locator('.empty')).toHaveText(spec);
    await expect(list).toHaveCount(0);
    // Filters that hide everything say so instead.
    await page.goto(`${server.base}/documents?type=instructions`);
    await expect(page.locator('.empty')).toHaveText('Nothing matches these filters.');
    // The old hub's filter opens the same list under Type.
    await page.goto(`${server.base}/documents?filter=documents`);
    await expect(page).toHaveURL(`${server.base}/documents?type=documents`);
    await expect(page.locator('.empty')).toHaveText(spec);

    // A failed load says why and keeps the filters; "Try again" loads the list.
    const failing = (url: URL) => url.pathname === '/api/owner/documents';
    await page.route(failing, (route) => route.fulfill({ status: 503, json: { message: 'Temporary documents fixture error' } }));
    await page.goto(`${server.base}/documents`);
    await expect(page.getByRole('alert')).toContainText("Couldn't load documents. Temporary documents fixture error");
    // The filters stay: in the row on a computer, behind the "Filters" button on a phone.
    await expect(phone ? page.locator('.ui-filter-toggle') : page.getByRole('combobox', { name: 'Type', exact: true })).toBeVisible();
    await page.unroute(failing);
    await owner.json('/api/owner/documents', { json: { title: 'Launch guide', kind: 'guide', body: 'Ship it.' } });
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(list.getByRole('link', { name: /Launch guide/ })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.empty')).toHaveCount(0);
  } finally {
    await server.close();
  }
});
