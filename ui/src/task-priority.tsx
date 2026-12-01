import './task-priority.css';

export function TaskPriority({ level }: { level: string }) {
  if (level !== 'urgent' && level !== 'high' && level !== 'low') return null;
  return <span class={`task-priority priority-${level}`} aria-label={`${level} priority`}>{level}</span>;
}
