import { Injectable, NgZone, OnDestroy, Optional } from '@angular/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { Subject, Subscription, distinctUntilChanged, skip } from 'rxjs';
import { Channel } from '../models/channel';
import { DiscoveryRow, HeroItem } from '../models/discovery';
import { TmdbConfigService } from './tmdb-config.service';

export type DiscoveryPipelineStatus = 'idle' | 'loading' | 'success' | 'refreshing' | 'error';

export interface DiscoverySourceInvalidation {
  type: 'refreshed' | 'deleted';
  sourceId?: number;
}

export const HOME_DISCOVERY_SNAPSHOT_VERSION = 2;

export interface HomeDiscoverySnapshot {
  snapshotVersion?: number;
  recommendationSource: 'tmdb';
  tmdbRows: DiscoveryRow[];
  localRows?: DiscoveryRow[];
  masterHeroItems: HeroItem[];
  allRecommended: Channel[];
  allLoadedMovies: Channel[];
  allLoadedSeries: Channel[];
  timestamp: number;
  status: DiscoveryPipelineStatus;
}

export interface ContinueWatchingEntry {
  channel: Channel;
  identity_key: string;
  position_sec: number;
  duration_sec: number;
  progress_percent: number;
  completed: boolean;
  last_watched: number;
  updated_at: number;
  tmdb_id?: number | null;
  is_episode: boolean;
  show_title?: string | null;
  season_number?: number | null;
  episode_number?: number | null;
  next_episode?: Channel | null;
}

@Injectable({
  providedIn: 'root',
})
export class HomeDiscoveryStateService {
  /** Emits whenever new discovery rows or hero items are successfully updated/refreshed */
  public discoveryUpdated$ = new Subject<HomeDiscoverySnapshot>();

  /** Emits whenever underlying source catalogs are refreshed or deleted */
  public sourceDataInvalidated$ = new Subject<DiscoverySourceInvalidation>();

  /** Emits whenever one or more channels or groups are hidden */
  public hiddenItemsRemoved$ = new Subject<{ channelIds: Set<number>; groupIds: Set<number> }>();

  private unlistenSourceRefreshComplete?: UnlistenFn;
  private unlistenSourceDeleted?: UnlistenFn;
  private tmdbConfigSub?: Subscription;

  /** Five-minute freshness TTL for the Home discovery snapshot. */
  public readonly CACHE_TTL_MS = 5 * 60 * 1000;

  /** Stored in-memory snapshot surviving navigation across tabs and routes */
  private snapshot: HomeDiscoverySnapshot | null = null;
  private cachedContinueWatchingEntries: ContinueWatchingEntry[] | null = null;
  private cwDirtyGeneration: number = 0;
  private cwSyncedGeneration: number = 0;

  /** Active banner identity and remaining rotation time survive Home's tab-driven recreation. */
  private activeHeroChannelId?: number;
  private activeHeroRemainingMs?: number;

  /** Fast in-memory cache of resolved catalog matches: `${isTv ? 'tv' : 'mv'}_${tmdbId}` -> Channel */
  private resolvedCatalogMatches: Map<string, Channel> = new Map();

  /** Concurrency & deduplication tracking */
  private inFlightPipelinePromise: Promise<void> | null = null;
  private currentRunId: number = 0;
  private lastSourceKey: string = '';

  constructor(
    private ngZone: NgZone,
    @Optional() private tmdbConfig?: TmdbConfigService,
  ) {
    this.hydrateFromStorage();
    this.setupSourceEventListeners();
    this.setupTmdbConfigListener();
  }

  ngOnDestroy(): void {
    this.unlistenSourceRefreshComplete?.();
    this.unlistenSourceDeleted?.();
    this.tmdbConfigSub?.unsubscribe();
  }

  private setupTmdbConfigListener(): void {
    if (!this.tmdbConfig) return;
    this.tmdbConfigSub = this.tmdbConfig.config$
      .pipe(
        distinctUntilChanged(
          (a, b) => a.enabled === b.enabled && (a.token || '').trim() === (b.token || '').trim(),
        ),
        skip(1),
      )
      .subscribe(() => {
        this.ngZone.run(() => {
          this.clearCache();
        });
      });
  }

