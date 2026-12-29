import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Player synchronisation via postMessage.
 *
 * WHY — some embed providers broadcast their playback state to the page that
 * embeds them. That is a deliberate feature of embed players: the host page
 * needs to know where playback is so it can offer a resume point, or render
 * its own next-episode button. Several major players use slightly different
 * message shapes for it.
 *
 * This matters enormously here. CineTrack probed vidsrc.to and its whole iframe
 * chain and found no <video> element, no readable currentTime, and no media
 * requests at all under CDP — so for those providers the only clock available
 * is a wall clock we start ourselves, which drifts and needs the user to
 * calibrate subtitles by hand.
 *
 * A provider that emits sync messages removes the guesswork entirely:
 *   - subtitles land exactly where they should, with no manual Sync step
 *   - watch time is *measured* rather than estimated from elapsed time
 *   - pause is detectable, so time spent paused no longer counts as watched
 *
 * When nothing arrives we degrade to the wall clock rather than showing nothing.
 * That fallback is the whole reason the overlay's manual Sync control still
 * exists — it is the tool for providers that stay silent.
 */

export interface PlayerSync {
  /** True once at least one usable sync message has been received. */
  synced: boolean
  /** Which provider's message shape matched, for the debug line in the UI. */
  source: string | null
  /** Real playback position in seconds. Null until/unless a provider reports. */
  currentTime: number | null
  /** Real media duration in seconds, when reported. */
  duration: number | null
  /** False while paused, so the caller can stop accruing watch time. */
  playing: boolean
  /**
   * Feed a raw message in from somewhere other than `window` — the webview
   * bridge. See the note on usePlayerSync.
   */
  push?: (raw: unknown) => void
  /** Forget the last position — used when the source or episode changes. */
  reset?: () => void
}

export interface Normalized {
  event: string
  currentTime: number | null
  duration: number | null
  percent: number | null
  source: string
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/**
 * Collapses the known provider shapes into one.
 *
 * Every field is read defensively — these payloads are third-party and have no
 * contract, so `data` may be a string, an object with nothing recognisable in
 * it, or missing entirely. Anything unrecognised must return null rather than
 * guess, or we would render subtitles at a nonsense offset.
 *
 * Exported for tests: this is the one function here that parses untrusted
 * input, and its rejections matter more than its successes.
 */
export function normalizePlayerMessage(raw: unknown): Normalized | null {
  let d: Record<string, unknown> | null = null
  if (typeof raw === 'string') {
    try {
      d = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return null
    }
  } else if (raw && typeof raw === 'object') {
    d = raw as Record<string, unknown>
  }
  if (!d) return null

  // MoviesAPI / MovieSap — tagged with an explicit source name.
  if (d.source === 'moviesapi-player') {
    return {
      event: typeof d.event === 'string' ? d.event : '',
      currentTime: num(d.currentTime),
      duration: num(d.duration),
      percent: num(d.percentage),
      source: 'MovieSap'
    }
  }

  // CineSrc — a namespaced event string with the payload alongside.
  if (typeof d.type === 'string' && d.type.startsWith('cinesrc:')) {
    return {
      event: d.type.slice('cinesrc:'.length),
      currentTime: num(d.currentTime),
      duration: num(d.duration),
      percent: null,
      source: 'CineSrc'
    }
  }

  // Everything else (Vidlove, Vidzen, Vidlink, Vidzee, and most simple
  // hls.js/video.js wrappers) either sends the fields flat or nests them one
  // level under `data`.
  const inner =
    d.data && typeof d.data === 'object' ? (d.data as Record<string, unknown>) : d

  const event =
    pickString(inner, ['event', 'type', 'eventType']) ??
    pickString(d, ['event', 'type', 'eventType']) ??
    ''

  const currentTime =
    num(inner.currentTime) ??
    num(inner.time) ??
    num(inner.position) ??
    num(inner.current_time) ??
    num(d.currentTime) ??
    num(d.time)

  const duration =
    num(inner.duration) ??
    num(inner.totalDuration) ??
    num(inner.total_duration) ??
    num(inner.totalTime) ??
    num(d.duration)

  const percent =
    num(inner.percent) ?? num(inner.progress) ?? num(inner.percentage) ?? num(d.percent)

  // A message with nothing positional in it is not a sync message.
  if (currentTime === null && duration === null && percent === null) return null

  return { event, currentTime, duration, percent, source: 'generic' }
}

function pickString(o: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v !== '') return v
  }
  return null
}

const PLAY_EVENTS = new Set(['play', 'playing', 'timeupdate', 'resume', 'cinesrc:play'])
const PAUSE_EVENTS = new Set(['pause', 'waiting', 'stalled', 'ended', 'cinesrc:pause'])

/**
 * Subscribes to player sync messages.
 *
 * `target` defaults to `window` because the provider's iframe is a child of our
 * renderer document, and `postMessage` from an iframe reaches the parent's
 * window listener.
 */
