import { api, searchAll } from '../api.ts';
import {
  buildHubRows,
  HUB_FILTERS,
  hubFilterHref,
  parseHubFilter,
  roleTitleFromSearch,
  type HubDocument,
  type HubFilter,
  type HubRole,
  type HubRulesSet,
  type HubRow,
} from '../documents-hub.ts';
import { navigate, useLocation } from '../router.ts';
import { SHELL_ICON } from '../shell-icons.ts';
import { Alert, Button, Empty, Page, Time, useData } from '../ui.tsx';
import './documents.css';
import './overview.css';
import './routines.css';

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

function rowIcon(kind: HubRow['kind']) {
  return kind === 'document' ? SHELL_ICON.reading : SHELL_ICON.rules;
}

function RowMeta({ row }: { row: HubRow }) {
  // Meta uses only fields already on the list row (no N+1). Search documents: time only.
  // Rules sets expose version + updated_at → `v{n} · <Time>` (PM 02.12).
  if (!row.updated_at && row.version == null) return null;
  return (
    <span class="small muted docs-hub-meta">
      {row.version != null ? <>v{row.version}{row.updated_at ? ' · ' : ''}</> : null}
      {row.updated_at ? <Time at={row.updated_at} /> : null}
    </span>
  );
}

function emptyCopy(filter: HubFilter): string {
  if (filter === 'documents') return 'No documents yet.';
  if (filter === 'rules') return 'No rules sets yet.';
  if (filter === 'instructions') return 'No role instructions yet.';
  return 'No documents or rules yet.';
}

export function DocumentsHubScreen() {
  const { query } = useLocation();
  const filter = parseHubFilter(query.get('filter'));
  const archived = query.get('archived') === '1';

  const docs = useData(
    () => searchAll<HubDocument>(`/search?type=document${archived ? '&archived=1' : ''}`),
    [archived],
  );
  const rules = useData(() => api<{ sets?: HubRulesSet[] }>('/entity/rules'));
  const choices = useData(() => api<{ roles: { slug: string; name: string }[] }>('/choices'), []);
  const archivedRoles = useData(
    () => (archived
      ? searchAll<{ id: string; title: string; updated_at: string }>(`/search?type=role&archived=1`)
      : Promise.resolve({ results: [] as { id: string; title: string; updated_at: string }[] })),
    [archived],
  );

  const loading = docs.loading || rules.loading || choices.loading || (archived && archivedRoles.loading);
  const error = docs.error || rules.error || choices.error || (archived ? archivedRoles.error : null);
  const reload = () => {
    void docs.reload();
    void rules.reload();
    void choices.reload();
    if (archived) void archivedRoles.reload();
  };

  const roles: HubRole[] = archived
    ? (archivedRoles.data?.results ?? []).map((r) => {
        const parsed = roleTitleFromSearch(r.title);
        return {
          id: r.id,
          slug: parsed.slug ?? r.id,
          name: parsed.name,
          updated_at: r.updated_at,
        };
      })
    : (choices.data?.roles ?? []).map((r) => ({ slug: r.slug, name: r.name }));

  const ready = !!docs.data && !!rules.data && !!choices.data && (!archived || !!archivedRoles.data);
  const rows = ready
    ? buildHubRows({
        filter,
        includeArchived: archived,
        documents: docs.data!.results,
        rules: rules.data!.sets ?? [],
        roles,
      })
    : [];

  const setArchived = (next: boolean) => navigate(hubFilterHref(filter, next), true);

  return (
    <Page
      title="Documents & rules"
      header="documents"
      actions={
        <Button kind="primary" onClick={() => navigate('/documents/new')}>
          New document
        </Button>
      }
    >
      <div class="docs-hub-toolbar">
        <div class="segmented docs-hub-filters" role="group" aria-label="Documents and rules filter">
          {HUB_FILTERS.map((item) => {
            const on = filter === item.id;
            return (
              <a
                key={item.id}
                href={hubFilterHref(item.id, archived)}
                class={on ? 'on' : undefined}
                aria-current={on ? 'page' : undefined}
              >
                {item.label}
              </a>
            );
          })}
        </div>
        <label class="check">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived((e.target as HTMLInputElement).checked)}
          />{' '}
          include archived
        </label>
      </div>

      {loading && !ready ? (
        <div class="docs-hub-skeletons" role="status" aria-label="Loading documents and rules">
          {[1, 2, 3, 4, 5].map((n) => <div key={n} class="overview-skeleton docs-hub-skeleton" aria-hidden="true" />)}
        </div>
      ) : error ? (
        <>
          <Alert kind="error">{error}</Alert>
          <Button onClick={() => void reload()}>Try again</Button>
        </>
      ) : rows.length === 0 ? (
        <Empty>{emptyCopy(filter)}</Empty>
      ) : (
        <ul class="list docs-hub-list">
          {rows.map((row) => (
            <li key={row.key}>
              <a class="docs-hub-row" href={row.href}>
                <span class="routine-row-icon" aria-hidden="true"><Glyph d={rowIcon(row.kind)} /></span>
                <span class="docs-hub-copy">
                  <strong>{row.title}</strong>
                  <RowMeta row={row} />
                </span>
                <span class="overview-chevron" aria-hidden="true">›</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
