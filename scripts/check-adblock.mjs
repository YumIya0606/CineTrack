// Ad-blocker check — proves the extended list set loads real filters and that
// blocking is both active and not overreaching.
//
//   npx electron scripts/check-adblock.mjs
//
// Why this exists: `blocker.lists.size` is 0 on a freshly fetched engine (the
// map only holds per-list checksums after a cache round-trip), so a log line
// reading "0 lists" proves nothing either way. Three numbers are measured:
//
//   1. getFilters() counts for the extended set and for the prebuilt bundle
//   2. requests cancelled while a real provider page loads (must be > 0)
//   3. media requests that still complete on that same page (must be > 0)
//
// (2) and (3) together are the point: an over-broad ruleset kills the stream as
// well as the ads, and that failure looks identical to a dead provider.
//
// Note on method: top-level navigations to ad hosts are NOT blocked and must
// not be — the lists mostly carry $subdocument/$third-party rules, so
// dollarsrasping.click loads fine when typed into the address bar while being
// cancelled when an embed tries to frame it. Any test that navigates straight
// to an ad host measures nothing.

import { app, session, BrowserWindow } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'

const EASYLIST = [
  'https://easylist.to/easylist/easylist.txt',
  'https://easylist.to/easylist/easyprivacy.txt'
]
const UBOLISTS = [
  'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt',
  'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/badware.txt',
  'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/privacy.txt'
]
const ADGUARD = ['https://filters.adtidy.org/extension/ublock/filters/2.txt']

// Variants, so the one breaking playback can be identified instead of guessed
// at: the first full run killed the stream on VidFast (0 media) while the
// prebuilt bundle played it (5 media).
const VARIANTS = {
  ubo: [...EASYLIST, ...UBOLISTS],
  adguard: [...EASYLIST, ...ADGUARD],
  all: [...EASYLIST, ...UBOLISTS, ...ADGUARD]
}
const VARIANT = VARIANTS[process.env.ADBLOCK_LISTS] ? process.env.ADBLOCK_LISTS : 'all'
const FILTER_LISTS = VARIANTS[VARIANT]

const PROVIDER = 'https://vidfast.vc/movie/693134'
const MEDIA_RE = /\.(m3u8|mp4|m4s|ts)(\?|$)/i

const sleep = ms => new Promise(r => setTimeout(r, ms))
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()

async function counts(label, build) {
  try {
    const blocker = await build()
    const f = blocker.getFilters()
    // getFilters() returns the arrays themselves; logging them raw produced a
    // 12 MB log and hung the harness.
    return {
      label,
      network: f.networkFilters.length,
      cosmetic: f.cosmeticFilters.length
    }
  } catch (err) {
    return { label, error: String((err && err.message) || err) }
  }
}

/** Loads the provider with the blocker on and counts both sides. */
async function measure(blocker, partition) {
  const ses = session.fromPartition(partition)
  blocker.enableBlockingInSession(ses)

  let blocked = 0
  let media = 0
  blocker.on('request-blocked', () => {
    blocked++
  })
  ses.webRequest.onCompleted({ urls: ['*://*/*'] }, details => {
    if (MEDIA_RE.test(details.url)) media++
  })

  const win = new BrowserWindow({
    width: 1000,
    height: 620,
    show: false,
    backgroundColor: '#000',
    webPreferences: { partition, sandbox: true, backgroundThrottling: false }
  })
  win.setBounds({ x: -32000, y: -32000, width: 1000, height: 620 })
  win.showInactive()
  await win.loadURL(PROVIDER).catch(() => undefined)

  // Same click gate the other probes use: the ad calls and the stream request
  // both only happen after a click into the player.
  await sleep(8000)
  win.webContents.sendInputEvent({ type: 'mouseDown', x: 500, y: 310, button: 'left', clickCount: 1 })
  win.webContents.sendInputEvent({ type: 'mouseUp', x: 500, y: 310, button: 'left', clickCount: 1 })
  await sleep(12000)

  win.destroy()
  await ses.clearStorageData().catch(() => undefined)
  return { blocked, media }
}

app.whenReady().then(async () => {
  // One engine per process. Enabling two blockers in the same app process
  // throws "Attempted to register a second handler for
  // '@ghostery/adblocker/inject-cosmetic-filters'" — the cosmetic IPC handler
  // is global and Electron has no way to unregister it. ADBLOCK_ENGINE picks
  // which engine this run measures.
  const which = process.env.ADBLOCK_ENGINE === 'prebuilt' ? 'prebuilt' : 'extended'
  console.log(`
lists: ${VARIANT} (${FILTER_LISTS.length})`)
  const rows = [
    which === 'extended'
      ? await counts('extended', () => ElectronBlocker.fromLists(fetch, FILTER_LISTS))
      : await counts('prebuilt', () => ElectronBlocker.fromPrebuiltAdsAndTracking(fetch))
  ]

  const pad = (s, n) => String(s).padEnd(n)
  console.log('\n' + pad('engine', 12) + pad('network', 10) + pad('cosmetic', 11) + 'notes')
  for (const r of rows) {
    console.log(
      pad(r.label, 12) +
        pad(r.error ? '-' : r.network, 10) +
        pad(r.error ? '-' : r.cosmetic, 11) +
        (r.error || '')
    )
  }

  const live = rows.filter(r => !r.error)
  if (!live.length) {
    console.error('\nno engine loaded — every list fetch failed')
    app.exit(1)
    return
  }

  // Both engines, same provider, same click. The prebuilt bundle is the
  // known-good control: if the extended set cancels more requests but fetches
  // no media while prebuilt still plays, the extra lists are over-broad and
  // must not ship.
  const results = []
  for (const row of live) {
    const engine =
      row.label === 'extended'
        ? await ElectronBlocker.fromLists(fetch, FILTER_LISTS)
        : await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch)
    const r = await measure(engine, 'persist:adcheck-' + row.label)
    results.push({ label: row.label, blocked: r.blocked, media: r.media })
    console.log(`\n${row.label} engine on ${PROVIDER}`)
    console.log(`  ads cancelled : ${r.blocked}`)
    console.log(`  media fetched : ${r.media}`)
  }

  const good = results.filter(r => r.blocked > 0 && r.media > 0)
  console.log(`
engine under test: ${which} (run the other with ADBLOCK_ENGINE=prebuilt)` )
  console.log(
    good.length
      ? `\nPASS — ${good.map(g => g.label).join(', ')}: ads cancelled, stream still fetched`
      : '\nFAIL — no engine cancelled ads while still fetching media'
  )
  app.exit(good.length ? 0 : 1)
})
