import { Injectable } from '@angular/core';
import { Subject } from 'rxjs';
import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { TmdbEpisodeDetail, TmdbMediaEnrichment, TmdbSeasonDetail } from '../models/tmdb';
import { cleanMediaTitle } from '../utils/media-presentation';
import {
  extractImdbId,
  prepareSearchQuery,
  scoreMatch,
  TMDB_MINIMUM_CONFIDENCE_THRESHOLD,
} from '../utils/tmdb-matcher';
import { getTmdbStillUrl, TmdbStillSize } from '../utils/tmdb-image';
import {
  TmdbCacheService,
  CURRENT_LOGO_ALGO_VERSION,
  CURRENT_HERO_BACKDROP_ALGO_VERSION,
} from './tmdb-cache.service';
import { TmdbConfigService } from './tmdb-config.service';
import { TmdbService } from './tmdb.service';

export type EnrichmentPriority = 'urgent' | 'high' | 'upcoming' | 'normal';

interface QueueItem {
  channel: Channel;
  priority: EnrichmentPriority;
}

@Injectable({
  providedIn: 'root',
})
export class TmdbEnrichmentService {
  /** Emits whenever an enrichment record is matched, updated, or refreshed */
  public enrichmentUpdated$ = new Subject<TmdbMediaEnrichment>();

  private queue: QueueItem[] = [];
  private inFlightKeys = new Set<string>();
  private activeWorkers = 0;
  private contentRatingRequests = new Map<string, Promise<void>>();
  private crewRequests = new Map<string, Promise<void>>();
  private isPlaybackActive = false;
  private readonly MAX_CONCURRENT = 2;
  private readonly MAX_URGENT_CONCURRENT = 4;
  private readonly REQUEST_DELAY_MS = 200;

  /**
   * Playback-aware workload coordinator: pauses nonessential background
   * catalogue enrichment during active video playback to eliminate CPU and network contention,
   * resuming automatically when playback ends.
   */
  public setPlaybackActive(active: boolean): void {
    if (this.isPlaybackActive === active) return;
    this.isPlaybackActive = active;
    if (!active) {
      this.processQueue();
    }
  }

  constructor(
    private configService: TmdbConfigService,
    private cacheService: TmdbCacheService,
    private tmdbService: TmdbService,
  ) {}

  /**
   * Deduplicates a secondary per-title TMDB lookup across provider versions and
   * persists any returned fields into all matching cached enrichment records.
   */
  private runDeduplicatedEnrichmentPatch(
    enrichment: TmdbMediaEnrichment,
    inFlightMap: Map<string, Promise<void>>,
    label: string,
    fetchPatch: () => Promise<Partial<TmdbMediaEnrichment> | null>,
  ): void {
    if (!this.configService.isEnabled() || !enrichment.tmdbId) {
      return;
    }

    const key = `${enrichment.mediaType}:${enrichment.tmdbId}`;
    if (inFlightMap.has(key)) return;

    const request = (async () => {
      const patch = await fetchPatch();
      // A transport/API failure returns null so a later screen visit can retry.
      if (!patch) return;

      const cached = await this.cacheService.getEnrichmentsByTmdbId(enrichment.tmdbId);
      const records = cached.length > 0 ? cached : [enrichment];
      for (const record of records) {
        if (record.mediaType !== enrichment.mediaType) continue;
        const updated: TmdbMediaEnrichment = {
          ...record,
          ...patch,
        };
        await this.cacheService.saveEnrichment(updated);
        this.enrichmentUpdated$.next(updated);
      }
    })().catch((error) => {
      console.warn(`Failed to load TMDB ${label} for ${key}:`, error);
    }).finally(() => {
      inFlightMap.delete(key);
    });

    inFlightMap.set(key, request);
  }

  /**
   * Loads and persists the country-prioritized age rating after core enrichment
   * has already been published. A single TMDB title lookup updates every cached
   * provider version of that title and is deduplicated while in flight.
   */
  private refreshContentRating(enrichment: TmdbMediaEnrichment): void {
    if (!this.cacheService.isContentRatingStale(enrichment)) {
      return;
    }

    this.runDeduplicatedEnrichmentPatch(
      enrichment,
      this.contentRatingRequests,
      'content rating',
      async () => {
        const result = enrichment.mediaType === 'tv'
          ? await this.tmdbService.getTvContentRating(enrichment.tmdbId)
          : await this.tmdbService.getMovieCertification(enrichment.tmdbId);
        if (!result.fetched) return null;
        return {
          contentRating: result.rating,
          contentRatingCheckedAt: Date.now(),
        };
      },
    );
  }

