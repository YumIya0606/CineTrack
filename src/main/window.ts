import { app, BrowserWindow, shell, nativeImage } from 'electron'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { isStreamFrame } from './stream-guard'
import { IPC } from '@shared/ipc'
import { trayAvailable } from './tray'
import { hardenEmbedContents } from './embed-cleaner'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

const isDev = !app.isPackaged

// Verification runs (screenshot/UI harnesses) must never pop a window over the
// user's desktop or steal focus. Off-screen + showInactive keeps the compositor
// painting so capturePage() still returns real frames.
const isHeadless = process.env.CINETRACK_HEADLESS === '1'

export function createWindow(): BrowserWindow {
  // Packaged builds ship the icon through extraResources; the repo path is
  // only correct while running from source.
  const icon = nativeImage.createFromPath(
    app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(__dirname, '../../resources/icon.png')
  )

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    // Frameless: the app draws its own title bar (renderer/components/
    // TitleBar.tsx) so the chrome matches the UI instead of the OS one.
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: '#0b0c0f',
    title: 'CineTrack',
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // The watch modal renders providers in a <webview> so it can run in the
      // ad-blocked `persist:player` partition, isolated from the app session.
      webviewTag: true
    }
  })

  // The custom title bar has to know when the window is maximised, because the
  // restore glyph differs — and a double-click on the drag area changes it
  // without the renderer ever seeing an event.
  const sendMaxState = (): void => {
    if (!win.isDestroyed()) win.webContents.send(IPC.WINDOW_MAXIMIZED_CHANGED, win.isMaximized())
  }
  win.on('maximize', sendMaxState)
  win.on('unmaximize', sendMaxState)

  win.on('ready-to-show', () => {
    if (isHeadless) {
      win.setSkipTaskbar(true)
      win.setBounds({ x: -32000, y: -32000, width: 1440, height: 900 })
      win.showInactive()
      return
    }
    win.show()
    if (isDev) win.webContents.openDevTools({ mode: 'detach' })
  })

  win.webContents.setWindowOpenHandler(details => {
    // Popups born inside a streaming embed are provider ads (tracking
    // redirects, fake players). Drop them in-place — never hand them to the
    // OS browser, which is what launched Edge behind the user's back.
    if (isStreamFrame(details.referrer?.url)) {
      return { action: 'deny' }
    }
    // Only real web links leave the app: file:, ms-msdt:, smb: and friends are
    // handed straight to the OS by openExternal, so the scheme is checked here.
    if (/^https?:/i.test(details.url)) {
      void shell.openExternal(details.url).catch(err =>
        console.error('[app] openExternal failed:', err)
      )
    }
    return { action: 'deny' }
  })

  // The app shell never navigates away from its own document. Any attempt —
  // a stray link, an injected redirect — is cancelled and handed to the OS
  // browser instead of replacing the UI with a remote page.
  // One handler for the shell document: it never navigates away. A stray link
  // or an injected redirect is cancelled and, if it is a plain web address,
  // handed to the OS browser instead of replacing the UI with a remote page.
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return
    event.preventDefault()
    if (/^https?:/i.test(url)) {
      void shell.openExternal(url).catch(err => console.error('[app] openExternal failed:', err))
    }
  })

  // The X button hides to a tray-like "closed" state instead of quitting.
  // `isQuitting` is flipped in before-quit so a real quit tears the window
  // down; without it close is *always* prevented, window-all-closed never
  // fires, and app.quit() is unreachable — the app becomes unquittable.
  win.on('close', e => {
    if (isQuitting) return
    // No tray icon means nothing could bring a hidden window back, so closing
    // has to behave like a normal close instead of a hide.
    if (!trayAvailable()) {
      setQuitting()
      return
    }
    e.preventDefault()
    win.hide()
  })

  return win
}

/**
 * Hardening for every non-window webContents — chiefly the provider <webview>
 * in the watch modal. Deny every popup it spawns and block navigations and
 * redirects to any origin that isn't a known provider (this is what stops the
 * ay267.com / bblaa.com pop-unders).
 *
 * Registered ONCE from index.ts, not per window: an app-level listener added
 * inside createWindow() leaks on every macOS activate and would attach to all
 * later windows too, killing their link navigation.
 */
export function guardEmbeddedContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    if (contents.isDestroyed()) return
    // Devtools are also webContents and must keep navigating freely.
    if (contents.getType() === 'webview' || contents.getType() === 'browserView') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('will-navigate', (e, url) => {
        if (!isStreamFrame(url)) e.preventDefault()
      })
      contents.on('will-redirect', (e, url) => {
        if (!isStreamFrame(url)) e.preventDefault()
      })
      // Third layer: strip the in-page clickjack overlays and fake play
      // buttons the network blocker cannot see, because those bytes are the
      // provider's own HTML. See embed-cleaner.ts.
      hardenEmbedContents(contents)
    }
  })
}

/** Set by index.ts before quitting so the close handler lets go of the window. */
let isQuitting = false
export function setQuitting(): void {
  isQuitting = true
}
