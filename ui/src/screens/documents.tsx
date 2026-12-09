import { api } from '../api.ts';
import { FilterBar, ListRow, SyncLine } from '../components.tsx';
import { navigate, useLocation } from '../router.ts';
import { SHELL_ICON } from '../shell-icons.ts';
import {
  actorName,
  attachedLabel,
  DOCUMENT_TYPES,
  documentsEmpty,
  documentsFilterCount,
  documentsHref,
  documentsRowHref,
  documentsRowType,
  parseDocumentsFilter,
  type DocumentsFilter,
  type DocumentsRow,
} from '../sync-line.ts';
import { Alert, Badge, Button, Empty, Page, Time, useData } from '../ui.tsx';
import './documents.css';

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

/** "Role instruction · Role: Builder · version 7", "Updated by Ada · Grok, 2 days ago", then the sync warning. */
function RowMeta({ row }: { row: DocumentsRow }) {
  const who = actorName(row.updated_by);
  return (
    <>
      <span class="docs-row-line">
        {documentsRowType(row)} · {attachedLabel(row.attached_to)}
        {row.version > 0 ? ` · version ${row.version}` : ''}
      </span>
      <span class="docs-row-line">
        {who ? <>Updated by {who}, </> : 'Updated '}<Time at={row.updated_at} />
      </span>
      {row.sync_stale && <span class="docs-row-line"><SyncLine doc={row} staleOnly /></span>}
    </>
  );
}

/**
 * Documents (redesign spec 3.11, #443): every text agents work from (working rules, role instructions and
 * documents) in one list, with the Type and Project filters and "Show archived". Each row says what the text is
 * attached to, its version, who changed it last, and warns when an agent's copy has not been synced.
 */
export function DocumentsScreen() {
  const { query } = useLocation();
  const f = parseDocumentsFilter(query);
  // The page address and the API query use the same parameters.
  const list = useData(() => api<{ items: DocumentsRow[] }>(documentsHref(f)), [f.type, f.project, f.archived]);
  const choices = useData(() => api<{ projects: { slug: string; name: string }[] }>('/choices'), []);
  const update = (next: Partial<DocumentsFilter>) => navigate(documentsHref({ ...f, ...next }), true);
  const active = documentsFilterCount(f);
  const projects = choices.data?.projects ?? [];
  // A project picked in the address that is no longer offered (archived) still shows as chosen.
  const projectChoices = f.project && !projects.some((p) => p.slug === f.project) ? [...projects, { slug: f.project, name: f.project }] : projects;
  const rows = list.data?.items ?? [];
  const empty = documentsEmpty(f, rows);
  return (
    <Page
      title="Documents"
      header="documents"
      actions={
        <Button kind="primary" onClick={() => navigate('/documents/new')}>
          New document
        </Button>
      }
    >
      <FilterBar label="Document filters" active={active}>
        <select aria-label="Type" value={f.type} onChange={(e) => update({ type: e.currentTarget.value as DocumentsFilter['type'] })}>
          {DOCUMENT_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
        <select aria-label="Project" value={f.project} onChange={(e) => update({ project: e.currentTarget.value })}>
          <option value="">All projects</option>
          {projectChoices.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
        </select>
        <label class="check">
          <input type="checkbox" checked={f.archived} onChange={(e) => update({ archived: e.currentTarget.checked })} />
          Show archived
        </label>
        {active > 0 && (
          <button type="button" class="linkish docs-clear-filters" onClick={() => update({ type: 'all', project: '', archived: false })}>
            Clear filters
          </button>
        )}
      </FilterBar>

      {list.error ? (
        <>
          <Alert kind="error">Couldn't load documents. {list.error}</Alert>
          <Button onClick={() => void list.reload()}>Try again</Button>
        </>
      ) : !list.data ? (
        <div class="docs-skeletons" role="status" aria-label="Loading documents">
          {[1, 2, 3, 4, 5].map((n) => <div key={n} class="docs-skeleton" aria-hidden="true" />)}
        </div>
      ) : rows.length === 0 ? (
        <Empty>{empty}</Empty>
      ) : (
        <>
          <ul class="ui-list docs-list" aria-label="Documents">
            {rows.map((row) => (
              <ListRow
                key={`${row.type}:${row.id}`}
                href={documentsRowHref(row)}
                icon={<Glyph d={row.type === 'document' ? SHELL_ICON.reading : SHELL_ICON.rules} />}
                title={row.title}
                meta={<RowMeta row={row} />}
                trailing={row.archived ? <Badge>Archived</Badge> : undefined}
              />
            ))}
          </ul>
          {empty && <Empty>{empty}</Empty>}
        </>
      )}
    </Page>
  );
}