  /**
   * Lazily backfills curated crew metadata for already-cached titles when a
   * detail screen is opened, without triggering extra work on Home startup.
   */
  private refreshCrew(enrichment: TmdbMediaEnrichment): void {
    if (enrichment.crewCheckedAt) {
      return;
    }

    this.runDeduplicatedEnrichmentPatch(
      enrichment,
      this.crewRequests,
      'crew',
      async () => {
        const result = enrichment.mediaType === 'tv'
          ? await this.tmdbService.getTvCrew(enrichment.tmdbId)
          : await this.tmdbService.getMovieCrew(enrichment.tmdbId);
        if (!result.fetched) return null;
        const patch: Partial<TmdbMediaEnrichment> = {
          crew: result.crew,
          crewCheckedAt: Date.now(),
        };
        if (enrichment.mediaType === 'movie' && !enrichment.director && result.crew?.length) {
          const director = result.crew.find((m) => m.job.toLowerCase().includes('director'));
          if (director) patch.director = director.name;
        }
        return patch;
      },
    );
  }

  private async saveAndPublishEnrichment(enrichment: TmdbMediaEnrichment): Promise<void> {
    await this.cacheService.saveEnrichment(enrichment);
    this.enrichmentUpdated$.next(enrichment);
    this.refreshContentRating(enrichment);
  }

  /**
   * Fast synchronous lookup from hot memory cache.
   * Never blocks or incurs Promise overhead.
   */
  getEnrichmentSync(channel?: Channel): TmdbMediaEnrichment | undefined {
    if (!channel?.id) return undefined;
    const cached = this.cacheService.getEnrichmentSync(channel.id);
    if (cached) {
      const isSeries = Number(channel.media_type) === MediaType.serie || (channel as any).series_id != null;
      const expectedType: 'movie' | 'tv' = isSeries ? 'tv' : 'movie';
      if (cached.mediaType && cached.mediaType !== expectedType) {
        return undefined;
      }
    }
    return cached;
  }

  /**
   * Starts a non-blocking rating refresh for a known title. Home uses this for
   * its visible hero window even when artwork/logo enrichment is already complete.
   */
  prefetchContentRating(channel?: Channel): void {
    if (!channel?.id || !this.configService.isEnabled()) return;

    const inMemory = this.getEnrichmentSync(channel);
    if (inMemory) {
      // Ensure views built before the hot cache was populated receive the
      // persisted rating without waiting for a revalidation request.
      this.enrichmentUpdated$.next(inMemory);
      this.refreshContentRating(inMemory);
      return;
    }

    void this.cacheService.getEnrichment(channel.id).then((cached) => {
      if (!cached) return;
      const isSeries = Number(channel.media_type) === MediaType.serie || (channel as any).series_id != null;
      const expectedType: 'movie' | 'tv' = isSeries ? 'tv' : 'movie';
      if (cached.mediaType && cached.mediaType !== expectedType) return;
      // Hydrate consumers with a persisted rating immediately, even if it is
      // already fresh and therefore needs no network refresh.
      this.enrichmentUpdated$.next(cached);
      this.refreshContentRating(cached);
    });
  }

  /**
   * Cache-first retrieval.
   * Returns cached data immediately if present (stale-while-revalidate).
   * Enqueues non-blocking background fetch if missing or stale.
   */
  async getEnrichment(
    channel: Channel,
    allowBackgroundFetch = true,
    priority: EnrichmentPriority = 'normal',
  ): Promise<TmdbMediaEnrichment | undefined> {
    if (!channel?.id || channel.media_type === MediaType.livestream) {
      return undefined;
    }

    const cached = await this.cacheService.getEnrichment(channel.id);

    if (cached) {
      const isSeries = Number(channel.media_type) === MediaType.serie || (channel as any).series_id != null;
      const expectedType: 'movie' | 'tv' = isSeries ? 'tv' : 'movie';
      if (cached.mediaType && cached.mediaType !== expectedType) {
        if (allowBackgroundFetch && this.configService.isEnabled()) {
          this.enqueue(channel, priority);
        }
        return undefined;
      }

      if (allowBackgroundFetch) {
        this.refreshContentRating(cached);
      }

      const isIncomplete =
        (priority === 'urgent' || priority === 'high') &&
        (cached.backdropVersion !== 1 ||
          !cached.backdropPath ||
          (!cached.overview && !cached.cast) ||
          !cached.logoPath);
      if ((this.cacheService.isStale(cached) || isIncomplete) && allowBackgroundFetch && this.configService.isEnabled()) {
        this.enqueue(channel, priority);
      } else if (
        allowBackgroundFetch &&
        (priority === 'urgent' || priority === 'high') &&
        !cached.crewCheckedAt
      ) {
        this.refreshCrew(cached);
      }
      return cached;
    }

    if (allowBackgroundFetch && this.configService.isEnabled()) {
      if (priority === 'urgent' || priority === 'high') {
        return new Promise<TmdbMediaEnrichment | undefined>((resolve) => {
          const sub = this.enrichmentUpdated$.subscribe((res) => {
            if (Number(res.providerItemId) === Number(channel.id)) {
              sub.unsubscribe();
              resolve(res);
            }
          });
          setTimeout(() => {
            sub.unsubscribe();
            resolve(this.cacheService.getEnrichmentSync(channel.id));
          }, 8000);

          this.enqueue(channel, priority);
        });
      } else {
        this.enqueue(channel, priority);
      }
    }

    return undefined;
  }

