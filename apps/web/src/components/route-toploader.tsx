import { useEffect, useRef, useState } from "react"
import { useRouter, useRouterState } from "@tanstack/react-router"
import {
  TOPLOADER_COMPLETE_MS,
  TOPLOADER_FADE_MS,
  TOPLOADER_INITIAL_PROGRESS,
  TOPLOADER_MIN_VISIBLE_MS,
  TOPLOADER_START_PROGRESS,
  TOPLOADER_TRICKLE_MS,
  advanceTopLoaderProgress,
  shouldStartTopLoader,
  type TopLoaderPhase,
} from "@/lib/route-toploader"

export function RouteTopLoader() {
  const router = useRouter()
  const routerStatus = useRouterState({ select: (state) => state.status })
  const [phase, setPhase] = useState<TopLoaderPhase>("idle")
  const [progress, setProgress] = useState(0)

  const phaseRef = useRef<TopLoaderPhase>("idle")
  const startedAtRef = useRef(0)
  const prevStatusRef = useRef(routerStatus)
  const rafRef = useRef<number | null>(null)
  const trickleRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const finishDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fadeDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resetDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimers = () => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (trickleRef.current !== null) {
      clearInterval(trickleRef.current)
      trickleRef.current = null
    }
    if (finishDelayRef.current !== null) {
      clearTimeout(finishDelayRef.current)
      finishDelayRef.current = null
    }
    if (fadeDelayRef.current !== null) {
      clearTimeout(fadeDelayRef.current)
      fadeDelayRef.current = null
    }
    if (resetDelayRef.current !== null) {
      clearTimeout(resetDelayRef.current)
      resetDelayRef.current = null
    }
  }

  const updatePhase = (next: TopLoaderPhase) => {
    phaseRef.current = next
    setPhase(next)
  }

  const startRef = useRef<() => void>(() => {})
  const finishRef = useRef<() => void>(() => {})

  startRef.current = () => {
    clearTimers()
    startedAtRef.current = Date.now()

    if (phaseRef.current === "loading") {
      setProgress((current) => Math.max(current, TOPLOADER_INITIAL_PROGRESS))
    } else {
      updatePhase("starting")
      setProgress(TOPLOADER_START_PROGRESS)
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        updatePhase("loading")
        setProgress(TOPLOADER_INITIAL_PROGRESS)
      })
    }

    trickleRef.current = setInterval(() => {
      setProgress((current) => advanceTopLoaderProgress(current))
    }, TOPLOADER_TRICKLE_MS)
  }

  finishRef.current = () => {
    if (phaseRef.current !== "starting" && phaseRef.current !== "loading") return
    if (trickleRef.current !== null) {
      clearInterval(trickleRef.current)
      trickleRef.current = null
    }
    if (finishDelayRef.current !== null) {
      clearTimeout(finishDelayRef.current)
      finishDelayRef.current = null
    }

    const complete = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      updatePhase("completing")
      setProgress(1)
      fadeDelayRef.current = setTimeout(() => {
        fadeDelayRef.current = null
        updatePhase("fading")
        resetDelayRef.current = setTimeout(() => {
          resetDelayRef.current = null
          updatePhase("idle")
          setProgress(0)
        }, TOPLOADER_FADE_MS)
      }, TOPLOADER_COMPLETE_MS)
    }

    const elapsed = Date.now() - startedAtRef.current
    const waitMs = Math.max(0, TOPLOADER_MIN_VISIBLE_MS - elapsed)
    if (waitMs > 0) {
      finishDelayRef.current = setTimeout(() => {
        finishDelayRef.current = null
        complete()
      }, waitMs)
    } else {
      complete()
    }
  }

  useEffect(() => {
    const unsubBeforeNavigate = router.subscribe("onBeforeNavigate", (event) => {
      if (shouldStartTopLoader(event)) {
        startRef.current()
      }
    })
    const unsubResolved = router.subscribe("onResolved", () => {
      finishRef.current()
    })

    return () => {
      unsubBeforeNavigate()
      unsubResolved()
      clearTimers()
    }
  }, [router])

  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = routerStatus
    if (prev === "pending" && routerStatus === "idle") {
      finishRef.current()
    }
  }, [routerStatus])

  const visible = phase === "starting" || phase === "loading" || phase === "completing"
  const barTransition =
    phase === "idle" || phase === "starting"
      ? "none"
      : phase === "completing"
        ? `transform ${TOPLOADER_COMPLETE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
        : "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)"

  return (
    <div
      aria-hidden="true"
      data-testid="route-toploader"
      data-state={phase}
      className="route-toploader pointer-events-none fixed inset-x-0 top-0 z-50 h-[2.5px] overflow-hidden"
      style={{
        opacity: visible ? 1 : 0,
        transition: phase === "fading" ? `opacity ${TOPLOADER_FADE_MS}ms ease-out` : "none",
      }}
    >
      <div
        className="route-toploader__bar h-full w-full origin-left bg-primary"
        style={{
          transform: `scaleX(${progress})`,
          transition: barTransition,
        }}
      />
    </div>
  )
}
