/**
 * The list of hosts that serve the free streaming embeds, plus the predicate
 * that decides whether a URL belongs to one of them. Kept pure (no Electron
 * imports) so the popup guard can be unit-tested without booting the app.
 *
 * Two jobs depend on this list:
 *
 *   1. Popups born inside one of these frames are provider ads — tracking
 *      redirects, fake players, clickjack overlays — and must never be handed
 *      to the OS browser.
 *   2. The webview may only *navigate* to a host in this list. Anything else
 *      is cancelled, which is what stops a provider's play button from
 *      rewriting the frame to an ad page.
 *
 * Because of (2), every host a provider needs for its own document chain must
 * be listed. A provider whose inner player lives on a domain nobody listed
 * renders its shell and then goes blank — that is exactly the failure mode
 * that removed SmashyStream and the vidsrc.to family (their player documents
 * are cross-origin and were cancelled mid-load).
 *
 * Aliases matter: these sites rotate TLDs, and the old domain 301s to the new
 * one. Both the redirecting host and its destination are listed, so a rotation
 * does not blank the player until the source list is updated.
 */
export const STREAM_HOSTS = [
  // In-app sources (WatchModal SOURCES).
  'vidlink.pro',
  // multiembed.mov stays allowed: it is no longer offered as a source (its
  // player will not start under ad blocking) but a stale resume point can
  // still point at it until the user picks another source.
  'multiembed.mov',
  // vidlove.cc and every alias are dead: player.vidlove.cc is NXDOMAIN as of
  // 2026-12-20, which is why it is no longer listed or offered as a source.
  'vidup.to',
  // vidfast.pro 301s to vidfast.vc (nginx, Server: cloudflare), measured 2026-12-20.
  'vidfast.vc',
  'vidfast.pro',
  // vidcore.net 301s to vidcore.io, measured 2026-12-20.
  'vidcore.io',
  'vidcore.net',
  // Single-origin SPA player, video.js based.
  'vixsrc.to',
  // vidsrc.me 301s here; kept out of SOURCES because its player document is
  // cross-origin and gets cancelled by the nav guard (blank frame).
  'vidsrc.sh',
  'vidsrc.me'
]

export function isStreamFrame(url: string | undefined | null): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname
    return STREAM_HOSTS.some(h => host === h || host.endsWith(`.${h}`))
  } catch {
    return false
  }
}
