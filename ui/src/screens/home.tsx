import './home.css';
import { useRef, useState } from 'preact/hooks';
import { api, enc } from '../api.ts';
import type { InboxData, InboxTask } from './inbox.tsx';
import { taskRowAgent } from '../agent-label.ts';
import { Section } from '../components.tsx';
import {
  boardIsEmpty,
  deliveryFact,
  fromLine,
  stuckFlagWords,
  stuckSummary,
  whoWords,
  type AgentName,
  type Board,
  type BoardAgent,
  type BoardClosed,
  type BoardTask,
  type Thresholds,
} from '../board.ts';
import { useLiveRefresh } from '../live.ts';
import { Badge, Button, Empty, Page, StatusPill, TaskStatusPill, Time, useData } from '../ui.tsx';

/**
 * The command center: one owner-action preview from Inbox, then the board of recorded work. Agent cards never
 * assert that a remote process is online. Assignment, delivery, claiming, progress and closure are distinct facts.
 */

type Loaded<T> = ReturnType<typeof useData<T>>;

/** Coalesce manual and owner-stream refreshes without losing the follow-up invalidation during an in-flight refresh. */
function useBoardRefresh(source: Loaded<Board>, inbox: Loaded<InboxData>) {
  const latest = useRef({ source, inbox });
  latest.current = { source, inbox };
  const busy = useRef(false);
  const pending = useRef(false);
  return async () => {
    if (busy.current) {
      pending.current = true;
      return;
    }
    busy.current = true;
    try {
      do {
        pending.current = false;
        await Promise.all([latest.current.source.reload(), latest.current.inbox.reload()]);
      } while (pending.current);
    } finally { busy.current = false; }
  };
}