  private getPriorityWeight(priority: EnrichmentPriority): number {
    switch (priority) {
      case 'urgent': return 3;
      case 'high': return 2;
      case 'upcoming': return 1;
      case 'normal':
      default: return 0;
    }
  }

  private insertByPriority(item: QueueItem): void {
    const itemWeight = this.getPriorityWeight(item.priority);
    const insertIdx = this.queue.findIndex(existing => this.getPriorityWeight(existing.priority) < itemWeight);
    if (insertIdx === -1) {
      this.queue.push(item);
    } else {
      this.queue.splice(insertIdx, 0, item);
    }
  }

  /**
   * Enqueues a channel for background TMDB enrichment.
   * Deduplicates requests and handles priority ordering.
   */
  enqueue(channel: Channel, priority: EnrichmentPriority = 'normal'): void {
    if (!channel?.id || !this.configService.isEnabled()) return;

    const key = `ch_${channel.id}`;
    if (this.inFlightKeys.has(key)) return;

    // Check if already in queue
    const existingIdx = this.queue.findIndex(item => item.channel.id === channel.id);
    if (existingIdx !== -1) {
      const existing = this.queue[existingIdx];
      if (this.getPriorityWeight(priority) > this.getPriorityWeight(existing.priority)) {
        this.queue.splice(existingIdx, 1);
        this.insertByPriority({ channel, priority });
        this.processQueue();
      }
      return;
    }

    this.insertByPriority({ channel, priority });
    this.processQueue();
  }

  private processQueue(): void {
    if (this.queue.length === 0) {
      return;
    }

    const headPriority = this.queue[0]?.priority;
    const isHighPriority = headPriority === 'urgent' || headPriority === 'high';
    const maxWorkers = isHighPriority ? this.MAX_URGENT_CONCURRENT : this.MAX_CONCURRENT;
    if (this.activeWorkers >= maxWorkers) {
      return;
    }

    // While video playback is active, suspend nonessential background queue
    // to preserve CPU for smooth video presentation. High priority user requests still execute.
    if (this.isPlaybackActive && !isHighPriority) {
      return;
    }

    const item = this.queue.shift();
    if (!item || !item.channel.id) return;

    const key = `ch_${item.channel.id}`;
    this.inFlightKeys.add(key);
    this.activeWorkers++;

    this.enrichWorker(item.channel, item.priority)
      .catch((err) => {
        console.warn(`Enrichment failed for channel ${item.channel.name}:`, err);
      })
      .finally(() => {
        this.inFlightKeys.delete(key);
        this.activeWorkers--;
        const nextPriority = this.queue[0]?.priority;
        const delay = nextPriority === 'urgent' || nextPriority === 'high' ? 0 : this.REQUEST_DELAY_MS;
        if (delay === 0) {
          this.processQueue();
        } else {
          setTimeout(() => this.processQueue(), delay);
        }
      });
  }

