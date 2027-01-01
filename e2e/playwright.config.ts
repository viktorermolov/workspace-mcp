import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// The phone project runs only the specs where the phone layout is part of what they check: tap targets,
// the tab bar, the Filters sheet, overflow, folded details, phone-only rows. Every other spec runs on the
// desktop project only. A new spec runs on desktop only until its name is added here.
const PHONE_SPECS = [
  'approvals', 'board-0014', 'command-center-026', 'dashboard-polish', 'documents-443', 'home-448', 'home-leftovers-509', 'home-refresh-557', 'inbox-370',
  'log-timeline', 'mcp-events-544', 'mobile-layout-320', 'navigation-365', 'overview', 'personal-442', 'platform-archived-agents-572', 'project-version-555', 'projects-355-441',
  'requests-444', 'activity-routines-hidden', 'task-documents-short-rules', 'task-fields-294', 'task-views', 'tasks-368',
  'team-478', 'owner-notifications', 'ux-check-440', 'visual-tokens-447', 'workspace', 'workspace-search',
];
for (const name of PHONE_SPECS) {
  if (!existsSync(join(import.meta.dirname, `${name}.spec.ts`))) throw new Error(`PHONE_SPECS names a spec that does not exist: ${name}`);
}

// Browser tests run the real service (built interface included) against a throwaway data directory.
// The server is started by e2e/server.ts so the tests can read the one-time setup code from its output.
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]] : 'list',
  outputDir: '../test-results',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'phone', testMatch: PHONE_SPECS.map((name) => new RegExp(`[\\\\/]${name}\\.spec\\.ts$`)), use: { ...devices['Pixel 7'], browserName: 'chromium' } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
  ],
});