function UpdatedLine({ updatedAt, failed, onRefresh }: { updatedAt: number | undefined; failed: boolean; onRefresh: () => void }) {
  if (updatedAt === undefined) return null;
  const at = new Date(updatedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return (
    <div class={`home-updated small ${failed ? 'home-updated-failed' : 'muted'}`}>
      <span role="status">{failed ? `Not updated since ${at}: couldn't refresh.` : `Updated ${at}`}</span>
      <Button kind="quiet" onClick={onRefresh}>{failed ? 'Try again' : 'Refresh'}</Button>
    </div>
  );
}

export function HomeScreen() {
  const board = useData(() => api<Board>('/board'));
  const inbox = useData(() => api<InboxData>('/inbox'));
  const refresh = useBoardRefresh(board, inbox);
  useLiveRefresh(() => void refresh());
  const failed = !!board.error && !!board.data;
  return (
    <Page title="Home" header="home" subtitle="Agent work and results"
      actions={<UpdatedLine updatedAt={board.updatedAt} failed={failed} onRefresh={() => void refresh()} />}>
      {board.error && !board.data ? (
        <div class="home-error">
          <div class="alert alert-error" role="alert">Couldn't load the board. {board.error}</div>
          <Button busy={board.loading} onClick={() => void board.reload()}>Try again</Button>
        </div>
      ) : !board.data ? (
        <div class="home-skeleton" role="status" aria-label="Loading the board">
          <span /><span /><span />
        </div>
      ) : (
        <div class="home-overview">
          <NeedsYou inbox={inbox} />
          <BoardView b={board.data} />
        </div>
      )}
    </Page>
  );
}

type AttentionItem = { id: string; href: string; title: string; reason: string; excerpt?: string; at: string | null; by?: string };

function attentionTask(t: InboxTask, taskForYou: boolean): AttentionItem {
  const c = t.latest_agent_comment;
  const who = taskRowAgent(t, taskForYou ? 'for_you' : 'reply');
  return {
    id: t.id,
    href: `/tasks/${enc(t.id)}${t.owner_review ? '' : '#conversation'}`,
    title: t.title,
    reason: t.owner_review ? 'Ready for review' : c?.kind === 'question' ? 'Question' : c?.kind === 'handoff' ? 'Handoff' : taskForYou ? 'Task for you' : 'Reply',
    excerpt: c?.body || t.description,
    at: t.waiting_since ?? t.updated_at,
    by: who?.label,
  };
}

/** Show the exact Inbox count and only a few actionable items. Never infer action from ordinary progress. */
function NeedsYou({ inbox }: { inbox: Loaded<InboxData> }) {
  const needs = inbox.data?.needs_you;
  const items = needs ? [
    ...needs.tasks_for_you.items.map((t) => attentionTask(t, true)),
    ...needs.task_replies.items.map((t) => attentionTask(t, false)),
    // Legacy routine replies remain actionable in Inbox, but routine content is excluded from Home.
    ...needs.review_replies.items.filter((c) => c.target_type !== 'routine').map((c): AttentionItem => ({
      id: c.id, href: `/inbox#${enc(c.id)}`, title: c.target_title || 'Review thread',
      reason: 'Review reply', excerpt: c.replies?.at(-1)?.body ?? c.body,
      at: c.replies?.at(-1)?.created_at ?? c.updated_at,
    })),
  ].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')) : [];
  const shown = items.slice(0, 3);
  const count = inbox.data?.count ?? 0;
  return (
    <Section title="Needs you" class="home-attention" count={inbox.data?.count} showAll={{ href: '/inbox', label: 'Open inbox' }}>
      {inbox.error && <p class="small home-attention-error" role="alert">Couldn't refresh the inbox. {inbox.data ? 'Showing last known items.' : 'Open Inbox to try again.'}</p>}
      {!needs && !inbox.error && <p class="small muted">Loading requests…</p>}
      {inbox.data?.count === 0 && <p class="home-attention-clear"><span aria-hidden="true">✓</span> Nothing is waiting for you.</p>}
      {items.length > 0 && (
        <ul class="home-attention-list">
          {shown.map((item) => (
            <li key={item.id}>
              <a href={item.href}>
                <span class="home-attention-copy">
                  <span class="small muted">{item.reason}{item.by ? ` · ${item.by}` : ''}{item.at && <> · <Time at={item.at} /></>}</span>
                  <strong>{item.title}</strong>
                  {item.excerpt && <span class="small home-attention-excerpt">{item.excerpt}</span>}
                </span>
                <span class="home-attention-arrow" aria-hidden="true">›</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {count > shown.length && <p class="small muted home-attention-more">{shown.length ? `Showing ${shown.length} of ${count} items.` : 'Open Inbox to see your pending replies.'}</p>}
    </Section>
  );
}

function BoardView({ b }: { b: Board }) {
  const names: AgentName[] = b.agents;
  if (boardIsEmpty(b)) {
    return (
      <div class="home-empty">
        <Empty>No agents and no tasks yet. Connect a platform and add its agents; the tasks they hand each other appear here.</Empty>
        <a href="/settings/agents">Open Agents settings</a>
      </div>
    );
  }
  return (
    <div class="board">
      <p class={`board-summary${b.stuck > 0 ? ' board-summary-stuck' : ''}`} role="status">
        <strong>{stuckSummary(b.stuck, b.open_total)}</strong>{' '}
        <span class="muted small board-summary-policy">
          Flagged when not claimed after {b.thresholds.unclaimed_hours} h or not touched for {b.thresholds.untouched_days} d.{' '}
          <a href="/settings/stuck">Change</a>
        </span>
      </p>
      {b.agents.length > 0 && (
        <section class="board-team" aria-labelledby="home-team-title">
          <header><h2 id="home-team-title">Team</h2><span class="muted small">{b.agents.length} agents</span>
            <a href="/team">View team</a></header>
          <div class="board-team-grid">
            {b.agents.map((a) => <AgentSection key={a.id} a={a} names={names} thresholds={b.thresholds} />)}
          </div>
        </section>
      )}
      {b.unaddressed.length > 0 && (
        <Section title="Not addressed" count={b.unaddressed.length} class="board-group">
          <TaskRows tasks={b.unaddressed} names={names} thresholds={b.thresholds} />
        </Section>
      )}
      <Section title="Your tasks" count={b.for_owner.length} class="board-group">
        {b.for_owner.length ? <TaskRows tasks={b.for_owner} names={names} thresholds={b.thresholds} /> : <Empty>No open tasks assigned to you.</Empty>}
      </Section>
      <Section title="Recent results" count={b.closed.length} class="board-group">
        <p class="small muted board-results-period">Closed in the last 7 days</p>
        {b.closed.length ? (
          <ul class="board-tasks" aria-label="Recent results">
            {b.closed.map((t) => <ClosedRow key={t.id} t={t} names={names} />)}
          </ul>
        ) : <Empty>Nothing closed in the last 7 days.</Empty>}
      </Section>
    </div>
  );
}

function AgentSection({ a, names, thresholds }: { a: BoardAgent; names: AgentName[]; thresholds: Thresholds }) {
  const open = a.tasks.length + (a.more_tasks ?? 0);
  const [expanded, setExpanded] = useState(false);
  // Surface tasks with a warning or recorded work/review before unclaimed work; the server's priority order breaks ties.
  const rank = (t: BoardTask) => t.facts.flags.length ? 0 : t.status === 'in_progress' ? 1 : t.status === 'blocked' ? 2 : t.status === 'in_review' ? 3 : 4;
  const ordered = [...a.tasks].sort((left, right) => rank(left) - rank(right));
  const shown = expanded ? ordered : ordered.slice(0, 3);
  return (
    <section class={`ui-section board-agent${a.stuck > 0 ? ' board-agent-stuck' : ''}`} aria-labelledby={`agent-${a.id}-title`}>
      <header class="board-agent-head">
        <span class="board-agent-avatar" aria-hidden="true">{a.name.trim().split(/\s+/).slice(0, 2).map((w) => Array.from(w)[0]).join('').toLocaleUpperCase()}</span>
        <h3 id={`agent-${a.id}-title`}>
          <a href={`/agents/${enc(a.slug)}`}>{a.name}</a>
        </h3>
        {a.orchestrator && <Badge tone="accent">Orchestrator</Badge>}
        <span class="board-agent-meta small muted">
          {a.platform && <>{a.platform} · </>}
          {a.last_contact_at ? <>Last contact <Time at={a.last_contact_at} /></> : 'No contact yet'} · {open} open{a.stuck > 0 && <> · <span class="board-stuck-count">{a.stuck} stuck</span></>}
        </span>
      </header>
      {a.tasks.length ? <TaskRows tasks={shown} names={names} thresholds={thresholds} holder={a.slug} /> : <Empty>No open tasks.</Empty>}
      {a.tasks.length > 3 && <Button kind="quiet" class="board-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Show fewer tasks' : `Show ${a.tasks.length - 3} more tasks`}
      </Button>}
      {(a.more_tasks ?? 0) > 0 && (
        <a class="board-more small" href={`/agents/${enc(a.slug)}/tasks`}>and {a.more_tasks} more open tasks</a>
      )}
    </section>
  );
}

function TaskRows({ tasks, names, thresholds, holder }: { tasks: BoardTask[]; names: AgentName[]; thresholds: Thresholds; holder?: string }) {
  return (
    <ul class="board-tasks">
      {tasks.map((t) => <TaskRow key={t.id} t={t} names={names} thresholds={thresholds} holder={holder} />)}
    </ul>
  );
}

/** One open task: title and status, who set it, then the facts the server recorded, with any stuck flag in words. */
function TaskRow({ t, names, thresholds, holder }: { t: BoardTask; names: AgentName[]; thresholds: Thresholds; holder?: string }) {
  const f = t.facts;
  const delivery = deliveryFact(f);
  const stuck = f.flags.length > 0;
  return (
    <li class={`board-task${stuck ? ' board-task-stuck' : ''}`}>
      <div class="board-task-head">
        <a class="board-task-title" href={`/tasks/${enc(t.id)}`}><TitleText t={t} /></a>
        <span class="board-task-pills">
          {f.flags.map((flag) => <StatusPill key={flag} tone="danger" icon="alert">{stuckFlagWords(flag, thresholds)}</StatusPill>)}
          <TaskStatusPill status={t.status} />
        </span>
      </div>
      <p class="board-task-line small muted">
        {fromLine(t, names, holder)}
        {t.role && <> · {t.role_name ?? t.role}</>}
        {t.project && <> · {t.project_name ?? t.project}</>}
      </p>
      {t.status === 'blocked' && t.blocking_reason && <p class="board-task-line small">Blocked: {t.blocking_reason}</p>}
      {t.latest_progress && (
        <div class="board-progress small">
          <strong>Latest progress</strong> · <Time at={t.latest_progress.created_at} />
          <p>{t.latest_progress.body}</p>
        </div>
      )}
      <ul class="board-facts small" aria-label="What happened">
        <li class={`board-fact board-fact-${delivery.tone}`}>{delivery.words}{delivery.at && <> <Time at={delivery.at} /></>}</li>
        <li class="board-fact">{f.claimed_at ? <>Claimed{t.claimed_agent && t.claimed_agent !== holder ? ` by ${whoWords(t.claimed_agent, names)}` : ''} <Time at={f.claimed_at} /></> : 'Not claimed'}</li>
        <li class="board-fact">{f.last_touched_at ? <>Last touched <Time at={f.last_touched_at} /></> : 'Not touched yet'}</li>
        {f.seen_at && <li class="board-fact board-fact-muted">Seen <Time at={f.seen_at} /></li>}
      </ul>
    </li>
  );
}

/**
 * A task's short number and title as one run of text: the title link is a flex box (for its 44 px height), so the
 * number and the title must be one flex item, or the space between them is lost and a long title wraps in a column.
 */
function TitleText({ t }: { t: { short_id: string | null; title: string } }) {
  return <span>{t.short_id && <><span class="muted">{t.short_id}</span>{' '}</>}{t.title}</span>;
}

function ClosedRow({ t, names }: { t: BoardClosed; names: AgentName[] }) {
  return (
    <li class="board-task">
      <div class="board-task-head">
        <a class="board-task-title" href={`/tasks/${enc(t.id)}`}><TitleText t={t} /></a>
        <span class="board-task-pills"><TaskStatusPill status={t.status} /></span>
      </div>
      <p class="board-task-line small muted">
        {t.by ? <>By {whoWords(t.by, names)} · </> : null}From {whoWords(t.from, names)} · closed <Time at={t.closed_at} />
      </p>
      {t.result ? <p class="board-result small">{t.result}</p> : <p class="board-result small muted">No result written.</p>}
    </li>
  );
}
