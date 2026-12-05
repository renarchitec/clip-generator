import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useWorkspaceUser } from '@/lib/demo-context'
import { loadPoster, posterPath } from '@/lib/clip-poster'

export function useClipPoster(id?: string, editorRevision?: number) {
  const { user, isDemo } = useWorkspaceUser()
  const revision = typeof editorRevision === 'number' && editorRevision > 0 ? editorRevision : 0
  const path = posterPath(id, user?.id, isDemo, revision)
  const { data } = useQuery({
    queryKey: ['clip-poster', user?.id, path, revision], enabled: Boolean(path),
    queryFn: ({ signal }) => loadPoster(path!, signal), staleTime: 5 * 60_000,
  })
  const [local, setLocal] = useState<{ blob: Blob; url: string } | null>(null)
  useEffect(() => {
    if (!data) return
    const url = URL.createObjectURL(data)
    setLocal({ blob: data, url })
    return () => URL.revokeObjectURL(url)
  }, [data])
  return { url: path && local && local.blob === data ? local.url : undefined, fallback: !path || data === null }
}
