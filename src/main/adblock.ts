/**
 * Network-level ad & tracker blocking for the streaming embeds.
 *
 * The free providers monetize with popups, popunders, pre-rolls, and overlay
 * ads. Single-layer guards leak: the play button opens ay267.com / bblaa.com
 * in a browser even when one handler is patched, because providers chain
 * window.open, top-level navigation, and iframe redirects.
 *
 * This is the layered defense:
 *
 *   1. Ghostery engine (this file) — cancels ad & tracking requests at the
 *      network layer before bytes reach the renderer, so ad scripts never
 *      execute and can never open anything.
 *   2. window.ts popup guard — denies any new window or navigation spawned
 *      from inside a provider frame.
 *   3. embed-cleaner.ts — strips the clickjack overlays and fake play buttons
 *      that are the provider's own HTML and therefore invisible to (1).
 *
 * EasyList-style blocking is the only approach that scales: the filter lists
 * are maintained by the wider blocking community and cover the long tail of
 * ad/tracking domains a hand-written blocklist can't keep up with.
 *
 * IMPORTANT: the blocker is attached to a dedicated `persist:player` session,
 * NOT the default session. Attaching it to the default session would also
 * block ads inside TMDB pages and could break their image CDN; the app's own
 * UI must stay unaffected.
 */
import { session } from 'electron'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import fetch from 'cross-fetch'

/** The partition the streaming iframe lives in. Must match the WatchModal. */
export const PLAYER_PARTITION = 'persist:player'

/**
 * One prebuilt bundle, not a hand-assembled list set.
 *
 * Measured on 2026-12-20 with scripts/check-adblock.mjs — same provider
 * (vidfast.vc/movie/693134), same synthetic click, same 20 s window:
 *
 *   engine / lists                     network  cosmetic  ads  media
 *   Ghostery prebuilt ads-and-tracking  120,321    36,883    4      5
 *   EasyList + uBO filters              120,063    29,132   14      0
 *   EasyList + AdGuard base             193,451    80,424    2      0
 *   EasyList + uBO + AdGuard            200,791    84,868    2      0
 *
 * Every hand-built set cancelled more requests and killed the stream: the
 * player never fetched a single segment, so the panel went black and looked
 * exactly like a dead provider. More filters is not more blocking — it is an
 * overlay that hides the only evidence the difference. The curated bundle is
 * the one configuration verified to block ads *and* keep playback alive, so it
 * is what ships. Re-run the script after touching this file.
 */
const PREBUILT = 'ads+tracking'

let enabled = false
let blocker: ElectronBlocker | null = null

/**
 * Boots the blocker against the prebuilt bundle. Safe to call once per
 * session; later calls are no-ops.
 */
export async function setupAdBlocker(): Promise<void> {
  if (enabled) return
  const ses = session.fromPartition(PLAYER_PARTITION)

  try {
    blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch)
    blocker.enableBlockingInSession(ses)
    enabled = true
    const f = blocker.getFilters()
    console.log(
      `[adblock] ${PREBUILT} engine on ${PLAYER_PARTITION}:`,
      `${f.networkFilters.length} network /`,
      `${f.cosmeticFilters.length} cosmetic filters`
    )
  } catch (err) {
    // A failed download must not take the player down — the popup guard in
    // window.ts still protects the user at the navigation layer.
    console.error('[adblock] failed to enable, falling back to popup guard only:', err)
  }
}

/** True once the network blocker is live. Used for the settings indicator. */
export function isAdBlockerEnabled(): boolean {
  return enabled
}

/**
 * Toggles the network filters at runtime.
 *
 * `disableBlockingInSession` is deliberately NOT used, even though it exists.
 * It deletes the blocker's context for the session, and the context is what
 * registered the two cosmetic-filter IPC handlers in `enable()`. Building a
 * new context then throws "Attempted to register a second handler for
 * '@ghostery/adblocker/inject-cosmetic-filters'", so off → on crashed the main
 * process. Electron has no unregister for ipcMain.handle.
 *
 * Instead the context is left installed and only the two webRequest listeners
 * are detached/reattached. Electron keeps one listener per event per session,
 * and the blocker's own `disable()` does exactly this under the hood — the
 * difference is that the context (and its IPC handlers) survives.
 */
export async function setAdBlockerEnabled(on: boolean): Promise<void> {
  const ses = session.fromPartition(PLAYER_PARTITION)
  if (on) {
    if (!blocker) {
      await setupAdBlocker()
      return
    }
    const live = blocker
    blocker.enableBlockingInSession(ses)
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, cb) =>
      live.onBeforeRequest(details, cb)
    )
    ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, cb) =>
      live.onHeadersReceived(details, cb)
    )
    enabled = true
    console.log('[adblock] re-enabled')
  } else {
    ses.webRequest.onBeforeRequest(null)
    ses.webRequest.onHeadersReceived(null)
    enabled = false
    console.log('[adblock] disabled by user')
  }
}
