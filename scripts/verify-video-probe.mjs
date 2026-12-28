// Verifies the <video>-element probe: the guest preload reads currentTime off
// the player's own video element, so sources that never postMessage their
// position (VidLink, VidFast) still get the real stream timestamp.
//
//   npx electron scripts/verify-video-probe.mjs
//
// The provider's own player is not playable in the throwaway profile, so the
// test puts a real <video> (a public CORS-enabled MP4) into the guest document
// the way an HLS player would leave one. The preload cannot tell the
// difference — that is the point.
//
// Checks: the subtitle clock follows the video's currentTime, is marked
// provider-driven, and freezes when the video is paused.

import { app, BrowserWindow, webContents } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-video-profile')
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
  win.webContents.on('console-message', (event) => {
    const msg = String(event?.message ?? '')
    if (msg.includes('[guest-ipc]')) console.log('renderer:', msg.slice(0, 120))
  })

  await js(`(async () => {
    await window.api.settings.set('subtitles.defaultOff', false)
    await window.api.settings.set('subtitles.language', 'si')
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
    }
    return false
  }

  if (!(await openWatch())) throw new Error('could not open the modal')

  const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
  const m = /\/tv\/(\d+)\/(\d+)\/(\d+)/.exec(src) ?? /\/movie\/(\d+)/.exec(src)
  if (!m) throw new Error('no tmdb id in webview src: ' + src)
  const isSeries = src.includes('/tv/')
  await js(`window.api.subtitles.importPath(
    'C:/Users/Yum!Ya/Downloads/Harry_Potter_S01E01/Harry.Potter.S01E01.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.srt',
    ${Number(m[1])}, ${JSON.stringify(isSeries ? 'series' : 'movie')},
    ${isSeries ? Number(m[2]) : null}, ${isSeries ? Number(m[3]) : null}, 'si')`)

  // Reopen so the overlay picks the cached track; the clock chip only appears
  // once a track is loaded.
  await openWatch()
  await sleep(2500)

  const guest = webContents.getAllWebContents().find(w => w.getType() === 'webview')
  if (!guest) throw new Error('no webview guest found')
  // Diagnostic: does the preload's IPC leave the guest at all?
  let guestIpc = 0
  guest.on('ipc-message', (_e, channel) => {
    if (channel === 'player-video') guestIpc++
  })
  guest.on('console-message', (event) => {
    console.log('guest console:', String(event?.message ?? '').slice(0, 140))
  })

  const clock = () =>
    js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => /^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(x.textContent.trim()))
      if (!b) return null
      const p = b.textContent.trim().split(':').map(Number)
      return {
        seconds: p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1],
        cls: b.className
      }
    })()`)

  const injected = await guest
    .executeJavaScript(
      `(async () => {
        // A canvas MediaStream is a real playing <video> with an ever-correct
        // currentTime (duration is Infinity — like a live HLS stream). The
        // provider's CSP blocks external mp4s, and this needs no network.
        const canvas = document.createElement('canvas')
        canvas.width = 160
        canvas.height = 90
        const ctx = canvas.getContext('2d')
        let frame = 0
        const draw = setInterval(() => {
          ctx.fillStyle = frame % 2 ? '#123' : '#321'
          ctx.fillRect(0, 0, 160, 90)
          frame++
        }, 100)
        const v = document.createElement('video')
        v.id = 'ct-probe-video'
        v.muted = true
        v.srcObject = canvas.captureStream(10)
        v.style.cssText = 'position:fixed;left:0;bottom:0;width:320px;height:180px;opacity:0.01;z-index:2147483647'
        document.body.appendChild(v)
        window.__ctDraw = draw
        try { await v.play() } catch (e) { return 'play failed: ' + e.message }
        return 'ok'
      })()`
    )
    .catch(err => 'inject failed: ' + err.message)
  check('test video injected and playing', injected === 'ok', injected)
  await sleep(1500)
  console.log('guest player-video IPC count:', guestIpc)

  // Let it play a few seconds; the clock must follow the element.
  await sleep(6000)
  const vTime = await guest.executeJavaScript(
    `(() => { const v = document.getElementById('ct-probe-video'); return v ? v.currentTime : -1 })()`
  )
  const diag = await guest.executeJavaScript(
    `(() => { const v = document.getElementById('ct-probe-video'); return v ? { duration: String(v.duration), readyState: v.readyState, w: v.getBoundingClientRect().width, t: String(v.currentTime) } : null })()`
  )
  console.log('video diag:', JSON.stringify(diag))
  const c1 = await clock()
  check(
    'subtitle clock follows the video element',
    c1 !== null && Math.abs(c1.seconds - vTime) <= 2,
    `clock=${c1?.seconds}s video=${Number(vTime).toFixed(1)}s`
  )
  check('clock marked provider-driven', /emerald/.test(c1?.cls ?? ''), c1?.cls?.slice(0, 40))
  writeFileSync(join(SHOTS, 'sub-video-probe.png'), (await win.webContents.capturePage()).toPNG())

  // Pause: the clock must stop with the picture.
  await guest.executeJavaScript(
    `(() => { const v = document.getElementById('ct-probe-video'); if (v) v.pause(); return true })()`
  )
  await sleep(1500)
  const p1 = await clock()
  await sleep(3500)
  const p2 = await clock()
  check(
    'clock freezes with the paused video',
    p1 !== null && p2 !== null && p1.seconds === p2.seconds,
    `${p1?.seconds}s → ${p2?.seconds}s while paused`
  )

  // Resume: it must move again.
  await guest.executeJavaScript(
    `(() => { const v = document.getElementById('ct-probe-video'); if (v) v.play(); return true })()`
  )
  await sleep(3000)
  const p3 = await clock()
  check(
    'clock resumes with the video',
    p3 !== null && p3.seconds > p2.seconds,
    `${p2?.seconds}s → ${p3?.seconds}s`
  )

  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  app.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
