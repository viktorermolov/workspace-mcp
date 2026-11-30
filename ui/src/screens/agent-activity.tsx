import { enc } from '../api.ts';
import { Time } from '../ui.tsx';
import './agent-activity.css';

export type AgentActivityData = {
  last_activity_at?: string | null;
  current_tasks?: { id: string; title: string }[];
};

export function AgentActivity({ last_activity_at, current_tasks = [] }: AgentActivityData) {
  return <div class="agent-activity">
    <div class="small muted">{last_activity_at ? <>Last active <Time at={last_activity_at} /></> : 'No activity yet'}</div>
    {current_tasks.length > 0 && <ul class="plain" aria-label="Current tasks">
      {current_tasks.map((task) => <li key={task.id}><a href={`/tasks/${enc(task.id)}`}>{task.title}</a></li>)}
    </ul>}
  </div>;
}
