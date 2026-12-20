// Ad-surface audit — what ad markup these providers actually put in the DOM.
//
//   npx electron scripts/audit-ads.mjs vidfast
//
// probe-cleaner reports how many nodes the cleaner tagged, which is 0 if the
// provider serves its ads as popunders with no in-page node. That is a fact
// about the provider, not about the cleaner, and the difference matters: this
// script lists the elements that *could* be an overlay (fixed/absolute, above
// z-index 100, no <video> inside) with their tag, class, id and href, capped
// at 25 per page. Read the output to decide whether a selector is missing.
//
// Printed, never written: saving provider HTML to disk is what made Defender
// quarantine %TEMP% as Trojan:HTML/Redirector.A!MTB during the first probe.

import { app, BrowserWindow, session } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const TMDB = 693134

const TARGETS = {
  vidlink: `https://vidlink.pro/movie/${TMDB}`,
  vidfast: `https://vidfast.vc/movie/${TMDB}`,
  vixsrc: `https://vixsrc.to/movie/${TMDB}`,
  vidcore: `https://vidcore.io/movie/${TMDB}`,
  vidup: `https://vidup.to/movie/${TMDB}`,
  multiembed: `https://multiembed.mov/?video_id=${TMDB}&tmdb=1`,
  vidnest: `https://vidnest.fun/movie/${TMDB}`,
  flicky: `https://flicky.host/embed/movie/${TMDB}`
}

const LIST = `(() => {
  const out = []
  const all = document.querySelectorAll('a[href], iframe, div, ins, section')
  for (const el of all) {
    if (el.querySelector('video')) continue
    const st = getComputedStyle(el)
    const z = parseInt(st.zIndex, 10) || 0
    const floating = st.position === 'fixed' || st.position === 'absolute'
    if (!floating) continue
    if (z < 100 && el.tagName !== 'IFRAME') continue
    const r = el.getBoundingClientRect()
    if (r.width < 80 || r.height < 30) continue
    const href = el.getAttribute('href') || el.getAttribute('src') || ''
    out.push({
      tag: el.tagName.toLowerCase(),
      cls: String(el.className || '').slice(0, 60),
      id: String(el.id || '').slice(0, 40),
      z,
      pos: st.position,
      w: Math.round(r.width),
      h: Math.round(r.height),
      href: href.slice(0, 110),
      text: (el.innerText || '').replace(/\\s+/g, ' ').slice(0, 50)
    })
    if (out.length >= 25) break
  }
  return out
})()`

const sleep = ms => new Promise(r => setTimeout(r, ms))
app.on('window-all-closed', () => {})

app.whenReady().then(async () => {
  const name = process.argv[2]
  const url = TARGETS[name]
  if (!url) {
    console.error('unknown source; known:', Object.keys(TARGETS).join(', '))
    app.exit(2)
    return
  }

  const ses = session.fromPartition('persist:audit-' + name)
  try {
    const b = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch)
    b.enableBlockingInSession(ses)
  } catch {
    /* audit still runs */
  }

  const win = new BrowserWindow({
    width: 1000,
    height: 620,
    show: false,
    backgroundColor: '#000',
    webPreferences: { partition: 'persist:audit-' + name, sandbox: true, backgroundThrottling: false }
  })
  win.setBounds({ x: -32000, y: -32000, width: 1000, height: 620 })
  win.showInactive()
  await win.loadURL(url).catch(() => undefined)
  await sleep(8000)
  console.log('--- before click ---')
  console.table(await win.webContents.executeJavaScript(LIST).catch(() => []))

  win.webContents.sendInputEvent({ type: 'mouseDown', x: 500, y: 310, button: 'left', clickCount: 1 })
  win.webContents.sendInputEvent({ type: 'mouseUp', x: 500, y: 310, button: 'left', clickCount: 1 })
  await sleep(9000)

  console.log('--- after click ---')
  console.table(await win.webContents.executeJavaScript(LIST).catch(() => []))

  win.destroy()
  await ses.clearStorageData().catch(() => undefined)
  app.exit(0)
})
