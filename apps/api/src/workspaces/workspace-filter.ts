import { WORKSPACE_UNCATEGORIZED } from '@clipper/shared';

export function workspaceFilter(workspaceId?: string): { workspaceId?: string | null } {
  if (workspaceId === undefined || workspaceId === 'all') return {};
  return { workspaceId: workspaceId === WORKSPACE_UNCATEGORIZED ? null : workspaceId };
}
