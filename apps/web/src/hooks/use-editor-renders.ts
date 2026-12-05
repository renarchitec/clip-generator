import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useRef } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useT } from '@/lib/i18n'
import { useWorkspaceUser } from '@/lib/demo-context'
import {
  ACTIVE_RENDERS_PATH, activeRendersInterval, finishedRenderIds, type ActiveEditorRender, type ActiveEditorRenders,
} from '@/lib/clip-editor'

const EMPTY: string[] = []
const EMPTY_ACTIVE: ActiveEditorRender[] = []
const NOTIFIED_KEY = 'clipper:editor-render-notified'
const NOTIFIED_TTL_MS = 24 * 60 * 60 * 1000
const NOTIFIED_MAX = 200
const memoryNotified = new Set<string>()

/** True only once across open tabs while the notification cache entry is still fresh. */
function markNotified(renderId: string): boolean {
  const now = Date.now()
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIFIED_KEY) ?? '{}') as Record<string, number>
    const entries = Object.entries(raw)
      .filter(([, at]) => typeof at === 'number' && Number.isFinite(at) && now - at < NOTIFIED_TTL_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, NOTIFIED_MAX)
    const seen = Object.fromEntries(entries)
    if (seen[renderId]) return false
    seen[renderId] = now
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(seen))
  } catch {
    if (memoryNotified.has(renderId)) return false
    memoryNotified.add(renderId)
  }
  return true
}

function useEditorRenders({ poll = false }: { poll?: boolean } = {}): ActiveEditorRenders | undefined {
  const { user, isDemo } = useWorkspaceUser()
  const client = useQueryClient()
  const navigate = useNavigate()
  const t = useT()
  const firstPollDone = useRef(false)
  const key = ['clips', 'editor-renders', user?.id] as const
  const { data } = useQuery({
    queryKey: key,
    enabled: poll && Boolean(user) && !isDemo,
    retry: false,
    staleTime: 2000,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => activeRendersInterval(query.state.data),
    queryFn: async () => {
      const previous = client.getQueryData<ActiveEditorRenders>(key)
      const next = await api<ActiveEditorRenders>(ACTIVE_RENDERS_PATH)
      const finishedSet = new Set(finishedRenderIds(previous, next))
      if (!firstPollDone.current) {
        firstPollDone.current = true
        for (const render of next.finished ?? []) markNotified(render.renderId)
      } else {
        for (const render of next.finished ?? []) {
          if (!markNotified(render.renderId)) continue
          if (render.status === 'done') {
            toast.success(t.clipEditorSavedToast, {
              id: render.renderId,
              action: {
                label: t.clipEditorOpenResult,
                onClick: () => void navigate({ to: '/clips/$clipId/edit', params: { clipId: render.clipId } }),
              },
            })
          } else {
            toast.error(render.error ?? t.clipEditorRenderFailed, { id: render.renderId, duration: 10000 })
          }
          finishedSet.add(render.clipId)
          if (render.sourceClipId) finishedSet.add(render.sourceClipId)
        }
      }
      if (finishedSet.size) {
        const finished = [...finishedSet]
        void client.invalidateQueries({ queryKey: ['jobs'] })
        void client.invalidateQueries({ queryKey: ['clips'] })
        void client.invalidateQueries({ queryKey: ['clips', 'recent'] })
        for (const id of finished) {
          void client.invalidateQueries({ queryKey: ['clip-editor', id] })
          void client.invalidateQueries({ queryKey: ['clip-editor-source', id] })
        }
        void client.invalidateQueries({
          queryKey: ['clip-poster'],
          predicate: ({ queryKey }) => finished.some((id) => String(queryKey[2]).includes(`/clips/${encodeURIComponent(id)}/`)),
        })
      }
      return next
    },
  })
  return data
}

/**
 * Ids of the user's clips being re-rendered by the clip editor. Every card shares one query.
 * Only the poller (`poll`, mounted once in the workspace shell) fetches it, so cards stay cheap:
 * every 3s while something renders, every 15s and on window focus otherwise. Demo and signed-out
 * pages never request it and failures stay silent. When a clip leaves the list its media changed,
 * so clip data and its poster are refreshed.
 */
export function useEditorRenderingIds({ poll = false }: { poll?: boolean } = {}): string[] {
  const data = useEditorRenders({ poll })
  return data?.clipIds ?? EMPTY
}

/** Active render state for one clip card, shared from the global poller query cache. */
export function useEditorRenderState(clipId: string | undefined): ActiveEditorRender | null {
  const data = useEditorRenders()
  if (!clipId) return null
  return data?.active?.find((render) => render.clipId === clipId) ?? null
}

/** All active editor renders for the current user, shared from the global poller query cache. */
export function useActiveEditorRenders(): ActiveEditorRender[] {
  const data = useEditorRenders()
  return data?.active ?? EMPTY_ACTIVE
}

/** Mount once inside the workspace provider so the active-render list stays fresh on every page. */
export function EditorRenderPoller() {
  useEditorRenders({ poll: true })
  return null
}
