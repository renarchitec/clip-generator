import { isDesktopBuild } from "@/lib/desktop"
import { getDesktopYouTubeReviewUrl } from "@/lib/embed"
import type { PlayerCommand, PlayerEvent } from "@/lib/review-playback"

type Media = { videoId: string; startSeconds: number; endSeconds: number }
type Player = {
  loadVideoById: (media: Media) => void
  cueVideoById: (media: Media) => void
  pauseVideo: () => void
  getCurrentTime: () => number
  getPlayerState: () => number
  destroy: () => void
}
type PlayerConstructor = new (frame: HTMLIFrameElement, options: {
  host: string
  events: {
    onReady: () => void
    onStateChange: (event: { data: number }) => void
    onError: (event: { data: number }) => void
    onAutoplayBlocked: () => void
  }
}) => Player

let loading: Promise<PlayerConstructor> | undefined

function loadPlayer() {
  const win = window as Window & { YT?: { Player?: PlayerConstructor }; onYouTubeIframeAPIReady?: () => void }
  if (win.YT?.Player) return Promise.resolve(win.YT.Player)
  if (loading) return loading
  loading = new Promise<PlayerConstructor>((resolve, reject) => {
    const previous = win.onYouTubeIframeAPIReady
    const script = document.createElement("script")
    const timer = window.setTimeout(fail, 12_000)
    function cleanup() {
      clearTimeout(timer)
      script.onerror = null
      if (win.onYouTubeIframeAPIReady === ready) win.onYouTubeIframeAPIReady = previous
    }
    function fail() {
      cleanup()
      script.remove()
      loading = undefined
      reject(new Error("YouTube API unavailable"))
    }
    function ready() {
      if (win.YT?.Player) {
        cleanup()
        resolve(win.YT.Player)
      } else fail()
      previous?.call(win)
    }
    win.onYouTubeIframeAPIReady = ready
    script.src = "https://www.youtube.com/iframe_api"
    script.async = true
    script.onerror = fail
    document.head.append(script)
  })
  return loading
}

export function connectReviewPlayer(host: HTMLElement, videoId: string, receive: (event: PlayerEvent) => void) {
  let disposed = false
  let op = 0
  let player: Player | undefined
  let port: MessagePort | undefined
  let poll: number | undefined
  const frame = document.createElement("iframe")
  frame.title = "YouTube"
  frame.allow = "autoplay; encrypted-media; picture-in-picture"
  frame.referrerPolicy = "strict-origin-when-cross-origin"
  frame.className = "h-full w-full border-0"
  const emit = (event: PlayerEvent) => {
    if (!disposed) receive(event)
  }
  const fail = () => emit({ type: "error", code: "player_error", op })

  if (isDesktopBuild()) {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("")
    const src = getDesktopYouTubeReviewUrl(videoId, nonce)
    if (src) {
      const wrapperOrigin = new URL(src).origin
      frame.onload = () => {
        if (disposed || port) return
        const channel = new MessageChannel()
        port = channel.port1
        port.onmessage = ({ data }) => emit(data)
        frame.contentWindow?.postMessage({ type: "dartclip:yt-connect", nonce }, wrapperOrigin, [channel.port2])
      }
      frame.src = src
      host.append(frame)
    } else queueMicrotask(fail)
  } else {
    loadPlayer().then(Player => {
      if (disposed) return
      const src = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`)
      src.search = new URLSearchParams({
        enablejsapi: "1", origin: window.location.origin, playsinline: "1", controls: "0", disablekb: "1", rel: "0",
      }).toString()
      frame.src = src.href
      host.append(frame)
      player = new Player(frame, {
        host: src.origin,
        events: {
          onReady: () => queueMicrotask(() => emit({ type: "ready" })),
          onError: ({ data }) => emit({ type: "error", code: data, op }),
          onAutoplayBlocked: () => emit({ type: "autoplayBlocked", op }),
          onStateChange: ({ data: state }) => {
            if (!player || disposed) return
            clearInterval(poll)
            if (state === 1 || state === 3) {
              poll = window.setInterval(() => {
                if (player) emit({ type: "time", state: player.getPlayerState(), currentTime: player.getCurrentTime(), op })
              }, 100)
            }
            emit({ type: "state", state, currentTime: player.getCurrentTime(), op })
          },
        },
      })
    }).catch(fail)
  }

  return {
    send(command: PlayerCommand) {
      op = command.op
      try {
        if (port) port.postMessage(command.type === "pause" ? command : { ...command, videoId })
        else if (command.type === "pause") player?.pauseVideo()
        else {
          const media = { videoId, startSeconds: command.startSeconds, endSeconds: command.endSeconds }
          if (command.type === "load") player?.loadVideoById(media)
          else player?.cueVideoById(media)
        }
      } catch { fail() }
    },
    dispose() {
      disposed = true
      clearInterval(poll)
      frame.onload = null
      port?.postMessage({ type: "dispose", op })
      port?.close()
      player?.destroy()
      frame.remove()
    },
  }
}
