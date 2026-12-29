/**
 * Webview bridge for provider playback state.
 *
 * Two signals come out of the guest and into the host:
 *
 * 1. `player-sync` — the embeds that postMessage their position. They post to
 *    their own parent document, which is inside the <webview> guest, not
 *    CineTrack's renderer, so the renderer's `window.addEventListener('message')`
 *    never fired for them. This preload hears the guest's messages and forwards
 *    each payload; WatchModal hands it to usePlayerSync().push().
 *
 * 2. the <video> element itself, reported on that same channel with
 *    `exact: true`. Every one of these embeds is an HLS/DASH player under the
 *    hood, and whatever library drives it (hls.js, video.js, a native <video>,
 *    JW) ends at an HTMLVideoElement in the guest document. A preload runs in
 *    an isolated world but shares the DOM, so it can read `currentTime`,
 *    `duration` and `paused` straight off that element.
 *
 * That second signal is what makes the subtitle clock the real stream time on
 * the sources that never postMessage (VidLink, VidFast): it follows a seek and
 * a pause by itself, instead of estimating from elapsed time.
 *
 * Sandboxed: it only reads the DOM and uses ipcRenderer.sendToHost.
 */
import { ipcRenderer } from 'electron'

/** Send every playback message the page posts to its own parent. */
window.addEventListener('message', event => {
  try {
    ipcRenderer.sendToHost('player-sync', event.data)
  } catch {
    /* an unserialisable payload is not worth a broken bridge */
  }
})

/**
 * Fullscreen, reported from inside the guest as well.
 *
 * The host gets Electron's own `enter-html-full-screen` event, but only when
 * the guest document itself is the thing going fullscreen. Providers that call
 * the element-level API on their <video>, or go fullscreen inside a nested
 * frame, sometimes leave that event unfired — this listener sees the document
 * event regardless and forwards it on the same channel the host already reads.
 */
document.addEventListener('fullscreenchange', () => {
  try {
    ipcRenderer.sendToHost('guest-fullscreen', !!document.fullscreenElement)
  } catch {
    /* nothing to report */
  }
})

/**
 * Largest <video> found in the document or a same-origin child frame.
 *
 * Ads are usually hidden or tiny (1x1 previews, silent pre-roll). Picking the
 * biggest wins by area, and requiring a duration of more than 60 s filters the
 * rest out. A cross-origin child frame throws on `contentDocument` — caught,
 * and the search simply skips it.
 */
function findMainVideo(doc: Document): HTMLVideoElement | null {
  // Two passes: prefer a real feature (>60 s, big area), then fall back to any
  // film-bearing element. Ads are short and usually tiny, but a short clip or
  // a trailer has a duration below the threshold, and refusing to report it
  // would send the clock back to an estimate for no reason.
  const collect = (minDuration: number): HTMLVideoElement | null => {
    let best: HTMLVideoElement | null = null
    let bestScore = 0
    const consider = (v: HTMLVideoElement): void => {
      const d = v.duration
      // Infinity is what a live HLS stream (and a MediaStream source) reports
      // — a perfectly real film, just without an end. Only the strict pass
      // rejects it, because an ad never has Infinity.
      const ok = d === Infinity ? minDuration === 0 : Number.isFinite(d) && d > minDuration
      if (!ok) return
      const r = v.getBoundingClientRect()
      const score = Math.max(1, r.width * r.height)
      if (score > bestScore) {
        bestScore = score
        best = v
      }
    }
    try {
      doc.querySelectorAll('video').forEach(consider)
      doc.querySelectorAll('iframe').forEach(frame => {
        try {
          const child = frame.contentDocument
          if (child) child.querySelectorAll('video').forEach(consider)
        } catch {
          /* cross-origin child frame — nothing readable here */
        }
      })
    } catch {
      /* detached document */
    }
    return best
  }
  return collect(60) ?? collect(0)
}

let lastSent = ''
let watched: HTMLVideoElement | null = null

/**
 * Report one video's state. `exact` tells the host these numbers came from the
 * element itself, not from a provider's guessed postMessage — so a zero is a
 * real seek to the start and must be honoured at once, not filtered out as a
 * re-mount flap.
 */
function pushState(v: HTMLVideoElement, force = false): void {
  const payload = {
    event: v.paused || v.ended ? 'pause' : 'timeupdate',
    currentTime: v.currentTime,
    duration: v.duration,
    paused: v.paused,
    ended: v.ended,
    exact: true
  }
  // 4 reports a second is plenty for a subtitle cue; skip identical frames so
  // a paused player does not spam the IPC channel. A real event (seek, play,
  // pause) always goes through.
  const key = `${payload.currentTime.toFixed(2)}|${payload.paused}|${payload.ended}|${payload.duration}`
  if (!force && key === lastSent) return
  lastSent = key
  try {
    ipcRenderer.sendToHost('player-sync', payload)
  } catch {
    /* the guest is tearing down */
  }
}

const VIDEO_EVENTS = ['play', 'pause', 'seeked', 'ended', 'durationchange']

/** Attach the event listeners that make a seek or a pause report instantly. */
function watch(v: HTMLVideoElement): void {
  if (watched === v) return
  // Detach from the element we are leaving. Ads and rotating players swap the
  // main <video>; a listener left on the old one kept reporting the ad's
  // clock and yanked the subtitles to it.
  if (watched) {
    for (const ev of VIDEO_EVENTS) watched.removeEventListener(ev, onVideoEvent)
  }
  watched = v
  lastSent = ''
  for (const ev of VIDEO_EVENTS) v.addEventListener(ev, onVideoEvent)
}

function onVideoEvent(e: Event): void {
  const v = e.currentTarget as HTMLVideoElement | null
  if (v) pushState(v, true)
}

setInterval(() => {
  let v: HTMLVideoElement | null = null
  try {
    v = findMainVideo(document)
  } catch {
    return
  }
  if (!v) return
  watch(v)
  pushState(v)
}, 250)
