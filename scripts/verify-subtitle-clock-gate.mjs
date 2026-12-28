// Verifies the subtitle clock waits for actual playback.
//
//   npx electron scripts/verify-subtitle-clock-gate.mjs
//
// The complaint: open Watch free and the captions start counting immediately,
// before the stream has loaded and before the user has pressed play — so the
// clock is ahead of the picture by however long the user hesitated.
//
// The clock is now gated on completed media requests from the player session
// (main/player-signals.ts). This drives that gate from the main process with
// the exact IPC the network watcher emits:
//
//   1. no media events -> the clock must stay at 0:00 (not counting)
//   2. media events once a second -> the clock advances
//   3. events stop -> after the silence window the clock freezes
//
// Needs the screenshot profile and the Sinhala file in Downloads.

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-gate-profile')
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
  let sending = false
  const media = setInterval(() => {
    if (!win.isDestroyed() && sending) {
      win.webContents.send('player:media-activity', { url: 'https://h/seg.ts', at: Date.now() })
    }
  }, 1000)

  await js(`(async () => {
    await window.api.settings.set('subtitles.language', 'si')
    await window.api.settings.set('subtitles.defaultOff', false)
  })()`)
  win.webContents.reload()
  await sleep(8000)

  async function openWatch() {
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

  const clockSeconds = () =>
    js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x.textContent.trim()))
      if (!b) return null
      const p = b.textContent.trim().split(':').map(Number)
      return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]
    })()`)

  if (!(await openWatch())) throw new Error('could not open the modal')
  const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
  const m = /\/tv\/(\d+)\/(\d+)\/(\d+)/.exec(src) ?? /\/movie\/(\d+)/.exec(src)
  if (!m) throw new Error('no tmdb id in src: ' + src)
  const isSeries = src.includes('/tv/')
  await js(`window.api.settings.set('watch.progress.v1', null)`)
  await js(`window.api.subtitles.importPath(${JSON.stringify(SUB_FILE)}, ${Number(m[1])}, ${JSON.stringify(
    isSeries ? 'series' : 'movie'
  )}, ${isSeries ? Number(m[2]) : null}, ${isSeries ? Number(m[3]) : null}, 'si')`)

  // Reopen with a clean resume point so the clock starts at 0 regardless.
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(800)
  if (!(await openWatch())) throw new Error('could not reopen the modal')

  // 1) No media events at all: the clock must not count.
  sending = false
  const t0 = await clockSeconds()
  await sleep(8000)
  const t1 = await clockSeconds()
  check('clock does not run before playback', t0 === 0 && t1 === 0, `t0=${t0}s t1=${t1}s after 8s idle`)
  writeFileSync(join(SHOTS, 'sub-clock-idle.png'), (await win.webContents.capturePage()).toPNG())

  // 2) Media events arrive once a second: the clock advances.
  sending = true
  await sleep(7000)
  const t2 = await clockSeconds()
  sending = false
  check('clock runs while media requests arrive', typeof t2 === 'number' && t2 >= 5, `clock=${t2}s after 7s of segments`)

  // 3) Events stop: after the 10s silence window the clock must freeze.
  await sleep(13000)
  const t3 = await clockSeconds()
  await sleep(4000)
  const t4 = await clockSeconds()
  check('clock freezes when playback stops', t3 !== null && t3 === t4, `${t3}s → ${t4}s over 4s of silence`)

  clearInterval(media)
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  app.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
