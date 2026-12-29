import { ipcMain, dialog, shell, app, BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { pathToFileURL } from 'url'
import { IPC } from '@shared/ipc'
import type {
  MediaKind,
  WatchStatus,
  DiscoverFilters,
  Collection,
  NotificationItem
} from '@shared/types'
import { getDataDir } from '../db'
import {
  searchCatalog,
  getCatalogItem,
  getTrending,
  ensureCatalogItem,
  listLibrary,
  addToLibrary,
  updateLibrary,
  removeFromLibrary,
  logEpisode,
  listEpisodes,
  getStats,
  getSetting,
  setSetting
} from '../db/queries'
import {
  getTmdbConfig,
  searchTmdb,
  trendingTmdb,
  detailsTmdb,
  tmdbToCatalog,
  trailerTmdb,
  watchProvidersTmdb,
  seasonTmdb,
  discoverTmdb,
  genresTmdb,
  trendingByTmdb,
  topRatedTmdb,
  nowPlayingTmdb,
  upcomingTmdb,
  onTheAirTmdb,
  airingTodayTmdb,
  popularTmdb,
  trendingPeopleTmdb,
  keywordTmdb,
  keywordTitlesTmdb,
  studioTmdb,
  studioTitlesTmdb,
  episodeCreditsTmdb,
  searchPeopleTmdb,
  searchCollectionsTmdb,
  personTmdb,
  collectionTmdb,
  findByImdbTmdb,
  episodeGroupsTmdb
} from '../tmdb/client'
import {
  searchSubtitles,
  loadSubtitle,
  readCachedTrack,
  deleteCachedTrack,
  subtitleCacheKey,
  cacheStats,
  clearSubtitleCache,
  providerStatus
} from '../subtitles/client'
import type { SubtitleCandidate } from '../subtitles/client'
import { importLocalSubtitle } from '../subtitles/local'
import type { LiveDetails, CatalogItem } from '@shared/types'
import {
  listCollections,
  createCollection,
  renameCollection,
  deleteCollection,
  listCollectionItems,
  addToCollection,
  removeFromCollection,
  collectionsForItem
} from '../db/collections'
import {
  logViewing,
  listViewings,
  setCompletion,
  updateViewing,
  deleteViewing
} from '../db/viewings'
import { bulkAddToLibrary, backfillRuntimes, enrichCatalogRow, enrichForLibraryRow } from '../db/bulk'
import { queryBoard } from '../db/board'
import {
  listStatuses,
  listStatusRows,
  createStatus,
  updateStatus,
  deleteStatus,
  reorderStatuses
} from '../db/statuses'
import type { CreateStatusInput } from '../db/statuses'
import { setAdBlockerEnabled, isAdBlockerEnabled } from '../adblock'
import {
  listPendingNotifications,
  dismissNotification
} from '../db/notifications'
import { checkAndFireNotifications, setNotificationsEnabled } from '../notifications'
import {
  exportBackup,
  importBackup,
  chooseBackupFolder,
  getBackupStatus,
  setBackupOnExit,
  runAutoBackup
} from '../backup'
import type { BulkAddOptions, BoardFilters, BoardSort } from '@shared/types'

/** Logged once so a packaged build can be checked for a resolvable preload. */
let loggedWebviewPreload = false

export function registerIpcHandlers(): void {
  /* ---------- Catalog (local) ---------- */
  ipcMain.handle(IPC.CATALOG_SEARCH, (_e, q: string, limit?: number) => searchCatalog(q, limit))
  ipcMain.handle(IPC.CATALOG_GET, (_e, id: number) => getCatalogItem(id))
  ipcMain.handle(IPC.CATALOG_TRENDING, () => getTrending())
  ipcMain.handle(IPC.CATALOG_ENSURE, (_e, item) => ensureCatalogItem(item))

  /* ---------- Library ---------- */
  ipcMain.handle(IPC.LIBRARY_LIST, () => listLibrary())
  ipcMain.handle(IPC.LIBRARY_ADD, async (_e, catalogId: number, status: WatchStatus) => {
    // Runtimes arrive here: a movie added from a live search has no runtime,
    // and a series needs its episode count. Fetched once, stored on the row.
    const counts = await enrichCatalogRow(catalogId)
    return addToLibrary(catalogId, status, counts)
  })
  ipcMain.handle(
    IPC.LIBRARY_UPDATE,
    async (
      _e,
      libraryId: number,
      patch: Parameters<typeof updateLibrary>[1]
    ) => {
      if (patch.status === 'completed') {
        const counts = await enrichForLibraryRow(libraryId)
        updateLibrary(libraryId, {
          ...patch,
          // Enrichment returns nulls when TMDB is unreachable or the key
          // expired — writing those over the row wiped the episode totals the
          // user could already see. Only fill in what we actually learned.
          ...(counts.episodesTotal != null ? { episodesTotal: counts.episodesTotal } : {}),
          ...(counts.seasonsTotal != null ? { seasonsTotal: counts.seasonsTotal } : {})
        })
        return
      }
      updateLibrary(libraryId, patch)
    }
  )
  ipcMain.handle(IPC.LIBRARY_REMOVE, (_e, libraryId: number) => removeFromLibrary(libraryId))
  ipcMain.handle(
    IPC.LIBRARY_LOG_EPISODE,
    (_e, libraryId: number, season: number, episode: number) =>
      logEpisode(libraryId, season, episode)
  )
  ipcMain.handle(IPC.LIBRARY_EPISODES, (_e, libraryId: number) => listEpisodes(libraryId))

  ipcMain.handle(
    IPC.LIBRARY_BULK_ADD,
    async (_e, items: CatalogItem[], status: WatchStatus, opts?: BulkAddOptions) =>
      bulkAddToLibrary(items, status, opts ?? {})
  )
  ipcMain.handle(IPC.LIBRARY_BACKFILL, async () => backfillRuntimes())
  ipcMain.handle(
    IPC.LIBRARY_BOARD,
    (_e, filters: BoardFilters, sort?: BoardSort) => queryBoard(filters ?? {}, sort ?? 'updated')
  )

  /* ---------- Status palette ---------- */
  ipcMain.handle(IPC.STATUS_LIST, () => listStatuses())
  ipcMain.handle(IPC.STATUS_ROWS, () => listStatusRows())
  ipcMain.handle(IPC.STATUS_CREATE, (_e, input: CreateStatusInput) => createStatus(input))
  ipcMain.handle(IPC.STATUS_UPDATE, (_e, id: number, patch: Parameters<typeof updateStatus>[1]) => {
    updateStatus(id, patch)
    return listStatuses()
  })
  ipcMain.handle(IPC.STATUS_DELETE, (_e, id: number) => {
    const res = deleteStatus(id)
    return { ...res, statuses: listStatuses() }
  })
  ipcMain.handle(IPC.STATUS_REORDER, (_e, order: { id: number; position: number }[]) => {
    reorderStatuses(order)
    return listStatuses()
  })

  ipcMain.handle(IPC.LIBRARY_IMPORT_IMDB, async () => {
    const result = await dialog.showOpenDialog({
      title: 'Import IMDb ratings',
      filters: [{ name: 'IMDb ratings export', extensions: ['csv'] }],
      properties: ['openFile']
    })
    if (result.canceled || !result.filePaths[0]) return { imported: 0, skipped: 0 }
    const { importImdbRatings } = await import('./imdb')
    return importImdbRatings(result.filePaths[0])
  })

  /* ---------- Stats & settings ---------- */
  ipcMain.handle(IPC.STATS_GET, () => getStats())
  ipcMain.handle(IPC.SETTINGS_GET, (_e, key: string) => getSetting(key))
  ipcMain.handle(IPC.SETTINGS_SET, async (_e, key: string, value: unknown) => {
    setSetting(key, value)
    if (key === 'notifications.enabled') setNotificationsEnabled(Boolean(value))
  })

  /* ---------- TMDB ---------- */
  ipcMain.handle(IPC.TMDB_STATUS, () => getTmdbConfig())

  ipcMain.handle(IPC.TMDB_SEARCH, async (_e, q: string, kind?: MediaKind) => {
    if (!getTmdbConfig().connected) return []
    const results = await searchTmdb(q, kind)
    // /search/movie and /search/tv responses omit media_type entirely. Falling
    // back to that missing field classified every series search as a movie.
    return results.map(r =>
      tmdbToCatalog(r, kind ?? ((r.media_type === 'tv' ? 'series' : 'movie') as MediaKind))
    )
  })

  ipcMain.handle(IPC.TMDB_TRENDING, async () => {
    if (!getTmdbConfig().connected) return []
    const results = await trendingTmdb()
    return results.map(r =>
      tmdbToCatalog(r, ((r.media_type === 'tv' ? 'series' : 'movie') as MediaKind))
    )
  })

  ipcMain.handle(IPC.TMDB_DETAILS, async (_e, tmdbId: number, kind: MediaKind) => {
    const d = await detailsTmdb(tmdbId, kind)
    const base = tmdbToCatalog(d, kind)
    const aggregate = d.aggregate_credits
    const aggregateCast =
      kind === 'series' && aggregate?.cast?.length
        ? aggregate.cast
            .slice()
            .sort((a, b) => a.order - b.order)
            .slice(0, 14)
            .map(c => ({
              personId: c.id,
              name: c.name,
              character: c.roles?.[0]?.character ?? null,
              job: null,
              profilePath: c.profile_path,
              episodes: c.total_episode_count
            }))
        : null
    const aggregateCrew =
      kind === 'series' && aggregate?.crew?.length
        ? aggregate.crew
            .filter(c => c.jobs?.some(j => j.job === 'Creator' || j.job === 'Director' || j.job === 'Writer'))
            .slice(0, 6)
            .map(c => ({
              personId: c.id,
              name: c.name,
              character: null,
              job: c.jobs?.find(j => j.job === 'Creator')?.job ?? c.jobs?.[0]?.job ?? c.department,
              profilePath: c.profile_path
            }))
        : null
    const detail: LiveDetails = {
      ...base,
      tagline: d.tagline ?? null,
      seasons: d.number_of_seasons ?? null,
      episodes: d.number_of_episodes ?? null,
      cast:
        aggregateCast ??
        (d.credits?.cast ?? [])
          .sort((a, b) => a.order - b.order)
          .slice(0, 14)
          .map(c => ({
            personId: c.id,
            name: c.name,
            character: c.character,
            job: null,
            profilePath: c.profile_path
          })),
      crew:
        aggregateCrew && aggregateCrew.length > 0
          ? aggregateCrew
          : (d.credits?.crew ?? [])
          .filter(c => c.job === 'Director' || c.job === 'Creator' || c.job === 'Writer')
          .slice(0, 6)
          .map(c => ({
            personId: c.id,
            name: c.name,
            character: null,
            job: c.job,
            profilePath: c.profile_path
          })),
      similar: (d.recommendations?.results?.length ? d.recommendations.results : d.similar?.results ?? [])
        .slice(0, 10)
        .map(r =>
          tmdbToCatalog(r, (r.media_type === 'tv' ? 'series' : 'movie') as MediaKind)
        ),
      // Lets the detail panel link out to the rest of a franchise, which is how
      // people actually consume series: one film at a time, in order.
      collection: d.belongs_to_collection
        ? { id: d.belongs_to_collection.id, name: d.belongs_to_collection.name }
        : null,
      keywords: (d.keywords?.keywords ?? d.keywords?.results ?? []).map(k => ({
        id: k.id,
        name: k.name
      })),
      studios: [
        ...(d.production_companies ?? []).map(c => ({
          id: c.id,
          name: c.name,
          logoPath: c.logo_path ?? null,
          kind: 'company' as const
        })),
        ...(d.networks ?? []).map(n => ({
          id: n.id,
          name: n.name,
          logoPath: n.logo_path ?? null,
          kind: 'network' as const
        }))
      ],
      altTitles: Array.from(
        new Set(
          (d.alternative_titles?.titles ?? d.alternative_titles?.results ?? [])
            .map(t => t.title)
            .filter(t => t && t !== (kind === 'series' ? d.name : d.title))
        )
      ).slice(0, 6)
    }
    return detail
  })

  /* ---------- App ---------- */
  ipcMain.handle(IPC.APP_OPEN_DATA_DIR, async () => {
    // openPath rejects on failure; un-awaited it became an unhandled rejection.
    const err = await shell.openPath(getDataDir()).catch(e => (e as Error).message)
    if (err) console.error('[app] could not open the data folder:', err)
  })
  ipcMain.handle(IPC.APP_VERSION, () => app.getVersion())

  /* ---------- Custom title bar ---------- */

  // The window is frameless (main/window.ts), so the renderer's own title bar
  // has to drive minimise/maximise/close. Everything resolves the window from
  // the sender rather than a captured reference: there is one window today,
  // but a captured reference is the kind of thing that breaks when a second
  // one appears.
  const senderWindow = (event: Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(event.sender)

  ipcMain.handle(IPC.WINDOW_MINIMIZE, event => {
    senderWindow(event)?.minimize()
  })
  ipcMain.handle(IPC.WINDOW_TOGGLE_MAXIMIZE, event => {
    const win = senderWindow(event)
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle(IPC.WINDOW_CLOSE, event => {
    // Same path as the old native close button: window.ts turns this into a
    // hide-to-tray instead of a quit.
    senderWindow(event)?.close()
  })
  ipcMain.handle(IPC.WINDOW_IS_MAXIMIZED, event => senderWindow(event)?.isMaximized() ?? false)
  // The player asks for a real fullscreen when the provider's own fullscreen
  // button is used, so the video covers the taskbar and our title bar too.
  ipcMain.handle(IPC.WINDOW_SET_FULLSCREEN, (event, on: boolean) => {
    const win = senderWindow(event)
    if (!win) return false
    win.setFullScreen(Boolean(on))
    return win.isFullScreen()
  })

  /* ---------- Ad blocker ---------- */
  ipcMain.handle(IPC.ADBLOCK_SET, async (_e, on: boolean) => {
    await setAdBlockerEnabled(on)
  })
  ipcMain.handle(IPC.ADBLOCK_STATUS, () => isAdBlockerEnabled())

  /* ---------- Live enrichment ---------- */
  ipcMain.handle(IPC.TMDB_TRAILER, async (_e, tmdbId: number, kind: MediaKind) => {
    const v = await trailerTmdb(tmdbId, kind)
    return v ? { key: v.key, name: v.name, site: v.site, type: v.type } : null
  })

  ipcMain.handle(IPC.TMDB_PROVIDERS, async (_e, tmdbId: number, kind: MediaKind) =>
    watchProvidersTmdb(tmdbId, kind)
  )

  ipcMain.handle(IPC.TMDB_SEASON, async (_e, tmdbId: number, season: number) =>
    seasonTmdb(tmdbId, season)
  )

  ipcMain.handle(IPC.TMDB_DISCOVER, async (_e, filters: DiscoverFilters, page?: number) => {
    const kind = filters.kind ?? 'movie'
    const data = await discoverTmdb(filters, page ?? 1)
    return {
      page: data.page,
      totalPages: data.totalPages,
      items: data.results.map(r => tmdbToCatalog(r, kind))
    }
  })

  ipcMain.handle(IPC.TMDB_GENRES, async () => genresTmdb())

  /* ---------- TMDB browse rows, people, collections ---------- */
  ipcMain.handle(
    IPC.TMDB_TRENDING_BY,
    async (_e, mediaType: 'movie' | 'tv' | 'all', window: 'day' | 'week') =>
      trendingByTmdb(mediaType, window)
  )
  ipcMain.handle(IPC.TMDB_TOP_RATED, async (_e, kind: MediaKind) => topRatedTmdb(kind))
  ipcMain.handle(IPC.TMDB_NOW_PLAYING, async () => nowPlayingTmdb())
  ipcMain.handle(IPC.TMDB_UPCOMING, async () => upcomingTmdb())
  ipcMain.handle(IPC.TMDB_ON_THE_AIR, async () => onTheAirTmdb())
  ipcMain.handle(IPC.TMDB_AIRING_TODAY, async () => airingTodayTmdb())
  ipcMain.handle(IPC.TMDB_POPULAR, async (_e, kind: MediaKind) => popularTmdb(kind))
  ipcMain.handle(IPC.TMDB_TRENDING_PEOPLE, async (_e, window: 'day' | 'week') =>
    trendingPeopleTmdb(window)
  )
  ipcMain.handle(IPC.TMDB_KEYWORD_PAGE, async (_e, id: number) => {
    const [keyword, items] = await Promise.all([keywordTmdb(id), keywordTitlesTmdb(id)])
    return { id: keyword.id, name: keyword.name, items }
  })
  ipcMain.handle(IPC.TMDB_STUDIO_PAGE, async (_e, id: number, kind: 'company' | 'network') => {
    const [studio, items] = await Promise.all([studioTmdb(id, kind), studioTitlesTmdb(id, kind)])
    return { ...studio, items }
  })
  ipcMain.handle(
    IPC.TMDB_EPISODE_CREDITS,
    async (_e, tvId: number, season: number, episode: number) =>
      episodeCreditsTmdb(tvId, season, episode)
  )
  ipcMain.handle(IPC.TMDB_SEARCH_PEOPLE, async (_e, q: string) => searchPeopleTmdb(q))
  ipcMain.handle(IPC.TMDB_SEARCH_COLLECTIONS, async (_e, q: string) => searchCollectionsTmdb(q))
  ipcMain.handle(IPC.TMDB_PERSON, async (_e, id: number) => {
    const p = await personTmdb(id)
    return {
      id: p.id,
      name: p.name,
      biography: p.biography ?? null,
      birthday: p.birthday ?? null,
      deathday: p.deathday ?? null,
      placeOfBirth: p.place_of_birth ?? null,
      profilePath: p.profile_path ?? null,
      alsoKnownAs: p.also_known_as ?? [],
      credits: p.credits
    }
  })
  ipcMain.handle(IPC.TMDB_COLLECTION, async (_e, id: number) => {
    const c = await collectionTmdb(id)
    return {
      id: c.id,
      name: c.name,
      overview: c.overview,
      posterPath: c.poster_path,
      backdropPath: c.backdrop_path,
      parts: c.parts
    }
  })
  ipcMain.handle(IPC.TMDB_FIND_IMDB, async (_e, imdbId: string) => findByImdbTmdb(imdbId))
  ipcMain.handle(IPC.TMDB_EPISODE_GROUPS, async (_e, tvId: number) => episodeGroupsTmdb(tvId))

  /* ---------- Subtitles ---------- */
  ipcMain.handle(
    IPC.SUBTITLES_SEARCH,
    async (
      _e,
      tmdbId: number,
      kind: MediaKind,
      imdbId: string | null,
      season?: number | null,
      episode?: number | null,
      languageCode?: string,
      providers?: string[]
    ) =>
      searchSubtitles(tmdbId, kind, {
        imdbId,
        season: season ?? null,
        episode: episode ?? null,
        languageCode,
        providers
      })
  )
  ipcMain.handle(
    IPC.SUBTITLES_LOAD,
    async (
      _e,
      candidate: SubtitleCandidate,
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null
    ) => loadSubtitle(candidate, tmdbId, kind, season ?? null, episode ?? null)
  )
  ipcMain.handle(
    IPC.SUBTITLES_CACHED,
    (_e, tmdbId: number, kind: MediaKind, languageCode: string, season?, episode?) =>
      readCachedTrack(subtitleCacheKey(tmdbId, kind, languageCode, season, episode))
  )
  ipcMain.handle(
    IPC.SUBTITLES_DELETE,
    (_e, tmdbId: number, kind: MediaKind, languageCode: string, season?, episode?) => {
      const key = subtitleCacheKey(tmdbId, kind, languageCode, season, episode)
      return { removed: deleteCachedTrack(key), key }
    }
  )
  ipcMain.handle(IPC.SUBTITLES_STATS, () => cacheStats())
  ipcMain.handle(IPC.SUBTITLES_CLEAR, () => clearSubtitleCache())
  ipcMain.handle(IPC.SUBTITLES_PROVIDERS, () => providerStatus())

  /**
   * The preload the provider <webview> must load. Resolved in the main process
   * because the sandboxed preload cannot require('path') or ('url') to work it
   * out for itself, and a webview preload attribute has to be an absolute
   * file:// URL. Sent sync: the renderer needs it before the first paint that
   * contains the webview.
   */
  ipcMain.on('player:webview-preload', event => {
    // Three layouts have to work: a packaged build (asar), `npm run dev`
    // (project root), and a verification harness that imports out/main/index.js
    // from scripts/. app.getAppPath() is only reliable for the first two —
    // under the harness it can point at scripts/, where no out/ exists — so the
    // candidates are tried in order and the first existing file wins.
    // Electron's patched fs resolves a path inside app.asar, which is why the
    // asar candidate needs no special handling.
    const candidates = [
      join(app.getAppPath(), 'out/preload/webview.cjs'),
      join(__dirname, '../preload/webview.cjs'),
      join(process.resourcesPath ?? '', 'app.asar/out/preload/webview.cjs')
    ]
    const found = candidates.find(existsSync)
    const webviewPreload = found ?? candidates[1]!
    if (!loggedWebviewPreload) {
      loggedWebviewPreload = true
      if (found) console.log('[player] webview preload:', webviewPreload)
      else console.warn('[player] webview preload missing; tried:', candidates.join(', '))
    }
    event.returnValue = pathToFileURL(webviewPreload).href
  })

  /**
   * Local subtitle import — the only route for Sinhala, whose sites (baiscope,
   * sinhalasub, cineru) expose no id-keyed API. Two handlers:
   *
   *   SUBTITLES_IMPORT       opens the file picker (the UI's path)
   *   SUBTITLES_IMPORT_PATH  imports a path directly (verification harnesses)
   */
  ipcMain.handle(
    IPC.SUBTITLES_IMPORT,
    async (
      _e,
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null,
      languageCode?: string
    ) => {
      const result = await dialog.showOpenDialog({
        title: 'Import a subtitle file',
        filters: [
          { name: 'Subtitles', extensions: ['srt', 'vtt', 'ass', 'ssa', 'sub', 'smi'] },
          { name: 'Zip archives', extensions: ['zip'] }
        ],
        properties: ['openFile']
      })
      if (result.canceled || !result.filePaths[0]) return { cancelled: true as const }
      try {
        const imported = importLocalSubtitle({
          filePath: result.filePaths[0]!,
          tmdbId,
          kind,
          season: season ?? null,
          episode: episode ?? null,
          languageCode: languageCode ?? 'en'
        })
        return { cancelled: false as const, ...imported }
      } catch (err) {
        return { cancelled: false as const, error: (err as Error).message }
      }
    }
  )

  ipcMain.handle(
    IPC.SUBTITLES_IMPORT_PATH,
    (
      _e,
      filePath: string,
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null,
      languageCode?: string
    ) => {
      // A path-import route with no dialog in front of it is a test seam, and
      // the renderer should never be able to name an arbitrary file to read in
      // a shipped build. The dialog route (SUBTITLES_IMPORT) is the real one.
      if (app.isPackaged) {
        return { cancelled: false as const, error: 'Not available in a packaged build' }
      }
      try {
        return {
          cancelled: false as const,
          ...importLocalSubtitle({
            filePath,
            tmdbId,
            kind,
            season: season ?? null,
            episode: episode ?? null,
            languageCode: languageCode ?? 'en'
          })
        }
      } catch (err) {
        return { cancelled: false as const, error: (err as Error).message }
      }
    }
  )

  /* ---------- Collections (user lists) ---------- */
  ipcMain.handle(IPC.COLLECTION_LIST, (): Collection[] => listCollections())
  ipcMain.handle(IPC.COLLECTION_CREATE, (_e, name: string, description: string | null) =>
    createCollection(name, description)
  )
  ipcMain.handle(
    IPC.COLLECTION_RENAME,
    (_e, id: number, name: string, description: string | null) =>
      renameCollection(id, name, description)
  )
  ipcMain.handle(IPC.COLLECTION_DELETE, (_e, id: number) => deleteCollection(id))
  ipcMain.handle(IPC.COLLECTION_ITEMS, (_e, id: number) => listCollectionItems(id))
  ipcMain.handle(IPC.COLLECTION_ADD, (_e, collectionId: number, item: CatalogItem) => {
    const catalogId = item.id > 0 ? item.id : ensureCatalogItem(item).id
    addToCollection(collectionId, catalogId)
  })
  ipcMain.handle(IPC.COLLECTION_REMOVE, (_e, collectionId: number, catalogId: number) =>
    removeFromCollection(collectionId, catalogId)
  )
  ipcMain.handle(IPC.COLLECTION_MOVE, (_e, catalogId: number) => collectionsForItem(catalogId))

  /* ---------- Rewatch / viewing log ---------- */
  ipcMain.handle(IPC.LIBRARY_LOG_VIEWING, (_e, libraryId: number, watchedAt?: string) =>
    logViewing(libraryId, watchedAt)
  )
  ipcMain.handle(IPC.LIBRARY_VIEWINGS, (_e, libraryId: number) => listViewings(libraryId))
  ipcMain.handle(IPC.LIBRARY_SET_COMPLETION, (_e, libraryId: number, watchedAt: string) =>
    setCompletion(libraryId, watchedAt)
  )
  ipcMain.handle(IPC.LIBRARY_UPDATE_VIEWING, (_e, viewingId: number, watchedAt: string) =>
    updateViewing(viewingId, watchedAt)
  )
  ipcMain.handle(IPC.LIBRARY_DELETE_VIEWING, (_e, viewingId: number) => deleteViewing(viewingId))

  /* ---------- Notifications ---------- */
  ipcMain.handle(IPC.NOTIFICATIONS_LIST, (): NotificationItem[] => listPendingNotifications())
  ipcMain.handle(IPC.NOTIFICATIONS_DISMISS, (_e, id: number) => dismissNotification(id))
  ipcMain.handle(IPC.NOTIFICATIONS_CHECK, async () => checkAndFireNotifications())

  /* ---------- Encrypted backup ---------- */
  ipcMain.handle(IPC.BACKUP_EXPORT, async (_e, passphrase: string) => exportBackup(passphrase))
  ipcMain.handle(IPC.BACKUP_IMPORT, async (_e, passphrase: string) => importBackup(passphrase))
  ipcMain.handle(IPC.BACKUP_SET_FOLDER, async () => chooseBackupFolder())
  ipcMain.handle(IPC.BACKUP_STATUS, () => getBackupStatus())
  ipcMain.handle(IPC.BACKUP_SET_ON_EXIT, (_e, on: boolean) => setBackupOnExit(on))
  // The destination is whatever the user picked through the folder dialog, not
  // a path the renderer sends: runAutoBackup writes a snapshot into that
  // directory and prunes backup-named files from it.
  ipcMain.handle(IPC.BACKUP_AUTO, async (_e, passphrase: string) =>
    runAutoBackup(passphrase, getBackupStatus().folder ?? '')
  )
}
