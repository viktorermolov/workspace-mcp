import './home.css';
import { useEffect, useRef } from 'preact/hooks';
import { api, enc } from '../api.ts';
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
import { every } from '../timers.ts';
import { Badge, Button, Empty, Page, StatusPill, TaskStatusPill, Time, useData } from '../ui.tsx';

/**
 * Home (decision 0014): what work is handed to whom, and at what step. One request (`GET /api/owner/board`); every
 * fact on it is recorded by the server as agents use it. Open tasks are grouped by the agent that has them, the
 * orchestrator first; then tasks no agent has, tasks for the owner, and what closed in the last seven days. A task the
 * server flags as stuck says why, in words, beside its title.
 */

/** Home reloads its data this often while the tab is visible, and on return to the tab once its data is older than REFRESH_STALE_MS (#557). */
export const REFRESH_EVERY_MS = 60_000;
export const REFRESH_STALE_MS = 30_000;

type Loaded<T> = ReturnType<typeof useData<T>>;

function useAutoRefresh(source: Loaded<Board>) {
  const latest = useRef(source);
  latest.current = source;
  const busy = useRef(false);
  const refresh = async () => {
    if (busy.current) return;
    busy.current = true;
    try { await latest.current.reload(); } finally { busy.current = false; }
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    const stale = () => {
      const at = latest.current.updatedAt;
      return at === undefined || Date.now() - at > REFRESH_STALE_MS;
    };
    const stop = every(() => { if (visible()) void refreshRef.current(); }, REFRESH_EVERY_MS);
    const back = () => { if (visible() && stale()) void refreshRef.current(); };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('online', back);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
      window.removeEventListener('online', back);
    };
  }, []);
  return refresh;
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
  const refresh = useAutoRefresh(board);
  const failed = !!board.error && !!board.data;
  return (
    <Page title="Home" header="home" subtitle="What work is with whom, and at what step"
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
        <BoardView b={board.data} />
      )}
    </Page>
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
        <span class="muted small">
          Flagged when not claimed after {b.thresholds.unclaimed_hours} h or not touched for {b.thresholds.untouched_days} d.{' '}
          <a href="/settings/stuck">Change</a>
        </span>
      </p>
      {b.agents.map((a) => <AgentSection key={a.id} a={a} names={names} thresholds={b.thresholds} />)}
      {b.unaddressed.length > 0 && (
        <Section title="Not addressed" count={b.unaddressed.length} class="board-group">
          <TaskRows tasks={b.unaddressed} names={names} thresholds={b.thresholds} />
        </Section>
      )}
      <Section title="Waiting for you" count={b.for_owner.length} class="board-group" showAll={{ href: '/inbox', label: 'Open inbox' }}>
        {b.for_owner.length ? <TaskRows tasks={b.for_owner} names={names} thresholds={b.thresholds} /> : <Empty>No task is waiting for you.</Empty>}
      </Section>
      <Section title="Closed in the last 7 days" count={b.closed.length} class="board-group">
        {b.closed.length ? (
          <ul class="board-tasks" aria-label="Closed in the last 7 days">
            {b.closed.map((t) => <ClosedRow key={t.id} t={t} names={names} />)}
          </ul>
        ) : <Empty>Nothing closed in the last 7 days.</Empty>}
      </Section>
    </div>
  );
}

function AgentSection({ a, names, thresholds }: { a: BoardAgent; names: AgentName[]; thresholds: Thresholds }) {
  const open = a.tasks.length + (a.more_tasks ?? 0);
  return (
    <section class={`ui-section board-agent${a.stuck > 0 ? ' board-agent-stuck' : ''}`} aria-labelledby={`agent-${a.id}-title`}>
      <header class="board-agent-head">
        <h2 id={`agent-${a.id}-title`}>
          <a href={`/agents/${enc(a.slug)}`}>{a.name}</a>
        </h2>
        {a.orchestrator && <Badge tone="accent">Orchestrator</Badge>}
        <span class="board-agent-meta small muted">
          {a.platform && <>{a.platform} · </>}
          {a.last_contact_at ? <>Last contact <Time at={a.last_contact_at} /></> : 'No contact yet'} · {open} open{a.stuck > 0 && <> · <span class="board-stuck-count">{a.stuck} stuck</span></>}
        </span>
      </header>
      {a.tasks.length ? <TaskRows tasks={a.tasks} names={names} thresholds={thresholds} holder={a.slug} /> : <Empty>No open tasks.</Empty>}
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
