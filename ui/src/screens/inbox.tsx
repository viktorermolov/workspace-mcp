import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { Section } from '../components.tsx';
import { FileLinks, type FileLink } from '../file-links.tsx';
import { inboxChanged } from '../inbox-events.ts';
import { Alert, Button, Empty, Page, Time, useAction, useData } from '../ui.tsx';
import { entityHref } from './content.tsx';
import { CommentCard, type ReviewComment } from './reviews.tsx';
import './inbox.css';

/**
 * Inbox (redesign spec 3.2, #370): everything waiting for the owner on one page, in fixed sections, from one
 * request (`GET /api/owner/inbox`). "Needs you" is exactly what the badge counts (spec 2.5); Blocked tasks,
 * Waiting on agents and Other changes are listed but not counted. Resolved threads have their own page.
 */

interface Origin { agent: string | null; name: string | null; platform: string | null; role: string | null }

interface InboxTask {
  id: string;
  title: string;
  status: string;
  project: string | null;
  project_name: string | null;
  from: Origin | null;
  waiting_since: string | null;
  updated_at: string;
  description?: string;
  blocking_reason?: string;
  latest_agent_comment?: {
    id: string;
    body: string;
    files: FileLink[];
    agent: string | null;
    agent_name: string | null;
    connection_name: string | null;
    created_at: string;
  } | null;
}

interface Change {
  id: number;
  at: string;
  by: string;
  agent: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string;
  version: number | null;
}

interface Part<T> { total: number; items: T[] }

export interface InboxData {
  count: number;
  needs_you: {
    tasks_for_you: Part<InboxTask>;
    task_replies: Part<InboxTask>;
    review_replies: Part<ReviewComment>;
    rule_changes: Part<Change>;
  };
  blocked_tasks: Part<InboxTask>;
  waiting_on_agents: { tasks: Part<InboxTask>; review_threads: Part<ReviewComment> };
  other_changes: Part<Change> & { seen_up_to: number };
}

/** Rows a section shows before "Show all {N}" (spec 3.2). */
const SHOWN = 10;

/** "Ada · Grok": the agent's name, then its platform. */
function agentLabel(name: string | null | undefined, slug: string | null | undefined, platform: string | null | undefined): string {
  const who = name || slug || 'An agent';
  return platform ? `${who} · ${platform}` : who;
}

/** Shows the first ten items, and "Show all {N}" expands the list in place. */
function Expandable<T>({ part, render }: { part: Part<T>; render: (items: T[]) => ComponentChildren }) {
  const [all, setAll] = useState(false);
  const items = all ? part.items : part.items.slice(0, SHOWN);
  const hidden = part.total - items.length;
  return (
    <>
      {render(items)}
      {!all && part.total > SHOWN && (
        <Button kind="quiet" class="inbox-show-all" onClick={() => setAll(true)}>Show all {part.total}</Button>
      )}
      {all && hidden > 0 && <p class="muted small inbox-more">The {items.length} longest waiting are shown.</p>}
    </>
  );
}

type RowKind = 'for_you' | 'reply' | 'blocked' | 'waiting';

