import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { api } from '../lib/api'
import type {
  SubtitleProviderReport,
  SubtitleCandidate,
  SubtitleCue,
  SubtitleTrack
} from '../lib/api'
import { cn } from '../lib/utils'
import ConfirmDialog from './ConfirmDialog'
import { SUB_LANGUAGES } from '../lib/languages'
import {
  APPEARANCE_SETTING_KEY,
  COLOR_SWATCHES,
  DEFAULT_APPEARANCE,
  coerceAppearance,
  cueBoxStyle,
  cueContainerClass,
  cueContainerStyle,
  type SubtitleAppearance
} from '../lib/subtitleStyle'

interface SubtitleOverlayProps {
  tmdbId: number
  imdbId: string | null
  kind: 'movie' | 'series'
  season?: number | null
  episode?: number | null
  /** Wall-clock seconds since playback started. */
  position: number
  /**
   * True when `position` came from the provider's own reported currentTime
   * rather than our wall clock. Only then is the overlay frame-accurate.
   */
  exactClock?: boolean
  visible: boolean
  /** Preferred subtitle language (BCP-47-ish 2-letter code). */
  language: string
  onLanguageChange?: (code: string) => void
  onVisibilityChange?: (on: boolean) => void
  /**
   * True when `position` is our own wall clock, not the provider's reported
   * currentTime. On these sources the clock can fall out of step with the
   * picture (the user scrubbed, or the embed restarted from 0), so the overlay
   * offers a manual re-anchor.
   */
  clockEstimated?: boolean
  /** Re-anchor the estimated clock to a second the user typed in. */
  onSetClock?: (seconds: number) => void
}

/** 754 -> "12:34"; 3725 -> "1:02:05". */
function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = h ? String(m).padStart(2, '0') : String(m)
  return h ? `${h}:${mm}:${String(sec).padStart(2, '0')}` : `${mm}:${String(sec).padStart(2, '0')}`
}

/** "12:34" or "1:02:05" or "754" -> seconds; null when unparseable. */
function parseClock(text: string): number | null {
  const t = text.trim()
  if (/^\d+$/.test(t)) return Number(t)
  const parts = t.split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return null
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!
  return null
}

/**
 * Renders subtitles above the provider webview.
 *
 * We cannot read the player's own clock — the embed chain is cross-origin and
 * exposes no <video> (verified by probing vidsrc.to). So we drive from our own
 * clock and let the user calibrate. `syncNow` is the important affordance: when
 * they spot a line they recognise, one key press pins that cue to the current
 * moment and rewrites the whole track's offset. That is what makes this more
 * accurate than trusting the provider, rather than less.
 */
