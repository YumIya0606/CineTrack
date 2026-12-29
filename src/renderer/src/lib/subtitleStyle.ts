/**
 * Subtitle appearance — the customization surface for the overlay.
 *
 * Kept as a pure module so the clamping rules can be unit-tested without a
 * browser: every value comes from persisted settings JSON that the user (or a
 * hand-edited settings row) may have set to anything, and a NaN or 0 there
 * would render an invisible or 900px subtitle block that looks like the
 * feature is broken.
 */

export interface SubtitleAppearance {
  /** Font size in CSS px. */
  sizePx: number
  /** CSS colour for the text. */
  color: string
  /** 0 = no plate behind the text, 1 = solid black. */
  backgroundOpacity: number
  /** How far the caption floats above the bottom edge, % of the player height.
   *  0 glues it to the bottom; the range stops short of the middle so the
   *  default bottom placement is always the sensible one. */
  bottomPct: number
  /** 400 normal … 800 extra bold. */
  weight: number
  /** Dark outline + shadow so the text stays readable on bright scenes. */
  outline: boolean
  /** Max width of the caption block, percent of the player width. */
  maxWidthPct: number
}

export const DEFAULT_APPEARANCE: SubtitleAppearance = {
  sizePx: 17,
  color: '#ffffff',
  backgroundOpacity: 0.75,
  bottomPct: 5,
  weight: 500,
  outline: true,
  maxWidthPct: 80
}

export const APPEARANCE_SETTING_KEY = 'subtitles.appearance'

/**
 * Windows ships Iskoola Pota (Sinhala), Nirmala UI (Sinhala + other Indic
 * scripts) and Noto Sans Sinhala on many installs. Without an explicit stack a
 * Sinhala cue falls through to the UI font and renders as boxes.
 */
export const FONT_STACK =
  '"Iskoola Pota", "Nirmala UI", "Noto Sans Sinhala", Inter, system-ui, sans-serif'

const clamp = (n: number, lo: number, hi: number): number =>
  Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo

const HEX = /^#[0-9a-f]{6}$/i

/** Coerces whatever is in settings into a renderable appearance. */
export function coerceAppearance(raw: unknown): SubtitleAppearance {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Partial<SubtitleAppearance>
  const d = DEFAULT_APPEARANCE
  return {
    sizePx: clamp(Number(o.sizePx ?? d.sizePx), 12, 40),
    color: typeof o.color === 'string' && HEX.test(o.color) ? o.color : d.color,
    backgroundOpacity: clamp(Number(o.backgroundOpacity ?? d.backgroundOpacity), 0, 1),
    // `position` is the old bottom/middle flag still sitting in existing
    // settings rows; fold it into the new height-from-bottom value.
    bottomPct: clamp(
      Number(
        o.bottomPct ?? ((o as { position?: string }).position === 'middle' ? 45 : d.bottomPct)
      ),
      0,
      45
    ),
    weight: clamp(Number(o.weight ?? d.weight), 400, 800),
    outline: o.outline === undefined ? d.outline : Boolean(o.outline),
    maxWidthPct: clamp(Number(o.maxWidthPct ?? d.maxWidthPct), 40, 96)
  }
}

/** Inline style for the cue box. */
export function cueBoxStyle(a: SubtitleAppearance): Record<string, string | number> {
  const plate = `rgba(0,0,0,${a.backgroundOpacity})`
  return {
    fontFamily: FONT_STACK,
    fontSize: `${a.sizePx}px`,
    fontWeight: a.weight,
    color: a.color,
    background: plate,
    padding: `${Math.round(a.sizePx * 0.28)}px ${Math.round(a.sizePx * 0.7)}px`,
    borderRadius: 10,
    textAlign: 'center',
    maxWidth: `${a.maxWidthPct}%`,
    whiteSpace: 'pre-line',
    lineHeight: 1.3,
    backdropFilter: a.backgroundOpacity > 0 ? 'blur(4px)' : 'none',
    textShadow: a.outline
      ? '0 2px 3px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.9), 1px 0 0 #000, -1px 0 0 #000, 0 1px 0 #000, 0 -1px 0 #000'
      : 'none'
  }
}

/** Vertical placement of the cue container. */
export function cueContainerClass(): string {
  return 'pointer-events-none absolute inset-x-0 z-10 flex justify-center px-8'
}

/** Height of the caption above the bottom edge. */
export function cueContainerStyle(a: SubtitleAppearance): Record<string, string> {
  return { bottom: `${a.bottomPct}%` }
}

/** Presets offered as swatches — keeps the picker readable. */
export const COLOR_SWATCHES = ['#ffffff', '#ffe27a', '#7ee0ff', '#b6ff8a', '#ffb4b4']
