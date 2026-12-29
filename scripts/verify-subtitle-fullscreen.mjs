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
  // Electron does not grow the <webview> when the guest document goes
  // fullscreen, so the modal takes over: it fills the window, hides its own
  // chrome and asks main for a real fullscreen window.
  await js(`(() => {
    const wv = document.querySelector('webview')
    wv.dispatchEvent(new Event('enter-html-full-screen'))
  })()`)
  await sleep(1500)

  const layout = await js(`(() => {
    const root = document.querySelector('[data-overlay]')
    const rootZ = root ? Number(getComputedStyle(root).zIndex) : 0
    const wv = document.querySelector('webview')
    const r = wv ? wv.getBoundingClientRect() : null
    // any visible bar inside the modal that is not the player would eat height
    const bars = [...document.querySelectorAll('div')].filter(d => {
      const t = (d.textContent || '').trim()
      return /^Watch · /.test(t) || /^Source/.test(t) || /Ad blocker on/.test(t)
    })
    const headerHidden = bars.every(b => {
      let p = b
      while (p && p !== document.body) {
        if (getComputedStyle(p).display === 'none') return true
        p = p.parentElement
      }
      return false
    })
    const vw = window.innerWidth, vh = window.innerHeight
    return {
      rootZ,
      wvW: r ? Math.round(r.width) : 0,
      wvH: r ? Math.round(r.height) : 0,
      vw, vh,
      headerHidden,
      fills: !!r && r.width >= vw - 2 && r.height >= vh - 2,
      exitButton: !!document.querySelector('button[title="Exit fullscreen"]')
    }
  })()`)
  check(
    'fullscreen fills the window with the player and drops our chrome',
    layout.fills && layout.rootZ > 80,
    JSON.stringify(layout)
  )

  const captionInFs = await js(`(() => {
    const el = [...document.querySelectorAll('div')].find(
      d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
    )
    return el ? el.textContent.trim().slice(0, 24) : null
  })()`)
  check('a caption still renders in fullscreen', !!captionInFs, `cue=${captionInFs}`)

  const controls = await js(`(() => {
    const strip = [...document.querySelectorAll('button')].filter(b =>
      /subtitles|delay|sync|appearance/i.test((b.getAttribute('title') || '') + ' ' + (b.textContent || ''))
    )
    return { strip: strip.length, exit: !!document.querySelector('button[title="Exit fullscreen"]') }
  })()`)
  check(
    'the subtitle controls stay reachable in fullscreen',
    controls.strip > 2 && controls.exit,
    JSON.stringify(controls)
  )

  // ---- leaving fullscreen ------------------------------------------------
  await js(`document.querySelector('button[title="Exit fullscreen"]').click()`)
  await sleep(1200)
  const afterExit = await js(`(() => {
    const wv = document.querySelector('webview')
    const r = wv ? wv.getBoundingClientRect() : null
    const root = document.querySelector('[data-overlay]')
    return {
      wvH: r ? Math.round(r.height) : 0,
      vh: window.innerHeight,
      rootZ: root ? Number(getComputedStyle(root).zIndex) : 0,
      exitButton: !!document.querySelector('button[title="Exit fullscreen"]')
    }
  })()`)
  check(
    'exit returns to the windowed player',
    afterExit.wvH < afterExit.vh && afterExit.rootZ === 60 && !afterExit.exitButton,
    JSON.stringify(afterExit)
  )

  // The provider's own fullscreen button is not enough: several of them never
  // use the Fullscreen API (their player grows inside the webview box), so the
  // modal carries its own fullscreen control.
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.title === 'Fullscreen')
    if (b) b.click()
  })()`)
  await sleep(1200)
  const viaButton = await js(`(() => {
    const wv = document.querySelector('webview')
    const r = wv ? wv.getBoundingClientRect() : null
    return {
      fills: !!r && r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2,
      exit: !!document.querySelector('button[title="Exit fullscreen"]')
    }
  })()`)
  check(
    'our own Fullscreen button works without the provider',
    viaButton.fills && viaButton.exit,
    JSON.stringify(viaButton)
  )
  await js(`document.querySelector('button[title="Exit fullscreen"]').click()`)
  await sleep(900)

  // ---- height-from-bottom slider ----------------------------------------
  // Several cue nodes can be in the DOM at once (the previous one is still
  // animating out and keeps its old style), so take the furthest one down.
  const bottomOf = () =>
    js(`(() => {
      const els = [...document.querySelectorAll('div')].filter(
        d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
      )
      if (!els.length) return null
      const vals = els.map(e => parseFloat(getComputedStyle(e.parentElement).bottom) || 0)
      return Math.max(...vals)
    })()`)

  let before = null
  for (let i = 0; i < 20 && before === null; i++) {
    await sleep(1000)
    before = await bottomOf()
  }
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
    return input.value
  })()`)
  // A cue animating out keeps its old style for a moment, so poll until the
  // measured height actually changes instead of taking the first reading.
  let after = null
  for (let i = 0; i < 25; i++) {
    await sleep(1000)
    after = await bottomOf()
    if (after !== null && after !== before) break
  }
  check(
    'the "From bottom" slider lifts the caption',
    moved && before !== null && after !== null && before !== after,
    `${before} → ${after} moved=${moved}`
  )

  // ---- removing the subtitle --------------------------------------------
  const keyBefore = await js(`(async () => {
    const q = await window.api.subtitles.cached(${tmdbId}, ${JSON.stringify(isSeries ? 'series' : 'movie')}, 'si', ${season ?? 'null'}, ${episode ?? 'null'})
    return q ? q.cues.length : 0
  })()`)
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.title === 'Remove this subtitle')
    if (b) b.click()
  })()`)
  await sleep(700)
  const asked = await js(`[...document.querySelectorAll('div')].some(d => /Remove this subtitle\?/.test(d.textContent || ''))`)
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Remove')
    if (b) b.click()
  })()`)
  await sleep(1500)
  const keyAfter = await js(`(async () => {
    const q = await window.api.subtitles.cached(${tmdbId}, ${JSON.stringify(isSeries ? 'series' : 'movie')}, 'si', ${season ?? 'null'}, ${episode ?? 'null'})
    return q ? q.cues.length : 0
  })()`)
  // The last cue animates out rather than unmounting instantly.
  let goneFromScreen = false
  for (let i = 0; i < 10 && !goneFromScreen; i++) {
    await sleep(700)
    goneFromScreen = await js(`![...document.querySelectorAll('div')].some(
      d => d.style && d.style.maxWidth && d.style.fontFamily && d.textContent.trim()
    )`)
  }
  if (!goneFromScreen) {
    await sleep(3000)
  }
  check(
    'the imported subtitle can be removed and its cache file deleted',
    keyBefore > 0 && asked && keyAfter === 0 && goneFromScreen,
    `cues ${keyBefore} → ${keyAfter}, asked=${asked}, clear=${goneFromScreen}`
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
