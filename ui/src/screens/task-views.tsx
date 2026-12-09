import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { enc, post } from '../api.ts';
import { Alert, Badge, Button, Card, Empty, Field, TaskStatusPill, useAction } from '../ui.tsx';
import { taskStatusWord } from '../pills.ts';
import { TaskPriority } from '../task-priority.tsx';
import './task-views.css';

export type BoardTask = {
  id: string;
  title: string;
  status: string;
  role: string | null;
  project: string | null;
  priority: string;
  for_agent: string | null;
  due_date: string | null;
  rev: number;
  archived: boolean;
  blocking_reason: string | null;
};
export type DependencyEdge = { task_id: string; depends_on_id: string; depends_on_title: string; depends_on_status: string };

function BoardCard({ task, statuses, agentName, onSaved }: { task: BoardTask; statuses: string[]; agentName?: string; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(task.status);
  const [why, setWhy] = useState(task.blocking_reason ?? '');
  const trigger = useRef<HTMLButtonElement>(null);
  const selector = useRef<HTMLSelectElement>(null);
  const panelId = `task-move-${task.id}`;
  const action = useAction();
  const needsReason = status === 'blocked' && status !== task.status;
  useEffect(() => {
    if (open) selector.current?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    setStatus(task.status);
    setWhy(task.blocking_reason ?? '');
    action.setError(null);
    trigger.current?.focus();
  };
  const save = () => {
    if (status === task.status || (needsReason && !why.trim())) return;
    void action.run(async () => {
      // Use the same revision-checked, audited owner mutation as the task form.
      await post('/tasks', { id: task.id, rev: task.rev, status, ...(needsReason ? { blocking_reason: why.trim() } : {}) });
      onSaved();
    });
  };
  return (
    <Card class="task-board-card">
      <div class="task-board-card-head">
        <a href={`/tasks/${enc(task.id)}`} class="task-view-title" title={task.title}><span>{task.title}</span></a>
        {!task.archived && <button ref={trigger} class="btn btn-quiet task-board-move" type="button"
          aria-expanded={open} aria-controls={panelId} aria-label={`Move ${task.title}`} disabled={action.busy}
          onClick={() => open ? close() : setOpen(true)}>Move</button>}
      </div>
      <div class="task-board-card-meta">
        {task.project && <span class="task-board-project">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 4h5l2 2h5v7H2Z" /></svg>
          {task.project}
        </span>}
        {task.role && <span>@{task.role}</span>}
        {agentName && <span>for {agentName}</span>}
        {(task.priority === 'high' || task.priority === 'urgent') && <TaskPriority level={task.priority} />}
        {task.due_date && <span>Due {task.due_date}</span>}
        {task.status === 'done' && <TaskStatusPill status="done" />}
        {task.archived && <Badge>Archived</Badge>}
      </div>
      {task.status === 'blocked' && task.blocking_reason && <p class="muted small">{task.blocking_reason}</p>}
      {!task.archived && <div id={panelId} class="task-board-move-panel" hidden={!open}
        onKeyDown={(e) => { if (e.key === 'Escape' && !action.busy) { e.stopPropagation(); close(); } }}>
        {open && <>
          <Field label="Move to">
            <select ref={selector} value={status} disabled={action.busy} onChange={(e) => { setStatus(e.currentTarget.value); action.setError(null); }}>
              {statuses.map((s) => <option key={s} value={s}>{taskStatusWord(s)}</option>)}
            </select>
          </Field>
          {needsReason && <Field label="Why it is blocked">
            <input value={why} onInput={(e) => setWhy(e.currentTarget.value)} maxLength={1000} required />
          </Field>}
          <Button kind="primary" onClick={save} busy={action.busy} disabled={status === task.status || (needsReason && !why.trim())}>Confirm move</Button>
          {action.error && <><Alert>{action.error}</Alert><Button onClick={onSaved}>Refresh tasks</Button></>}
        </>}
      </div>}
    </Card>
  );
}

export function KanbanView({ tasks, statuses, agentNames, onSaved }: { tasks: BoardTask[]; statuses: string[]; agentNames: Map<string, string>; onSaved: () => void }) {
  const [lane, setLane] = useState(statuses[0]);
  const boardTop = useRef<HTMLDivElement>(null);
  const openLane = (status: string) => {
    setLane(status);
    // On a long lane the switch stays visible; return to the board top when swapping lanes.
    if (boardTop.current && boardTop.current.getBoundingClientRect().top < 0) {
      boardTop.current.scrollIntoView({ block: 'start' });
    }
  };
  const byStatus = useMemo(() => {
    const by = new Map<string, BoardTask[]>();
    for (const task of tasks) {
      const group = by.get(task.status);
      if (group) group.push(task);
      else by.set(task.status, [task]);
    }
    return by;
  }, [tasks]);
  return (
    <>
      <div ref={boardTop}></div>
      <div class="task-board-switch" role="group" aria-label="Kanban statuses">
        {statuses.map((status) => {
          const count = byStatus.get(status)?.length ?? 0;
          return (
            <Button key={status} kind={lane === status ? 'primary' : 'default'} aria-pressed={lane === status}
              aria-controls={`task-lane-${status}`} onClick={() => openLane(status)}>
              <span>{taskStatusWord(status)}</span>
              <span class="task-board-switch-count">{count}</span>
            </Button>
          );
        })}
      </div>
      <div class="task-board" role="region" aria-label="Kanban board" tabIndex={0}>
        {statuses.map((status) => {
          const group = byStatus.get(status) ?? [];
          return (
            <section key={status} id={`task-lane-${status}`} class={`task-board-lane${lane === status ? ' is-active' : ''}`} data-status={status} aria-label={taskStatusWord(status)}>
              <h2><TaskStatusPill status={status} /> <span class="task-board-lane-count">{group.length}</span></h2>
              {group.length === 0
                ? <p class="muted small task-board-empty">No tasks</p>
                : group.map((task) => <BoardCard key={`${task.id}:${task.rev}`} task={task} statuses={statuses} agentName={task.for_agent ? agentNames.get(task.for_agent) : undefined} onSaved={onSaved} />)}
            </section>
          );
        })}
      </div>
    </>
  );
}

type GraphNode = { id: string; title: string; status: string };

export function DependencyGraph({ tasks, edges, selectedId, selectTask }: {
  tasks: BoardTask[]; edges: DependencyEdge[]; selectedId: string; selectTask: (id: string) => void;
}) {
  const graph = useMemo(() => {
    const visible = new Map<string, GraphNode>(tasks.map((t) => [t.id, t]));
    const graph = new Map(visible);
    const before = new Map<string, GraphNode[]>();
    const after = new Map<string, GraphNode[]>();
    for (const edge of edges) {
      const task = visible.get(edge.task_id);
      if (!task) continue;
      const prerequisite = graph.get(edge.depends_on_id) ?? { id: edge.depends_on_id, title: edge.depends_on_title, status: edge.depends_on_status };
      graph.set(prerequisite.id, prerequisite);
      const preceding = before.get(task.id);
      if (preceding) preceding.push(prerequisite);
      else before.set(task.id, [prerequisite]);
      const following = after.get(prerequisite.id);
      if (following) following.push(task);
      else after.set(prerequisite.id, [task]);
    }
    return { graph, before, after };
  }, [tasks, edges]);
  const current = graph.graph.get(selectedId) ?? tasks.find((task) => graph.before.has(task.id) || graph.after.has(task.id)) ?? tasks[0];
  if (!current) return <Empty>No tasks match these filters. Change or clear the filters, or use New task.</Empty>;
  const sides = (key: string, title: string, nodes: GraphNode[]) => (
    <section class={`task-graph-side task-graph-${key}`} aria-label={title}>
      <h2>{title}</h2>
      {nodes.length === 0
        ? <p class="muted small">None in this view</p>
        : <ul>{nodes.map((item) => (
          <li key={item.id}>
            <button type="button" class="task-graph-node" onClick={() => selectTask(item.id)}>
              <strong>{item.title}</strong>
              <TaskStatusPill status={item.status} />
            </button>
          </li>
        ))}</ul>}
    </section>
  );
  return (
    <section class="task-graph" aria-label="Task dependency graph">
      <Field label="Focus task">
        <select value={current.id} onChange={(e) => selectTask(e.currentTarget.value)}>
          {!tasks.some((task) => task.id === current.id) && <option value={current.id}>{current.title} (outside filters)</option>}
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
      </Field>
      <p class="muted small">Follow the arrows from prerequisites to dependent tasks. Select a connected task to follow its edges; dependent tasks reflect the current filters.</p>
      <div class="task-graph-layout">
        {sides('before', 'Prerequisites', graph.before.get(current.id) ?? [])}
        <span class="task-graph-arrow" aria-hidden="true">→</span>
        <section class="task-graph-focus" aria-label="Selected task">
          <h2>Selected task</h2>
          <a class="task-graph-node" href={`/tasks/${enc(current.id)}`}>
            <strong>{current.title}</strong>
            <TaskStatusPill status={current.status} />
          </a>
        </section>
        <span class="task-graph-arrow" aria-hidden="true">→</span>
        {sides('after', 'Dependent tasks', graph.after.get(current.id) ?? [])}
      </div>
    </section>
  );
}
