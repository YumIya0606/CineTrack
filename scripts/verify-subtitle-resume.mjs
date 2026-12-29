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
const PROFILE = join(ROOT, '.verify-subsync-profile')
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

  // Reopen so the overlay loads the cached track, then let the clock run.
  await openWatch()
  let before = null
  for (let i = 0; i < 40 && (before ?? 0) < 12; i++) {
    await sleep(1000)
    before = await clockSeconds()
  }
  check('clock is running', (before ?? 0) >= 12, `clock=${before}s`)
  await shoot('sub-clock-running.png')

  // Wait for a periodic save (5 s) then close the modal.
  await sleep(6000)
  const savedPos = await js(`(async () => {
    const all = await window.api.settings.get('watch.progress.v1')
    const rows = Object.values(all || {})
    // The profile this copies can carry another title's row, so take the most
    // recently written one rather than whatever Object.values() yields first.
    if (!rows.length) return null
    return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0].elapsedSec
  })()`)
  check('elapsed seconds persisted', typeof savedPos === 'number' && savedPos >= 12, `saved=${savedPos}`)

  stopMedia()
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(1500)

  // Reopen: the clock must resume near the saved second, not at 0.
  if (!(await openWatch())) throw new Error('could not reopen the modal')
  startMedia()
  // Poll until the clock settles at the resumed anchor. It reads 0:00 for a
  // moment after the modal opens (before the resume point arrives and the
  // first media segment lands), so a single read reports a false negative.
  let after = null
  for (let i = 0; i < 25; i++) {
    await sleep(1000)
    const now = await clockSeconds()
    if (now !== null && now >= (savedPos ?? 0) - 2) {
      after = now
      break
    }
    after = now
  }
  check(
    'clock resumed after reopen',
    typeof after === 'number' && after >= (savedPos ?? 0) - 2,
    `resumed at ${after}s, saved ${savedPos}s`
  )
  await shoot('sub-clock-resumed.png')

  // Re-anchor: click the clock chip, type 05:00, Enter.
  const anchor = await js(`(async () => {
    const b = [...document.querySelectorAll('button')].find(x => /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x.textContent.trim()))
    if (!b) return 'no clock chip'
    b.click()
    await new Promise(r => setTimeout(r, 300))
    const input = document.querySelector('input[placeholder="12:34"]')
    if (!input) return 'no clock input'
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '05:00')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(r => setTimeout(r, 200))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    return 'ok'
  })()`)
  await sleep(1200)
  const anchored = await clockSeconds()
  check('clock re-anchors to a typed time', anchor === 'ok' && anchored !== null && anchored >= 299 && anchored <= 310, `${anchor} → ${anchored}s`)

  // A cue in that region must be on screen now.
  let cueAtAnchor = null
  for (let i = 0; i < 10 && !cueAtAnchor; i++) {
    await sleep(400)
    cueAtAnchor = await js(`(() => {
      const b = [...document.querySelectorAll('div')].find(d => d.style && d.style.whiteSpace === 'pre-line' && d.textContent.trim())
      return b ? b.textContent.trim().slice(0, 40) : null
    })()`)
  }
  check('a cue from the new position renders', !!cueAtAnchor, cueAtAnchor ?? 'none')
  await shoot('sub-clock-anchored.png')

  // Sync: press it with a cue on screen; the delay readout and toast must move.
  const sync = await js(`(async () => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Sync')
    if (!b) return { ok: false, why: 'no Sync button' }
    const delayBefore = [...document.querySelectorAll('button')]
      .map(x => x.textContent.trim()).find(t => /^[+-]\\d+\\.\\ds$/.test(t)) ?? null
    b.click()
    await new Promise(r => setTimeout(r, 500))
    const delayAfter = [...document.querySelectorAll('button')]
      .map(x => x.textContent.trim()).find(t => /^[+-]\\d+\\.\\ds$/.test(t)) ?? null
    const note = [...document.querySelectorAll('div')].map(d => d.textContent.trim())
      .find(t => t.startsWith('Pinned')) ?? null
    return { ok: true, delayBefore, delayAfter, note }
  })()`)
  check('Sync reports what it pinned', sync.ok && !!sync.note, sync.note ?? sync.why ?? 'no toast')
  check('delay readout moved', sync.ok && sync.delayBefore !== sync.delayAfter, `${sync.delayBefore} → ${sync.delayAfter}`)
  await shoot('sub-clock-synced.png')

  // Clicking the delay readout resets it to 0.0s.
  const reset = await js(`(async () => {
    const b = [...document.querySelectorAll('button')].find(x => /^[+-]\\d+\\.\\ds$/.test(x.textContent.trim()))
    if (!b) return null
    b.click()
    await new Promise(r => setTimeout(r, 400))
    const now = [...document.querySelectorAll('button')].map(x => x.textContent.trim())
      .find(t => /^[+-]\\d+\\.\\ds$/.test(t)) ?? null
    return now
  })()`)
  check('delay resets on click', reset === '+0.0s', reset ?? 'no delay button')

  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  app.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
