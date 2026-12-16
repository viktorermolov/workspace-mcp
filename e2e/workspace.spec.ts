import { createHash, randomBytes } from 'node:crypto';
import { type BrowserContext, type CDPSession, expect, type Page, request, test, pageLoaded, watchApi } from './loaded.ts';
import { type RunningServer, startServer } from './server.ts';

// One owner, one browser profile with a virtual passkey authenticator, walking through the key flows in order.
test.describe.configure({ mode: 'serial' });

let server: RunningServer;
let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
let authenticatorId = '';
const cspErrors: string[] = [];

test.beforeAll(async ({ browser, contextOptions }, info) => {
  server = await startServer();
  context = await browser.newContext({ ...contextOptions, ...info.project.use, baseURL: server.base });
  page = await context.newPage();
  watchApi(page);
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) cspErrors.push(m.text());
  });
  cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const added = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  authenticatorId = added.authenticatorId;
});

test.afterAll(async () => {
  await context?.close();
  await server?.stop();
});

const isPhone = () => (page.viewportSize()?.width ?? 1000) < 900;

async function go(name: string) {
  const nav = page.locator(isPhone() ? 'nav.tabbar' : 'nav.sidebar');
  // The shell, navigation included, renders only after its /me request returns: wait for it before count(),
  // which reads the page once and would otherwise take a page still loading for one without this link.
  await expect(nav).toBeVisible();
  const direct = nav.getByRole('link', { name, exact: true });
  if (await direct.count()) return direct.click();
  await nav.getByRole('link', { name: 'More', exact: true }).click();
  return page.locator('main').getByRole('link', { name: new RegExp(`^${name}`) }).click();
}

/**
 * Team lists the roles; the Team map was folded into it (#478). Team left the navigation with decision 0014, so it
 * opens by its address, and no menu item leads there.
 */
async function goRoles() {
  await page.goto('/team');
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.locator(isPhone() ? 'nav.tabbar' : 'nav.sidebar').getByRole('link', { name: 'Team', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Roles', exact: true, level: 2 })).toBeVisible();
}

/** Sideways overflow of the page, in pixels (0 means no horizontal scrolling). */
async function pageOverflow() {
  return page.evaluate(() => {
    const over = (el: Element) => Math.max(0, el.scrollWidth - el.clientWidth);
    return { doc: over(document.scrollingElement ?? document.documentElement), body: over(document.body) };
  });
}

/** The rows of Team's Roles list, top to bottom: the role's slug and name, where its name starts, and its row's box. */
async function roleRows() {
  await expect(page.getByRole('list', { name: 'Roles', exact: true })).toBeVisible();
  return page.getByRole('list', { name: 'Roles', exact: true }).locator('li').evaluateAll((els) =>
    els.map((el) => {
      const link = el.querySelector('a')!;
      const title = el.querySelector('.team-role-title')!;
      const row = link.getBoundingClientRect();
      return {
        slug: decodeURIComponent(link.getAttribute('href')!.split('/').pop()!),
        name: title.childNodes[0]?.textContent ?? '',
        x: title.getBoundingClientRect().left,
        y: row.top,
        right: row.right,
        w: row.width,
        h: row.height,
      };
    }),
  );
}

test('first-time setup registers the owner passkey', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
  await page.getByLabel('Setup code').fill('WRONG-CODE-0000');
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Setup code').fill(server.setupCode);
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Workspace is ready' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/settings\/platforms\?welcome=1/);
  await expect(page.getByRole('heading', { name: 'Platforms' })).toBeVisible();
  const welcome = page.locator('.notice');
  await expect(welcome.getByText(/Step 2 of setup/)).toBeVisible();
  await expect(welcome.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('href', '/');
  await expect(page.getByText(`${server.base}/mcp`, { exact: true })).toBeVisible();
  const creds = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  expect(creds.credentials).toHaveLength(1);
});

test('sign out and sign in again with the passkey', async () => {
  await go('Settings');
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/tasks');
  await expect(page).toHaveURL(/\/login\?next=%2Ftasks/);
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole('heading', { name: 'Tasks', exact: true })).toBeVisible();
});

test('the empty Team explains how to start', async () => {
  await goRoles();
  const roles = page.getByRole('region', { name: 'Roles' });
  await expect(roles.getByText('No roles yet.')).toBeVisible();
  await expect(roles.getByRole('link', { name: 'New role' }).first()).toHaveAttribute('href', '/roles/new');
});

test('owner creates roles, a project and a task', async () => {
  for (const name of ['Writer', 'Editor']) {
    await page.goto('/roles/new');
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Area of responsibility').fill(`${name} work`);
    await page.getByLabel(/^Instruction/).fill(`You are the ${name.toLowerCase()}.`);
    await page.getByRole('button', { name: 'Create role' }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Add a link' }).click();
  await page.getByLabel('Role', { exact: true }).selectOption({ label: 'Writer' });
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByLabel('Role', { exact: true })).toHaveValue('writer');

  await page.goto('/projects/new');
  await page.getByLabel('Name', { exact: true }).fill('Website');
  // The project form has no Current focus since decision 0014; the description says what the project is.
  await expect(page.getByLabel('Current focus')).toHaveCount(0);
  await page.getByLabel(/^Description/).fill('Launch page');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: 'Website' })).toBeVisible();

  await page.getByRole('link', { name: 'New task' }).click();
  await page.getByLabel('Title').fill('Draft the intro');
  await page.getByLabel('Role').selectOption({ label: 'Writer' });
  await page.getByRole('button', { name: /^(Create|Save)/ }).click();
  await expect(page.getByRole('heading', { name: 'Draft the intro' })).toBeVisible();

  await goRoles();
  // A role's row carries its open-task count; the details are on the role page.
  await expect(page.getByRole('list', { name: 'Roles', exact: true }).getByRole('link', { name: /^Writer/ })).toContainText('1 open task');
  await go('Tasks');
  await expect(page.getByText('Draft the intro')).toBeVisible();
});

