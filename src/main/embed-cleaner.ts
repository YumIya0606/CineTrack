/**
 * Third layer of ad removal, applied *inside* the provider document.
 *
 * The first layer (adblock.ts) cancels ad requests at the network boundary, so
 * ad scripts never run. The second (window.ts) denies every popup and every
 * off-provider navigation. Both are blind to one thing: markup that the
 * provider's own bundle builds after its scripts have run. Observed on the
 * live sources right now:
 *
 *   - clickjack overlays: a fixed, high z-index <a> stretched over the player,
 *     transparent, whose click fires the popunder
 *   - fake play buttons drawn on top of the real one ("PLAY NOW", "CONTINUE")
 *   - window.alert / confirm loops used to farm a second click
 *   - <a target="_blank"> wrappers around legitimate-looking controls
 *
 * None of those can be cancelled at the network layer — the bytes are the
 * provider's own HTML. So this file injects CSS plus a small runtime that
 * strips them and re-strips them as the DOM mutates.
 *
 * Deliberately narrow: it removes only elements it can positively identify as
 * an ad (cross-origin anchor to an ad-shaped URL, or an ad-shaped class/id, or
 * a full-viewport clickjack layer). A generic "delete every fixed element"
 * sweep breaks the player's own controls and leaves the user with a black box,
 * which is worse than an ad. Anything ambiguous is left alone.
 */
import type { WebContents } from 'electron'

/**
 * CSS applied to every provider document. Selectors are ad-shaped and
 * specific; nothing here matches a player control. `display:none !important`
 * rather than `visibility` so the elements stop receiving clicks.
 *
 * Overlay hosts seen in the wild: ay267.com, bblaa.com, dollarsrasping.click.
 */
export const CLEANER_CSS = `
  ins.adsbygoogle,
  iframe[src*="doubleclick"],
  iframe[src*="googlesyndication"],
  iframe[src*="adservice"],
  iframe[id^="aswift"],
  iframe[name^="aswift"],
  [id^="propeller"],
  [class*="popunder"],
  [class*="pop-under"],
  [id*="popunder"],
  a[href*="?rb="],
  a[href*="dollarsrasping"],
  a[href*="ay267.com"],
  a[href*="bblaa.com"],
  s10.histats.com,
  #histats_counter,
  #histats_banner {
    display: none !important;
    pointer-events: none !important;
  }

  /* The provider's own translucent "ad" <a> stretched across the frame is
     neutralized rather than hidden (hiding leaves the click surface). */
  a[data-cinetrack-clickjack] {
    pointer-events: none !important;
  }
`

/**
 * Runtime neutralizer. Must be a single self-contained expression: Electron
 * evaluates it with executeJavaScript in the provider's main world.
 *
 * Everything is idempotent and guarded — this runs on dom-ready *and* on
 * did-finish-load, and again from a MutationObserver callback, so it touches
 * the same elements many times.
 */