export default function SubtitleOverlay(props: SubtitleOverlayProps) {
  const {
    tmdbId,
    imdbId,
    kind,
    season,
    episode,
    position,
    exactClock,
    visible,
    language,
    onLanguageChange,
    clockEstimated,
    onSetClock
  } = props

  const [track, setTrack] = useState<SubtitleTrack | null>(null)
  const [offset, setOffset] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [candidates, setCandidates] = useState<SubtitleCandidate[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reports, setReports] = useState<SubtitleProviderReport[] | null>(null)
  const [appearance, setAppearance] = useState<SubtitleAppearance>(DEFAULT_APPEARANCE)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  /** Removing a subtitle deletes its cached file (which is where an imported
   *  file lives), so it asks first through the app's own confirm dialog. */
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [removing, setRemoving] = useState(false)

  const removeTrack = useCallback(async () => {
    if (!track || removing) return
    setRemoving(true)
    try {
      const res = await api.subtitles.remove(
        tmdbId,
        kind,
        track.languageCode || language,
        season ?? null,
        episode ?? null
      )
      // Bump the token so the cached-lookup effect that runs next can't put the
      // deleted track back on screen.
      trackToken.current++
      setTrack(null)
      setNote(res.removed ? 'Subtitle removed' : 'Nothing was cached for this episode')
    } catch (e) {
      setNote((e as Error)?.message || 'Could not remove that subtitle')
    } finally {
      setRemoving(false)
    }
  }, [track, removing, tmdbId, kind, language, season, episode])
  const [editingClock, setEditingClock] = useState(false)
  const [clockDraft, setClockDraft] = useState('')

  // Offset is per (title, episode) so calibration survives a rewatch.
  const offsetKey = `cinetrack.sub-offset.${tmdbId}.${season ?? 'm'}.${episode ?? 'm'}`

  useEffect(() => {
    const stored = Number(localStorage.getItem(offsetKey) ?? '0')
    setOffset(Number.isFinite(stored) ? stored : 0)
  }, [offsetKey])

  // Appearance is a playback preference: read once on mount, persisted on
  // every change.
  const appearanceLoaded = useRef(false)
  useEffect(() => {
    let cancelled = false
    api.settings
      .get<unknown>(APPEARANCE_SETTING_KEY)
      .then(raw => {
        if (cancelled) return
        if (raw) setAppearance(coerceAppearance(raw))
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) appearanceLoaded.current = true
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!appearanceLoaded.current) return
    api.settings.set(APPEARANCE_SETTING_KEY, appearance).catch(() => undefined)
  }, [appearance])

  /**
   * Patches go through the functional form on purpose. Two controls changed in
   * the same tick (a swatch click plus a size drag, or two rapid +/- presses)
   * otherwise each spread the *pre-update* appearance and the second write
   * silently undoes the first.
   */
  const patchAppearance = useCallback((patch: Partial<SubtitleAppearance>) => {
    setAppearance(prev => coerceAppearance({ ...prev, ...patch }))
  }, [])

  // A note ("Imported X · 809 lines") is transient; leaving it up over the film
  // would be its own kind of ad.
  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(null), 7000)
    return () => clearTimeout(t)
  }, [note])

  // Restore a cached track on open — no network, works offline.
  //
  // The token guards a race: a cache lookup that resolves after the user has
  // already picked or imported a track would otherwise overwrite their choice
  // (possibly with null, blanking the subtitles they just asked for).
  const trackToken = useRef(0)
  /** The title/episode the on-screen track belongs to, so a language switch
   *  can look for a cached file without blanking what is already rendering. */
  const trackScope = useRef('')
  useEffect(() => {
    let cancelled = false
    const token = ++trackToken.current
    const scope = `${tmdbId}|${kind}|${season}|${episode}`
    const sameScope = trackScope.current === scope
    trackScope.current = scope
    api.subtitles
      .cached(tmdbId, kind, language, season, episode)
      .then(t => {
        if (cancelled || token !== trackToken.current) return
        // Same title, new language, nothing cached: keep the captions that are
        // on screen instead of wiping them.
        if (t === null && sameScope) return
        setTrack(t)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [tmdbId, kind, season, episode, language])

  // Current cue. Binary search keeps this cheap for long films.
  const activeCue = useMemo<SubtitleCue | null>(() => {
    if (!track) return null
    const t = position - offset
    const cues = track.cues
    let lo = 0
    let hi = cues.length - 1
    let found: SubtitleCue | null = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const c = cues[mid]!
      if (t < c.start) hi = mid - 1
      else if (t > c.end) {
        lo = mid + 1
      } else {
        found = c
        break
      }
    }
    return found
  }, [track, position, offset])

  /**
   * True when our clock is the player's real clock and no calibration is
   * needed. WatchModal tells us by passing an exact position; the offset is
   * then almost always zero, and we say so instead of showing a Sync button
   * that would do nothing.
   */
  const exactlySynced = Boolean(exactClock) && Math.abs(offset) < 0.4

  const persistOffset = useCallback(
    (next: number) => {
      const clamped = Math.max(-600, Math.min(600, next))
      setOffset(clamped)
      localStorage.setItem(offsetKey, String(clamped))
    },
    [offsetKey]
  )

  /**
   * One-click sync: pin the cue the user is looking at to "now". Everything
   * before it shifts by the difference.
   */
  /**
   * One-click sync: makes the line currently on screen start *now*.
   *
   * It has to be one click — the user is watching a film, not configuring a
   * tool — but the effect used to be invisible: the number next to the button
   * moved and nothing said what had happened. Now it reports the line it
   * pinned and the new delay, so a wrong pin is obvious immediately and can be
   * undone by clicking the delay value.
   */
  const syncNow = useCallback(() => {
    if (!activeCue) {
      setNote('No subtitle line on screen to sync — wait for one, then press Sync')
      return
    }
    const before = offset
    // The cue on screen was chosen with the delay already applied, so the new
    // delay is the gap between "now" and that cue's start — adding it to the
    // current delay again double-counted it and left the line `offset` late.
    const next = Math.max(-600, Math.min(600, position - activeCue.start))
    persistOffset(next)
    const line = activeCue.text.split('\n').join(' ').slice(0, 42)
    setNote(
      `Pinned “${line}” to ${formatClock(position)} · delay ${next >= 0 ? '+' : ''}${next.toFixed(1)}s (was ${before >= 0 ? '+' : ''}${before.toFixed(1)}s)`
    )
  }, [activeCue, position, offset, persistOffset])

  /** The user typed the time they can read off the player; re-anchor to it. */
  const applyClock = useCallback(() => {
    const seconds = parseClock(clockDraft)
    setEditingClock(false)
    setClockDraft('')
    if (seconds === null || !onSetClock) {
      setNote('Type the time as the player shows it (mm:ss)')
      return
    }
    onSetClock(seconds)
    setNote(`Subtitle clock re-anchored to ${formatClock(seconds)}`)
  }, [clockDraft, onSetClock])

  const search = useCallback(
    async (langOverride?: string) => {
      setPickerOpen(true)
      setLoading(true)
      setError(null)
      setReports(null)
      try {
        const res = await api.subtitles.search(
          tmdbId,
          kind,
          imdbId,
          season ?? null,
          episode ?? null,
          langOverride ?? language
        )
        setCandidates(res.candidates)
        setReports(res.providers)

        if (!res.candidates.length) {
          // Say *why* it was empty. "No subtitles found" for a rejected API key
          // is indistinguishable from a film that genuinely has none, and the
          // user has no way to tell which they are looking at.
          if (res.nothingConfigured) {
            setError('No subtitle source is set up. Add a SubDL key in Settings → Playback.')
            return
          }
          const failed = res.providers.filter(p => !p.ok)
          if (failed.length) {
            setError(failed.map(p => `${p.label}: ${p.error}`).join('\n'))
            return
          }
          setError(
            imdbId
              ? 'No subtitles found for this title.'
              : 'No subtitles found. This title has no IMDb id yet, which some sources need — open it once with TMDB connected.'
          )
        }
      } catch (e) {
        setError((e as Error).message)
      } finally {
        setLoading(false)
      }
    },
    [imdbId, season, episode, language, tmdbId, kind]
  )

  const load = useCallback(
    async (candidate: SubtitleCandidate) => {
      setLoading(true)
      setError(null)
      try {
        const loaded = await api.subtitles.load(candidate, tmdbId, kind, season, episode)
        trackToken.current++
        setTrack(loaded)
        setPickerOpen(false)
        persistOffset(0)
      } catch (e) {
        setError((e as Error).message)
      } finally {
        setLoading(false)
      }
    },
    [tmdbId, kind, season, episode, persistOffset]
  )

  /**
   * Local file import.
   *
   * This is the only route for Sinhala: no provider in PROVIDERS knows a
   * Sinhala title, and the sites that have the files (baiscope.lk, sinhalasub)
   * expose no id-keyed API. The file name carries what an API would have told
   * us — the episode and the language — and main/subtitles/local.ts reads it.
   */
  const importFile = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await api.subtitles.import(
        tmdbId,
        kind,
        season ?? null,
        episode ?? null,
        language
      )
      if (res.cancelled) return
      if (res.error || !res.track) {
        setError(res.error ?? 'That file could not be read')
        setPickerOpen(true)
        return
      }
      trackToken.current++
      setTrack(res.track)
      setPickerOpen(false)
      persistOffset(0)
      setNote(
        res.mismatch
          ? `${res.fileName} names S${res.detected?.season}E${res.detected?.episode} — loaded anyway for this episode`
          : `Imported ${res.fileName} · ${res.cues} lines`
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [tmdbId, kind, season, episode, language, persistOffset])

  return (
    <>
      {/* ---------- Subtitle text ----------
          A plain element, not AnimatePresence: with a cue key changing every
          few seconds framer-motion's exit animation left old caption nodes
          mounted at opacity 1, so a stale line (at its old height) could stay
          on screen after the cue ended or the subtitle was removed. The fade
          is a CSS animation keyed on the cue, so a new cue re-triggers it. */}
      {visible && activeCue && (
        <div className={cueContainerClass()} style={cueContainerStyle(appearance)}>
          <div key={activeCue.start} className="cue-in" style={cueBoxStyle(appearance)}>
            {activeCue.text}
          </div>
        </div>
      )}

      {/* ---------- Controls strip ----------
          The row is pointer-events-none with only the pills clickable: it sits
          over the player's own top-right corner, and a transparent row that
          swallowed clicks would make the embed's controls unreachable. */}
      <div className="pointer-events-none absolute right-3 top-3 z-20 flex items-center gap-1.5">
        <div className="pointer-events-auto flex items-center gap-1.5">
          {track && (
            <>
              {/* The clock the overlay is actually using. When it is our own
                wall clock (provider reports nothing) it can drift from the
                picture after a seek or a restart, and clicking it lets the
                user type the time they see on the player. */}
              {onSetClock &&
                (editingClock ? (
                  <input
                    autoFocus
                    value={clockDraft}
                    onChange={e => setClockDraft(e.target.value)}
                    onBlur={applyClock}
                    onKeyDown={e => {
                      if (e.key === 'Enter') applyClock()
                      if (e.key === 'Escape') {
                        setEditingClock(false)
                        setClockDraft('')
                      }
                    }}
                    placeholder="12:34"
                    className="h-8 w-[76px] rounded-full border border-gold/50 bg-black/70 px-3 text-center text-[11px] tabular-nums text-white outline-none placeholder:text-white/35"
                  />
                ) : (
                  <button
                    onClick={() => {
                      if (!clockEstimated) {
                        setNote('The player reports its own time here — nothing to re-anchor')
                        return
                      }
                      setClockDraft(formatClock(position))
                      setEditingClock(true)
                    }}
                    title={
                      clockEstimated
                        ? 'Subtitle clock is estimated from elapsed time — click and type the time shown in the player to re-anchor it'
                        : 'Playback position reported by the player'
                    }
                    className={cn(
                      'flex h-8 items-center gap-1.5 rounded-full border px-3 text-[11px] tabular-nums backdrop-blur transition',
                      clockEstimated
                        ? 'border-white/15 bg-black/60 text-white/70 hover:border-gold/60 hover:text-gold'
                        : 'border-emerald/30 bg-emerald/10 text-emerald'
                    )}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
                      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
                      <path
                        d="M12 7.5V12l3 2"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      />
                    </svg>
                    {formatClock(position)}
                  </button>
                ))}

              <button
                onClick={syncNow}
                title="Make the line on screen start right now (pins it to the current time)"
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-full border px-3 text-[11px] font-semibold backdrop-blur transition',
                  exactlySynced
                    ? 'border-emerald/40 bg-emerald/10 text-emerald'
                    : 'border-gold/50 bg-gold/15 text-gold hover:bg-gold/25'
                )}
              >
                {exactlySynced ? (
                  <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                      <path
                        d="M4 12.5l5 5L20 6.5"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    In sync
                  </>
                ) : (
                  <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" />
                      <path
                        d="M12 8v4l2.5 2.5"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                    </svg>
                    Sync
                  </>
                )}
              </button>
              <div className="flex h-8 items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2 backdrop-blur">
                <span className="text-[9.5px] font-semibold uppercase tracking-wider text-white/45">
                  delay
                </span>
                <button
                  onClick={() => persistOffset(offset - 0.5)}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-[13px] text-white/80 transition hover:bg-white/10 hover:text-gold"
                  title="Show subtitles 0.5s earlier"
                >
                  −
                </button>
                <button
                  onClick={() => {
                    if (offset === 0) return
                    persistOffset(0)
                    setNote('Subtitle delay reset to 0.0s')
                  }}
                  title="Click to reset the delay to 0.0s"
                  className="min-w-[46px] rounded-full text-center text-[10.5px] tabular-nums text-white/75 transition hover:text-gold"
                >
                  {offset >= 0 ? '+' : ''}
                  {offset.toFixed(1)}s
                </button>
                <button
                  onClick={() => persistOffset(offset + 0.5)}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-[13px] text-white/80 transition hover:bg-white/10 hover:text-gold"
                  title="Show subtitles 0.5s later"
                >
                  +
                </button>
              </div>
            </>
          )}

          {track && (
            <button
              onClick={() => setConfirmRemove(true)}
              disabled={removing}
              title="Remove this subtitle"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/60 text-white/85 backdrop-blur transition hover:border-crimson/60 hover:text-crimson-soft disabled:opacity-50"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                <path
                  d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}

          <button
            onClick={importFile}
            title="Import a subtitle file from disk (SRT, VTT, ASS, ZIP)"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/60 text-white/85 backdrop-blur transition hover:border-gold/60 hover:text-gold"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
              <path
                d="M4 7.5A1.5 1.5 0 015.5 6h3.2l1.6 2h7.2A1.5 1.5 0 0119 9.5v8A1.5 1.5 0 0117.5 19h-12A1.5 1.5 0 014 17.5v-10z"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
              <path
                d="M12 11v4m0 0l-1.6-1.6M12 15l1.6-1.6"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>

          <button
            onClick={() => void search()}
            title={track ? 'Choose different subtitles' : 'Load subtitles'}
            className={cn(
              'flex h-8 items-center gap-1.5 rounded-full border px-3 text-[11px] font-semibold backdrop-blur transition',
              track
                ? 'border-white/15 bg-black/60 text-white/85 hover:border-gold/60 hover:text-gold'
                : 'border-gold/50 bg-gold/15 text-gold hover:bg-gold/25'
            )}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
              <rect
                x="3"
                y="5"
                width="18"
                height="14"
                rx="2.5"
                stroke="currentColor"
                strokeWidth="1.8"
              />
              <path
                d="M10 10.5a2 2 0 100 3"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
            {track ? 'CC' : 'Subtitles'}
          </button>
        </div>
      </div>

      {/* ---------- Candidate picker ---------- */}
      <AnimatePresence>
        {pickerOpen && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15 }}
            className="glass-strong absolute right-3 top-12 z-30 flex max-h-[calc(100%-4.25rem)] w-[min(460px,86vw)] flex-col overflow-hidden rounded-2xl border border-white/10 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div>
                <div className="text-xs font-semibold text-ink">Subtitles</div>
                <div className="mt-0.5 text-[10.5px] text-ink-dim">
                  {/* This was a raw internal label ("IMDbId tt0903747") that
                      said nothing useful to a person. Sources that key on IMDb
                      are listed instead, which is the actionable fact. */}
                  {imdbId ? 'Matched by IMDb and TMDB id' : 'Matched by TMDB id'}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  value={language}
                  onChange={e => {
                    const code = e.target.value
                    onLanguageChange?.(code)
                    // The candidate list is per-language; without this the
                    // header said one language while the rows were the old one.
                    if (pickerOpen) void search(code)
                  }}
                  className="no-drag cursor-pointer rounded-lg border border-line bg-surface px-2 py-1 text-[11px] text-ink-soft focus:border-gold focus:outline-none"
                >
                  {SUB_LANGUAGES.map(l => (
                    <option key={l.code} value={l.code} className="bg-surface text-ink">
                      {l.label}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() => setPickerOpen(false)}
                  className="flex h-7 w-7 items-center justify-center rounded-full border border-line bg-surface text-ink-soft transition hover:text-crimson"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                    <path
                      d="M6 6L18 18M18 6L6 18"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              </div>
            </div>

            {/* min-h-0 + flex-1 is what keeps the import/appearance footer
                inside the modal when the Appearance panel is expanded. Without
                it the footer is pushed past the modal's overflow-hidden edge
                and the controls become unreachable. */}
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {loading && (
                <div className="px-3 py-6 text-center text-xs text-ink-dim">Searching…</div>
              )}
              {!loading && error && (
                <div className="px-3 py-5 text-center text-xs text-crimson-soft">
                  {error.split('\n').map((line, i) => (
                    <p key={i} className="whitespace-pre-line">
                      {line}
                    </p>
                  ))}
                  {reports && reports.length > 0 && (
                    <ul className="mx-auto mt-3 max-w-xs space-y-1 text-left text-[10.5px] font-normal text-ink-dim">
                      {reports.map(p => (
                        <li key={p.id} className="flex items-start gap-1.5">
                          <span className={p.ok ? 'text-emerald' : 'text-crimson'}>
                            {p.ok ? '•' : '✕'}
                          </span>
                          <span>
                            <span className="text-ink-soft">{p.label}</span>{' '}
                            {p.ok
                              ? p.count > 0
                                ? `— ${p.count} found`
                                : '— nothing for this title'
                              : `— ${p.error}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {!loading && !error && candidates.length === 0 && (
                <div className="px-3 py-6 text-center text-xs text-ink-dim">No results.</div>
              )}
              {!loading &&
                !error &&
                candidates.map(c => (
                  <button
                    key={`${c.provider}-${c.id}`}
                    onClick={() => load(c)}
                    className="flex w-full flex-col gap-1 rounded-xl px-3 py-2.5 text-left transition hover:bg-surface-2"
                  >
                    <div className="flex items-center gap-2">
                      <span className="rounded border border-line bg-surface px-1.5 py-px text-[9.5px] uppercase text-ink-dim">
                        {c.format}
                      </span>
                      <span className="text-xs font-medium text-ink">{c.language}</span>
                      {c.hearingImpaired && (
                        <span className="rounded bg-azure/15 px-1.5 py-px text-[9.5px] font-medium text-azure">
                          SDH
                        </span>
                      )}
                      <span className="ml-auto text-[10px] text-ink-dim">
                        {/* SubDL reports no download count, so a bare "0" on
                            every row reads as a broken figure rather than an
                            absent one. Only show a number when there is one. */}
                        {c.downloads > 0 ? `${c.downloads.toLocaleString()} dl` : ''}
                      </span>
                    </div>
                    <div className="truncate text-[11px] text-ink-soft">{c.release}</div>
                  </button>
                ))}
            </div>

            {/* ---------- Import + appearance ---------- */}
            <div className="border-t border-line px-3 py-2">
              <div className="flex items-center gap-2">
                <button
                  onClick={importFile}
                  className="rounded-lg border border-gold/50 bg-gold/15 px-2.5 py-1.5 text-[11px] font-semibold text-gold transition hover:bg-gold/25"
                >
                  Import from file…
                </button>
                <button
                  onClick={() => setAppearanceOpen(v => !v)}
                  className={cn(
                    'ml-auto flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition',
                    appearanceOpen
                      ? 'border-gold/60 bg-gold/15 text-gold'
                      : 'border-line bg-surface text-ink-soft hover:border-gold/40 hover:text-ink'
                  )}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                    <path
                      d="M4 7h16M4 12h10M4 17h7"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                    />
                  </svg>
                  Appearance
                </button>
              </div>

              {appearanceOpen && (
                <div className="mt-2 space-y-2 rounded-xl border border-line bg-surface/60 p-2.5">
                  <label className="flex items-center gap-2 text-[10.5px] text-ink-soft">
                    <span className="w-14">Size</span>
                    <input
                      type="range"
                      min={12}
                      max={32}
                      step={1}
                      value={appearance.sizePx}
                      onChange={e => patchAppearance({ sizePx: Number(e.target.value) })}
                      className="h-1 flex-1 cursor-pointer accent-gold"
                    />
                    <span className="w-9 text-right tabular-nums text-ink-dim">
                      {appearance.sizePx}px
                    </span>
                  </label>

                  <label className="flex items-center gap-2 text-[10.5px] text-ink-soft">
                    <span className="w-14">Backing</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={appearance.backgroundOpacity}
                      onChange={e => patchAppearance({ backgroundOpacity: Number(e.target.value) })}
                      className="h-1 flex-1 cursor-pointer accent-gold"
                    />
                    <span className="w-9 text-right tabular-nums text-ink-dim">
                      {Math.round(appearance.backgroundOpacity * 100)}%
                    </span>
                  </label>

                  <div className="flex items-center gap-2 text-[10.5px] text-ink-soft">
                    <span className="w-14">Colour</span>
                    <div className="flex items-center gap-1.5">
                      {COLOR_SWATCHES.map(c => (
                        <button
                          key={c}
                          onClick={() => patchAppearance({ color: c })}
                          title={c}
                          className={cn(
                            'h-4 w-4 rounded-full border transition',
                            appearance.color.toLowerCase() === c
                              ? 'border-gold ring-1 ring-gold/60'
                              : 'border-white/25 hover:border-white/60'
                          )}
                          style={{ background: c }}
                        />
                      ))}
                    </div>
                  </div>

                  <label className="flex items-center gap-2 text-[10.5px] text-ink-soft">
                    <span className="w-14">From bottom</span>
                    <input
                      type="range"
                      min={0}
                      max={45}
                      step={1}
                      value={appearance.bottomPct}
                      onChange={e => patchAppearance({ bottomPct: Number(e.target.value) })}
                      className="h-1 flex-1 cursor-pointer accent-gold"
                    />
                    <span className="w-9 text-right tabular-nums text-ink-dim">
                      {appearance.bottomPct}%
                    </span>
                  </label>

                  <div className="flex items-center gap-2 text-[10.5px] text-ink-soft">
                    <button
                      onClick={() => patchAppearance({ outline: !appearance.outline })}
                      className={cn(
                        'rounded-md border px-2 py-0.5 text-[10px] transition',
                        appearance.outline
                          ? 'border-gold/60 bg-gold/15 text-gold'
                          : 'border-line bg-surface text-ink-soft hover:border-gold/40'
                      )}
                    >
                      Outline
                    </button>
                    <span className="ml-auto text-[10px] text-ink-dim">Saved for every title</span>
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={confirmRemove}
        title="Remove this subtitle?"
        body="The subtitle is taken off the player and its cached file is deleted. If it was imported from disk you can import the file again at any time."
        confirmLabel="Remove"
        onClose={() => setConfirmRemove(false)}
        onConfirm={() => {
          setConfirmRemove(false)
          void removeTrack()
        }}
      />

      {/* ---------- Import / mismatch note ---------- */}
      <AnimatePresence>
        {note && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="pointer-events-none absolute left-3 top-3 z-20 max-w-[52%] rounded-xl border border-white/15 bg-black/80 px-3 py-1.5 text-[11px] text-white/90 backdrop-blur"
          >
            {note}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