/** The routine made for Writer below; its owner comments live on its own page since decision 0014. */
let morningCheckId = '';

test('Team lists roles by name with no reporting line, including at 390×844 (0014)', async () => {
  await page.goto('/roles/writer');
  await expect(page.getByRole('heading', { name: 'Writer' })).toBeVisible();
  // The role page opens as a read view; the form is behind Edit. A work type has no reporting line (decision 0014).
  await expect(page.getByRole('heading', { name: /^Instruction/ })).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByLabel(/^Instruction/)).toBeVisible();
  await expect(page.getByLabel('Reports to')).toHaveCount(0);
  await page.getByRole('button', { name: 'Done editing' }).click();

  const routineRes = await page.evaluate(async () => {
    const r = await fetch('/api/owner/routines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Morning check', role: 'writer', schedule: 'weekdays 9am', timezone: 'UTC' }),
    });
    return { ok: r.ok, status: r.status, text: await r.text() };
  });
  expect(routineRes.ok, `create routine: ${routineRes.status} ${routineRes.text}`).toBeTruthy();
  morningCheckId = (JSON.parse(routineRes.text) as { id: string }).id;

  await goRoles();
  const roles = page.getByRole('list', { name: 'Roles', exact: true });
  // Team lists each role once, by name; a tap opens the role page.
  await roles.getByRole('link', { name: /^Writer/ }).click();
  await expect(page).toHaveURL(/\/roles\/writer$/);
  // Routine cards and the reporting line are not shown on the role page (0014); the links between roles still are.
  await expect(page.locator('.routine-item')).toHaveCount(0);
  await expect(page.locator('.role-view')).not.toContainText('Reports to');
  await expect(page.locator('.works-with')).toHaveText('is delegated to by @editor');
  await page.goto('/team#roles');

  const rows = await roleRows();
  expect(rows.map((r) => r.slug)).toEqual(['editor', 'writer']);
  expect(rows[1]!.x, 'roles are not indented: there is no reporting line').toBe(rows[0]!.x);
  await expect(roles.getByRole('link', { name: /^Writer/ })).toContainText('1 open task');
  await expect(roles.getByRole('link', { name: /^Writer/ })).not.toContainText('Reports to');

  const prev = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await pageOverflow()).toEqual({ doc: 0, body: 0 });

  const taps = await roleRows();
  expect(taps.length).toBeGreaterThan(0);
  for (const t of taps) {
    expect(t.w).toBeGreaterThanOrEqual(44);
    expect(t.h).toBeGreaterThanOrEqual(44);
  }

  if (prev) await page.setViewportSize(prev);
});

test('the role page reads first: instruction and tasks, the form behind Edit; routine comments are on the routine page', async () => {
  await page.goto('/roles/writer');
  await expect(page.getByRole('heading', { name: /^Instruction/ })).toBeVisible();
  // The read view has the Instruction section (a region named by its heading) and no instruction field.
  await expect(page.getByRole('textbox', { name: /^Instruction/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Draft the intro/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Routines', exact: true })).toHaveCount(0);
  await pageLoaded(page);
  const over = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
  expect(over).toBe(0);
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByRole('textbox', { name: /^Instruction/ })).toBeVisible();

  // The owner's comments on a routine stay, on the routine's own page, which opens by its address.
  await page.goto(`/routines/${morningCheckId}`);
  // The routine's panel is named by the routine; its comment box inside does not repeat the name (#523).
  const routine = page.getByRole('region', { name: 'Morning check', exact: true }).locator('.routine-item');
  await expect(routine).toBeVisible();
  await routine.getByRole('button', { name: 'Comment' }).click();
  await routine.getByLabel(/Comment on/).fill('Run this an hour later.');
  await routine.getByRole('button', { name: 'Send comment' }).click();
  await expect(routine.getByText('Run this an hour later.')).toBeVisible();
  await routine.getByRole('button', { name: 'Resolve' }).click();
  await expect(routine.getByText('Run this an hour later.')).toHaveCount(0);
});

/** Picks a Tasks list filter: in the row on a computer, in the "Filters" sheet on a phone (#368). */
async function taskFilter(name: string, option: { label: string }) {
  if (isPhone()) {
    const toggle = page.locator('.ui-filter-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  }
  await page.getByRole('combobox', { name, exact: true }).selectOption(option);
  if (isPhone()) await page.locator('.ui-filter-done').click();
}

const taskRow = (title: string) => page.locator('.task-row').filter({ has: page.locator('.task-title', { hasText: title }) });

test('the task list shows what a task waits for under any filter, and Back keeps the filter', async () => {
  await page.goto('/tasks/new');
  await page.getByLabel('Title').fill('Review the intro');
  await page.getByLabel('Role').selectOption({ label: 'Editor' });
  await page.getByRole('button', { name: /^(Create|Save)/ }).click();
  await expect(page.getByRole('heading', { name: 'Review the intro' })).toBeVisible();

  await go('Tasks');
  await page.getByRole('link', { name: /Draft the intro/ }).click();
  // A task opens as a read view; the form is behind Edit.
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Depends on').selectOption({ label: 'Review the intro' });
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/owner/tasks') && r.request().method() === 'POST' && r.ok());
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await saved;

  await go('Tasks');
  const draft = taskRow('Draft the intro');
  await expect(draft.getByText('Waits for: Review the intro')).toBeVisible();
  // The task it waits for belongs to another role, so it is outside this filter; the hint stays.
  await taskFilter('Role', { label: 'Writer' });
  await expect(page).toHaveURL(/\/tasks\?role=writer$/);
  await expect(page.locator('.task-row .task-title', { hasText: 'Review the intro' })).toHaveCount(0);
  await expect(draft.getByText('Waits for: Review the intro')).toBeVisible();

  await draft.getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Draft the intro' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\?role=writer$/);
  await expect(page.getByRole('combobox', { name: 'Role', exact: true, includeHidden: true })).toHaveValue('writer');
  await expect(page.locator('.task-row .task-title', { hasText: 'Review the intro' })).toHaveCount(0);
});

test('a task and a project read first, with the form behind Edit', async () => {
  await go('Tasks');
  await taskFilter('Role', { label: 'Any role' });
  await taskRow('Draft the intro').getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Draft the intro' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Description' })).toBeVisible();
  await expect(page.getByLabel('Title')).toHaveCount(0);
  const dependsOn = page.locator('.task-relations').filter({ has: page.getByRole('heading', { name: 'Depends on', exact: true }) });
  await expect(dependsOn).toContainText('Review the intro');
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByLabel('Title')).toHaveValue('Draft the intro');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Title')).toHaveCount(0);

  await page.goto('/projects/website');
  await expect(page.getByRole('heading', { name: 'Website' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Description/ })).toBeVisible();
  // Current focus is not shown since decision 0014; the description carries what the project is.
  await expect(page.getByRole('heading', { name: 'Current focus' })).toHaveCount(0);
  await expect(page.locator('.project-description')).toContainText('Launch page');
  await expect(page.getByLabel('Name')).toHaveCount(0);
  await pageLoaded(page);
  const over = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
  expect(over).toBe(0);
  await page.getByRole('button', { name: 'Edit project' }).click();
  await expect(page.getByLabel('Name')).toHaveValue('Website');
});

