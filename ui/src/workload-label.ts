/** "Partially busy" is for some work in progress; at full load (100% or more) the agent is "Busy" (#521). */
export function statusLabel(status: 'active' | 'partially_busy', loadPct?: number): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'partially_busy':
      return loadPct != null && loadPct >= 100 ? 'Busy' : 'Partially busy';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}
