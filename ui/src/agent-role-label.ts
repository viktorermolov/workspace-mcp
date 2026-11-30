/** Archived roles explain why they cannot be used; other unavailable roles have an explicit state too. */
export function agentRoleLabel(role: { name: string; archived: boolean; usable: boolean }): string {
  if (role.archived) return `${role.name} (archived)`;
  return role.usable ? role.name : `${role.name}: not in effect`;
}
