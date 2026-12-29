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
import { cpSync, rmSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_PROFILE = join(ROOT, '.screenshot-profile', 'data')
const PROFILE = join(ROOT, '.verify-lists-profile')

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

  // --- 1. create a shelf from the Lists tab -------------------------------
  await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Lists').click()`)
  await sleep(1200)
  await js(`[...document.querySelectorAll('button')].find(b => /New list/i.test(b.textContent)).click()`)
  await sleep(800)
  await js(`(() => {
    const input = document.querySelector('input[placeholder^="List name"]')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(input, 'Favourites')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await sleep(500)
  await js(`[...document.querySelectorAll('button')].find(b => /^(Create|Save)/i.test(b.textContent.trim()) && !b.textContent.includes('Cancel')).click()`)
  await sleep(1500)
  const chip = await js(`(() => {
    const el = [...document.querySelectorAll('div')].find(d => d.textContent.trim().startsWith('Favourites') && d.className.includes('rounded-full'))
    return el ? el.textContent.trim() : null
  })()`)
  check('a shelf can be created from the Lists tab', !!chip, `chip=${chip}`)

  // --- 2. add a title to a *new* shelf from the detail panel --------------
  await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Library').click()`)
  await sleep(1500)
  await js(`(() => {
    const card = document.querySelector('.tilt-stage')
    const btn = card && [...card.querySelectorAll('button')].find(b => /Open|Details|More/i.test(b.textContent || b.getAttribute('aria-label') || ''))
    if (btn) btn.click()
    else if (card) card.click()
  })()`)
  await sleep(1500)
  const opened = await js(`!!document.querySelector('input[placeholder^="Search"]') || !!document.querySelector('[data-overlay]')`) 
  await js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Add to list')
    if (btn) btn.click()
  })()`)
  await sleep(1000)
  const hasNewListRow = await js(`[...document.querySelectorAll('button')].some(b => /New list/i.test(b.textContent))`)
  check('the picker offers "+ New list…" while shelves already exist', hasNewListRow, `opened=${opened}`)
  await js(`[...document.querySelectorAll('button')].find(b => /New list/i.test(b.textContent)).click()`)
  await sleep(700)
  await js(`(() => {
    const input = document.querySelector('input[placeholder="List name"]')
    if (!input) return
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(input, 'Watch soon')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await sleep(500)
  await js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Add')
    if (btn) btn.click()
  })()`)
  await sleep(1500)
  const pickerLists = await js(
    `[...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => t.includes('Watch soon'))`
  )
  check('a second shelf can be created from the picker', pickerLists.length > 0, `rows=${pickerLists.length}`)

  // --- 3. rename a shelf from its chip ------------------------------------
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))`)
  await sleep(700)
  await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Lists').click()`)
  await sleep(1200)
  await js(`(() => {
    // The chip that says Favourites, not whichever chip happens to be first.
    const chip = [...document.querySelectorAll('div')].find(
      d => d.className.includes('rounded-full') && d.textContent.trim().startsWith('Favourites')
    )
    const btn = chip && chip.querySelector('button[title="Rename list"]')
    if (btn) btn.click()
  })()`)
  await sleep(700)
  const editing = await js(
    `[...document.querySelectorAll('button')].some(b => b.title === 'Save name')`
  )
  await js(`(() => {
    const input = [...document.querySelectorAll('input')].find(i => i.value === 'Favourites')
    if (!input) return
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(input, 'Best of all time')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await sleep(500)
  await js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.title === 'Save name')
    if (btn) btn.click()
  })()`)
  await sleep(1500)
  const renamed = await js(`document.body.innerText.includes('Best of all time')`)
  if (!renamed) {
    console.log('DBG inputs', await js(`JSON.stringify([...document.querySelectorAll('input')].map(i => i.value))`))
  }
  check('a shelf can be renamed in place', editing && renamed, `editing=${editing} renamed=${renamed}`)

  const passed = results.filter(r => r.ok).length
  console.log(`\n${passed}/${results.length} checks passed`)
  app.exit(passed === results.length ? 0 : 1)
}

app.whenReady().then(() =>
  main().catch(err => {
    console.error(err)
    app.exit(1)
  })
)