export const NEUTRALIZE = `(() => {
  if (window.__cinetrackClean) return 'already'
  window.__cinetrackClean = true

  // 1. Popups. The main-process handler already denies them, but only after
  //    the call crosses IPC; providers sometimes feature-detect the returned
  //    window object and retry in a loop. Returning null ends the loop here.
  try { window.open = function () { return null } } catch (e) {}
  try { window.alert = function () {} } catch (e) {}
  try { window.confirm = function () { return false } } catch (e) {}
  try { window.print = function () {} } catch (e) {}

  // 2. beforeunload traps — providers block navigation to keep the ad frame
  //    alive after a click. Return value is ignored by Chromium, so the only
  //    useful action is to keep the handler from being registered again.
  try {
    window.onbeforeunload = null
    window.addEventListener('beforeunload', function (e) {
      e.stopImmediatePropagation()
    }, true)
  } catch (e) {}

  var AD_HREF = /(\\?rb=|\\/\\?pl=|dollarsrasping|ay267|bblaa|onclickads|propeller|hilltop|adsterra|zovid|popunder|\\/ad(s)?\\/)/i
  var AD_ATTR = /(^|[-_ ])(ad|ads|adv|banner|popunder|popunder-ad|sponsor)([-_ ]|$)/i

  function isAdShaped(el) {
    var cls = (el.className && typeof el.className === 'string') ? el.className : ''
    var id = el.id || ''
    if (AD_ATTR.test(cls) || AD_ATTR.test(id)) return true
    var a = el.querySelector && el.querySelector('a[href]')
    if (a && AD_HREF.test(a.getAttribute('href') || '')) return true
    return false
  }

  // 3. Clickjack layers: an anchor (or a wrapper holding one) covering most of
  //    the viewport at a huge z-index, whose href is ad-shaped.
  function killClickjack() {
    var vw = window.innerWidth, vh = window.innerHeight
    var nodes = document.querySelectorAll('a[href], iframe')
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i]
      if (el.hasAttribute('data-cinetrack-clickjack')) continue
      var href = el.tagName === 'A' ? (el.getAttribute('href') || '') : (el.src || '')
      if (!href) continue
      var crossOrigin = false
      try { crossOrigin = new URL(href, location.href).origin !== location.origin } catch (e) { crossOrigin = false }
      var r = el.getBoundingClientRect()
      var area = r.width * r.height
      var covers = vw > 0 && vh > 0 && area > vw * vh * 0.55
      if (crossOrigin && AD_HREF.test(href) && covers) {
        el.setAttribute('data-cinetrack-clickjack', '1')
        el.style.setProperty('pointer-events', 'none', 'important')
        el.style.setProperty('opacity', '0', 'important')
        continue
      }
      // Off-origin ad iframe: nothing in these providers needs one. The player
      // frame itself is same-origin (verified for vidfast, vidcore, vixsrc).
      if (el.tagName === 'IFRAME' && crossOrigin && (AD_ATTR.test(el.className || '') || AD_HREF.test(href))) {
        el.remove()
      }
    }
  }

  // 4. Elements that are unmistakably ads by class/id.
  function killAdNodes() {
    var nodes = document.querySelectorAll('[class],[id]')
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i]
      if (el.hasAttribute('data-cinetrack-ad')) continue
      var tag = el.tagName
      if (tag === 'VIDEO' || tag === 'BODY' || tag === 'HTML') continue
      if (!isAdShaped(el)) continue
      // Only hide things that sit over the page, or are an ad frame/ins.
      var st = getComputedStyle(el)
      var floats = st.position === 'fixed' || st.position === 'sticky' || st.position === 'absolute'
      if (!floats && tag !== 'IFRAME' && tag !== 'INS' && !/banner|popunder|sponsor/i.test(el.className + ' ' + el.id)) continue
      el.setAttribute('data-cinetrack-ad', '1')
      el.style.setProperty('display', 'none', 'important')
    }
  }

  function sweep() {
    try { killClickjack() } catch (e) {}
    try { killAdNodes() } catch (e) {}
  }

  sweep()

  // Throttled: these SPAs re-render constantly and an unthrottled observer
  // inside a playing video page costs real frames.
  var pending = false
  try {
    var mo = new MutationObserver(function () {
      if (pending) return
      pending = true
      setTimeout(function () { pending = false; sweep() }, 400)
    })
    mo.observe(document.documentElement, { childList: true, subtree: true })
  } catch (e) {}

  // Late ad windows that only appear once the player has started.
  setTimeout(sweep, 2000)
  setTimeout(sweep, 6000)
  return 'installed'
})()`

/**
 * Installs the CSS and the runtime on one embedded webContents.
 *
 * Insertion is retried on load because a provider that navigates its own frame
 * (source switch inside the player) discards both the CSS and the main-world
 * globals; without the retry the second player instance comes back with ads.
 */
export function hardenEmbedContents(contents: WebContents): void {
  const apply = (): void => {
    if (contents.isDestroyed()) return
    contents.insertCSS(CLEANER_CSS, { cssOrigin: 'user' }).catch(() => undefined)
    contents.executeJavaScript(NEUTRALIZE).catch(() => undefined)
  }

  contents.on('dom-ready', apply)
  contents.on('did-finish-load', apply)
  contents.on('did-navigate-in-page', apply)
}
