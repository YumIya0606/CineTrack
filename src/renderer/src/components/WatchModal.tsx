import { useCallback, useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { cn } from '../lib/utils'
import { api } from '../lib/api'
import { usePlayerSync, useWallClock } from '../lib/playerSync'
import { getResumePoint, saveResumePoint, clearResumePoint } from '../lib/watch-progress'
import SubtitleOverlay from './SubtitleOverlay'
import type { MediaKind } from '@shared/types'

interface WatchModalProps {
  tmdbId: number | null
  /** Needed for subtitle lookup — every subtitle provider keys on IMDb id. */
  imdbId?: string | null
  kind: MediaKind
  title: string
  /** Total season count for series — drives the season picker. */
  seasonsTotal?: number | null
  season?: number | null
  episode?: number | null
  onClose: () => void
  /** Called when the user marks an episode/movie as watched from the player. */
  /** May be async: the modal waits for it and rolls back if it fails. */
  onMarkWatched?: (season: number | null, episode: number | null) => void | Promise<void>
}

/**
 * Free streaming sources. These are public TMDB-ID embed providers that play
 * in a sandboxed webview in the ad-blocked player partition — nothing is
 * downloaded to disk. Availability varies by title and region, and providers
 * do go dark, so the user can switch sources if one fails.
 *
 * Order matters: the first entry is the default for every title. Every entry
 * is TMDB-id native, so one id drives the whole picker — no IMDb lookup, no
 * title search, no fuzzy match.
 *
 * Measured with scripts/probe-providers.mjs on 2026-12-20 (TMDB 693134, one
 * click into the frame at 8 s, 20 s window). `media` = completed .m3u8/.mp4/.ts
 * requests, `sync` = positional postMessage events, `ads` = requests the
 * blocker cancelled:
 *
 *   source      media  sync  ads  frame
 *   VidLink       0      0    5   player UI painted (click-gated, no sync)
 *   VixSrc       20     16   25   playing
 *   VidCore       7     12    4   playing
 *   VidUp        12     12    4   playing
 *   VidFast       6      0    9   playing (subtitles burnt in, dark scene)
 *
 * Sync matters twice: it makes subtitle timing exact instead of wall-clock,
 * and it makes watch time measured instead of estimated (lib/playerSync.ts
 * handles their flat {event,currentTime,duration} shape in its generic branch).
 * Three of the five sync, so the Sync button is rarely needed.
 *
 * Ad surfaces were audited separately (scripts/audit-ads.mjs): VidFast, VixSrc
 * and VidCore put no ad node in the DOM at all — their monetisation is the
 * popunder, which the popup guard and the blocker already kill. So the cleaner
 * has little to remove on the current set; it exists for providers that ship
 * clickjack overlays, and stays out of the way otherwise.
 *
 * VidLink stays default: the only source whose UI is fully drawn before the
 * click, so the user never sees a black rectangle with nothing to press.
 *
 * Removed after real-world testing:
 *   - SmashyStream / VidSrc — render the embed shell but the inner player
 *     never produces a frame, so the panel goes blank once the loading veil
 *     drops. Neither emits sync messages either. vidsrc.me → vidsrc.sh is
 *     still alive (HTTP 200, emits postMessage) but its player document is
 *     cross-origin, so `will-navigate` cancels it — same blank-frame outcome.
 *     If it is ever wanted, its player host has to be found and added to
 *     STREAM_HOSTS in main/stream-guard.ts first.
 *   - StreamingNow — answers "Not found! This video doesn't exist." for both
 *     numeric TMDB ids and IMDb ids.
 *   - 2Embed — its embed does window.location.replace to a *detail* page (not
 *     a player) whenever it is the top-level frame, which a webview always is.
 *   - VidLove — `player.vidlove.cc` no longer resolves (NXDOMAIN; vidlove.cc,
 *     .pro, .net, .re, .to all dead). It was the only syncing source, and
 *     VixSrc/VidCore/VidUp replace it with sync intact.
 *   - VidNest / Flicky — 2 media requests and 3-7 ads, but the frame never
 *     switches on (VidNest 3.3% lit, Flicky unreadable). Too unreliable to
 *     offer as a button.
 *   - 111Movies / VidBinge — HTTP 200, 0 media requests, 0% lit frame. Shells.
 *   - MultiEmbed — its player refuses to initialise once its ad requests are
 *     cancelled: 13 requests blocked, 0 media requests, 6% lit frame. A
 *     provider that is only functional with ads enabled cannot live in this
 *     app, whatever its catalogue.
 */
const SOURCES = [
  {
    id: 'vidlink',
    label: 'VidLink',
    movie: (id: number) => `https://vidlink.pro/movie/${id}`,
    tv: (id: number, s: number, e: number) => `https://vidlink.pro/tv/${id}/${s}/${e}`
  },
  {
    id: 'vixsrc',
    label: 'VixSrc',
    movie: (id: number) => `https://vixsrc.to/movie/${id}`,
    tv: (id: number, s: number, e: number) => `https://vixsrc.to/tv/${id}/${s}/${e}`
  },
  {
    id: 'vidcore',
    label: 'VidCore',
    movie: (id: number) => `https://vidcore.io/movie/${id}`,
    tv: (id: number, s: number, e: number) => `https://vidcore.io/tv/${id}/${s}/${e}`
  },
  {
    id: 'vidup',
    label: 'VidUp',
    movie: (id: number) => `https://vidup.to/movie/${id}`,
    tv: (id: number, s: number, e: number) => `https://vidup.to/tv/${id}/${s}/${e}`
  },
  {
    id: 'vidfast',
    label: 'VidFast',
    movie: (id: number) => `https://vidfast.vc/movie/${id}`,
    tv: (id: number, s: number, e: number) => `https://vidfast.vc/tv/${id}/${s}/${e}`
  }
]

/**
 * Free in-app streaming. Plays movies and series from public embed providers
 * keyed by TMDB id, with a source switcher for when a provider is down and a
 * season/episode picker for TV.
 */
export default function WatchModal({
  tmdbId,
  imdbId,
  kind,
  title,
  seasonsTotal,
  season: initialSeason,
  episode: initialEpisode,
  onClose,
  onMarkWatched
}: WatchModalProps) {
  const [sourceId, setSourceId] = useState(SOURCES[0]!.id)
  const [season, setSeason] = useState(initialSeason ?? 1)
  const [episode, setEpisode] = useState(initialEpisode ?? 1)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  /**
   * Our own fullscreen, driven by the provider's fullscreen button.
   *
   * The guest document going fullscreen does *not* grow the <webview> element
   * (measured in Electron 35: its box stays the same), so each provider ended
   * up with a half-size "fullscreen" and, on some, a strip of our own chrome
   * still showing. Instead of trusting that, the modal takes over: it fills the
   * window, hides its own chrome, and asks main for a real fullscreen window.
   */
  const [playerFullscreen, setPlayerFullscreen] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [autoMarked, setAutoMarked] = useState(false)
  /** A failed mark-watched write, shown next to the retry button. */
  const [markError, setMarkError] = useState<string | null>(null)
  /**
   * One automatic attempt per episode. Rolling `autoMarked` back after a failed
   * write used to re-arm this very effect and fire the same IPC again every
   * second; the retry has to be the user's choice.
   */
  const autoMarkTried = useRef(false)
  const resumed = useRef(false)
  const watchedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Wall-clock playback position for the subtitle overlay. The embed exposes no
  // <video> we can read (verified), so we own the clock and the user corrects
  // it with one-click sync.
  const [subtitlesOn, setSubtitlesOn] = useState(false)
  const [subtitleLang, setSubtitleLang] = useState('en')
  /** Seconds the last session reached — the anchor for the subtitle clock. */
  const [resumeAt, setResumeAt] = useState(0)
  // Which stream the anchor belongs to, so a source/episode change drops it.
  const [resumeAtSrc, setResumeAtSrc] = useState<string | null>(null)
  // Saves stay off until the restore has been read.
  const [resumeReady, setResumeReady] = useState(false)
  /**
   * Invalidates an in-flight resume read. A token, not a boolean: the restore
   * effect legitimately re-runs when it applies a new source or episode, so a
   * one-way "cancelled" flag set by its cleanup would lock `resumeReady` off
   * for the rest of the session and no position would ever be saved.
   */
  const restoreToken = useRef(0)
  // Set when the modal starts closing: the exit animation keeps this component
  // mounted, and a save firing then would put back the resume point that
  // handleClose has just cleared.
  const closing = useRef(false)

  // Honour the saved default, and remember a language choice made in the picker.
  useEffect(() => {
    if (tmdbId === null) return
    let cancelled = false
    Promise.all([
      api.settings.get<boolean>('subtitles.defaultOff'),
      api.settings.get<string>('subtitles.language')
    ])
      .then(([off, lang]) => {
        if (cancelled) return
        setSubtitlesOn(off !== true)
        if (lang) setSubtitleLang(lang)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [tmdbId])

  const persistSubPrefs = (lang: string, on: boolean) => {
    api.settings.set('subtitles.language', lang).catch(() => undefined)
    api.settings.set('subtitles.defaultOff', !on).catch(() => undefined)
  }

  const source = SOURCES.find(s => s.id === sourceId)!
  const seasonCount = Math.max(1, seasonsTotal ?? 1)
  const webviewRef = useRef<HTMLWebViewElement>(null)
  const veilTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const src =
    tmdbId !== null
      ? kind === 'series'
        ? source.tv(tmdbId, season, episode)
        : source.movie(tmdbId)
      : null

  // Restore the last source + episode for this title on open.
  useEffect(() => {
    if (tmdbId === null || resumed.current) return
    resumed.current = true
    const token = ++restoreToken.current
    getResumePoint(tmdbId, kind)
      .then(pos => {
        if (!pos) return
        const nextSource =
          pos.sourceId && SOURCES.some(s => s.id === pos.sourceId) ? pos.sourceId : sourceId
        const nextSeason =
          kind === 'series' && pos.season ? Math.min(pos.season, seasonCount) : season
        const nextEpisode = kind === 'series' && pos.episode ? pos.episode : episode
        if (nextSource !== sourceId) setSourceId(nextSource)
        if (kind === 'series') {
          if (nextSeason !== season) setSeason(nextSeason)
          if (nextEpisode !== episode) setEpisode(nextEpisode)
        }
        // Anchor the subtitle clock where the last session stopped. Without
        // this the clock started at 0 while the stream resumed mid-film, so the
        // captions were minutes behind after every quit.
        //
        // The anchor is tagged with the stream it belongs to: it must not leak
        // into the next episode, which starts at its own 0:00.
        if (typeof pos.elapsedSec === 'number' && pos.elapsedSec > 3) {
          const srcFor = SOURCES.find(s => s.id === nextSource)
          const key =
            srcFor && tmdbId !== null
              ? kind === 'series'
                ? srcFor.tv(tmdbId, nextSeason, nextEpisode)
                : srcFor.movie(tmdbId)
              : null
          setResumeAtSrc(key)
          setResumeAt(pos.elapsedSec)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        // Only now may the save effects write: before the restore lands,
        // `positionRef` is still 0 and a save would overwrite the resume point
        // we are about to read. A newer read (or a close) bumps the token.
        if (restoreToken.current === token) setResumeReady(true)
      })
  }, [tmdbId, kind, seasonCount, sourceId, season, episode])

  // Persist the current position whenever the user picks a different source or
  // episode. Gated on the restore landing first, and on the modal not closing.
  useEffect(() => {
    if (tmdbId === null || !resumeReady || closing.current) return
    const t = setTimeout(() => {
      if (closing.current) return
      saveResumePoint(tmdbId, kind, {
        sourceId,
        season,
        episode,
        elapsedSec: Math.round(positionRef.current),
        updatedAt: Date.now()
      }).catch(() => undefined)
    }, 400)
    return () => clearTimeout(t)
  }, [tmdbId, kind, sourceId, season, episode, resumeReady])

  // And keep the elapsed seconds fresh while playing. 5 s is the trade: a
  // write every 5 s costs nothing, and a quit loses at most 5 seconds of
  // anchor, which is inside a typical subtitle's own jitter.
  useEffect(() => {
    if (tmdbId === null || !src || !resumeReady) return
    const t = setInterval(() => {
      if (closing.current) return
      saveResumePoint(tmdbId, kind, {
        sourceId,
        season,
        episode,
        elapsedSec: Math.round(positionRef.current),
        updatedAt: Date.now()
      }).catch(() => undefined)
    }, 5000)
    return () => clearInterval(t)
  }, [tmdbId, kind, sourceId, season, episode, src, resumeReady])

  // Playback position.
  //
  // Preferred source is the provider's own reported currentTime, obtained from
  // its postMessage sync channel. That is exact, so subtitles need no manual
  // calibration and watch time is measured rather than guessed.
  //
  // Fallback is a wall clock, because the providers probed before this shipped
  // (vidsrc and its iframe chain) expose no <video> at all and emit nothing. On
  // those, elapsed time is the only signal available — which is exactly why the
  // overlay's manual Sync control still exists.
  const sync = usePlayerSync()

  /**
   * Media-request gate.
   *
   * The clock used to run from the moment the webview finished loading, which
   * is before the user has pressed play: the captions were already a minute in
   * while the player was still showing its poster, so every line landed early
   * by however long the user hesitated. The embed cannot be asked where it is,
   * so the signal is the network: a player fetches segments only while it is
   * actually playing (main/player-signals.ts forwards those completions).
   *
   * The clock therefore runs only while segments keep arriving, and stops when
   * they stop — which also freezes it across a pause.
   */
  const [mediaActive, setMediaActive] = useState(false)
  const lastMediaAt = useRef(0)

  useEffect(() => {
    const off = api.player.onMediaActivity(() => {
      lastMediaAt.current = Date.now()
      setMediaActive(true)
    })
    return off
  }, [])

  // A new source or episode restarts playback from nothing: wait for its own
  // media requests rather than inheriting the previous one's running clock.
  // The provider clock is dropped too — the previous episode's currentTime is
  // meaningless for the new one and would freeze the overlay at that value
  // until the new player reported.
  useEffect(() => {
    setMediaActive(false)
    lastMediaAt.current = 0
    sync.reset?.()
    // reloadKey is in the list too: "Reload the player" rebuilds the webview at
    // 0:00, and without a reset the old provider clock and media flag stayed,
    // leaving the captions minutes ahead of the reloaded stream.
  }, [src, reloadKey, sync.reset])

  // A new episode is a new viewing: the one-shot that logged the previous
  // episode must not keep this one from ever being marked watched. Keyed on the
  // episode, not on `src` — switching provider for the *same* episode changes
  // src and used to log the same viewing twice.
  const episodeKey =
    tmdbId === null ? '' : kind === 'series' ? `${tmdbId}:${season}:${episode}` : `${tmdbId}`
  useEffect(() => {
    setAutoMarked(false)
    setMarkError(null)
    autoMarkTried.current = false
  }, [episodeKey])

  // An HLS playlist delivers a segment every few seconds. Ten seconds of
  // silence means paused, buffering or stopped — long enough not to trip on a
  // single slow segment, short enough that a pause does not keep counting.
  useEffect(() => {
    if (!mediaActive) return
    const t = setInterval(() => {
      if (Date.now() - lastMediaAt.current > 10_000) setMediaActive(false)
    }, 2000)
    return () => clearInterval(t)
  }, [mediaActive])

  // The anchor only applies to the stream that saved it; any other source or
  // episode starts at 0:00 instead of inheriting the last one's position.
  const anchorForThisStream = resumeAtSrc !== null && resumeAtSrc === src ? resumeAt : 0
  const wall = useWallClock(mediaActive && !!src, anchorForThisStream, src ?? undefined)
  const position = sync.synced && sync.currentTime != null ? sync.currentTime : wall.position
  // Keep the newest value in a ref for the save interval below; a dependency on
  // `position` would re-create the timer four times a second.
  const positionRef = useRef(0)
  positionRef.current = position

  // Auto-mark watched on real progress rather than elapsed time.
  //
  // The previous version fired 90 seconds after the modal opened, so opening a
  // title, walking away, and coming back later marked it watched. With a
  // syncing provider we can require a genuine share of the film. Without one
  // we keep an elapsed-time fallback, but at a bar a glance cannot clear.
  useEffect(() => {
    if (!src || !onMarkWatched || autoMarked || autoMarkTried.current) return

    const fraction = sync.duration ? sync.duration * 0.6 : 120
    const check = setInterval(() => {
      // Read through the ref: `position` changes four times a second, so
      // depending on it tore this interval down before it could ever fire.
      if (positionRef.current < fraction) return
      clearInterval(check)
      autoMarkTried.current = true
      // Wait for the write before claiming success: the header used to flip to
      // "Logged as watched" even when the IPC call rejected, and the retry
      // button had already gone, so the viewing was lost with no way back.
      setAutoMarked(true)
      setMarkError(null)
      void Promise.resolve(
        onMarkWatched(kind === 'series' ? season : null, kind === 'series' ? episode : null)
      ).catch((e: Error) => {
        setAutoMarked(false)
        setMarkError(e.message || 'Could not log this as watched')
      })
    }, 1000)
    watchedTimer.current = check
    return () => clearInterval(check)
  }, [src, onMarkWatched, autoMarked, kind, season, episode, sync.duration])

  // Dismiss the loading veil. Provider pages commonly never fire a clean
  // `load`: the ad blocker cancels and hangs sub-resources, so the page is
  // already visible (poster, skip button, player) while the load event never
  // completes. Clear the veil on any load signal the webview emits, and on a
  // safety timer as a last resort.
  const clearLoading = useCallback(() => {
    setLoading(false)
    if (veilTimer.current) {
      clearTimeout(veilTimer.current)
      veilTimer.current = null
    }
  }, [])

  /**
   * Guest → host. The webview preload forwards every message the provider
   * page posts to its own parent; only the ones shaped like playback state
   * survive normalizePlayerMessage, so this is safe to hand over wholesale.
   */
  // Through a ref: `sync` gets a new identity on every position update (several
  // times a second), and an effect that re-subscribed on that would tear down
  // and rebuild the webview listeners continuously.
  const syncPushRef = useRef(sync.push)
  syncPushRef.current = sync.push
  const onGuestFullscreen = useCallback(() => setPlayerFullscreen(true), [])
  const onGuestLeaveFullscreen = useCallback(() => setPlayerFullscreen(false), [])
  const onGuestIpc = useCallback((event: Event) => {
    const e = event as unknown as { channel?: string; args?: unknown[] }
    // The guest reports its own fullscreen state too: some providers put the
    // <video> in fullscreen inside a nested frame, where the webview's own
    // event never fires. Only ever turns it on — leaving is ours to decide.
    if (e.channel === 'guest-fullscreen') {
      if (e.args?.[0]) setPlayerFullscreen(true)
      return
    }
    if (e.channel !== 'player-sync') return
    syncPushRef.current?.(e.args?.[0])
  }, [])

  useEffect(() => {
    if (!src) return
    setLoading(true)
    setFailed(false)

    const wv = webviewRef.current
    if (wv) {
      // React's onLoad misses these pages; the raw element events fire even
      // when hanging sub-resources keep the document load event from settling.
      wv.addEventListener('did-stop-loading', clearLoading)
      wv.addEventListener('did-finish-load', clearLoading)
      wv.addEventListener('dom-ready', clearLoading)
      wv.addEventListener('load', clearLoading)
      // Playback state from inside the guest. The embeds postMessage to their
      // own parent, which is the guest document — preload/webview.ts forwards
      // it here as an ipc-message. This is what makes the subtitle position the
      // provider's real timestamp instead of a wall clock.
      wv.addEventListener('ipc-message', onGuestIpc as EventListener)
      // The provider's fullscreen button is the only way to maximise the
      // stream, so follow it and lift the overlay out of the modal.
      wv.addEventListener('enter-html-full-screen', onGuestFullscreen)
      wv.addEventListener('leave-html-full-screen', onGuestLeaveFullscreen)
    }
    // Never leave the spinner up for long — even if every event above is
    // swallowed, the player has to stay reachable.
    veilTimer.current = setTimeout(clearLoading, 6000)

    return () => {
      if (wv) {
        wv.removeEventListener('did-stop-loading', clearLoading)
        wv.removeEventListener('did-finish-load', clearLoading)
        wv.removeEventListener('dom-ready', clearLoading)
        wv.removeEventListener('load', clearLoading)
        wv.removeEventListener('ipc-message', onGuestIpc as EventListener)
        wv.removeEventListener('enter-html-full-screen', onGuestFullscreen)
        wv.removeEventListener('leave-html-full-screen', onGuestLeaveFullscreen)
      }
      if (veilTimer.current) {
        clearTimeout(veilTimer.current)
        veilTimer.current = null
      }
    }
  }, [src, reloadKey, clearLoading, onGuestFullscreen, onGuestLeaveFullscreen])

  /** Leaves our fullscreen and tells the guest to drop its own too. */
  const exitFullscreen = useCallback(() => {
    setPlayerFullscreen(false)
    void api.win.setFullscreen(false)
    const wv = webviewRef.current
    if (wv) {
      // The guest document is still fullscreen inside the webview; without this
      // its controls stay in the fullscreen state after we shrink back.
      try {
        void (wv as unknown as { executeJavaScript(c: string): Promise<unknown> })
          .executeJavaScript('void document.exitFullscreen()')
          .catch(() => undefined)
      } catch {
        /* the guest is gone */
      }
    }
  }, [])

  // Window fullscreen follows the player, and Escape leaves fullscreen instead
  // of closing the modal behind a still-fullscreen video.
  useEffect(() => {
    void api.win.setFullscreen(playerFullscreen).catch(() => undefined)
    if (!playerFullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      e.preventDefault()
      exitFullscreen()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [playerFullscreen, exitFullscreen])

  // A modal closed while fullscreen must not leave the window fullscreen.
  useEffect(() => () => void api.win.setFullscreen(false).catch(() => undefined), [])

  // Manual "Mark watched" must claim the same one-shot the auto-timer uses,
  // otherwise a click inside the 90s window is followed by the timer firing
  // too and the same viewing is logged twice.
  const markWatched = () => {
    if (autoMarked) return
    setAutoMarked(true)
    setMarkError(null)
    void Promise.resolve(
      onMarkWatched?.(kind === 'series' ? season : null, kind === 'series' ? episode : null)
    ).catch((e: Error) => {
      setAutoMarked(false)
      setMarkError(e.message || 'Could not log this as watched')
    })
  }

  const handleClose = () => {
    closing.current = true
    // Fence off a resume read that is still in flight.
    restoreToken.current += 1
    if (autoMarked && tmdbId) clearResumePoint(tmdbId, kind).catch(() => undefined)
    onClose()
  }

  // Kept in a ref so the Escape listener (registered once) always calls the
  // current close handler — it previously captured a stale one and skipped
  // clearing the resume point after an auto-mark.
  const closeRef = useRef(handleClose)
  closeRef.current = handleClose

  useEffect(() => {
    if (!tmdbId) return
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tmdbId])

  if (!tmdbId || !src) return null

  const subtitleOverlay = (
    <SubtitleOverlay
      tmdbId={tmdbId}
      imdbId={imdbId ?? null}
      kind={kind}
      season={kind === 'series' ? season : null}
      episode={kind === 'series' ? episode : null}
      position={position}
      exactClock={sync.synced && sync.currentTime != null}
      clockEstimated={!(sync.synced && sync.currentTime != null)}
      onSetClock={seconds => wall.setClock(seconds)}
      visible={subtitlesOn && !loading}
      language={subtitleLang}
      onLanguageChange={lang => {
        setSubtitleLang(lang)
        persistSubPrefs(lang, subtitlesOn)
      }}
      onVisibilityChange={on => {
        setSubtitlesOn(on)
        persistSubPrefs(subtitleLang, on)
      }}
    />
  )

  return (
    <motion.div
      data-overlay
      className={cn(
        'fixed inset-0 flex items-center justify-center',
        // Above the custom title bar (z-80) so the video really covers it.
        playerFullscreen ? 'z-[130] p-0' : 'z-[60] p-8'
      )}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      onClick={handleClose}
    >
      <div className="absolute inset-0 bg-black/85 backdrop-blur-md" />
      <motion.div
        className={cn(
          'relative overflow-hidden bg-black',
          playerFullscreen
            ? 'flex h-full w-full flex-col rounded-none'
            : // Height-aware: the video is 16:9, so on a short screen (a TV at
              // 1280x768) a width-only card overflowed off both edges and our
              // header — the Fullscreen button included — slid under the title
              // bar. Cap the width by the height the viewport actually leaves.
              'max-h-[calc(100vh_-_64px)] w-[min(1100px,95vw,calc((100vh_-_220px)*16/9))] rounded-2xl border border-white/10 shadow-2xl'
        )}
        initial={{ scale: 0.95, y: 12, opacity: 0 }}
        animate={{ scale: 1, y: 0, opacity: 1 }}
        exit={{ scale: 0.96, y: 8, opacity: 0 }}
        transition={{ duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
        onClick={e => e.stopPropagation()}
      >
        <div
          className={cn(
            'flex-wrap items-center justify-between gap-3 border-b border-white/10 px-5 py-3.5',
            playerFullscreen ? 'hidden' : 'flex'
          )}
        >
          <span className="truncate text-sm font-medium text-ink">
            <span className="text-ink-dim">Watch · </span>
            {title}
            {kind === 'series' && (
              <span className="text-ink-dim">
                {' '}
                · S{season} E{episode}
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            {autoMarked && (
              <span className="flex items-center gap-1.5 rounded-full border border-emerald/40 bg-emerald/10 px-3 py-1.5 text-[11px] font-medium text-emerald">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M4 12.5l5 5L20 6.5"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Logged as watched
              </span>
            )}
            {onMarkWatched && !autoMarked && (
              <button
                onClick={markWatched}
                className="flex items-center gap-1.5 rounded-full border border-emerald/40 bg-emerald/10 px-3 py-1.5 text-[11px] font-medium text-emerald transition hover:bg-emerald/20"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M4 12.5l5 5L20 6.5"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Mark watched
              </button>
            )}
            {markError && (
              <span className="max-w-[220px] truncate rounded-full border border-crimson/40 bg-crimson/10 px-3 py-1.5 text-[11px] text-crimson">
                {markError}
              </span>
            )}
            <button
              onClick={() => setPlayerFullscreen(true)}
              title="Fullscreen"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-white/5 text-ink-soft transition hover:border-gold hover:text-gold"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                <path
                  d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            <button
              onClick={() => setReloadKey(k => k + 1)}
              title="Reload the player"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-white/5 text-ink-soft transition hover:border-gold hover:text-gold"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                <path
                  d="M20 11a8 8 0 10-2.6 5.9M20 5v6h-6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              onClick={handleClose}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-white/5 text-ink-soft transition hover:border-gold hover:text-gold"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                <path
                  d="M6 6L18 18M18 6L6 18"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </div>

        {/* Source + episode controls */}
        <div
          className={cn(
            'flex-wrap items-center gap-2 border-b border-white/10 bg-[#0d0e12] px-5 py-2.5',
            playerFullscreen ? 'hidden' : 'flex'
          )}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-ink-dim">
            Source
          </span>
          {SOURCES.map(s => (
            <button
              key={s.id}
              onClick={() => setSourceId(s.id)}
              className={cn(
                'rounded-full border px-3 py-1 text-[11px] font-medium transition',
                sourceId === s.id
                  ? 'border-gold/60 bg-gold/15 text-gold'
                  : 'border-line bg-surface text-ink-soft hover:border-gold/40 hover:text-ink'
              )}
            >
              {s.label}
            </button>
          ))}

          {kind === 'series' && (
            <div className="ml-auto flex items-center gap-2">
              <select
                value={season}
                onChange={e => {
                  setSeason(Number(e.target.value))
                  setEpisode(1)
                }}
                className="no-drag cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[11px] text-ink-soft focus:border-gold focus:outline-none"
              >
                {Array.from({ length: seasonCount }, (_, i) => i + 1).map(n => (
                  <option key={n} value={n} className="bg-surface text-ink">
                    Season {n}
                  </option>
                ))}
              </select>
              <select
                value={episode}
                onChange={e => setEpisode(Number(e.target.value))}
                className="no-drag cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[11px] text-ink-soft focus:border-gold focus:outline-none"
              >
                {Array.from({ length: 30 }, (_, i) => i + 1).map(n => (
                  <option key={n} value={n} className="bg-surface text-ink">
                    Episode {n}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div
          className={cn(
            'relative w-full bg-black',
            playerFullscreen ? 'min-h-0 flex-1' : 'aspect-video'
          )}
        >
          <webview
            ref={webviewRef}
            key={`${sourceId}-${season}-${episode}-${reloadKey}`}
            // preload before src: React sets attributes in order, and the guest
            // must already know its preload when the first navigation starts.
            preload={api.player.webviewPreload}
            src={src}
            // The dedicated partition is where the EasyList-grade blocker
            // lives — ads are cancelled at the network layer, so ad scripts
            // never run and can never spawn a popup in the first place. The
            // main process denies every popup these frames spawn too, so the
            // webview needs no allowpopups attribute (its absence denies them).
            partition="persist:player"
            className="h-full w-full"
            onLoad={() => setLoading(false)}
            onError={() => {
              setLoading(false)
              setFailed(true)
            }}
          />
          {loading && (
            // pointer-events-none on purpose: the veil is only decoration. The
            // provider's own skip/play buttons must stay clickable even while
            // the spinner is still up, because the load event that would
            // dismiss it often never comes on an ad-blocked page.
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="flex items-center gap-3 rounded-full bg-black/55 px-4 py-2 text-sm text-ink-dim backdrop-blur">
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-gold/30 border-t-gold" />
                Loading stream…
              </div>
            </div>
          )}
          {failed && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80">
              <div className="text-sm font-medium text-ink-soft">This source didn't load</div>
              <div className="text-[11px] text-ink-dim">
                Providers go down often — try another source below.
              </div>
              <button
                onClick={() => {
                  setFailed(false)
                  setReloadKey(k => k + 1)
                }}
                className="rounded-lg border border-gold/50 bg-gold/15 px-3.5 py-1.5 text-xs font-semibold text-gold transition hover:bg-gold/25"
              >
                Retry
              </button>
            </div>
          )}

          {/* Subtitles render above the embed. The webview is cross-origin and
              exposes no <video> we can read (verified against the live
              providers), so the overlay drives off our own clock and the user
              calibrates it with Sync. */}
          {tmdbId !== null && subtitleOverlay}

          {/* Exit from our fullscreen without the provider's own button. */}
          {playerFullscreen && (
            <button
              onClick={exitFullscreen}
              title="Exit fullscreen"
              className="absolute left-3 top-3 z-40 flex items-center gap-1.5 rounded-full border border-white/20 bg-black/70 px-3 py-1.5 text-[11px] font-medium text-white/90 backdrop-blur transition hover:border-gold hover:text-gold"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                <path
                  d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
              Exit fullscreen
            </button>
          )}
        </div>

        <div
          className={cn(
            'flex-wrap items-center gap-2 px-5 py-2.5 text-[10.5px] text-ink-dim',
            playerFullscreen ? 'hidden' : 'flex'
          )}
        >
          <span className="flex items-center gap-1.5 rounded-full border border-emerald/30 bg-emerald/5 px-2 py-0.5 text-emerald">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald" />
            Ad blocker on
          </span>
          <span>Streams come from third-party providers. If one fails, switch sources above.</span>
        </div>
      </motion.div>
    </motion.div>
  )
}