function TaskRow({ t, kind, onChanged }: { t: InboxTask; kind: RowKind; onChanged: () => void }) {
  const act = useAction();
  const titleId = useId();
  const c = t.latest_agent_comment ?? null;
  const commenter = c ? agentLabel(c.agent_name, c.agent, c.connection_name) : null;
  const creator = t.from ? agentLabel(t.from.name, t.from.agent, t.from.platform) : null;
  const who = kind === 'reply'
    ? (commenter ? `Reply from ${commenter}` : null)
    : kind === 'for_you' ? (creator ? `From ${creator}` : commenter ? `Reply from ${commenter}` : null)
    : creator ? `From ${creator}` : null;
  const text = kind === 'blocked' ? t.blocking_reason : (c?.body || t.description);
  // Rows that wait on the owner open the conversation with the composer focused (spec 3.2, 3.6).
  const conversation = kind === 'for_you' || kind === 'reply';
  const href = `/tasks/${enc(t.id)}${conversation ? '#conversation' : ''}`;
  const markRead = () =>
    act.run(async () => {
      // Read up to the comment this row shows: one that arrived since stays unread (#446).
      await post(`/tasks/${enc(t.id)}/read`, { up_to: c?.id ?? null });
      inboxChanged();
      onChanged();
    });
  return (
    <li class="inbox-row">
      <a class="inbox-row-link" href={href}>
        <strong id={titleId}>{t.title}</strong>
        <span class="inbox-row-meta">
          {t.project_name && <span>{t.project_name}</span>}
          {who && <span>{who}</span>}
          <Time at={kind === 'blocked' ? t.updated_at : (t.waiting_since ?? t.updated_at)} />
        </span>
        {text && <span class="inbox-excerpt">{kind === 'blocked' ? `Blocked: ${text}` : text}</span>}
      </a>
      {(c?.files?.length || conversation) ? (
        <div class="inbox-row-foot">
          {c && <FileLinks files={c.files} label={null} />}
          {conversation && (
            <Button class="inbox-read" busy={act.busy} aria-describedby={titleId} onClick={() => void markRead()}>Mark as read</Button>
          )}
        </div>
      ) : null}
      {act.error && <Alert>{act.error}</Alert>}
    </li>
  );
}

function TaskList({ part, kind, onChanged }: { part: Part<InboxTask>; kind: RowKind; onChanged: () => void }) {
  return (
    <Expandable part={part} render={(items) => (
      <ul class="inbox-list">{items.map((t) => <TaskRow key={t.id} t={t} kind={kind} onChanged={onChanged} />)}</ul>
    )} />
  );
}

function ThreadList({ part, onChanged }: { part: Part<ReviewComment>; onChanged: () => void }) {
  return (
    <Expandable part={part} render={(items) => (
      <div class="review-list inbox-threads">{items.map((c) => <CommentCard key={c.id} c={c} onChanged={onChanged} compact />)}</div>
    )} />
  );
}

/** The history page of a versioned item, where its line-by-line difference is shown. */
function compareHref(c: Change): string | null {
  if (c.entity_type === 'rules') return c.entity_id ? `/history/rules/${enc(c.entity_id)}` : '/history/rules';
  if (c.entity_type === 'role' && c.entity_id) return `/history/role/${enc(c.entity_id)}`;
  return null;
}

function ChangeRow({ c, diff = false }: { c: Change; diff?: boolean }) {
  const href = entityHref(c.entity_type, c.entity_id);
  const compare = diff ? compareHref(c) : null;
  return (
    <li class="inbox-change" id={`change-${c.id}`}>
      <span class="inbox-change-summary">{href ? <a href={href}>{c.summary}</a> : c.summary}</span>
      <span class="inbox-row-meta"><span>{c.by}</span><Time at={c.at} /></span>
      {compare && <a class="inbox-change-diff" href={compare}>See what changed</a>}
    </li>
  );
}

function MarkAllSeen({ data, onChanged }: { data: InboxData; onChanged: () => void }) {
  const act = useAction();
  const rules = data.needs_you.rule_changes.total;
  const all = data.other_changes.total + rules;
  const mark = () => {
    const question = `Mark all ${all} ${all === 1 ? 'change' : 'changes'} as seen?${rules
      ? ` This includes ${rules} ${rules === 1 ? 'change' : 'changes'} to rules and instructions.` : ''}`;
    if (!confirm(question)) return;
    void act.run(async () => {
      // Up to the newest change when the Inbox was read, so one that arrived since stays unseen.
      await post('/changes/reviewed', { up_to: data.other_changes.seen_up_to });
      inboxChanged();
      onChanged();
    });
  };
  return (
    <>
      <Button class="inbox-mark-all" busy={act.busy} onClick={mark}>Mark all changes as seen</Button>
      {act.error && <Alert>{act.error}</Alert>}
    </>
  );
}

