/**
 * Pure subtitle parsing. Deliberately free of any database, filesystem or
 * electron import so it can be unit-tested in isolation and reasoned about
 * without the rest of the app.
 */

export interface SubtitleCue {
  /** Seconds from the start of the file. */
  start: number
  end: number
  text: string
}

/** Accepts SRT (`00:00:01,000`) and WebVTT (`00:00:01.000`). */
const TIME_RE =
  /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/

function toSeconds(h: string, m: string, s: string, ms: string): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000
}

function stripMarkup(line: string): string {
  return line
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/^\s*[-*]\s*/, '')
    .trim()
}

/**
 * Advanced SubStation Alpha (.ass / .ssa).
 *
 * Sinhala fansub groups ship .ass more often than .srt, and the format is not
 * a variant of SRT: timing lives on `Dialogue:` lines as comma-separated
 * fields with centisecond precision (`0:00:08.00`) and no arrow. Feeding it to
 * the SRT parser finds zero cues and reports "no readable cues" on a perfectly
 * good file, so it gets its own reader.
 *
 * Style overrides are dropped: `{\an8}`, `{\pos(x,y)}`, `{\fad(…)}` and
 * friends describe positioning that the overlay decides for itself. Text is
 * the last comma-separated field, which may itself contain commas, so the line
 * is split exactly 9 times.
 */
export function parseAss(raw: string): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  const text = raw.replace(/^\uFEFF/, '').replace(/\r/g, '')

  const stamp = (s: string): number | null => {
    const m = /^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(s.trim())
    if (!m) return null
    return (
      Number(m[1]) * 3600 +
      Number(m[2]) * 60 +
      Number(m[3]) +
      Number(m[4].padEnd(3, '0')) / 1000
    )
  }

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!/^Dialogue\s*:/i.test(trimmed)) continue
    // Split into the 10 ASS fields: Layer, Start, End, Style, Name, MarginL,
    // MarginR, MarginV, Effect, Text. Everything after the 9th comma is text.
    const parts = trimmed.replace(/^Dialogue\s*:\s*/i, '').split(',')
    if (parts.length < 10) continue
    const start = stamp(parts[1] ?? '')
    const end = stamp(parts[2] ?? '')
    if (start === null || end === null) continue

    const body = parts
      .slice(9)
      .join(',')
      .split(/\\[Nn]/)
      .map(stripMarkup)
      .filter(Boolean)
      .join('\n')
    if (!body) continue
    cues.push({ start, end: Math.max(end, start + 0.4), text: body })
  }

  return cues.sort((a, b) => a.start - b.start)
}

/** True when the payload looks like an ASS/SSA script rather than SRT/VTT. */
export function isAss(raw: string): boolean {
  return /^\uFEFF?\s*\[Script Info\]/i.test(raw) || /(^|\n)\s*Dialogue\s*:/i.test(raw)
}

/**
 * Parses SRT and WebVTT into a common cue shape.
 *
 * The two formats differ only in the header, cue-settings after the timestamp
 * and the millisecond separator, so one parser handles both. Blocks with no
 * timing line (WEBVTT header, NOTE, STYLE) and cues that end up empty after
 * stripping markup are dropped — a cue with no text would render as a blank
 * bar over the video.
 */
export function parseSubtitles(raw: string): SubtitleCue[] {
  if (isAss(raw)) return parseAss(raw)

  const cues: SubtitleCue[] = []
  // Strip a UTF-8 BOM (some subtitle files carry one) and normalise CRLF.
  const blocks = raw.replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n{2,}/)

  for (const block of blocks) {
    const lines = block.split('\n').filter(l => l.trim() !== '')
    if (!lines.length) continue

    const timeIndex = lines.findIndex(l => TIME_RE.test(l))
    if (timeIndex === -1) continue

    const match = TIME_RE.exec(lines[timeIndex]!)
    if (!match) continue

    const start = toSeconds(match[1]!, match[2]!, match[3]!, match[4]!)
    const end = toSeconds(match[5]!, match[6]!, match[7]!, match[8]!)

    const text = lines
      .slice(timeIndex + 1)
      .map(stripMarkup)
      .filter(Boolean)
      .join('\n')

    if (text) cues.push({ start, end: Math.max(end, start + 0.4), text })
  }

  return cues.sort((a, b) => a.start - b.start)
}

/**
 * Converts SRT to WebVTT. Useful if we ever move to a native <track>; today the
 * overlay renders cues directly, but keeping this tested means the migration is
 * a one-liner rather than a rewrite.
 */
export function toWebVtt(cues: SubtitleCue[]): string {
  const stamp = (seconds: number) => {
    const h = Math.floor(seconds / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    const s = seconds % 60
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`
  }
  const body = cues
    .map(c => `${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}`)
    .join('\n\n')
  return `WEBVTT\n\n${body}\n`
}