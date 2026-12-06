import {
  WORKSPACE_COLORS,
  WORKSPACE_ICONS,
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_NAME_MAX,
  WORKSPACE_UNCATEGORIZED,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspacePreset,
  type WorkspaceResponse,
} from "@clipper/shared"
import { useQuery } from "@tanstack/react-query"
import {
  Code2,
  Film,
  Folder,
  Gamepad2,
  GraduationCap,
  Laugh,
  Mic,
  Music,
  Trophy,
  Tv,
  type LucideIcon,
} from "lucide-react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { fetchWorkspaces, workspacesKey } from "@/lib/api"
import type { TemplateSummaryLabels } from "@/lib/workspace-templates"
import type { useT } from "@/lib/i18n"

export {
  resolvePublishWorkspace,
  resolveSocialAccountWorkspaceId,
  type PublishAccountLike,
  type ResolvedPublishWorkspace,
} from "@/lib/publish-workspace"

export {
  WORKSPACE_COLORS,
  WORKSPACE_ICONS,
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_NAME_MAX,
  WORKSPACE_UNCATEGORIZED,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspacePreset,
  type WorkspaceResponse,
}

export const ACTIVE_WORKSPACE_STORAGE_KEY = "clipper_active_workspace"

export type ActiveWorkspaceSelection = "all" | typeof WORKSPACE_UNCATEGORIZED | (string & {})

export const WORKSPACE_COLOR_STYLES: Record<WorkspaceColor, { dot: string; swatch: string }> = {
  slate: { dot: "bg-slate-500 dark:bg-slate-400", swatch: "bg-slate-500" },
  red: { dot: "bg-red-500/85 dark:bg-red-400", swatch: "bg-red-500/85" },
  orange: { dot: "bg-orange-500/85 dark:bg-orange-400", swatch: "bg-orange-500/85" },
  amber: { dot: "bg-amber-500/90 dark:bg-amber-400", swatch: "bg-amber-500/90" },
  emerald: { dot: "bg-emerald-500/85 dark:bg-emerald-400", swatch: "bg-emerald-500/85" },
  teal: { dot: "bg-teal-500/85 dark:bg-teal-400", swatch: "bg-teal-500/85" },
  sky: { dot: "bg-sky-500/85 dark:bg-sky-400", swatch: "bg-sky-500/85" },
  indigo: { dot: "bg-indigo-500/85 dark:bg-indigo-400", swatch: "bg-indigo-500/85" },
  violet: { dot: "bg-violet-500/85 dark:bg-violet-400", swatch: "bg-violet-500/85" },
  rose: { dot: "bg-rose-500/85 dark:bg-rose-400", swatch: "bg-rose-500/85" },
}

export const WORKSPACE_ICON_COMPONENTS: Record<WorkspaceIcon, LucideIcon> = {
  folder: Folder,
  gamepad: Gamepad2,
  mic: Mic,
  graduation: GraduationCap,
  trophy: Trophy,
  laugh: Laugh,
  film: Film,
  music: Music,
  code: Code2,
  tv: Tv,
}

export function workspaceColorDotClass(color: WorkspaceColor | null | undefined): string | null {
  return color && color in WORKSPACE_COLOR_STYLES ? WORKSPACE_COLOR_STYLES[color].dot : null
}

export function workspaceIconComponent(icon: WorkspaceIcon | null | undefined): LucideIcon {
  return icon && icon in WORKSPACE_ICON_COMPONENTS ? WORKSPACE_ICON_COMPONENTS[icon] : Folder
}

export function buildWorkspaceSummaryLabels(t: ReturnType<typeof useT>): TemplateSummaryLabels {
  return {
    auto: t.autoMode,
    manual: t.manualMode,
    facecam: t.facecam,
    twoSpeakers: t.twoSpeakers,
    splitScreen: t.workspaceTemplateChipSplit,
    captions: t.burnCaptions,
    hook: t.workspaceTemplateChipHook,
    watermark: t.workspaceTemplateChipWatermark,
    sourceWatermark: t.workspaceTemplateChipSourceWatermark,
    outro: t.outro,
    brief: t.workspaceTemplateChipBrief,
    hashtags: t.customHashtags,
    reframe: {
      center_crop: t.centerCrop,
      free_crop: t.freeCrop,
      face_tracking: t.faceTracking,
      blurred_fill: t.blurredFill,
      black_bars: t.blackBars,
    },
  }
}

export function matchesWorkspaceFilter(
  jobWorkspaceId: string | null | undefined,
  selection: ActiveWorkspaceSelection,
): boolean {
  if (selection === "all") return true
  if (selection === WORKSPACE_UNCATEGORIZED) return !jobWorkspaceId
  return jobWorkspaceId === selection
}

function readStoredWorkspace(): ActiveWorkspaceSelection {
  if (typeof window === "undefined") return "all"
  try {
    const raw = window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)?.trim()
    return raw ? raw : "all"
  } catch {
    return "all"
  }
}

function writeStoredWorkspace(value: ActiveWorkspaceSelection) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, value)
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

type PresetGetter = () => WorkspacePreset

