import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { groupAgentDocuments } from '../ui/src/agent-documents.ts';
import { collectHrefs, collectTags, collectText, renderMarkdown } from '../ui/src/markdown.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

const confirmRoles = (owner: Browser, clientId: string, roles: string[]) =>
  owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles, confirm: true } });

describe('agent detail instructions and documents (#385)', () => {
  let env: TestEnv;
  let owner: Browser;
  let platformId: string;
  let agentSlug: string;
  let roleId: string;
  let projectSlug: string;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: '# Build\n\n- ship it\n\n<script>alert(1)</script>\n\n[ok](https://example.com) [bad](javascript:alert(1))' } });
    await owner.json('/api/owner/roles', { json: { name: 'Reviewer', slug: 'reviewer' } });
    const role = await owner.json<{ id: string }>('/api/owner/entity/role/builder');
    roleId = role.id;
    await owner.json('/api/owner/rules', { json: { text: '## Working\n\nUse the workspace.' } });
    const project = await owner.json<{ slug: string; id: string }>('/api/owner/projects', {
      json: { name: 'Atlas', slug: 'atlas', description: 'Atlas project' },
    });
    projectSlug = project.slug;
    await owner.json('/api/owner/roles', { json: { id: roleId, rev: (await owner.json<{ rev: number }>(`/api/owner/entity/role/${roleId}`)).rev, project: project.slug } });

    const mcp = await connectAgent(env, owner, 'Grok');
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    platformId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await confirmRoles(owner, platformId, ['builder']);
    const agent = await owner.json<{ slug: string }>('/api/owner/agents', {
      json: { name: 'Atlas Runner', platform: platformId, roles: ['builder'] },
    });
    agentSlug = agent.slug;

    await owner.json('/api/owner/documents', {
      json: { title: 'Workspace handbook', kind: 'guide', body: 'Workspace body', attach_to: { type: 'workspace' } },
    });
    await owner.json('/api/owner/documents', {
      json: { title: 'Role playbook', kind: 'spec', body: 'Role body with ![img](https://example.com/x.png)', attach_to: { type: 'role', id: 'builder' } },
    });
    await owner.json('/api/owner/documents', {
      json: { title: 'Project brief', kind: 'note', body: '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```', attach_to: { type: 'project', id: projectSlug } },
    });
    await owner.json('/api/owner/documents', {
      json: { title: 'Other role doc', kind: 'note', body: 'Should not apply', attach_to: { type: 'role', id: 'reviewer' } },
    });
    await call(mcp.client, 'start', { agent: agentSlug, role: 'builder' });
  });

  after(async () => {
    await env.close();
  });

  it('returns instruction sources and every document that applies to the agent', async () => {
    const page = await owner.json<{
      instructions: {
        working_rules: { text: string; version: number } | null;
        roles: { slug: string; name: string; instruction: string; instruction_version: number }[];
      };
      documents: {
        title: string;
        kind: string;
        body: string;
        version: number;
        attached_to: { type: string; slug?: string; name?: string };
      }[];
    }>(`/api/owner/agents/${agentSlug}`);

    assert.ok(page.instructions.working_rules);
    assert.match(page.instructions.working_rules!.text, /Use the workspace/);
    assert.ok(page.instructions.working_rules!.version >= 1);
    assert.deepEqual(page.instructions.roles.map((r) => r.slug), ['builder']);
    assert.match(page.instructions.roles[0]!.instruction, /ship it/);
    assert.ok(page.instructions.roles[0]!.instruction_version >= 1);

    assert.deepEqual(
      page.documents.map((d) => d.title).sort(),
      ['Project brief', 'Role playbook', 'Workspace handbook'],
    );
    const roleDoc = page.documents.find((d) => d.title === 'Role playbook')!;
    assert.deepEqual(roleDoc.attached_to, { type: 'role', id: roleId, slug: 'builder', name: 'Builder' });
    const projectDoc = page.documents.find((d) => d.title === 'Project brief')!;
    assert.equal(projectDoc.attached_to.type, 'project');
    assert.equal(projectDoc.attached_to.slug, 'atlas');
    assert.equal(projectDoc.attached_to.name, 'Atlas');
  });

  it('includes role-scoped documents only when the agent holds that role', async () => {
    await confirmRoles(owner, platformId, ['builder', 'reviewer']);
    const reviewerOnly = await owner.json<{ slug: string }>('/api/owner/agents', {
      json: { name: 'Idle Bot', platform: platformId, roles: ['reviewer'] },
    });
    const page = await owner.json<{ documents: { title: string; attached_to: { type: string } }[] }>(
      `/api/owner/agents/${reviewerOnly.slug}`,
    );
    // Workspace docs still apply; builder role docs do not; reviewer role docs do.
    assert.ok(page.documents.some((d) => d.attached_to.type === 'workspace'));
    assert.equal(page.documents.some((d) => d.title === 'Other role doc'), true);
    assert.equal(page.documents.some((d) => d.title === 'Role playbook'), false);
  });

  it('lists no documents for an agent when none apply', async () => {
    const emptyEnv = await startService();
    try {
      const emptyOwner = (await registerOwner(emptyEnv)).browser;
      await connectAgent(emptyEnv, emptyOwner, 'EmptyDocs');
      const list = await emptyOwner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const emptyPlatform = list.connections.find((c) => c.name === 'EmptyDocs')!.client_id;
      const agent = await emptyOwner.json<{ slug: string }>('/api/owner/agents', {
        json: { name: 'Bare Agent', platform: emptyPlatform, roles: [] },
      });
      const page = await emptyOwner.json<{ documents: unknown[] }>(`/api/owner/agents/${agent.slug}`);
      assert.deepEqual(page.documents, []);
    } finally {
      await emptyEnv.close();
    }
  });

  it('groups documents by attachment scope for the detail accordion', () => {
    const groups = groupAgentDocuments([
      { id: '1', title: 'W', kind: 'note', body: '', version: 1, archived: false, updated_at: '2026-01-02', attached_to: { type: 'workspace' } },
      { id: '2', title: 'R', kind: 'note', body: '', version: 1, archived: false, updated_at: '2026-01-02', attached_to: { type: 'role', id: 'role_1', slug: 'builder', name: 'Builder' } },
      { id: '3', title: 'P', kind: 'note', body: '', version: 1, archived: false, updated_at: '2026-01-02', attached_to: { type: 'project', id: 'proj_1', slug: 'atlas', name: 'Atlas' } },
    ]);
    assert.deepEqual(groups.map((g) => g.kind), ['workspace', 'role', 'project']);
    assert.equal(groups[1] && 'name' in groups[1] ? groups[1].name : '', 'Builder');
  });

  it('renders Markdown for instructions and documents without executing raw HTML or bad links', () => {
    const page = renderMarkdown('# Build\n\n<script>alert(1)</script>\n\n[ok](https://example.com) [bad](javascript:alert(1))\n\n![x](https://example.com/x.png)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nok()\n```\n\n#### Sub');
    const tags = collectTags(page);
    assert.equal(tags.includes('script'), false);
    assert.equal(tags.includes('img'), false);
    assert.ok(tags.includes('h1'));
    assert.ok(tags.includes('h4'));
    assert.ok(tags.includes('table'));
    assert.ok(tags.includes('pre'));
    assert.deepEqual(collectHrefs(page).sort(), ['https://example.com/', 'https://example.com/x.png']);
    assert.match(collectText(page), /<script>alert\(1\)<\/script>/);
  });
});
