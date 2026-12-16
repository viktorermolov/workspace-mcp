import './current-work.css';
import type { ComponentChildren } from 'preact';
import { api, enc } from '../api.ts';
import { ListRow, Section } from '../components.tsx';
import { TaskPriority } from '../task-priority.tsx';
import { Button, Empty, TaskStatusPill, Time, useData } from '../ui.tsx';

/**
 * Current work (#503): who holds which open task and at which stage, from `GET /api/owner/current-work`.
 * Each task opens its page, where the owner comments, changes status or priority and reassigns. Shared by
 * Home and Inbox.
 */

type Stage = 'open' | 'in_progress' | 'blocked' | 'in_review';

export interface CurrentWorkTask {
  id: string;
  title: string;
  status: Stage;
  priority: string;
  due_date: string | null;
  project_name: string | null;
  role_name: string | null;
  blocking_reason: string;
  updated_at: string;
  comments: number;
  last_comment_at: string | null;
  last_comment_by: 'owner' | 'agent' | null;
}

export interface CurrentWorkGroup {
  agent: string | null;
  /** The "For you" group: tasks no agent holds that wait on the owner (#519). */
  owner?: boolean;
  name: string;
  platform: string | null;
  counts: Record<Stage, number>;
  tasks: CurrentWorkTask[];
}

export interface CurrentWorkData { total: number; groups: CurrentWorkGroup[] }

/** Tasks listed per agent before "and N more"; the link to the agent's list shows the rest. */
export const TASKS_SHOWN = 4;

const STAGE_WORDS: [Stage, string][] = [['in_progress', 'in progress'], ['blocked', 'blocked'], ['in_review', 'in review'], ['open', 'open']];

/** "2 in progress · 1 blocked", zero stages left out. */
export function stageSummary(counts: Record<Stage, number>): string {
  return STAGE_WORDS.filter(([s]) => counts[s] > 0).map(([s, w]) => `${counts[s]} ${w}`).join(' · ');
}

function TaskLine({ t }: { t: CurrentWorkTask }) {
  const note = t.status === 'blocked' && t.blocking_reason ? `Blocked: ${t.blocking_reason}` : null;
  return (
    <ListRow href={`/tasks/${enc(t.id)}`} class="cw-task" title={t.title}
      meta={<>
        {t.project_name && <>{t.project_name} · </>}
        {t.comments > 0
          ? <>{t.comments} {t.comments === 1 ? 'comment' : 'comments'}{t.last_comment_by === 'agent' && ' · agent spoke last'} · </>
          : null}
        <Time at={t.updated_at} />
        {note && <span class="cw-note"> · {note}</span>}
      </>}
      trailing={<span class="cw-trailing"><TaskPriority level={t.priority} /><TaskStatusPill status={t.status} /></span>} />
  );
}

export function CurrentWork({ data, heading = 'Current work', level = 2, shown = TASKS_SHOWN, footer }: {
  data: ReturnType<typeof useCurrentWork>;
  heading?: string;
  level?: 2 | 3;
  shown?: number;
  footer?: ComponentChildren;
}) {
  const d = data.data;
  return (
    <Section title={heading} level={level} count={d?.total} class="cw" showAll={{ href: '/tasks', label: 'All tasks' }}>
      {data.error && !d ? (
        <div class="home-error">
          <div class="alert alert-error" role="alert">Couldn't load current work. {data.error}</div>
          <Button busy={data.loading} onClick={() => void data.reload()}>Try again</Button>
        </div>
      ) : !d ? (
        <div class="home-skeleton" role="status" aria-label="Loading current work"><span /><span /><span /></div>
      ) : d.groups.length === 0 ? (
        <Empty>No task is open right now.</Empty>
      ) : (
        <div class="cw-groups">
          {d.groups.map((g) => {
            const hidden = g.tasks.length - shown;
            const all = g.agent ? `/tasks?agent=${enc(g.agent)}` : g.owner ? '/inbox' : '/tasks';
            return (
              <section class="cw-group" key={g.agent ?? (g.owner ? 'owner' : 'unassigned')} aria-label={g.name}>
                <header class="cw-head">
                  <h3>{g.agent ? <a href={`/agents/${enc(g.agent)}`}>{g.name}</a> : g.name}{g.platform && <span class="muted"> · {g.platform}</span>}</h3>
                  <span class="cw-counts small muted">{stageSummary(g.counts)}</span>
                </header>
                <ul class="ui-list">{g.tasks.slice(0, shown).map((t) => <TaskLine key={t.id} t={t} />)}</ul>
                {hidden > 0 && <a class="cw-more small" href={all}>and {hidden} more</a>}
              </section>
            );
          })}
        </div>
      )}
      {footer}
    </Section>
  );
}

export function useCurrentWork() {
  return useData(() => api<CurrentWorkData>('/current-work'));
}

/**
 * Every open task this agent holds, with stage and priority, at the top of its page (#507): the owner sees
 * the agent's current work first and opens a task to comment on it. Not capped, unlike "Recent tasks" below.
 */
export function AgentOpenTasks({ slug }: { slug: string }) {
  const data = useCurrentWork();
  const group = data.data?.groups.find((g) => g.agent === slug);
  return (
    <Section title="Open tasks" count={data.data ? group?.tasks.length ?? 0 : undefined} class="cw cw-agent"
      showAll={{ href: `/tasks?agent=${enc(slug)}`, label: 'In the task list' }}>
      {data.error ? (
        <div class="home-error">
          <div class="alert alert-error" role="alert">Couldn't load open tasks. {data.error}</div>
          <Button busy={data.loading} onClick={() => void data.reload()}>Try again</Button>
        </div>
      ) : !data.data ? (
        <div class="home-skeleton" role="status" aria-label="Loading open tasks"><span /><span /></div>
      ) : !group ? (
        <Empty>No open tasks. This agent holds nothing right now.</Empty>
      ) : (
        <>
          <p class="small muted cw-counts">{stageSummary(group.counts)}</p>
          <ul class="ui-list">{group.tasks.map((t) => <TaskLine key={t.id} t={t} />)}</ul>
        </>
      )}
    </Section>
  );
}