interface WorkspaceContextValue {
  workspaces: WorkspaceResponse[]
  workspacesById: ReadonlyMap<string, WorkspaceResponse>
  isPending: boolean
  isSuccess: boolean
  isError: boolean
  isFetched: boolean
  hydrated: boolean
  refetch: () => Promise<unknown>
  activeWorkspaceId: ActiveWorkspaceSelection
  effectiveWorkspaceId: ActiveWorkspaceSelection
  setActiveWorkspaceId: (next: ActiveWorkspaceSelection) => void
  activeWorkspace: WorkspaceResponse | null
  activeWorkspaceUuidOrNull: string | null
  registerPresetGetter: (getter: PresetGetter) => () => void
  getCurrentPreset: () => WorkspacePreset | null
  hasPresetGetter: boolean
  enableFetch: () => () => void
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState<ActiveWorkspaceSelection>("all")
  const [hydrated, setHydrated] = useState(false)
  const [fetchSubscribers, setFetchSubscribers] = useState(0)
  const presetGetterRef = useRef<PresetGetter | null>(null)
  const [hasPresetGetter, setHasPresetGetter] = useState(false)

  useEffect(() => {
    setActiveWorkspaceIdState(readStoredWorkspace())
    setHydrated(true)
  }, [])

  const setActiveWorkspaceId = useCallback((next: ActiveWorkspaceSelection) => {
    const normalized = next.trim() || "all"
    setActiveWorkspaceIdState(normalized)
    writeStoredWorkspace(normalized)
  }, [])

  const enableFetch = useCallback(() => {
    setFetchSubscribers((count) => count + 1)
    return () => setFetchSubscribers((count) => Math.max(0, count - 1))
  }, [])

  const registerPresetGetter = useCallback((getter: PresetGetter) => {
    presetGetterRef.current = getter
    setHasPresetGetter(true)
    return () => {
      if (presetGetterRef.current === getter) {
        presetGetterRef.current = null
        setHasPresetGetter(false)
      }
    }
  }, [])

  const getCurrentPreset = useCallback(() => presetGetterRef.current?.() ?? null, [])

  const queryEnabled = fetchSubscribers > 0
  const workspacesQuery = useQuery({
    queryKey: workspacesKey,
    queryFn: fetchWorkspaces,
    staleTime: 30_000,
    enabled: queryEnabled,
  })

  const workspaces = workspacesQuery.data ?? []
  const workspacesById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  )

  useEffect(() => {
    if (!hydrated || !workspacesQuery.isSuccess) return
    if (activeWorkspaceId === "all" || activeWorkspaceId === WORKSPACE_UNCATEGORIZED) return
    if (!workspacesById.has(activeWorkspaceId)) {
      setActiveWorkspaceId("all")
    }
  }, [hydrated, workspacesQuery.isSuccess, activeWorkspaceId, workspacesById, setActiveWorkspaceId])

  const activeWorkspace = useMemo(() => {
    if (activeWorkspaceId === "all" || activeWorkspaceId === WORKSPACE_UNCATEGORIZED) return null
    return workspacesById.get(activeWorkspaceId) ?? null
  }, [activeWorkspaceId, workspacesById])

  const effectiveWorkspaceId: ActiveWorkspaceSelection =
    activeWorkspaceId !== "all" &&
    activeWorkspaceId !== WORKSPACE_UNCATEGORIZED &&
    workspacesQuery.isError
      ? "all"
      : activeWorkspaceId

  const activeWorkspaceUuidOrNull = activeWorkspace ? activeWorkspace.id : null
  const refetch = useCallback(() => workspacesQuery.refetch(), [workspacesQuery])

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      workspaces,
      workspacesById,
      isPending: queryEnabled && workspacesQuery.isPending,
      isSuccess: workspacesQuery.isSuccess,
      isError: workspacesQuery.isError,
      isFetched: workspacesQuery.isFetched,
      hydrated,
      refetch,
      activeWorkspaceId,
      effectiveWorkspaceId,
      setActiveWorkspaceId,
      activeWorkspace,
      activeWorkspaceUuidOrNull,
      registerPresetGetter,
      getCurrentPreset,
      hasPresetGetter,
      enableFetch,
    }),
    [
      workspaces,
      workspacesById,
      queryEnabled,
      workspacesQuery.isPending,
      workspacesQuery.isSuccess,
      workspacesQuery.isError,
      workspacesQuery.isFetched,
      hydrated,
      refetch,
      activeWorkspaceId,
      effectiveWorkspaceId,
      setActiveWorkspaceId,
      activeWorkspace,
      activeWorkspaceUuidOrNull,
      registerPresetGetter,
      getCurrentPreset,
      hasPresetGetter,
      enableFetch,
    ],
  )

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export function useWorkspaces(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext)
  if (!value) throw new Error("useWorkspaces must be used within WorkspaceProvider")
  return value
}

export function useActiveWorkspace() {
  const { activeWorkspaceId, setActiveWorkspaceId, activeWorkspace, activeWorkspaceUuidOrNull } = useWorkspaces()
  return { activeWorkspaceId, setActiveWorkspaceId, activeWorkspace, activeWorkspaceUuidOrNull }
}

/** Enables the workspaces query only while authenticated routes using WorkspaceShell are mounted. */
export function useEnableWorkspacesQuery() {
  const { enableFetch } = useWorkspaces()
  useEffect(() => enableFetch(), [enableFetch])
}
