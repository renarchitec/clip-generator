export interface BlogSearchParams {
  category?: string
  tag?: string
  q?: string
  page?: number
}

export function validateBlogSearch(search: Record<string, unknown>): BlogSearchParams {
  const category =
    typeof search.category === "string" && search.category.trim() && search.category.trim() !== "all"
      ? search.category.trim()
      : undefined
  const tag =
    typeof search.tag === "string" && search.tag.trim()
      ? search.tag.trim()
      : undefined
  const q =
    typeof search.q === "string" && search.q.trim()
      ? search.q.trim()
      : undefined

  const rawPage =
    typeof search.page === "number"
      ? search.page
      : typeof search.page === "string"
        ? Number.parseInt(search.page, 10)
        : Number.NaN
  const page = Number.isFinite(rawPage) && rawPage > 1 ? Math.floor(rawPage) : undefined

  return {
    ...(category ? { category } : {}),
    ...(tag ? { tag } : {}),
    ...(q ? { q } : {}),
    ...(page ? { page } : {}),
  }
}
