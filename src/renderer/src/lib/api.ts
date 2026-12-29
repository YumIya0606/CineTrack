import type {
  CatalogItem,
  LibraryItem,
  Stats,
  tmdbConfig,
  WatchStatus,
  EpisodeLog,
  LiveDetails,
  MediaKind,
  VideoInfo,
  WatchProviders,
  SeasonInfo,
  DiscoverFilters,
  DiscoverPage,
  Genre,
  Collection,
  ViewingEntry,
  NotificationItem,
  BulkAddOptions,
  BulkAddResult,
  BackfillResult,
  BackupStatus,
  BoardFilters,
  BoardSort,
  BoardResult,
  StatusDef,
  PersonDetails,
  CollectionDetails,
  TrendingPerson,
  KeywordPage,
  StudioPage,
  EpisodeCredits,
  PersonSearchResult,
  CollectionSearchResult
} from '@shared/types'

/** A subtitle release offered for a title. */
export interface SubtitleCandidate {
  id: string
  release: string
  format: string
  language: string
  languageCode: string
  downloads: number
  hearingImpaired: boolean
  provider: string
  /** Carried to download so a season pack can yield the right episode. */
  season?: number | null
  episode?: number | null
}

export interface SubtitleCue {
  start: number
  end: number
  text: string
}

export interface SubtitleTrack {
  key: string
  language: string
  languageCode: string
  release: string
  /** 'local' when the user imported the file; absent for provider tracks. */
  source?: 'provider' | 'local'
  cues: SubtitleCue[]
}

/** Result of importing a subtitle file from disk (see main/subtitles/local.ts). */
export interface LocalImportResult {
  cancelled: boolean
  error?: string
  track?: SubtitleTrack
  fileName?: string
  cues?: number
  detected?: { season: number | null; episode: number | null; languageCode: string | null }
  mismatch?: boolean
}

/** A subtitle source, plus whether the user has finished configuring it. */
export interface SubtitleProviderInfo {
  id: string
  label: string
  blurb: string
  configured: boolean
}

/** Per-provider outcome of one search, so failures can be shown, not hidden. */
export interface SubtitleProviderReport {
  id: string
  label: string
  ok: boolean
  count: number
  error: string | null
}

export interface SubtitleSearchResult {
  candidates: SubtitleCandidate[]
  providers: SubtitleProviderReport[]
  nothingConfigured: boolean
}

/** Payload for creating a custom status. */
export interface CreateStatusInput {
  label: string
  color: string
  countsTowardWatchTime: boolean
  derivable: boolean
}

/**
 * The renderer talks to the main process exclusively through this bridge.
 * `window.api` is exposed by the sandboxed preload via contextBridge.
 */

