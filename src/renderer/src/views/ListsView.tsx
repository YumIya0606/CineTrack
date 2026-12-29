import { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useCollections, useUI } from '../store'
import { api } from '../lib/api'
import { cn } from '../lib/utils'
import PosterCard from '../components/PosterCard'
import ConfirmDialog from '../components/ConfirmDialog'
import { catalogKey } from '@shared/utils'
import type { CatalogItem, Collection } from '@shared/types'

export default function ListsView() {
  const collections = useCollections(s => s.collections)
  const loadCollections = useCollections(s => s.loadCollections)
  const createCollection = useCollections(s => s.createCollection)
  const deleteCollection = useCollections(s => s.deleteCollection)
  const renameCollection = useCollections(s => s.renameCollection)
  // Membership can change from the detail panel while this tab sits in the
  // background — refetch when it does.
  const itemsVersion = useCollections(s => s.itemsVersion)
  const setCommandOpen = useUI(s => s.setCommandOpen)

  const [activeId, setActiveId] = useState<number | null>(null)
  const [items, setItems] = useState<CatalogItem[]>([])
  const [itemsLoading, setItemsLoading] = useState(false)
  /**
   * A failed shelf fetch used to become an empty list, so a connection problem
   * told the user their shelf was empty and to start adding titles that were
   * already there.
   */
  const [itemsError, setItemsError] = useState<string | null>(null)
  /** Bumped by the Retry button to re-run the shelf fetch. */
  const [reloadKey, setReloadKey] = useState(0)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Collection | null>(null)

  useEffect(() => {
    loadCollections()
  }, [loadCollections])

  useEffect(() => {
    if (collections.length && activeId === null) setActiveId(collections[0]!.id)
  }, [collections, activeId])

  useEffect(() => {
    if (activeId === null) {
      setItems([])
      return
    }
    // Without this the previous shelf's grid stayed on screen while the new
    // one loaded, and an out-of-order response could permanently attribute
    // the wrong titles to the selected shelf.
    let cancelled = false
    setItemsLoading(true)
    setItemsError(null)
    api.collections
      .items(activeId)
      .then(res => {
        if (!cancelled) setItems(res)
      })
      .catch((e: Error) => {
        if (cancelled) return
        setItems([])
        setItemsError(e.message)
      })
      .finally(() => {
        if (!cancelled) setItemsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeId, itemsVersion, reloadKey])

  const handleCreate = async () => {
    const name = newName.trim()
    if (!name) return
    await createCollection(name, newDesc.trim() || null)
    setNewName('')
    setNewDesc('')
    setCreating(false)
  }

  const active = collections.find(c => c.id === activeId)

  return (
    <div className="min-h-full px-8 py-7">
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
        className="mb-6 flex items-end justify-between"
      >
        <div>
          <h1 className="font-display text-3xl font-bold text-ink">Your lists</h1>
          <p className="mt-1.5 text-sm text-ink-soft">
            {collections.length} {collections.length === 1 ? 'shelf' : 'shelves'} for
            recommendations, moods, and marathons
          </p>
        </div>
        <button
          onClick={() => setCreating(true)}
          className="flex items-center gap-2 rounded-xl border border-gold/40 bg-gold/10 px-4 py-2 text-sm font-semibold text-gold transition hover:bg-gold/20"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 5v14M5 12h14"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </svg>
          New list
        </button>
      </motion.div>

      <AnimatePresence>
        {creating && (
          <motion.div
            initial={{ opacity: 0, height: 0, marginBottom: 0 }}
            animate={{ opacity: 1, height: 'auto', marginBottom: 24 }}
            exit={{ opacity: 0, height: 0, marginBottom: 0 }}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-3 rounded-2xl border border-gold/30 bg-gold/[0.04] p-4">
              <input
                autoFocus
                value={newName}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleCreate()}
                placeholder="List name (e.g. Best of 2026)"
                className="no-drag w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-dim focus:border-gold focus:outline-none"
              />
              <input
                value={newDesc}
                onChange={e => setNewDesc(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleCreate()}
                placeholder="Description (optional)"
                className="no-drag w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-dim focus:border-gold focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setCreating(false)}
                  className="rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-ink-soft transition hover:text-ink"
                >
                  Cancel
                </button>
                <button
                  onClick={handleCreate}
                  className="rounded-lg border border-gold bg-gold px-3.5 py-2 text-xs font-semibold text-canvas transition hover:bg-gold-soft"
                >
                  Create list
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {collections.length === 0 ? (
        <div className="flex flex-col items-center gap-4 rounded-3xl border border-dashed border-line bg-surface/40 px-8 py-16 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-line bg-surface-2">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" className="text-ink-dim">
              <path
                d="M4 4h6l2 2h8v12a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1z"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <div>
            <h3 className="font-display text-lg font-bold text-ink">No lists yet</h3>
            <p className="mx-auto mt-1.5 max-w-sm text-sm text-ink-soft">
              Shelves group titles however you like — “Comfort movies”, “To show a friend”, “Best
              endings”. Create one, then add titles from any poster.
            </p>
          </div>
          <button
            onClick={() => setCreating(true)}
            className="rounded-xl border border-gold bg-gold/15 px-4 py-2 text-sm font-semibold text-gold transition hover:bg-gold/25"
          >
            Create your first list
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2.5">
          {collections.map(c => (
            <CollectionChip
              key={c.id}
              collection={c}
              active={c.id === activeId}
              onClick={() => setActiveId(c.id)}
              onRename={name => renameCollection(c.id, name, c.description ?? null)}
              onDelete={() => setDeleteTarget(c)}
            />
          ))}
        </div>
      )}

      {active && (
        <div className="mt-7">
          {/* Don't show the previous shelf's titles (or its empty state) while
              the newly-selected shelf is still loading. */}
          {itemsLoading ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
              {Array.from({ length: 12 }).map((_, i) => (
                <div
                  key={i}
                  className="aspect-[2/3] animate-pulse rounded-xl border border-line bg-surface-2"
                />
              ))}
            </div>
          ) : items.length > 0 ? (
            <>
              {active.description && (
                <p className="mb-4 text-sm text-ink-soft">{active.description}</p>
              )}
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {items.map((item, i) => (
                  <PosterCard
                    key={catalogKey(item)}
                    item={item}
                    index={i}
                    className="w-full"
                    showStatus={false}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="rounded-3xl border border-dashed border-line bg-surface/40 px-8 py-14 text-center">
              {itemsError ? (
                <>
                  <p className="text-sm text-crimson">Couldn’t load this shelf — {itemsError}</p>
                  <button
                    onClick={() => setReloadKey(k => k + 1)}
                    className="mt-4 rounded-xl border border-crimson/40 bg-crimson/10 px-4 py-2 text-sm font-semibold text-crimson transition hover:bg-crimson/20"
                  >
                    Retry
                  </button>
                </>
              ) : (
                <p className="text-sm text-ink-soft">
                  This shelf is empty. Open any title and use{' '}
                  <span className="font-medium text-gold">Add to list</span>, or search for one.
                </p>
              )}
              {!itemsError && (
                <button
                  onClick={() => setCommandOpen(true)}
                  className="mt-4 rounded-xl border border-gold bg-gold/15 px-4 py-2 text-sm font-semibold text-gold transition hover:bg-gold/25"
                >
                  Find titles
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`Delete “${deleteTarget?.name ?? ''}”?`}
        body="The titles stay in your library — only the shelf and its grouping are removed. This cannot be undone."
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return
          const id = deleteTarget.id
          setDeleteTarget(null)
          await deleteCollection(id)
          if (activeId === id) setActiveId(null)
        }}
      />
    </div>
  )
}

function CollectionChip({
  collection,
  active,
  onClick,
  onRename,
  onDelete
}: {
  collection: Collection
  active: boolean
  onClick: () => void
  onRename: (name: string) => Promise<void>
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(collection.name)
  const [error, setError] = useState<string | null>(null)

  const commit = async () => {
    const name = draft.trim()
    if (!name || name === collection.name) {
      setEditing(false)
      setDraft(collection.name)
      return
    }
    try {
      await onRename(name)
      setEditing(false)
    } catch (e) {
      setError((e as Error)?.message || 'Could not rename that list')
    }
  }

  if (editing) {
    return (
      <div className="flex items-center gap-1.5 rounded-full border border-gold bg-gold/15 px-2.5 py-1.5">
        <input
          autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') void commit()
            if (e.key === 'Escape') {
              setEditing(false)
              setDraft(collection.name)
            }
          }}
          className="w-32 rounded bg-transparent text-sm font-medium text-ink focus:outline-none"
        />
        <button
          onClick={() => void commit()}
          title="Save name"
          className="text-[11px] font-semibold text-gold"
        >
          Save
        </button>
        {error && <span className="text-[10px] text-crimson">{error}</span>}
      </div>
    )
  }

  return (
    <div
      className={cn(
        'group relative flex items-center gap-2 rounded-full border px-4 py-2 transition',
        active
          ? 'border-gold bg-gold/15 text-gold'
          : 'border-line bg-surface/60 text-ink-soft hover:border-gold/40 hover:text-ink'
      )}
    >
      <button onClick={onClick} className="flex items-center gap-2 text-sm font-medium">
        {collection.name}
        <span
          className={cn(
            'rounded-full px-1.5 py-0.5 text-[10px] font-bold',
            active ? 'bg-gold/20 text-gold' : 'bg-surface-3 text-ink-dim'
          )}
        >
          {collection.itemCount}
        </span>
      </button>
      <button
        onClick={() => {
          setDraft(collection.name)
          setEditing(true)
        }}
        title="Rename list"
        className="opacity-0 transition group-hover:opacity-100"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          className="text-ink-dim hover:text-gold"
        >
          <path
            d="M4 20h4L20 8l-4-4L4 16v4z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <button
        onClick={onDelete}
        title="Delete list"
        className="opacity-0 transition group-hover:opacity-100"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          className="text-ink-dim hover:text-crimson-soft"
        >
          <path
            d="M6 6L18 18M18 6L6 18"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  )
}
