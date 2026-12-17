import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildExport, importExport } from '../src/backup/export.ts';
import { get } from '../src/db/db.ts';
import { DomainError } from '../src/domain/core.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { MAX_FILE_LINKS, normalizeFileLinks, parseFileLinks } from '../src/domain/files.ts';
import { fileLinkHref } from '../ui/src/file-link.ts';
import { call, connectAgent, registerOwner, startService, ToolError } from './helpers/harness.ts';

const REPORT = { title: 'Q3 report', url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing' };
const SHEET = { title: 'Budget', url: 'https://docs.google.com/spreadsheets/d/1ZyXwVuTsRqPoNm/edit' };
const FOLDER = { title: 'Assets', url: 'https://drive.google.com/drive/folders/1FoLdErIdExample' };

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };
const rejects = (input: unknown, message: RegExp) =>
  assert.throws(
    () => normalizeFileLinks(input as never),
    (e: unknown) => e instanceof DomainError && e.code === 'invalid' && message.test(e.message),
  );

describe('Google Drive file links (#455)', () => {
  it('accepts https Drive and Docs links, trims titles and drops a repeated URL', () => {
    assert.equal(normalizeFileLinks(undefined), undefined);
    assert.deepEqual(normalizeFileLinks(null), []);
    assert.deepEqual(normalizeFileLinks([]), []);
    assert.deepEqual(normalizeFileLinks([{ title: '  Q3 report ', url: ` ${REPORT.url} ` }, SHEET, { title: 'Again', url: REPORT.url }]), [REPORT, SHEET]);
  });

  it('refuses links that are not https Google Drive or Docs links', () => {
    rejects([{ title: 'Plain http', url: 'http://drive.google.com/file/d/1' }], /must use https/);
    rejects([{ title: 'Other host', url: 'https://www.dropbox.com/s/abc/report.pdf' }], /Google Drive or Google Docs link/);
    rejects([{ title: 'Look-alike', url: 'https://drive.google.com.example.com/file/d/1' }], /Google Drive or Google Docs link/);
    rejects([{ title: 'Script', url: 'javascript:alert(1)' }], /must use https/);
    rejects([{ title: 'Credentials', url: 'https://user:secret@drive.google.com/file/d/1' }], /user name, password or port/);
    rejects([{ title: 'Port', url: 'https://drive.google.com:8443/file/d/1' }], /user name, password or port/);
    rejects([{ title: 'Not a URL', url: 'drive.google.com/file/d/1' }], /not a URL/);
    rejects([{ title: ' ', url: REPORT.url }], /needs a title/);
    rejects([{ title: 'Two\nlines', url: REPORT.url }], /one line/);
    rejects([{ title: 'Tab\there', url: REPORT.url }], /one line/);
    rejects([{ title: 'No url' }], /needs a url/);
    rejects([`${REPORT.url}`], /list of \{ title, url \}/);
    rejects(Array.from({ length: MAX_FILE_LINKS + 1 }, (_, i) => ({ title: `File ${i}`, url: `${FOLDER.url}${i}` })), /at most 20/);
  });

  it('reads a damaged or foreign stored list without failing', () => {
    assert.deepEqual(parseFileLinks(null), []);
    assert.deepEqual(parseFileLinks('not json'), []);
    assert.deepEqual(parseFileLinks('{"title":"x"}'), []);
    assert.deepEqual(parseFileLinks(JSON.stringify([REPORT, { title: 'Bad', url: 'https://example.com/x' }, 'text', SHEET])), [REPORT, SHEET]);
  });

  it('the dashboard opens only https Drive and Docs links', () => {
    assert.equal(fileLinkHref(REPORT.url), REPORT.url);
    assert.equal(fileLinkHref('https://example.com/x'), null);
    assert.equal(fileLinkHref('javascript:alert(1)'), null);
    assert.equal(fileLinkHref('not a url'), null);
  });

  it('tasks, comments and documents carry file links through MCP, get, search, versions and the log', async () => {
    const env = await startService({ adminChannel: false });
    try {
      const owner = (await registerOwner(env)).browser;
      const client = (await connectAgent(env, owner, 'Files platform')).client;
      await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build things.' } });

      type Task = { id: string; rev: number; files: { title: string; url: string }[]; comments?: { body: string; files: { title: string; url: string }[] }[] };
      const created = await call<Task>(client, 'save_task', { title: 'Hand over the report', role: 'dev', claimed_role: 'dev', files: [REPORT, SHEET] });
      assert.deepEqual(created.files, [REPORT, SHEET]);
      const plain = await call<Task>(client, 'save_task', { title: 'No files here', role: 'dev', claimed_role: 'dev' });
      assert.deepEqual(plain.files, []);

      const got = await call<Task>(client, 'get', { type: 'task', id: created.id });
      assert.deepEqual(got.files, [REPORT, SHEET]);

      const found = await call<{ results: { id: string }[] }>(client, 'search', { query: 'Budget', types: ['task'] });
      assert.ok(found.results.some((r) => r.id === created.id), 'search finds a task by a file title');

      // Another edit leaves the files alone; files replaces the list; null clears it.
      const edited = await call<Task>(client, 'save_task', { id: created.id, rev: created.rev, priority: 'high', claimed_role: 'dev' });
      assert.deepEqual(edited.files, [REPORT, SHEET]);
      const replaced = await call<Task>(client, 'save_task', { id: created.id, rev: edited.rev, files: [FOLDER], claimed_role: 'dev' });
      assert.deepEqual(replaced.files, [FOLDER]);
      const same = await call<Task & { unchanged?: boolean }>(client, 'save_task', { id: created.id, rev: replaced.rev, files: [FOLDER], claimed_role: 'dev' });
      assert.equal(same.unchanged, true);

      const updated = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE entity_id = ? AND action = 'task.updated' ORDER BY id DESC LIMIT 1", created.id)!;
      assert.deepEqual(JSON.parse(updated.data).changes.files, { from: { files: 2 }, to: { files: 1 } });
      const versions = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
      const latest = Math.max(...versions.versions.map((v) => v.number));
      const text = await call<{ body: string }>(client, 'versions', { type: 'task', id: created.id, action: 'get', number: latest });
      assert.match(text.body, /files:\nAssets https:\/\/drive\.google\.com\/drive\/folders\/1FoLdErIdExample/);
      const first = await call<{ body: string }>(client, 'versions', { type: 'task', id: plain.id, action: 'get', number: 1 });
      assert.doesNotMatch(first.body, /files:/, 'a task without files keeps its old version text');

      const cleared = await call<Task>(client, 'save_task', { id: created.id, rev: replaced.rev, files: null, claimed_role: 'dev' });
      assert.deepEqual(cleared.files, []);

      // A bad link refuses the whole write and changes nothing.
      await assert.rejects(
        call(client, 'save_task', { id: created.id, rev: cleared.rev, title: 'Renamed', files: [{ title: 'Elsewhere', url: 'https://example.com/report.pdf' }], claimed_role: 'dev' }),
        (e: unknown) => err(e).error === 'invalid' && /Google Drive or Google Docs link/.test(err(e).message),
      );
      assert.equal((await call<{ title: string }>(client, 'get', { type: 'task', id: created.id })).title, 'Hand over the report');

      // A comment carries its own files.
      const comment = await call<{ comment_id: string; files?: unknown }>(client, 'comment_task', { id: created.id, body: 'Report is ready.', files: [REPORT], claimed_role: 'dev' });
      assert.deepEqual(comment.files, [REPORT]);
      await call(client, 'comment_task', { id: created.id, body: 'No attachment.', claimed_role: 'dev' });
      const withComments = await call<Task>(client, 'get', { type: 'task', id: created.id });
      assert.deepEqual(withComments.comments?.map((c) => [c.body, c.files]), [['Report is ready.', [REPORT]], ['No attachment.', []]]);

      // Documents.
      type Doc = { id: string; rev: number; files: { title: string; url: string }[]; version: number };
      const doc = await call<Doc>(client, 'save_document', { title: 'Design notes', body: 'See the deck.', files: [{ title: 'Kickoff deck', url: 'https://docs.google.com/presentation/d/1DeCkExample/edit' }] });
      assert.deepEqual(doc.files, [{ title: 'Kickoff deck', url: 'https://docs.google.com/presentation/d/1DeCkExample/edit' }]);
      assert.deepEqual((await call<Doc>(client, 'get', { type: 'document', id: doc.id })).files, doc.files);
      const docHit = await call<{ results: { id: string }[] }>(client, 'search', { query: 'Kickoff', types: ['document'] });
      assert.ok(docHit.results.some((r) => r.id === doc.id), 'search finds a document by a file title');
      const docFilesOnly = await call<Doc>(client, 'save_document', { id: doc.id, rev: doc.rev, files: [REPORT] });
      assert.deepEqual(docFilesOnly.files, [REPORT]);
      assert.equal(docFilesOnly.version, doc.version, 'a files change is not a new body version');
      const docEvent = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE entity_id = ? AND action = 'document.updated' ORDER BY id DESC LIMIT 1", doc.id)!;
      const docData = JSON.parse(docEvent.data);
      assert.deepEqual(docData.changed, ['files']);
      assert.deepEqual(docData.after.files, [REPORT]);
      assert.equal(docData.before.files[0].title, 'Kickoff deck');
      const docCleared = await call<Doc>(client, 'save_document', { id: doc.id, rev: docFilesOnly.rev, files: [] });
      assert.deepEqual(docCleared.files, []);
      await assert.rejects(
        call(client, 'save_document', { title: 'Bad', body: 'x', files: [{ title: 'Plain', url: 'http://drive.google.com/file/d/1' }] }),
        (e: unknown) => err(e).error === 'invalid' && /https/.test(err(e).message),
      );
    } finally {
      await env.close();
    }
  });

  it('an export keeps file links, writes them to the Markdown files and imports them back', async () => {
    const src = await startService({ adminChannel: false });
    let zip: Uint8Array;
    let taskId: string;
    let docId: string;
    try {
      const owner = (await registerOwner(src)).browser;
      const client = (await connectAgent(src, owner, 'Export platform')).client;
      await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build things.' } });
      taskId = (await call<{ id: string }>(client, 'save_task', { title: 'Exported task', role: 'dev', claimed_role: 'dev', files: [REPORT] })).id;
      await call(client, 'comment_task', { id: taskId, body: 'Sheet attached.', files: [SHEET, { title: 'Notes [draft]', url: FOLDER.url }], claimed_role: 'dev' });
      docId = (await call<{ id: string }>(client, 'save_document', { title: 'Exported doc', body: 'Body.', files: [FOLDER] })).id;
      zip = buildExport(src.svc.db, ensureOwnerMember(src.svc.db).id).zip;
    } finally {
      await src.close();
    }
    const files = unzipSync(zip);
    const taskMd = Object.entries(files).find(([name]) => name.startsWith('tasks/exported-task'))![1];
    assert.match(strFromU8(taskMd), /files: \[\{"title":"Q3 report"/);
    assert.match(strFromU8(taskMd), /- File: \[Budget\]\(https:\/\/docs\.google\.com\/spreadsheets\/d\/1ZyXwVuTsRqPoNm\/edit\)/);
    assert.ok(strFromU8(taskMd).includes('- File: [Notes \\[draft\\]](https://drive.google.com/drive/folders/1FoLdErIdExample)'), 'brackets in a title are escaped');
    const docMd = Object.entries(files).find(([name]) => name.includes('exported-doc'))![1];
    assert.match(strFromU8(docMd), /files: \[\{"title":"Assets"/);

    const dst = await startService({ adminChannel: false });
    try {
      const member = ensureOwnerMember(dst.svc.db);
      importExport(dst.svc.db, member.id, zip);
      assert.deepEqual(parseFileLinks(get<{ files: string }>(dst.svc.db, 'SELECT files FROM task WHERE id = ?', taskId)!.files), [REPORT]);
      assert.deepEqual(parseFileLinks(get<{ files: string }>(dst.svc.db, 'SELECT files FROM task_comment WHERE task_id = ?', taskId)!.files), [SHEET, { title: 'Notes [draft]', url: FOLDER.url }]);
      assert.deepEqual(parseFileLinks(get<{ files: string }>(dst.svc.db, 'SELECT files FROM document WHERE id = ?', docId)!.files), [FOLDER]);
    } finally {
      await dst.close();
    }
  });
  it('an export made before file links imports with empty lists', async () => {
    const src = await startService({ adminChannel: false });
    let zip: Uint8Array;
    let taskId: string;
    try {
      const owner = (await registerOwner(src)).browser;
      const client = (await connectAgent(src, owner, 'Old export platform')).client;
      await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build things.' } });
      taskId = (await call<{ id: string }>(client, 'save_task', { title: 'Old task', role: 'dev', claimed_role: 'dev', files: [REPORT] })).id;
      await call(client, 'comment_task', { id: taskId, body: 'Old comment.', claimed_role: 'dev' });
      await call(client, 'save_document', { title: 'Old doc', body: 'Body.' });
      zip = buildExport(src.svc.db, ensureOwnerMember(src.svc.db).id).zip;
    } finally {
      await src.close();
    }
    // Rewrite the export as an older version would have written it: no files column anywhere.
    const parts = unzipSync(zip);
    const ws = JSON.parse(strFromU8(parts['workspace.json']!));
    for (const table of ['task', 'document', 'task_comment']) for (const row of ws.tables[table] as Record<string, unknown>[]) delete row.files;
    const wsBytes = strToU8(JSON.stringify(ws));
    const manifest = JSON.parse(strFromU8(parts['manifest.json']!)) as { files: Record<string, string> };
    manifest.files['workspace.json'] = createHash('sha256').update(wsBytes).digest('hex');
    const old = zipSync({ ...parts, 'workspace.json': wsBytes, 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)) });

    const dst = await startService({ adminChannel: false });
    try {
      importExport(dst.svc.db, ensureOwnerMember(dst.svc.db).id, old);
      assert.equal(get<{ files: string }>(dst.svc.db, 'SELECT files FROM task WHERE id = ?', taskId)!.files, '[]');
      assert.equal(get<{ n: number }>(dst.svc.db, "SELECT count(*) AS n FROM task_comment WHERE files <> '[]'")!.n, 0);
      assert.equal(get<{ n: number }>(dst.svc.db, "SELECT count(*) AS n FROM document WHERE files <> '[]'")!.n, 0);
    } finally {
      await dst.close();
    }
  });

  it('document rows in a project leave files out, like the body', async () => {
    const env = await startService({ adminChannel: false });
    try {
      const owner = (await registerOwner(env)).browser;
      const client = (await connectAgent(env, owner, 'List platform')).client;
      const project = await call<{ id: string }>(client, 'save_project', { name: 'Launch', slug: 'launch' });
      const doc = await call<{ id: string }>(client, 'save_document', { title: 'Plan', body: 'Body.', attach_to: { type: 'project', id: project.id }, files: [REPORT] });
      const view = await call<{ documents: Record<string, unknown>[] }>(client, 'get', { type: 'project', id: project.id });
      const row = view.documents.find((d) => d.id === doc.id)!;
      assert.equal('files' in row, false);
      assert.equal('body' in row, false);
      assert.deepEqual((await call<{ files: unknown }>(client, 'get', { type: 'document', id: doc.id })).files, [REPORT]);
    } finally {
      await env.close();
    }
  });
});