export interface CineTrackApi {
  catalog: {
    search: (q: string, limit?: number) => Promise<CatalogItem[]>
    get: (id: number) => Promise<CatalogItem | null>
    trending: () => Promise<CatalogItem[]>
    ensure: (item: CatalogItem) => Promise<CatalogItem>
  }
  library: {
    list: () => Promise<LibraryItem[]>
    add: (catalogId: number, status: WatchStatus) => Promise<LibraryItem>
    update: (
      libraryId: number,
      patch: Partial<
        Pick<
          LibraryItem,
          'status' | 'rating' | 'notes' | 'watchedAt' | 'episodesTotal' | 'seasonsTotal' | 'episodesRuntime'
        >
      >
    ) => Promise<void>
    remove: (libraryId: number) => Promise<void>
    logEpisode: (libraryId: number, season: number, episode: number) => Promise<EpisodeLog>
    episodes: (libraryId: number) => Promise<EpisodeLog[]>
    importImdb: () => Promise<{ imported: number; skipped: number }>
    logViewing: (libraryId: number, watchedAt?: string) => Promise<void>
    viewings: (libraryId: number) => Promise<ViewingEntry[]>
    setCompletion: (libraryId: number, watchedAt: string) => Promise<void>
    updateViewing: (viewingId: number, watchedAt: string) => Promise<void>
    deleteViewing: (viewingId: number) => Promise<void>
    bulkAdd: (
      items: CatalogItem[],
      status: WatchStatus,
      opts?: BulkAddOptions
    ) => Promise<BulkAddResult>
    backfill: () => Promise<BackfillResult>
    board: (filters: BoardFilters, sort?: BoardSort) => Promise<BoardResult>
  }
  statuses: {
    list: () => Promise<StatusDef[]>
    rows: () => Promise<StatusDef[]>
    create: (input: CreateStatusInput) => Promise<StatusDef>
    update: (
      id: number,
      patch: Partial<
        Pick<StatusDef, 'label' | 'color' | 'countsTowardWatchTime' | 'derivable' | 'position'>
      >
    ) => Promise<StatusDef[]>
    remove: (id: number) => Promise<{ reassigned: number; statuses: StatusDef[] }>
    reorder: (order: { id: number; position: number }[]) => Promise<StatusDef[]>
  }
  stats: {
    get: () => Promise<Stats>
  }
  settings: {
    get: <T>(key: string) => Promise<T | null>
    set: <T>(key: string, value: T) => Promise<void>
  }
  player: {
    /** Absolute file:// URL of the preload injected into the provider webview. */
    webviewPreload: string
    /** Fires when the embed settles a media request; the clock runs on these. */
    onMediaActivity: (cb: (e: { url: string; at: number }) => void) => () => void
  }
  tmdb: {
    status: () => Promise<tmdbConfig>
    search: (q: string, kind?: MediaKind) => Promise<CatalogItem[]>
    trending: () => Promise<CatalogItem[]>
    details: (tmdbId: number, kind: MediaKind) => Promise<LiveDetails>
    trailer: (tmdbId: number, kind: MediaKind) => Promise<VideoInfo | null>
    providers: (tmdbId: number, kind: MediaKind) => Promise<WatchProviders>
    season: (tmdbId: number, season: number) => Promise<SeasonInfo>
    discover: (filters: DiscoverFilters, page?: number) => Promise<DiscoverPage>
    genres: () => Promise<Record<MediaKind, Genre[]>>
    trendingBy: (
      mediaType: 'movie' | 'tv' | 'all',
      window: 'day' | 'week'
    ) => Promise<CatalogItem[]>
    topRated: (kind: MediaKind) => Promise<CatalogItem[]>
    nowPlaying: () => Promise<CatalogItem[]>
    upcoming: () => Promise<CatalogItem[]>
    onTheAir: () => Promise<CatalogItem[]>
    airingToday: () => Promise<CatalogItem[]>
    popular: (kind: MediaKind) => Promise<CatalogItem[]>
    trendingPeople: (window: 'day' | 'week') => Promise<TrendingPerson[]>
    keywordPage: (id: number) => Promise<KeywordPage>
    studioPage: (id: number, kind: 'company' | 'network') => Promise<StudioPage>
    episodeCredits: (tvId: number, season: number, episode: number) => Promise<EpisodeCredits>
    searchPeople: (q: string) => Promise<PersonSearchResult[]>
    searchCollections: (q: string) => Promise<CollectionSearchResult[]>
    person: (id: number) => Promise<PersonDetails>
    collection: (id: number) => Promise<CollectionDetails>
    findImdb: (imdbId: string) => Promise<{ movieId: number | null; tvId: number | null }>
    episodeGroups: (
      tvId: number
    ) => Promise<{ id: number; name: string; description: string | null; type: number; groupCount: number }[]>
  }
  subtitles: {
    search: (
      tmdbId: number,
      kind: MediaKind,
      imdbId: string | null,
      season?: number | null,
      episode?: number | null,
      languageCode?: string,
      providers?: string[]
    ) => Promise<SubtitleSearchResult>
    load: (
      candidate: SubtitleCandidate,
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null
    ) => Promise<SubtitleTrack>
    remove: (
      tmdbId: number,
      kind: MediaKind,
      languageCode: string,
      season?: number | null,
      episode?: number | null
    ) => Promise<{ removed: boolean; key: string }>
    cached: (
      tmdbId: number,
      kind: MediaKind,
      languageCode: string,
      season?: number | null,
      episode?: number | null
    ) => Promise<SubtitleTrack | null>
    stats: () => Promise<{ files: number; bytes: number }>
    clear: () => Promise<{ files: number }>
    providers: () => Promise<SubtitleProviderInfo[]>
    /** Opens the OS file picker, parses the file and caches it as a track. */
    import: (
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null,
      languageCode?: string
    ) => Promise<LocalImportResult>
    /** Same, for a path already known (verification harnesses, drag-and-drop). */
    importPath: (
      filePath: string,
      tmdbId: number,
      kind: MediaKind,
      season?: number | null,
      episode?: number | null,
      languageCode?: string
    ) => Promise<LocalImportResult>
  }
  collections: {
    list: () => Promise<Collection[]>
    create: (name: string, description: string | null) => Promise<Collection>
    rename: (id: number, name: string, description: string | null) => Promise<void>
    delete: (id: number) => Promise<void>
    items: (id: number) => Promise<CatalogItem[]>
    add: (collectionId: number, item: CatalogItem) => Promise<void>
    remove: (collectionId: number, catalogId: number) => Promise<void>
    containing: (catalogId: number) => Promise<number[]>
  }
  notifications: {
    list: () => Promise<NotificationItem[]>
    dismiss: (id: number) => Promise<void>
    check: () => Promise<NotificationItem[]>
  }
  backup: {
    export: (passphrase: string) => Promise<{ path: string; size: number }>
    import: (passphrase: string) => Promise<{ size: number }>
    setFolder: () => Promise<string | null>
    status: () => Promise<BackupStatus>
    setOnExit: (on: boolean) => Promise<void>
    auto: (passphrase: string) => Promise<{ path: string; size: number }>
  }
  app: {
    openDataDir: () => Promise<void>
    version: () => Promise<string>
  }
  win: {
    minimize: () => Promise<void>
    toggleMaximize: () => Promise<boolean>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
    setFullscreen: (on: boolean) => Promise<boolean>
    onMaximizedChange: (cb: (maximized: boolean) => void) => () => void
  },
  adblock: {
    set: (on: boolean) => Promise<void>
    status: () => Promise<boolean>
  }
}

declare global {
  interface Window {
    api: CineTrackApi
  }
}

export const api: CineTrackApi = window.api
