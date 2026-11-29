import path from 'node:path';
import { expect, test } from '@playwright/test';
import { saveRole, setArchived } from '../src/domain/entities.ts';
import { saveTask } from '../src/domain/tasks.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('open-task count on dimmed Map cards meets AA in dark mode', async ({ context, page }) => {
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    const me = await browser.json<{ member_id: string }>('/api/owner/me');
    const actor = { kind: 'owner' as const, memberId: me.member_id };
    const archived = saveRole(env.svc.db, actor, { slug: 'contrast-former', name: 'Former lead' });
    saveRole(env.svc.db, actor, { slug: 'contrast-regular', name: 'Active reviewer', parent: archived.id });
    saveRole(env.svc.db, actor, { slug: 'contrast-idle', name: '[TEST] Idle role' });
    const busy = saveRole(env.svc.db, actor, { slug: 'contrast-busy', name: '[TEST] Busy role' });
    saveTask(env.svc.db, actor, { title: 'Example', role: busy.id });
    setArchived(env.svc.db, actor, 'role', archived.id, true);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    for (const [theme, colorScheme] of [['dark', 'light'], ['auto', 'dark']] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto(`${env.base}/map`);
      await page.evaluate((theme) => localStorage.setItem('theme', theme), theme);
      await page.reload();
      for (const slug of ['contrast-former', 'contrast-idle', 'contrast-busy']) {
        const badge = page.locator(`.graph-card[data-slug="${slug}"] .graph-count`);
        await expect(badge).toBeVisible();
        const ratio = await badge.evaluate((el) => {
          const rgb = (s: string) => s.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(Number);
          const luminance = (color: number[]) => color.map((channel) => channel / 255)
            .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
          const opacity = Number(getComputedStyle(el.closest('.graph-card')!).opacity);
          const backdrop = rgb(getComputedStyle(document.body).backgroundColor);
          const composite = (color: string) => rgb(color).map((v, i) => v * opacity + backdrop[i]! * (1 - opacity));
          const style = getComputedStyle(el);
          const text = luminance(composite(style.color));
          const background = luminance(composite(style.backgroundColor));
          return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
        });
        expect(ratio, `${theme} dark composited count contrast for ${slug}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  } finally {
    await env.close();
  }
});