test('documents keep versions; compare and restore', async () => {
  await page.goto('/documents/new');
  await page.getByLabel('Title').fill('Style guide');
  await page.getByLabel(/^Text/).fill('Short sentences.\nNo jargon.');
  await page.getByRole('button', { name: 'Create document' }).click();
  await expect(page.getByRole('heading', { name: 'Style guide' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel(/^Text/).fill('Short sentences.\nPlain words.');
  // #443: the editor's bar says Save / Cancel, and the header link is "Version history".
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Plain words.')).toBeVisible();

  await page.getByRole('link', { name: 'Version history' }).click();
  await expect(page.getByRole('heading', { name: 'History: Style guide' })).toBeVisible();
  const diff = page.locator('.diff');
  await expect(diff.locator('.diff-line.del')).toContainText('No jargon.');
  await expect(diff.locator('.diff-line.add')).toContainText('Plain words.');
  page.once('dialog', (d) => d.accept());
  await page.locator('.versions li').filter({ hasText: 'v1' }).getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('.versions li').filter({ hasText: 'v3' }).getByText('current')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Style guide', exact: true }).click();
  await expect(page.getByText('No jargon.')).toBeVisible();
});

test('working rules are edited and versioned', async () => {
  // #443: /rules renders the rules; Edit turns the page into the editor, and the version line follows a save.
  await page.goto('/rules');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel(/^Rules/).fill('Write in English on GitHub.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.ui-version-line')).toContainText('Version 1');
  await expect(page.locator('.md').getByText('Write in English on GitHub.')).toBeVisible();
});

/** PKCE authorization request for a client registered through dynamic registration. */
async function newAuthorization(redirect: string) {
  // Discovery and registration come from the platform's server, without the owner's browser cookies.
  const platform = await request.newContext({ baseURL: server.base });
  const meta = await (await platform.get('/.well-known/oauth-authorization-server')).json();
  const reg = await platform.post(meta.registration_endpoint, {
    data: { client_name: 'Test Agent', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
  });
  expect(reg.ok(), `registration failed: ${reg.status()} ${await reg.text()}`).toBeTruthy();
  const client = await reg.json();
  await platform.dispose();
  const verifier = randomBytes(32).toString('base64url');
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'st-1',
    scope: 'openid offline_access',
    resource: `${server.base}/mcp`,
  }).toString();
  return { url: u.toString(), clientId: client.client_id as string };
}

async function approveAndCatchRedirect(name: string, redirect: string) {
  await expect(page.getByRole('heading', { name: 'Connect a platform' })).toBeVisible();
  await expect(page.getByText('Test Agent')).toBeVisible();
  await expect(page.locator('dl.facts')).toContainText('127.0.0.1:9');
  await page.getByLabel('Name this platform').fill(name);
  const back = page.waitForRequest((r) => r.url().startsWith(redirect));
  await page.route(`${redirect}**`, (r) => r.fulfill({ status: 200, body: 'ok' }));
  await page.getByRole('button', { name: 'Approve' }).click();
  const url = new URL((await back).url());
  // Wait until the browser has landed on the platform's callback, so the next test's navigation
  // cannot be interrupted by this redirect still finishing.
  await page.waitForURL((u) => u.href.startsWith(redirect));
  expect(url.searchParams.get('code')).toBeTruthy();
  expect(url.searchParams.get('state')).toBe('st-1');
}


async function connectReviewsAgent(name: string): Promise<{ token: string; clientId: string }> {
  const redirect = 'http://127.0.0.1:9/reviews-callback';
  const platform = await request.newContext({ baseURL: server.base });
  const meta = await (await platform.get('/.well-known/oauth-authorization-server')).json();
  const reg = await platform.post(meta.registration_endpoint, {
    data: { client_name: 'Reviews Agent', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
  });
  expect(reg.ok(), `registration failed: ${reg.status()} ${await reg.text()}`).toBeTruthy();
  const client = await reg.json();
  const verifier = randomBytes(32).toString('base64url');
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'st-reviews',
    scope: 'openid offline_access',
    resource: `${server.base}/mcp`,
  }).toString();
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
  await page.goto(u.toString());
  await expect(page.getByRole('heading', { name: 'Connect a platform' })).toBeVisible();
  await page.getByLabel('Name this platform').fill(name);
  const back = page.waitForRequest((r) => r.url().startsWith(redirect));
  await page.route(`${redirect}**`, (r) => r.fulfill({ status: 200, body: 'ok' }));
  await page.getByRole('button', { name: 'Approve' }).click();
  const url = new URL((await back).url());
  await page.waitForURL((loc) => loc.href.startsWith(redirect), { timeout: 5_000 }).catch(() => undefined);
  const code = url.searchParams.get('code');
  expect(code).toBeTruthy();
  const tok = await platform.post(meta.token_endpoint, {
    form: {
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: redirect,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${server.base}/mcp`,
    },
  });
  expect(tok.ok(), `token failed: ${tok.status()} ${await tok.text()}`).toBeTruthy();
  const tokens = await tok.json();
  await platform.dispose();
  return { token: tokens.access_token as string, clientId: client.client_id as string };
}

function parseMcpJson(raw: string): any {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const data = trimmed
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter((l) => l && l !== '[DONE]')
    .pop();
  if (!data) throw new Error(`MCP response was not JSON: ${trimmed.slice(0, 400)}`);
  return JSON.parse(data);
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': '2025-06-18',
  };
  const readBody = async (res: Response) => {
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('event-stream') || !res.body) return res.text();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), Math.max(1, deadline - Date.now()))),
      ]);
      if (value) buf += dec.decode(value, { stream: !done });
      if (done || buf.includes('\n\n')) break;
    }
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    return buf;
  };
  const rpc = async (id: number | null, method: string, params?: unknown) => {
    return fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...(id != null ? { id } : {}), method, params }),
      signal: AbortSignal.timeout(10_000),
    });
  };
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-agent', version: '1.0.0' } });
  const initText = await readBody(init);
  expect(init.ok, `MCP initialize failed: ${init.status} ${initText}`).toBeTruthy();
  const session = init.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  await rpc(null, 'notifications/initialized').catch(() => undefined);
  const call = await rpc(2, 'tools/call', { name, arguments: args });
  const raw = await readBody(call);
  expect(call.ok, `MCP tools/call failed: ${call.status} ${raw}`).toBeTruthy();
  const body = parseMcpJson(raw);
  const result = body.result ?? body;
  const text = (result.content as { type: string; text: string }[] | undefined)?.map((c) => c.text).join('') ?? JSON.stringify(result);
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

test('an AI platform connects through the consent screen', async () => {
  const redirect = 'http://127.0.0.1:9/callback';
  const { url } = await newAuthorization(redirect);
  await page.goto(url);
  await approveAndCatchRedirect('Agent on my phone', redirect);
  await page.goto('/settings/platforms');
  await expect(page.locator('.list li').filter({ hasText: 'Agent on my phone' })).toBeVisible();
});

test('a connection name typed as soon as the consent screen shows is kept', async () => {
  const redirect = 'http://127.0.0.1:9/early';
  const { url } = await newAuthorization(redirect);
  // Hold the client details so the name field can be typed into in the very moment it appears,
  // before the screen has run anything after showing it.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/owner/consent/client**', async (r) => {
    await held;
    await r.continue();
  });
  await page.goto(url);
  await page.evaluate(() => {
    new MutationObserver((_, observer) => {
      const input = document.querySelector<HTMLInputElement>('input[placeholder="For example: Claude on my phone"]');
      if (!input) return;
      observer.disconnect();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Typed right away');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }).observe(document.body, { childList: true, subtree: true });
  });
  release();
  const field = page.getByLabel('Name this platform');
  await expect(field).toHaveValue('Typed right away');
  // Let every deferred update of the screen run, then check the typed name survived them.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 100))));
  await expect(field).toHaveValue('Typed right away');
  await page.unroute('**/api/owner/consent/client**');
  const back = page.waitForRequest((r) => r.url().startsWith(redirect));
  await page.route(`${redirect}**`, (r) => r.fulfill({ status: 200, body: 'ok' }));
  await page.getByRole('button', { name: 'Approve' }).click();
  await back;
  await page.waitForURL((u) => u.href.startsWith(redirect));
  await page.goto('/settings/platforms');
  await expect(page.locator('.list li').filter({ hasText: 'Typed right away' })).toBeVisible();
});

test('a signed-out authorization goes through sign-in to consent', async () => {
  await go('Settings');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  const redirect = 'http://127.0.0.1:9/second';
  const { url } = await newAuthorization(redirect);
  await page.goto(url);
  await expect(page).toHaveURL(/\/login\?.*sig=/);
  await expect(page.getByText('An AI platform asks to connect')).toBeVisible();
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await expect(page).toHaveURL(/\/consent\?/);
  await approveAndCatchRedirect('Second agent', redirect);
});

test('an agent is added under its platform and has a page of its own, reachable from Settings › Agents (0014)', async () => {
  await page.goto('/settings/platforms');
  const platform = page.locator('.list li').filter({ hasText: 'Agent on my phone' });
  await platform.getByRole('button', { name: 'Add an agent' }).click();
  await platform.getByLabel('Agent name').fill('Ada');
  // An agent may take a task of any work type since decision 0014: the form asks for no roles and no capacity.
  await expect(platform.locator('.agent-form').getByRole('checkbox')).toHaveCount(0);
  await expect(platform.locator('.agent-form').getByLabel('Capacity')).toHaveCount(0);
  await platform.getByRole('button', { name: 'Add agent' }).click();
  await expect(platform.locator('.connection-roles.agents').getByRole('link', { name: 'Ada' })).toBeVisible();
  await expect(platform.getByText('Roles it may take')).toHaveCount(0);

  await page.goto('/team');
  // Team, opened by its address, still groups agents by platform; the row carries no role names.
  const onPlatform = page.getByRole('list', { name: 'Agents on Agent on my phone', exact: true });
  await expect(onPlatform.getByRole('link', { name: /^Ada/ })).not.toContainText('Writer');

  await go('Settings');
  await page.locator('main').getByRole('link', { name: /^Agents/ }).click();
  await expect(page).toHaveURL(/\/settings\/agents$/);
  const settingsPlatform = page.getByRole('region', { name: 'Agent on my phone', exact: true });
  await settingsPlatform.getByRole('link', { name: 'Ada', exact: true }).click();
  await expect(page).toHaveURL(/\/agents\/ada$/);
  await expect(page.locator('a.back')).toHaveAttribute('href', '/settings/agents');
  await expect(page.locator('a.back')).toHaveAccessibleName('Back to Agents');
  await expect(page.getByRole('heading', { name: 'Instructions', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Documents (1)', exact: true })).toBeVisible();
  // Earlier serial tests create a workspace document ("Style guide"), which applies to every agent.
  await expect(page.locator('.agent-doc-title', { hasText: 'Style guide' })).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Ada', exact: true })).toBeVisible();
  await expect(page.getByText('Runs on')).toContainText('Agent on my phone');
  // No role chips and no workload since 0014; the description takes their place.
  await expect(page.locator('.chip').filter({ hasText: 'Writer' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Description', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Documents/ })).toBeVisible();
  await expect(page.getByText('No open tasks. This agent holds nothing right now.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'All addressed tasks (0)' })).toBeVisible();
  await pageLoaded(page);
  const over = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
  expect(over).toBe(0);
});

test('the owner sets, sees and clears a role\'s associated project; the exclusive agent is not offered (0014)', async () => {
  // Reuse the signed-in owner, Website, Writer and Ada created above. The
  // browser suite must not add a fresh passkey registration for these fields.
  await page.goto('/roles/writer?edit=1');
  const project = page.getByLabel('Associated project');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(page.getByLabel('Exclusive agent')).toHaveCount(0);
  await project.selectOption('website');
  await save.click();
  await expect(save).toBeEnabled();
  await page.getByRole('button', { name: 'Done editing' }).click();
  await expect(page.getByRole('link', { name: 'Website', exact: true })).toHaveAttribute('href', '/projects/website');
  await expect(page.getByText(/Exclusive agent:/)).toHaveCount(0);

  await page.goto('/roles/writer?edit=1');
  await expect(project).toHaveValue('website');
  await project.selectOption('');
  await save.click();
  await expect(save).toBeEnabled();
  await page.reload();
  await expect(project).toHaveValue('');
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test('connections can be revoked', async () => {
  await page.goto('/settings/platforms');
  const row = page.locator('.list li').filter({ hasText: 'Second agent' });
  page.once('dialog', (d) => d.accept());
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByRole('heading', { name: 'Revoked' })).toBeVisible();
});

test('passkeys, backups and export screens work', async () => {
  await page.goto('/settings/passkeys');
  await expect(page.locator('.list li')).toHaveCount(1);
  await page.getByRole('button', { name: 'Add on another device' }).click();
  await expect(page.getByText('One-time code')).toBeVisible();

  await page.goto('/settings/data');
  await expect(page.getByText(/the latest 3 backups of each kind are kept: before migration, before restore, and before import/i)).toBeVisible();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(page.getByText(/Backup .* created\./)).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download export' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^workspace-export-\d{4}-\d{2}-\d{2}\.zip$/);
});

test('log shows owner actions and the theme can be switched', async () => {
  await page.goto('/activity');
  await expect(page.locator('.log li').first()).toBeVisible();
  await expect(page.locator('.log')).toContainText('Style guide');
  // Generate a fresh event instead of depending on an earlier suite action being
  // present on the first page of the log.
  const renamed = await page.evaluate(async () => {
    const response = await fetch('/api/owner/connections');
    if (!response.ok) throw new Error(`Unable to load audit fixture: ${response.status}`);
    const data = await response.json() as { connections: { client_id: string; name: string }[] };
    const platform = data.connections.find((p) => p.name === 'Typed right away');
    if (!platform) throw new Error('Audit fixture platform was not found');
    const rename = await fetch(`/api/owner/connections/${encodeURIComponent(platform.client_id)}/rename`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Audit disclosure browser fixture' }),
    });
    return { ok: rename.ok, error: rename.ok ? '' : await rename.text() };
  });
  expect(renamed.ok, renamed.error).toBe(true);
  await page.reload();
  const auditRow = page.locator('.log li').filter({ hasText: 'connection.renamed' }).first();
  const disclosure = auditRow.locator('summary');
  const prev = page.viewportSize();
  if (isPhone()) await page.setViewportSize({ width: 375, height: 812 });
  try {
    await expect(disclosure).toHaveText('Recorded change');
    expect((await disclosure.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await disclosure.click();
    await expect(auditRow.getByText(/Before:.*Typed right away/)).toBeVisible();
    await expect(auditRow.getByText(/After:.*Audit disclosure browser fixture/)).toBeVisible();
  } finally {
    if (prev) await page.setViewportSize(prev);
  }
  await page.goto('/settings');
  await page.getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('radio', { name: 'System' }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);
});

test('the GitHub screen default role and assigners fit a 390×844 phone', async () => {
  const prev = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await go('Settings');
    await page.locator('main').getByRole('link', { name: /^GitHub/ }).click();
    await expect(page).toHaveURL(/\/settings\/github$/);
    await expect(page.getByRole('heading', { name: 'GitHub', exact: true })).toBeVisible();
    await page.getByLabel('Personal access token').fill(server.githubToken);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByText(/Connected as/)).toBeVisible();
    await page.getByLabel('Repository').selectOption('example/site');
    await page.getByLabel('Default role').last().selectOption('writer');
    await page.getByRole('checkbox', { name: /Editor/ }).last().check();
    await page.getByRole('button', { name: 'Add repository' }).click();
    await expect(page.getByText('example/site')).toBeVisible();
    const overflow = async () => {
      await pageLoaded(page);
      return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    };
    expect(await overflow()).toBeLessThanOrEqual(1);
    const heights = await page.locator('.github-screen .touch-target, .github-screen label.touch-row, .github-add .touch-target, .github-add label.touch-row').evaluateAll((els) =>
      els.map((el) => (el as HTMLElement).getBoundingClientRect().height),
    );
    expect(heights.length).toBeGreaterThan(0);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
  } finally {
    if (prev) await page.setViewportSize(prev);
  }
});

test('a temporary server error while loading shows a message and a way to try again', async () => {
  await page.route('**/api/owner/me', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable","message":"Service is restarting"}' }));
  await page.goto('/tasks');
  await expect(page.getByRole('alert')).toContainText('Service is restarting');
  await page.unroute('**/api/owner/me');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible();
  await expect(page).toHaveURL(/\/tasks$/);
});

test('document and rules pages render their text, open past versions and replace Reading, at 390×844', async () => {
  // #443: Reading is gone. The document page renders its text by default. (The /read redirects are tested once, in test/workspace-nav.test.ts.)
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto('/documents/new');
  await page.getByLabel('Title').fill('Reading sample');
  await page.getByLabel(/^Text/).fill(
    [
      '# Sample heading',
      '',
      'See [Example](https://example.com/ok) and [bad](javascript:alert(1)).',
      '',
      'An image: ![Diagram](https://example.com/pic.png)',
      '',
      '| Col | Val |',
      '| --- | --- |',
      '| A | 1 |',
      '',
      '```',
      'const x = 1;',
      '```',
    ].join('\n'),
  );
  await page.getByRole('button', { name: 'Create document' }).click();
  await expect(page.getByRole('heading', { name: 'Reading sample' })).toBeVisible();
  await expect(page).toHaveURL(/\/documents\/doc_/);
  await expect(page.getByRole('heading', { name: 'Sample heading' })).toBeVisible();
  const good = page.getByRole('link', { name: 'Example' });
  await expect(good).toHaveAttribute('href', 'https://example.com/ok');
  await expect(good).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  await expect(good).toHaveAttribute('target', '_blank');
  const md = page.locator('.md').first();
  await expect(md.getByRole('link', { name: 'bad' })).toHaveCount(0);
  await expect(md.getByText('bad')).toBeVisible();
  await expect(md.getByRole('img')).toHaveCount(0);
  await expect(md.getByRole('link', { name: 'Diagram' })).toBeVisible();
  await expect(md.locator('table')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  const overflow = async () => {
    await pageLoaded(page);
    return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  };
  expect(await overflow()).toBeLessThanOrEqual(1);

  await page.goto('/documents');
  await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
  const list = page.getByRole('list', { name: 'Documents' });
  await expect(list.getByRole('link', { name: /Working rules/ })).toBeVisible();
  await expect(list.getByRole('link', { name: /Reading sample/ })).toBeVisible();
  await expect(list.getByRole('link', { name: /Style guide/ })).toBeVisible();
  await expect(list.getByRole('link', { name: /Writer/ })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);

  await list.getByRole('link', { name: /Style guide/ }).click();
  await expect(page).toHaveURL(/\/documents\/doc_/);
  await expect(page.locator('.md').getByText('No jargon.')).toBeVisible();
  const docUrl = page.url();
  await page.goto(`${docUrl}?v=2`);
  await expect(page.getByText(/You are viewing version 2/)).toBeVisible();
  await expect(page.locator('.md').first().getByText('Plain words.')).toBeVisible();
  await page.getByRole('link', { name: 'Open the current version' }).click();
  await expect(page).not.toHaveURL(/[?&]v=/);
  await expect(page.locator('.md').getByText('No jargon.')).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);

  await page.goto('/rules');
  await expect(page.locator('.md').getByText('Write in English on GitHub.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByLabel(/^Rules/)).toHaveValue('Write in English on GitHub.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.md').getByText('Write in English on GitHub.')).toBeVisible();

  if (previous) await page.setViewportSize(previous);
});


test('review comments work at 390×844', async () => {
  test.setTimeout(90_000);
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto('/documents/new');
  await page.getByLabel('Title').fill('Comments sample');
  await page.getByLabel('Belongs to').selectOption({ label: 'role Writer' });
  await page.getByLabel(/^Text/).fill('Please greet the reader by name.\n\nKeep the closing short.');
  await page.getByRole('button', { name: 'Create document' }).click();
  await expect(page.getByRole('heading', { name: 'Comments sample' })).toBeVisible();
  // #443: comments are made on the document page itself: tap a paragraph, then "Comment" in its menu.
  const block = page.locator('.md-commentable [data-lines]').filter({ hasText: 'Please greet the reader by name.' }).first();
  await expect(block).toBeVisible();
  await block.click();
  await page.getByRole('toolbar', { name: 'Paragraph' }).getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByLabel('Your comment')).toBeFocused();
  await page.getByLabel('Your comment').fill('Please use the reader\'s name in the greeting.');
  await page.getByRole('button', { name: 'Add comment' }).click();
  await expect(page.locator('.review-card .review-body').getByText('Please use the reader\'s name in the greeting.')).toBeVisible();
  await expect(page.locator('.review-card').getByText('open', { exact: true })).toBeVisible();

  const id = await page.locator('.review-card').first().getAttribute('id');
  expect(id).toBeTruthy();
  const readUrl = page.url();
  const { token } = await connectReviewsAgent('Comments bot');
  const replied = await mcpCall(token, 'reply_review_comment', { id, body: 'Done — the greeting now uses the name.', status: 'answered', claimed_role: 'writer' });
  expect(replied.status).toBe('answered');

  await page.goto(readUrl);
  await expect(page.locator('.review-card').getByText('answered', { exact: true })).toBeVisible();
  await expect(page.locator('.review-card').getByText('Done — the greeting now uses the name.')).toBeVisible();

  // Re-anchor runs on open and answered comments (resolved ones stay as they were).
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel(/^Text/).fill('A completely different document with no overlapping sentences.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.review-card').getByText('outdated')).toBeVisible();
  await expect(page.locator('.review-card').getByText('answered', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'All' }).click();
  await page.locator('.review-card').getByRole('button', { name: 'Resolve' }).click();
  await expect(page.locator('.review-card').getByText('resolved', { exact: true })).toBeVisible();
  await expect(page.locator('.review-card').getByText('outdated')).toBeVisible();
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  if (previous) await page.setViewportSize(previous);
});

