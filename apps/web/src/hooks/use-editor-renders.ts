import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useT } from '@/lib/i18n'
import { useWorkspaceUser } from '@/lib/demo-context'
import {
  ACTIVE_RENDERS_PATH, activeRendersInterval, finishedRenderIds, type ActiveEditorRender, type ActiveEditorRenders,
} from '@/lib/clip-editor'

const EMPTY: string[] = []
const NOTIFIED_KEY = 'clipper:editor-render-notified'

/** True the first time a render outcome is seen in this tab session, so it is announced once. */
function markNotified(renderId: string): boolean {
  try {
    const seen: string[] = JSON.parse(sessionStorage.getItem(NOTIFIED_KEY) ?? '[]')
    if (seen.includes(renderId)) return false
    sessionStorage.setItem(NOTIFIED_KEY, JSON.stringify([...seen, renderId].slice(-50)))
  } catch {
    // Storage unavailable: the toast id still dedupes while the page stays open.
  }
  return true
}

function openClipEditor(clipId: string) {
  if (typeof window === 'undefined') return
  window.location.assign(`/clips/${encodeURIComponent(clipId)}/edit`)
}

function useEditorRenders({ poll = false }: { poll?: boolean } = {}): ActiveEditorRenders | undefined {
  const { user, isDemo } = useWorkspaceUser()
  const client = useQueryClient()
  const t = useT()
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
      const finished = finishedRenderIds(previous, next)
      for (const render of next.finished ?? []) {
        if (!markNotified(render.renderId)) continue
        if (render.status === 'done') {
          toast.success(t.clipEditorSavedToast, {
            id: render.renderId,
            action: { label: t.clipEditorOpenResult, onClick: () => openClipEditor(render.clipId) },
          })
        } else {
          toast.error(render.error ?? t.clipEditorRenderFailed, { id: render.renderId, duration: 10000 })
        }
        finished.push(render.clipId)
      }
      if (finished.length) {
        void client.invalidateQueries({ queryKey: ['jobs'] })
        void client.invalidateQueries({ queryKey: ['clips', 'recent'] })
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

/** Mount once inside the workspace provider so the active-render list stays fresh on every page. */
export function EditorRenderPoller() {
  useEditorRenders({ poll: true })
  return null
}
