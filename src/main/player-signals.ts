/**
 * Playback signals from the streaming webview.
 *
 * WHY — the subtitle clock has to know whether the film is actually playing.
 *
 * The embeds are cross-origin inside a <webview> and expose no <video>, so the
 * renderer cannot read currentTime on the sources that never postMessage their
 * position (VidLink, VidFast). The fallback was a wall clock that started when
 * the document finished loading — which is *before* the user has pressed play.
 * Result: the caption clock was already thirty seconds in while the player was
 * still showing its poster and a "click to play" button, so every subtitle
 * landed early by exactly however long the user took to press play.
 *
 * What the main process *can* see is the network: an HLS/DASH player fetches
 * segments only while it is playing. A media request is therefore an
 * observable "playback is happening" signal, and its absence means paused,
 * buffering or never started.
 *
 * The request listener is registered on `onCompleted`, which the ad blocker
 * does not use (it owns onBeforeRequest and onHeadersReceived, and Electron
 * allows one listener per event per session). Registering onBeforeRequest here
 * would silently replace the blocker — that is why this file touches only
 * onCompleted.
 */
import { app, BrowserWindow, session } from 'electron'
import { IPC } from '@shared/ipc'

/** Must match the webview's partition in WatchModal and adblock.ts. */
const PLAYER_PARTITION = 'persist:player'

/** HLS manifests/segments, DASH segments, progressive MP4. */
const MEDIA_RE = /\.(m3u8|mp4|m4s|ts|mpd)(\?|$)/i

/** At most one signal per this many ms — a 6-second HLS playlist fires many. */
const MIN_GAP_MS = 1000

export interface MediaActivityEvent {
  /** The media URL that completed, for debugging. */
  url: string
  /** Epoch ms when it was observed. */
  at: number
}

let installed = false
let lastSent = 0

/**
 * Subscribes once to player-session network completions and forwards media
 * hits to every renderer. Safe to call repeatedly.
 */
export function setupPlayerSignals(): void {
  if (installed) return
  installed = true

  const ses = session.fromPartition(PLAYER_PARTITION)

  ses.webRequest.onCompleted({ urls: ['*://*/*'] }, details => {
    const isMedia =
      details.resourceType === 'media' || MEDIA_RE.test(details.url.split('?')[0] ?? '')
    if (!isMedia) return
    // A failed segment (403, aborted seek) is not playback.
    if (details.statusCode < 200 || details.statusCode >= 400) return

    const now = Date.now()
    if (now - lastSent < MIN_GAP_MS) return
    lastSent = now

    const payload: MediaActivityEvent = { url: details.url, at: now }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.PLAYER_MEDIA_ACTIVITY, payload)
    }
  })

  app.on('will-quit', () => {
    try {
      ses.webRequest.onCompleted(null)
    } catch {
      /* session already torn down */
    }
  })
}
