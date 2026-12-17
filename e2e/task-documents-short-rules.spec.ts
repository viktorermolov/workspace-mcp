import { expect, test, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';
import { get } from '../src/db/db.ts';
import { setArchived } from '../src/domain/entities.ts';

type Doc = { id: string; title: string; attached: boolean };

test('a task carries attached documents; the Working rules page sets the short version (0014)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/rules', { json: { text: 'Full working rules for every agent.' } });
    const guide = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Style guide', body: 'Use plain words.' } });
    const checklist = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Release checklist', body: 'Run the tests.' } });
    const brand = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Brand notes', body: 'Blue, not purple.' } });
    const first = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the new help text' } });
    const second = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Take new screenshots' } });
    const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Update the help page', documents: [guide.id], depends_on: [first.id, second.id] } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const main = page.locator('main');
    const noSideScroll = async () => {
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    };

    await test.step('the task page lists its documents with links', async () => {
      await page.goto(env.base + '/tasks/' + task.id);
      const section = main.getByRole('region', { name: /Documents/ });
      await expect(section.getByRole('link')).toHaveText(['Style guide']);
      await expect(section.getByRole('link', { name: 'Style guide' })).toHaveAttribute('href', '/documents/' + guide.id);
      await noSideScroll();
    });

    await test.step('Edit attaches another document', async () => {
      await main.getByRole('button', { name: 'Edit', exact: true }).first().click();
      const picker = main.getByRole('listbox', { name: 'Documents' });
      await expect(picker).toBeVisible();
      await picker.selectOption([guide.id, checklist.id]);
      await main.getByRole('button', { name: 'Save', exact: true }).click();
      // The picker lists documents by title, and the task keeps that order.
      const section = main.getByRole('region', { name: /Documents/ });
      await expect(section.getByRole('link')).toHaveText(['Release checklist', 'Style guide']);
      const saved = await owner.json<{ documents: Doc[] }>('/api/owner/entity/task/' + task.id);
      expect(saved.documents.map((d) => [d.title, d.attached])).toEqual([['Release checklist', true], ['Style guide', true]]);
    });

    await test.step('Edit shows what is attached, and adding one document keeps the others', async () => {
      await main.getByRole('button', { name: 'Edit', exact: true }).first().click();
      const picker = main.getByRole('listbox', { name: 'Documents' });
      await expect(picker.getByRole('option', { name: 'Brand notes' })).toBeVisible();
      const selected = (name: string) => main.getByRole('listbox', { name }).evaluate((el) => [...(el as HTMLSelectElement).selectedOptions].map((o) => o.textContent).sort());
      await expect.poll(() => selected('Documents')).toEqual(['Release checklist', 'Style guide']);
      // Two dependencies stay selected too (a multiple select must not be given one value).
      await expect.poll(() => selected('Depends on')).toEqual(['Take new screenshots', 'Write the new help text']);
      await picker.getByRole('option', { name: 'Brand notes' }).click({ modifiers: ['ControlOrMeta'] });
      await main.getByRole('button', { name: 'Save', exact: true }).click();
      const section = main.getByRole('region', { name: /Documents/ });
      await expect(section.getByRole('link')).toHaveText(['Brand notes', 'Release checklist', 'Style guide']);
      const saved = await owner.json<{ documents: Doc[]; depends_on: { id: string }[] }>('/api/owner/entity/task/' + task.id);
      expect(saved.documents.map((d) => d.id).sort()).toEqual([brand.id, checklist.id, guide.id].sort());
      expect(saved.depends_on.map((d) => d.id).sort()).toEqual([first.id, second.id].sort());
    });

    await test.step('the Working rules page writes the short version and links to it', async () => {
      await page.goto(env.base + '/rules');
      const short = main.getByRole('region', { name: 'Short version', exact: true });
      await expect(short).toContainText("A task's instructions carry the short version when one is set");
      await short.getByRole('button', { name: 'Write a short version' }).click();
      await short.getByRole('textbox', { name: 'Short working rules' }).fill('Small changes. Tests first.');
      await short.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Short working rules', level: 1 })).toBeVisible();
      await expect(main).toContainText('Small changes. Tests first.');
      await expect(main).toContainText("Agents receive this version in a task's instructions");
      await noSideScroll();
      const url = page.url();
      await page.goto(env.base + '/rules');
      await expect(short.getByRole('link', { name: 'Open the short version' })).toHaveAttribute('href', new URL(url).pathname);
      await expect(short.getByRole('button', { name: 'Write a short version' })).toHaveCount(0);
    });

    await test.step('an archived short version is named as archived and restored on its page', async () => {
      // Archiving a rules set is an MCP action (the orchestrator's); archive it the same way the server does.
      const set = get<{ id: string; member_id: string }>(env.svc.db, "SELECT id, member_id FROM rules WHERE slug = 'short'")!;
      setArchived(env.svc.db, { kind: 'owner', memberId: set.member_id }, 'rules', set.id, true);
      await page.goto(env.base + '/rules');
      const short = main.getByRole('region', { name: 'Short version', exact: true });
      await expect(short).toContainText('The short version is archived');
      await expect(short.getByRole('button', { name: 'Write a short version' })).toHaveCount(0);
      await short.getByRole('link', { name: 'Open the short version' }).click();
      await expect(main).toContainText('archived');
      await expect(main).toContainText("a task's instructions carry the full working rules");
      await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
      await expect(main).not.toContainText("a task's instructions carry the full working rules");
      await noSideScroll();
      const back = await owner.json<{ short: { archived: boolean } }>('/api/owner/entity/rules');
      expect(back.short.archived).toBe(false);
    });
  } finally {
    await env.close();
  }
});
