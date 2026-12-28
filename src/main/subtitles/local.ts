/**
 * Importing subtitle files the user already has on disk.
 *
 * WHY THIS EXISTS — the Sinhala gap:
 *
 * The provider chain is keyed on TMDB / IMDb ids, and the Sinhala subtitle
 * sites are not. Measured 2026-12-28:
 *
 *   - baiscope.lk   403 to every unauthenticated request (Cloudflare)
 *   - sinhalasub.lk WordPress; a detail page does carry IMDb + TMDB links, but
 *                   its search endpoint answers "no_verify_nonce" and its
 *                   downloads sit behind rotating /links/<token>/ redirects
 *   - cineru.lk     WordPress, IMDb id only, no exposed API
 *
 * The id-keyed providers do carry Sinhala (SubDL `languages=SI`, SubSource
 * `language=sinhala`, Wyzie `language=si`, OpenSubtitles `si`), but only when
 * the user has a key — none of them works with no account. The file the user
 * already downloaded needs no key at all, and its name says everything a
 * categorical API would: "Harry.Potter.S01E01.1080p...srt".
 *
 * This module turns that file into a cached track exactly like a provider's:
 * the same cache key, the same cue shape, so the overlay, the offset memory
 * and the Sync control cannot tell the difference.
 */
import { readFileSync } from 'fs'
import { basename, join } from 'path'
import { getDataDir } from '../db'
import { parseSubtitles } from './parse'
import { unzip, looksLikeZip, pickEpisodeEntry } from './unzip'
import { subtitleCacheKey, writeCachedTrack } from './client'
import { detectEpisodeFromFileName, detectLanguageFromFileName, decodeSubtitleBuffer } from './naming'
import type { MediaKind } from '@shared/types'
import type { SubtitleTrack } from './types'

export interface LocalImportResult {
  track: SubtitleTrack
  fileName: string
  cues: number
  /** What the file name said, regardless of what the caller asked for. */
  detected: {
    season: number | null
    episode: number | null
    languageCode: string | null
  }
  /**
   * True when the file names a different episode than the one being watched.
   * The import still succeeds (the user may have meant it), but the UI says so
   * — silently loading S01E03 onto S01E01 looks like a broken subtitle file.
   */
  mismatch: boolean
}

/** Subtitle extensions we can actually parse. */
const SUB_EXT = /\.(srt|vtt|ass|ssa|sub|smi|txt)$/i

/** Reads one on-disk file (plain or zipped) into a subtitle text blob. */
function readSubtitleText(filePath: string, season: number | null, episode: number | null): string {
  const buf = readFileSync(filePath)
  if (looksLikeZip(buf)) {
    // A zip from one of the Sinhala sites holds the episode file plus a read-me
    // and site banners; the episode picker already knows how to score names.
    const entry = pickEpisodeEntry(unzip(buf), season, episode)
    return decodeSubtitleBuffer(entry.data)
  }
  return decodeSubtitleBuffer(buf)
}

export interface LocalImportOptions {
  filePath: string
  tmdbId: number
  kind: MediaKind
  season?: number | null
  episode?: number | null
  /** Chosen in the picker; a file-name language overrides it when present. */
  languageCode: string
  /** Label shown in the picker instead of the raw path. */
  languageLabel?: string
}

export function importLocalSubtitle(opts: LocalImportOptions): LocalImportResult {
  const fileName = basename(opts.filePath)
  const season = opts.season ?? null
  const episode = opts.episode ?? null

  const fromName = detectEpisodeFromFileName(fileName)
  const langFromName = detectLanguageFromFileName(fileName)
  const languageCode = langFromName ?? opts.languageCode

  const mismatch =
    opts.kind === 'series' &&
    fromName !== null &&
    episode !== null &&
    (fromName.episode !== episode || (season !== null && fromName.season !== season))

  const text = readSubtitleText(opts.filePath, season, episode)
  const cues = parseSubtitles(text)
  if (!cues.length) {
    throw new Error(
      SUB_EXT.test(fileName)
        ? 'No readable cues in that file — is it an SRT, VTT or ASS subtitle?'
        : `Unsupported file type: ${fileName}`
    )
  }

  const track: SubtitleTrack = {
    key: subtitleCacheKey(opts.tmdbId, opts.kind, languageCode, season, episode),
    language: opts.languageLabel ?? languageLabelFor(languageCode),
    languageCode,
    release: fileName,
    source: 'local',
    cues
  }
  writeCachedTrack(track)

  return {
    track,
    fileName,
    cues: cues.length,
    detected: {
      season: fromName?.season ?? null,
      episode: fromName?.episode ?? null,
      languageCode: langFromName
    },
    mismatch
  }
}

/** Where imported tracks land, so the Settings screen can report it. */
export function localImportDir(): string {
  return join(getDataDir(), 'subtitles')
}

export function languageLabelFor(code: string): string {
  const map: Record<string, string> = {
    si: 'Sinhala',
    en: 'English',
    ta: 'Tamil',
    te: 'Telugu',
    hi: 'Hindi',
    ml: 'Malayalam',
    es: 'Spanish',
    ja: 'Japanese',
    ko: 'Korean',
    fr: 'French',
    de: 'German'
  }
  return map[code.slice(0, 2).toLowerCase()] ?? code
}
