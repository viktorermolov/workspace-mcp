import { api } from '../api.ts';
import { Badge, useData } from '../ui.tsx';
import './workload.css';

export type Workload = {
  open: number;
  in_progress: number;
  capacity?: number;
  status?: 'active' | 'partially_busy';
  load_pct?: number;
};
export type WorkloadIndex = { roles: Record<string, Workload>; agents: Record<string, Workload> };

export function useWorkload() {
  return useData(() => api<WorkloadIndex>('/workload'));
}

function statusLabel(status: 'active' | 'partially_busy'): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'partially_busy':
      return 'Partially busy';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/** Do not present a failed or still-loading read as zero work. */
export function WorkloadCounts({ value, error, loading }: { value?: Workload; error?: string | null; loading?: boolean }) {
  if (error) return <span class="small muted">Workload unavailable</span>;
  if (loading) return <span class="small muted">Loading workload…</span>;
  return (
    <span class="workload-counts">
      {value?.status && (
        <Badge tone={value.status === 'partially_busy' ? 'warn' : 'ok'}>{statusLabel(value.status)}</Badge>
      )}
      {value?.load_pct != null && (
        <span class="workload-pill workload-load" title={value.capacity != null ? `Capacity ${value.capacity}` : undefined}>
          <strong>{value.load_pct}%</strong> load
        </span>
      )}
      <span class="workload-pill"><strong>{value?.open ?? 0}</strong> open</span>
      <span class="workload-pill"><strong>{value?.in_progress ?? 0}</strong> in progress</span>
    </span>
  );
}
