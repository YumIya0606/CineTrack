import { gunzipSync } from 'zlib'
import { getSetting } from '../db/queries'
import { unzip, looksLikeZip, pickEpisodeEntry } from './unzip'
import type { ProviderContext, SubtitleCandidate, SubtitleProvider } from './types'

/**
 * Read a response body with a hard cap.
 *
 * A hostile (or merely broken) source answering a subtitle request with a
 * multi-gigabyte body — or an HTML page instead of a ZIP — would otherwise be
 * buffered whole in the main process. 8 MB is far above the largest real
 * subtitle file and far below anything that hurts.
 */
const MAX_BODY_BYTES = 8 << 20

async function readCapped(res: Response, label: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new Error(`${label} too large (${Math.round(declared / 1024)} KB)`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > MAX_BODY_BYTES) throw new Error(`${label} too large`)
  return buf
}

const REQUEST_TIMEOUT_MS = 15000

/**
 * SubDL — the successor to Subscene, and the reason this exists.
 *
 * Subscene itself has been dead since May 2024 (the domain is a parked
 * "Subscene is closed" page), so every "Subscene API wrapper" on GitHub targets
 * a site that no longer exists. SubDL absorbed the Subscene archive and ships a
 * real, documented API.
 *
 * Why it beats the alternatives here:
 *   - keyed on **TMDB id**, not just IMDb, so a title works before its IMDb id
 *     has been enriched and no IMDb lookup round-trip is needed
 *   - free tier is **2,000 requests/day** against OpenSubtitles' 20
 *   - `unpack=1` exposes the individual .srt inside a season pack, which is
 *     exactly what the overlay needs
 *
 * Needs a free key from subdl.com/panel/api (Settings → Playback).
 */

interface SubdlSubFile {
  file_n_id?: string
  name?: string
  language?: string
  hi?: boolean
  format?: string
  url?: string
}

interface SubdlSubtitle {
  release_name?: string | null
  name?: string | null
  url?: string
  season?: number | null
  episode?: number | null
  language?: string
  hi?: boolean
  full_season?: boolean
  framerate?: number
  fps?: string | null
  unpack_files?: SubdlSubFile[]
}

const subdlKey = (): string => getSetting<string>('subtitles.subdlKey') ?? ''

/** SubDL uses upper-case ISO codes ("EN"); we keep everything lower-case. */
const toSubdlLang = (code: string): string => code.slice(0, 2).toUpperCase()

/**
 * A subtitle entry only counts if it can actually deliver *this* episode.
 *
 * Without `unpack`, a season pack is a single ZIP covering ten episodes and
 * shows up as one candidate — which would then be downloaded, opened, and
 * mined for the right file anyway. Turning `unpack` on makes the provider tell
 * us which file each entry maps to, so we can drop the irrelevant ones here and
 * keep the download path trivial.
 */
function entryMatchesEpisode(
  sub: SubdlSubtitle,
  season: number | null,
  episode: number | null
): boolean {
  if (episode == null) return true
  const files = sub.unpack_files ?? []

  if (files.length) {
    // With unpack=1 the entry lists its actual files, so we can check exactly.
    return files.some(f => episodeMatchesName(f.name, season, episode))
  }
  if (sub.episode != null) return sub.episode === episode
  // Nothing to go on — assume it's right and let the download validate it.
  return true
}

function episodeMatchesName(
  name: string | undefined,
  season: number | null,
  episode: number | null
): boolean {
  if (!name || episode == null) return false
  const s = season ?? 1
  const n = name.toLowerCase()
  return (
    new RegExp(`s0*${s}e0*${episode}\\b`).test(n) ||
    new RegExp(`0*${s}x0*${episode}\\b`).test(n) ||
    new RegExp(`\\b${String(episode).padStart(3, '0')}\\b`).test(n) ||
    new RegExp(`\\b(?:e|ep)0*${episode}\\b`).test(n)
  )
}