test('Team lists a large team by name, flat, with no sideways scroll, including at 390×844 (0014)', async () => {
  // The shape from #102: the real team (Арина → bots → Hermes) plus leftover unparented [TEST] roles.
  // The old fixed-column forest was over 2,000px wide for this team.
  const team: [string, string, string | null][] = [
    ['arina', 'Арина', null],
    ['builder', 'Builder', 'arina'],
    ['dev-guardian', 'Dev Guardian', 'arina'],
    ['growth', 'Growth', 'arina'],
    ['chief-strategist', 'Chief Strategist', 'arina'],
    ['chief-of-staff', 'Chief of Staff', 'arina'],
    ['researcher', 'Researcher', 'arina'],
    ['designer', 'Designer', 'arina'],
    ['analyst', 'Analyst', 'arina'],
    ['support', 'Support', 'arina'],
    ['translator', 'Translator', 'arina'],
    ['hermes', 'Hermes — админ Raspberry Pi', 'chief-of-staff'],
    ['test-builder', '[TEST] Builder', null],
    ['test-chief-strategist', '[TEST] Chief Strategist', null],
    ['test-chief-of-staff', '[TEST] Chief of Staff', null],
  ];
  const failed = await page.evaluate(async (team) => {
    const errors: string[] = [];
    for (const [slug, name, parent] of team) {
      const r = await fetch('/api/owner/roles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug, name, area: `${name} work`, ...(parent ? { parent } : {}) }),
      });
      if (!r.ok) errors.push(`${slug}: ${r.status} ${await r.text()}`);
    }
    return errors;
  }, team);
  expect(failed).toEqual([]);

  const prev = page.viewportSize();
  for (const width of [prev?.width ?? 1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/team#roles');
    const cards = (await roleRows()).map((r) => ({ ...r, test: /^\s*\[test\]/i.test(r.name) }));
    const at = (slug: string) => cards.find((c) => c.slug === slug)!;
    expect(at('hermes'), 'Hermes is listed').toBeTruthy();
    expect(cards.length).toBe(team.length + 2); // plus Writer and Editor from the earlier tests
    // A work type has no reporting line since decision 0014: one flat list, by name, every row at the same indent.
    const byName = await page.evaluate((names) => [...names].sort((a, b) => a.localeCompare(b)), cards.map((c) => c.name));
    expect(cards.map((c) => c.name)).toEqual(byName);
    for (const c of cards) expect(c.x, `${c.slug} is not indented`).toBe(cards[0]!.x);
    for (let i = 1; i < cards.length; i++) expect(cards[i]!.y, `${cards[i]!.slug} is on its own row`).toBeGreaterThan(cards[i - 1]!.y);
    expect(cards.filter((c) => c.test).length).toBe(3);
    expect(at('hermes').name, 'role names are not cut to a fixed length').toBe('Hermes — админ Raspberry Pi');
    for (const c of cards) {
      expect(c.x, `${c.slug} starts on screen`).toBeGreaterThanOrEqual(0);
      expect(c.right, `${c.slug} ends on screen`).toBeLessThanOrEqual(width);
      expect(c.h).toBeGreaterThanOrEqual(44);
    }
    expect(await pageOverflow(), `no sideways scroll at ${width}px`).toEqual({ doc: 0, body: 0 });
  }
  if (prev) await page.setViewportSize(prev);
});

