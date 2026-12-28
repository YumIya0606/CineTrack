// Verifies the provider postMessage bridge — the thing that makes the subtitle
// position the stream's real timestamp instead of a wall clock.
//
//   npx electron scripts/verify-player-sync-bridge.mjs
//
// The embeds that report playback state postMessage to their own parent, which
// is inside the <webview> guest. Before preload/webview.ts existed, no message
// ever reached the renderer, so every source — "syncing" ones included — ran on
// the wall clock.
//
// Three paths are checked:
//   1. the webview really loads the guest preload (its IPC reaches the host)
//   2. a playback message with currentTime 321 sets the overlay clock to 5:21
//   3. the clock is then marked provider-driven (emerald), not estimated
//   4. a second message moves it again (not a one-off)
//
// Needs the screenshot profile.

import { app, BrowserWindow, webContents } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-bridge-profile')
const SHOTS = join(ROOT, 'screenshots')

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

  await js(`(async () => {
    await window.api.settings.set('subtitles.defaultOff', false)
    await window.api.settings.set('subtitles.language', 'si')
  })()`)
  win.webContents.reload()
  await sleep(8000)

  // Pick whichever card carries a tmdbId, then click Watch free.
  let opened = false
  for (let i = 0; i < 10 && !opened; i++) {
    const clicked = await js(`(() => {
      const c = document.querySelectorAll('.tilt-stage')[${i}]
      if (!c) return false
      c.click()
      return true
    })()`)
    if (!clicked) break
    await sleep(2000)
    opened = await js(`(() => {
      const b = [...document.querySelectorAll('button')].find(
        x => x.textContent.includes('Watch free') && !x.disabled
      )
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!opened) {
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
      await sleep(700)
    }
  }
  if (!opened) throw new Error('no title with an enabled Watch button')
  await sleep(3000)

  // Find the webview guest.
  const guest = webContents.getAllWebContents().find(w => w.getType() === 'webview')
  check('webview guest exists', !!guest, guest ? `id=${guest.id}` : 'none')
  if (!guest) {
    app.exit(1)
    return
  }

  // Ask the guest for the clock chip + emit a message from inside the page —
  // exactly what a provider does (window.postMessage to its own parent).
  const clockOf = () =>
    js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x.textContent.trim()))
      return b ? { text: b.textContent.trim(), cls: b.className } : null
    })()`)

  // A subtitle track must exist for the strip to show the clock at all.
  const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
  const m = /\/tv\/(\d+)\/(\d+)\/(\d+)/.exec(src) ?? /\/movie\/(\d+)/.exec(src)
  if (!m) throw new Error('no tmdb id in webview src: ' + src)
  const isSeries = src.includes('/tv/')
  const id = Number(m[1])
  const season = isSeries ? Number(m[2]) : null
  const episode = isSeries ? Number(m[3]) : null
  await js(`window.api.subtitles.importPath(
    'C:/Users/Yum!Ya/Downloads/Harry_Potter_S01E01/Harry.Potter.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.srt',
    ${id}, ${JSON.stringify(isSeries ? 'series' : 'movie')}, ${season}, ${episode}, 'si')`)
  // Reopen so the overlay loads the track and the strip appears.
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(900)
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
    if (ok) break
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
    await sleep(700)
  }
  await sleep(3000)

  const before = await clockOf()
  check('clock starts at 0:00 with no provider messages', before?.text === '0:00', before?.text ?? 'null')

  const guest2 = webContents.getAllWebContents().find(w => w.getType() === 'webview')
  await guest2
    .executeJavaScript(
      `window.postMessage({ event: 'timeupdate', currentTime: 321, duration: 3600 }, '*'); true`
    )
    .catch(err => console.log('guest exec failed:', err.message))
  await sleep(1200)

  const after = await clockOf()
  check('provider currentTime 321 → clock 5:21', after?.text === '5:21', after?.text ?? 'null')
  check(
    'clock is marked provider-driven (emerald), not estimated',
    /emerald/.test(after?.cls ?? ''),
    after?.cls?.includes('emerald') ? 'yes' : after?.cls?.slice(0, 60)
  )
  writeFileSync(join(SHOTS, 'sub-provider-sync.png'), (await win.webContents.capturePage()).toPNG())

  // And it keeps tracking, not just once.
  await guest2
    .executeJavaScript(`window.postMessage({ event: 'timeupdate', currentTime: 640, duration: 3600 }, '*'); true`)
    .catch(() => undefined)
  await sleep(1200)
  const again = await clockOf()
  check('second message moves it to 10:40', again?.text === '10:40', again?.text ?? 'null')

  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  app.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