  /**
   * Background enrichment worker executing the matching pipeline.
   */
  private async enrichWorker(channel: Channel, priority: EnrichmentPriority = 'normal'): Promise<void> {
    if (!channel.id || !this.configService.isEnabled()) return;

    const isSeries = Number(channel.media_type) === MediaType.serie || (channel as any).series_id != null;
    const mediaType: 'movie' | 'tv' = isSeries ? 'tv' : 'movie';

    // 0. Check existing memory and IndexedDB enrichment records before making network requests
    const cached = await this.cacheService.getEnrichment(channel.id);
    if (cached && !this.cacheService.isStale(cached)) {
      if (!cached.mediaType || cached.mediaType === mediaType) {
        if (
          cached.logoVersion === CURRENT_LOGO_ALGO_VERSION &&
          cached.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION
        ) {
          this.enrichmentUpdated$.next(cached);
          this.refreshContentRating(cached);
          return;
        }
      }
    }

    // Fast path: if TMDB ID is already cached (e.g. seeded or upgrading heroBackdropVersion),
    // fetch full details directly without repeating title search.
    if (cached?.tmdbId && (!cached.mediaType || cached.mediaType === mediaType)) {
      const fullDetails = isSeries
        ? await this.tmdbService.getTvDetails(cached.tmdbId)
        : await this.tmdbService.getMovieDetails(cached.tmdbId);

      if (fullDetails) {
        const enrichment = isSeries
          ? this.tmdbService.parseTvDetails(
              fullDetails,
              cached.matchConfidence ?? 0.95,
              cached.normalizedTitle || cleanMediaTitle(channel.name),
              channel.id,
            )
          : this.tmdbService.parseMovieDetails(
              fullDetails,
              cached.matchConfidence ?? 0.95,
              cached.normalizedTitle || cleanMediaTitle(channel.name),
              channel.id,
            );
        if (cached.contentRating) {
          enrichment.contentRating = cached.contentRating;
          enrichment.contentRatingCheckedAt = cached.contentRatingCheckedAt;
        }
        await this.saveAndPublishEnrichment(enrichment);
        return;
      }
    }

    // 1. Check for IMDb ID in channel fields
    const externalImdb =
      extractImdbId(channel.name) ||
      extractImdbId(channel.url) ||
      (channel as any).stream_icon
        ? extractImdbId((channel as any).stream_icon)
        : undefined;

    if (externalImdb) {
      const findRes = await this.tmdbService.findByExternalId(externalImdb);
      const results = isSeries ? findRes?.tv_results : findRes?.movie_results;

      if (results && results.length > 0) {
        const top = results[0];
        const fullDetails = isSeries
          ? await this.tmdbService.getTvDetails(top.id)
          : await this.tmdbService.getMovieDetails(top.id);

        if (fullDetails) {
          const enrichment = isSeries
            ? this.tmdbService.parseTvDetails(fullDetails, 1.0, cleanMediaTitle(channel.name), channel.id)
            : this.tmdbService.parseMovieDetails(fullDetails, 1.0, cleanMediaTitle(channel.name), channel.id);

          await this.saveAndPublishEnrichment(enrichment);
          return;
        }
      }
    }

    // 2. Query preparation and title normalization
    const { query, year } = prepareSearchQuery(channel.name, mediaType);
    if (!query || query.length < 2) return;

    const searchKey = `${mediaType}:${query.toLowerCase()}:${year || ''}`;

    // 3. Check negative cache (bypass on high/urgent priority to allow user detail requests to retry)
    if (priority !== 'urgent' && priority !== 'high') {
      const isFailed = await this.cacheService.isFailedMatch(searchKey);
      if (isFailed) return;
    }

    // 4. Search TMDB
    // For TV series, search by clean series title without year constraint initially,
    // because IPTV channel years often indicate season release year rather than series premiere date.
    let searchResults = isSeries
      ? await this.tmdbService.searchTv(query)
      : await this.tmdbService.searchMovie(query, year);

    // For movies: if search with year returned no results, retry without year constraint
    if (!isSeries && (!searchResults || searchResults.length === 0) && year) {
      searchResults = await this.tmdbService.searchMovie(query);
    }

    // Alternative query 1: try primary title before colon or dash if query contains subtitle
    if ((!searchResults || searchResults.length === 0) && /[:–—-]/.test(query)) {
      const primaryPart = query.split(/[:–—-]/)[0].trim();
      if (primaryPart.length >= 2 && primaryPart !== query) {
        searchResults = isSeries
          ? await this.tmdbService.searchTv(primaryPart)
          : await this.tmdbService.searchMovie(primaryPart, year);
        if (!isSeries && (!searchResults || searchResults.length === 0) && year) {
          searchResults = await this.tmdbService.searchMovie(primaryPart);
        }
      }
    }

    // Alternative query 2: try replacing '&' with 'and' or vice versa
    if ((!searchResults || searchResults.length === 0) && query.includes('&')) {
      const andQuery = query.replace(/&/g, 'and').trim();
      searchResults = isSeries
        ? await this.tmdbService.searchTv(andQuery)
        : await this.tmdbService.searchMovie(andQuery, year);
    }

    if (!searchResults || searchResults.length === 0) {
      await this.cacheService.recordFailedMatch(searchKey, query, mediaType, year);
      return;
    }

    // 5. Score candidates
    const scored = searchResults.map((cand) => ({
      candidate: cand,
      score: scoreMatch(cand, query, year, mediaType),
    }));

    if (/[:–—-]/.test(query)) {
      const primaryPart = query.split(/[:–—-]/)[0].trim();
      for (const s of scored) {
        const altScore = scoreMatch(s.candidate, primaryPart, year, mediaType);
        if (altScore.confidence > s.score.confidence) {
          s.score = altScore;
        }
      }
    }

    scored.sort((a, b) => b.score.confidence - a.score.confidence);
    const best = scored[0];

    // 6. Check confidence threshold
    if (!best || best.score.confidence < TMDB_MINIMUM_CONFIDENCE_THRESHOLD) {
      await this.cacheService.recordFailedMatch(searchKey, query, mediaType, year);
      return;
    }

    // 7. Fetch full details for the best match
    const full = isSeries
      ? await this.tmdbService.getTvDetails(best.candidate.id)
      : await this.tmdbService.getMovieDetails(best.candidate.id);

    if (!full) {
      return;
    }

    const enrichment = isSeries
      ? this.tmdbService.parseTvDetails(full, best.score.confidence, query, channel.id)
      : this.tmdbService.parseMovieDetails(full, best.score.confidence, query, channel.id);

    await this.saveAndPublishEnrichment(enrichment);
  }

  /**
   * Returns true if a cached season has unreleased, unscheduled, or recently aired episodes
   * so ongoing shows refresh metadata more frequently than completed catalog seasons.
   */
  private isSeasonPotentiallyOngoing(season: TmdbSeasonDetail): boolean {
    if (!season.episodes || season.episodes.length === 0) return true;
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const cutoffIso = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    return season.episodes.some((ep) => !ep.airDate || ep.airDate >= cutoffIso);
  }

