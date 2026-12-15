import { primaryOutputDuration, primaryOutputToSource, primarySourceToOutput } from "./split-cuts.ts"
import type { MediaCutSegment } from "./split-screen.ts"

export type PlayerCommand =
  | { type: "load" | "cue"; op: number; startSeconds: number; endSeconds: number }
  | { type: "pause"; op: number }

export type PlayerEvent =
  | { type: "connected" | "ready" }
  | { type: "state" | "time"; state: number; currentTime: number; op: number }
  | { type: "autoplayBlocked"; op: number }
  | { type: "error"; code: number | string; op: number | null }

export type PlaybackAction = PlayerEvent
  | { type: "toggle" | "replay" }
  | { type: "scrub"; position: number }
  | { type: "edit"; segments: MediaCutSegment[] }
  | { type: "timeout"; op: number }

export function initialPlayback(segments: MediaCutSegment[], now: number) {
  return {
    segments, total: primaryOutputDuration(segments), index: 0, position: 0,
    source: segments[0].startSec, observedAt: now, op: 0,
    ready: false, playing: false, ended: false, settled: false,
    deadline: now + 15_000, error: null as number | string | null,
  }
}

type Playback = ReturnType<typeof initialPlayback>
type Transition = { state: Playback; command?: PlayerCommand }

function jump(state: Playback, position: number, playing: boolean, now: number): Transition {
  const { segmentIndex: index, sourceTime, ended } = primaryOutputToSource(state.segments, position)
  const op = state.op + 1
  const { startSec, endSec } = state.segments[index]
  const startSeconds = position === primaryOutputDuration(state.segments.slice(0, index))
    ? startSec
    : Math.max(startSec, Math.min(endSec - 0.0001, sourceTime))
  return {
    state: {
      ...state, index, op, position: ended ? state.total : Math.max(0, position),
      source: ended ? endSec : startSeconds, observedAt: now,
      ended, playing: playing && !ended, settled: false, deadline: ended ? 0 : now + 10_000,
    },
    command: ended
      ? { type: "pause", op }
      : { type: playing ? "load" : "cue", op, startSeconds, endSeconds: endSec },
  }
}

export function advancePlayback(state: Playback, action: PlaybackAction, now: number): Transition {
  if (state.error !== null || ("op" in action && action.op !== state.op && !(action.op === null && !state.ready))) return { state }
  switch (action.type) {
    case "connected": return { state }
    case "ready":
      return state.ready ? { state } : jump({ ...state, ready: true }, 0, true, now)
    case "error":
      return { state: { ...state, error: action.code, playing: false, deadline: 0 } }
    case "timeout":
      if (!state.deadline || now < state.deadline) return { state }
      return { state: { ...state, error: "timeout", playing: false, deadline: 0 } }
    case "edit": {
      if (action.segments.length === state.segments.length && action.segments.every(
        (cut, i) => cut.startSec === state.segments[i].startSec && cut.endSec === state.segments[i].endSec,
      )) return { state }
      const updated = { ...initialPlayback(action.segments, now), ready: state.ready, op: state.op }
      return state.ready ? jump(updated, 0, false, now) : { state: updated }
    }
    case "autoplayBlocked":
      return state.playing ? jump(state, state.position, false, now) : { state }
    case "replay": return jump(state, 0, true, now)
    case "scrub": return jump(state, action.position, state.playing, now)
    case "toggle":
      if (state.ended) return { state }
      if (!state.playing || !state.settled) return jump(state, state.position, !state.playing, now)
      return {
        state: { ...state, playing: false, op: state.op + 1 },
        command: { type: "pause", op: state.op + 1 },
      }
    case "time":
    case "state": {
      const { currentTime: time, state: status } = action
      if (!state.ready || !Number.isFinite(time)) return { state }
      if (state.ended) {
        return status === 1 && action.type === "state" ? { state, command: { type: "pause", op: state.op } } : { state }
      }
      if (!state.playing) {
        if (status === 5) return { state: { ...state, deadline: 0, settled: true } }
        if (status === 1 && action.type === "state" && state.settled) return jump(state, state.position, true, now)
        return { state }
      }
      if (status === 3 && state.settled) {
        return { state: { ...state, settled: false, deadline: now + 10_000, observedAt: now } }
      }
      if (status === 2 && state.settled) return { state: { ...state, playing: false, deadline: 0 } }
      if (status !== 1 && status !== 0) return { state }

      // YouTube can tag a late callback with the newest operation. Require playback near the target first.
      const cut = state.segments[state.index]
      const elapsed = Math.max(0, now - state.observedAt) / 1000
      if (!state.settled && (status !== 1 || time >= cut.endSec || time > state.source + 0.5)) return { state }
      if (time < state.source - 0.1 || time > state.source + elapsed * 2 + 0.15) {
        // An implausible ENDED may also stop polling. Bound the wait for a valid sample.
        return state.deadline ? { state } : { state: { ...state, deadline: now + 10_000 } }
      }
      if (time >= cut.endSec || (status === 0 && time >= cut.endSec - 0.1)) {
        const next = primaryOutputDuration(state.segments.slice(0, state.index + 1))
        return jump(state, next, true, now)
      }
      if (status === 0) return { state: { ...state, error: "early_end", playing: false, deadline: 0 } }
      const source = Math.max(state.source, time)
      const { outTime } = primarySourceToOutput(state.segments, source)
      return { state: { ...state, settled: true, deadline: 0, source, position: outTime, observedAt: now } }
    }
  }
}
