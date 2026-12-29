import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'

function todayInput(): string {
  return toDateInput(new Date().toISOString())
}

function toDateInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function fromDateInput(val: string): string {
  const [y, m, d] = val.split('-').map(Number)
  return new Date(y ?? 2020, (m ?? 1) - 1, d ?? 1, 12, 0, 0).toISOString()
}

/** Bulk completion still needs one shared date, but no per-title history. */
export function BulkCompleteDialog({
  count,
  onClose,
  onConfirm
}: {
  count: number
  onClose: () => void
  onConfirm: (iso: string) => Promise<void>
}) {
  const [dateVal, setDateVal] = useState(todayInput())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Escape closes the dialog, unless a write is in flight.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const run = async () => {
    if (!dateVal || busy) return
    setBusy(true)
    setError(null)
    try {
      await onConfirm(fromDateInput(dateVal))
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-overlay
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
      onClick={() => !busy && onClose()}
    >
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.2 }}
        onClick={e => e.stopPropagation()}
        className="w-full max-w-[440px] rounded-2xl border border-line bg-surface-2 p-6 shadow-2xl"
      >
        <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-gold">
          Bulk completion
        </div>
        <h2 className="mt-1 font-display text-xl font-bold text-ink">
          Complete {count} {count === 1 ? 'title' : 'titles'}
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-ink-dim">
          Sets this completion date on every selected title and updates their latest viewing.
          Already-completed titles keep one history entry instead of gaining duplicates.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          <button
            onClick={() => setDateVal(todayInput())}
            className="rounded-lg border border-gold/40 bg-gold/15 px-2.5 py-1.5 text-[11px] font-medium text-gold transition hover:bg-gold/25"
          >
            Today
          </button>
          <button
            onClick={() => setDateVal(toDateInput(new Date(Date.now() - 86400000).toISOString()))}
            className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[11px] font-medium text-ink-soft transition hover:border-gold/40 hover:text-ink"
          >
            Yesterday
          </button>
          <input
            type="date"
            value={dateVal}
            max={todayInput()}
            onChange={e => setDateVal(e.target.value)}
            className="no-drag rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[11px] text-ink-soft focus:border-gold focus:outline-none"
          />
        </div>

        {error && <p className="mt-3 text-[11px] text-crimson">{error}</p>}

        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={() => !busy && onClose()}
            className="rounded-lg border border-line bg-surface px-3 py-1.5 text-[11px] font-medium text-ink-soft transition hover:text-ink"
          >
            Cancel
          </button>
          <button
            onClick={run}
            disabled={!dateVal || busy}
            className="rounded-lg border border-gold/50 bg-gold/20 px-3.5 py-1.5 text-[11px] font-semibold text-gold transition hover:bg-gold/30 disabled:opacity-40"
          >
            {busy ? 'Completing…' : 'Complete selected'}
          </button>
        </div>
      </motion.div>
    </div>
  )
}
