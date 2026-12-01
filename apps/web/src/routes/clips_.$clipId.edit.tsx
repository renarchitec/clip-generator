import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm, useStore } from "@tanstack/react-form"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { WorkspaceShell } from "@/components/chrome"
import { Button } from "@/components/ui/button"
import { EditorCropPreview } from '@/components/editor-crop-preview'
import { CaptionStyleEditor } from "@/components/caption-style-editor"
import { DEFAULT_CAPTION_STYLE } from "@/lib/caption-style"
import { getCurrentUser } from "@/lib/auth"
import { api, type ApiError } from "@/lib/api"
import {
  conflictRenderId,
  cropMax,
  defaultLayout,
  renderPollInterval,
  renderStatusPath,
  validTrim,
  type EditorData,
  type RenderStatus,
  type Settings,
} from "@/lib/clip-editor"
import { hookTemplates, parseHookTemplate } from "@/lib/hook-template"
import { DEFAULT_SOURCE_WATERMARK } from "@/lib/source-watermark"
import { normalizeJobWatermarks, type Watermark } from "@/lib/watermark"
import type { Outro } from "@/lib/outro"

export const Route = createFileRoute("/clips_/$clipId/edit")({
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user)
      throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: EditorPage,
})
const endpoint = (id: string) => `/clips/${encodeURIComponent(id)}/editor`
function EditorPage() {
  const { clipId } = Route.useParams()
  const { user } = Route.useRouteContext()
  const query = useQuery({
    queryKey: ["clip-editor", clipId],
    queryFn: () => api<EditorData>(endpoint(clipId)),
  })
  return (
    <WorkspaceShell user={user}>
      <div className="mx-auto w-full max-w-6xl space-y-4 p-4 sm:p-8">
        <Link to="/clips" className="text-sm underline">
          Back to clips
        </Link>
        {query.data ? (
          <Editor key={clipId} data={query.data} />
        ) : query.error ? (
          <p role="alert">
            {query.error.message}{" "}
            <Button onClick={() => query.refetch()}>Retry</Button>
          </p>
        ) : (
          <p role="status">Loading clip editor…</p>
        )}
      </div>
    </WorkspaceShell>
  )
}
const control = "w-full rounded-md border bg-background px-3 py-2 text-sm"
function Editor({ data }: { data: EditorData }) {
  const { clip } = data
  const form = useForm({ defaultValues: { settings: data.settings } })
  const s = useStore(form.store, (state) => state.values.settings)
  const patch = (changes: Partial<Settings>) =>
    form.setFieldValue("settings", (old) => ({ ...old, ...changes }))
  const layout = s.facecamLayout
  const video = useRef<HTMLVideoElement>(null)
  const [cursor, setCursor] = useState(s.start)
  const [duration, setDuration] = useState(0)
  const navigate = Route.useNavigate()
  const client = useQueryClient()
  const marks = useQuery({
    queryKey: ["editor-watermarks"],
    queryFn: () => api<Watermark[]>("/watermarks"),
  })
  const outros = useQuery({
    queryKey: ["editor-outros"],
    queryFn: () => api<Outro[]>("/outros"),
  })
  const activeRenderId = data.activeRender?.renderId
  const [render, setRender] = useState<{ id: string } | null>(
    activeRenderId ? { id: activeRenderId } : null,
  )
  useEffect(() => {
    if (activeRenderId) setRender((current) => current ?? { id: activeRenderId })
  }, [activeRenderId])
  const mutation = useMutation({
    mutationFn: (mode: "new" | "overwrite") =>
      api<{ renderId: string; status: "rendering" }>(endpoint(clip.id), {
        method: "POST",
        body: JSON.stringify({ mode, settings: s }),
      }),
    onSuccess: ({ renderId }) => setRender({ id: renderId }),
    onError: (error) => {
      // Already rendering (e.g. from another tab): follow that render instead of failing.
      const id = conflictRenderId(error)
      if (id) setRender({ id })
    },
  })
  const status = useQuery({
    queryKey: ["clip-editor", clip.id, "render", render?.id],
    queryFn: () => api<RenderStatus>(renderStatusPath(clip.id, render!.id)),
    enabled: !!render,
    retry: false,
    refetchInterval: (query) =>
      renderPollInterval(
        query.state.data,
        (query.state.error as ApiError | null)?.status,
      ),
  })
  const renderState = status.data?.status
  const statusLost = (status.error as ApiError | null)?.status === 404
  const rendering =
    mutation.isPending || (!!render && !statusLost && (!renderState || renderState === "rendering"))
  useEffect(() => {
    if (!render || (renderState !== "done" && !statusLost)) return
    // Invalidate every cached clip query (incl. posters) so an overwrite shows the new render.
    void client.invalidateQueries()
    if (statusLost) return
    toast.success("Clip saved")
    const clipId = status.data?.clipId
    if (clipId && clipId !== clip.id)
      void navigate({ to: "/clips/$clipId/edit", params: { clipId } })
    else void navigate({ to: "/clips" })
  }, [render, renderState, statusLost, status.data?.clipId, clip.id, client, navigate])
  const offset = data.sourceUrl ? 0 : clip.startSec
  const seek = (absolute: number) => {
    if (video.current)
      video.current.currentTime = Math.max(0, absolute - offset)
    setCursor(absolute)
  }
  const valid = validTrim(s.start, s.end)
  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight">Edit clip</h1>
      <p className="break-words text-muted-foreground">{clip.title}</p>
      <fieldset
        disabled={rendering}
        className="grid min-w-0 items-start gap-8 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
      >
        <div className="min-w-0 space-y-4 lg:sticky lg:top-4">
          <figure>
            <video
              ref={video}
              src={data.sourceUrl || `/api/clips/${clip.id}/stream`}
              controls
              playsInline
              preload="metadata"
              className="h-[min(52vh,32rem)] w-full rounded-lg bg-black object-contain"
              onLoadedMetadata={(e) => {
                setDuration(e.currentTarget.duration)
                seek(s.start)
              }}
              onTimeUpdate={(e) =>
                setCursor(offset + e.currentTarget.currentTime)
              }
            />
            <figcaption className="mt-2 text-sm text-muted-foreground">
              {data.sourceUrl ? "Source preview" : "Saved clip preview"}.
              Changes render when you save.
            </figcaption>
          </figure>
          <h2 className="text-lg font-semibold">Timeline</h2>
          <div className="flex gap-1 text-center text-xs font-medium">
            {s.hookBanner && (
              <span className="rounded bg-secondary p-2">Hook</span>
            )}
            <span className="flex-1 rounded bg-primary p-2 text-primary-foreground">
              Body · {Math.max(0, s.end - s.start).toFixed(1)} s
            </span>
            {s.outro && (
              <span className="rounded bg-secondary p-2">
                Outro · {s.outro.durationSec}s
              </span>
            )}
          </div>
          <label className="block text-sm">
            Playhead · {cursor.toFixed(1)} s
            <input
              className="block w-full"
              type="range"
              min={offset}
              max={duration + offset}
              step="0.1"
              value={cursor}
              onChange={(e) => seek(+e.target.value)}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            {(["start", "end"] as const).map((k) => (
              <label key={k}>
                {k === "start" ? "Trim start" : "Trim end"} (s)
                <input
                  className={control}
                  type="number"
                  min="0"
                  step="0.1"
                  value={Number.isFinite(s[k]) ? s[k] : ""}
                  onChange={(e) => patch({ [k]: e.target.valueAsNumber })}
                />
                <button
                  type="button"
                  className="py-1 text-sm underline"
                  onClick={() => patch({ [k]: Number(cursor.toFixed(1)) })}
                >
                  Use playhead
                </button>
              </label>
            ))}
          </div>
          {!valid && <p role="alert">Set an end time after the start time.</p>}
        </div>
        <div className="min-w-0 space-y-6">
          <section className="space-y-3 border-b pb-5">
            <h2 className="text-lg font-semibold">Framing</h2>
            <label>
              <input
                type="checkbox"
                checked={!!layout}
                onChange={(e) =>
                  patch({
                    facecam: e.target.checked,
                    facecamLayout: e.target.checked ? defaultLayout : null,
                  })
                }
              />{" "}
              Set facecam and content crops
            </label>
            {layout && (
              <>
                <EditorCropPreview video={video} layout={layout} />
                <label className="block">
                  Facecam height · {Math.round(layout.ratio * 100)}%
                  <input
                    className="block w-full"
                    type="range"
                    min="0.1"
                    max="0.9"
                    step="0.01"
                    value={layout.ratio}
                    onChange={(e) =>
                      patch({
                        facecamLayout: { ...layout, ratio: +e.target.value },
                      })
                    }
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={layout.swap}
                    onChange={(e) =>
                      patch({
                        facecamLayout: { ...layout, swap: e.target.checked },
                      })
                    }
                  />{" "}
                  Swap panel order
                </label>
                {(["facecam", "content"] as const).map((panel) => (
                  <fieldset key={panel} className="grid grid-cols-2 gap-2">
                    <legend className="capitalize">{panel} crop</legend>
                    {(["w", "h", "x", "y"] as const).map((k, i) => (
                      <label key={k} className="text-sm">
                        {["Width", "Height", "Left", "Top"][i]} ·{" "}
                        {Math.round(layout[panel][k] * 100)}%
                        <input
                          className="block w-full"
                          type="range"
                          min={i < 2 ? 0.01 : 0}
                          max={cropMax(layout[panel], k)}
                          step="0.01"
                          value={layout[panel][k]}
                          onChange={(e) =>
                            patch({
                              facecamLayout: {
                                ...layout,
                                [panel]: {
                                  ...layout[panel],
                                  [k]: +e.target.value,
                                },
                              },
                            })
                          }
                        />
                      </label>
                    ))}
                  </fieldset>
                ))}
              </>
            )}
          </section>
          <section className="space-y-3 border-b pb-5">
            <h2 className="text-lg font-semibold">Hook and captions</h2>
            <label>
              <input
                type="checkbox"
                checked={!!s.hookBanner}
                onChange={(e) => patch({ hookBanner: e.target.checked })}
              />{" "}
              Show hook
            </label>
            {s.hookBanner && (
              <>
                <label className="block">
                  Hook text
                  <textarea
                    className={control}
                    value={s.hookText ?? ""}
                    onChange={(e) => patch({ hookText: e.target.value })}
                  />
                </label>
                <label className="block">
                  Hook template
                  <select
                    className={control}
                    value={parseHookTemplate(s.hookTemplate)}
                    onChange={(e) =>
                      patch({ hookTemplate: parseHookTemplate(e.target.value) })
                    }
                  >
                    {hookTemplates.map((t) => (
                      <option key={t} value={t}>
                        {t.replaceAll("_", " ")}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <label className="block">
              <input
                type="checkbox"
                checked={s.captions}
                onChange={(e) => patch({ captions: e.target.checked })}
              />{" "}
              Show captions
            </label>
            {s.captions && (
              <CaptionStyleEditor
                value={s.captionStyle ?? DEFAULT_CAPTION_STYLE}
                onChange={(captionStyle) => patch({ captionStyle })}
              />
            )}
          </section>
          <section className="space-y-3">
            <h2 className="text-lg font-semibold">Watermarks and outro</h2>
            <label className="block">
              Watermark
              <select
                className={control}
                value={
                  normalizeJobWatermarks(s.watermark)[0]?.watermarkId ?? ""
                }
                onChange={(e) =>
                  patch({
                    watermark: e.target.value
                      ? {
                          watermarkId: e.target.value,
                          x: 0.05,
                          y: 0.05,
                          scale: 0.2,
                          opacity: 1,
                          filePath: null,
                        }
                      : null,
                  })
                }
              >
                <option value="">None</option>
                {marks.data?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!s.sourceWatermark}
                onChange={(e) =>
                  patch({
                    sourceWatermark: e.target.checked
                      ? DEFAULT_SOURCE_WATERMARK
                      : null,
                  })
                }
              />{" "}
              Show source watermark
            </label>
            <label className="block">
              Outro
              <select
                className={control}
                value={s.outro?.outroId ?? ""}
                onChange={(e) => {
                  const asset = outros.data?.find(
                    (a) => a.id === e.target.value,
                  )
                  patch({
                    outro: asset
                      ? {
                          outroId: asset.id,
                          durationSec: asset.durationSec,
                          filePath: null,
                        }
                      : null,
                  })
                }}
              >
                <option value="">None</option>
                {outros.data?.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            {(marks.error || outros.error) && (
              <p role="alert">Could not load the asset library.</p>
            )}
          </section>
          <div className="flex flex-wrap gap-2 border-t pt-4">
            <Button disabled={!valid} onClick={() => mutation.mutate("new")}>
              Save as new clip
            </Button>
            <Button
              variant="outline"
              disabled={!valid}
              onClick={() => {
                if (
                  window.confirm("Replace this clip with the edited version?")
                )
                  mutation.mutate("overwrite")
              }}
            >
              Overwrite clip
            </Button>
          </div>
          {rendering && (
            <p role="status">
              Rendering clip… You can leave this page; the render keeps going.
            </p>
          )}
          {mutation.error && !render && <p role="alert">{mutation.error.message}</p>}
          {renderState === "failed" && (
            <p role="alert">{status.data?.error ?? "Render failed."}</p>
          )}
          {statusLost && (
            <p role="alert">
              Render status was lost. Check the{" "}
              <Link to="/clips" className="underline">
                clips list
              </Link>
              .
            </p>
          )}
          {render && status.error && !statusLost && (
            <p role="alert">Could not check render status. Retrying…</p>
          )}
        </div>
      </fieldset>
    </>
  )
}
