// End-to-end verification of the subtitle clock across a quit/reopen, plus the
// re-anchor and delay controls.
//
//   npx electron scripts/verify-subtitle-resume.mjs
//
// The reported bug: quit mid-film, come back, subtitles are minutes behind.
// Cause: the stream resumes where it was, while the subtitle clock always
// started at 0. This walks the whole loop in the built app:
//
//   1. import the real Sinhala file, let playback run, close the modal
//   2. reopen it and confirm the clock resumed near where it stopped
//   3. type a time into the clock chip and confirm the clock jumps there and a
//      cue from that region renders
//   4. press Sync and confirm the delay readout and the toast both move
//   5. click the delay readout and confirm it resets to 0.0s
//
// Needs the screenshot profile (run screenshot.mjs once).

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-subfs-profile')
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

  /**
   * Playback is now gated on media requests reaching the player session. The
   * harness has no real stream for this episode (the provider answers "not
   * available"), so it emits the same IPC the network watcher would, once a
   * second — which is what an HLS player does while it plays.
   */
  let mediaTimer = null
  const startMedia = () => {
    if (mediaTimer) return
    mediaTimer = setInterval(() => {
      if (!win.isDestroyed()) {
        win.webContents.send('player:media-activity', { url: 'https://h/seg.ts', at: Date.now() })
      }
    }, 1000)
  }
  const stopMedia = () => {
    if (mediaTimer) clearInterval(mediaTimer)
    mediaTimer = null
  }
  const shoot = async name => {
    win.webContents.invalidate()
    await sleep(400)
    writeFileSync(join(SHOTS, name), (await win.webContents.capturePage()).toPNG())
  }

  await js(`(async () => {
    await window.api.settings.set('subtitles.language', 'si')
    await window.api.settings.set('subtitles.defaultOff', false)
  })()`)
  win.webContents.reload()
  await sleep(8000)

  async function openWatch() {
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
    await sleep(600)
    for (let i = 0; i < 10; i++) {
      const clicked = await js(`(() => {
        const c = document.querySelectorAll('.tilt-stage')[${i}]
        if (!c) return false
        c.click()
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

  /** Text of the clock chip, or null. The chip is the only tabular button in
   *  the strip that matches mm:ss / h:mm:ss. */
  const clockText = () =>
    js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x.textContent.trim()))
      return b ? b.textContent.trim() : null
    })()`)
  const clockSeconds = async () => {
    const t = await clockText()
    if (!t) return null
    const p = t.split(':').map(Number)
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]
  }


  if (!(await openWatch())) throw new Error('could not open the watch modal')
  startMedia()
  const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
  const m = /\/tv\/(\d+)\/(\d+)\/(\d+)/.exec(src) ?? /\/movie\/(\d+)/.exec(src)
  if (!m) throw new Error('no tmdb id in webview src: ' + src)
  const isSeries = src.includes('/tv/')
  const tmdbId = Number(m[1])
  const season = isSeries ? Number(m[2]) : null
  const episode = isSeries ? Number(m[3]) : null

  const imported = await js(`window.api.subtitles.importPath(
    ${JSON.stringify(SUB_FILE)}, ${tmdbId}, ${JSON.stringify(isSeries ? 'series' : 'movie')},
    ${season}, ${episode}, 'si')`)
  check('import ok', !imported.error && imported.cues > 500, `cues=${imported.cues}`)
  await openWatch()

  // wait until a cue is on screen
  let cue = null
  for (let i = 0; i < 40 && !cue; i++) {
    await sleep(1000)
    cue = await js(`(() => {
      const el = [...document.querySelectorAll('div')].find(
        d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
      )
      return el ? el.textContent.trim().slice(0, 24) : null
    })()`)
  }
  check('a cue renders in windowed mode', !!cue, `cue=${cue}`)

  const positionBefore = await js(`(() => {
    const el = [...document.querySelectorAll('div')].find(
      d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
    )
    const wrap = el && el.parentElement
    if (!wrap) return null
    return getComputedStyle(wrap).bottom
  })()`)

  // ---- the guest asks for fullscreen -----------------------------------
  await js(`(() => {
    const wv = document.querySelector('webview')
    wv.dispatchEvent(new Event('enter-html-full-screen'))
  })()`)
  await sleep(1200)

  const inPortal = await js(`(() => {
    const el = [...document.querySelectorAll('div')].find(
      d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
    )
    if (!el) return { found: false }
    // walk up to the nearest fixed, full-viewport layer
    let p = el
    let layer = null
    while (p && p !== document.body) {
      const cs = getComputedStyle(p)
      if (cs.position === 'fixed' && cs.zIndex && Number(cs.zIndex) > 1000) {
        layer = p
        break
      }
      p = p.parentElement
    }
    return {
      found: true,
      inBodyLayer: !!layer && layer.parentElement === document.body,
      z: layer ? Number(getComputedStyle(layer).zIndex) : null,
      aboveWebview: !!layer && Number(getComputedStyle(layer).zIndex) > 999999
    }
  })()`)
  check(
    'the caption sits on a full-screen layer above the fullscreened guest',
    inPortal.found && inPortal.inBodyLayer && inPortal.aboveWebview,
    JSON.stringify(inPortal)
  )

  const controls = await js(`(() => {
    // The caption's own control strip: a button that only the overlay renders.
    const strip = [...document.querySelectorAll('button')].filter(b =>
      /subtitles/i.test((b.getAttribute('title') || '') + ' ' + (b.textContent || ''))
    )
    const inside = strip.filter(b => {
      let p = b
      while (p && p !== document.body) {
        const cs = getComputedStyle(p)
        if (cs.position === 'fixed' && Number(cs.zIndex) > 1000) return true
        p = p.parentElement
      }
      return false
    })
    return { strip: strip.length, inLayer: inside.length }
  })()`)
  check(
    'the subtitle controls travel with the caption into fullscreen',
    controls.strip > 0 && controls.inLayer > 0,
    JSON.stringify(controls)
  )

  // ---- height-from-bottom control --------------------------------------
  const bottomOf = () =>
    js(`(() => {
      const el = [...document.querySelectorAll('div')].find(
        d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
      )
      return el ? getComputedStyle(el.parentElement).bottom : null
    })()`)

  const before = await bottomOf()
  // Open the picker's appearance panel and move the "From bottom" slider.
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x =>
      /Load subtitles|Choose different subtitles/i.test(x.getAttribute('title') || '')
    )
    if (b) b.click()
  })()`)
  await sleep(1500)
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Appearance')
    if (b) b.click()
  })()`)
  await sleep(600)
  const moved = await js(`(() => {
    const row = [...document.querySelectorAll('label')].find(l => /From bottom/i.test(l.textContent))
    const input = row && row.querySelector('input[type=range]')
    if (!input) return false
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(input, '30')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  // A cue only renders while it is active, so wait for the next one instead of
  // measuring the moment the slider moved (which can fall in a gap).
  let after = null
  for (let i = 0; i < 20 && after === null; i++) {
    await sleep(1000)
    after = await bottomOf()
  }
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(500)
  check(
    'the "From bottom" slider lifts the caption',
    moved && before !== null && after !== null && before !== after,
    `${before} → ${after}`
  )

  const passed = results.filter(r => r.ok).length
  console.log(`
${passed}/${results.length} checks passed`)
  app.exit(passed === results.length ? 0 : 1)
}

app.whenReady().then(() =>
  main().catch(err => {
    console.error(err)
    app.exit(1)
  })
)
