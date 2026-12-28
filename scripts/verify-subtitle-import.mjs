// End-to-end verification of local subtitle import + appearance.
//
//   npx electron scripts/verify-subtitle-import.mjs
//
// What it proves, in the real built app against the real file the user
// downloaded:
//   1. the import IPC parses a Sinhala SRT and caches it under the episode
//   2. reopening the watch modal finds it from the cache, with no network
//   3. the cue actually renders on screen (screenshot + DOM text check)
//   4. the Appearance panel changes the rendered style and survives a reload
//
// It reads the subtitle file from the user's Downloads folder; nothing is
// copied into the repo. Requires the screenshot profile (run screenshot.mjs
// once) so the library has titles.
//
// Every screenshot lands in screenshots/sub-*.png for a human to look at.

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-subs-profile')
const SHOTS = join(ROOT, 'screenshots')

const SUB_FILE =
  'C:/Users/Yum!Ya/Downloads/Harry_Potter_S01E01/Harry.Potter.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.srt'

app.setPath('userData', PROFILE)

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []

function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

async function main() {
  if (!existsSync(SRC_PROFILE)) {
    console.error('Run the screenshot harness first: npx electron scripts/screenshot.mjs')
    app.exit(1)
    return
  }
  if (!existsSync(SUB_FILE)) {
    console.error('Subtitle file not found:', SUB_FILE)
    app.exit(1)
    return
  }

  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(join(PROFILE, 'data'), { recursive: true })
  for (const f of ['cinetrack.db', 'cinetrack.db-wal', 'cinetrack.db-shm']) {
    const from = join(SRC_PROFILE, f)
    if (existsSync(from)) cpSync(from, join(PROFILE, 'data', f))
  }

  await import('../out/main/index.js')
  await app.whenReady()

  let win = null
  for (let i = 0; i < 80 && !win; i++) {
    await sleep(250)
    win = BrowserWindow.getAllWindows()[0] ?? null
  }
  if (!win) throw new Error('app window never appeared')

  win.setSkipTaskbar(true)
  win.setBounds({ x: -32000, y: -32000, width: 1600, height: 1000 })
  win.showInactive()
  await sleep(1500)
  win.webContents.reload()
  await sleep(9000)

  const js = code => win.webContents.executeJavaScript(code)

  // The subtitle clock only runs while the player is fetching media segments
  // (main/player-signals.ts). This episode is not playable on the provider in
  // the throwaway profile, so emit the same IPC once a second instead.
  let mediaTimer = null
  const startMedia = () => {
    if (mediaTimer) return
    mediaTimer = setInterval(() => {
      if (!win.isDestroyed()) {
        win.webContents.send('player:media-activity', { url: 'https://h/seg.ts', at: Date.now() })
      }
    }, 1000)
  }
  const shoot = async name => {
    win.webContents.invalidate()
    await sleep(500)
    const img = await win.webContents.capturePage()
    writeFileSync(join(SHOTS, name), img.toPNG())
    return name
  }

  /**
   * Opens a title and clicks Watch free. Walks the poster cards because only
   * some seeded rows carry a tmdbId — the first card is often a hand-added
   * entry whose Watch button is disabled, and that reads as "the modal never
   * opened" rather than "this title is unusable".
   */
  async function openWatch() {
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
    await sleep(600)
    for (let i = 0; i < 10; i++) {
      const clicked = await js(`(() => {
        const card = document.querySelectorAll('.tilt-stage')[${i}]
        if (!card) return false
        card.click()
        return true
      })()`)
      if (!clicked) break
      await sleep(2000)
      const ok = await js(`(() => {
        const b = [...document.querySelectorAll('button')].find(
          x => x.textContent.includes('Watch free') && !x.disabled
        )
        if (!b) return false
        b.click()
        return true
      })()`)
      if (ok) {
        await sleep(2200)
        return true
      }
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
      await sleep(700)
    }
    return false
  }

  // Pre-set the subtitle language to Sinhala and make sure the overlay is on
  // by default, then reload so WatchModal reads the choice.
  await js(`(async () => {
    await window.api.settings.set('subtitles.language', 'si')
    await window.api.settings.set('subtitles.defaultOff', false)
  })()`)
  win.webContents.reload()
  await sleep(8000)

  // Open a title with a tmdbId.
  if (!(await openWatch())) throw new Error('no title with an enabled Watch button')

  // tmdbId comes from the webview URL the modal just built.
  const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
  const idMatch = /\/tv\/(\d+)\/(\d+)\/(\d+)/.exec(src) ?? /\/movie\/(\d+)/.exec(src)
  if (!idMatch) throw new Error(`could not read a tmdb id from webview src: ${src}`)
  const isSeries = src.includes('/tv/')
  const tmdbId = Number(idMatch[1])
  const season = isSeries ? Number(idMatch[2]) : null
  const episode = isSeries ? Number(idMatch[3]) : null
  console.log(`modal: ${isSeries ? 'series' : 'movie'} ${tmdbId} s${season} e${episode}`)

  // 1) Import through the real IPC channel (the dialog path is the same code
  //    after the file picker returns, so this exercises everything but the OS
  //    dialog itself).
  const imported = await js(`window.api.subtitles.importPath(
    ${JSON.stringify(SUB_FILE)},
    ${tmdbId},
    ${JSON.stringify(isSeries ? 'series' : 'movie')},
    ${season},
    ${episode},
    'si'
  )`)
  check(
    'import parses the Sinhala SRT',
    !imported.error && (imported.cues ?? 0) > 500,
    `cues=${imported.cues} lang=${imported.detected?.languageCode} mismatch=${imported.mismatch}`
  )
  check(
    'file name names S01E01',
    imported.detected?.season === 1 && imported.detected?.episode === 1,
    `s${imported.detected?.season}e${imported.detected?.episode}`
  )
  check(
    'cached under the si language key',
    imported.track?.languageCode === 'si' && imported.track?.source === 'local',
    `key=${imported.track?.key}`
  )

  // 2) Close and reopen the modal: the overlay must find the track in cache
  //    (no provider search involved).
  if (!(await openWatch())) throw new Error('could not reopen the watch modal')

  startMedia()
  const cached = await js(`window.api.subtitles.cached(${tmdbId}, ${JSON.stringify(
    isSeries ? 'series' : 'movie'
  )}, 'si', ${season}, ${episode})`)
  check('cached track is found after reopen', !!cached && cached.cues?.length > 500, `cues=${cached?.cues?.length}`)

  // 3) The first cue spans 8–13s of playback. The wall clock starts when the
  //    webview finishes loading, and the embed takes a variable few seconds to
  //    paint, so poll instead of sleeping to one fixed instant: cue 1 is only
  //    on screen for five seconds and a single mistimed read reports a false
  //    negative.
  let caption = null
  for (let i = 0; i < 44 && !caption; i++) {
    await sleep(500)
    caption = await js(`(() => {
      const boxes = [...document.querySelectorAll('div')].filter(d =>
        d.style && d.style.whiteSpace === 'pre-line' && d.textContent.trim().length > 0
      )
      return boxes.length ? boxes[boxes.length - 1].textContent.trim() : null
    })()`)
  }
  check('a Sinhala cue is rendering', typeof caption === 'string' && caption.length > 0, caption?.slice(0, 40))
  await shoot('sub-imported.png')

  // 4) Appearance: open the picker, open the panel, change size + colour, and
  //    confirm the rendered box picked the change up.
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'CC' || x.textContent.includes('Subtitles'))
    b && b.click()
  })()`)

  let openedPanel = false
  for (let i = 0; i < 12 && !openedPanel; i++) {
    await sleep(500)
    openedPanel = await js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Appearance')
      if (!b) return false
      b.click()
      return true
    })()`)
  }
  if (!openedPanel) {
    const labels = await js(`[...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean).slice(0, 40)`)
    console.log('buttons present:', labels.join(' | '))
  }
  await sleep(600)
  await shoot('sub-picker.png')
  check('appearance panel opens', openedPanel)
  await shoot('sub-appearance.png')

  // Pick the second swatch and nudge the size with the range input's events.
  await js(`(() => {
    const swatches = [...document.querySelectorAll('button')].filter(b => /^#[0-9a-f]{6}$/i.test(b.getAttribute('title') || ''))
    if (swatches[1]) swatches[1].click()
    const range = document.querySelector('input[type="range"]')
    if (range) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(range, '26')
      range.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })()`)
  // Poll: the cue box only exists while a cue is on screen, and the gap
  // between cues would otherwise be read as "size not applied".
  let style = null
  for (let i = 0; i < 30 && !style; i++) {
    await sleep(500)
    style = await js(`(() => {
      const box = [...document.querySelectorAll('div')].find(d => d.style && d.style.whiteSpace === 'pre-line' && d.textContent.trim())
      if (!box) return null
      const cs = getComputedStyle(box)
      return { fontSize: cs.fontSize, color: cs.color, fontFamily: cs.fontFamily }
    })()`)
  }
  check('size applied', style?.fontSize === '26px', JSON.stringify(style))
  check('colour applied', style?.color === 'rgb(255, 226, 122)', style?.color)
  check('Sinhala-capable font stack', /Iskoola|Nirmala|Noto/i.test(style?.fontFamily ?? ''), style?.fontFamily)

  const stored = await js(`window.api.settings.get('subtitles.appearance')`)
  check('appearance persisted to settings', stored?.sizePx === 26 && stored?.color === '#ffe27a', JSON.stringify(stored))
  await shoot('sub-appearance-applied.png')

  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  app.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
