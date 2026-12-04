import { useQuery, type QueryClient } from "@tanstack/react-query"
import { useSyncExternalStore } from "react"
import type { ClipRemoteLink } from "@clipper/shared"
import { fetchPublicationSummaries, isUploadingPublication, linkedRemoteClipId, publicationSummariesKey, type ClipPublicationSummary } from "@/lib/api"
import { cachedPublishApiBase, getPublishSession, getPublishSessionRevision, subscribePublishSession } from "@/lib/desktop"
import { useRuntime } from "@/lib/use-runtime"

const BATCH_SIZE = 50
type PublicationSummaries = Record<string, ClipPublicationSummary[]>

export async function invalidatePublicationSummaries(client: QueryClient) {
  await client.cancelQueries({ queryKey: publicationSummariesKey })
  await client.invalidateQueries({ queryKey: publicationSummariesKey })
}

export function useDesktopClipPublications(clips: Partial<ClipRemoteLink>[]) {
  const { isDesktop, publishEnabled } = useRuntime()
  const sessionRevision = useSyncExternalStore(subscribePublishSession, getPublishSessionRevision, () => 0)
  const base = cachedPublishApiBase()
  const remoteIds = [...new Set(clips.map(linkedRemoteClipId).filter((id) => id !== null))].sort()
  const enabled = isDesktop && publishEnabled && Boolean(getPublishSession()) && remoteIds.length > 0

  const { data } = useQuery<PublicationSummaries>({
    queryKey: [...publicationSummariesKey, base, sessionRevision, remoteIds],
    enabled,
    queryFn: async ({ signal }) => {
      if (sessionRevision !== getPublishSessionRevision() || base !== cachedPublishApiBase()) return {}
      const batches: Promise<PublicationSummaries>[] = []
      for (let start = 0; start < remoteIds.length; start += BATCH_SIZE) {
        batches.push(fetchPublicationSummaries(remoteIds.slice(start, start + BATCH_SIZE), signal).catch(() => ({})))
      }
      const summaries = await Promise.all(batches)
      return Object.fromEntries(summaries.flatMap((batch) => Object.entries(batch ?? {})))
    },
    refetchInterval: (query) =>
      Object.values(query.state.data ?? {}).some((items) => items.some((item) => isUploadingPublication(item.status)))
        ? 3000
        : false,
  })

  return enabled ? data : undefined
}
