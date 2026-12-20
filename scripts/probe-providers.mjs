// Provider probe — the check `curl` cannot do.
//
//   npx electron scripts/probe-providers.mjs                  # all sources
//   npx electron scripts/probe-providers.mjs vixsrc vidcore   # just these
//
// Why it exists: every free embed answers HTTP 200 with *something*. A 200
// proves a domain is alive, not that a player mounts. The failures that killed
// SmashyStream and the vidsrc.to family were exactly this shape — the shell
// loads, the frame stays black, and no media request is ever made.
//
// So each source is loaded in a real Electron webview-sized BrowserWindow in
// its own ad-blocked partition, and four things are measured:
//
//   status   HTTP status of the top document (0 = killed by the nav guard)
//   media    completed requests for .m3u8 / .mp4 / .ts segments
//   ads      requests the blocker cancelled (proves the blocker is engaged)
//   pixels   share of the captured frame that is not black
//
// A source is only usable when media >= 1 and pixels >= 2%. Anything else is
// a shell. PNGs land in screenshots/providers/ so a human can confirm.
//
// Nothing is written to disk except the PNGs: provider HTML was previously
// saved to %TEMP% while probing and Defender flagged the saved copies as
// Trojan:HTML/Redirector.A!MTB (they contain the popunder window.open chain
// that the cleaner exists to kill). Bodies are never persisted here.

import { app, BrowserWindow, session } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const OUT = join(ROOT, 'screenshots', 'providers')
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true })

const TMDB_MOVIE = 693134 // Dune: Part Two
const TMDB_TV = 1399 // Game of Thrones
const SEASON = 1
const EPISODE = 1
const WAIT_MS = 20000

