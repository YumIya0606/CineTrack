import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { cn } from '../lib/utils'
import Logo from './Logo'

/**
 * The window's own title bar.
 *
 * The window is frameless (main/window.ts sets `frame: false`), so this strip
 * is the drag handle and the only place minimise / maximise / close exist. It
 * replaces the OS-drawn caption, which looked nothing like the rest of the app:
 * a grey slab with a system font above a UI built from gold, glass and
 * rounded pills.
 *
 * Layering rules that matter here:
 *   - the strip is a drag region (`-webkit-app-region: drag`), and every
 *     clickable child must opt out with `.no-drag` or it becomes unclickable
 *   - it sits above every overlay (z-[80]) so the window can always be moved
 *     or closed, even with a modal open
 *   - double-clicking the drag area toggles maximise, like a real caption
 */
export default function TitleBar() {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    let cancelled = false
    api.win
      .isMaximized()
      .then(v => !cancelled && setMaximized(v))
      .catch(() => undefined)
    const off = api.win.onMaximizedChange(v => setMaximized(v))
    return () => {
      cancelled = true
      off()
    }
  }, [])

  const toggle = () => {
    api.win
      .toggleMaximize()
      .then(v => setMaximized(v))
      .catch(() => undefined)
  }

  return (
    <div
      data-titlebar
      className="fixed inset-x-0 top-0 z-[80] flex h-9 items-center justify-between border-b border-gold/10 bg-[#0b0c0f]/70 px-3 backdrop-blur-xl select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      // Only the empty bar toggles: the event bubbles up from the control
      // buttons, so a fast double-click on Maximise would toggle three times.
      onDoubleClick={e => {
        if (e.target === e.currentTarget) toggle()
      }}
    >
      {/* Left: mark + wordmark */}
      <div className="flex items-center gap-2 pl-1">
        <span className="flex h-5 w-5 items-center justify-center rounded-md border border-white/10 bg-gradient-to-br from-[#1a1d25] to-[#0b0c0f] text-gold shadow-glow">
          <Logo className="h-3 w-3" />
        </span>
        <span className="text-[11px] font-semibold tracking-[0.18em] text-ink-soft/80">CINETRACK</span>
      </div>

      {/* Right: window controls */}
      <div className="no-drag flex items-center gap-1" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <button
          onClick={() => api.win.minimize()}
          data-win="minimize"
          title="Minimise"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft transition hover:bg-white/[0.07] hover:text-gold focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/60"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
            <path d="M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </button>
        <button
          onClick={toggle}
          data-win="maximize"
          title={maximized ? 'Restore' : 'Maximise'}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft transition hover:bg-white/[0.07] hover:text-gold focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/60"
        >
          {maximized ? (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
              <rect x="4" y="8" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="2" />
              <path d="M8 6V5a1 1 0 011-1h10a1 1 0 011 1v10a1 1 0 01-1 1h-1" stroke="currentColor" strokeWidth="2" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
              <rect x="4.5" y="4.5" width="15" height="15" rx="2.5" stroke="currentColor" strokeWidth="2" />
            </svg>
          )}
        </button>
        <button
          onClick={() => api.win.close()}
          data-win="close"
          title="Close to tray"
          className={cn(
            'flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft transition',
            'hover:bg-crimson/20 hover:text-crimson focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-crimson/60'
          )}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
            <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  )
}
