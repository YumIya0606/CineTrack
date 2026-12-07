import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/*
 * Completion and rewatch history:
 *  - completing twice must edit the existing completion, not clone it
 *  - editing a viewing must move library.watchedAt
 *  - deleting history must repair the count and last-watched date
 *  - completing a series must still back-fill episode progress
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cinetrack-viewings-'))

vi.mock('electron', () => ({
  app: { getPath: () => dataDir },
  ipcMain: { handle: () => undefined },
  BrowserWindow: class {},
  session: { defaultSession: { webRequest: { onBeforeRequest: () => undefined } } }
}))

let db: ReturnType<typeof import('./index').getDb>
let catalog: typeof import('./schema').catalog
let library: typeof import('./schema').library
let eq: typeof import('drizzle-orm').eq
let addToLibrary: typeof import('./queries').addToLibrary
let logViewing: typeof import('./viewings').logViewing
let listViewings: typeof import('./viewings').listViewings
let setCompletion: typeof import('./viewings').setCompletion
let updateViewing: typeof import('./viewings').updateViewing
let deleteViewing: typeof import('./viewings').deleteViewing

beforeAll(async () => {
  const { initDatabase, getDb } = await import('./index')
  initDatabase()
  db = getDb()
  ;({ catalog, library } = await import('./schema'))
  ;({ eq } = await import('drizzle-orm'))
  ;({ addToLibrary } = await import('./queries'))
  ;({ logViewing, listViewings, setCompletion, updateViewing, deleteViewing } = await import(
    './viewings'
  ))
})

afterAll(async () => {
  const { closeDatabase } = await import('./index')
  closeDatabase()
  rmSync(dataDir, { recursive: true, force: true })
})

function seedTitle(title: string, kind: 'movie' | 'series' = 'movie') {
  return db
    .insert(catalog)
    .values({ title, kind, year: 2020, runtimeMinutes: kind === 'series' ? 45 : 120 })
    .returning()
    .get()!.id
}

describe('setCompletion', () => {
  it('edits one completion instead of cloning it when clicked again', () => {
    const catalogId = seedTitle('Repeated Completion')
    const row = addToLibrary(catalogId, 'watching')
    setCompletion(row.libraryId, '2024-01-01T12:00:00.000Z')
    setCompletion(row.libraryId, '2024-02-02T12:00:00.000Z')

    const saved = db.select().from(library).where(eq(library.id, row.libraryId)).get()!
    const viewings = listViewings(row.libraryId)
    expect(saved.status).toBe('completed')
    expect(saved.watchedAt).toBe('2024-02-02T12:00:00.000Z')
    expect(viewings).toHaveLength(1)
    expect(viewings[0]!.watchedAt).toBe('2024-02-02T12:00:00.000Z')
  })

  it('back-fills episode progress for a series', () => {
    const catalogId = seedTitle('Completed Series', 'series')
    const row = addToLibrary(catalogId, 'planned', { episodesTotal: 10, seasonsTotal: 2 })
    setCompletion(row.libraryId, '2024-03-03T12:00:00.000Z')

    const saved = db.select().from(library).where(eq(library.id, row.libraryId)).get()!
    expect(saved.episodesWatched).toBe(10)
    expect(saved.seasonsTotal).toBe(2)
    expect(saved.watchedAt).toBe('2024-03-03T12:00:00.000Z')
  })
})

describe('viewing history', () => {
  it('edits a date and moves last-watched to the newest entry', () => {
    const catalogId = seedTitle('Editable Viewing')
    const row = addToLibrary(catalogId, 'completed')
    logViewing(row.libraryId, '2024-01-01T12:00:00.000Z')
    logViewing(row.libraryId, '2024-05-05T12:00:00.000Z')

    const before = listViewings(row.libraryId)
    updateViewing(before[1]!.id, '2024-09-09T12:00:00.000Z')

    const after = listViewings(row.libraryId)
    const saved = db.select().from(library).where(eq(library.id, row.libraryId)).get()!
    expect(after[0]!.watchedAt).toBe('2024-09-09T12:00:00.000Z')
    expect(saved.watchedAt).toBe('2024-09-09T12:00:00.000Z')
  })

  it('deletes an entry and repairs the latest date and count', () => {
    const catalogId = seedTitle('Deletable Viewing')
    const row = addToLibrary(catalogId, 'completed')
    logViewing(row.libraryId, '2024-01-01T12:00:00.000Z')
    logViewing(row.libraryId, '2024-05-05T12:00:00.000Z')
    logViewing(row.libraryId, '2024-09-09T12:00:00.000Z')

    deleteViewing(listViewings(row.libraryId)[0]!.id)

    const after = listViewings(row.libraryId)
    const saved = db.select().from(library).where(eq(library.id, row.libraryId)).get()!
    expect(after).toHaveLength(2)
    expect(after[0]!.watchedAt).toBe('2024-05-05T12:00:00.000Z')
    expect(saved.watchedAt).toBe('2024-05-05T12:00:00.000Z')
    expect(saved.playCount).toBe(2)
  })
})