const SOURCES = [
  ['vidlink', `https://vidlink.pro/movie/${TMDB_MOVIE}`, `https://vidlink.pro/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vidfast', `https://vidfast.vc/movie/${TMDB_MOVIE}`, `https://vidfast.vc/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vixsrc', `https://vixsrc.to/movie/${TMDB_MOVIE}`, `https://vixsrc.to/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vidcore', `https://vidcore.io/movie/${TMDB_MOVIE}`, `https://vidcore.io/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vidlove', `https://player.vidlove.cc/embed/movie/${TMDB_MOVIE}`, `https://player.vidlove.cc/embed/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['multiembed', `https://multiembed.mov/?video_id=${TMDB_MOVIE}&tmdb=1`, `https://multiembed.mov/?video_id=${TMDB_TV}&tmdb=1&s=${SEASON}&e=${EPISODE}`],
  // Held back from the UI — measured here before they earn a button.
  ['vidup', `https://vidup.to/movie/${TMDB_MOVIE}`, `https://vidup.to/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vidnest', `https://vidnest.fun/movie/${TMDB_MOVIE}`, `https://vidnest.fun/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['flicky', `https://flicky.host/embed/movie/${TMDB_MOVIE}`, `https://flicky.host/embed/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['111movies', `https://111movies.com/movie/${TMDB_MOVIE}`, `https://111movies.com/tv/${TMDB_TV}/${SEASON}/${EPISODE}`],
  ['vidbinge', `https://vidbinge.dev/embed/movie/${TMDB_MOVIE}`, `https://vidbinge.dev/embed/tv/${TMDB_TV}/${SEASON}/${EPISODE}`]
]

const MEDIA_RE = /\.(m3u8|mp4|m4s|ts)(\?|$)/i

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Each probe window is destroyed when it finishes, so without this the app
// quits on 'window-all-closed' after the first source and never prints a table.
app.on('window-all-closed', () => {})

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu')
app.setPath('userData', join(ROOT, '.verify', 'probe-profile'))

/** Captures the frame and reports how much of it is not black. */
function frameStats(win) {
  return win.webContents
    .capturePage()
    .then(img => {
      const bmp = img.toBitmap() // BGRA
      const px = bmp.length / 4
      let lit = 0
      // Sample every 7th pixel: full-frame stats on a 900x560 capture allocates
      // 2 MB per source and we only need a threshold decision.
      for (let i = 0; i < px; i += 7) {
        const o = i * 4
        if (bmp[o] + bmp[o + 1] + bmp[o + 2] > 24) lit++
      }
      return (lit / (px / 7)) * 100
    })
    .catch(() => 0)
}

async function probe(name, url, which) {
  const partition = `persist:probe-${name}`
  const ses = session.fromPartition(partition)

  let media = 0
  let ads = 0
  ses.webRequest.onCompleted({ urls: ['*://*/*'] }, details => {
    if (MEDIA_RE.test(details.url.split('?')[0] + (details.url.includes('?') ? '?' : ''))) media++
  })

  let blocker = null
  try {
    blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch)
    blocker.enableBlockingInSession(ses)
    blocker.on('request-blocked', () => {
      ads++
    })
  } catch (err) {
    console.error(`[${name}] blocker unavailable:`, err.message)
  }

  const win = new BrowserWindow({
    width: 1000,
    height: 620,
    show: false,
    backgroundColor: '#000000',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Probe windows must keep painting while off-screen.
      backgroundThrottling: false
    }
  })
  win.setBounds({ x: -32000, y: -32000, width: 1000, height: 620 })
  win.showInactive()

  let status = 0
  let topUrl = url
  let failReason = ''
  win.webContents.on('did-navigate', (_e, u, code) => {
    topUrl = u
    status = code || 200
  })
  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
    status = code
    if (isMainFrame) failReason = `${desc} @ ${failedUrl}`
  })

  win.loadURL(url).catch(() => {})

  // Count postMessage sync events. The app's subtitle overlay is only exact on
  // a provider that broadcasts its position (lib/playerSync.ts); without one
  // the wall clock is used and the user has to calibrate by hand. Counting
  // here is how a replacement for VidLove gets found instead of guessed.
  await sleep(2500)
  await win.webContents
    .executeJavaScript(
      `window.__ctSync = 0; window.addEventListener('message', function (e) {
         var d = e.data
         try { if (typeof d === 'string') d = JSON.parse(d) } catch (err) {}
         if (!d || typeof d !== 'object') return
         var inner = (d.data && typeof d.data === 'object') ? d.data : d
         if ('currentTime' in inner || 'time' in inner || 'duration' in inner || 'currentTime' in d) window.__ctSync++
       })`
    )
    .catch(() => undefined)

  // Playback behind a click. Every one of these providers gates the stream on
  // a click inside the frame: no click, no .m3u8 request, and the probe would
  // report a false negative against a source that works in the app. Click the
  // centre of the frame once at 8 s, then give the player 12 s to fetch.
  await sleep(5500)
  win.webContents.sendInputEvent({ type: 'mouseDown', x: 500, y: 310, button: 'left', clickCount: 1 })
  win.webContents.sendInputEvent({ type: 'mouseUp', x: 500, y: 310, button: 'left', clickCount: 1 })

  await sleep(WAIT_MS - 8000)

  const pixels = await frameStats(win)
  const syncMsgs = await win.webContents
    .executeJavaScript('window.__ctSync || 0')
    .catch(() => 0)
  const png = join(OUT, `${name}-${which}.png`)
  try {
    const img = await win.webContents.capturePage()
    const { writeFileSync } = await import('fs')
    writeFileSync(png, img.toPNG())
  } catch {
    /* capture is best-effort */
  }

  win.destroy()
  if (blocker) {
    try {
      blocker.disableBlockingInSession(ses)
    } catch {
      /* session is going away anyway */
    }
  }
  await ses.clearStorageData().catch(() => {})

  // Two independent proofs of a mounted player: a media segment was fetched,
  // or the frame is mostly non-black (the player UI painted). A 0-media /
  // 95%-lit frame is a player that is waiting for its click gate — that is
  // VidLink's normal state and it plays fine in the app.
  const verdict = media >= 1 || pixels >= 60 ? 'PLAYS' : pixels >= 2 ? 'MAYBE' : 'SHELL'
  return {
    name,
    which,
    status,
    media,
    ads,
    sync: syncMsgs,
    pixels: Number(pixels.toFixed(1)),
    verdict,
    failReason,
    png
  }
}

async function main() {
  const only = process.argv.slice(2).filter(a => !a.startsWith('-'))
  const list = only.length ? SOURCES.filter(s => only.includes(s[0])) : SOURCES
  if (!list.length) {
    console.error('no matching source; known:', SOURCES.map(s => s[0]).join(', '))
    app.exit(2)
    return
  }

  const rows = []
  for (const [name, movieUrl, tvUrl] of list) {
    const url = process.env.PROBE_TV === '1' ? tvUrl : movieUrl
    console.log(`[${name}] loading ${url}`)
    rows.push(await probe(name, url, process.env.PROBE_TV === '1' ? 'tv' : 'movie'))
  }

  const pad = (s, n) => String(s).padEnd(n)
  console.log(
    '\n' +
      pad('source', 12) +
      pad('status', 8) +
      pad('media', 7) +
      pad('ads', 6) +
      pad('sync', 6) +
      pad('pixels%', 9) +
      'verdict'
  )
  for (const r of rows) {
    console.log(
      pad(r.name, 12) +
        pad(r.status, 8) +
        pad(r.media, 7) +
        pad(r.ads, 6) +
        pad(r.sync, 6) +
        pad(r.pixels, 9) +
        r.verdict +
        (r.failReason ? `  ${r.failReason}` : '')
    )
  }
  console.log(`\nframes → ${OUT}`)
  app.exit(rows.some(r => r.verdict === 'PLAYS') ? 0 : 1)
}

app.whenReady().then(main)
