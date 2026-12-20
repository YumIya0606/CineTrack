// In-app verification of the watch modal's source list.
//
//   npx electron scripts/verify-watch-sources.mjs
//   npx electron scripts/verify-watch-sources.mjs vidcore
//
// scripts/probe-providers.mjs proves the providers play in a bare window. This
// proves the *app* plays them: it boots the real built main process, opens a
// title, clicks "Watch free", then walks every source button and records the
// webview URL, whether a request to that host was cancelled by the nav guard,
// and how much of the frame is lit.
//
// That distinction matters. A source can pass the probe and still be dead in
// the app, because two things only exist here: the `will-navigate` guard in
// main/window.ts (cancels any host missing from STREAM_HOSTS) and the
// `persist:player` blocker (a list set that is too broad cancels the stream).
// Both failures look like a black rectangle.
//
// Needs the screenshot profile: run `npx electron scripts/screenshot.mjs` once.

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-watch-profile')
const SHOTS = join(ROOT, 'screenshots')

app.setPath('userData', PROFILE)

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** Share of non-black pixels in the current frame. */
async function lit(win) {
  const img = await win.webContents.capturePage()
  const bmp = img.toBitmap()
  const px = bmp.length / 4
  let n = 0
  for (let i = 0; i < px; i += 7) {
    const o = i * 4
    if (bmp[o] + bmp[o + 1] + bmp[o + 2] > 24) n++
  }
  return Number(((n / (px / 7)) * 100).toFixed(1))
}

async function main() {
  if (!existsSync(SRC)) {
    console.error('Run the screenshot harness first: npx electron scripts/screenshot.mjs')
    app.exit(1)
    return
  }

  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(join(PROFILE, 'data'), { recursive: true })
  for (const f of ['cinetrack.db', 'cinetrack.db-wal', 'cinetrack.db-shm']) {
    const from = join(SRC, f)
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

  // Open a title that actually has a tmdbId. Not every seeded row does — a
  // hand-added entry has none, and its Watch button stays disabled. Walk the
  // cards until one opens with an enabled button instead of assuming the
  // first is usable.
  let clickedWatch = false
  for (let i = 0; i < 10 && !clickedWatch; i++) {
    const opened = await js(`(() => {
      const cards = document.querySelectorAll('.tilt-stage')
      const card = cards[${i}]
      if (!card) return false
      card.click()
      return true
    })()`)
    if (!opened) break
    await sleep(2200)
    clickedWatch = await js(`(() => {
      const b = [...document.querySelectorAll('button')].find(
        x => x.textContent.includes('Watch free') && !x.disabled
      )
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!clickedWatch) {
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
      await sleep(900)
    }
  }
  if (!clickedWatch) {
    console.error('no title with an enabled "Watch free" button after 10 cards')
    app.exit(1)
    return
  }
  await sleep(3000)

  const labels = await js(`(() => {
    const modal = document.querySelector('webview')?.closest('div.rounded-2xl')
    if (!modal) return []
    return [...modal.querySelectorAll('button')]
      .map(b => b.textContent.trim())
      .filter(t => t && t.length < 16)
  })()`)
  console.log('source buttons:', labels.join(' | '))

  const only = process.argv.slice(2).filter(a => !a.startsWith('-'))
  const wanted = labels.filter(l => !only.length || only.includes(l.toLowerCase()))

  const rows = []
  for (const label of wanted) {
    const switched = await js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(label)})
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!switched) {
      rows.push({ label, src: 'button not found', lit: 0 })
      continue
    }
    await sleep(9000)

    // The webview is a shadow-DOM-ish tag: read its src attribute directly.
    const src = await js(`document.querySelector('webview')?.getAttribute('src') || ''`)
    // The modal's own failure state, not a pixel guess: this string is only in
    // the DOM when the webview fired onError (main/window.ts cancelled the
    // navigation, or the host never answered).
    const failed = await js(`document.body.innerText.includes("This source didn't load")`)
    const pixels = await lit(win)
    const png = join(SHOTS, `watch-${label.toLowerCase()}.png`)
    writeFileSync(png, (await win.webContents.capturePage()).toPNG())
    rows.push({ label, src, lit: pixels, failed, png })
    console.log(
      `${label.padEnd(12)} lit ${String(pixels).padEnd(6)} ${failed ? 'FAILED ' : 'loaded '} ${src}`
    )
  }

  const bad = rows.filter(r => !r.src || r.failed || r.lit < 2)
  console.log(
    bad.length
      ? `\nFAIL — no frame from: ${bad.map(b => b.label).join(', ')}`
      : `\nPASS — all ${rows.length} sources produced a frame`
  )
  app.exit(bad.length ? 1 : 0)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
