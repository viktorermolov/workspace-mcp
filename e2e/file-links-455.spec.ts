import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

// Example data only: made-up Drive file ids.
const BRIEF = { title: 'Launch brief.pdf', url: 'https://drive.google.com/file/d/1ExampleBriefFileId/view' };
const SHEET = { title: 'Pricing sheet', url: 'https://docs.google.com/spreadsheets/d/1ExampleSheetId/edit' };
const DECK = { title: 'Kickoff deck', url: 'https://docs.google.com/presentation/d/1ExampleDeckId/edit' };

test('Google Drive file links on a task, a comment and a document (#455)', async ({ page, context }, info) => {
  const desktop = info.project.name === 'desktop';
  await page.setViewportSize(desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    const { client } = await connectAgent(server, owner, 'Example platform');
    let taskId: string;
    let docId: string;
    try {
      await call(client, 'save_role', { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' });
      const task = await call<{ id: string }>(client, 'save_task', {
        title: 'Review the launch brief',
        description: 'Check the brief and the prices before the launch.',
        role: 'writer',
        claimed_role: 'writer',
        files: [BRIEF, SHEET],
      });
      taskId = task.id;
      await call(client, 'comment_task', { id: taskId, body: 'Updated deck attached.', files: [DECK], claimed_role: 'writer' });
      docId = (await call<{ id: string }>(client, 'save_document', { title: 'Launch notes', kind: 'note', body: 'The deck has the final timeline.', files: [DECK] })).id;
    } finally {
      await client.close();
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(`${server.base}/tasks/${taskId}`);
    await expect(page.getByRole('heading', { name: 'Review the launch brief', exact: true })).toBeVisible();
    const brief = page.getByRole('link', { name: BRIEF.title });
    await expect(brief).toHaveAttribute('href', BRIEF.url);
    await expect(brief).toHaveAttribute('target', '_blank');
    await expect(brief).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(page.getByRole('link', { name: SHEET.title })).toHaveAttribute('href', SHEET.url);
    await expect(page.getByRole('link', { name: DECK.title })).toHaveAttribute('href', DECK.url);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The old reader address now redirects to the document page (#443); both show the links.
    for (const url of [`/documents/${docId}`, `/read/document/${docId}`]) {
      await page.goto(`${server.base}${url}`);
      const deck = page.getByRole('link', { name: DECK.title });
      await expect(deck).toHaveAttribute('href', DECK.url);
      await expect(deck).toHaveAttribute('target', '_blank');
      await expect(deck).toHaveAttribute('rel', 'noopener noreferrer');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it.
    const shots = process.env.SCREENSHOT_DIR;
    if (shots) {
      mkdirSync(shots, { recursive: true });
      // One capture per affected control, scrolled into view: the task's Files card, a comment's links and
      // the document page (the separate reader is gone, #443).
      const captures = [
        ['task-files', `/tasks/${taskId}`, BRIEF.title],
        ['task-comment', `/tasks/${taskId}`, DECK.title],
        ['document', `/documents/${docId}`, DECK.title],
      ] as const;
      for (const [name, url, link] of captures) {
        await page.goto(`${server.base}${url}`);
        await page.getByRole('link', { name: link }).first().scrollIntoViewIfNeeded();
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
          await page.screenshot({ path: join(shots, `455-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
        }
      }
    }
  } finally {
    await server.close();
  }
});
