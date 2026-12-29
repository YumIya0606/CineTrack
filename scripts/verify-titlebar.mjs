// Verifies the custom title bar that replaced the OS-drawn one.
//
//   npx electron scripts/verify-titlebar.mjs
//
// The window is frameless now (main/window.ts sets `frame: false`), so the
// strip the app draws is the only way to move, minimise, maximise or close it.
// A regression here is not cosmetic — it can leave a window with no way to
// close.
//
//   1. the strip exists, is above everything else and is a drag region
//   2. its three buttons are present and clickable (not swallowed by the drag
//      region, which is the classic frameless bug)
//   3. maximise -> window maximised; click again -> restored
//   4. minimise -> window minimised
//   5. close -> window hidden to the tray, not destroyed (the app still runs)
//   6. the app's own top bar sits below the strip, not under it

import { app, BrowserWindow } from 'electron'
import { cpSync, rmSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-titlebar-profile')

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
  win.setBounds({ x: -32000, y: -32000, width: 1500, height: 950 })
  win.showInactive()
  await sleep(4000)

  const js = code => win.webContents.executeJavaScript(code)

  // 1. the strip
  const strip = await js(`(() => {
    const el = document.querySelector('[data-titlebar]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const mid = document.elementFromPoint(r.width / 2, r.height / 2)
    return {
      top: Math.round(r.top),
      height: Math.round(r.height),
      width: Math.round(r.width),
      region: cs.webkitAppRegion || cs.getPropertyValue('-webkit-app-region'),
      z: cs.zIndex,
      hitIsStrip: mid === el || (mid ? el.contains(mid) : false)
    }
  })()`)
  check('custom title bar exists and spans the window', !!strip && strip.top === 0 && strip.width > 1000, JSON.stringify(strip))
  check(
    'it is a drag region and nothing covers it',
    strip?.region === 'drag' && strip?.hitIsStrip === true,
    `region=${strip?.region} hit=${strip?.hitIsStrip} z=${strip?.z}`
  )

  // 2. the buttons, hit-tested where they actually are
  const buttons = await js(`(() => {
    const out = {}
    for (const id of ['minimize', 'maximize', 'close']) {
      const b = document.querySelector('[data-win="' + id + '"]')
      if (!b) { out[id] = { found: false }; continue }
      const r = b.getBoundingClientRect()
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      out[id] = {
        found: true,
        w: Math.round(r.width),
        h: Math.round(r.height),
        region: getComputedStyle(b).webkitAppRegion || getComputedStyle(b).getPropertyValue('-webkit-app-region'),
        reachable: top === b || (top ? b.contains(top) : false)
      }
    }
    return out
  })()`)
  check(
    'minimise / maximise / close buttons are present and clickable',
    ['minimize', 'maximize', 'close'].every(k => buttons[k].found && buttons[k].reachable && buttons[k].region !== 'drag'),
    JSON.stringify(buttons)
  )

  // 3. maximise / restore
  await js(`document.querySelector('[data-win="maximize"]').click()`)
  await sleep(900)
  const maxed = win.isMaximized()
  const titleAfterMax = await js(`document.querySelector('[data-win="maximize"]').getAttribute('title')`)
  await js(`document.querySelector('[data-win="maximize"]').click()`)
  await sleep(900)
  const restored = !win.isMaximized()
  check('maximise button maximises, second click restores', maxed && restored, `maximised=${maxed} restored=${restored}`)
  check('the maximise button flips to Restore while maximised', /Restore/i.test(titleAfterMax || ''), `title=${titleAfterMax}`)

  // 4. minimise
  await js(`document.querySelector('[data-win="minimize"]').click()`)
  await sleep(900)
  const minimised = win.isMinimized()
  if (minimised) win.restore()
  await sleep(900)
  check('minimise button minimises the window', minimised, `isMinimized=${minimised}`)

  // 6. the app's own top bar clears the strip
  const below = await js(`(() => {
    const strip = document.querySelector('[data-titlebar]').getBoundingClientRect()
    const tabs = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Library')
    if (!tabs) return null
    const r = tabs.getBoundingClientRect()
    return { stripBottom: Math.round(strip.bottom), tabsTop: Math.round(r.top), tabsBottom: Math.round(r.bottom) }
  })()`)
  check('the view tabs sit below the strip', !!below && below.tabsTop >= below.stripBottom, JSON.stringify(below))

  // 5. close hides to the tray rather than destroying the window
  await js(`document.querySelector('[data-win="close"]').click()`)
  await sleep(1200)
  const visible = win.isVisible()
  const destroyed = win.isDestroyed()
  check('close button hides to the tray, window survives', !visible && !destroyed, `visible=${visible} destroyed=${destroyed}`)

  const passed = results.filter(r => r.ok).length
  console.log(`\n${passed}/${results.length} checks passed`)
  app.exit(passed === results.length ? 0 : 1)
}

main().catch(err => {
  console.error('harness error:', err)
  app.exit(1)
})