export const subdlProvider: SubtitleProvider = {
  id: 'subdl',
  label: 'SubDL',
  blurb: 'Subscene archive successor. Free key, 2,000 requests/day. Best series coverage.',

  isConfigured: () => subdlKey().length > 0,

  async search(ctx: ProviderContext): Promise<SubtitleCandidate[]> {
    const key = subdlKey()
    if (!key) throw new Error('No SubDL API key configured')

    const params = new URLSearchParams({
      api_key: key,
      tmdb_id: String(ctx.tmdbId),
      type: ctx.kind === 'series' ? 'tv' : 'movie',
      languages: toSubdlLang(ctx.languageCode),
      unpack: '1',
      client: 'custom_integration'
    })
    if (ctx.kind === 'series' && ctx.season != null) {
      params.set('season_number', String(ctx.season))
      if (ctx.episode != null) params.set('episode_number', String(ctx.episode))
    }

    const res = await fetch(`https://api.subdl.com/api/v1/subtitles?${params}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) {
      // SubDL answers a rejected key with 403 and a JSON body explaining why.
      // Surfacing the status alone leaves the user guessing between "wrong
      // key", "no key" and "blocked", so name the most likely cause.
      throw new Error(
        res.status === 401 || res.status === 403
          ? 'SubDL rejected your API key (403). Check it in Settings → Playback.'
          : `SubDL ${res.status}`
      )
    }
    const body = (await res.json()) as {
      status?: boolean
      error?: string
      message?: string
      subtitles?: SubdlSubtitle[]
    }
    if (body.status === false) {
      throw new Error(body.message || body.error || 'SubDL rejected the request')
    }
    if (!Array.isArray(body.subtitles)) {
      // A 200 with no `subtitles` array means the response shape changed or the
      // key has no quota. Either way "no array" must not read as "no results".
      throw new Error('SubDL returned an unexpected response (no subtitles array)')
    }

    return (body.subtitles ?? [])
      .filter(sub => sub.url || sub.unpack_files?.length)
      .filter(sub => entryMatchesEpisode(sub, ctx.season ?? null, ctx.episode ?? null))
      .map(sub => {
        const file = sub.unpack_files?.find(f =>
          episodeMatchesName(f.name, ctx.season ?? null, ctx.episode ?? null)
        )
        return {
          // Prefer the unpacked per-episode file: it downloads as raw text, so
          // no archive handling is needed at all.
          id: file?.url ?? sub.url!,
          release: sub.release_name || sub.name || 'Unknown release',
          format: file?.format ?? guessFormat(sub.name),
          language: sub.language ?? ctx.languageCode.toUpperCase(),
          languageCode: (sub.language ?? ctx.languageCode).toLowerCase(),
          downloads: 0,
          hearingImpaired: sub.hi ?? file?.hi ?? false,
          provider: 'subdl',
          season: ctx.season ?? null,
          episode: ctx.episode ?? null
        }
      })
  },

  async download(candidate: SubtitleCandidate): Promise<string> {
    const key = subdlKey()
    let url = candidate.id.startsWith('/')
      ? `https://dl.subdl.com${candidate.id}`
      : candidate.id

    // SubDL returns absolute download urls, and the api_key below is appended
    // to whatever host this points at. Check it first, or a tampered candidate
    // makes the main process fetch an arbitrary server and hand it the key.
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || !/(^|\.)subdl\.com$/.test(parsed.hostname)) {
      throw new Error('SubDL download refused: unexpected host')
    }
    url = parsed.toString()

    // SubDL hands back a url that already carries `?api_key=…` (e.g.
    // /subtitle/750701-2000993.zip?api_key=subdl_…). Blindly appending a
    // second `?api_key=` produced `…?api_key=…?api_key=…`, which SubDL answers
    // with 403 — so a search that found a result could never download it.
    if (key && !/[?&]api_key=/.test(url)) {
      url += (url.includes('?') ? '&' : '?') + `api_key=${encodeURIComponent(key)}`
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`SubDL download ${res.status}`)

    const buf = await readCapped(res, 'SubDL file')

    // Unpacked episode files come back as raw subtitle text; season packs are
    // ZIPs and need the right episode pulled out of them.
    if (looksLikeZip(buf)) {
      const entry = pickEpisodeEntry(unzip(buf), candidate.season, candidate.episode)
      return decodeText(entry.data)
    }
    return decodeText(buf)
  }
}

