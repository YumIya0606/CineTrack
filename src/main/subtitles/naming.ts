/**
 * Name and byte handling for imported subtitle files. Pure — no fs, no db, no
 * electron — so the rules that decide "which episode is this" and "is this
 * Sinhala" can be unit-tested, and so the same rules can be reused by the
 * verification harnesses.
 *
 * These two questions are the whole reason a downloaded file is usable at all:
 * the Sinhala sites (baiscope.lk 403, sinhalasub.lk nonce-gated) expose no API,
 * so the file name is the only metadata that exists.
 */
import { basename } from 'path'

export interface DetectedEpisode {
  season: number
  episode: number
}

/**
 * Season/episode from a release name. Ordered strongest first: `S01E01` (scene
 * convention), then `1x01`. A bare number is NOT accepted — "2160p", "x265"
 * and "6CH" would all be misread as episodes.
 */
export function detectEpisodeFromFileName(name: string): DetectedEpisode | null {
  const base = basename(name).replace(/\.[^.]+$/, '')
  let m = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]?e(\d{1,3})(?![0-9])/i.exec(base)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  m = /(?:^|[^a-z0-9])(\d{1,2})x(\d{1,3})(?![0-9])/i.exec(base)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  return null
}

/**
 * Language from a release name. The Sinhala sites put their own name in the
 * file ("...baiscope...", "...sinhala..."), which is the only place the
 * language exists when the source has no API at all.
 */
export function detectLanguageFromFileName(name: string): string | null {
  const n = basename(name).toLowerCase()
  const has = (re: RegExp) => re.test(n)

  if (has(/sinhala|sinhalese|sri[-_\s]?lanka|baiscope|biscope|sinhalasub|cineru/)) return 'si'
  if (has(/(?:^|[^a-z])(?:si|sin)(?:[^a-z]|$)/)) return 'si'
  if (has(/tamil|(?:^|[^a-z])tam(?:[^a-z]|$)/)) return 'ta'
  if (has(/telugu|(?:^|[^a-z])tel(?:[^a-z]|$)/)) return 'te'
  if (has(/hindi|(?:^|[^a-z])hin(?:[^a-z]|$)/)) return 'hi'
  if (has(/malayalam|(?:^|[^a-z])mal(?:[^a-z]|$)/)) return 'ml'
  if (has(/english|(?:^|[^a-z])eng(?:[^a-z]|$)/)) return 'en'
  return null
}

/**
 * Bytes to text.
 *
 * Subtitle files in the wild are UTF-8 with or without a BOM, UTF-16LE (what
 * Windows Notepad saves), and occasionally a legacy single-byte codepage from
 * a Windows-1252 machine. Sinhala is never single-byte — it needs UTF-8 — but a
 * file re-saved by a legacy tool still arrives mangled, and mojibake on screen
 * must not happen silently.
 */
export function decodeSubtitleBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.slice(2).toString('utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.slice(2))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  let text = buf.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

  // A few replacement characters are normal in a stray emoji; a page of them
  // means the file is not UTF-8 at all and latin1 is the better guess.
  const bad = (text.match(/�/g) ?? []).length
  if (bad > 4 && bad > text.length * 0.005) {
    const latin = buf.toString('latin1')
    if ((latin.match(/�/g) ?? []).length < bad) return latin
  }
  return text
}
