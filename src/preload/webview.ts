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
 * 2. `player-video` — the <video> element itself. Every one of these embeds is
 *    an HLS/DASH player under the hood, and whatever library drives it (hls.js,
 *    video.js, a native <video>, JW) ends at an HTMLVideoElement in the guest
 *    document. A preload runs in an isolated world but shares the DOM, so it
 *    can read `currentTime`, `duration` and `paused` straight off that element.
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
/** Whether the guest could find a readable video at all, sent once to the host. */
let reportedNone = false

setInterval(() => {
  let v: HTMLVideoElement | null = null
  try {
    v = findMainVideo(document)
  } catch {
    return
  }

  if (!v) {
    if (!reportedNone) {
      reportedNone = true
      try {
        ipcRenderer.sendToHost('player-video', { found: false })
      } catch {
        /* ignore */
      }
    }
    return
  }
  reportedNone = false

  // Sent on the same channel as the provider messages: the host already
  // normalizes that shape, and one channel means one place to debug.
  const payload = {
    event: v.paused || v.ended ? 'pause' : 'timeupdate',
    currentTime: v.currentTime,
    duration: v.duration,
    paused: v.paused,
    ended: v.ended
  }
  // 4 reports a second is plenty for a subtitle cue; skip identical frames so
  // a paused player does not spam the IPC channel.
  const key = `${payload.currentTime.toFixed(2)}|${payload.paused}|${payload.ended}|${payload.duration}`
  if (key === lastSent) return
  lastSent = key
  try {
    ipcRenderer.sendToHost('player-sync', payload)
  } catch {
    /* the guest is tearing down */
  }
}, 250)
