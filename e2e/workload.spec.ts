import path from 'node:path';
import { expect, test, pageLoaded } from './loaded.ts';
import { tx, run } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('roles and agents show open-task counts without workload percent or capacity (0014)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const role = await create('roles', { name: 'Development', slug: 'development', instruction: 'Build and verify changes.' });
    await create('roles', { name: 'Research', slug: 'research' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platform = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [role.id], confirm: true });
      const ada = await create('agents', { name: 'Ada', platform, roles: [role.id] });
      const bea = await create('agents', { name: 'Bea', platform, roles: [role.id] });
      await create('tasks', { title: 'Prepare the next build', role: role.id, for_agent: ada.slug });
      await create('tasks', { title: 'Review the release notes', role: role.id, for_agent: '*' });
      const taken = await create('tasks', { title: 'Check the build pipeline', role: role.id, for_agent: '*' });
      await call(client, 'claim_task', { id: taken.id, agent: bea.slug, claimed_role: role.slug });

      // The old roles address opens Team's Roles section (#478); a role row counts open tasks. Decision 0014 hides
      // workload: no percent, no capacity, no "slots", and no role names on agents.
      await page.goto(`${env.base}/roles`);
      await expect(page).toHaveURL(/\/team#roles$/);
      const roleList = page.getByRole('list', { name: 'Roles', exact: true });
      const row = roleList.getByRole('link', { name: /^Development/ });
      await expect(row).toContainText('3 open tasks');
      await expect(row).not.toContainText('Ada');
      await expect(roleList.getByRole('link', { name: /^Research/ })).toContainText('0 open tasks');
      await page.screenshot({ path: info.outputPath('roles-workload.png') });
      await row.click();
      await expect(page.getByRole('heading', { name: 'Development', exact: true })).toBeVisible();
      await expect(page.locator('.workload-detail')).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'All tasks of this role' })).toBeVisible();
      await page.screenshot({ path: info.outputPath('role-workload.png') });

      await page.goto(`${env.base}/settings/platforms`);
      await expect(page.locator('.connection-roles.agents').getByRole('link', { name: 'Ada', exact: true })).toBeVisible();
      await expect(page.locator('main')).not.toContainText(/% load|Capacity|slots/);
      await page.locator('.connection-roles.agents').getByRole('link', { name: 'Bea', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Bea', exact: true })).toBeVisible();
      await expect(page.locator('.workload-detail')).toHaveCount(0);
      await expect(page.locator('main')).not.toContainText(/% load|Partially busy|slots/);
      // Under the agent's Open tasks; the same task also links from Recent changes below.
      await expect(page.locator('.agent-view .cw-agent').getByRole('link', { name: /Check the build pipeline/ })).toBeVisible();
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath('agent-workload.png') });

      await test.step('Team, opened by its address, shows agents by platform and roles with their open-task counts', async () => {
        await page.goto(env.base);
        // Team left the navigation with decision 0014.
        await expect(page.locator(phone ? '.tabbar' : '.sidebar').getByRole('link', { name: 'Team', exact: true })).toBeVisible();
        await page.goto(`${env.base}/team`);
        await expect(page.getByRole('heading', { name: 'Team', level: 1 })).toBeVisible();
        await expect(page.locator('#agents .ui-section-count')).toHaveText('2');
        const agents = page.getByRole('list', { name: 'Agents on Example platform', exact: true });
        const adaRow = agents.getByRole('link', { name: /^Ada/ });
        await expect(adaRow).toContainText('No in-progress tasks');
        await expect(adaRow).not.toContainText('Development');
        await expect(adaRow).not.toContainText('slots');
        const beaRow = agents.getByRole('link', { name: /^Bea/ });
        await expect(beaRow).toContainText('In progress: Check the build pipeline');
        await expect(beaRow).not.toContainText('slots');
        await expect(page.locator('.team-platform').filter({ has: agents })).toContainText('Connected');
        expect((await adaRow.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        for (const theme of ['light', 'dark', 'system']) {
          await page.emulateMedia({ colorScheme: theme === 'light' ? 'light' : 'dark' });
          await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
          // The platform's Connected pill; agent rows carry no role chip since 0014.
          await expect(adaRow.locator('.team-chip')).toHaveCount(0);
          const contrasts = await page.locator('.team-platform-head .badge-ok').evaluateAll((nodes) => nodes.map((node) => {
            const style = getComputedStyle(node);
            const luminance = (value: string) => value.match(/\d+/g)!.slice(0, 3)
              .map((n) => Number(n) / 255)
              .map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
              .reduce((sum, n, k) => sum + n * [0.2126, 0.7152, 0.0722][k]!, 0);
            const values = [luminance(style.color), luminance(style.backgroundColor)];
            return (Math.max(...values) + .05) / (Math.min(...values) + .05);
          }));
          expect(contrasts).toHaveLength(1);
          for (const contrast of contrasts) expect(contrast).toBeGreaterThanOrEqual(4.5);
        }
        await pageLoaded(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await adaRow.click();
        await expect(page.getByRole('heading', { name: 'Ada', exact: true })).toBeVisible();
        await page.goBack();
        const roles = page.getByRole('region', { name: 'Roles' });
        await expect(roles.locator('.ui-section-count')).toHaveText('2');
        await expect(roles.getByRole('link', { name: 'New role', exact: true })).toHaveAttribute('href', '/roles/new');
        await expect(row).toContainText('3 open tasks');
        await row.click();
        await expect(page.getByRole('heading', { name: 'Development', exact: true })).toBeVisible();
        await page.goto(`${env.base}/roles`);
        await expect(page).toHaveURL(/\/team#roles$/);
        await expect(row).toBeVisible();
      });

      await test.step('agent and project previews count the full set and link to its remaining pages', async () => {
        const project = await create('projects', { name: 'Preview project', slug: 'preview-project', owner_role: role.id });
        const { member_id: memberId } = await browser.json<{ member_id: string }>('/api/owner/me');
        for (let i = 0; i < 52; i++) {
          await create('tasks', { title: `Assigned fixture ${i}`, role: role.id, for_agent: ada.slug, project: project.id });
          await create('documents', { title: `Document fixture ${i}`, body: 'Synthetic documentation.', attach_to: { type: 'project', id: project.id } });
        }
        tx(env.svc.db, () => {
          for (let i = 0; i < 52; i++) {
            run(env.svc.db, `INSERT INTO task (id, member_id, title, status, claimed_agent, created_by_kind, created_at, updated_at)
              VALUES (?, ?, ?, 'in_progress', ?, 'owner', ?, ?)`, `task_claim_${i}`, memberId, `Claimed fixture ${i}`, ada.slug, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            recordEvent(env.svc.db, { kind: 'agent', memberId, agent: ada.slug, role: role.slug }, 'project', project.id, 'fixture.activity', `Activity fixture ${i}`);
          }
        });
        await page.goto(`${env.base}/projects/${project.slug}`);
        const openTasks = page.locator('.project-tasks');
        await expect(openTasks.getByRole('heading', { name: 'Open tasks', exact: true })).toBeVisible();
        await expect(openTasks.locator('.ui-section-head .ui-section-count')).toHaveText('52');
        await expect(openTasks.getByRole('link', { name: /Assigned fixture/ })).toHaveCount(10);
        await expect(page.getByText('Showing 10 of 52 open tasks.')).toBeVisible();
        const documents = page.locator('.project-documents');
        await expect(documents.locator('.ui-section-head .ui-section-count')).toHaveText('52');
        await expect(documents.getByRole('link', { name: /Document fixture/ })).toHaveCount(10);
        await expect(page.locator('.project-facts').getByRole('link', { name: 'Development' })).toHaveAttribute('href', '/roles/development');
        await expect(page.getByRole('link', { name: 'All tasks in Preview project' })).toHaveAttribute('href', '/tasks?project=preview-project');
        await page.getByRole('link', { name: 'All documents' }).click();
        await expect(page.getByRole('heading', { name: 'Project documents · Preview project' })).toBeVisible();
        await expect(page.getByRole('link', { name: /Document fixture/ })).toHaveCount(50);
        await page.getByRole('link', { name: 'Next page' }).click();
        await expect(page.getByRole('link', { name: /Document fixture/ })).toHaveCount(2);
        await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0);
        await page.getByRole('link', { name: 'Previous page' }).click();
        await expect(page.getByRole('link', { name: /Document fixture/ })).toHaveCount(50);
        await page.getByRole('link', { name: 'Back to Preview project', exact: true }).click();
        await expect(page).toHaveURL(new RegExp(`/projects/${project.slug}$`));
        await page.getByRole('link', { name: 'All tasks in Preview project' }).click();
        await expect(page.getByRole('link', { name: /Assigned fixture/ })).toHaveCount(52);

        await page.goto(`${env.base}/agents/${ada.slug}`);
        // Open tasks lists each task once; the addressed and taken lists are links with their counts (#522).
        await expect(page.getByRole('link', { name: 'All addressed tasks (53)' })).toBeVisible();
        await expect(page.getByRole('link', { name: 'All other taken tasks (52)' })).toBeVisible();
        await expect(page.getByRole('heading', { name: /Recent tasks addressed|Other recent tasks/ })).toHaveCount(0);
        await expect(page.getByText('32 more changes')).toBeVisible();
        for (const [from, list, remaining] of [
          ['All addressed tasks', /Assigned fixture|Prepare the next build/, 3],
          ['All other taken tasks', /Claimed fixture/, 2],
          ['All agent activity', /Activity fixture/, 2],
        ] as const) {
          await page.getByRole('link', { name: from }).click();
          await expect(page.getByRole('link', { name: list })).toHaveCount(50);
          await page.getByRole('link', { name: 'Next page' }).click();
          await expect(page.getByRole('link', { name: list })).toHaveCount(remaining);
          await pageLoaded(page);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          await page.getByRole('link', { name: 'Back to Ada', exact: true }).click();
          await expect(page.getByRole('heading', { name: 'Ada', exact: true })).toBeVisible();
        }
      });

      await test.step('archive through MCP, verify four screens, and restore with the owner', async () => {
        const old = await create('roles', { name: 'Old role', slug: 'old-role' });
        await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [role.id, old.id], confirm: true });
        const target = await create('agents', { name: 'Zed', platform, roles: [role.id, old.id] });
        // Decision 0014: archiving an agent over MCP needs the orchestrator mark, which only the owner sets.
        await create(`agents/${ada.slug}/orchestrator`, { orchestrator: true });
        await create('archive', { type: 'role', id: old.id });
        await call(client, 'archive_agent', { id: target.id, agent: ada.slug, claimed_role: role.slug });

        await page.goto(`${env.base}/settings/platforms`);
        // Archived agents are collapsed under the active ones on Platforms (#572).
        await page.getByRole('button', { name: /Archived agents \(1\)/ }).click();
        const zed = page.locator('.version-row').filter({ has: page.getByRole('link', { name: 'Zed', exact: true }) });
        await expect(zed.getByText('Archived', { exact: true })).toBeVisible();
        // Roles an agent may take are not shown since decision 0014, in effect or not.
        await expect(zed).not.toContainText('Development: not in effect');
        await expect(zed).not.toContainText('Old role (archived)');
        await zed.getByRole('link', { name: 'Zed', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Zed', exact: true })).toBeVisible();
        await expect(page.getByText('Archived', { exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Development: not in effect' })).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Old role (archived)' })).toHaveCount(0);

        // The role page no longer lists its agents (0014).
        await page.goto(`${env.base}/roles/development`);
        await expect(page.getByText(/^Agents:/)).toHaveCount(0);
        await page.goto(`${env.base}/team`);
        const agents = page.getByRole('list', { name: 'Agents on Example platform', exact: true });
        await expect(agents.getByRole('link')).toHaveCount(2);
        await expect(agents.getByRole('link', { name: /^Zed/ })).toHaveCount(0);
        await page.getByRole('button', { name: /Archived agents \(1\)/ }).click();
        const archived = page.getByRole('list', { name: 'Archived agents', exact: true });
        await expect(archived.getByRole('link', { name: /Zed/ })).toBeVisible();

        const path = `/api/owner/agents/${target.id}/restore`;
        expect((await fetch(env.base + path, { method: 'POST', headers: { origin: env.base } })).status).toBe(401);
        await archived.getByRole('link', { name: /Zed/ }).click();
        await page.getByRole('button', { name: 'Restore agent' }).click();
        await expect(page.getByRole('button', { name: 'Restore agent' })).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Development', exact: true })).toHaveCount(0);
        await page.goto(`${env.base}/team`);
        await expect(agents.getByRole('link')).toHaveCount(3);
        await expect(agents.getByRole('link', { name: /^Zed/ })).toBeVisible();
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
