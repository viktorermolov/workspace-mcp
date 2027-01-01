import './personal.css';
import { useEffect, useMemo } from 'preact/hooks';
import { api, enc } from '../api.ts';
import { agentLabel } from '../agent-label.ts';
import { ListRow, Section } from '../components.tsx';
import { dueGroups, newPersonalTaskHref, withoutOwnerRole, type PersonalData } from '../personal.ts';
import { navigate } from '../router.ts';
import { Empty, Loading, Page, StatusPill, Time, useData } from '../ui.tsx';
import { TaskRow, type Dep } from './tasks.tsx';

/**
 * Personal (redesign spec 3.12, #442): the owner's personal matters, which their assistant handles. One request
 * (`/personal`) loads the page. On a computer the tasks take the left 8 of 12 columns and the Assistant,
 * Documents and Recent activity cards the right 4; on a phone the same sections stack in that order after the
 * tasks. Routines are not shown in the dashboard (0014). Personal projects and their work are left out of Tasks, Projects and the Home counts.
 */
export function PersonalScreen() {
  const view = useData(() => api<PersonalData>('/personal'));
  const d = view.data;
  // Legacy bookmarks still work for existing projects. Do not redirect during a request or on failure.
  const empty = !view.loading && !view.error && d?.projects.length === 0;
  useEffect(() => {
    if (empty) navigate('/tasks', true);
  }, [empty]);
  if (empty) return null;
  const newTask = d ? newPersonalTaskHref(d) : null;
  return (
    <Page title="Personal" header="personal"
      actions={newTask ? <a class="btn btn-primary" href={newTask}>New personal task</a> : undefined}>
      <Loading error={view.error} loading={view.loading}>
        {d && d.projects.length > 0 && <PersonalPage d={d} />}
      </Loading>
    </Page>
  );
}

function PersonalPage({ d }: { d: PersonalData }) {
  const several = d.projects.length > 1;
  const deps = useMemo(() => {
    const m = new Map<string, Dep[]>();
    for (const x of d.tasks.dependencies) m.set(x.task_id, [...(m.get(x.task_id) ?? []), { title: x.depends_on_title, status: x.depends_on_status }]);
    return m;
  }, [d.tasks.dependencies]);
  const groups = dueGroups(d.tasks.items);
  // One personal project: its page and "All tasks" are one link away. Several: each row names its project.
  const only = several ? null : d.projects[0]!;
  return (
    <div class="personal">
      <Section title="Tasks" count={d.tasks.total} class="personal-tasks"
        showAll={only ? { href: `/tasks?project=${enc(only.slug)}&status=all`, label: 'All tasks' } : undefined}>
        {groups.length === 0 ? <Empty>No open personal tasks.</Empty> : groups.map((g) => (
          <div key={g.key} class={`personal-due personal-due-${g.key}`}>
            <h3 class="personal-due-title">{g.title} <span class="ui-section-count">{g.tasks.length}</span></h3>
            <ul class="ui-list task-list" aria-label={g.title}>
              {g.tasks.map((t) => (
                <TaskRow key={t.id} t={t} depth={0} deps={deps} hideProject={!several}
                  agentName={t.agent_name ?? undefined} creatorName={t.creator_name ?? undefined} claimedName={t.claimed_name ?? undefined} projectName={t.project_name ?? undefined} />
              ))}
            </ul>
          </div>
        ))}
        {d.tasks.total > d.tasks.items.length && (
          <p class="muted small">Showing the first {d.tasks.items.length} of {d.tasks.total} tasks, by due date.</p>
        )}
      </Section>

      <Assistant d={d} />

      <Section title="Documents" count={d.documents.total} class="personal-documents"
        showAll={only && d.documents.total > d.documents.items.length ? { href: `/projects/${enc(only.slug)}/documents` } : undefined}>
        {d.documents.items.length === 0 ? <Empty>No personal documents.</Empty> : (
          <ul class="ui-list">
            {d.documents.items.map((doc) => (
              <ListRow key={doc.id} href={`/documents/${enc(doc.id)}`} title={doc.title}
                meta={<>Updated <Time at={doc.updated_at} />{several && doc.project_name && <> · {doc.project_name}</>}</>} />
            ))}
          </ul>
        )}
      </Section>

      <Section title="Recent activity" class="personal-activity" showAll={{ href: '/activity', label: 'Activity' }}>
        {d.activity.length === 0 ? <Empty>Nothing has happened here yet.</Empty> : (
          <ul class="ui-list">
            {d.activity.map((e) => (
              <ListRow key={e.id} href={activityHref(e.entity_type, e.entity_id)} title={e.summary}
                meta={<>{who(e.by)} · <Time at={e.at} /></>} />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

function who(by: PersonalData['activity'][number]['by']): string {
  if (by.kind === 'owner') return 'You';
  if (by.kind === 'system') return 'Workspace';
  return agentLabel(by.name, by.agent, by.platform, { start: true });
}

function activityHref(type: string, id: string): string {
  const base: Record<string, string> = { project: '/projects', task: '/tasks', document: '/documents' };
  return base[type] ? `${base[type]}/${enc(id)}` : '/activity';
}

/** The assistant (spec 3.12): the agents that take an owner role of a personal project. */
function Assistant({ d }: { d: PersonalData }) {
  const missing = withoutOwnerRole(d);
  return (
    <Section title="Assistant" class="personal-assistant">
      {d.assistants.length > 0 && (
        <ul class="ui-list">
          {d.assistants.map((a) => {
            const [current] = a.current_tasks;
            const more = Math.max(a.current_task_count - 1, 0);
            return (
              <ListRow key={a.slug} href={`/agents/${enc(a.slug)}`}
                title={<>{a.name}{a.platform && <span class="personal-platform"> · {a.platform.name}</span>}</>}
                trailing={!a.platform
                  ? <StatusPill tone="neutral">No platform</StatusPill>
                  : a.platform.active ? <StatusPill tone="ok" icon="play">Active</StatusPill> : <StatusPill tone="danger" icon="alert">Platform revoked</StatusPill>}
                meta={<>
                  <span class="personal-now">{current ? <>In progress: {current.title}{more > 0 && ` and ${more} more`}</> : 'No in-progress tasks'}</span>
                  <span>{a.last_activity_at ? <>Last active <Time at={a.last_activity_at} /></> : 'No activity yet'}</span>
                </>} />
            );
          })}
        </ul>
      )}
      {missing.map((p) => (
        <p key={p.id} class="personal-note">
          {d.projects.length > 1 ? <>{p.name}: no assistant role set. </> : <>No assistant role set. </>}
          <a href={`/projects/${enc(p.slug)}?edit=1`}>Edit project</a>
        </p>
      ))}
      {d.assistants.length === 0 && missing.length === 0 && (
        <p class="personal-note">
          No active agent takes {d.projects.map((p) => p.owner_role!.name).filter((n, i, all) => all.indexOf(n) === i).join(' or ')}.{' '}
          <a href="/team">Team</a>
        </p>
      )}
    </Section>
  );
}
