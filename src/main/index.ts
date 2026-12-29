import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'path'
import { createWindow, guardEmbeddedContents, setQuitting } from './window'
import { registerIpcHandlers } from './ipc'
import { initDatabase, closeDatabase } from './db'
import { seedLocalCredentials } from './seed-credentials'
import { startNotificationEngine, stopNotificationEngine } from './notifications'
import { setupAdBlocker } from './adblock'
import { setupPlayerSignals } from './player-signals'
import { autoBackupOnQuit } from './backup'
import { getSetting } from './db/queries'
import { setupTray, showMainWindow } from './tray'

// A second launch should focus the running window instead of opening a second
// copy of the app against the same SQLite file.
if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on(
    'second-instance',
    () => {
      // A destroyed window (crash, failed load) leaves nothing to show, so a
      // second launch has to open a new one rather than doing nothing.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else showMainWindow()
    }
  )
}

app.whenReady()
  .then(async () => {
    initDatabase()
    seedLocalCredentials()
    registerIpcHandlers()
    startNotificationEngine()

    // The streaming webview lives in its own webContents; block its popups
    // and ad redirects. Registered once for the whole app lifetime.
    guardEmbeddedContents()

    // Stand up the player-session ad blocker before any window loads, so the
    // first stream is already protected. Respect the persisted preference —
    // without this a user who turned blocking off got it re-enabled (and the
    // filter lists re-downloaded) on every launch.
    if (getSetting<boolean>('app.adBlock') !== false) {
      setupAdBlocker().catch((err) => console.error('[adblock] startup failed:', err))
    }

    // Media-request signal from the player session: the subtitle clock starts
    // only when the player actually fetches a segment (i.e. the user pressed
    // play), not when the modal opens. See main/player-signals.ts.
    setupPlayerSignals()

    const win = createWindow()
    setupTray()

    if (process.env['ELECTRON_RENDERER_URL']) {
      win.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      win.loadFile(join(__dirname, '../renderer/index.html'))
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        const w = createWindow()
        setupTray()
        if (process.env['ELECTRON_RENDERER_URL']) {
          w.loadURL(process.env['ELECTRON_RENDERER_URL'])
        } else {
          w.loadFile(join(__dirname, '../renderer/index.html'))
        }
      } else {
        // The window was hidden by its close button, not destroyed.
        showMainWindow()
      }
    })
  })
  .catch((err) => {
    // A throw here (corrupt DB, unwritable userData) used to leave a zombie
    // process with no window and no way to diagnose. Show a dialog and exit.
    console.error('[main] startup failed:', err)
    dialog.showErrorBox(
      'CineTrack could not start',
      `${(err as Error)?.message ?? err}\n\nYour library file may be corrupt or unreadable.`
    )
    app.exit(1)
  })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Flush an encrypted snapshot to the chosen folder on the way out, then let
// the window actually close. `setQuitting` has to run first: the close handler
// hides the window instead of destroying it, so without this flag app.quit()
// never gets past the window teardown.
app.on('before-quit', () => {
  setQuitting()
  autoBackupOnQuit()
})

// will-quit runs after every window is gone, so nothing can still be using the
// database. Closing it checkpoints the write-ahead log into cinetrack.db — a
// user who copies that one file otherwise gets a library missing the last
// session — and stopping the hourly sweep keeps it off a torn-down handle.
app.on('will-quit', () => {
  stopNotificationEngine()
  closeDatabase()
})