function OtherChanges({ data, onChanged }: { data: InboxData; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const part = data.other_changes;
  const listId = useId();
  const n = part.total;
  return (
    <Section id="changes" title="Other changes" count={n} class="inbox-section">
      <button type="button" class="inbox-summary" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((v) => !v)}>
        <span>{n} other {n === 1 ? 'change' : 'changes'} by agents since you last looked</span>
        <span class="inbox-summary-mark" aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div id={listId}>
          <ul class="inbox-changes">{part.items.map((c) => <ChangeRow key={c.id} c={c} />)}</ul>
          {n > part.items.length && (
            <p class="muted small inbox-more">The {part.items.length} newest are shown. <a href="/log">Activity</a> lists every change.</p>
          )}
        </div>
      )}
      <MarkAllSeen data={data} onChanged={onChanged} />
    </Section>
  );
}

function WaitingOnAgents({ data, onChanged, expand }: { data: InboxData; onChanged: () => void; expand: boolean }) {
  const [open, setOpen] = useState(expand);
  useEffect(() => {
    if (expand) setOpen(true);
  }, [expand]);
  const { tasks, review_threads: threads } = data.waiting_on_agents;
  const listId = useId();
  return (
    <Section title="Waiting on agents" count={tasks.total + threads.total} class="inbox-section">
      <button type="button" class="inbox-summary" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((v) => !v)}>
        <span>{open ? 'Hide' : 'Show'} what agents still have to answer</span>
        <span class="inbox-summary-mark" aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div id={listId} class="inbox-waiting">
          {tasks.total > 0 && <TaskList part={tasks} kind="waiting" onChanged={onChanged} />}
          {threads.total > 0 && <ThreadList part={threads} onChanged={onChanged} />}
        </div>
      )}
    </Section>
  );
}

function InboxSkeleton() {
  return <div class="inbox-skeleton" role="status" aria-label="Loading inbox"><span /><span /><span /></div>;
}

/** A review thread opened by its address (`/inbox#rc_…`) that no section lists, such as an agent's own open thread or a resolved one. */
function useLinkedThread(fragment: string, data: InboxData | undefined) {
  const listed = data ? [...data.needs_you.review_replies.items, ...data.waiting_on_agents.review_threads.items].some((c) => c.id === fragment) : true;
  const wanted = fragment.startsWith('rc_') && !listed;
  return useData<ReviewComment | null>(() => (wanted ? api<ReviewComment>(`/reviews/${enc(fragment)}`) : Promise.resolve(null)), [fragment, wanted]);
}

