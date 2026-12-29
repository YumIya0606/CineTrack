// Verifies the shelf flows added after the audit: creating a list from the
// detail panel (once a list already exists), and renaming a list in place.
//
//   npx electron scripts/verify-lists.mjs
//
//   1. Lists tab, create a shelf called "Favourites"
//   2. open a title's detail panel and use "Add to list" -> "+ New list…"
//      (this was impossible before: the create affordance only rendered when
//      there were zero shelves)
//   3. the new shelf shows up in the picker and takes the title
//   4. back on the Lists tab, rename a shelf from its chip and confirm the new
//      name persists after a reload of the view

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-smallscreen-profile')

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
  win.setBounds({ x: -32000, y: -32000, width: 1280, height: 768 })
  win.showInactive()
  await sleep(4000)

  const js = code => win.webContents.executeJavaScript(code)
  const SHOTS = join(ROOT, 'screenshots')
  const shoot = async name => {
    win.webContents.invalidate()
    await sleep(400)
    writeFileSync(join(SHOTS, name), (await win.webContents.capturePage()).toPNG())
  }

  // --- the shell at 1280x768 ----------------------------------------------
  const shell = await js(`(() => {
    const strip = document.querySelector('[data-titlebar]').getBoundingClientRect()
    const tabs = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Library')
    const t = tabs ? tabs.getBoundingClientRect() : null
    const nav = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Home')
    const n = nav ? nav.getBoundingClientRect() : null
    return { stripH: Math.round(strip.height), tabsTop: t ? Math.round(t.top) : null, navLeft: n ? Math.round(n.left) : null, vw: window.innerWidth, vh: window.innerHeight }
  })()`)
  check(
    'the slim title bar leaves room for the view tabs',
    shell.stripH <= 30 && shell.tabsTop !== null && shell.tabsTop >= shell.stripH,
    JSON.stringify(shell)
  )

  await shoot('tv-1280x768-home.png')

  // --- the watch modal fits -----------------------------------------------
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(500)
  let opened = false
  for (let i = 0; i < 10 && !opened; i++) {
    await js(`(() => { const c = document.querySelectorAll('.tilt-stage')[${i}]; if (c) c.click() })()`)
    await sleep(2200)
    opened = await js(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('Watch free') && !x.disabled)
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!opened) {
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
      await sleep(700)
    }
  }
  if (!opened) throw new Error('could not open the watch modal')
  await sleep(2500)

  const modal = await js(`(() => {
    const root = document.querySelector('[data-overlay]')
    const card = root && root.querySelector('div.relative')
    const cr = card ? card.getBoundingClientRect() : null
    const fs = [...document.querySelectorAll('button')].find(b => b.title === 'Fullscreen')
    const fr = fs ? fs.getBoundingClientRect() : null
    const hit = fr ? document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2) : null
    const strip = document.querySelector('[data-titlebar]').getBoundingClientRect()
    const sourceRow = [...document.querySelectorAll('div')].find(d => /^Source/.test((d.textContent || '').trim()))
    const sr = sourceRow ? sourceRow.getBoundingClientRect() : null
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      cardTop: cr ? Math.round(cr.top) : null,
      cardBottom: cr ? Math.round(cr.bottom) : null,
      cardH: cr ? Math.round(cr.height) : null,
      fits: !!cr && cr.top >= 0 && cr.bottom <= window.innerHeight + 1,
      fsVisible: !!fr && fr.top >= 0 && fr.bottom <= window.innerHeight,
      fsClickable: !!hit && (hit === fs || fs.contains(hit)),
      sourceVisible: !!sr && sr.top >= 0 && sr.bottom <= window.innerHeight,
      stripBottom: Math.round(strip.bottom)
    }
  })()`)
  check('the watch modal fits inside 1280x768', modal.fits, JSON.stringify(modal))
  check(
    'the Fullscreen button and the source row are on screen and clickable',
    modal.fsVisible && modal.fsClickable && modal.sourceVisible,
    JSON.stringify(modal)
  )

  await shoot('tv-1280x768-player.png')

  // --- fullscreen still fills the screen from here -------------------------
  await js(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.title === 'Fullscreen')
    if (b) b.click()
  })()`)
  await sleep(1200)
  const fsState = await js(`(() => {
    const wv = document.querySelector('webview')
    const r = wv ? wv.getBoundingClientRect() : null
    return { w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0, vw: window.innerWidth, vh: window.innerHeight }
  })()`)
  check(
    'fullscreen fills the 1280x768 viewport',
    fsState.w >= fsState.vw - 2 && fsState.h >= fsState.vh - 2,
    JSON.stringify(fsState)
  )
  await js(`(() => {
    const b = document.querySelector('button[title="Exit fullscreen"]')
    if (b) b.click()
  })()`)
  await sleep(800)
  await shoot('tv-1280x768-after-fs.png')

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