  /**
   * Fetches TV season details with cache-first strategy.
   */
  async getSeasonDetails(
    tmdbId: number,
    seasonNumber: number,
  ): Promise<TmdbSeasonDetail | undefined> {
    const cached = await this.cacheService.getSeasonDetail(tmdbId, seasonNumber);
    const ttlMs =
      cached && this.isSeasonPotentiallyOngoing(cached)
        ? 24 * 60 * 60 * 1000
        : 14 * 24 * 60 * 60 * 1000;
    if (cached && !this.cacheService.isStale(cached as any, ttlMs)) {
      return cached;
    }

    if (!this.configService.isEnabled()) return cached;

    const raw = await this.tmdbService.getTvSeasonDetails(tmdbId, seasonNumber);
    if (!raw) return cached;

    const parsed = this.tmdbService.parseSeasonDetails(raw, tmdbId);
    await this.cacheService.saveSeasonDetail(parsed);
    return parsed;
  }

  private findSeasonEpisodeSync(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
  ): TmdbEpisodeDetail | undefined {
    const season = this.cacheService.getSeasonDetailSync(tmdbId, seasonNumber);
    return season?.episodes?.find((e) => e.episodeNumber === episodeNumber);
  }

  /**
   * Fast synchronous lookup of a raw TMDB episode still path from hot memory cache.
   */
  getEpisodeStillPathSync(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
  ): string | undefined {
    return this.findSeasonEpisodeSync(tmdbId, seasonNumber, episodeNumber)?.stillPath;
  }

  /**
   * Fast synchronous lookup of a TMDB episode name from hot memory cache.
   */
  getEpisodeNameSync(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
  ): string | undefined {
    const name = this.findSeasonEpisodeSync(tmdbId, seasonNumber, episodeNumber)?.name?.trim();
    return name || undefined;
  }

  /**
   * Fast synchronous lookup of an episode still URL from hot memory cache.
   */
  getEpisodeStillSync(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
    size: TmdbStillSize = 'w300',
  ): string | undefined {
    const stillPath = this.getEpisodeStillPathSync(tmdbId, seasonNumber, episodeNumber);
    return stillPath ? getTmdbStillUrl(stillPath, size) : undefined;
  }

  /**
   * Fetches raw TMDB episode still path with cache-first strategy (memory -> IndexedDB -> TMDB API).
   */
  async getEpisodeStillPath(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
  ): Promise<string | undefined> {
    const season = await this.getSeasonDetails(tmdbId, seasonNumber);
    if (!season?.episodes) return undefined;
    return season.episodes.find((e) => e.episodeNumber === episodeNumber)?.stillPath;
  }

  /**
   * Fetches an episode still URL with cache-first strategy (memory -> IndexedDB -> TMDB API).
   */
  async getEpisodeStill(
    tmdbId: number,
    seasonNumber: number,
    episodeNumber: number,
    size: TmdbStillSize = 'w300',
  ): Promise<string | undefined> {
    const stillPath = await this.getEpisodeStillPath(tmdbId, seasonNumber, episodeNumber);
    return stillPath ? getTmdbStillUrl(stillPath, size) : undefined;
  }

  private trendingMoviesCache?: { data: any[]; timestamp: number };
  private trendingTvCache?: { data: any[]; timestamp: number };
  private readonly TRENDING_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

  private popularMoviesCache = new Map<number, { data: any[]; timestamp: number }>();
  private popularTvCache = new Map<number, { data: any[]; timestamp: number }>();
  private topRatedMoviesCache = new Map<number, { data: any[]; timestamp: number }>();
  private topRatedTvCache = new Map<number, { data: any[]; timestamp: number }>();
  private recommendationsCache = new Map<string, { data: any[]; timestamp: number }>();
  private discoverMoviesCache = new Map<string, { data: any[]; timestamp: number }>();
  private discoverTvCache = new Map<string, { data: any[]; timestamp: number }>();
  private inFlightTrendingMovies = new Map<string, Promise<any[]>>();
  private inFlightTrendingTv = new Map<string, Promise<any[]>>();
  private inFlightPopularMovies = new Map<number, Promise<any[]>>();
  private inFlightPopularTv = new Map<number, Promise<any[]>>();
  private inFlightTopRatedMovies = new Map<number, Promise<any[]>>();
  private inFlightTopRatedTv = new Map<number, Promise<any[]>>();
  private inFlightDiscoverMovies = new Map<string, Promise<any[]>>();
  private inFlightDiscoverTv = new Map<string, Promise<any[]>>();
  private readonly DISCOVERY_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

  private getDiscoverCacheKey(params: Record<string, string | number | undefined>): string {
    const keys = Object.keys(params).sort();
    return keys.map((k) => `${k}=${params[k]}`).join('&');
  }

