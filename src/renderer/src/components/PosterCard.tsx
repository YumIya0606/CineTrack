import { memo, useEffect, useState, type CSSProperties } from 'react'
import { motion } from 'framer-motion'
import { posterUrl, formatYear, formatRuntime } from '@shared/utils'
import { progressOf, statusColorClass } from '@shared/status'
import type { CatalogItem, LibraryItem, WatchStatus } from '@shared/types'
import { useUI, useData, useStatuses, libraryKey } from '../store'
import { useTilt } from '../lib/use-tilt'
import ProceduralPoster from './ProceduralPoster'
import { cn } from '../lib/utils'

interface PosterCardProps {
  item: CatalogItem | LibraryItem
  onClick?: () => void
  className?: string
  style?: CSSProperties
  showStatus?: boolean
  index?: number
}

function isLibraryItem(item: PosterCardProps['item']): item is LibraryItem {
  return typeof (item as LibraryItem).libraryId === 'number'
}

/** A single poster tile with hover zoom + status badge. */
function PosterCardImpl({
  item,
  onClick,
  className,
  style,
  showStatus = true,
  index = 0
}: PosterCardProps) {
  const openDetail = useUI(s => s.openDetail)
  const addItem = useData(s => s.addItem)
  const reduceMotion = useUI(s => s.reduceMotion)
  // Read one key from the store index instead of subscribing to the whole
  // library array — a poster grid with hundreds of cards used to run a
  // `.find()` over every row, per card, on every library mutation.
  const indexKey = libraryKey(item.id, item.tmdbId)
  const shelvedItem = useData(s => s.libraryIndex.get(indexKey))
  // Live items carry catalog id 0, so a title shelved from Discover still
  // looks un-shelved on its poster. Match against the library by TMDB id so
  // the status badge is correct on every poster, in every view.
  const libraryItem = isLibraryItem(item) ? item : (shelvedItem ?? null)
  // Badges come from the user's palette, not a hard-coded key map: a custom
  // or renamed status used to crash the whole grid on `STATUS_BADGE[key].cls`.
  const statusDef = useStatuses(s => (libraryItem ? s.byKey[libraryItem.status] : undefined))
  const [posterFailed, setPosterFailed] = useState(false)
  const tilt = useTilt(10)
  const progress = libraryItem ? progressOf(libraryItem) : null

  useEffect(() => setPosterFailed(false), [item.posterPath])

  // A caller that handles the click (e.g. a person's filmography) must not
  // also have the detail panel opened underneath it. `onClick?.() ??` ran the
  // fallback for every void-returning handler.
  const handleClick = () => (onClick ? onClick() : openDetail(item))

  // Quick-add used to fire blind: a double click ran the add twice, and a
  // failure (a DB error, a full disk) looked exactly like a click that missed.
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  useEffect(() => {
    if (!addError) return
    const t = setTimeout(() => setAddError(null), 4000)
    return () => clearTimeout(t)
  }, [addError])

  const handleQuickAdd = async (e: React.MouseEvent, status: WatchStatus) => {
    e.stopPropagation()
    if (adding) return
    setAdding(true)
    setAddError(null)
    try {
      await addItem(item, status)
    } catch (err) {
      setAddError((err as Error).message || 'Could not add this title')
    } finally {
      setAdding(false)
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 14, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{
        duration: 0.4,
        delay: Math.min(index * 0.03, 0.4),
        ease: [0.16, 1, 0.3, 1]
      }}
      className={cn('tilt-stage group relative shrink-0 cursor-pointer', className)}
      style={style}
      onClick={handleClick}
      whileHover={{ y: -6 }}
      onPointerMove={reduceMotion ? undefined : tilt.onMove}
      onPointerLeave={reduceMotion ? undefined : tilt.onLeave}
    >
      <div
        style={reduceMotion ? undefined : tilt.style}
        className="relative aspect-[2/3] overflow-hidden rounded-xl border border-line bg-surface-2 shadow-card [transform-style:preserve-3d] transition-shadow duration-300 group-hover:border-gold/40 group-hover:shadow-glow"
      >
        {item.posterPath && !posterFailed ? (
          <img
            src={posterUrl(item.posterPath, 'w342') ?? undefined}
            alt={item.title}
            loading="lazy"
            onError={() => setPosterFailed(true)}
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
          />
        ) : (
          <ProceduralPoster title={item.title} year={item.year} className="h-full w-full" />
        )}

        {/* Gradient + info on hover — sits slightly forward of the poster */}
        <div
          className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100"
          style={reduceMotion ? undefined : { transform: 'translateZ(28px)' }}
        />

        <div
          className="absolute inset-x-0 bottom-0 translate-y-2 p-3 opacity-0 transition-all duration-300 group-hover:translate-y-0 group-hover:opacity-100"
          style={reduceMotion ? undefined : { transform: 'translateZ(44px)' }}
        >
          <div className="line-clamp-2 text-xs font-semibold leading-tight text-white">{item.title}</div>
          <div className="mt-1 flex items-center gap-1.5 text-[10px] text-white/70">
            <span>{formatYear(item.year, item.endYear)}</span>
            {item.runtimeMinutes ? (
              <>
                <span>·</span>
                <span>{formatRuntime(item.runtimeMinutes)}</span>
              </>
            ) : null}
          </div>
          {libraryItem?.kind === 'series' && libraryItem.episodesTotal ? (
            <div className="mt-1 text-[10px] text-white/60">
              {libraryItem.episodesWatched}/{libraryItem.episodesTotal} episodes
            </div>
          ) : null}
          {addError && (
            <div className="mt-2 rounded-md border border-crimson/40 bg-crimson/15 px-2 py-1 text-[10px] text-crimson">
              {addError}
            </div>
          )}
          <div className="mt-2 flex gap-1.5">
            {!libraryItem && (
              <>
                <button
                  onClick={e => handleQuickAdd(e, 'completed')}
                  disabled={adding}
                  className="flex-1 rounded-md border border-gold/50 bg-gold/20 px-2 py-1 text-[10px] font-semibold text-gold backdrop-blur transition hover:bg-gold/35 disabled:opacity-50"
                >
                  Watched
                </button>
                <button
                  onClick={e => handleQuickAdd(e, 'planned')}
                  disabled={adding}
                  className="flex-1 rounded-md border border-white/20 bg-white/10 px-2 py-1 text-[10px] font-semibold text-white backdrop-blur transition hover:bg-white/20 disabled:opacity-50"
                >
                  Plan
                </button>
              </>
            )}
          </div>
        </div>

        {/* Status badge — coloured and labelled from the live palette. */}
        {showStatus && libraryItem && (
          <div
            style={reduceMotion ? undefined : { transform: 'translateZ(36px)' }}
            className={cn(
              'absolute left-2 top-2 rounded-full border px-2 py-0.5 text-[9.5px] font-semibold backdrop-blur',
              statusColorClass(statusDef?.color)
            )}
          >
            {statusDef?.label ?? libraryItem.status}
          </div>
        )}

        {/* Reading progress stays visible without hovering — the poster rows
            now answer "how far in am I?" at a glance. */}
        {libraryItem?.kind === 'series' && progress != null && (
          <div className="absolute inset-x-0 bottom-0 z-20 h-[3px] bg-black/60">
            <div
              className="h-full bg-gradient-to-r from-gold-dim to-gold transition-all duration-500"
              style={{ width: `${progress * 100}%` }}
            />
          </div>
        )}

        {/* Rating chip */}
        {libraryItem?.rating ? (
          <div
            style={reduceMotion ? undefined : { transform: 'translateZ(36px)' }}
            className="absolute right-2 top-2 flex items-center gap-0.5 rounded-full border border-gold/40 bg-black/55 px-1.5 py-0.5 text-[9.5px] font-bold text-gold backdrop-blur"
          >
            <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2.5l2.9 6.0 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z" />
            </svg>
            {libraryItem.rating}
          </div>
        ) : null}
      </div>
    </motion.div>
  )
}

const PosterCard = memo(PosterCardImpl)
export default PosterCard
