import { apiUrl } from "./desktop.ts"

export function posterPath(
  id: string | undefined,
  owner: string | undefined,
  demo: boolean,
  editorRevision?: number,
) {
  if (!id || !owner || demo) return null
  const suffix = typeof editorRevision === "number" && editorRevision > 0 ? `?v=${editorRevision}` : ""
  return apiUrl(`/clips/${encodeURIComponent(id)}/thumbnail${suffix}`)
}

export async function loadPoster(path: string, signal: AbortSignal): Promise<Blob | null> {
  try {
    const response = await fetch(path, { credentials: 'same-origin', signal })
    if (!response.ok) return null
    const blob = await response.blob()
    // A corrupt image (or an HTML sign-in response) should use the stream frame too.
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      return blob
    } finally { URL.revokeObjectURL(url) }
  } catch (error) {
    if (signal.aborted) throw error
    return null
  }
}
