import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useWorkspaceUser } from '@/lib/demo-context'
import {
  ACTIVE_RENDERS_PATH, activeRendersInterval, finishedRenderIds, type ActiveEditorRenders,
} from '@/lib/clip-editor'

const EMPTY: string[] = []

/**
 * Ids of the user's clips being re-rendered by the clip editor. Every card shares one query.
 * Only the poller (`poll`, mounted once in the workspace shell) fetches it, so cards stay cheap:
 * every 3s while something renders, every 15s and on window focus otherwise. Demo and signed-out
 * pages never request it and failures stay silent. When a clip leaves the list its media changed,
 * so clip data and its poster are refreshed.
 */
export function useEditorRenderingIds({ poll = false }: { poll?: boolean } = {}): string[] {
  const { user, isDemo } = useWorkspaceUser()
  const client = useQueryClient()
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
  return data?.clipIds ?? EMPTY
}

/** Mount once inside the workspace provider so the active-render list stays fresh on every page. */
export function EditorRenderPoller() {
  useEditorRenderingIds({ poll: true })
  return null
}