export function usePlayerSync(target: Window | null = window): PlayerSync {
  const [state, setState] = useState<PlayerSync>({
    synced: false,
    source: null,
    currentTime: null,
    duration: null,
    playing: false
  })
  // Kept in a ref so the interval below never closes over stale values. Written
  // in an effect rather than during render: a discarded concurrent render must
  // not leave the zero-streak logic comparing against a value never committed.
  const live = useRef(state)
  useEffect(() => {
    live.current = state
  }, [state])
  /**
   * Consecutive zero reports. A provider that re-mounts its player briefly
   * reports 0, which would yank the overlay to the top for a frame; a user
   * who seeks to the start reports 0 and keeps reporting it. So the first two
   * zeros are ignored and anything longer is honoured as a real seek.
   */
  const zeroStreak = useRef(0)

  /**
   * The provider's webview is a separate document: the embeds postMessage to
   * their own parent, which is inside the guest, not our renderer window. So
   * `window.addEventListener('message')` below never sees a provider message —
   * the payload arrives through the webview bridge as an IPC message instead
   * (src/preload/webview.ts → ipc-message). Both paths land here.
   */
  const push = useCallback((raw: unknown) => {
    const n = normalizePlayerMessage(raw)
    if (!n) return
    // A message read straight off the guest <video> is authoritative: its zero
    // is a real seek to the start, and its time must be taken as-is.
    const exact =
      typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).exact === true
    // The streak is tracked before setState so React's double-invoked updater
    // in StrictMode can't count the same message twice.
    let ignoreZero = false
    if (!exact && n.currentTime === 0 && live.current.currentTime) {
      zeroStreak.current += 1
      ignoreZero = zeroStreak.current < 3
    } else {
      zeroStreak.current = 0
    }

    setState(prev => {
      let nextTime = n.currentTime ?? prev.currentTime
      if (ignoreZero) nextTime = prev.currentTime

      const duration = n.duration && n.duration > 0 ? n.duration : prev.duration

      const explicitPause = PAUSE_EVENTS.has(n.event)
      const explicitPlay = PLAY_EVENTS.has(n.event)
      const playing = explicitPause ? false : explicitPlay ? true : prev.playing

      return {
        synced: true,
        source: n.source,
        currentTime: nextTime,
        duration,
        playing
      }
    })
  }, [])

  useEffect(() => {
    if (!target) return
    const onMessage = (e: MessageEvent) => push(e.data)
    target.addEventListener('message', onMessage)
    return () => target.removeEventListener('message', onMessage)
  }, [target, push])

  const reset = useCallback(() => {
    zeroStreak.current = 0
    setState({ synced: false, source: null, currentTime: null, duration: null, playing: false })
  }, [])

  return { ...state, push, reset }
}

/**
 * Wall-clock position for providers that never send sync messages.
 *
 * `startAt` is where the clock is anchored when it starts running. It exists
 * because a user who quits mid-film and comes back resumes the *stream* at the
 * old position (the provider restarts from the same place, or from zero) while
 * a clock that always started at 0 would be minutes behind the picture — which
 * is the "subtitles not synced after reopening" bug.
 *
 * `setClock` is the way out when the anchor is wrong anyway: the player may
 * have restarted at 0, or the user scrubbed. One click re-anchors to a time
 * the user can read off the player.
 */
export interface WallClock {
  /** Seconds of playback according to the clock. */
  position: number
  /** Re-anchor the running clock to a given second. */
  setClock: (seconds: number) => void
}

export function useWallClock(
  running: boolean,
  startAt = 0,
  resetKey?: string | number
): WallClock {
  const [position, setPosition] = useState(startAt)
  // The anchor is kept in refs so it can move without re-running the interval
  // effect, which would drop and re-create the timer on every seek.
  const base = useRef<number>(startAt)
  const started = useRef<number>(Date.now())
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  // Last value the clock reported. A pause (or a stall in the media requests
  // that drive `running`) stops the clock; resuming has to continue from here,
  // not from the original startAt or the caption would jump back to the 0:00
  // anchor every time the user paused.
  const lastKnown = useRef<number>(startAt)
  const liveKey = useRef<string | number | undefined>(resetKey)

  const anchor = useCallback((seconds: number) => {
    base.current = seconds
    started.current = Date.now()
    lastKnown.current = seconds
    setPosition(seconds)
  }, [])

  // An anchor arriving from outside takes effect immediately, running or not.
  // This used to be read inside the running effect, which only re-ran when
  // `running` changed — so a resume point that landed a moment after the modal
  // opened (while media was already flowing) was ignored until the next pause,
  // and the captions for the whole first stretch were at 0:00.
  useEffect(() => {
    liveKey.current = resetKey
    anchor(startAt)
  }, [startAt, resetKey, anchor])

  useEffect(() => {
    if (!running) {
      if (timer.current) clearInterval(timer.current)
      timer.current = null
      lastKnown.current = Math.max(
        lastKnown.current,
        base.current + (Date.now() - started.current) / 1000
      )
      return
    }
    // Carry on from where the clock stopped rather than from the original
    // anchor, so a pause does not rewind the captions.
    anchor(lastKnown.current)
    timer.current = setInterval(() => {
      const p = base.current + (Date.now() - started.current) / 1000
      lastKnown.current = p
      setPosition(p)
    }, 250)
    return () => {
      if (timer.current) clearInterval(timer.current)
      timer.current = null
    }
  }, [running, anchor])

  return { position, setClock: anchor }
}
