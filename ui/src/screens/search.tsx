import { SearchIcon } from '../navigation-icons.tsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, enc } from '../api.ts';
import { ListRow, Section } from '../components.tsx';
import { navigate, useLocation } from '../router.ts';
import {
  SEARCH_ARCHIVED_LABEL,
  SEARCH_CATEGORIES,
  SEARCH_EMPTY_QUERY,
  SEARCH_PLACEHOLDER,
  searchCategory,
  searchGroupCount,
  searchNoResults,
  searchTags,
  searchUrl,
  type SearchCategory,
} from '../search.ts';
import { Alert, Badge, Button, Empty, Page, useData } from '../ui.tsx';
import './search.css';

type Part = { text: string; match: boolean };
type Hit = { id: string; title: string; title_parts?: Part[]; snippet?: string; snippet_parts?: Part[]; status?: string; archived?: boolean;
  /** In a personal project (or a personal project itself): the result carries a "Personal" tag (spec 3.14, #442). */
  personal?: boolean };
type Group = { type: SearchCategory; results: Hit[]; total: number; total_exact: boolean; next_cursor: string | null };
type Results = { groups: Group[] };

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

/**
 * Search (redesign spec 3.14, #290): one query across Tasks, Projects, Documents, Roles, Agents and Routines,
 * each a group with its count. "Show archived" adds archived items, tagged "Archived"; items of a personal
 * project are tagged "Personal" (spec 3 conventions, #442).
 */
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
          <input id="workspace-query" type="search" maxLength={200} ref={input} value={text} placeholder={SEARCH_PLACEHOLDER}
            onInput={(event) => setText(event.currentTarget.value)} />
        </div>
        <Button kind="primary" type="submit">Search</Button>
      </form>
      <label class="workspace-search-archive check">
        <input type="checkbox" checked={archived} onChange={(event) => navigate(searchUrl(query, type, event.currentTarget.checked))} />
        {SEARCH_ARCHIVED_LABEL}
      </label>
      <nav class="workspace-search-filters" aria-label="Search categories">
        <a href={searchUrl(query, '', archived)} aria-current={!type ? 'page' : undefined}>All</a>
        {SEARCH_CATEGORIES.map((category) =>
          <a href={searchUrl(query, category.type, archived)} aria-current={type === category.type ? 'page' : undefined} key={category.type}>{category.label}</a>
        )}
      </nav>
      <h2 ref={heading} tabIndex={-1} class="workspace-search-results-heading">Results</h2>
      {!query ? <Empty>{SEARCH_EMPTY_QUERY}</Empty> :
        search.error && !search.loading ? (
          <div class="stack">
            <Alert>Couldn't load search results. {search.error}</Alert>
            <div><Button onClick={() => void search.reload()}>Try again</Button></div>
          </div>
        ) : search.loading ? (
          <div class="workspace-search-skeletons" role="status" aria-label="Loading results">
            {[1, 2, 3].map((n) => <div key={n} class="workspace-search-skeleton" aria-hidden="true" />)}
          </div>
        ) : !hits ? <Empty>{searchNoResults(query)}</Empty> :
          groups.filter((group) => group.results.length && searchCategory(group.type)).map((group) => {
            const category = searchCategory(group.type)!;
            return (
              <div class="workspace-search-group" key={group.type}>
                <Section
                  level={3}
                  title={category.label}
                  count={searchGroupCount(group.total, group.total_exact)}
                  showAll={group.next_cursor && !type ? { href: searchUrl(query, group.type, archived), label: `See all ${category.label.toLowerCase()}` } : undefined}
                >
                  <ul class="ui-list workspace-search-list">
                    {group.results.map((hit) => {
                      const tags = searchTags(hit);
                      return (
                        <ListRow
                          key={hit.id}
                          href={category.route + enc(hit.id)}
                          title={renderParts(hit.title_parts, hit.title)}
                          meta={hit.snippet ? renderParts(hit.snippet_parts, hit.snippet) : undefined}
                          trailing={tags.length ? tags.map((tag) => <Badge key={tag}>{tag}</Badge>) : undefined}
                        />
                      );
                    })}
                  </ul>
                </Section>
                {type && (group.next_cursor || cursor) && (
                  <div class="workspace-search-pages">
                    {group.next_cursor && (
                      <Button class="workspace-search-more" onClick={() => transition(searchUrl(query, group.type, archived, group.next_cursor!))}>
                        Next results
                      </Button>
                    )}
                    {cursor && <a class="workspace-search-more" href={searchUrl(query, group.type, archived)}>First results</a>}
                  </div>
                )}
              </div>
            );
          })
      }
    </Page>
  );
}