export function InboxScreen({ onChanged }: { onChanged?: () => void }) {
  const inbox = useData(() => api<InboxData>('/inbox'));
  const data = inbox.data;
  const fragment = location.hash.slice(1);
  const linked = useLinkedThread(fragment, data);
  const reload = () => {
    void inbox.reload();
    onChanged?.();
  };
  const ready = Boolean(data) && !linked.loading;
  useEffect(() => {
    if (ready && fragment) document.getElementById(fragment)?.scrollIntoView({ block: 'start' });
  }, [ready, fragment]);

  const needs = data?.needs_you;
  const waitingTotal = data ? data.waiting_on_agents.tasks.total + data.waiting_on_agents.review_threads.total : 0;
  const empty = data && data.count === 0 && data.blocked_tasks.total === 0 && waitingTotal === 0 && data.other_changes.total === 0;
  const waitingLinked = Boolean(data?.waiting_on_agents.review_threads.items.some((c) => c.id === fragment));

  return (
    <Page title="Inbox" header="inbox">
      <div class="inbox">
        {inbox.error && (
          <div class="stack">
            <Alert kind="error">Couldn't load the inbox. {inbox.error}</Alert>
            <div><Button busy={inbox.loading} onClick={() => void inbox.reload()}>Try again</Button></div>
          </div>
        )}
        {!data && !inbox.error && <InboxSkeleton />}
        {linked.data && (
          <Section title="Linked thread" class="inbox-section">
            <div class="review-list inbox-threads"><CommentCard c={linked.data} onChanged={() => { void linked.reload(); reload(); }} compact /></div>
          </Section>
        )}
        {linked.error && <Alert kind="error">{linked.error}</Alert>}
        {empty && (
          <Empty>Nothing is waiting for you. Agents' questions, replies to your comments and changes to rules will appear here.</Empty>
        )}
        {data && needs && !empty && (
          <>
            <section class="inbox-group" aria-labelledby="inbox-needs-you">
              <header class="inbox-group-head">
                <h2 id="inbox-needs-you">Needs you</h2>
                <span class="ui-section-count">{data.count}</span>
              </header>
              {data.count === 0 && <p class="muted inbox-none">Nothing is waiting for you.</p>}
              {needs.tasks_for_you.total > 0 && (
                <Section level={3} title="Tasks for you" count={needs.tasks_for_you.total} class="inbox-section">
                  <TaskList part={needs.tasks_for_you} kind="for_you" onChanged={reload} />
                </Section>
              )}
              {needs.task_replies.total > 0 && (
                <Section level={3} title="Replies on tasks" count={needs.task_replies.total} class="inbox-section">
                  <TaskList part={needs.task_replies} kind="reply" onChanged={reload} />
                </Section>
              )}
              {needs.review_replies.total > 0 && (
                <Section level={3} title="Replies to your comments" count={needs.review_replies.total} class="inbox-section">
                  <ThreadList part={needs.review_replies} onChanged={reload} />
                </Section>
              )}
              {needs.rule_changes.total > 0 && (
                <Section level={3} title="Changes to rules and instructions" count={needs.rule_changes.total} class="inbox-section">
                  <Expandable part={needs.rule_changes} render={(items) => (
                    <ul class="inbox-changes">{items.map((c) => <ChangeRow key={c.id} c={c} diff />)}</ul>
                  )} />
                  {/* With no other changes, the Other changes section is hidden: its one button lives here. */}
                  {data.other_changes.total === 0 && <MarkAllSeen data={data} onChanged={reload} />}
                </Section>
              )}
            </section>
            {data.blocked_tasks.total > 0 && (
              <Section title="Blocked tasks" count={data.blocked_tasks.total} class="inbox-section">
                <TaskList part={data.blocked_tasks} kind="blocked" onChanged={reload} />
              </Section>
            )}
            {waitingTotal > 0 && <WaitingOnAgents data={data} onChanged={reload} expand={waitingLinked} />}
            {data.other_changes.total > 0 && <OtherChanges data={data} onChanged={reload} />}
          </>
        )}
        {data && <p class="inbox-resolved-link"><a href="/inbox/resolved">Resolved threads</a></p>}
      </div>
    </Page>
  );
}

/** `/inbox/resolved`: review threads the owner resolved, oldest first, each with Reopen. */
export function ResolvedThreadsScreen({ onChanged }: { onChanged?: () => void }) {
  const list = useData(() => api<{ comments: ReviewComment[]; total: number }>('/reviews?status=resolved&limit=100'));
  const [more, setMore] = useState<ReviewComment[]>([]);
  const older = useAction();
  const fragment = location.hash.slice(1);
  const ready = Boolean(list.data);
  useEffect(() => {
    if (ready && fragment) document.getElementById(fragment)?.scrollIntoView({ block: 'start' });
  }, [ready, fragment]);
  const changed = () => {
    setMore([]);
    void list.reload();
    inboxChanged();
    onChanged?.();
  };
  const items = [...(list.data?.comments ?? []), ...more];
  const showMore = () =>
    older.run(async () => {
      const page = await api<{ comments: ReviewComment[] }>(`/reviews?status=resolved&limit=100&offset=${items.length}`);
      setMore((prev) => [...prev, ...page.comments]);
    });
  return (
    <Page title="Resolved threads" back="/inbox">
      <div class="inbox">
        {list.error && (
          <div class="stack">
            <Alert kind="error">Couldn't load resolved threads. {list.error}</Alert>
            <div><Button busy={list.loading} onClick={() => void list.reload()}>Try again</Button></div>
          </div>
        )}
        {!list.data && !list.error && <InboxSkeleton />}
        {list.data && !items.length && <Empty>No resolved threads yet. Threads you resolve in Inbox are kept here.</Empty>}
        {items.length > 0 && (
          <div class="review-list inbox-threads">{items.map((c) => <CommentCard key={c.id} c={c} onChanged={changed} compact />)}</div>
        )}
        {older.error && <Alert>{older.error}</Alert>}
        {list.data && list.data.total > items.length && (
          <Button kind="quiet" busy={older.busy} onClick={() => void showMore()}>Show more</Button>
        )}
      </div>
    </Page>
  );
}
