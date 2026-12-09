import { SearchIcon } from '../navigation-icons.tsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, enc } from '../api.ts';
import { navigate, useLocation } from '../router.ts';
import { Alert, Badge, Button, Empty, Loading, Page, useData } from '../ui.tsx';
import './search.css';

const categories = {
  task: { label: 'Tasks', route: '/tasks/' },
  document: { label: 'Documents', route: '/documents/' },
  role: { label: 'Roles', route: '/roles/' },
  agent: { label: 'Agents', route: '/agents/' },
  project: { label: 'Projects', route: '/projects/' },
  routine: { label: 'Routines', route: '/routines/' },
};
type Category = keyof typeof categories;
type Part = { text: string; match: boolean };
type Hit = { id: string; title: string; title_parts?: Part[]; snippet?: string; snippet_parts?: Part[]; status?: string; archived?: boolean;
  /** In a personal project (or a personal project itself): the result carries a "Personal" tag (spec 3.14, #442). */
  personal?: boolean };
type Group = { type: Category; results: Hit[]; total: number; total_exact: boolean; next_cursor: string | null };
type Results = { groups: Group[] };

function searchUrl(query: string, type = '', archived = false, cursor?: string): string {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (type) params.set('type', type);
  if (archived) params.set('archived', '1');
  if (cursor) params.set('cursor', cursor);
  return '/search' + (params.size ? '?' + params : '');
}

export function SearchShortcut() {
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      if (location.pathname !== '/search') navigate('/search');
      else document.getElementById('workspace-query')?.focus();
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, []);
  return null;
}

function renderParts(parts: Part[] | undefined, fallback: string) {
  return parts ? parts.map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : part.text) : fallback;
}

export function SearchScreen() {
  const { query: params } = useLocation();
  const query = params.get('q') ?? '';
  const type = params.get('type') ?? '';
  const cursor = params.get('cursor') ?? undefined;
  const archived = params.get('archived') === '1';
  const [text, setText] = useState(query);
  const input = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pagination = useRef(false);
  const search = useData<Results>(
    () => query ? api('/workspace-search' + searchUrl(query, type, archived, cursor).slice('/search'.length)) : Promise.resolve({ groups: [] }),
    [query, type, archived, cursor],
  );

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { setText(query); }, [query]);
  useEffect(() => {
    if (!search.loading && pagination.current) {
      pagination.current = false;
      heading.current?.focus();
    }
  }, [search.loading]);

  const groups = search.loading || search.error ? [] : (search.data?.groups ?? []);
  const hits = groups.some((group) => group.results.length > 0);
  const transition = (href: string) => {
    pagination.current = true;
    navigate(href);
  };
  return (
    <Page title="Search" header="search">
      <p class="muted">Find tasks, documents, roles, agents, projects and routines across your workspace.</p>
      <form class="workspace-search-form" role="search" aria-label="Workspace search" onSubmit={(event) => {
        event.preventDefault();
        const next = searchUrl(text.trim(), type, archived);
        if (next === location.pathname + location.search) {
          if (search.error) void search.reload();
        } else navigate(next);
      }}>
        <label for="workspace-query" class="workspace-search-label">Search workspace</label>
        <div class="workspace-search-input">
          <SearchIcon />
          <input id="workspace-query" type="search" maxLength={200} ref={input} value={text} placeholder="Search your workspace"
            onInput={(event) => setText(event.currentTarget.value)} />
        </div>
        <Button kind="primary" type="submit">Search</Button>
      </form>
      <label class="workspace-search-archive check">
        <input type="checkbox" checked={archived} onChange={(event) => navigate(searchUrl(query, type, event.currentTarget.checked))} />
        Include archived
      </label>
      <nav class="workspace-search-filters" aria-label="Search categories">
        <a href={searchUrl(query, '', archived)} aria-current={!type ? 'page' : undefined}>All</a>
        {(Object.keys(categories) as Category[]).map((category) =>
          <a href={searchUrl(query, category, archived)} aria-current={type === category ? 'page' : undefined} key={category}>{categories[category].label}</a>
        )}
      </nav>
      <h2 ref={heading} tabIndex={-1} class="workspace-search-results-heading">Results</h2>
      {!query ? <Empty>Enter a word or number to search.</Empty> :
        search.error && !search.loading ? (
          <div class="stack">
            <Alert>{search.error}</Alert>
            <Button onClick={() => void search.reload()}>Try again</Button>
          </div>
        ) : (
          <Loading loading={search.loading}>
            {!search.loading && (!hits ? <Empty>No results found.</Empty> :
              groups.filter((group) => group.results.length).map((group) => (
                <section class="workspace-search-group" aria-label={categories[group.type].label} key={group.type}>
                  <h3>{categories[group.type].label} <span class="muted">({group.total}{group.total_exact ? '' : '+'})</span></h3>
                  <ul class="workspace-search-list">
                    {group.results.map((hit) => (
                      <li key={hit.id}>
                        <a href={categories[group.type].route + enc(hit.id)}>
                          <strong>{renderParts(hit.title_parts, hit.title)}</strong>
                          {hit.personal && <Badge>Personal</Badge>}
                          {hit.archived && <Badge>Archived</Badge>}
                          {hit.snippet && <span class="muted">{renderParts(hit.snippet_parts, hit.snippet)}</span>}
                        </a>
                      </li>
                    ))}
                  </ul>
                  {group.next_cursor && (!type ? (
                    <a class="workspace-search-more" href={searchUrl(query, group.type, archived)}>See all {categories[group.type].label.toLowerCase()}</a>
                  ) : (
                    <Button class="workspace-search-more" onClick={() => transition(searchUrl(query, group.type, archived, group.next_cursor!))}>
                      Next results
                    </Button>
                  ))}
                  {cursor && <a class="workspace-search-more" href={searchUrl(query, group.type, archived)}>First results</a>}
                </section>
              ))
            )}
          </Loading>
        )
      }
    </Page>
  );
}
