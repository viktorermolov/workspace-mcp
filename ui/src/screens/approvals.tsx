import { useEffect } from 'preact/hooks';
import { api, enc } from '../api.ts';
import { navigate, useLocation } from '../router.ts';
import { Alert, Button, Empty, Page, useData } from '../ui.tsx';
import { ChangesFeedPanel, useChangesFeed } from './content.tsx';
import { CommentCard, type ReviewComment } from './reviews.tsx';
import './approvals.css';

const filters = ['waiting', 'open', 'answered', 'resolved', 'all'] as const;
type ReviewFilter = (typeof filters)[number];

function reviewFilter(value: string | null): ReviewFilter {
  return filters.find((f) => f === value) ?? 'waiting';
}

export function LegacyReviewsRedirect() {
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    query.delete('tab');
    const search = query.toString();
    navigate(`/changes${search ? `?${search}` : ''}${location.hash}`, true);
  }, []);
  return <p class="muted loading" role="status">Opening approvals…</p>;
}

export function ApprovalsScreen({ onReviewed }: { onReviewed?: () => void }) {
  const { query } = useLocation();
  const fragment = location.hash.slice(1);
  const tab = query.get('tab');
  const changesTab = tab === 'changes' || tab === 'feed' || fragment.startsWith('change-');
  const reviewsQuery = new URLSearchParams(query);
  reviewsQuery.delete('tab');

  return (
    <Page title="Approvals">
      <div class="approvals">
        <nav class="approvals-tabs" aria-label="Approvals views">
          <a href={reviewsQuery.size ? `/changes?${reviewsQuery}` : '/changes'} aria-current={!changesTab ? 'page' : undefined}>Reviews</a>
          <a href="/changes?tab=changes" aria-current={changesTab ? 'page' : undefined}>Changes</a>
        </nav>
        {changesTab ? <Changes fragment={fragment} onReviewed={onReviewed} /> : (
          <Reviews filter={reviewFilter(query.get('status'))} fragment={fragment} onReviewed={onReviewed} />
        )}
      </div>
    </Page>
  );
}

function Changes({ fragment, onReviewed }: { fragment: string; onReviewed?: () => void }) {
  const feed = useChangesFeed();
  return (
    <>
      <h2>Unreviewed changes</h2>
      <ChangesFeedPanel feed={feed} onReviewed={onReviewed} />
      {fragment.startsWith('change-') && <ScrollToItem id={fragment} ready={Boolean(feed.data)} />}
    </>
  );
}

function ScrollToItem({ id, ready }: { id: string; ready: boolean }) {
  useEffect(() => {
    if (id && ready) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, [id, ready]);
  return null;
}

function Reviews({ filter, fragment, onReviewed }: {
  filter: ReviewFilter;
  fragment: string;
  onReviewed?: () => void;
}) {
  const status = filter === 'waiting' ? 'open,answered' : filter;
  // A permalink still opens the requested thread when it is off-page or has since been resolved.
  const selected = fragment && !fragment.startsWith('change-') ? fragment : '';
  const list = useData<{ comments: ReviewComment[]; linked: ReviewComment | null; linkError?: string }>(async () => {
    const page = await api<{ comments: ReviewComment[]; total: number }>(`/reviews?status=${enc(status)}&limit=100`);
    if (!selected || page.comments.some((c) => c.id === selected)) return { ...page, linked: null };
    try {
      const linked = await api<ReviewComment>(`/reviews/${enc(selected)}`);
      return { ...page, linked };
    } catch (e) {
      return { ...page, linked: null, linkError: e instanceof Error ? e.message : String(e) };
    }
  }, [status, selected]);
  const loaded = Boolean(list.data && !list.loading && !list.error);
  const reviewComments = list.data?.comments ?? [];
  const visibleComments = list.data?.linked ? [list.data.linked, ...reviewComments] : reviewComments;
  const changed = async () => {
    await list.reload();
    onReviewed?.();
  };
  return (
    <div class="stack approvals-reviews">
      <section aria-labelledby="approval-reviews" aria-busy={list.loading}>
        <h2 id="approval-reviews">Reviews</h2>
        <nav class="approvals-filters" aria-label="Review status">
          {filters.map((f) => (
            <a key={f} href={f === 'waiting' ? '/changes' : `/changes?status=${f}`} aria-current={filter === f ? 'page' : undefined}>
              {f === 'waiting' ? 'Waiting' : f[0].toUpperCase() + f.slice(1)}
            </a>
          ))}
        </nav>
        {list.error && (
          <div class="stack"><Alert kind="error">{list.error}</Alert><div><Button busy={list.loading} onClick={list.reload}>Try again</Button></div></div>
        )}
        {list.loading && !list.data && !list.error && (
          <div class="approvals-skeleton" role="status" aria-label="Loading reviews"><span /><span /><span /></div>
        )}
        {/* Keep keyed cards mounted while a filter or action refreshes the list. A surviving thread
            retains its reply draft and focus, whether included directly or through a permalink. */}
        {list.data && (
          <>
            {loaded && list.data.linkError && <Alert kind="error">{list.data.linkError}</Alert>}
            <div class="review-list">
              {visibleComments.map((c) => <CommentCard key={c.id} c={c} onChanged={changed} />)}
            </div>
            {loaded && !visibleComments.length && filter !== 'waiting' && <Empty>No review comments in this filter.</Empty>}
            <ScrollToItem id={selected} ready={loaded} />
          </>
        )}
      </section>
      {loaded && !list.data?.linkError && !visibleComments.length && filter === 'waiting' && (
        <Empty>Nothing needs a decision.</Empty>
      )}
    </div>
  );
}
