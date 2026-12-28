/**
 * Webview bridge for provider playback messages.
 *
 * The embeds that postMessage their playback state do it to their own parent
 * document — which lives inside the <webview> guest, not in CineTrack's
 * renderer. The renderer's `window.addEventListener('message')` therefore
 * never fires for them, and before this file the app was on the wall clock for
 * every source, "syncing" included.
 *
 * This preload runs in the guest: it hears the guest's own message events and
 * forwards each payload to the host, where WatchModal hands it to
 * usePlayerSync(). That is what makes the subtitle position the provider's real
 * timestamp on VixSrc, VidCore and VidUp.
 *
 * Sandboxed, so it only uses ipcRenderer.sendToHost — no Node, no DOM
 * manipulation, and it cannot touch the provider page.
 */
import { ipcRenderer } from 'electron'

window.addEventListener('message', event => {
  try {
    // Only objects and strings are meaningful; structured clone keeps them
    // safe to cross the boundary.
    ipcRenderer.sendToHost('player-sync', event.data)
  } catch {
    /* an unserialisable payload is not worth a broken bridge */
  }
})
