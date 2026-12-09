import type { ComponentChildren } from 'preact';
import { api } from '../api.ts';
import { useLocation } from '../router.ts';
import { Loading, Page, useData } from '../ui.tsx';

export function BrowsePage<T>({ title, back, endpoint, render }: {
  title: string;
  back: string;
  endpoint: string;
  render: (items: T[]) => ComponentChildren;
}) {
  const { path, query } = useLocation();
  const value = Number(query.get('offset'));
  const offset = Number.isSafeInteger(value) && value > 0 ? value : 0;
  const data = useData(() => api<{ name: string; items: T[]; previous_offset: number | null; next_offset: number | null }>(
    endpoint + (endpoint.includes('?') ? '&' : '?') + 'offset=' + offset), [endpoint, offset]);
  const href = (next: number) => {
    const params = new URLSearchParams(query);
    if (next) params.set('offset', String(next));
    else params.delete('offset');
    return params.size ? `${path}?${params}` : path;
  };
  return <Page title={data.data ? `${title} · ${data.data.name}` : title} back={{ href: back, label: data.data?.name }}>
    <Loading error={data.error} loading={data.loading}>
      {data.data && <>
        {render(data.data.items)}
        <nav aria-label="Pages" class="row">
          {data.data.previous_offset != null && <a class="btn btn-default" href={href(data.data.previous_offset)}>Previous page</a>}
          {data.data.next_offset != null && <a class="btn btn-default" href={href(data.data.next_offset)}>Next page</a>}
        </nav>
      </>}
    </Loading>
  </Page>;
}