test('navigation fits the screen and the page breaks no content security rule', async () => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();
  if (isPhone()) {
    await expect(page.locator('nav.tabbar')).toBeVisible();
    await expect(page.locator('nav.sidebar')).toBeHidden();
    await expect(page.locator('nav.tabbar a > span:first-of-type')).toHaveText(['Home', 'Inbox', 'Tasks', 'More']);
    for (const tab of await page.locator('nav.tabbar a').all()) {
      expect((await tab.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect((await tab.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    }
    const overflow = async () => {
      await pageLoaded(page);
      return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    };
    expect(await overflow()).toBeLessThanOrEqual(1);
    // Settings shows long addresses (MCP endpoint, source code); they must wrap, not widen the page.
    await go('Settings');
    await expect(page.getByRole('link', { name: /github\.com/ })).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(1);
  } else {
    await expect(page.locator('nav.sidebar')).toBeVisible();
    await expect(page.locator('nav.tabbar')).toBeHidden();
    // Decision 0014: Projects and Team are reached from Settings, not the sidebar.
    await expect(page.locator('nav.sidebar').getByRole('link', { name: 'Documents', exact: true })).toBeVisible();
    await expect(page.locator('nav.sidebar').getByRole('link', { name: 'Projects' })).toHaveCount(0);
    await expect(page.locator('nav.sidebar').getByRole('link', { name: 'Reviews' })).toHaveCount(0);
    await expect(page.locator('nav.sidebar').getByRole('link', { name: 'Inbox', exact: true })).toBeVisible();
  }
  expect(cspErrors).toEqual([]);
});

test('the owner can compensate an audit entry from the log', async () => {
  await page.goto('/activity');
  const taskId = await page.evaluate(async () => {
    const save = async (body: object) => {
      const res = await fetch('/api/owner/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`Unable to seed audit fixture: ${res.status}`);
      return res.json() as Promise<{ id: string; rev: number }>;
    };
    const task = await save({ title: 'Audit rollback browser fixture', priority: 'normal' });
    await save({ id: task.id, rev: task.rev, priority: 'high' });
    return task.id;
  });
  await page.reload();
  if (isPhone()) {
    const prev = page.viewportSize()!;
    await page.setViewportSize({ width: 375, height: 812 });
    try {
      const creation = page.locator('.log li').filter({ hasText: 'Task "Audit rollback browser fixture" created' });
      await creation.getByText('Recorded change', { exact: true }).click();
      await expect(creation).toContainText('{"exists":true,"status":"open","priority":"normal"}');
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    } finally {
      await page.setViewportSize(prev);
    }
  }
  const row = page.locator('.log li').filter({ hasText: 'Audit rollback browser fixture" updated: priority' });
  await expect(row).toBeVisible();
  await row.getByText('Recorded change').click();
  await expect(row).toContainText('{"priority":"normal"}');
  page.once('dialog', (d) => d.accept());
  await row.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/Compensates event #/)).toBeVisible();
  const priority = await page.evaluate(async (id) => {
    const r = await fetch(`/api/owner/entity/task/${encodeURIComponent(id)}`);
    return (await r.json()).priority;
  }, taskId);
  expect(priority).toBe('normal');
});

test('archived roles leave the Team list, and test roles keep their open-task counts legible in light mode (0014)', async () => {
  await goRoles();
  const originalTheme = await page.evaluate(() => localStorage.getItem('theme'));
  await page.evaluate(() => localStorage.setItem('theme', 'light'));
  try {
    const seeded = await page.evaluate(async () => {
      async function post(path: string, body: object) {
        const res = await fetch('/api/owner' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`Cannot seed ${path}: ${res.status}`);
        return res.json();
      }
      const former = await post('/roles', { slug: 'contrast-former', name: 'Former lead' });
      await post('/roles', { slug: 'contrast-child', name: 'Active reviewer', parent: former.id });
      await post('/roles', { slug: 'contrast-test', name: '[TEST] Contrast role' });
      await post('/tasks', { title: 'Contrast example', role: 'contrast-test' });
      await post('/archive', { type: 'role', id: former.id });
      return ['contrast-child', 'contrast-test'];
    });
    await page.reload();
    // An archived role stays in the database and opens by its address, but is not listed (0014).
    const list = page.getByRole('list', { name: 'Roles', exact: true });
    await expect(list.locator('a[href="/roles/contrast-test"]')).toBeVisible();
    await expect(list.locator('a[href="/roles/contrast-former"]')).toHaveCount(0);
    for (const slug of seeded) {
      const meta = page.getByRole('list', { name: 'Roles', exact: true }).locator(`li:has(a[href="/roles/${slug}"]) .team-role-meta > span`).last();
      await expect(meta).toBeVisible();
      await expect(meta).toContainText(/open task/);
      const ratio = await meta.evaluate((el) => {
        const rgba = (s: string) => s.match(/\d+(?:\.\d+)?/g)!.map(Number);
        const luminance = (rgb: number[]) =>
          rgb.slice(0, 3).map((channel) => channel / 255)
            .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        // The first ancestor with a solid background is what the text sits on.
        let node: Element | null = el;
        let back = rgba(getComputedStyle(document.body).backgroundColor);
        while (node) {
          const c = rgba(getComputedStyle(node).backgroundColor);
          if (c.length < 4 || c[3]! > 0.99) { back = c; break; }
          node = node.parentElement;
        }
        let opacity = 1;
        for (let n: Element | null = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
        const fg = rgba(getComputedStyle(el).color).slice(0, 3).map((v, i) => v * opacity + back[i]! * (1 - opacity));
        const text = luminance(fg);
        const background = luminance(back);
        return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
      });
      expect(ratio, `open-task count contrast for ${slug}`).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    await page.evaluate((theme) => {
      if (theme === null) localStorage.removeItem('theme');
      else localStorage.setItem('theme', theme);
    }, originalTheme);
  }
});
