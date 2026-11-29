import { api } from '../api.ts';
import { useData } from '../ui.tsx';
import './workload.css';

export type Workload = { open: number; in_progress: number };
export type WorkloadIndex = { roles: Record<string, Workload>; agents: Record<string, Workload> };

export function useWorkload() {
  return useData(() => api<WorkloadIndex>('/workload'));
}

/** Do not present a failed or still-loading read as zero work. */
export function WorkloadCounts({ value, error, loading }: { value?: Workload; error?: string | null; loading?: boolean }) {
  if (error) return <span class="small muted">Workload unavailable</span>;
  if (loading) return <span class="small muted">Loading workload…</span>;
  return (
    <span class="workload-counts">
      <span class="workload-pill"><strong>{value?.open ?? 0}</strong> open</span>
      <span class="workload-pill"><strong>{value?.in_progress ?? 0}</strong> in progress</span>
    </span>
  );
}
