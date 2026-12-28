// Real-API check of the SubDL provider for Sinhala, inside the built app.
//
//   npx electron scripts/verify-subdl-sinhala.mjs
//
// Uses the free SubDL key the owner supplied. It runs the app's own provider
// code (not curl): settings → subtitles.search → subtitles.load, and reports
// how many Sinhala candidates came back and how many cues the first download
// parsed to.
//
// Harry Potter and the Philosopher's Stone: TMDB 671, IMDb tt0241527.

import { app, BrowserWindow } from 'electron'
import { rmSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE = join(ROOT, '.verify-subdl-profile')
const SUBDL_KEY = 'subdl_IzTGH_eGbOoNPp-lFA8nyO-qkPXOIlHuZNtW5YYsJak'
const TMDB_ID = 671
const IMDB_ID = 'tt0241527'

app.setPath('userData', PROFILE)
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function main() {
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(join(PROFILE, 'data'), { recursive: true })

  await import('../out/main/index.js')
  await app.whenReady()

  let win = null
  for (let i = 0; i < 80 && !win; i++) {
    await sleep(250)
    win = BrowserWindow.getAllWindows()[0] ?? null
  }
  if (!win) throw new Error('app window never appeared')

  win.setSkipTaskbar(true)
  win.setBounds({ x: -32000, y: -32000, width: 1400, height: 900 })
  win.showInactive()
  await sleep(1500)
  win.webContents.reload()
  await sleep(7000)

  const js = code => win.webContents.executeJavaScript(code)

  await js(`window.api.settings.set('subtitles.subdlKey', ${JSON.stringify(SUBDL_KEY)})`)
  await sleep(300)

  const found = await js(`window.api.subtitles.search(${TMDB_ID}, 'movie', ${JSON.stringify(IMDB_ID)}, null, null, 'si')`)
  const si = (found.candidates ?? []).filter(c => c.provider === 'subdl')
  console.log(`search: ${si.length} SubDL candidate(s) for si`)
  for (const c of si.slice(0, 5)) {
    console.log(`  ${c.format} · ${c.language} · ${c.release}`)
  }
  if (!si.length) {
    console.log('no Sinhala results — stopping')
    app.exit(1)
    return
  }

  const loaded = await js(`window.api.subtitles.load(${JSON.stringify(si[0])}, ${TMDB_ID}, 'movie')`)
  console.log(`load: ${loaded.cues.length} cues, language ${loaded.languageCode}, release ${loaded.release}`)
  console.log('first cue:', JSON.stringify(loaded.cues[0]))

  const ok = loaded.cues.length > 50
  console.log(ok ? '\nPASS — real SubDL Sinhala search + download works in-app' : '\nFAIL — too few cues')
  app.exit(ok ? 0 : 1)
}

main().catch(err => {
  console.error('harness failed:', err)
  app.exit(1)
})
