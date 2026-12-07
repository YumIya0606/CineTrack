// Targeted, off-screen verification for the completion / viewing controls.
//
//   CINETRACK_HEADLESS=1 npx electron scripts/verify-watch-actions.mjs
//
// It boots the real app against a throwaway copy of the screenshot profile,
// opens Breaking Bad, drives the sidebar controls with DOM clicks (no cursor),
// captures the inline date picker, and checks the SQLite result of the writes.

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

// Keep all awaiting inside a function. Electron does not emit `ready` until the
// entry module has finished evaluating, so a top-level await on whenReady()
// deadlocks the whole process.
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
  // The first paint of an off-screen window can stay detached from the
  // compositor; the screenshot harness reloads for the same reason.
  win.webContents.reload()
  await sleep(8000)

  const js = code => win.webContents.executeJavaScript(code)
  const log = (...a) => console.log(...a)

  async function revealAside() {
    await js(`(() => {
      document.querySelectorAll('aside').forEach(a => {
        a.style.transform = 'none'
        a.style.opacity = '1'
        a.style.transition = 'none'
      })
    })()`)
  }

  async function shoot(name) {
    await sleep(600)
    win.webContents.invalidate()
    await sleep(700)
    const img = await win.webContents.capturePage()
    writeFileSync(join(SHOTS, name), img.toPNG())
    log('captured', name)
  }

  async function asideClick(label) {
    const ok = await js(`(() => {
      const b = [...document.querySelectorAll('aside button')]
        .find(x => x.textContent.trim() === ${JSON.stringify(label)})
      if (!b) return false
      b.click()
      return true
    })()`)
    await sleep(700)
    await revealAside()
    return ok
  }

  async function asideInfo() {
    return js(`(() => {
      const a = document.querySelector('aside')
      return {
        count: document.querySelectorAll('aside').length,
        buttons: a ? [...a.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean).slice(0, 30) : [],
        datePrompt: a ? a.innerText.match(/When did you (?:finish|watch) it[\\s\\S]{0,220}/)?.[0] ?? null : null,
        modal: [...document.querySelectorAll('div')].some(
          d => typeof d.className === 'string' && d.className.includes('z-[75]')
        )
      }
    })()`)
  }

  // Board -> Breaking Bad detail.
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3', bubbles: true }))`)
  await sleep(1200)
  const opened = await js(`(() => {
    const all = [...document.querySelectorAll('button, [role="button"]')]
      .filter(x => (x.textContent || '').trim().startsWith('Breaking Bad'))
    all.sort((a, b) => a.textContent.length - b.textContent.length)
    if (all[0]) all[0].click()
    return !!all[0]
  })()`)
  await sleep(3000)
  await revealAside()
  log('detail open', opened, JSON.stringify(await asideInfo()))

  log('click completed', await asideClick('Completed'))
  log('after completed', JSON.stringify(await asideInfo()))
  // Bring the picker into view and make the glass panel opaque for the
  // off-screen capture (backdrop-filter does not composite off-screen).
  await js(`(() => {
    const a = document.querySelector('aside')
    if (!a) return
    a.style.background = '#12141a'
    a.style.backdropFilter = 'none'
    const hits = [...a.querySelectorAll('div')].filter(d => d.textContent.trim() === 'When did you finish it?')
    const el = hits[hits.length - 1]
    if (el) el.scrollIntoView({ block: 'center' })
  })()`)
  await sleep(500)
  await shoot('verify-01-completion-inline.png')

  // Save the default date, then verify SQLite.
  const saved = await asideClick('Save date')
  await sleep(1200)
  log('save date clicked', saved)

  const Database = (await import('better-sqlite3')).default
  const db = new Database(join(PROFILE, 'data', 'cinetrack.db'), { readonly: true })
  const row = db
    .prepare(
      `SELECT l.id, l.status, l.watched_at, l.play_count,
              (SELECT COUNT(*) FROM viewing_log v WHERE v.library_id = l.id) AS viewings
         FROM library l JOIN catalog c ON c.id = l.catalog_id
        WHERE c.title = 'Breaking Bad'`
    )
    .get()
  log('db after completion', JSON.stringify(row))
  db.close()

  // Re-open and save again: this must edit the latest completion, not clone it.
  log('reopen completed', await asideClick('Completed'))
  log('after reopen', JSON.stringify(await asideInfo()))
  log('save again', await asideClick('Save date'))
  await sleep(1000)

  const db2 = new Database(join(PROFILE, 'data', 'cinetrack.db'), { readonly: true })
  const row2 = db2
    .prepare(
      `SELECT l.status, l.watched_at, l.play_count,
              (SELECT COUNT(*) FROM viewing_log v WHERE v.library_id = l.id) AS viewings
         FROM library l JOIN catalog c ON c.id = l.catalog_id
        WHERE c.title = 'Breaking Bad'`
    )
    .get()
  log('db after repeat completion', JSON.stringify(row2))

  // Log a viewing adds one new entry.
  log('open viewing', await asideClick('Log a viewing'))
  log('after viewing open', JSON.stringify(await asideInfo()))
  log('save viewing', await asideClick('Save date'))
  await sleep(1000)

  const row3 = db2
    .prepare(
      `SELECT l.watched_at,
              (SELECT COUNT(*) FROM viewing_log v WHERE v.library_id = l.id) AS viewings
         FROM library l JOIN catalog c ON c.id = l.catalog_id
        WHERE c.title = 'Breaking Bad'`
    )
    .get()
  log('db after log viewing', JSON.stringify(row3))
  db2.close()

  log('RESULT', JSON.stringify({ first: row, repeat: row2, viewing: row3 }))

  win.destroy()
  app.exit(0)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
