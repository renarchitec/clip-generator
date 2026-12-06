import assert from "node:assert/strict"
import test from "node:test"
import type { WorkspaceResponse } from "@clipper/shared"
import { resolvePublishWorkspace, resolveSocialAccountWorkspaceId } from "./publish-workspace.ts"

const makeWorkspace = (id: string, name: string, socialAccountIds?: string[]): WorkspaceResponse => ({
  id,
  name,
  color: "sky",
  icon: "folder",
  preset: null,
  socialAccountIds,
  jobsCount: 0,
  createdAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
})

const accounts = [
  { id: "acc-1", workspaceId: "ws-a" },
  { id: "acc-2", workspaceId: "ws-b" },
  { id: "acc-3", workspaceId: null },
] as const

test("resolvePublishWorkspace enforces strict empty accounts when no workspace is resolved", () => {
  const wsA = makeWorkspace("ws-a", "Gaming", ["acc-1"])
  const workspacesById = new Map([[wsA.id, wsA]])

  const webResult = resolvePublishWorkspace({
    clipOrJobWorkspaceId: null,
    activeWorkspaceUuidOrNull: null,
    workspacesById,
    accounts,
    desktop: false,
  })
  assert.equal(webResult.targetWorkspaceId, null)
  assert.equal(webResult.targetWorkspace, null)
  assert.deepEqual(webResult.accounts, [])

  const desktopResult = resolvePublishWorkspace({
    clipOrJobWorkspaceId: undefined,
    activeWorkspaceUuidOrNull: null,
    workspacesById,
    accounts,
    desktop: true,
  })
  assert.equal(desktopResult.targetWorkspaceId, null)
  assert.deepEqual(desktopResult.accounts, [])
})

test("resolvePublishWorkspace prioritizes clip/job workspace over active workspace on Web", () => {
  const wsA = makeWorkspace("ws-a", "Gaming")
  const wsB = makeWorkspace("ws-b", "Podcast")
  const workspacesById = new Map([[wsA.id, wsA], [wsB.id, wsB]])

  const fromClip = resolvePublishWorkspace({
    clipOrJobWorkspaceId: "ws-b",
    activeWorkspaceUuidOrNull: "ws-a",
    workspacesById,
    accounts,
    desktop: false,
  })
  assert.equal(fromClip.targetWorkspaceId, "ws-b")
  assert.equal(fromClip.targetWorkspace?.id, "ws-b")
  assert.deepEqual(fromClip.accounts.map((a) => a.id), ["acc-2"])

  const fallbackActive = resolvePublishWorkspace({
    clipOrJobWorkspaceId: null,
    activeWorkspaceUuidOrNull: "ws-a",
    workspacesById,
    accounts,
    desktop: false,
  })
  assert.equal(fallbackActive.targetWorkspaceId, "ws-a")
  assert.deepEqual(fallbackActive.accounts.map((a) => a.id), ["acc-1"])
})

test("resolvePublishWorkspace filters by local socialAccountIds on Desktop instead of remote workspaceId", () => {
  const localWs = makeWorkspace("local-ws-1", "Local Gaming", ["acc-2", "acc-3"])
  const workspacesById = new Map([[localWs.id, localWs]])

  const desktopResult = resolvePublishWorkspace({
    clipOrJobWorkspaceId: "local-ws-1",
    activeWorkspaceUuidOrNull: null,
    workspacesById,
    accounts,
    desktop: true,
  })
  assert.equal(desktopResult.targetWorkspaceId, "local-ws-1")
  assert.deepEqual(desktopResult.accounts.map((a) => a.id), ["acc-2", "acc-3"])

  const emptyWs = makeWorkspace("local-ws-empty", "Empty", [])
  const emptyResult = resolvePublishWorkspace({
    clipOrJobWorkspaceId: "local-ws-empty",
    activeWorkspaceUuidOrNull: null,
    workspacesById: new Map([[emptyWs.id, emptyWs]]),
    accounts,
    desktop: true,
  })
  assert.deepEqual(emptyResult.accounts, [])
})

test("resolveSocialAccountWorkspaceId reads account.workspaceId on Web and socialAccountIds on Desktop", () => {
  const localWsA = makeWorkspace("local-a", "A", ["acc-3"])
  const localWsB = makeWorkspace("local-b", "B", ["acc-1"])
  const list = [localWsA, localWsB]

  assert.equal(resolveSocialAccountWorkspaceId(accounts[0], list, false), "ws-a")
  assert.equal(resolveSocialAccountWorkspaceId(accounts[2], list, false), null)

  assert.equal(resolveSocialAccountWorkspaceId(accounts[0], list, true), "local-b")
  assert.equal(resolveSocialAccountWorkspaceId(accounts[1], list, true), null)
  assert.equal(resolveSocialAccountWorkspaceId(accounts[2], list, true), "local-a")
})
