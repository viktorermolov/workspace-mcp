import { enc } from './api.ts';
import { Time } from './ui.tsx';

export type AgentListTask = { id: string; title: string };

/** Last activity and current in-progress task titles for agent rows on Platforms and Map (#291). */
export function AgentListMeta({
  last_activity_at,
  current_tasks,
}: {
  last_activity_at: string | null;
  current_tasks: AgentListTask[];
}) {
  return (
    <div class="agent-list-meta">
      <div class="small muted">
        {last_activity_at ? <>last active <Time at={last_activity_at} /></> : 'no activity yet'}
      </div>
      {current_tasks.length > 0 && (
        <ul class="plain agent-current-tasks">
          {current_tasks.map((t) => (
            <li key={t.id}>
              <a href={`/tasks/${enc(t.id)}`}>{t.title}</a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
