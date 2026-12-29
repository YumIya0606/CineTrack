import { getDb } from './index'
import { library, viewingLog } from './schema'
import { eq, desc, sql } from 'drizzle-orm'
import { updateLibrary } from './queries'
import type { ViewingEntry } from '@shared/types'

/**
 * Records one viewing of a library title — the basis of rewatch counts.
 *
 * play_count is kept in step here: it was pinned at its DEFAULT 1 forever,
 * so the column and the viewing log disagreed about how many times a title
 * had been watched.
 */
export function logViewing(libraryId: number, watchedAt = new Date().toISOString()): void {
  const db = getDb()
  // Drizzle's better-sqlite3 transaction() executes the callback immediately and
  // returns its result — it is not the raw driver's "returns a callable" form.
  db.transaction(() => {
    db.insert(viewingLog).values({ libraryId, watchedAt }).run()
    db.update(library)
      .set({ playCount: sql`${library.playCount} + 1` })
      .where(eq(library.id, libraryId))
      .run()
  })
}

export function listViewings(libraryId: number): ViewingEntry[] {
  const db = getDb()
  return db
    .select({ id: viewingLog.id, watchedAt: viewingLog.watchedAt })
    .from(viewingLog)
    .where(eq(viewingLog.libraryId, libraryId))
    .orderBy(desc(viewingLog.watchedAt))
    .all()
}

export function viewingsCount(libraryId: number): number {
  const db = getDb()
  // COUNT(*) in SQL: the old version selected every row of the history and
  // counted them in JS, which on a long log reads the whole table for a badge.
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(viewingLog)
    .where(eq(viewingLog.libraryId, libraryId))
    .get()
  return row?.count ?? 0
}


/**
 * Marks a title completed and keeps the viewing log consistent.
 *
 * Completing from the UI used to insert a brand-new viewing every time, so
 * re-clicking Completed just to correct the date inflated the rewatch count and
 * left duplicate history rows. A second completion is now an edit of the most
 * recent completion; using "Log a viewing" is what adds another entry.
 */
export function setCompletion(libraryId: number, watchedAt: string): void {
  const db = getDb()
  db.transaction(() => {
    const current = db.select().from(library).where(eq(library.id, libraryId)).get()
    if (!current) throw new Error('Title is not in the library.')
    const latest = db
      .select()
      .from(viewingLog)
      .where(eq(viewingLog.libraryId, libraryId))
      .orderBy(desc(viewingLog.watchedAt), desc(viewingLog.id))
      .limit(1)
      .get()

    // updateLibrary also handles the series episode back-fill and pins the
    // status so the progress engine cannot undo a deliberate completion.
    updateLibrary(libraryId, { status: 'completed', watchedAt }, true)

    if (current.status === 'completed' && latest) {
      db.update(viewingLog).set({ watchedAt }).where(eq(viewingLog.id, latest.id)).run()
      db.update(library)
        .set({ watchedAt, updatedAt: new Date().toISOString() })
        .where(eq(library.id, libraryId))
        .run()
      return
    }

    db.insert(viewingLog).values({ libraryId, watchedAt }).run()
    db.update(library)
      .set({ playCount: sql`${library.playCount} + 1` })
      .where(eq(library.id, libraryId))
      .run()
  })
}

/** Edits one completion date and keeps "last watched" pointing at the newest. */
export function updateViewing(viewingId: number, watchedAt: string): void {
  const db = getDb()
  db.transaction(() => {
    const row = db.select().from(viewingLog).where(eq(viewingLog.id, viewingId)).get()
    if (!row) return
    db.update(viewingLog).set({ watchedAt }).where(eq(viewingLog.id, viewingId)).run()
    const latest = db
      .select({ watchedAt: viewingLog.watchedAt })
      .from(viewingLog)
      .where(eq(viewingLog.libraryId, row.libraryId))
      .orderBy(desc(viewingLog.watchedAt), desc(viewingLog.id))
      .limit(1)
      .get()
    db.update(library)
      .set({ watchedAt: latest?.watchedAt ?? null, updatedAt: new Date().toISOString() })
      .where(eq(library.id, row.libraryId))
      .run()
  })
}

/** Removes one history entry, then repairs the count and last-watched date. */
export function deleteViewing(viewingId: number): void {
  const db = getDb()
  db.transaction(() => {
    const row = db.select().from(viewingLog).where(eq(viewingLog.id, viewingId)).get()
    if (!row) return
    db.delete(viewingLog).where(eq(viewingLog.id, viewingId)).run()
    const latest = db
      .select({ watchedAt: viewingLog.watchedAt })
      .from(viewingLog)
      .where(eq(viewingLog.libraryId, row.libraryId))
      .orderBy(desc(viewingLog.watchedAt), desc(viewingLog.id))
      .limit(1)
      .get()
    const remaining = db
      .select({ count: sql<number>`count(*)` })
      .from(viewingLog)
      .where(eq(viewingLog.libraryId, row.libraryId))
      .get()
    db.update(library)
      .set({
        watchedAt: latest?.watchedAt ?? null,
        playCount: Math.max(1, remaining?.count ?? 0),
        updatedAt: new Date().toISOString()
      })
      .where(eq(library.id, row.libraryId))
      .run()
  })
}
