import { describe, it, expect } from 'vitest'
import {
  decodeSubtitleBuffer,
  detectEpisodeFromFileName,
  detectLanguageFromFileName
} from './naming'
import { parseSubtitles, isAss } from './parse'

describe('detectEpisodeFromFileName', () => {
  it('reads the real file the user downloaded', () => {
    expect(
      detectEpisodeFromFileName('Harry.Potter.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.srt')
    ).toEqual({ season: 1, episode: 1 })
  })

  it('handles S01E01 with no separators, and 1x01 form', () => {
    expect(detectEpisodeFromFileName('Show.S02E10.en.srt')).toEqual({ season: 2, episode: 10 })
    expect(detectEpisodeFromFileName('Show.1x02.WEB-DL.srt')).toEqual({ season: 1, episode: 2 })
  })

  it('does not read resolution or codec tokens as an episode', () => {
    expect(detectEpisodeFromFileName('Movie.2160p.x265.HEVC.srt')).toBeNull()
    expect(detectEpisodeFromFileName('Movie.2019.1080p.srt')).toBeNull()
    expect(detectEpisodeFromFileName('Unknown.srt')).toBeNull()
  })
})

describe('detectLanguageFromFileName', () => {
  it('recognises the Sinhala sites and the word sinhala', () => {
    expect(detectLanguageFromFileName('Harry.Potter.S01E01.Sinhala.Subtitles.srt')).toBe('si')
    expect(detectLanguageFromFileName('S01E01.baiscope.lk.srt')).toBe('si')
    expect(detectLanguageFromFileName('sinhalasub-2026-1080p.srt')).toBe('si')
    expect(detectLanguageFromFileName('Movie (2024) [sin].srt')).toBe('si')
  })

  it('does not mistake an English release with "si" inside a word', () => {
    expect(detectLanguageFromFileName('Movie.S01E01.1080p.single.srt')).toBeNull()
    expect(detectLanguageFromFileName('Movie.S01E01.1080p.WEB-DL.srt')).toBeNull()
  })

  it('reads other common language tags', () => {
    expect(detectLanguageFromFileName('Movie.English.srt')).toBe('en')
    expect(detectLanguageFromFileName('Movie.Tamil.srt')).toBe('ta')
    expect(detectLanguageFromFileName('Movie.eng.srt')).toBe('en')
  })
})

describe('decodeSubtitleBuffer', () => {
  it('strips a UTF-8 BOM and keeps Sinhala intact', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nආයුබෝවන්\n'
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(srt, 'utf8')])
    const out = decodeSubtitleBuffer(buf)
    expect(out.startsWith('1\n')).toBe(true)
    expect(out).toContain('ආයුබෝවන්')
  })

  it('decodes UTF-16LE with BOM (what Windows Notepad saves)', () => {
    const text = '1\r\n00:00:01,000 --> 00:00:02,000\r\nhello\r\n'
    const body = Buffer.from(text, 'utf16le')
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), body])
    expect(decodeSubtitleBuffer(buf)).toContain('hello')
  })

  it('falls back to latin1 rather than returning a page of U+FFFD', () => {
    // 0xE9 is é in latin1 and invalid alone in UTF-8; repeated to trip the
    // mojibake threshold.
    const buf = Buffer.alloc(400, 0xe9)
    const out = decodeSubtitleBuffer(buf)
    expect(out.includes('\uFFFD')).toBe(false)
  })
})

describe('ASS / SSA parsing', () => {
  const ass = [
    '[Script Info]',
    'Title: Sinhala sub',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:08.00,0:00:13.00,Default,,0,0,0,,{\\fs19}{\\pos(195,170)}<b>www.baiscope.lk</b>',
    'Dialogue: 0,0:00:17.97,0:00:20.06,Default,,0,0,0,,හරි, එහෙනම් පටන් ගමු.\\Nකවුද මුලින්ම?',
    'Comment: 0,0:00:21.00,0:00:22.00,Default,,0,0,0,,not shown'
  ].join('\n')

  it('is detected as ASS', () => {
    expect(isAss(ass)).toBe(true)
    expect(isAss('1\n00:00:01,000 --> 00:00:02,000\nhi\n')).toBe(false)
  })

  it('parses dialogue lines with centisecond timing and strips overrides', () => {
    const cues = parseSubtitles(ass)
    expect(cues).toHaveLength(2)
    expect(cues[0]!.start).toBeCloseTo(8, 3)
    expect(cues[0]!.end).toBeCloseTo(13, 3)
    expect(cues[0]!.text).toBe('www.baiscope.lk')
    expect(cues[1]!.text).toBe('හරි, එහෙනම් පටන් ගමු.\nකවුද මුලින්ම?')
  })

  it('keeps commas inside the dialogue text', () => {
    const one = ass.split('\n')[6]!
    // The text field itself contains a comma (after "හරි"); splitting on all
    // commas would truncate the line.
    expect(one).toContain('හරි, එහෙනම්')
    const cues = parseSubtitles(one)
    expect(cues[0]!.text).toContain('හරි, එහෙනම් පටන් ගමු.')
  })

  it('ignores Comment: lines', () => {
    expect(parseSubtitles(ass).some(c => c.text.includes('not shown'))).toBe(false)
  })
})
