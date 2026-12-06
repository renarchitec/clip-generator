import type { SocialAccountResponse, WorkspaceResponse } from "@clipper/shared"

export type PublishAccountLike = Pick<SocialAccountResponse, "id" | "workspaceId">

export interface ResolvedPublishWorkspace<TAccount extends PublishAccountLike> {
  targetWorkspaceId: string | null
  targetWorkspace: WorkspaceResponse | null
  accounts: TAccount[]
}

export function resolveSocialAccountWorkspaceId(
  account: PublishAccountLike,
  workspaces: readonly Pick<WorkspaceResponse, "id" | "socialAccountIds">[],
  desktop: boolean,
): string | null {
  if (desktop) {
    return workspaces.find((workspace) => workspace.socialAccountIds?.includes(account.id))?.id ?? null
  }
  return account.workspaceId ?? null
}

export function resolvePublishWorkspace<TAccount extends PublishAccountLike>({
  clipOrJobWorkspaceId,
  activeWorkspaceUuidOrNull,
  workspacesById,
  accounts,
  desktop,
}: {
  clipOrJobWorkspaceId?: string | null
  activeWorkspaceUuidOrNull: string | null
  workspacesById: ReadonlyMap<string, WorkspaceResponse>
  accounts: readonly TAccount[]
  desktop: boolean
}): ResolvedPublishWorkspace<TAccount> {
  const targetWorkspaceId = clipOrJobWorkspaceId ?? activeWorkspaceUuidOrNull ?? null
  if (!targetWorkspaceId) {
    return { targetWorkspaceId: null, targetWorkspace: null, accounts: [] }
  }
  const targetWorkspace = workspacesById.get(targetWorkspaceId) ?? null
  const filtered = desktop
    ? accounts.filter((account) => Boolean(targetWorkspace?.socialAccountIds?.includes(account.id)))
    : accounts.filter((account) => account.workspaceId === targetWorkspaceId)
  return { targetWorkspaceId, targetWorkspace, accounts: filtered }
}
