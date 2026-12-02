export type FileLike = { name: string; type: string; size: number }

export type UploadPlan<F extends FileLike> = {
  /** Valid files that fit in the remaining quota, in selection order. */
  accepted: F[]
  /** Files rejected before upload (wrong type or too large). */
  rejected: Array<{ name: string; kind: "type" | "size" }>
  /** Valid files dropped because the library has no room for them. */
  skipped: number
  room: number
}

/** Splits a multi-file selection into uploads, validation failures and files over the quota. */
export function planImageUpload<F extends FileLike>(files: readonly F[], options: { types: readonly string[]; maxBytes: number; used: number; limit: number }): UploadPlan<F> {
  const room = Math.max(0, options.limit - options.used)
  const rejected: UploadPlan<F>["rejected"] = []
  const valid: F[] = []
  for (const file of files) {
    if (!options.types.includes(file.type)) rejected.push({ name: file.name, kind: "type" })
    else if (file.size > options.maxBytes) rejected.push({ name: file.name, kind: "size" })
    else valid.push(file)
  }
  return { accepted: valid.slice(0, room), rejected, skipped: Math.max(0, valid.length - room), room }
}

/** Runs `task` over `items` with at most `concurrency` in flight; never rejects. */
export async function runPool<T, R>(items: readonly T[], concurrency: number, task: (item: T) => Promise<R>, onSettled?: (done: number) => void): Promise<Array<{ item: T; ok: true; value: R } | { item: T; ok: false; error: unknown }>> {
  const results: Array<{ item: T; ok: true; value: R } | { item: T; ok: false; error: unknown }> = new Array(items.length)
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      const item = items[index]
      try { results[index] = { item, ok: true, value: await task(item) } }
      catch (error) { results[index] = { item, ok: false, error } }
      onSettled?.(++done)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker))
  return results
}
