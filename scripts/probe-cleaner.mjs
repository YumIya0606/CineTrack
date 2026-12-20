// Cleaner probe — proves layer 3 (embed-cleaner.ts) actually removes ads from
// a live provider, in the provider's own document, against the real markup.
//
//   npx electron scripts/probe-cleaner.mjs            # vidfast + vixsrc
//   npx electron scripts/probe-cleaner.mjs vidcore
//
// The source of truth is src/main/embed-cleaner.ts itself: its two exported
// template literals are extracted and injected, so this measures the shipped
// strings rather than a copy that can drift. One PNG per provider is written;
// nothing else touches the disk.

import { app, BrowserWindow, session } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const OUT = join(ROOT, 'screenshots', 'providers')
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true })

const SRC = readFileSync(join(ROOT, 'src', 'main', 'embed-cleaner.ts'), 'utf8')

/**
 * Pulls a template literal exported as `export const NAME = ...` out of the
 * TypeScript source and collapses its escapes the way the bundler does.
 *
 * The un-escaping is not cosmetic: the runtime's regexes are written with
 * doubled backslashes in the source so the emitted JS carries a single one.
 * Injecting raw source text instead ships `\\?` to the page, where the pattern
 * matches a literal backslash and the cleaner silently removes nothing.
 */
function exportString(name) {
  const re = new RegExp('export const ' + name + ' = `([\\s\\S]*?)`(?:\\n|$)', 'm')
  const m = SRC.match(re)
  if (!m) throw new Error('cannot extract ' + name + ' from embed-cleaner.ts')
  const backslash = String.fromCharCode(92)
  return m[1]
    .split(backslash + backslash)
    .join(backslash)
    .split(backslash + '`')
    .join('`')
}

const CLEANER_CSS = exportString('CLEANER_CSS')
const NEUTRALIZE = exportString('NEUTRALIZE')

/** A throw inside the IIFE comes back as text, instead of executeJavaScript's
 *  opaque "Script failed to execute". */
const GUARDED =
  '(() => { try { return ' +
  NEUTRALIZE +
  " } catch (e) { return 'ERR ' + ((e && e.stack) || e) } })()"

const TMDB = 693134
const TARGETS = [
  ['vidfast', `https://vidfast.vc/movie/${TMDB}`],
  ['vixsrc', `https://vixsrc.to/movie/${TMDB}`],
  ['vidcore', `https://vidcore.io/movie/${TMDB}`],
  ['vidup', `https://vidup.to/movie/${TMDB}`]
]

const sleep = ms => new Promise(r => setTimeout(r, ms))
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()

const COUNT = `(() => {
  const ads = document.querySelectorAll('[data-cinetrack-ad]').length
  const jack = document.querySelectorAll('[data-cinetrack-clickjack]').length
  const iframes = document.querySelectorAll('iframe').length
  const anchors = document.querySelectorAll('a[href]').length
  return { ads, jack, iframes, anchors }
})()`

async function run(name, url) {
  const partition = `persist:clean-${name}`
  const ses = session.fromPartition(partition)
  let blocked = 0
  try {
    const b = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch)
    b.enableBlockingInSession(ses)
    b.on('request-blocked', () => {
      blocked++
    })
  } catch {
    /* measured below regardless */
  }

  const win = new BrowserWindow({
    width: 1000,
    height: 620,
    show: false,
    backgroundColor: '#000',
    webPreferences: { partition, contextIsolation: true, sandbox: true, backgroundThrottling: false }
  })
  win.setBounds({ x: -32000, y: -32000, width: 1000, height: 620 })
  win.showInactive()
  await win.loadURL(url).catch(() => undefined)
  // Same click gate as probe-providers: ad overlays and the popunder <a> only
  // mount after the play click, so measuring before it reports a clean page
  // that was never given the chance to serve an ad.
  await sleep(8000)
  win.webContents.sendInputEvent({ type: 'mouseDown', x: 500, y: 310, button: 'left', clickCount: 1 })
  win.webContents.sendInputEvent({ type: 'mouseUp', x: 500, y: 310, button: 'left', clickCount: 1 })
  await sleep(8000)

  const before = await win.webContents.executeJavaScript(COUNT).catch(() => null)
  await win.webContents.insertCSS(CLEANER_CSS, { cssOrigin: 'user' }).catch(() => undefined)
  const installed = await win.webContents.executeJavaScript(GUARDED).catch(e => 'ERR ' + e.message)
  // The runtime sweeps at install, +2 s and +6 s; give it all of them.
  await sleep(8000)
  const after = await win.webContents.executeJavaScript(COUNT).catch(() => null)

  const png = join(OUT, `cleaner-${name}.png`)
  const img = await win.webContents.capturePage().catch(() => null)
  if (img) writeFileSync(png, img.toPNG())

  win.destroy()
  await ses.clearStorageData().catch(() => undefined)

  return { name, blocked, installed: String(installed).slice(0, 90), before, after }
}

app.whenReady().then(async () => {
  const only = process.argv.slice(2).filter(a => !a.startsWith('-'))
  const list = only.length ? TARGETS.filter(t => only.includes(t[0])) : TARGETS.slice(0, 2)
  const rows = []
  for (const [name, url] of list) {
    console.log(`[${name}] ${url}`)
    rows.push(await run(name, url))
  }

  const pad = (s, n) => String(s).padEnd(n)
  console.log(
    '\n' +
      pad('source', 10) +
      pad('blocked', 9) +
      pad('runtime', 12) +
      pad('ad nodes', 12) +
      pad('clickjacks', 13) +
      'iframes'
  )
  for (const r of rows) {
    console.log(
      pad(r.name, 10) +
        pad(r.blocked, 9) +
        pad(r.installed, 12) +
        pad(`${r.before?.ads ?? '?'}→${r.after?.ads ?? '?'}`, 12) +
        pad(`${r.before?.jack ?? '?'}→${r.after?.jack ?? '?'}`, 13) +
        `${r.before?.iframes ?? '?'}→${r.after?.iframes ?? '?'}`
    )
  }
  app.exit(0)
})