  private setupSourceEventListeners(): void {
    try {
      listen<number>('source-refresh-complete', (event) => {
        this.ngZone.run(() => {
          this.clearCache();
          this.sourceDataInvalidated$.next({
            type: 'refreshed',
            sourceId: event.payload ?? undefined,
          });
        });
      }).then((unlisten) => {
        this.unlistenSourceRefreshComplete = unlisten;
      }).catch(() => {});

      listen<number>('source-deleted', (event) => {
        this.ngZone.run(() => {
          this.clearCache();
          this.sourceDataInvalidated$.next({
            type: 'deleted',
            sourceId: event.payload ?? undefined,
          });
        });
      }).then((unlisten) => {
        this.unlistenSourceDeleted = unlisten;
      }).catch(() => {});
    } catch {
      // Ignore outside Tauri runtime (e.g. unit tests)
    }
  }

  private hydrateFromStorage(): void {
    try {
      const stored = localStorage.getItem('lighthouse_home_discovery_snapshot');
      if (stored) {
        const parsed = JSON.parse(stored) as HomeDiscoverySnapshot;
        if (
          parsed &&
          parsed.snapshotVersion === HOME_DISCOVERY_SNAPSHOT_VERSION &&
          parsed.recommendationSource === 'tmdb' &&
          this.hasCachedContent(parsed)
        ) {
          this.snapshot = parsed;
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  /**
   * Checks whether valid TMDB-generated discovery data exists in the in-memory cache.
   */
  public hasValidTmdbData(): boolean {
    if (!this.snapshot || this.snapshot.recommendationSource !== 'tmdb') return false;
    const hasRows =
      Array.isArray(this.snapshot.tmdbRows) &&
      this.snapshot.tmdbRows.length > 0 &&
      this.snapshot.tmdbRows.some((r) =>
        r.id === 'row-recommended' ||
        r.id === 'row-popular-movies' ||
        r.id === 'row-popular-series' ||
        r.id === 'row-trending-movies' ||
        r.id === 'row-trending-series' ||
        r.id === 'row-anime-animation' ||
        r.id === 'row-korean-series'
      );
    return hasRows;
  }

  public hasCachedContent(snapshot: HomeDiscoverySnapshot | null = this.snapshot): boolean {
    return !!snapshot && (
      (Array.isArray(snapshot.masterHeroItems) && snapshot.masterHeroItems.length > 0) ||
      (Array.isArray(snapshot.tmdbRows) && snapshot.tmdbRows.length > 0) ||
      (Array.isArray(snapshot.localRows) && snapshot.localRows.length > 0)
    );
  }

  /**
   * Checks if the cached TMDB data is within the freshness threshold.
   */
  public isFresh(maxAgeMs: number = this.CACHE_TTL_MS): boolean {
    const snapshot = this.snapshot;
    if (!snapshot || !this.hasCachedContent(snapshot)) return false;
    return Date.now() - snapshot.timestamp < maxAgeMs;
  }

  /**
   * Retrieves the current snapshot if available.
   */
  public getSnapshot(): HomeDiscoverySnapshot | null {
    return this.snapshot;
  }

  public setActiveHero(channelId?: number): void {
    if (this.activeHeroChannelId !== channelId) {
      this.activeHeroRemainingMs = undefined;
    }
    this.activeHeroChannelId = channelId;
  }

  public setActiveHeroState(channelId?: number, remainingMs?: number): void {
    this.activeHeroChannelId = channelId;
    this.activeHeroRemainingMs = remainingMs;
  }

  public getActiveHero(): number | undefined {
    return this.activeHeroChannelId;
  }

  public getActiveHeroRemainingMs(): number | undefined {
    return this.activeHeroRemainingMs;
  }

  public getActiveHeroIndex(heroItems: HeroItem[]): number {
    if (!this.activeHeroChannelId) return 0;
    const index = heroItems.findIndex(
      (hero) => hero.channel?.id === this.activeHeroChannelId
    );
    return index >= 0 ? index : 0;
  }

  /**
   * Retrieves cached TMDB rows (defensively copied).
   */
  public getCachedTmdbRows(): DiscoveryRow[] {
    if (!this.snapshot?.tmdbRows) return [];
    return this.snapshot.tmdbRows.map((r) => ({ ...r, items: [...r.items] }));
  }

  /**
   * Retrieves cached hero candidate items.
   */
  public getCachedHeroPool(): HeroItem[] {
    if (!this.snapshot?.masterHeroItems) return [];
    return [...this.snapshot.masterHeroItems];
  }

  public getAllRecommended(): Channel[] {
    return this.snapshot?.allRecommended ? [...this.snapshot.allRecommended] : [];
  }

  public getAllLoadedMovies(): Channel[] {
    return this.snapshot?.allLoadedMovies ? [...this.snapshot.allLoadedMovies] : [];
  }

  public getAllLoadedSeries(): Channel[] {
    return this.snapshot?.allLoadedSeries ? [...this.snapshot.allLoadedSeries] : [];
  }

  /**
   * Upserts or updates a single TMDB discovery row in the cached snapshot.
   */
  public upsertTmdbRow(row: DiscoveryRow): void {
    if (!this.snapshot) {
      this.snapshot = {
        snapshotVersion: HOME_DISCOVERY_SNAPSHOT_VERSION,
        recommendationSource: 'tmdb',
        tmdbRows: [row],
        masterHeroItems: [],
        allRecommended: [],
        allLoadedMovies: [],
        allLoadedSeries: [],
        timestamp: Date.now(),
        status: 'refreshing',
      };
      return;
    }

    const idx = this.snapshot.tmdbRows.findIndex((r) => r.id === row.id);
    if (idx !== -1) {
      this.snapshot.tmdbRows[idx] = row;
    } else {
      this.snapshot.tmdbRows.push(row);
    }
  }

  /**
   * Sets curated genre rows in the cached snapshot.
   */
  public setGenreRows(genreRows: DiscoveryRow[]): void {
    if (!this.snapshot) return;
    this.snapshot.tmdbRows = this.snapshot.tmdbRows.filter(
      (r) => !r.id.startsWith('row-genre-')
    );
    this.snapshot.tmdbRows.push(...genreRows);
  }

  /**
   * Updates hero candidate pool.
   */
  public setHeroPool(heroItems: HeroItem[]): void {
    if (!this.snapshot) {
      this.snapshot = {
        snapshotVersion: HOME_DISCOVERY_SNAPSHOT_VERSION,
        recommendationSource: 'tmdb',
        tmdbRows: [],
        masterHeroItems: [...heroItems],
        allRecommended: [],
        allLoadedMovies: [],
        allLoadedSeries: [],
        timestamp: Date.now(),
        status: 'refreshing',
      };
      this.debouncePersistSnapshot(800);
      return;
    }
    this.snapshot.masterHeroItems = [...heroItems];
    this.debouncePersistSnapshot(800);
  }

  public setLoadedPools(
    movies: Channel[],
    series: Channel[],
    recommended: Channel[]
  ): void {
    if (this.snapshot) {
      this.snapshot.allLoadedMovies = movies;
      this.snapshot.allLoadedSeries = series;
      this.snapshot.allRecommended = recommended;
    }
  }

  public setLocalRows(rows: DiscoveryRow[]): void {
    if (!this.snapshot) {
      this.snapshot = {
        snapshotVersion: HOME_DISCOVERY_SNAPSHOT_VERSION,
        recommendationSource: 'tmdb',
        tmdbRows: [],
        localRows: [],
        masterHeroItems: [],
        allRecommended: [],
        allLoadedMovies: [],
        allLoadedSeries: [],
        timestamp: Date.now(),
        status: 'refreshing',
      };
    }

    this.snapshot.localRows = rows.map((row) => ({ ...row, items: [...row.items] }));
    this.persistSnapshot();
  }

  /**
   * Commits a successful pipeline execution, updates the timestamp, and notifies subscribers.
   */
  public markPipelineSuccess(
    tmdbRows: DiscoveryRow[],
    heroPool: HeroItem[],
    recommended: Channel[],
    movies: Channel[],
    series: Channel[],
    partial: boolean = false
  ): void {
    this.snapshot = {
      snapshotVersion: HOME_DISCOVERY_SNAPSHOT_VERSION,
      recommendationSource: 'tmdb',
      tmdbRows: tmdbRows.map((r) => ({ ...r, items: [...r.items] })),
      localRows: this.snapshot?.localRows?.map((r) => ({ ...r, items: [...r.items] })) || [],
      masterHeroItems: [...heroPool],
      allRecommended: [...recommended],
      allLoadedMovies: [...movies],
      allLoadedSeries: [...series],
      timestamp: partial ? 0 : Date.now(),
      status: 'success',
    };
    this.persistSnapshot();
    this.discoveryUpdated$.next(this.snapshot);
  }

  private persistDebounceTimer?: any;

  public persistSnapshot(): void {
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
      this.persistDebounceTimer = undefined;
    }
    if (!this.snapshot) return;
    try {
      localStorage.setItem('lighthouse_home_discovery_snapshot', JSON.stringify(this.snapshot));
    } catch {
      // ignore storage errors
    }
  }

  /**
   * Persists snapshot with debouncing to prevent excessive localStorage writes.
   */
  public debouncePersistSnapshot(delayMs: number = 800): void {
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
    }
    this.persistDebounceTimer = setTimeout(() => {
      this.persistSnapshot();
      this.persistDebounceTimer = undefined;
    }, delayMs);
  }

  /**
   * Updates hero item metadata (such as resolved logoUrl/imageUrl) in the cached snapshot
   * and debounces persistence to localStorage without restarting the pipeline.
   */
  public updateHeroItemMetadata(channelId: number, updates: Partial<HeroItem>): boolean {
    if (!this.snapshot?.masterHeroItems || !channelId) return false;
    let changed = false;
    for (const item of this.snapshot.masterHeroItems) {
      if (item.channel?.id === channelId) {
        if (updates.logoUrl !== undefined && item.logoUrl !== updates.logoUrl) {
          item.logoUrl = updates.logoUrl;
          changed = true;
        }
        if ('backdropPath' in updates && item.backdropPath !== updates.backdropPath) {
          item.backdropPath = updates.backdropPath;
          changed = true;
        }
        if ('imageUrl' in updates && item.imageUrl !== updates.imageUrl) {
          item.imageUrl = updates.imageUrl;
          changed = true;
        }
        if (updates.description !== undefined && item.description !== updates.description) {
          item.description = updates.description;
          changed = true;
        }
        if ('contentRating' in updates && item.contentRating !== updates.contentRating) {
          item.contentRating = updates.contentRating;
          changed = true;
        }
      }
    }
    if (changed) {
      this.debouncePersistSnapshot(800);
    }
    return changed;
  }

  /**
   * Pipeline in-flight status and deduplication.
   */
  public isPipelineRunning(): boolean {
    return this.inFlightPipelinePromise !== null;
  }

  public getInFlightPipeline(): Promise<void> | null {
    return this.inFlightPipelinePromise;
  }

  public setInFlightPipeline(promise: Promise<void> | null): void {
    this.inFlightPipelinePromise = promise;
  }

  public clearInFlightPipelineIfRun(runId: number): void {
    if (this.currentRunId === runId) {
      this.inFlightPipelinePromise = null;
    }
  }

  public startNewRun(): number {
    return ++this.currentRunId;
  }

  public getCurrentRunId(): number {
    return this.currentRunId;
  }

  /**
   * Validates if active enabled source IDs match the cached source set.
   * If source configuration changed, automatically resets the cache.
   */
  public checkSourceConsistency(sourceIds: number[]): boolean {
    const key = [...sourceIds].sort((a, b) => a - b).join(',');
    if (this.lastSourceKey && this.lastSourceKey !== key) {
      this.clearCache();
    }
    this.lastSourceKey = key;
    return true;
  }

  /**
   * Catalog match fast memory lookup.
   */
  public getCachedCatalogMatch(tmdbId: number, isTv: boolean): Channel | undefined {
    return this.resolvedCatalogMatches.get(`${isTv ? 'tv' : 'mv'}_${tmdbId}`);
  }

  public setCachedCatalogMatch(tmdbId: number, isTv: boolean, channel: Channel): void {
    if (channel && channel.id) {
      this.resolvedCatalogMatches.set(`${isTv ? 'tv' : 'mv'}_${tmdbId}`, channel);
    }
  }

  public setContinueWatchingEntries(entries: ContinueWatchingEntry[]): void {
    this.cachedContinueWatchingEntries = entries ? [...entries] : null;
  }

  public getContinueWatchingEntries(): ContinueWatchingEntry[] | null {
    return this.cachedContinueWatchingEntries
      ? [...this.cachedContinueWatchingEntries]
      : null;
  }

  public markContinueWatchingDirty(): void {
    this.cwDirtyGeneration++;
    this.cachedContinueWatchingEntries = null;
  }

  public getContinueWatchingGeneration(): number {
    return this.cwDirtyGeneration;
  }

  public markContinueWatchingSynced(generation: number): void {
    if (generation > this.cwSyncedGeneration) {
      this.cwSyncedGeneration = Math.min(generation, this.cwDirtyGeneration);
    }
  }

  public isContinueWatchingDirty(): boolean {
    return this.cwSyncedGeneration < this.cwDirtyGeneration;
  }

  public applyOptimisticContinueWatchingUpdate(
    channel: Channel,
    metrics: {
      positionSec: number;
      durationSec: number;
      progressPercent: number;
      completed: boolean;
      isEpisode?: boolean;
      nextEpisode?: Channel | null;
    },
  ): void {
    if (!this.snapshot || !channel?.id) return;

    const isEpisode = Boolean(
      metrics.isEpisode ??
        (channel.season_id != null ||
          channel.series_id != null ||
          channel.episode_num != null),
    );
    const localRows = this.snapshot.localRows ? [...this.snapshot.localRows] : [];
    const cwRowIdx = localRows.findIndex((r) => r.id === 'row-continue-watching');
    const existingItems = cwRowIdx !== -1 ? [...(localRows[cwRowIdx].items || [])] : [];

    const matchesSameEntry = (item: Channel): boolean => {
      if (!item) return false;
      if (item.id === channel.id) return true;
      if (
        isEpisode &&
        channel.series_id != null &&
        channel.source_id != null &&
        item.series_id === channel.series_id &&
        item.source_id === channel.source_id
      ) {
        return true;
      }
      return false;
    };

    let updatedItems = existingItems.filter((item) => !matchesSameEntry(item));

    if (metrics.completed) {
      if (isEpisode) {
        if (metrics.nextEpisode?.id != null) {
          const nextClone = {
            ...metrics.nextEpisode,
            progress_percent: 0,
          } as Channel;
          updatedItems = updatedItems.filter((item) => item.id !== nextClone.id);
          updatedItems.unshift(nextClone);
        } else {
          // Leave existing episode row intact until SQLite/findNextEpisode resolves
          return;
        }
      }
    } else if (metrics.positionSec > 5 || metrics.progressPercent > 0) {
      const pct = Math.min(100, Math.max(0, Math.round(metrics.progressPercent)));
      const optimisticItem = {
        ...channel,
        progress_percent: pct,
      } as Channel;
      updatedItems.unshift(optimisticItem);
    } else {
      return;
    }

    if (updatedItems.length > 0) {
      const nextCwRow: DiscoveryRow = {
        id: 'row-continue-watching',
        title: 'Continue Watching',
        icon: 'play-circle',
        badge: `${updatedItems.length}`,
        items: updatedItems,
      };
      if (cwRowIdx !== -1) {
        localRows[cwRowIdx] = nextCwRow;
      } else {
        localRows.unshift(nextCwRow);
      }
    } else if (cwRowIdx !== -1) {
      localRows.splice(cwRowIdx, 1);
    }

    this.snapshot.localRows = localRows;
    this.debouncePersistSnapshot(800);
  }

  public removeHiddenItems(
    channelIds: number[],
    groupIds: number[] = [],
    hiddenChannels: Channel[] = [],
  ): void {
    const hiddenChannelSet = new Set(
      (channelIds || []).filter((id): id is number => id != null)
    );
    const hiddenGroupSet = new Set(
      (groupIds || []).filter((id): id is number => id != null)
    );
    const hiddenSeriesKeys = new Set<string>();
    for (const ch of hiddenChannels || []) {
      if (ch && Number(ch.media_type) === 2 && ch.series_id == null && ch.source_id != null) {
        if (ch.url) hiddenSeriesKeys.add(`${ch.source_id}_${ch.url}`);
        if (ch.stream_id != null) hiddenSeriesKeys.add(`${ch.source_id}_${ch.stream_id}`);
        if (ch.id != null) hiddenSeriesKeys.add(`${ch.source_id}_${ch.id}`);
      }
    }
    if (hiddenChannelSet.size === 0 && hiddenGroupSet.size === 0 && hiddenSeriesKeys.size === 0) {
      return;
    }

    const isHidden = (ch?: Channel | null): boolean => {
      if (!ch) return false;
      if (ch.id != null && hiddenChannelSet.has(ch.id)) return true;
      if (ch.group_id != null && hiddenGroupSet.has(ch.group_id)) return true;
      if (
        hiddenSeriesKeys.size > 0 &&
        ch.series_id != null &&
        ch.source_id != null &&
        hiddenSeriesKeys.has(`${ch.source_id}_${ch.series_id}`)
      ) {
        return true;
      }
      return false;
    };

    for (const [key, ch] of this.resolvedCatalogMatches.entries()) {
      if (isHidden(ch)) {
        this.resolvedCatalogMatches.delete(key);
      }
    }

    if (this.cachedContinueWatchingEntries) {
      this.cachedContinueWatchingEntries = this.cachedContinueWatchingEntries
        .filter((entry) => !isHidden(entry.channel))
        .map((entry) =>
          entry.next_episode && isHidden(entry.next_episode)
            ? { ...entry, next_episode: null }
            : entry
        );
    }

    if (this.activeHeroChannelId != null && hiddenChannelSet.has(this.activeHeroChannelId)) {
      this.activeHeroChannelId = undefined;
      this.activeHeroRemainingMs = undefined;
    }

    if (this.snapshot) {
      this.snapshot.masterHeroItems = (this.snapshot.masterHeroItems || []).filter(
        (hero) => !isHidden(hero.channel)
      );
      const filterRows = (rows?: DiscoveryRow[], updateBadge = false): DiscoveryRow[] => {
        if (!rows) return [];
        const updated: DiscoveryRow[] = [];
        for (const row of rows) {
          const items = (row.items || []).filter((item) => !isHidden(item));
          if (items.length === 0) continue;
          updated.push(
            updateBadge
              ? { ...row, items, badge: `${items.length}` }
              : { ...row, items }
          );
        }
        return updated;
      };
      this.snapshot.tmdbRows = filterRows(this.snapshot.tmdbRows, false);
      this.snapshot.localRows = filterRows(this.snapshot.localRows, true);
      this.snapshot.allRecommended = (this.snapshot.allRecommended || []).filter(
        (item) => !isHidden(item)
      );
      this.snapshot.allLoadedMovies = (this.snapshot.allLoadedMovies || []).filter(
        (item) => !isHidden(item)
      );
      this.snapshot.allLoadedSeries = (this.snapshot.allLoadedSeries || []).filter(
        (item) => !isHidden(item)
      );

      if (
        this.activeHeroChannelId != null &&
        !this.snapshot.masterHeroItems.some((h) => h.channel?.id === this.activeHeroChannelId)
      ) {
        this.activeHeroChannelId = undefined;
        this.activeHeroRemainingMs = undefined;
      }

      this.persistSnapshot();
    }

    this.hiddenItemsRemoved$.next({
      channelIds: hiddenChannelSet,
      groupIds: hiddenGroupSet,
    });
  }

  public markSnapshotStaleOnUnhide(): void {
    this.resolvedCatalogMatches.clear();
    if (this.snapshot) {
      this.snapshot.timestamp = 0;
      this.persistSnapshot();
    }
  }

  /**
   * Clears state on full catalog reload / source changes.
   */
  public clearCache(): void {
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
      this.persistDebounceTimer = undefined;
    }
    this.snapshot = null;
    this.cachedContinueWatchingEntries = null;
    this.cwDirtyGeneration = 0;
    this.cwSyncedGeneration = 0;
    this.activeHeroChannelId = undefined;
    this.activeHeroRemainingMs = undefined;
    this.resolvedCatalogMatches.clear();
    this.inFlightPipelinePromise = null;
    this.currentRunId++;
    try {
      localStorage.removeItem('lighthouse_home_discovery_snapshot');
    } catch {
      // ignore storage errors
    }
  }
}