/** SubDL sometimes serves SRT with a UTF-8 BOM and Windows line endings. */
function decodeText(buf: Buffer): string {
  let text = buf.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return text.replace(/\r\n?/g, '\n')
}

function guessFormat(name?: string | null): string {
  const m = name?.match(/\.(srt|vtt|sub|ass|ssa|smi)$/i)
  return m ? m[1]!.toLowerCase() : 'srt'
}

/**
 * subtitles.website — no account needed, which makes it the only zero-setup
 * provider. Search is generous; download counts are small, so it is a good
 * second source but a weak sole one for a series.
 */
export const subtitlesWebsiteProvider: SubtitleProvider = {
  id: 'subtitles.website',
  label: 'subtitles.website',
  blurb: 'No account needed. Good for a quick grab, weaker series coverage.',

  isConfigured: () => true,

  async search(ctx: ProviderContext): Promise<SubtitleCandidate[]> {
    if (!ctx.imdbId) return []
    const base = 'https://subtitles.website/strapi/api'
    const url =
      `${base}/search/subtitles?imdb=${encodeURIComponent(ctx.imdbId)}` +
      (ctx.season != null ? `&season=${ctx.season}` : '') +
      (ctx.episode != null ? `&episode=${ctx.episode}` : '')

    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`subtitles.website ${res.status}`)
    const body = (await res.json()) as {
      data?: {
        id: string
        release: string
        language?: { code: string; name: string }
        format?: string
        downloads?: number
      }[]
    }

    return (body.data ?? []).map(row => ({
      id: row.id,
      release: row.release,
      format: row.format ?? 'srt',
      language: row.language?.name ?? ctx.languageCode,
      languageCode: (row.language?.code ?? ctx.languageCode).toLowerCase(),
      downloads: row.downloads ?? 0,
      hearingImpaired: /sdh|hi/i.test(row.release),
      provider: 'subtitles.website'
    }))
  },

  async download(candidate: SubtitleCandidate): Promise<string> {
    const base = 'https://subtitles.website/strapi/api'
    const res = await fetch(`${base}/search/download/${candidate.id}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`subtitles.website download ${res.status}`)
    const body = (await res.json()) as { download_url?: string }
    if (!body.download_url) throw new Error('No download URL returned')

    const fileUrl = body.download_url.startsWith('http')
      ? body.download_url
      : `${base}${body.download_url}`
    const file = await fetch(fileUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!file.ok) throw new Error(`Subtitle file ${file.status}`)
    return decodeText(Buffer.from(await file.arrayBuffer()))
  }
}

/**
 * OpenSubtitles.com REST v1 — the deepest catalogue, but the free tier is
 * brutal: 5 downloads/day anonymous, 20 with a free account. Worth keeping for
 * the titles the others miss, not as a primary.
 */
export const openSubtitlesProvider: SubtitleProvider = {
  id: 'opensubtitles',
  label: 'OpenSubtitles',
  blurb: 'Deepest catalogue. Free key gives 20 downloads/day — use as a fallback.',

  isConfigured: () => (getSetting<string>('subtitles.opensubtitlesKey') ?? '').length > 0,

  async search(ctx: ProviderContext): Promise<SubtitleCandidate[]> {
    const apiKey = getSetting<string>('subtitles.opensubtitlesKey')
    if (!apiKey) throw new Error('No OpenSubtitles API key configured')
    if (!ctx.imdbId) return []

    const params = new URLSearchParams({
      imdb_id: ctx.imdbId.replace(/^tt/, ''),
      languages: ctx.languageCode,
      hearing_impaired: 'exclude'
    })
    if (ctx.season != null) params.set('season_number', String(ctx.season))
    if (ctx.episode != null) params.set('episode_number', String(ctx.episode))

    const res = await fetch(`https://api.opensubtitles.com/api/v1/subtitles?${params}`, {
      headers: {
        'Api-Key': apiKey,
        'User-Agent': 'CineTrack v1.0.0',
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`OpenSubtitles ${res.status}`)

    const body = (await res.json()) as {
      data?: {
        id: number
        attributes: {
          release?: string | null
          files?: { file_id: number; ext: string }[]
          language: string
          download_count?: number
          hearing_impaired?: boolean
          timings?: string | null
        }
      }[]
    }

    return (body.data ?? [])
      .filter(d => d.attributes.files?.length)
      .map(d => ({
        id: String(d.attributes.files![0]!.file_id),
        release: d.attributes.release ?? 'Unknown release',
        format: d.attributes.files![0]!.ext,
        language: d.attributes.language,
        languageCode: d.attributes.language.toLowerCase(),
        downloads: d.attributes.download_count ?? 0,
        hearingImpaired: d.attributes.hearing_impaired ?? false,
        provider: 'opensubtitles'
      }))
  },

  /**
   * OpenSubtitles serves the file gzip-compressed and base64-wrapped inside
   * JSON, which is why this needs a login round trip and two transforms.
   */
  async download(candidate: SubtitleCandidate): Promise<string> {
    const apiKey = getSetting<string>('subtitles.opensubtitlesKey')
    if (!apiKey) throw new Error('No OpenSubtitles API key configured')

    const login = await fetch('https://api.opensubtitles.com/api/v1/login', {
      method: 'POST',
      headers: {
        'Api-Key': apiKey,
        'Content-Type': 'application/json',
        'User-Agent': 'CineTrack v1.0.0'
      },
      body: JSON.stringify({
        username: getSetting<string>('subtitles.osUsername') ?? '',
        password: getSetting<string>('subtitles.osPassword') ?? ''
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!login.ok) throw new Error(`OpenSubtitles login failed (${login.status})`)
    const { token } = (await login.json()) as { token?: string }
    if (!token) throw new Error('OpenSubtitles returned no token')

    const res = await fetch('https://api.opensubtitles.com/api/v1/download', {
      method: 'POST',
      headers: {
        'Api-Key': apiKey,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'CineTrack v1.0.0'
      },
      body: JSON.stringify({ file_id: Number(candidate.id) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`OpenSubtitles download failed (${res.status})`)

    const body = (await res.json()) as { data?: string }
    if (!body.data) throw new Error('OpenSubtitles returned no file payload')
    const raw = Buffer.from(body.data, 'base64')
    if (raw.byteLength > MAX_BODY_BYTES) throw new Error('OpenSubtitles file too large')
    // maxOutputLength stops a gzip bomb from inflating past the same cap.
    return gunzipSync(raw, { maxOutputLength: MAX_BODY_BYTES }).toString('utf8')
  }
}

/**
 * Wyzie Subs — an aggregator over 14 upstream subtitle sources, keyed by IMDb
 * or TMDB id, and it does carry Sinhala (`language=si`).
 *
 * Schema verified against the vendor docs (docs.wyzie.io/subs/usage/direct,
 * 2026-12-28): GET /search?id=tt3659388&language=si&format=srt,vtt&key=…
 * answers a JSON array of objects each carrying `url`, `language`, `display`,
 * `format`, `release`, `downloadCount`, `isHearingImpaired`. A 404 means "no
 * subtitles", which is a result and not an error.
 *
 * Free keys cover charlie/oscar/quebec (1,000 requests/day); Pro fans out to
 * all 14. The key is required — a keyless call answers 401
 * {"code":401,"message":"API key required"}.
 */
const wyzieKey = (): string => getSetting<string>('subtitles.wyzieKey') ?? ''

interface WyzieRow {
  url?: string
  language?: string
  display?: string
  format?: string
  release?: string
  fileName?: string
  media?: string
  downloadCount?: number
  isHearingImpaired?: boolean
  source?: string
}

export const wyzieProvider: SubtitleProvider = {
  id: 'wyzie',
  label: 'Wyzie Subs',
  blurb: 'Aggregates 14 sources by IMDb/TMDB id. Carries Sinhala. Free key: 1,000 req/day.',

  isConfigured: () => wyzieKey().length > 0,

  async search(ctx: ProviderContext): Promise<SubtitleCandidate[]> {
    const key = wyzieKey()
    if (!key) throw new Error('No Wyzie API key configured')

    const params = new URLSearchParams({
      // Wyzie accepts either form; IMDb is more precise when we have it.
      id: ctx.imdbId ?? String(ctx.tmdbId),
      language: ctx.languageCode.slice(0, 2).toLowerCase(),
      format: 'srt,vtt,ass',
      key
    })
    if (ctx.kind === 'series' && ctx.season != null && ctx.episode != null) {
      params.set('season', String(ctx.season))
      params.set('episode', String(ctx.episode))
    }

    const res = await fetch(`https://sub.wyzie.io/search?${params}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    // Documented: 404 is "no subtitles for this title", not a failure.
    if (res.status === 404) return []
    if (!res.ok) {
      throw new Error(
        res.status === 401 || res.status === 403
          ? 'Wyzie rejected your API key. Check it in Settings → Playback.'
          : `Wyzie ${res.status}`
      )
    }

    const rows = (await res.json()) as WyzieRow[]
    if (!Array.isArray(rows)) throw new Error('Wyzie returned an unexpected response')

    return rows
      .filter(r => typeof r.url === 'string' && r.url.startsWith('http'))
      .map(r => ({
        id: r.url!,
        release: r.release || r.fileName || r.media || 'Unknown release',
        format: (r.format ?? 'srt').toLowerCase(),
        language: r.display ?? r.language ?? ctx.languageCode,
        languageCode: (r.language ?? ctx.languageCode).toLowerCase(),
        downloads: r.downloadCount ?? 0,
        hearingImpaired: r.isHearingImpaired ?? false,
        provider: 'wyzie'
      }))
  },

  async download(candidate: SubtitleCandidate): Promise<string> {
    // The URL comes from a candidate the renderer handed back, so it is
    // checked rather than trusted: the main process should only ever fetch
    // Wyzie's own download host.
    const parsed = new URL(candidate.id)
    if (parsed.protocol !== 'https:' || !/(^|\.)wyzie\.(io|sub)$/.test(parsed.hostname)) {
      throw new Error('Wyzie download refused: unexpected host')
    }
    const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`Wyzie download ${res.status}`)
    return decodeText(await readCapped(res, 'Wyzie file'))
  }
}

/**
 * SubSource — a Subscene successor with a documented JSON API, and the
 * cleanest Sinhala support of the three: `language=sinhala`.
 *
 * Two steps, both verified from the vendor docs (subsource.net/api-docs,
 * 2026-12-28) and the field names its clients read:
 *
 *   1. GET /movies/search?searchType=imdb&imdb=tt…&season=N
 *        -> { success, data: [{ movieId, title, season, subtitleCount, … }] }
 *      A series has one movieId per season, so the season has to be in this
 *      call, not a later filter.
 *   2. GET /subtitles?movieId=…&language=sinhala&limit=100&sort=popular
 *        -> { success, data: [{ subtitleId, language, releaseInfo[], hearingImpaired, downloads }] }
 *
 * Downloads are a ZIP per subtitle (`/subtitles/{id}/download`), so the same
 * archive path the SubDL provider uses handles them.
 */
const subsourceKey = (): string => getSetting<string>('subtitles.subsourceKey') ?? ''

/** SubSource spells languages out; we keep ISO codes internally. */
const subsourceLang = (code: string): string => {
  const c = code.slice(0, 2).toLowerCase()
  const map: Record<string, string> = {
    si: 'sinhala',
    en: 'english',
    ta: 'tamil',
    te: 'telugu',
    hi: 'hindi',
    ml: 'malayalam',
    es: 'spanish',
    fr: 'french',
    de: 'german',
    ja: 'japanese',
    ko: 'korean',
    ar: 'arabic',
    ru: 'russian',
    pt: 'portuguese',
    it: 'italian',
    nl: 'dutch',
    pl: 'polish',
    tr: 'turkish'
  }
  return map[c] ?? c
}

interface SubsourceMovie {
  movieId?: number
  title?: string
  season?: number | null
  subtitleCount?: number
}

interface SubsourceSubtitle {
  subtitleId?: number
  language?: string
  releaseInfo?: string[]
  hearingImpaired?: boolean
  downloads?: number
}

export const subsourceProvider: SubtitleProvider = {
  id: 'subsource',
  label: 'SubSource',
  blurb: 'Subscene successor with a real API. Best Sinhala coverage. Free key: 7,200 req/day.',

  isConfigured: () => subsourceKey().length > 0,

  async search(ctx: ProviderContext): Promise<SubtitleCandidate[]> {
    const key = subsourceKey()
    if (!key) throw new Error('No SubSource API key configured')
    // The lookup path is IMDb-first by design; there is no tmdb searchType.
    if (!ctx.imdbId) return []

    const headers = { 'X-API-Key': key, Accept: 'application/json' }

    const lookup = new URLSearchParams({
      searchType: 'imdb',
      imdb: ctx.imdbId
    })
    if (ctx.kind === 'series' && ctx.season != null) lookup.set('season', String(ctx.season))

    const mres = await fetch(`https://api.subsource.net/api/v1/movies/search?${lookup}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!mres.ok) {
      throw new Error(
        mres.status === 401 || mres.status === 403
          ? 'SubSource rejected your API key. Check it in Settings → Playback.'
          : `SubSource ${mres.status}`
      )
    }
    const mbody = (await mres.json()) as { success?: boolean; data?: SubsourceMovie[] }
    const movies = (mbody.data ?? []).filter(m => typeof m.movieId === 'number')
    if (!movies.length) return []

    // A series returns one row per season; take the requested one when the
    // response carries the season number.
    const picked =
      ctx.kind === 'series' && ctx.season != null && movies.some(m => m.season === ctx.season)
        ? movies.filter(m => m.season === ctx.season)
        : [movies[0]!]

    const out: SubtitleCandidate[] = []
    for (const movie of picked) {
      const qs = new URLSearchParams({
        movieId: String(movie.movieId),
        language: subsourceLang(ctx.languageCode),
        limit: '100',
        sort: 'popular'
      })
      const sres = await fetch(`https://api.subsource.net/api/v1/subtitles?${qs}`, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      if (!sres.ok) continue
      const sbody = (await sres.json()) as { data?: SubsourceSubtitle[] }

      for (const row of sbody.data ?? []) {
        if (typeof row.subtitleId !== 'number') continue
        // Episode filtering: SubSource does not filter episodes server-side,
        // so match the release names against SxxEyy the same way SubDL does.
        const names = (row.releaseInfo ?? []).join(' ')
        if (
          ctx.kind === 'series' &&
          ctx.episode != null &&
          names &&
          !episodeMatchesName(names, ctx.season ?? 1, ctx.episode)
        ) {
          continue
        }
        out.push({
          id: String(row.subtitleId),
          release: (row.releaseInfo ?? []).join(' / ') || movie.title || 'Unknown release',
          format: 'zip',
          language: row.language ?? ctx.languageCode,
          languageCode: ctx.languageCode.slice(0, 2).toLowerCase(),
          downloads: row.downloads ?? 0,
          hearingImpaired: row.hearingImpaired ?? false,
          provider: 'subsource',
          season: ctx.season ?? null,
          episode: ctx.episode ?? null
        })
      }
    }
    return out
  },

  async download(candidate: SubtitleCandidate): Promise<string> {
    const key = subsourceKey()
    // The id goes straight into the URL path. Anything but digits (a value like
    // `../movies/search?…`) would aim the request — and the X-API-Key header —
    // at a different endpoint.
    if (!/^\d+$/.test(candidate.id)) throw new Error('SubSource download refused: bad id')
    const res = await fetch(`https://api.subsource.net/api/v1/subtitles/${candidate.id}/download`, {
      headers: { 'X-API-Key': key },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`SubSource download ${res.status}`)
    const buf = await readCapped(res, 'SubSource file')
    if (looksLikeZip(buf)) {
      const entry = pickEpisodeEntry(unzip(buf), candidate.season, candidate.episode)
      return decodeText(entry.data)
    }
    return decodeText(buf)
  }
}

/**
 * Order matters: the first configured provider whose results exist leads the
 * picker. SubDL leads because its catalogue is the Subscene archive and its
 * free tier is 100x OpenSubtitles'.
 */
export const PROVIDERS: SubtitleProvider[] = [
  subdlProvider,
  wyzieProvider,
  subsourceProvider,
  subtitlesWebsiteProvider,
  openSubtitlesProvider
]

export function getProvider(id: string): SubtitleProvider | undefined {
  return PROVIDERS.find(p => p.id === id)
}