  /**
   * Fetches trending movies from TMDB with memory cache and in-flight deduplication.
   */
  async getTrendingMovies(timeWindow: 'day' | 'week' = 'week'): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    if (this.trendingMoviesCache && now - this.trendingMoviesCache.timestamp < this.TRENDING_CACHE_TTL) {
      return this.trendingMoviesCache.data;
    }
    const inFlight = this.inFlightTrendingMovies.get(timeWindow);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getTrendingMovies(timeWindow);
        if (results && results.length > 0) {
          this.trendingMoviesCache = { data: results, timestamp: Date.now() };
        }
        return results || [];
      } finally {
        this.inFlightTrendingMovies.delete(timeWindow);
      }
    })();
    this.inFlightTrendingMovies.set(timeWindow, req);
    return await req;
  }

  /**
   * Fetches trending TV shows from TMDB with memory cache and in-flight deduplication.
   */
  async getTrendingTv(timeWindow: 'day' | 'week' = 'week'): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    if (this.trendingTvCache && now - this.trendingTvCache.timestamp < this.TRENDING_CACHE_TTL) {
      return this.trendingTvCache.data;
    }
    const inFlight = this.inFlightTrendingTv.get(timeWindow);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getTrendingTv(timeWindow);
        if (results && results.length > 0) {
          this.trendingTvCache = { data: results, timestamp: Date.now() };
        }
        return results || [];
      } finally {
        this.inFlightTrendingTv.delete(timeWindow);
      }
    })();
    this.inFlightTrendingTv.set(timeWindow, req);
    return await req;
  }

  /**
   * Fetches popular movies from TMDB with caching and in-flight deduplication.
   */
  async getPopularMovies(page: number = 1): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    const cached = this.popularMoviesCache.get(page);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightPopularMovies.get(page);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getPopularMovies(page);
        if (results && results.length > 0) {
          this.popularMoviesCache.set(page, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightPopularMovies.delete(page);
      }
    })();
    this.inFlightPopularMovies.set(page, req);
    return await req;
  }

  /**
   * Fetches popular TV shows from TMDB with caching and in-flight deduplication.
   */
  async getPopularTv(page: number = 1): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    const cached = this.popularTvCache.get(page);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightPopularTv.get(page);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getPopularTv(page);
        if (results && results.length > 0) {
          this.popularTvCache.set(page, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightPopularTv.delete(page);
      }
    })();
    this.inFlightPopularTv.set(page, req);
    return await req;
  }

  /**
   * Fetches top rated movies from TMDB with caching and in-flight deduplication.
   */
  async getTopRatedMovies(page: number = 1): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    const cached = this.topRatedMoviesCache.get(page);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightTopRatedMovies.get(page);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getTopRatedMovies(page);
        if (results && results.length > 0) {
          this.topRatedMoviesCache.set(page, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightTopRatedMovies.delete(page);
      }
    })();
    this.inFlightTopRatedMovies.set(page, req);
    return await req;
  }

  /**
   * Fetches top rated TV shows from TMDB with caching and in-flight deduplication.
   */
  async getTopRatedTv(page: number = 1): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const now = Date.now();
    const cached = this.topRatedTvCache.get(page);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightTopRatedTv.get(page);
    if (inFlight) return await inFlight;
    const req = (async () => {
      try {
        const results = await this.tmdbService.getTopRatedTv(page);
        if (results && results.length > 0) {
          this.topRatedTvCache.set(page, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightTopRatedTv.delete(page);
      }
    })();
    this.inFlightTopRatedTv.set(page, req);
    return await req;
  }

  /**
   * Discovers movies from TMDB based on criteria (genres, ratings, sort).
   * Cached for 30 minutes with in-flight request deduplication.
   */
  async discoverMovies(params: Record<string, string | number | undefined> = {}): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const cacheKey = this.getDiscoverCacheKey(params);
    const now = Date.now();
    const cached = this.discoverMoviesCache.get(cacheKey);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightDiscoverMovies.get(cacheKey);
    if (inFlight) {
      return await inFlight;
    }
    const fetchPromise = (async () => {
      try {
        const results = await this.tmdbService.discoverMovies(params);
        if (results && results.length > 0) {
          this.discoverMoviesCache.set(cacheKey, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightDiscoverMovies.delete(cacheKey);
      }
    })();
    this.inFlightDiscoverMovies.set(cacheKey, fetchPromise);
    return await fetchPromise;
  }

  /**
   * Discovers TV shows from TMDB based on criteria (genres, ratings, sort).
   * Cached for 30 minutes with in-flight request deduplication.
   */
  async discoverTv(params: Record<string, string | number | undefined> = {}): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    const cacheKey = this.getDiscoverCacheKey(params);
    const now = Date.now();
    const cached = this.discoverTvCache.get(cacheKey);
    if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
      return cached.data;
    }
    const inFlight = this.inFlightDiscoverTv.get(cacheKey);
    if (inFlight) {
      return await inFlight;
    }
    const fetchPromise = (async () => {
      try {
        const results = await this.tmdbService.discoverTv(params);
        if (results && results.length > 0) {
          this.discoverTvCache.set(cacheKey, { data: results, timestamp: Date.now() });
        }
        return results || [];
      } finally {
        this.inFlightDiscoverTv.delete(cacheKey);
      }
    })();
    this.inFlightDiscoverTv.set(cacheKey, fetchPromise);
    return await fetchPromise;
  }

  /**
   * Fetches recommendations (prioritizing collaborative TMDB recommendations over noisy /similar)
   * for multiple seeds, annotating multi-seed overlap (`_seedHits`) and seed title (`_seedTitle`).
   */
  async getRecommendationsForSeeds(
    seeds: { tmdbId: number; isTv: boolean; title?: string }[],
  ): Promise<any[]> {
    if (!this.configService.isEnabled() || seeds.length === 0) return [];

    const now = Date.now();
    const candidateMap = new Map<string, any>();

    // Balance movie seeds and TV seeds: up to 4 movie seeds and up to 4 TV seeds (max 8 total)
    const movieSeeds = seeds.filter((s) => !s.isTv).slice(0, 4);
    const tvSeeds = seeds.filter((s) => s.isTv).slice(0, 4);
    const targetSeeds = [...movieSeeds, ...tvSeeds];

    const promises = targetSeeds.map(async (seed) => {
      const cacheKey = `${seed.isTv ? 'tv' : 'mv'}_${seed.tmdbId}`;
      const cached = this.recommendationsCache.get(cacheKey);
      let items: any[];
      if (cached && now - cached.timestamp < this.DISCOVERY_CACHE_TTL) {
        items = cached.data;
      } else {
        const recList = seed.isTv
          ? await this.tmdbService.getTvRecommendations(seed.tmdbId, 1)
          : await this.tmdbService.getMovieRecommendations(seed.tmdbId, 1);

        items = [];
        const seenIds = new Set<number>();
        if (Array.isArray(recList)) {
          for (const it of recList) {
            if (it?.id && !seenIds.has(it.id)) {
              seenIds.add(it.id);
              items.push({
                ...it,
                media_type: seed.isTv ? 'tv' : 'movie',
                _fromRecommendation: true,
              });
            }
          }
        }

        // Only pull /similar as a quality-filtered backfill if /recommendations was sparse
        if (items.length < 6) {
          const simList = seed.isTv
            ? await this.tmdbService.getSimilarTv(seed.tmdbId, 1)
            : await this.tmdbService.getSimilarMovies(seed.tmdbId, 1);
          if (Array.isArray(simList)) {
            for (const it of simList) {
              if (!it?.id || seenIds.has(it.id)) continue;
              if ((Number(it.vote_average) || 0) < 6.5 || (Number(it.vote_count) || 0) < 50) {
                continue;
              }
              seenIds.add(it.id);
              items.push({
                ...it,
                media_type: seed.isTv ? 'tv' : 'movie',
                _fromRecommendation: false,
              });
            }
          }
        }

        this.recommendationsCache.set(cacheKey, { data: items, timestamp: now });
      }

      return { items, seedTitle: seed.title };
    });

    const settled = await Promise.allSettled(promises);
    for (const res of settled) {
      if (res.status !== 'fulfilled' || !Array.isArray(res.value?.items)) continue;
      const seedTitle = res.value.seedTitle;
      for (const item of res.value.items) {
        if (!item?.id) continue;
        const typeKey = `${item.media_type === 'tv' ? 'tv' : 'mv'}:${item.id}`;
        const existing = candidateMap.get(typeKey);
        if (existing) {
          existing._seedHits = (existing._seedHits || 1) + 1;
          if (!existing._fromRecommendation && item._fromRecommendation) {
            existing._fromRecommendation = true;
            if (seedTitle) existing._seedTitle = seedTitle;
          }
        } else {
          candidateMap.set(typeKey, {
            ...item,
            _seedHits: 1,
            _seedTitle: seedTitle,
          });
        }
      }
    }

    return Array.from(candidateMap.values()).sort((a, b) => {
      const hitDiff = (b._seedHits || 1) - (a._seedHits || 1);
      if (hitDiff !== 0) return hitDiff;
      const recDiff = (b._fromRecommendation ? 1 : 0) - (a._fromRecommendation ? 1 : 0);
      if (recDiff !== 0) return recDiff;
      return (Number(b.vote_average) || 0) - (Number(a.vote_average) || 0);
    });
  }

  /**
   * Seeds enrichment cache with TMDB candidate metadata for a matched channel.
   * Gives instant high-resolution artwork, overview, release year, rating, and genres.
   */
  async seedEnrichmentFromTmdbItem(channel: Channel, item: any): Promise<void> {
    if (!channel?.id || !this.configService.isEnabled()) return;
    const existing = this.getEnrichmentSync(channel);
    if (existing) return;

    const isSeries = item.media_type === 'tv' || Number(channel.media_type) === MediaType.serie;
    const dateStr = item.release_date || item.first_air_date || '';
    const releaseYear = dateStr.length >= 4 ? dateStr.substring(0, 4) : undefined;
    const genres = Array.isArray(item.genres)
      ? item.genres.map((g: any) => (typeof g === 'string' ? g : g.name)).filter(Boolean)
      : undefined;

    const normPath = (p: unknown): string | undefined => {
      if (typeof p !== 'string') return undefined;
      const t = p.trim();
      if (!t) return undefined;
      return t.startsWith('/') ? t : `/${t}`;
    };

    const cleanPoster = normPath(item.poster_path);
    const rawBackdrop = normPath(item.backdrop_path);
    const cleanBackdrop = rawBackdrop && rawBackdrop !== cleanPoster ? rawBackdrop : undefined;

    const enrichment: TmdbMediaEnrichment = {
      providerItemId: channel.id,
      tmdbId: item.id,
      mediaType: isSeries ? 'tv' : 'movie',
      normalizedTitle: cleanMediaTitle(channel.name),
      matchedTitle: item.title || item.name || cleanMediaTitle(channel.name),
      originalTitle: item.original_title || item.original_name,
      matchConfidence: 0.95,
      overview: item.overview?.trim() || undefined,
      posterPath: cleanPoster,
      backdropPath: cleanBackdrop,
      releaseDate: dateStr || undefined,
      releaseYear,
      genres,
      rating: item.vote_average ? Math.round(item.vote_average * 10) / 10 : undefined,
      voteCount: item.vote_count,
      originalLanguage: item.original_language || undefined,
      originCountry: Array.isArray(item.origin_country) ? item.origin_country : undefined,
      lastUpdated: Date.now(),
    };

    await this.saveAndPublishEnrichment(enrichment);
  }

  /**
   * Backwards-compatible alias for seedEnrichmentFromTmdbItem.
   */
  async seedEnrichmentFromTrending(channel: Channel, item: any): Promise<void> {
    return this.seedEnrichmentFromTmdbItem(channel, item);
  }

  /**
   * Resolves and verifies TMDB title logo artwork for a channel.
   * Checks hot cache first; if logo is missing, fetches full details to verify artwork.
   * Returns valid logoPath or undefined if the title has no TMDB logo artwork.
   */
  async resolveChannelLogo(
    channel: Channel,
    tmdbId?: number,
    isTv?: boolean,
  ): Promise<string | undefined> {
    if (!channel?.id || !this.configService.isEnabled()) return undefined;

    const cached = this.getEnrichmentSync(channel);
    // Cached logo is only trusted if verified under the localized logo selection policy (logoVersion === 2)
    if (
      cached?.logoPath &&
      cached.logoVersion === 2 &&
      typeof cached.logoPath === 'string' &&
      cached.logoPath.trim() !== ''
    ) {
      return cached.logoPath;
    }

    const resolvedTmdbId = tmdbId || cached?.tmdbId;
    if (!resolvedTmdbId) return undefined;

    const isSeries =
      isTv !== undefined
        ? isTv
        : Number(channel.media_type) === MediaType.serie || (channel as any).series_id != null;

    try {
      const details = isSeries
        ? await this.tmdbService.getTvDetails(resolvedTmdbId)
        : await this.tmdbService.getMovieDetails(resolvedTmdbId);

      if (!details) return undefined;

      const title = cleanMediaTitle(channel.name);
      const enrichment = isSeries
        ? this.tmdbService.parseTvDetails(details, 1.0, title, channel.id)
        : this.tmdbService.parseMovieDetails(details, 1.0, title, channel.id);

      await this.saveAndPublishEnrichment(enrichment);
      return enrichment.logoPath && enrichment.logoPath.trim() !== '' ? enrichment.logoPath : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Fetches Korean TV shows from TMDB with config enabled check.
   */
  async getKoreanTv(
    page: number = 1,
    sortBy: string = 'popularity.desc',
    extraParams?: Record<string, string | number | undefined>
  ): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    return await this.tmdbService.getKoreanTv(page, sortBy, extraParams);
  }

  /**
   * Fetches Anime TV shows from TMDB with config enabled check.
   */
  async getAnimeTv(
    page: number = 1,
    sortBy: string = 'popularity.desc',
    extraParams?: Record<string, string | number | undefined>
  ): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    return await this.tmdbService.getAnimeTv(page, sortBy, extraParams);
  }

  /**
   * Fetches Anime movies from TMDB with config enabled check.
   */
  async getAnimeMovies(
    page: number = 1,
    sortBy: string = 'popularity.desc',
    extraParams?: Record<string, string | number | undefined>
  ): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    return await this.tmdbService.getAnimeMovies(page, sortBy, extraParams);
  }

  /**
   * Fetches animated TV shows from TMDB with config enabled check.
   */
  async getAnimationTv(
    page: number = 1,
    sortBy: string = 'popularity.desc',
    extraParams?: Record<string, string | number | undefined>
  ): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    return await this.tmdbService.getAnimationTv(page, sortBy, extraParams);
  }

  /**
   * Fetches animated movies from TMDB with config enabled check.
   */
  async getAnimationMovies(
    page: number = 1,
    sortBy: string = 'popularity.desc',
    extraParams?: Record<string, string | number | undefined>
  ): Promise<any[]> {
    if (!this.configService.isEnabled()) return [];
    return await this.tmdbService.getAnimationMovies(page, sortBy, extraParams);
  }
}

