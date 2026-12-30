import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  NgZone,
  OnDestroy,
  OnInit,
  Optional,
  Output,
  ViewChild,
} from "@angular/core";
import { invoke } from "@tauri-apps/api/core";
import { ToastrService } from "ngx-toastr";
import { Subscription, debounceTime, distinctUntilChanged, skip, tap } from "rxjs";
import { MemoryService } from "../../memory.service";
import { Channel } from "../../models/channel";
import { DiscoveryRow, HeroItem } from "../../models/discovery";
import { Filters } from "../../models/filters";
import { MediaType } from "../../models/mediaType";
import { NavTab } from "../../models/navTab";
import { SortType } from "../../models/sortType";
import { Source } from "../../models/source";
import { ViewMode } from "../../models/viewMode";
import {
  cleanCategoryTitle,
  cleanMediaTitle,
  extractQuality,
  extractYear,
  sanitizeEpisodeTitle,
  selectSynopsis,
} from "../../utils/media-presentation";
import {
  calculateDiceSimilarity,
  calculateTokenSimilarity,
  normalizeForComparison,
} from "../../utils/tmdb-matcher";
import { TmdbEnrichmentService, EnrichmentPriority } from "../../services/tmdb-enrichment.service";
import { TmdbConfigService } from "../../services/tmdb-config.service";
import { getTmdbBackdropUrl, getTmdbPosterUrl, getTmdbLogoUrl, getTmdbStillUrl } from "../../utils/tmdb-image";
import { TmdbMediaEnrichment } from "../../models/tmdb";
import { MovieDetailService } from "../../services/movie-detail.service";
import { TvDetailService } from "../../services/tv-detail.service";
import { VersionMatchingService } from "../../services/version-matching.service";
import {
  TmdbCacheService,
  CURRENT_LOGO_ALGO_VERSION,
  CURRENT_HERO_BACKDROP_ALGO_VERSION,
} from "../../services/tmdb-cache.service";
import { ContinueWatchingEntry } from "../../services/home-discovery-state.service";
import {
  HomeDiscoverySnapshot,
  HomeDiscoveryStateService,
} from "../../services/home-discovery-state.service";
import { EmbeddedPlayerService } from "../../services/embedded-player.service";
import { FavoritesService } from "../../services/favorites.service";
import { HeroFeedbackService, HeroFeedbackState } from "../../services/hero-feedback.service";
import { SplashScreenService } from "../../services/splash-screen.service";
import { AppPreferencesService } from "../../services/app-preferences.service";

export const BANNER_ROTATE_MS = 10000;
export const HERO_POOL_TARGET_SIZE = 24;
export const HERO_MAX_REPEATS_PER_POOL = 4;
export const HERO_REPEAT_COOLDOWN_POOLS = 2;
export const HERO_POOL_HISTORY_SIZE = 3;

export type ContentPreference = 'all' | 'english' | 'hindi' | 'korean';

export interface DiscoveryCardView {
  channel: Channel;
  trackKey: any;
  isCw: boolean;
  isNextEpisode: boolean;
  isTvShow: boolean;
  artworkUrl: string | undefined;
  isBroken: boolean;
  cleanTitle: string;
  releaseYear?: string;
  watchProgress: number;
}
export type HeroCategory = "english" | "hindi" | "korean" | "uk" | "anime" | "international";
export type HeroPoolBucket = "top_rated" | "indian" | "korean" | "because_watched" | "trending";

export interface HeroTmdbBuckets {
  topRatedMovies: any[];
  topRatedTv: any[];
  indianMovies: any[];
  indianTv: any[];
  koreanMovies: any[];
  koreanTv: any[];
  trendingMovies: any[];
  trendingTv: any[];
}

export interface MixedGenreDef {
  id: string;
  title: string;
  icon: string;
  patterns: RegExp[];
  tmdbGenres: string[];
}

export const MIXED_GENRES: MixedGenreDef[] = [
  {
    id: "action-adventure",
    title: "Action & Adventure",
    icon: "bookmark",
    patterns: [/\b(action|adventure|martial\s*arts)\b/i],
    tmdbGenres: ["action", "adventure"],
  },
  {
    id: "drama-romance",
    title: "Drama & Romance",
    icon: "bookmark",
    patterns: [/\b(drama|romance|romantic)\b/i],
    tmdbGenres: ["drama", "romance"],
  },
  {
    id: "crime-thriller",
    title: "Crime & Thriller",
    icon: "bookmark",
    patterns: [/\b(crime|thriller|gangster|heist)\b/i],
    tmdbGenres: ["crime", "thriller"],
  },
  {
    id: "comedy-romance",
    title: "Comedy & Romance",
    icon: "bookmark",
    patterns: [/\b(comedy|romance|rom-?com|comic)\b/i],
    tmdbGenres: ["comedy", "romance"],
  },
  {
    id: "scifi-fantasy",
    title: "Sci-Fi & Fantasy",
    icon: "bookmark",
    patterns: [/\b(sci-?fi|science\s*fiction|fantasy|superhero)\b/i],
    tmdbGenres: ["science fiction", "fantasy", "sci-fi & fantasy"],
  },
  {
    id: "horror-thriller",
    title: "Horror & Thriller",
    icon: "bookmark",
    patterns: [/\b(horror|thriller|spooky|terror)\b/i],
    tmdbGenres: ["horror", "thriller"],
  },
  {
    id: "mystery-suspense",
    title: "Mystery & Suspense",
    icon: "bookmark",
    patterns: [/\b(mystery|suspense|detective|spy|espionage)\b/i],
    tmdbGenres: ["mystery", "suspense"],
  },
];

@Component({
  selector: "app-home-discovery",
  templateUrl: "./home-discovery.component.html",
  styleUrl: "./home-discovery.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HomeDiscoveryComponent implements OnInit, AfterViewInit, OnDestroy {
  @Input()
  set isSearchOpen(value: boolean) {
    const next = !!value;
    if (next === this._isSearchOpen) return;
    this._isSearchOpen = next;
    this.updateHeroTimer();
  }
  get isSearchOpen(): boolean {
    return this._isSearchOpen;
  }

  @ViewChild('heroBanner')
  set heroBannerRef(ref: ElementRef<HTMLElement> | undefined) {
    const el = ref?.nativeElement;
    if (el === this.heroBannerEl) return;
    this.disconnectHeroViewportObserver();
    this.heroBannerEl = el;
    if (el && !this.isDestroyed) {
      this.observeHeroViewport(el);
    }
  }

  @Output() play = new EventEmitter<Channel>();
  @Output() resume = new EventEmitter<Channel>();
  @Output() openSeries = new EventEmitter<Channel>();
  @Output() navigateTab = new EventEmitter<NavTab>();

  heroItems: HeroItem[] = [];
  masterHeroItems: HeroItem[] = [];
  currentHeroIndex: number = 0;
  discoveryRows: DiscoveryRow[] = [];
  masterDiscoveryRows: DiscoveryRow[] = [];
  loading: boolean = true;
  hasAnyContent: boolean = false;
  tmdbRecommendationsUnavailable: boolean = false;
  groupsMap: Map<number, string> = new Map();
  imageErrorSet: Set<number> = new Set();
  isHeroHovered: boolean = false;

  selectedContentPref: ContentPreference = 'all';

  trackByRowId = (_index: number, row: DiscoveryRow): string => {
    return row.id;
  };

  trackByChannelId = (_index: number, item: Channel): any => {
    return item ? (item.id != null ? item.id : (item.url || item.name)) : _index;
  };

  trackByCardId = (_index: number, card: DiscoveryCardView): any => {
    return card ? card.trackKey : _index;
  };

  private rowCardViewVersion = 0;
  private rowCardViewCache = new WeakMap<
    DiscoveryRow,
    { itemsRef: Channel[]; length: number; version: number; cards: DiscoveryCardView[] }
  >();

  private invalidateRowCardViews(): void {
    this.rowCardViewVersion++;
  }

  getRowCards(row: DiscoveryRow): DiscoveryCardView[] {
    const cached = this.rowCardViewCache.get(row);
    if (
      cached &&
      cached.itemsRef === row.items &&
      cached.length === row.items.length &&
      cached.version === this.rowCardViewVersion
    ) {
      return cached.cards;
    }

    const isCw = row.id === 'row-continue-watching';
    const cards: DiscoveryCardView[] = row.items.map((item, idx) => ({
      channel: item,
      trackKey: this.trackByChannelId(idx, item),
      isCw,
      isNextEpisode: isCw ? this.isNextEpisodeCard(item) : false,
      isTvShow: this.isTvShow(item),
      artworkUrl: isCw ? this.getContinueWatchingArtwork(item) : this.getCardArtwork(item),
      isBroken: this.isImageBroken(item.id),
      cleanTitle: isCw ? this.getContinueWatchingTitle(item) : this.getCleanTitle(item),
      releaseYear: this.getCardYear(item),
      watchProgress: isCw ? this.getWatchProgress(item) : 0,
    }));

    this.rowCardViewCache.set(row, {
      itemsRef: row.items,
      length: row.items.length,
      version: this.rowCardViewVersion,
      cards,
    });
    return cards;
  }

  trackHeroBy = (_index: number, hero?: HeroItem): number | string => {
    return hero?.channel?.id ?? hero?.cleanTitle ?? _index;
  };

  // State tracking for row horizontal overflow / scroll arrows
  rowCanScrollLeft: { [rowId: string]: boolean } = {};
  rowCanScrollRight: { [rowId: string]: boolean } = {};
  private resizeObserver?: ResizeObserver;
  private rowScrollHandler?: (event: Event) => void;
  private rafScrollChecks = new Map<string, number>();
  private initScrollCheckTimers: ReturnType<typeof setTimeout>[] = [];
  private rowScrollingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private rowCardStepCache = new Map<string, number>();
  private rowPreloadedEndIndex = new Map<string, number>();

  // Hero pool state & transition
  isTransitioning: boolean = false;
  outgoingBackdropUrl?: string;
  allLoadedMovies: Channel[] = [];
  allLoadedSeries: Channel[] = [];
  allRecommended: Channel[] = [];
  private hiddenChannelIds = new Set<number>();
  private hiddenGroupIds = new Set<number>();
  private transitionTimeout?: any;
  private transitionResetTimeout?: any;
  private outgoingBackdropTimer?: any;
  private preloadedImages = new Set<HTMLImageElement>();
  private preloadedImageUrls = new Set<string>();
  private heroOriginalUpgradeUrls = new Set<string>();
  private cwOriginalUpgradeUrls = new Set<string>();
  private decodedOriginalUrls = new Set<string>();
  private decodedHeroLogoUrls = new Set<string>();
  private failedHeroLogoUrls = new Set<string>();
  private pendingHeroLogoLoads = new Map<string, Promise<boolean>>();
  private heroBackdropRotationCache?: Map<number, { idx: number; path: string }>;
  private isWindowFocused: boolean =
    typeof document === 'undefined' || typeof document.hasFocus !== 'function' ? true : document.hasFocus();
  private pendingHeroPreload: boolean = false;
  private visibilityChangeHandler?: () => void;
  private windowBlurHandler?: () => void;
  private windowFocusHandler?: () => void;
  private cachedPaginationKey = '';
  private cachedPaginationIndicators: { targetIndex: number; isActive: boolean }[] = [];
  private cachedActiveSlotIndex = 0;
  pendingHeroIndex?: number;
  isHeroIndicatorResetting: boolean = false;
  heroFillCycle: number = 0;

  // Continue Watching deduplication & state tracking
  groupedHistoryIds: Map<number, number[]> = new Map();
  loadedSeries: Channel[] = [];
  seriesNameMap: Map<string, string> = new Map();
  seriesLookupMap: Map<string, Channel> = new Map();
  episodeStillMap: Map<number | string, string> = new Map();
  private inFlightStillFetches: Set<number | string> = new Set();
  private failedStillFetches = new Set<number | string>();
  private nextEpisodeCardIds = new Set<number>();
  private cwProgressByChannelId = new Map<number, ContinueWatchingEntry>();
  private cwNextEpisodeByChannelId = new Map<number, Channel>();
  private cwTmdbIdByChannelId = new Map<number, number>();
  private cwProgressPctCache = new Map<number, number>();
  private cwSyncedLegacyIds = new Set<number>();

  // Deduplication & cross-row tracking for dynamic recommendations
  private koreanRowNorms = new Set<string>();
  private animeRowNorms = new Set<string>();
  private seasonNumCache = new Map<number, number>();

  // High-performance template memoization maps (eliminate per-frame regex and array scans)
  private cleanTitleCache = new Map<number | string, string>();
  private cwTitleCache = new Map<number | string, string>();
  private isTvShowCache = new Map<number | string, boolean>();
  private cardArtworkCache = new Map<number | string, string | undefined>();
  private cwArtworkCache = new Map<number | string, string | undefined>();
  private cachedWatchProgressStore: Record<string, any> | null = null;
  private lastWatchProgressReadTime: number = 0;

  protected invokeIpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    return invoke<T>(cmd, args);
  }

  readonly BANNER_ROTATE_MS = BANNER_ROTATE_MS;
  private heroTimer?: any;
  private heroTimerStartTime: number = 0;
  private heroRemainingMs: number = BANNER_ROTATE_MS;
  heroDotAnimationDelayMs: number = 0;
  isHeroTimerPaused: boolean = false;
  private isHeroFocused: boolean = false;
  private isHeroDragging: boolean = false;
  private isHeroInViewport: boolean = true;
  private isAppLocked: boolean = false;
  private _isSearchOpen: boolean = false;
  private hasRestoredHeroCountdown: boolean = false;
  private heroBannerEl?: HTMLElement;
  private heroViewportObserver?: IntersectionObserver;
  private subs: Subscription[] = [];
  private isDestroyed: boolean = false;
  private discoveryLoadRequestId = 0;
  private continueWatchingRefreshId = 0;
  private cwLastAppliedRefreshId = 0;
  private cwResolutionEpoch = 0;
  private inFlightCatalogMatches = new Map<string, Promise<Channel | null>>();
  private negativeCatalogMatchKeys = new Set<string>();
  private heroDiscoveryPromise?: Promise<HeroTmdbBuckets>;
  private personalizedDiscoveryPromise?: Promise<{
    items: { item: any; isTv: boolean; fromSeed: boolean }[];
    userGenreSet: Set<string>;
  }>;
  private userGenreSet = new Set<string>();
  private userGenreWeights = new Map<string, number>();
  private userLanguageWeights = new Map<string, number>();
  private personalizedSeedTitleByChannelId = new Map<number, string>();
  private personalizedSeedHitsByChannelId = new Map<number, number>();
  private heroSelectedSeedIds = new Set<number>();
  private heroTrendingChannelIds = new Set<number>();
  private heroBucketByChannelId = new Map<number, HeroPoolBucket>();
  private lastHeroBucketInputs?: {
    topRatedMovies: Channel[];
    topRatedTv: Channel[];
    indianMovies: Channel[];
    indianTv: Channel[];
    koreanMovies: Channel[];
    koreanTv: Channel[];
    becauseWatchedMovies: Channel[];
    becauseWatchedTv: Channel[];
    trendingMovies: Channel[];
    trendingTv: Channel[];
    fallbackMovies: Channel[];
    fallbackSeries: Channel[];
  };
  private lastHistoryRes: Channel[] = [];
  private lastFavoritesRes: Channel[] = [];

  // Concurrency limiter for SQLite searches to prevent thrashing Rusqlite/IPC
  private dbSearchConcurrency = 0;
  private readonly MAX_CONCURRENT_DB_SEARCHES = 4;
  private dbSearchQueue: (() => void)[] = [];

  // Fast in-memory catalog index to turn candidate searches into instant O(1) lookups
  private catalogPoolById = new Map<number, Channel>();
  private catalogPoolByNormTitle = new Map<string, Channel[]>();
  private catalogPoolByExactClean = new Map<string, Channel[]>();

  private scrollCheckTimer: any = null;

  private yieldToMain(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  private async fetchSafeWithLimiter(filters: Filters): Promise<Channel[]> {
    if (this.dbSearchConcurrency >= this.MAX_CONCURRENT_DB_SEARCHES) {
      await new Promise<void>((resolve) => this.dbSearchQueue.push(resolve));
    }
    this.dbSearchConcurrency++;
    try {
      return await this.fetchSafe(filters);
    } finally {
      this.dbSearchConcurrency--;
      const next = this.dbSearchQueue.shift();
      if (next) next();
    }
  }

  private isEpisodeChannel(channel?: Channel | null): boolean {
    return !!(
      channel &&
      (channel.series_id != null ||
        channel.season_id != null ||
        channel.episode_num != null)
    );
  }

  private isValidCatalogMatch(
    cand: Channel | undefined | null,
    isTv: boolean
  ): cand is Channel {
    if (!cand || this.isChannelHidden(cand) || this.isEpisodeChannel(cand)) {
      return false;
    }
    return isTv
      ? cand.media_type === MediaType.serie
      : cand.media_type === MediaType.movie;
  }

  private indexChannelsInPool(channels: Channel[]): void {
    if (!channels || channels.length === 0) return;
    for (const c of channels) {
      if (!c || !c.id) continue;
      this.catalogPoolById.set(c.id, c);
      if (this.isEpisodeChannel(c)) continue;
      const clean = cleanMediaTitle(c.name).toLowerCase();
      if (clean) {
        let cleanList = this.catalogPoolByExactClean.get(clean);
        if (!cleanList) {
          cleanList = [];
          this.catalogPoolByExactClean.set(clean, cleanList);
        }
        if (!cleanList.some((item) => item.id === c.id)) {
          cleanList.push(c);
        }

        const norm = this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(clean)
        );
        let normList = this.catalogPoolByNormTitle.get(norm);
        if (!normList) {
          normList = [];
          this.catalogPoolByNormTitle.set(norm, normList);
        }
        if (!normList.some((item) => item.id === c.id)) {
          normList.push(c);
        }
      }
    }
  }

  private debouncedCheckAllRowsScrollState(): void {
    if (this.scrollCheckTimer) {
      clearTimeout(this.scrollCheckTimer);
    }
    this.scrollCheckTimer = setTimeout(() => {
      this.scrollCheckTimer = null;
      if (!this.isDestroyed) {
        this.checkAllRowsScrollState();
        this.cdr.markForCheck();
      }
    }, 100);
  }

  private getOrStartHeroTmdbDiscovery(): Promise<HeroTmdbBuckets> {
    if (!this.heroDiscoveryPromise) {
      const promise = this.loadHeroTmdbDiscovery().then((buckets) => {
        const hasAny =
          buckets.topRatedMovies.length > 0 ||
          buckets.topRatedTv.length > 0 ||
          buckets.indianMovies.length > 0 ||
          buckets.indianTv.length > 0 ||
          buckets.koreanMovies.length > 0 ||
          buckets.koreanTv.length > 0 ||
          buckets.trendingMovies.length > 0 ||
          buckets.trendingTv.length > 0;
        if (!hasAny && this.heroDiscoveryPromise === promise) {
          this.heroDiscoveryPromise = undefined;
        }
        return buckets;
      });
      this.heroDiscoveryPromise = promise;
    }
    return this.heroDiscoveryPromise;
  }

  private getOrStartPersonalizedDiscovery(
    history: Channel[],
    favorites: Channel[]
  ): Promise<{ items: { item: any; isTv: boolean; fromSeed: boolean }[]; userGenreSet: Set<string> }> {
    if (!this.personalizedDiscoveryPromise) {
      const promise = this.loadPersonalizedTmdbCandidates(history, favorites).then((result) => {
        if ((!result?.items || result.items.length === 0) && this.personalizedDiscoveryPromise === promise) {
          this.personalizedDiscoveryPromise = undefined;
        }
        return result;
      });
      this.personalizedDiscoveryPromise = promise;
    }
    return this.personalizedDiscoveryPromise;
  }

  private mapLangToHeroCategory(language?: string): HeroCategory | undefined {
    const lang = (language || "").toLowerCase().trim();
    if (!lang) return undefined;
    if (lang === "en") return "english";
    if (["hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu"].includes(lang)) return "hindi";
    if (lang === "ko") return "korean";
    if (lang === "ja") return "anime";
    if (["es", "fr", "de", "it", "da", "sv", "no", "nb", "nn", "fi"].includes(lang)) {
      return "international";
    }
    return undefined;
  }

  private buildUserTasteProfileSync(history: Channel[], favorites: Channel[]): void {
    const genreWeights = new Map<string, number>();
    const langWeights = new Map<string, number>();
    const genreSet = new Set<string>();

    const recordMeta = (ch: Channel, weight: number) => {
      const target = this.isTvShow(ch) ? (this.findSeriesChannelSync(ch) || ch) : ch;
      const cached =
        this.tmdbEnrichment.getEnrichmentSync(target) ||
        (target !== ch ? this.tmdbEnrichment.getEnrichmentSync(ch) : undefined);

      if (cached?.genres) {
        for (const g of cached.genres) {
          const norm = g?.toLowerCase().trim();
          if (norm) {
            genreSet.add(norm);
            genreWeights.set(norm, (genreWeights.get(norm) || 0) + weight);
          }
        }
      }

      const lang = (cached?.originalLanguage || "").toLowerCase().trim();
      if (lang) {
        langWeights.set(lang, (langWeights.get(lang) || 0) + weight);
      } else if (this.matchesContentPreference(target, "hindi")) {
        langWeights.set("hi", (langWeights.get("hi") || 0) + weight * 0.7);
      } else if (this.matchesContentPreference(target, "korean")) {
        langWeights.set("ko", (langWeights.get("ko") || 0) + weight * 0.7);
      }
    };

    (favorites || []).slice(0, 12).forEach((fav) => {
      if (fav) recordMeta(fav, 3);
    });
    (history || []).slice(0, 14).forEach((hist, idx) => {
      if (hist) recordMeta(hist, idx < 5 ? 2.5 : 1.5);
    });

    this.userGenreSet = genreSet;
    this.userGenreWeights = genreWeights;
    this.userLanguageWeights = langWeights;
  }

  private async loadPersonalizedTmdbCandidates(
    history: Channel[],
    favorites: Channel[]
  ): Promise<{ items: { item: any; isTv: boolean; fromSeed: boolean }[]; userGenreSet: Set<string> }> {
    this.buildUserTasteProfileSync(history, favorites);

    const seedTmdbIds = new Set<number>();
    const seedFranchises = new Set<string>();
    const movieSeeds: { tmdbId: number; isTv: boolean; title?: string }[] = [];
    const tvSeeds: { tmdbId: number; isTv: boolean; title?: string }[] = [];

    const seedCandidates: { ch: Channel; weight: number }[] = [
      ...(favorites || []).slice(0, 8).map((ch) => ({ ch, weight: 3 })),
      ...(history || []).slice(0, 10).map((ch, idx) => ({ ch, weight: idx < 4 ? 2.5 : 1.5 })),
    ];

    for (const { ch, weight } of seedCandidates) {
      if (!ch) continue;
      const isTv = this.isTvShow(ch);
      const targetCh = isTv ? (this.findSeriesChannelSync(ch) || ch) : ch;
      let cached =
        this.tmdbEnrichment.getEnrichmentSync(targetCh) ||
        (targetCh !== ch ? this.tmdbEnrichment.getEnrichmentSync(ch) : undefined);

      if (!cached && targetCh.id) {
        cached = await this.tmdbEnrichment.getEnrichment(targetCh, false);
        if (cached) {
          if (cached.genres) {
            for (const g of cached.genres) {
              const norm = g?.toLowerCase().trim();
              if (norm) {
                this.userGenreSet.add(norm);
                this.userGenreWeights.set(norm, (this.userGenreWeights.get(norm) || 0) + weight);
              }
            }
          }
          const lang = (cached.originalLanguage || "").toLowerCase().trim();
          if (lang) {
            this.userLanguageWeights.set(lang, (this.userLanguageWeights.get(lang) || 0) + weight);
          }
        }
      }

      if (!cached?.tmdbId || seedTmdbIds.has(cached.tmdbId)) continue;

      const seedName = isTv
        ? (this.getSeriesTitle(ch) || cleanMediaTitle(targetCh.name))
        : cleanMediaTitle(targetCh.name);
      const franchise = this.getFranchiseKey(seedName || targetCh.name);
      if (franchise && seedFranchises.has(franchise)) continue;

      if (isTv) {
        if (tvSeeds.length < 4) {
          tvSeeds.push({ tmdbId: cached.tmdbId, isTv: true, title: cached.matchedTitle || seedName });
          seedTmdbIds.add(cached.tmdbId);
          if (franchise) seedFranchises.add(franchise);
        }
      } else {
        if (movieSeeds.length < 4) {
          movieSeeds.push({ tmdbId: cached.tmdbId, isTv: false, title: cached.matchedTitle || seedName });
          seedTmdbIds.add(cached.tmdbId);
          if (franchise) seedFranchises.add(franchise);
        }
      }
    }

    const seeds = [...movieSeeds, ...tvSeeds];

    console.log(
      `[HeroDiscovery] Personalized seeds: ${movieSeeds.length} movie seeds, ${tvSeeds.length} TV seeds, ${this.userGenreSet.size} user genres, ${this.userLanguageWeights.size} languages`
    );

    const candidateMap = new Map<string, { item: any; isTv: boolean; fromSeed: boolean }>();

    if (seeds.length > 0) {
      try {
        const seedRecommendations = await this.tmdbEnrichment.getRecommendationsForSeeds(seeds);
        if (Array.isArray(seedRecommendations)) {
          for (const item of seedRecommendations) {
            if (!item?.id) continue;
            const isTv = item.media_type === "tv" || !!item.first_air_date;
            const key = `${isTv ? "tv" : "movie"}:${item.id}`;
            if (!candidateMap.has(key)) {
              candidateMap.set(key, { item, isTv, fromSeed: true });
            }
          }
        }
      } catch (err) {
        console.warn("[HeroDiscovery] Failed to fetch seed recommendations:", err);
      }
    }

    // Augmented fallback: If seeds yielded fewer than 10 candidates (e.g. cold start), add top-rated/trending
    if (candidateMap.size < 10) {
      const [topMovies, topTv, trending] = await Promise.allSettled([
        this.tmdbEnrichment.getTopRatedMovies(1),
        this.tmdbEnrichment.getTopRatedTv(1),
        this.tmdbEnrichment.getTrendingMovies("week"),
      ]);
      if (topMovies.status === "fulfilled" && Array.isArray(topMovies.value)) {
        for (const item of topMovies.value) {
          const key = `movie:${item?.id}`;
          if (item?.id && !candidateMap.has(key)) {
            candidateMap.set(key, { item, isTv: false, fromSeed: false });
          }
        }
      }
      if (topTv.status === "fulfilled" && Array.isArray(topTv.value)) {
        for (const item of topTv.value) {
          const key = `tv:${item?.id}`;
          if (item?.id && !candidateMap.has(key)) {
            candidateMap.set(key, { item, isTv: true, fromSeed: false });
          }
        }
      }
      if (trending.status === "fulfilled" && Array.isArray(trending.value)) {
        for (const item of trending.value) {
          const key = `movie:${item?.id}`;
          if (item?.id && !candidateMap.has(key)) {
            candidateMap.set(key, { item, isTv: false, fromSeed: false });
          }
        }
      }
    }

    const items = Array.from(candidateMap.values());
    const persMovies = items.filter((it) => !it.isTv).length;
    const persTv = items.filter((it) => it.isTv).length;
    console.log(
      `[HeroDiscovery] Personalized candidates: ${persMovies} movies, ${persTv} TV series`
    );

    return { items, userGenreSet: this.userGenreSet };
  }

  private async matchCandidatesConcurrently<T>(
    items: T[],
    batchSize: number,
    matcher: (item: T) => Promise<Channel | null>,
    maxMatches: number,
    onMatchesUpdate?: (matches: Channel[]) => void,
    shouldInclude?: (matched: Channel, item: T, currentCount: number) => boolean
  ): Promise<Channel[]> {
    const matchedChannels: Channel[] = [];
    const seenNorms = new Set<string>();
    const seenFranchises = new Set<string>();

    for (let i = 0; i < items.length; i += batchSize) {
      if (matchedChannels.length >= maxMatches) break;
      const chunk = items.slice(i, i + batchSize);
      const results = await Promise.all(chunk.map((item) => matcher(item)));

      let addedAny = false;
      for (let j = 0; j < results.length; j++) {
        if (matchedChannels.length >= maxMatches) break;
        const matched = results[j];
        const origItem = chunk[j];
        if (matched && matched.id) {
          const norm = this.versionMatching.normalizeNumberTokens(
            normalizeForComparison(cleanMediaTitle(matched.name))
          );
          if (seenNorms.has(norm)) continue;

          const franchise = this.getFranchiseKey(matched.name);
          if (seenFranchises.has(franchise)) continue;

          if (shouldInclude && !shouldInclude(matched, origItem, matchedChannels.length)) {
            continue;
          }

          seenNorms.add(norm);
          seenFranchises.add(franchise);
          matchedChannels.push(matched);
          addedAny = true;
        }
      }

      if (addedAny && onMatchesUpdate && matchedChannels.length >= 4) {
        onMatchesUpdate([...matchedChannels]);
      }
    }

    return matchedChannels;
  }

  constructor(
    public memory: MemoryService,
    private toastr: ToastrService,
    public tmdbEnrichment: TmdbEnrichmentService,
    public tmdbConfig: TmdbConfigService,
    public tmdbCache: TmdbCacheService,
    public discoveryState: HomeDiscoveryStateService,
    private movieDetailService: MovieDetailService,
    private tvDetailService: TvDetailService,
    public versionMatching: VersionMatchingService,
    public embeddedPlayer: EmbeddedPlayerService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private splashScreen: SplashScreenService,
    private favoritesService: FavoritesService,
    @Optional() private appPreferences?: AppPreferencesService,
    @Optional() private heroFeedback?: HeroFeedbackService,
  ) {}

  ngOnInit(): void {
    this.repairPersistedNextEpisodes();
    const savedPref = localStorage.getItem("fred_tv_home_content_pref") as ContentPreference | null;
    if (savedPref && ["all", "english", "hindi", "korean"].includes(savedPref)) {
      this.selectedContentPref = savedPref;
    }

    if (this.appPreferences?.isLocked$) {
      this.isAppLocked = this.appPreferences.isLocked$.value;
      this.subs.push(
        this.appPreferences.isLocked$.subscribe((locked) => {
          if (this.isDestroyed || this.isAppLocked === locked) return;
          this.isAppLocked = locked;
          this.updateHeroTimer();
        }),
      );
    }

    this.subs.push(
      this.discoveryState.discoveryUpdated$.subscribe((snapshot) => {
        if (this.isDestroyed) return;
        this.syncFromSnapshot(snapshot);
      }),
    );

    this.subs.push(
      this.discoveryState.hiddenItemsRemoved$.subscribe(({ channelIds, groupIds }) => {
        if (this.isDestroyed) return;
        this.applyHiddenIds(channelIds, groupIds, false);
        this.cdr.markForCheck();
      }),
    );

    // Refresh Continue Watching whenever last_watched is updated in the database
    this.subs.push(
      this.embeddedPlayer.lastWatchedUpdated$.subscribe(() => {
        this.refreshContinueWatching();
      }),
    );

    // Refresh Continue Watching when an async watch_history DB write commits while Home is visible
    if (this.embeddedPlayer.watchProgressPersisted$) {
      this.subs.push(
        this.embeddedPlayer.watchProgressPersisted$.subscribe(() => {
          if (this.isDestroyed || this.embeddedPlayer.isPlayingEmbedded) return;
          this.refreshContinueWatching();
        }),
      );
    }

    // Refresh Continue Watching whenever embedded player stops/closes and pause hero during playback
    let wasPlaying = false;
    this.subs.push(
      this.embeddedPlayer.isPlayingEmbedded$.subscribe((isPlaying) => {
        if (wasPlaying && !isPlaying) {
          this.refreshContinueWatching();
        }
        wasPlaying = isPlaying;
        if (!this.isDestroyed) {
          this.updateHeroTimer();
        }
      }),
    );

    const cachedSnapshot = this.discoveryState.getSnapshot();
    if (cachedSnapshot && this.discoveryState.hasCachedContent(cachedSnapshot)) {
      this.syncFromSnapshot(cachedSnapshot);
      this.loading = false;
      this.hasAnyContent = true;
      if (this.currentHero?.imageUrl || !this.tmdbConfig.isEnabled()) {
        this.markHeroReadyAfterDecode(this.currentHero?.imageUrl);
      }
      if ((cachedSnapshot.tmdbRows && cachedSnapshot.tmdbRows.length > 0) || !this.tmdbConfig.isEnabled()) {
        this.splashScreen.markRowsReady();
      }
      this.cdr.markForCheck();
    }

    if (this.tmdbConfig.isEnabled() && this.discoveryState.isFresh()) {
      this.getOrStartHeroTmdbDiscovery();
    }

    if (!this.discoveryState.isFresh()) {
      if (this.memory.Sources.size > 0) {
        this.refreshContinueWatching();
      }
      this.loadDiscovery();
    } else {
      void this.syncHiddenIdsFromDb();
      this.refreshContinueWatching();
      this.refreshFavorites();
    }

    this.subs.push(
      this.memory.Refresh.subscribe(() => {
        this.loadDiscovery(true);
      }),
    );

    this.subs.push(
      this.discoveryState.sourceDataInvalidated$
        .pipe(
          tap((event) => {
            if (this.isDestroyed) return;
            if (event.type === 'deleted' && event.sourceId != null) {
              this.memory.Sources.delete(event.sourceId);
            }
            this.catalogPoolById.clear();
            this.catalogPoolByNormTitle.clear();
            this.catalogPoolByExactClean.clear();
            this.negativeCatalogMatchKeys.clear();
            this.inFlightCatalogMatches.clear();
            if (event.type === 'deleted') {
              this.stopHeroTimer(false);
              this.heroItems = [];
              this.masterHeroItems = [];
              this.masterDiscoveryRows = [];
              this.discoveryRows = [];
              this.allRecommended = [];
              this.allLoadedMovies = [];
              this.allLoadedSeries = [];
              this.loadedSeries = [];
              this.lastHeroBucketInputs = undefined;
              this.seriesNameMap.clear();
              this.seriesLookupMap.clear();
              this.groupsMap.clear();
              this.hasAnyContent = false;
              this.cdr.markForCheck();
            }
          }),
          debounceTime(400),
        )
        .subscribe(() => {
          if (this.isDestroyed) return;
          this.loadDiscovery(true);
        }),
    );

    // React immediately when TMDB is enabled/disabled or the token changes in Settings
    this.subs.push(
      this.tmdbConfig.config$
        .pipe(
          distinctUntilChanged(
            (a, b) => a.enabled === b.enabled && (a.token || "").trim() === (b.token || "").trim(),
          ),
          skip(1),
          debounceTime(350),
        )
        .subscribe(() => {
          if (this.isDestroyed) return;
          this.heroDiscoveryPromise = undefined;
          this.personalizedDiscoveryPromise = undefined;
          this.negativeCatalogMatchKeys.clear();
          this.inFlightCatalogMatches.clear();
          this.discoveryState.clearCache();
          this.tmdbRecommendationsUnavailable = !this.tmdbConfig.isEnabled();
          this.loadDiscovery(true);
        }),
    );

    // Subscribe to immediate cross-component favorites synchronization
    this.subs.push(
      this.favoritesService.favoriteChanged$.subscribe((event) => {
        if (this.isDestroyed) return;
        const channelId = event.channelId;
        const isFav = event.isFavorite;

        // 1. Update hero item instances
        if (this.currentHero?.channel && Number(this.currentHero.channel.id) === Number(channelId)) {
          this.currentHero.channel.favorite = isFav;
        }
        for (const hero of this.heroItems) {
          if (hero.channel && Number(hero.channel.id) === Number(channelId)) {
            hero.channel.favorite = isFav;
          }
        }
        for (const hero of this.masterHeroItems) {
          if (hero.channel && Number(hero.channel.id) === Number(channelId)) {
            hero.channel.favorite = isFav;
          }
        }

        // 2. Update all items in non-favorites discovery rows
        for (const row of this.masterDiscoveryRows) {
          if (row.id !== "row-favorites") {
            for (const item of row.items) {
              if (Number(item.id) === Number(channelId)) {
                item.favorite = isFav;
              }
            }
          }
        }

        // 3. Immediately synchronize the Home Favorites row ("row-favorites")
        const favRowIndex = this.masterDiscoveryRows.findIndex((r) => r.id === "row-favorites");
        if (isFav) {
          const targetChannel =
            event.channel ||
            this.catalogPoolById.get(channelId) ||
            this.findChannelInAllRows(channelId);

          if (targetChannel) {
            targetChannel.favorite = true;
            if (favRowIndex !== -1) {
              const favRow = this.masterDiscoveryRows[favRowIndex];
              const existingIdx = favRow.items.findIndex((i) => Number(i.id) === Number(channelId));
              if (existingIdx !== -1) {
                favRow.items[existingIdx].favorite = true;
              } else {
                favRow.items.unshift(targetChannel);
              }
              favRow.badge = `${favRow.items.length}`;
            } else {
              const newFavRow: DiscoveryRow = {
                id: "row-favorites",
                title: "Your Favorites",
                icon: "star",
                badge: "1",
                items: [targetChannel],
              };
              this.masterDiscoveryRows.push(newFavRow);
              this.masterDiscoveryRows.sort(
                (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
              );
            }
          }
        } else {
          if (favRowIndex !== -1) {
            const favRow = this.masterDiscoveryRows[favRowIndex];
            favRow.items = favRow.items.filter((i) => Number(i.id) !== Number(channelId));
            favRow.badge = `${favRow.items.length}`;
            if (favRow.items.length === 0) {
              this.masterDiscoveryRows.splice(favRowIndex, 1);
            }
          }
        }

        this.applyContentPreferences();
        this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
        this.cacheLocalRows();
        this.cdr.markForCheck();
      }),
    );

    // Subscribe to TMDB background enrichment updates
    this.subs.push(
      this.tmdbEnrichment.enrichmentUpdated$.subscribe((enrichment) => {
        if (this.isDestroyed) return;
        this.applyEnrichmentUpdate(enrichment);
      }),
    );

    this.attachActivityListeners();
    this.updateHeroTimer();
  }

  ngAfterViewInit(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(() => {
          this.rowCardStepCache.clear();
          this.checkAllRowsScrollState();
        });
        const container = document.querySelector('.discovery-rows-container');
        if (container) {
          this.resizeObserver.observe(container);
        }
      });
    }

    // Attach passive capture scroll & interrupt listeners outside Angular Zone
    this.ngZone.runOutsideAngular(() => {
      this.rowScrollHandler = (event: Event) => {
        const target = event.target as HTMLElement;
        if (!target || !target.classList?.contains('row-track') || !target.id) return;
        this.markRowScrolling(target.id, target);
        this.scheduleScrollStateCheck(target.id, target);
      };
      const container = document.querySelector('.discovery-rows-container');
      if (container) {
        container.addEventListener('scroll', this.rowScrollHandler, { passive: true, capture: true });
      }
    });

    this.initScrollCheckTimers.push(
      setTimeout(() => {
        if (this.isDestroyed) return;
        this.checkAllRowsScrollState();
      }, 100),
      setTimeout(() => {
        if (this.isDestroyed) return;
        this.checkAllRowsScrollState();
      }, 500),
    );
  }

  private markRowScrolling(rowId: string, el: HTMLElement): void {
    el.classList.add('is-scrolling');
    const prevTimer = this.rowScrollingTimers.get(rowId);
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    const timer = setTimeout(() => {
      this.rowScrollingTimers.delete(rowId);
      el.classList.remove('is-scrolling');
      if (!this.isDestroyed) {
        this.preloadRowAhead(rowId, el);
      }
    }, 120);
    this.rowScrollingTimers.set(rowId, timer);
  }

  private scheduleScrollStateCheck(rowId: string, el: HTMLElement): void {
    if (this.rafScrollChecks.has(rowId)) return;
    const rafId = requestAnimationFrame(() => {
      this.rafScrollChecks.delete(rowId);
      if (this.isDestroyed) return;
      const { canLeft, canRight } = this.computeRowScrollFlags(el);
      if (this.rowCanScrollLeft[rowId] !== canLeft || this.rowCanScrollRight[rowId] !== canRight) {
        this.ngZone.run(() => {
          if (this.isDestroyed) return;
          this.rowCanScrollLeft[rowId] = canLeft;
          this.rowCanScrollRight[rowId] = canRight;
          this.cdr.markForCheck();
        });
      }
    });
    this.rafScrollChecks.set(rowId, rafId);
  }

  ngOnDestroy(): void {
    const activeHeroId = this.currentHero?.channel?.id;
    this.stopHeroTimer(true);
    if (activeHeroId) {
      this.discoveryState.setActiveHeroState(activeHeroId, this.heroRemainingMs);
    }
    this.isDestroyed = true;
    this.disconnectHeroViewportObserver();
    if (this.scrollCheckTimer) {
      clearTimeout(this.scrollCheckTimer);
      this.scrollCheckTimer = null;
    }
    for (const timer of this.initScrollCheckTimers) {
      clearTimeout(timer);
    }
    this.initScrollCheckTimers = [];
    for (const timer of this.rowScrollingTimers.values()) {
      clearTimeout(timer);
    }
    this.rowScrollingTimers.clear();
    this.rowCardStepCache.clear();
    this.clearTransitionTimers();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = undefined;
    }
    const rowsContainer = document.querySelector('.discovery-rows-container');
    if (this.rowScrollHandler) {
      if (rowsContainer) {
        rowsContainer.removeEventListener('scroll', this.rowScrollHandler, { capture: true } as any);
      }
      this.rowScrollHandler = undefined;
    }
    for (const rafId of this.rafScrollChecks.values()) {
      cancelAnimationFrame(rafId);
    }
    this.rafScrollChecks.clear();
    this.preloadedImageUrls.clear();
    this.preloadedImages.clear();
    this.rowPreloadedEndIndex.clear();
    this.invalidateRowCardViews();
    this.heroOriginalUpgradeUrls.clear();
    this.cwOriginalUpgradeUrls.clear();
    this.decodedOriginalUrls.clear();
    this.decodedHeroLogoUrls.clear();
    this.failedHeroLogoUrls.clear();
    this.pendingHeroLogoLoads.clear();
    this.detachActivityListeners();
    this.discoveryState.persistSnapshot();
    this.subs.forEach((s) => s.unsubscribe());
    this.splashScreen.dismiss('destroyed');
  }

  private observeHeroViewport(el: HTMLElement): void {
    if (typeof IntersectionObserver === 'undefined') {
      this.isHeroInViewport = true;
      return;
    }
    this.ngZone.runOutsideAngular(() => {
      this.heroViewportObserver = new IntersectionObserver(
        (entries) => {
          if (this.isDestroyed) return;
          const entry = entries[0];
          if (!entry) return;
          const inView = entry.isIntersecting && entry.intersectionRatio >= 0.2;
          if (inView !== this.isHeroInViewport) {
            this.ngZone.run(() => {
              if (this.isDestroyed) return;
              this.isHeroInViewport = inView;
              this.updateHeroTimer();
            });
          }
        },
        { threshold: [0, 0.2] },
      );
      this.heroViewportObserver.observe(el);
    });
  }

  private disconnectHeroViewportObserver(): void {
    if (this.heroViewportObserver) {
      this.heroViewportObserver.disconnect();
      this.heroViewportObserver = undefined;
    }
    this.heroBannerEl = undefined;
  }

  private restoreActiveHeroCountdown(activeHeroId?: number): void {
    if (this.hasRestoredHeroCountdown) return;
    this.hasRestoredHeroCountdown = true;
    if (!activeHeroId || this.currentHero?.channel?.id !== activeHeroId) {
      this.heroRemainingMs = BANNER_ROTATE_MS;
      this.heroDotAnimationDelayMs = 0;
      return;
    }
    const savedRemainingMs = this.discoveryState.getActiveHeroRemainingMs();
    if (
      savedRemainingMs != null &&
      savedRemainingMs > 0 &&
      savedRemainingMs < BANNER_ROTATE_MS
    ) {
      this.heroRemainingMs = savedRemainingMs;
      this.heroDotAnimationDelayMs = -(BANNER_ROTATE_MS - savedRemainingMs);
    } else {
      this.heroRemainingMs = BANNER_ROTATE_MS;
      this.heroDotAnimationDelayMs = 0;
    }
  }

  startHeroTimer() {
    if (this.heroItems.length <= 1) return;
    if (this.shouldPauseHeroTimer()) {
      if (!this.isHeroTimerPaused) {
        this.stopHeroTimer(true);
      }
      return;
    }
    if (this.heroTimer) return;
    if (this.heroRemainingMs <= 0) {
      this.heroRemainingMs = BANNER_ROTATE_MS;
      this.heroDotAnimationDelayMs = 0;
    }
    this.isHeroTimerPaused = false;
    this.heroTimerStartTime = Date.now();
    const duration = this.heroRemainingMs;

    this.ngZone.runOutsideAngular(() => {
      this.heroTimer = setTimeout(() => {
        this.heroTimer = undefined;
        if (this.isDestroyed) return;
        this.heroTimerStartTime = 0;
        this.heroRemainingMs = BANNER_ROTATE_MS;
        this.heroDotAnimationDelayMs = 0;
        this.ngZone.run(() => {
          if (this.isDestroyed) return;
          this.nextHero(true);
        });
      }, duration);
    });
    this.cdr.markForCheck();
  }

  stopHeroTimer(isPause: boolean = false) {
    if (this.heroTimer) {
      clearTimeout(this.heroTimer);
      this.heroTimer = undefined;
    }
    if (isPause) {
      if (!this.isHeroTimerPaused && this.heroTimerStartTime > 0) {
        const elapsed = Date.now() - this.heroTimerStartTime;
        this.heroRemainingMs = Math.max(0, this.heroRemainingMs - elapsed);
      }
      this.heroTimerStartTime = 0;
      this.isHeroTimerPaused = true;
    } else {
      this.heroTimerStartTime = 0;
      this.heroRemainingMs = BANNER_ROTATE_MS;
      this.heroDotAnimationDelayMs = 0;
      this.isHeroTimerPaused = false;
    }
    this.cdr.markForCheck();
  }

  private restartHeroTimer(): void {
    this.stopHeroTimer(false);
    this.updateHeroTimer();
  }

  onHeroMouseEnter() {
    this.isHeroHovered = true;
    this.updateHeroTimer();
  }

  onHeroMouseLeave() {
    this.isHeroHovered = false;
    this.updateHeroTimer();
  }

  onHeroFocusIn(): void {
    this.isHeroFocused = true;
    this.updateHeroTimer();
  }

  onHeroFocusOut(event: FocusEvent): void {
    const hero = event.currentTarget as HTMLElement;
    if (hero?.contains(event.relatedTarget as Node)) return;
    this.isHeroFocused = false;
    this.updateHeroTimer();
  }

  onHeroPointerDown(): void {
    this.isHeroDragging = true;
    this.updateHeroTimer();
  }

  onHeroPointerEnd(): void {
    this.isHeroDragging = false;
    this.updateHeroTimer();
  }

  private attachActivityListeners(): void {
    if (typeof document !== 'undefined' && !this.visibilityChangeHandler) {
      this.visibilityChangeHandler = () => this.onActivityStateChange();
      document.addEventListener('visibilitychange', this.visibilityChangeHandler);
    }
    if (typeof window !== 'undefined') {
      if (!this.windowBlurHandler) {
        this.windowBlurHandler = () => {
          this.isWindowFocused = false;
          this.onActivityStateChange();
        };
        window.addEventListener('blur', this.windowBlurHandler);
      }
      if (!this.windowFocusHandler) {
        this.windowFocusHandler = () => {
          this.isWindowFocused = true;
          this.onActivityStateChange();
        };
        window.addEventListener('focus', this.windowFocusHandler);
      }
    }
  }

  private detachActivityListeners(): void {
    if (typeof document !== 'undefined' && this.visibilityChangeHandler) {
      document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
      this.visibilityChangeHandler = undefined;
    }
    if (typeof window !== 'undefined') {
      if (this.windowBlurHandler) {
        window.removeEventListener('blur', this.windowBlurHandler);
        this.windowBlurHandler = undefined;
      }
      if (this.windowFocusHandler) {
        window.removeEventListener('focus', this.windowFocusHandler);
        this.windowFocusHandler = undefined;
      }
    }
  }

  private isPageInactive(): boolean {
    return (
      this.isDestroyed ||
      (typeof document !== 'undefined' && (document.visibilityState === 'hidden' || document.hidden)) ||
      !this.isWindowFocused
    );
  }

  private onActivityStateChange(): void {
    if (this.isDestroyed) return;
    this.updateHeroTimer();
    if (!this.isPageInactive()) {
      if (this.pendingHeroPreload) {
        this.preloadVisibleHeroImages();
      }
    }
  }

  private shouldPauseHeroTimer(): boolean {
    return (
      this.isPageInactive() ||
      !this.isHeroInViewport ||
      this.isHeroHovered ||
      this.isHeroFocused ||
      this.isHeroDragging ||
      this._isSearchOpen ||
      !!this.embeddedPlayer?.isPlayingEmbedded ||
      this.isAppLocked
    );
  }

  private updateHeroTimer(): void {
    if (this.shouldPauseHeroTimer()) {
      this.stopHeroTimer(true);
    } else {
      this.startHeroTimer();
    }
  }

  private markHeroReadyAfterDecode(url?: string): void {
    if (this.isDestroyed || this.splashScreen.isDismissed?.()) return;
    if (!url || typeof Image === "undefined") {
      this.splashScreen.markHeroReady();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled || this.isDestroyed) return;
      settled = true;
      clearTimeout(capTimer);
      this.splashScreen.markHeroReady();
    };

    const capTimer = setTimeout(finish, 800);
    const img = new Image();
    img.onload = () => {
      if (typeof img.decode === "function") {
        img.decode().then(finish, finish);
      } else {
        finish();
      }
    };
    img.onerror = finish;
    img.src = url;
    if (img.complete && img.naturalWidth > 0) {
      if (typeof img.decode === "function") {
        img.decode().then(finish, finish);
      } else {
        finish();
      }
    }
  }

  private preloadImage(url?: string, decode: boolean = false): void {
    if (!url || typeof Image === "undefined" || this.isPageInactive()) return;
    if (this.preloadedImageUrls.has(url)) return;
    this.preloadedImageUrls.add(url);

    const img = new Image();
    this.preloadedImages.add(img);
    const release = () => {
      this.preloadedImages.delete(img);
    };
    img.onload = () => {
      if (decode && typeof img.decode === "function") {
        img.decode().then(release, release);
      } else {
        release();
      }
    };
    img.onerror = () => {
      release();
      this.preloadedImageUrls.delete(url);
    };
    img.src = url;
    if (decode && img.complete && img.naturalWidth > 0 && typeof img.decode === "function") {
      img.decode().then(release, release);
    }
  }

  private preloadRowAhead(rowId: string, el: HTMLElement): void {
    if (this.isDestroyed || this.isPageInactive()) return;
    const row = this.discoveryRows.find((r) => r.id === rowId);
    if (!row || row.items.length === 0) return;

    const cardStep = rowId === "row-continue-watching" ? 296 : 212;
    const startIdx = Math.max(0, Math.floor((el.scrollLeft - 108) / cardStep));
    const visibleCount = Math.max(4, Math.ceil((el.clientWidth || 1200) / cardStep));
    const endIdx = Math.min(row.items.length, startIdx + visibleCount + 12);

    const prevEnd = this.rowPreloadedEndIndex.get(rowId) ?? 0;
    if (endIdx <= prevEnd) return;
    this.rowPreloadedEndIndex.set(rowId, endIdx);

    const isCw = rowId === "row-continue-watching";
    for (let i = prevEnd; i < endIdx; i++) {
      const item = row.items[i];
      if (!item) continue;
      const art = isCw ? this.getContinueWatchingArtwork(item) : this.getCardArtwork(item);
      if (art) {
        this.preloadImage(art, true);
      }
    }
  }

  private preloadVisibleHeroImages(): void {
    if (this.heroItems.length === 0) return;
    if (this.isPageInactive()) {
      this.pendingHeroPreload = true;
      return;
    }
    this.pendingHeroPreload = false;
    const len = this.heroItems.length;

    // Window: 1 currently displayed (k=0) + 5 upcoming candidates (k=1..5)
    const windowCount = Math.min(6, len);
    const seenIndices = new Set<number>();

    for (let k = 0; k < windowCount; k++) {
      const idx = (this.currentHeroIndex + k) % len;
      if (seenIndices.has(idx)) continue;
      seenIndices.add(idx);

      const hero = this.heroItems[idx];
      if (!hero?.channel) continue;

      // Priority ordering:
      // k=0: currently displayed hero (highest priority) -> 'urgent'
      // k=1: next upcoming hero -> 'high'
      // k>=2: remaining upcoming candidates in order -> 'upcoming'
      const priority: EnrichmentPriority = k === 0 ? 'urgent' : (k === 1 ? 'high' : 'upcoming');

      // 1. Check synchronous in-memory cache first to see if metadata is already present
      const cached = this.tmdbEnrichment.getEnrichmentSync(hero.channel);
      // Rating data is independent of artwork/logo readiness. Prefetch it before
      // the early logo-ready exits below so upcoming heroes are ready on rotation.
      this.tmdbEnrichment.prefetchContentRating(hero.channel);
      if (cached) {
        this.hydrateHeroFromCached(hero, cached, true);
      }

      // 2. Preload & decode fast w1280 hero image and logo immediately; defer original upgrade until ready
      this.preloadImage(hero.imageUrl, true);
      this.preloadImage(hero.logoUrl, true);
      const activeBackdropPath =
        hero.backdropPath ||
        (cached?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION
          ? cached.heroBackdropPath
          : undefined);
      if (k <= 1 && activeBackdropPath) {
        this.scheduleHeroOriginalUpgrade(hero, activeBackdropPath);
      }

      // 3. Skip queueing only when both logo state and high-res hero backdrop selection are verified
      const logoReady =
        Boolean(hero.logoUrl) ||
        Boolean(cached && cached.logoVersion === CURRENT_LOGO_ALGO_VERSION && !cached.logoPath);
      const heroBackdropReady = Boolean(
        cached && cached.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION,
      );
      if (logoReady && heroBackdropReady) {
        continue;
      }

      // 4. Otherwise queue for advance preparation via the bounded queue
      if (this.tmdbConfig.isEnabled()) {
        this.tmdbEnrichment.enqueue(hero.channel, priority);
      }
    }
  }

  private getHeroBackdropCandidates(cached?: TmdbMediaEnrichment): string[] {
    if (!cached || cached.heroBackdropVersion !== CURRENT_HERO_BACKDROP_ALGO_VERSION) {
      return [];
    }
    if (Array.isArray(cached.heroBackdropPaths) && cached.heroBackdropPaths.length > 0) {
      return cached.heroBackdropPaths.filter((p) => typeof p === 'string' && p.trim() !== '');
    }
    return cached.heroBackdropPath ? [cached.heroBackdropPath] : [];
  }

  private getHeroRotationMap(): Map<number, { idx: number; path: string }> {
    if (this.heroBackdropRotationCache) {
      return this.heroBackdropRotationCache;
    }
    const map = new Map<number, { idx: number; path: string }>();
    try {
      const raw = localStorage.getItem('lighthouse_hero_backdrop_rotation');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            const tmdbId = Number(k);
            const entry = v as any;
            if (!isNaN(tmdbId) && tmdbId > 0 && entry && typeof entry.path === 'string') {
              map.set(tmdbId, {
                idx: typeof entry.idx === 'number' && !isNaN(entry.idx) ? entry.idx : 0,
                path: entry.path,
              });
            }
          }
        }
      }
    } catch {
      // Ignore storage read errors
    }
    this.heroBackdropRotationCache = map;
    return map;
  }

  private persistHeroRotationMap(map: Map<number, { idx: number; path: string }>): void {
    try {
      const obj: Record<string, { idx: number; path: string }> = {};
      for (const [tmdbId, val] of map.entries()) {
        obj[String(tmdbId)] = val;
      }
      localStorage.setItem('lighthouse_hero_backdrop_rotation', JSON.stringify(obj));
    } catch {
      // Ignore storage write errors
    }
  }

  /**
   * Selects a backdrop from the curated top 1-3 `heroBackdropPaths`.
   * Only advances when `advance` is true (new Hero pool build or full 24-title cycle completion).
   */
  private pickRotatedHeroBackdropPath(
    cached?: TmdbMediaEnrichment,
    advance: boolean = false,
  ): string | undefined {
    const paths = this.getHeroBackdropCandidates(cached);
    if (paths.length === 0) return undefined;
    if (paths.length === 1 || !cached?.tmdbId) return paths[0];

    const map = this.getHeroRotationMap();
    const existing = map.get(cached.tmdbId);

    if (!advance) {
      if (existing && paths.includes(existing.path)) {
        return existing.path;
      }
      const chosen = paths[0];
      map.delete(cached.tmdbId);
      map.set(cached.tmdbId, { idx: 0, path: chosen });
      if (map.size > 200) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      this.persistHeroRotationMap(map);
      return chosen;
    }

    const isExistingValid = Boolean(existing && paths.includes(existing.path));
    const prevIdx =
      isExistingValid && existing
        ? existing.idx >= 0 && existing.idx < paths.length
          ? existing.idx
          : paths.indexOf(existing.path)
        : -1;
    const nextIdx =
      !isExistingValid || prevIdx < 0 || prevIdx >= paths.length
        ? 0
        : (prevIdx + 1) % paths.length;
    const chosen = paths[nextIdx] || paths[0];

    map.delete(cached.tmdbId);
    map.set(cached.tmdbId, { idx: nextIdx, path: chosen });
    if (map.size > 200) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    this.persistHeroRotationMap(map);
    return chosen;
  }

  private rotateHeroBackdropForCycle(hero: HeroItem): HeroItem {
    if (!hero?.channel) return hero;
    const cached = this.tmdbEnrichment.getEnrichmentSync(hero.channel);
    const candidates = this.getHeroBackdropCandidates(cached);
    if (candidates.length <= 1) return hero;

    const nextPath = this.pickRotatedHeroBackdropPath(cached, true);
    if (!nextPath || nextPath === hero.backdropPath) return hero;

    const fastBd = this.resolveHeroBackdropUrl(nextPath, 'w1280');
    if (!fastBd) return hero;

    return {
      ...hero,
      backdropPath: nextPath,
      imageUrl: fastBd,
    };
  }

  private resolvePreferredHeroBackdropPath(
    cached?: TmdbMediaEnrichment,
    advance: boolean = false,
  ): string | undefined {
    if (!cached) return undefined;
    if (cached.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION) {
      return this.pickRotatedHeroBackdropPath(cached, advance);
    }
    return cached.backdropPath;
  }

  private resolveHeroBackdropUrl(
    backdropPath?: string,
    size: 'w1280' | 'original' = 'w1280',
  ): string | undefined {
    if (!backdropPath) return undefined;
    return getTmdbBackdropUrl(backdropPath, size) || getTmdbBackdropUrl(backdropPath, 'original');
  }

  private loadAndDecodeHeroLogo(url?: string): Promise<boolean> {
    if (!url || typeof Image === 'undefined') return Promise.resolve(false);
    if (this.failedHeroLogoUrls.has(url)) return Promise.resolve(false);
    if (this.decodedHeroLogoUrls.has(url)) return Promise.resolve(true);

    const existing = this.pendingHeroLogoLoads.get(url);
    if (existing) return existing;

    const promise = new Promise<boolean>((resolve) => {
      const img = new Image();
      this.preloadedImages.add(img);
      const settle = (ok: boolean) => {
        this.preloadedImages.delete(img);
        this.pendingHeroLogoLoads.delete(url);
        if (ok) {
          this.decodedHeroLogoUrls.add(url);
          this.preloadedImageUrls.add(url);
        } else {
          this.failedHeroLogoUrls.add(url);
          this.preloadedImageUrls.delete(url);
        }
        resolve(ok);
      };
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(() => settle(true), () => settle(true));
        } else {
          settle(true);
        }
      };
      img.onerror = () => settle(false);
      img.src = url;
      if (img.complete) {
        if (img.naturalWidth > 0) {
          if (typeof img.decode === 'function') {
            img.decode().then(() => settle(true), () => settle(true));
          } else {
            settle(true);
          }
        } else {
          settle(false);
        }
      }
    });

    this.pendingHeroLogoLoads.set(url, promise);
    return promise;
  }

  private applyHeroLogoWhenDecoded(
    hero: HeroItem,
    logoUrl: string,
    persistMetadata: boolean = false,
  ): void {
    if (!logoUrl || this.failedHeroLogoUrls.has(logoUrl)) return;
    if (hero.logoUrl === logoUrl) return;

    const commit = () => {
      if (this.isDestroyed || this.failedHeroLogoUrls.has(logoUrl)) return;
      if (hero.logoUrl === logoUrl) return;
      hero.logoUrl = logoUrl;
      if (persistMetadata && hero.channel?.id) {
        this.discoveryState.updateHeroItemMetadata(hero.channel.id, { logoUrl });
      }
      if (this.currentHero?.channel?.id === hero.channel?.id) {
        this.cdr.markForCheck();
      }
    };

    if (this.decodedHeroLogoUrls.has(logoUrl)) {
      commit();
      return;
    }

    void this.loadAndDecodeHeroLogo(logoUrl).then((ok) => {
      if (ok) {
        commit();
      } else if (this.isBollywood(hero.channel) && !hero.logoUrl) {
        this.removeHeroItem(hero.channel.id);
      }
    });
  }

  /**
   * Avoids competing with the active hero's w1280 backdrop and w500 logo downloads
   * by waiting for logo decode (when present) before upgrading to TMDB 'original'.
   */
  private scheduleHeroOriginalUpgrade(
    hero?: HeroItem,
    backdropPath?: string,
    pendingLogoUrl?: string,
  ): void {
    if (!hero?.channel?.id || !backdropPath || typeof Image === 'undefined') return;
    if (this.isDestroyed || this.isPageInactive() || this.isImageBroken(hero.channel.id)) return;

    const logoUrl = pendingLogoUrl || hero.logoUrl;
    if (!logoUrl || this.decodedHeroLogoUrls.has(logoUrl) || this.failedHeroLogoUrls.has(logoUrl)) {
      this.upgradeHeroToOriginal(hero, backdropPath);
      return;
    }

    void this.loadAndDecodeHeroLogo(logoUrl).then(() => {
      if (this.isDestroyed || this.isPageInactive() || this.isImageBroken(hero.channel?.id)) return;
      this.upgradeHeroToOriginal(hero, backdropPath);
    });
  }

  /**
   * Speed-first progressive upgrade: paints w1280 immediately and seamlessly
   * promotes the active/next hero to TMDB 'original' resolution once decoded.
   */
  private upgradeHeroToOriginal(hero?: HeroItem, backdropPath?: string): void {
    if (!hero?.channel?.id || !backdropPath || typeof Image === 'undefined') return;
    if (this.isDestroyed || this.isPageInactive() || this.isImageBroken(hero.channel.id)) return;

    const originalUrl = this.resolveHeroBackdropUrl(backdropPath, 'original');
    if (!originalUrl || hero.imageUrl === originalUrl) return;

    const applyOriginalIfEligible = () => {
      if (this.isDestroyed || this.isImageBroken(hero.channel?.id)) return;
      const isActive = this.currentHero?.channel?.id === hero.channel?.id;
      if (isActive && this.isTransitioning) return;
      if (hero.imageUrl !== originalUrl) {
        hero.imageUrl = originalUrl;
        if (isActive) {
          this.cdr.markForCheck();
        }
      }
    };

    if (this.decodedOriginalUrls.has(originalUrl)) {
      applyOriginalIfEligible();
      return;
    }

    if (this.heroOriginalUpgradeUrls.has(originalUrl)) return;
    this.heroOriginalUpgradeUrls.add(originalUrl);

    const img = new Image();
    this.preloadedImages.add(img);
    const onReady = () => {
      this.preloadedImages.delete(img);
      this.heroOriginalUpgradeUrls.delete(originalUrl);
      this.decodedOriginalUrls.add(originalUrl);
      applyOriginalIfEligible();
    };
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(onReady, onReady);
      } else {
        onReady();
      }
    };
    img.onerror = () => {
      this.preloadedImages.delete(img);
      this.heroOriginalUpgradeUrls.delete(originalUrl);
    };
    img.src = originalUrl;
  }

  private hydrateHeroFromCached(
    hero: HeroItem,
    cached: TmdbMediaEnrichment | undefined,
    persistMetadata: boolean = false,
  ): void {
    if (!cached) return;
    let updatedLogo: string | undefined;
    let updatedImage: string | undefined;
    let clearedImage = false;
    let updatedRating: string | undefined;

    if (!hero.contentRating && cached.contentRating) {
      hero.contentRating = cached.contentRating;
      updatedRating = hero.contentRating;
    }
    if (!hero.logoUrl && cached.logoPath && cached.logoVersion === CURRENT_LOGO_ALGO_VERSION) {
      const candidateLogo = getTmdbLogoUrl(cached.logoPath, 'w500');
      if (candidateLogo && !this.failedHeroLogoUrls.has(candidateLogo)) {
        if (this.decodedHeroLogoUrls.has(candidateLogo)) {
          hero.logoUrl = candidateLogo;
          updatedLogo = candidateLogo;
        } else {
          this.applyHeroLogoWhenDecoded(hero, candidateLogo, persistMetadata);
        }
      }
    }

    if (cached.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION) {
      const candidates = this.getHeroBackdropCandidates(cached);
      if (candidates.length > 0) {
        const chosenPath =
          hero.backdropPath && candidates.includes(hero.backdropPath)
            ? hero.backdropPath
            : this.pickRotatedHeroBackdropPath(cached, false);
        if (chosenPath) {
          if (hero.backdropPath !== chosenPath) {
            hero.backdropPath = chosenPath;
          }
          const fastBd = this.resolveHeroBackdropUrl(chosenPath, 'w1280');
          const origBd = this.resolveHeroBackdropUrl(chosenPath, 'original');
          if (fastBd && hero.imageUrl !== fastBd && hero.imageUrl !== origBd) {
            hero.imageUrl = fastBd;
            updatedImage = fastBd;
          }
        }
      } else if (hero.imageUrl !== undefined || hero.backdropPath !== undefined) {
        hero.backdropPath = undefined;
        hero.imageUrl = undefined;
        clearedImage = true;
      }
    } else if (!hero.imageUrl && cached.backdropPath) {
      const bd = this.resolveHeroBackdropUrl(cached.backdropPath, 'w1280');
      if (bd) {
        hero.imageUrl = bd;
        updatedImage = bd;
      }
    }

    if (!hero.description && cached.overview) {
      hero.description = cached.overview;
    }
    if (!hero.year && cached.releaseYear) {
      hero.year = cached.releaseYear;
    }
    if (!hero.genre && cached.genres && cached.genres.length > 0) {
      hero.genre = cached.genres[0];
    }
    if (!hero.rating && cached.rating) {
      hero.rating = cached.rating;
    }

    if (persistMetadata && hero.channel?.id && (updatedLogo || updatedImage || clearedImage || updatedRating)) {
      const patch: Partial<HeroItem> = {};
      if (updatedLogo) patch.logoUrl = updatedLogo;
      if (updatedImage) {
        patch.imageUrl = updatedImage;
        patch.backdropPath = hero.backdropPath;
      } else if (clearedImage) {
        patch.imageUrl = undefined;
        patch.backdropPath = undefined;
      }
      if (updatedRating) patch.contentRating = updatedRating;
      this.discoveryState.updateHeroItemMetadata(hero.channel.id, patch);
    }
  }

  private hydrateHeroFromSyncCache(hero?: HeroItem, persistMetadata: boolean = false): void {
    if (!hero?.channel) return;
    const cached = this.tmdbEnrichment.getEnrichmentSync(hero.channel);
    if (cached) {
      this.hydrateHeroFromCached(hero, cached, persistMetadata);
    }
  }

  get currentHero(): HeroItem | undefined {
    if (this.heroItems.length === 0) return undefined;
    return this.heroItems[this.currentHeroIndex];
  }

  private clearTransitionTimers(): void {
    if (this.transitionTimeout) {
      clearTimeout(this.transitionTimeout);
      this.transitionTimeout = undefined;
    }
    if (this.transitionResetTimeout) {
      clearTimeout(this.transitionResetTimeout);
      this.transitionResetTimeout = undefined;
    }
    if (this.outgoingBackdropTimer) {
      clearTimeout(this.outgoingBackdropTimer);
      this.outgoingBackdropTimer = undefined;
    }
  }

  private transitionToHero(
    resolveNext: (commitPool: boolean) => { index: number; hero?: HeroItem } | null,
    isAuto: boolean = false,
  ): void {
    if (!isAuto) {
      this.stopHeroTimer(false);
    } else {
      this.heroTimerStartTime = 0;
      this.heroRemainingMs = BANNER_ROTATE_MS;
      this.heroDotAnimationDelayMs = 0;
    }

    const outgoing = this.currentHero;
    this.outgoingBackdropUrl =
      outgoing?.imageUrl && !this.isImageBroken(outgoing.channel?.id)
        ? outgoing.imageUrl
        : undefined;
    this.isTransitioning = true;

    this.clearTransitionTimers();

    // Pre-hydrate & preload the target hero immediately during the 280ms content fade-out
    const preview = resolveNext(false);
    this.pendingHeroIndex = preview?.index;
    this.isHeroIndicatorResetting = !!preview;
    this.cdr.markForCheck();

    if (preview?.hero) {
      this.hydrateHeroFromSyncCache(preview.hero, true);
      this.preloadImage(preview.hero.imageUrl, true);
      this.preloadImage(preview.hero.logoUrl, true);
      const previewCached = this.tmdbEnrichment.getEnrichmentSync(preview.hero.channel);
      const previewPath =
        preview.hero.backdropPath ||
        (previewCached?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION
          ? previewCached.heroBackdropPath
          : undefined);
      if (previewPath) {
        this.scheduleHeroOriginalUpgrade(preview.hero, previewPath);
      }
    }

    this.transitionTimeout = setTimeout(() => {
      this.transitionTimeout = undefined;
      if (this.isDestroyed) return;

      const resolved = resolveNext(true);
      if (!resolved) {
        this.pendingHeroIndex = undefined;
        this.isHeroIndicatorResetting = false;
        this.isTransitioning = false;
        this.outgoingBackdropUrl = undefined;
        this.cdr.markForCheck();
        return;
      }

      this.currentHeroIndex = resolved.index;
      this.pendingHeroIndex = undefined;
      this.isHeroIndicatorResetting = false;
      this.heroFillCycle++;
      this.hydrateHeroFromSyncCache(this.currentHero, true);
      this.recordHeroShown(this.currentHero?.channel?.id);
      this.preloadVisibleHeroImages();
      this.cdr.markForCheck();
      this.updateHeroTimer();

      this.transitionResetTimeout = setTimeout(() => {
        this.transitionResetTimeout = undefined;
        if (this.isDestroyed) return;
        this.isTransitioning = false;
        const activeCached = this.currentHero?.channel
          ? this.tmdbEnrichment.getEnrichmentSync(this.currentHero.channel)
          : undefined;
        const activePath =
          this.currentHero?.backdropPath ||
          (activeCached?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION
            ? activeCached.heroBackdropPath
            : undefined);
        if (this.currentHero && activePath) {
          this.scheduleHeroOriginalUpgrade(this.currentHero, activePath);
        }
        this.cdr.markForCheck();

        this.outgoingBackdropTimer = setTimeout(() => {
          this.outgoingBackdropTimer = undefined;
          if (this.isDestroyed) return;
          this.outgoingBackdropUrl = undefined;
          this.cdr.markForCheck();
        }, 460);
      }, 40);
    }, 280);
  }

  setHeroIndex(index: number) {
    const activeIndex = this.pendingHeroIndex ?? this.currentHeroIndex;
    if (index >= 0 && index < this.heroItems.length && index !== activeIndex) {
      if (this.heroItems.length <= 1) {
        this.currentHeroIndex = index;
        this.hydrateHeroFromSyncCache(this.currentHero, true);
        return;
      }
      this.transitionToHero(() => {
        if (this.heroItems.length === 0) return null;
        const idx = index >= 0 && index < this.heroItems.length ? index : 0;
        return { index: idx, hero: this.heroItems[idx] };
      });
    }
  }

  get activePaginationSlotIndex(): number {
    if (this.heroPaginationIndicators.length === 0) return 0;
    return this.cachedActiveSlotIndex;
  }

  get heroPaginationIndicators(): { targetIndex: number; isActive: boolean }[] {
    const total = this.heroItems.length;
    if (total <= 1) return [];

    const rawActive = this.pendingHeroIndex ?? this.currentHeroIndex;
    const activeIndex = rawActive >= 0 && rawActive < total ? rawActive : 0;
    const key = `${activeIndex}_${total}`;
    if (key === this.cachedPaginationKey) {
      return this.cachedPaginationIndicators;
    }

    const dotCount = 5;
    const indicators: { targetIndex: number; isActive: boolean }[] = [];
    let activeSlot = 0;

    if (total >= dotCount) {
      const page = Math.floor(activeIndex / dotCount);
      const startIndex = Math.max(0, Math.min(page * dotCount, total - dotCount));
      for (let i = 0; i < dotCount; i++) {
        const targetIndex = startIndex + i;
        const isActive = targetIndex === activeIndex;
        if (isActive) activeSlot = i;
        indicators.push({
          targetIndex,
          isActive,
        });
      }
    } else {
      for (let i = 0; i < dotCount; i++) {
        const targetIndex = i % total;
        const isActive = i === (activeIndex % dotCount);
        if (isActive) activeSlot = i;
        indicators.push({
          targetIndex,
          isActive,
        });
      }
    }

    this.cachedPaginationKey = key;
    this.cachedPaginationIndicators = indicators;
    this.cachedActiveSlotIndex = activeSlot;
    return indicators;
  }

  onPaginationDotClick(targetIndex: number, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    this.setHeroIndex(targetIndex);
  }

  trackByDotIndex(index: number): number {
    return index;
  }

  nextHero(isAuto: boolean = false) {
    if (this.heroItems.length <= 1) return;
    let cachedNextCycle: HeroItem[] | null = null;

    this.transitionToHero((commitPool) => {
      if (this.heroItems.length === 0) return null;
      const nextIndex = this.currentHeroIndex + 1;
      if (nextIndex >= this.heroItems.length) {
        if (!cachedNextCycle) {
          // Full pool cycle complete: reshuffle and rotate curated Hero backdrops for the next cycle
          const lastShownId = this.heroItems[this.currentHeroIndex]?.channel?.id;
          const reshuffled = this.shufflePool(this.heroItems);
          if (reshuffled.length > 1 && reshuffled[0].channel?.id === lastShownId) {
            const swapIdx = Math.floor(Math.random() * (reshuffled.length - 1)) + 1;
            [reshuffled[0], reshuffled[swapIdx]] = [reshuffled[swapIdx], reshuffled[0]];
          }
          cachedNextCycle = reshuffled.map((h) => this.rotateHeroBackdropForCycle(h));
        }
        if (commitPool) {
          this.heroItems = cachedNextCycle;
          for (const h of cachedNextCycle) {
            if (h.channel?.id) {
              this.discoveryState.updateHeroItemMetadata(h.channel.id, {
                backdropPath: h.backdropPath,
                imageUrl: h.imageUrl,
              });
            }
          }
        }
        return { index: 0, hero: cachedNextCycle[0] };
      }
      return { index: nextIndex, hero: this.heroItems[nextIndex] };
    }, isAuto);
  }

  prevHero() {
    if (this.heroItems.length <= 1) return;
    this.transitionToHero(() => {
      if (this.heroItems.length === 0) return null;
      const idx = (this.currentHeroIndex - 1 + this.heroItems.length) % this.heroItems.length;
      return { index: idx, hero: this.heroItems[idx] };
    });
  }

  canScrollLeft(rowId: string): boolean {
    return this.canScrollDirection(rowId, 'left');
  }

  canScrollRight(rowId: string): boolean {
    return this.canScrollDirection(rowId, 'right');
  }

  private computeRowScrollFlags(el: HTMLElement): { canLeft: boolean; canRight: boolean } {
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    return {
      canLeft: el.scrollLeft > 6,
      canRight: maxScrollLeft - el.scrollLeft > 6,
    };
  }

  private canScrollDirection(rowId: string, direction: 'left' | 'right'): boolean {
    const cache = direction === 'left' ? this.rowCanScrollLeft : this.rowCanScrollRight;
    if (cache[rowId] !== undefined) {
      return cache[rowId];
    }
    const el = document.getElementById(rowId);
    if (el && el.clientWidth > 0) {
      const { canLeft, canRight } = this.computeRowScrollFlags(el);
      this.rowCanScrollLeft[rowId] = canLeft;
      this.rowCanScrollRight[rowId] = canRight;
      return direction === 'left' ? canLeft : canRight;
    }
    return false;
  }

  onRowScroll(rowId: string): void {
    this.updateRowScrollState(rowId);
  }

  updateRowScrollState(rowId: string): void {
    const el = document.getElementById(rowId);
    if (!el) return;
    const { canLeft, canRight } = this.computeRowScrollFlags(el);
    if (this.rowCanScrollLeft[rowId] !== canLeft || this.rowCanScrollRight[rowId] !== canRight) {
      this.rowCanScrollLeft[rowId] = canLeft;
      this.rowCanScrollRight[rowId] = canRight;
      this.cdr.markForCheck();
    }
  }

  checkAllRowsScrollState(): void {
    for (let i = 0; i < this.discoveryRows.length; i++) {
      const row = this.discoveryRows[i];
      this.updateRowScrollState(row.id);
      if (i < 3) {
        const el = document.getElementById(row.id);
        if (el) {
          this.preloadRowAhead(row.id, el);
        }
      }
    }
  }

  clearMemoCaches(): void {
    this.cleanTitleCache.clear();
    this.cwTitleCache.clear();
    this.isTvShowCache.clear();
    this.cardArtworkCache.clear();
    this.cwArtworkCache.clear();
    this.cwProgressPctCache.clear();
    this.cachedWatchProgressStore = null;
    this.seasonNumCache.clear();
    this.failedStillFetches.clear();
    this.preloadedImageUrls.clear();
    this.preloadedImages.clear();
    this.rowPreloadedEndIndex.clear();
    this.invalidateRowCardViews();
    this.heroOriginalUpgradeUrls.clear();
    this.cwOriginalUpgradeUrls.clear();
    this.decodedOriginalUrls.clear();
    this.decodedHeroLogoUrls.clear();
    this.failedHeroLogoUrls.clear();
    this.pendingHeroLogoLoads.clear();
  }

  private getRowCardStep(rowId: string, el: HTMLElement): number {
    const cached = this.rowCardStepCache.get(rowId);
    if (cached && cached > 0) return cached;
    const firstCard = el.querySelector('.media-card') as HTMLElement | null;
    const fallback = rowId === 'row-continue-watching' ? 296 : 212;
    const step = firstCard && firstCard.offsetWidth > 0 ? firstCard.offsetWidth + 16 : fallback;
    this.rowCardStepCache.set(rowId, step);
    return step;
  }

  scrollRow(rowId: string, direction: "left" | "right") {
    const el = document.getElementById(rowId);
    if (!el) return;

    const cardStep = this.getRowCardStep(rowId, el);
    const horizPad = window.innerWidth <= 767 ? 102 : 156;
    const visibleWidth = Math.max(el.clientWidth - horizPad, cardStep);
    const cardsPerPage = Math.max(1, Math.floor((visibleWidth * 0.58) / cardStep));
    const stepDelta = cardsPerPage * cardStep;
    const delta = direction === "left" ? -stepDelta : stepDelta;

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      el.scrollLeft += delta;
      this.updateRowScrollState(rowId);
      return;
    }

    this.markRowScrolling(rowId, el);
    // Use native compositor-driven smooth scrolling (matches touchpad thread)
    el.scrollBy({
      left: delta,
      behavior: "smooth",
    });
  }

  retryTmdbRecommendations(): void {
    this.heroDiscoveryPromise = undefined;
    this.personalizedDiscoveryPromise = undefined;
    this.negativeCatalogMatchKeys.clear();
    this.inFlightCatalogMatches.clear();
    this.discoveryState.clearCache();
    this.tmdbRecommendationsUnavailable = false;
    this.loadDiscovery(true);
  }

  async loadDiscovery(isManualRefresh: boolean = false) {
    const requestId = ++this.discoveryLoadRequestId;
    if (!this.hasAnyContent) {
      this.loading = true;
    }
    try {
      let sources = Array.from(this.memory.Sources.values());
      if (sources.length === 0) {
        try {
          const fetchedSources = (await invoke("get_sources")) as Source[];
          sources = fetchedSources.filter((s) => s.enabled);
        } catch {
          sources = [];
        }
      }

      const enabledSourceIds = sources.filter((s) => s.enabled).map((s) => s.id!);
      if (requestId !== this.discoveryLoadRequestId || this.isDestroyed) return;
      if (enabledSourceIds.length === 0) {
        this.loading = false;
        this.hasAnyContent = false;
        this.cdr.markForCheck();
        this.splashScreen.dismiss('no-sources');
        return;
      }

      if (this.tmdbConfig.isEnabled()) {
        this.getOrStartHeroTmdbDiscovery();
      }

      // Check if sources changed; reset discovery state if source IDs changed
      this.discoveryState.checkSourceConsistency(enabledSourceIds);

      // Base filter strictly excluding LiveTV (Movies and Series only)
      const baseMediaTypes = [MediaType.movie, MediaType.serie];

      const categoriesReady = this.fetchSafe({
        source_ids: enabledSourceIds,
        view_type: ViewMode.Categories,
        media_types: baseMediaTypes,
        page: 1,
        sort: SortType.alphabeticalAscending,
        use_keywords: false,
      }).then((categoriesRes) => {
        if (this.isDestroyed) return [];
        this.groupsMap.clear();
        for (const cat of categoriesRes || []) {
          if (cat.id && cat.name) {
            this.groupsMap.set(cat.id, cat.name);
          }
        }
        return categoriesRes || [];
      });

      // 1. Fetch display-critical catalog results without waiting for category metadata.
      const cwFetchGeneration = this.continueWatchingRefreshId;
      const [cwEntries, favoritesRes, moviesRes, seriesRes] = await Promise.all([
        this.fetchContinueWatchingEntries(enabledSourceIds),
        this.fetchSafe({
          source_ids: enabledSourceIds,
          view_type: ViewMode.Favorites,
          media_types: baseMediaTypes,
          page: 1,
          sort: SortType.alphabeticalAscending,
          use_keywords: false,
        }),
        this.fetchSafe({
          source_ids: enabledSourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.movie],
          page: 1,
          sort: SortType.provider,
          use_keywords: false,
        }),
        this.fetchSafe({
          source_ids: enabledSourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.serie],
          page: 1,
          sort: SortType.provider,
          use_keywords: false,
        }),
        this.syncHiddenIdsFromDb(),
      ]);

      if (this.isDestroyed || requestId !== this.discoveryLoadRequestId) return;

      const historyRes = (cwEntries || []).map((entry) => entry.channel).filter(Boolean);

      // Index channels into fast in-memory catalog pool
      if (moviesRes) this.indexChannelsInPool(moviesRes);
      if (seriesRes) this.indexChannelsInPool(seriesRes);
      if (historyRes.length > 0) this.indexChannelsInPool(historyRes);
      if (favoritesRes) {
        this.indexChannelsInPool(favoritesRes);
        this.favoritesService.setInitialFavorites(favoritesRes);
      }

      // Preload persistent TMDB cache for candidate channels so initial synchronous build can reuse cached artwork
      const initialCandidateIds = [
        ...Array.from(this.getLastFeaturedIds()),
        ...(this.heroItems || []).map((h) => h.channel?.id).filter(Boolean) as number[],
        ...(moviesRes || []).map((m) => m.id!).filter(Boolean),
        ...(seriesRes || []).map((s) => s.id!).filter(Boolean),
        ...(historyRes || []).map((h) => h.id!).filter(Boolean),
        ...(favoritesRes || []).map((f) => f.id!).filter(Boolean),
      ];
      await this.tmdbCache.preloadChannels(initialCandidateIds);

      this.lastHistoryRes = historyRes;
      this.lastFavoritesRes = favoritesRes || [];
      this.personalizedDiscoveryPromise = undefined;
      this.heroDiscoveryPromise = undefined;
      this.buildUserTasteProfileSync(this.lastHistoryRes, this.lastFavoritesRes);

      const runPipeline = (categories: Channel[] = []) => {
        this.triggerTmdbDiscoveryPipeline(
          enabledSourceIds,
          historyRes,
          favoritesRes,
          moviesRes,
          seriesRes,
          categories,
        );
      };

      // Cache loaded series for fast resolution and episode show title lookup
      this.loadedSeries = seriesRes || [];
      this.seriesNameMap.clear();
      this.seriesLookupMap.clear();
      for (const s of this.loadedSeries) {
        const sId = s.url || (s.id ? String(s.id) : undefined);
        if (sId && s.name) {
          this.seriesNameMap.set(`${s.source_id}_${sId}`, s.name);
          this.seriesNameMap.set(`${sId}`, s.name);
          if (s.id) {
            this.seriesNameMap.set(`${s.source_id}_${s.id}`, s.name);
            this.seriesNameMap.set(`${s.id}`, s.name);
          }
        }
        if (sId) {
          this.seriesLookupMap.set(`${s.source_id}_${sId}`, s);
          this.seriesLookupMap.set(`${sId}`, s);
        }
        if (s.id) {
          this.seriesLookupMap.set(`${s.source_id}_${s.id}`, s);
          this.seriesLookupMap.set(`${s.id}`, s);
        }
      }
      this.clearMemoCaches();

      // Deduplicate Continue Watching: one card per grouped movie/TV title, keeping most recent version.
      // If a newer refreshContinueWatching() already ran or started while loadDiscovery() was waiting on catalog/TMDB cache,
      // preserve its fresher Continue Watching row rather than overwriting it.
      const skipCwDedupe =
        !isManualRefresh &&
        cwFetchGeneration > 0 &&
        (this.continueWatchingRefreshId !== cwFetchGeneration ||
          this.cwLastAppliedRefreshId >= cwFetchGeneration);
      const existingCwRow = skipCwDedupe
        ? this.masterDiscoveryRows.find((r) => r.id === "row-continue-watching")
        : undefined;
      const deduplicatedHistory = skipCwDedupe
        ? (existingCwRow?.items || [])
        : await this.deduplicateContinueWatching(cwEntries);
      if (this.isDestroyed || requestId !== this.discoveryLoadRequestId) return;
      const rows: DiscoveryRow[] = [];

      // 1. Continue Watching (always updated fresh from watch history)
      if (deduplicatedHistory.length > 0) {
        rows.push({
          id: "row-continue-watching",
          title: "Continue Watching",
          icon: "play-circle",
          badge: `${deduplicatedHistory.length}`,
          items: deduplicatedHistory,
        });

        for (const item of deduplicatedHistory) {
          if (this.isTvShow(item)) {
            this.resolveEpisodeStill(item);
          }
        }
      }

      // 2. Favorites (always updated fresh from favorites)
      if (favoritesRes && favoritesRes.length > 0) {
        rows.push({
          id: "row-favorites",
          title: "Your Favorites",
          icon: "star",
          badge: `${favoritesRes.length}`,
          items: favoritesRes,
        });
      }

      // 3. Check for existing valid TMDB discovery state
      if (this.discoveryState.hasValidTmdbData()) {
        this.tmdbRecommendationsUnavailable = false;
        const snapshot = this.discoveryState.getSnapshot()!;
        this.allRecommended = (snapshot.allRecommended || []).filter(
          (c) => !this.isChannelHidden(c)
        );
        this.allLoadedMovies =
          snapshot.allLoadedMovies.length > 0
            ? snapshot.allLoadedMovies.filter((c) => !this.isChannelHidden(c))
            : (moviesRes || []);
        this.allLoadedSeries =
          snapshot.allLoadedSeries.length > 0
            ? snapshot.allLoadedSeries.filter((c) => !this.isChannelHidden(c))
            : (seriesRes || []);
        const activeHeroId = this.discoveryState.getActiveHero();
        const eligible = snapshot.masterHeroItems.filter(
          (hero) =>
            !this.isChannelHidden(hero.channel) &&
            this.isEligibleHeroChannel(hero.channel, true)
        );
        if (isManualRefresh || !activeHeroId) {
          this.masterHeroItems = this.shufflePool(eligible);
        } else {
          this.masterHeroItems = [...eligible];
        }
        const prevHeroCount = this.heroItems.length;
        this.heroItems = [...this.masterHeroItems];

        // Select an active hero title before applying preferences/timer:
        // start at index 0 on fresh startup/manual refresh, or restore activeHeroId if returning to Home.
        if (activeHeroId && !isManualRefresh) {
          const activeIdx = this.heroItems.findIndex((h) => h.channel?.id === activeHeroId);
          this.currentHeroIndex = activeIdx !== -1 ? activeIdx : 0;
          this.restoreActiveHeroCountdown(activeHeroId);
        } else {
          this.currentHeroIndex = 0;
          if (isManualRefresh) {
            this.hasRestoredHeroCountdown = true;
            this.heroTimerStartTime = 0;
            this.heroRemainingMs = BANNER_ROTATE_MS;
            this.heroDotAnimationDelayMs = 0;
          }
        }

        // Restore all TMDB rows (Recommended, Popular, Trending, Genre, Korean)
        for (const tmdbRow of snapshot.tmdbRows) {
          if (tmdbRow.id !== "row-continue-watching" && tmdbRow.id !== "row-favorites") {
            const visibleItems = (tmdbRow.items || []).filter(
              (item) => !this.isChannelHidden(item)
            );
            if (visibleItems.length > 0) {
              rows.push({ ...tmdbRow, items: visibleItems });
            }
          }
        }

        this.masterDiscoveryRows = rows.sort(
          (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
        );
        this.cacheLocalRows();
        this.applyContentPreferences();
        if (prevHeroCount <= 1 && this.heroItems.length > 1) {
          this.updateHeroTimer();
        }
        this.recordHeroShown(this.currentHero?.channel?.id);
        this.discoveryState.setActiveHero(this.currentHero?.channel?.id);

        this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
        this.loading = false;
        this.cdr.markForCheck();

        if (this.currentHero?.imageUrl || !this.tmdbConfig.isEnabled()) {
          this.markHeroReadyAfterDecode(this.currentHero?.imageUrl);
        }
        if ((snapshot.tmdbRows && snapshot.tmdbRows.length > 0) || !this.tmdbConfig.isEnabled()) {
          this.splashScreen.markRowsReady();
        }

        // Background revalidation only if stale or forced refresh
        const shouldRevalidate = isManualRefresh || !this.discoveryState.isFresh();
        if (shouldRevalidate && this.tmdbConfig.isEnabled()) {
          runPipeline();
        }

        this.enqueueVisibleCardsEnrichment();
        return;
      }

      // 4. Cold launch (Phase 1): Compute local recommendations & build initial hero pool
      this.allLoadedMovies = moviesRes || [];
      this.allLoadedSeries = seriesRes || [];
      this.allRecommended = this.computeRecommendations(
        historyRes || [],
        favoritesRes || [],
        this.allLoadedMovies,
        this.allLoadedSeries,
      );

      // Phase 1: Display local recommendations row immediately
      if (this.allRecommended.length > 0) {
        rows.push({
          id: "row-recommended",
          title: "Recommended for You",
          icon: "sparkles",
          items: this.allRecommended.slice(0, 24),
        });
      }

      // Phase 2: Build initial hero pool from available catalog & priority candidate
      this.masterHeroItems = this.buildHeroPool(
        this.allLoadedMovies,
        this.allLoadedSeries,
        this.allRecommended,
      );
      const prevHeroCount = this.heroItems.length;
      this.heroItems = [...this.masterHeroItems];
      this.currentHeroIndex = 0;
      this.applyContentPreferences();
      if (prevHeroCount <= 1 && this.heroItems.length > 1) {
        this.updateHeroTimer();
      }
      this.recordHeroShown(this.currentHero?.channel?.id);
      this.discoveryState.setActiveHero(this.currentHero?.channel?.id);
      this.tmdbRecommendationsUnavailable = !this.tmdbConfig.isEnabled();

      this.masterDiscoveryRows = rows.sort(
        (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
      );
      this.cacheLocalRows();
      this.hasAnyContent =
        this.heroItems.length > 0 ||
        this.discoveryRows.length > 0 ||
        this.allLoadedMovies.length > 0 ||
        this.allLoadedSeries.length > 0;
      this.loading = false;
      this.cdr.markForCheck();

      // Phase 2: Dismiss splash screen as soon as hero image (or no-TMDB fallback) is ready
      if (!this.tmdbConfig.isEnabled()) {
        this.splashScreen.markHomeReady();
      } else if (this.currentHero?.imageUrl) {
        this.markHeroReadyAfterDecode(this.currentHero.imageUrl);
      }

      // Phase 3: Progressive background TMDB discovery
      if (this.tmdbConfig.isEnabled()) {
        runPipeline();
      }

      // Non-blocking progressive TMDB background enrichment if enabled
      this.enqueueVisibleCardsEnrichment();
    } catch (e) {
      if (requestId !== this.discoveryLoadRequestId) return;
      console.error("Failed to load discovery:", e);
      this.loading = false;
      this.splashScreen.dismiss('load-error');
    }
  }

  private repairPersistedNextEpisodes(): void {
    try {
      const keysToRepair: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('fred_tv_series_next_ep_')) {
          keysToRepair.push(key);
        }
      }

      for (const key of keysToRepair) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const data = JSON.parse(raw);
        if (data?.nextEpisode) {
          const ep = data.nextEpisode as any;
          const realSeason = this.extractSeasonNumber(ep.name, 0);
          let modified = false;
          if (realSeason > 0) {
            if (ep.seasonNum === ep.season_id || (ep.seasonNum != null && ep.seasonNum !== realSeason)) {
              ep.seasonNum = realSeason;
              modified = true;
            }
            if (ep.season === ep.season_id) {
              delete ep.season;
              modified = true;
            }
          }
          if (modified) {
            localStorage.setItem(key, JSON.stringify(data));
          }
        }
      }
    } catch {
      // Safe fallback
    }
  }

  private async fetchContinueWatchingEntries(
    enabledSourceIds: number[]
  ): Promise<ContinueWatchingEntry[]> {
    if (!enabledSourceIds || enabledSourceIds.length === 0) return [];
    try {
      if (
        typeof localStorage !== "undefined" &&
        localStorage.getItem("lh_watch_history_migrated_v1") !== "1"
      ) {
        await this.embeddedPlayer.runLegacyWatchHistoryMigrationIfNeeded().catch(() => {});
      }
      const syncGen = this.discoveryState.getContinueWatchingGeneration?.() ?? 0;
      const entries = await this.invokeIpc<ContinueWatchingEntry[]>(
        "get_continue_watching",
        { sourceIds: enabledSourceIds, limit: 100 }
      );
      if (Array.isArray(entries)) {
        this.discoveryState.setContinueWatchingEntries(entries);
        this.discoveryState.markContinueWatchingSynced?.(syncGen);
        return entries;
      }
      return [];
    } catch (err) {
      console.warn("Failed to fetch continue watching from watch_history:", err);
      return [];
    }
  }

  private seedContinueWatchingState(
    entries: ContinueWatchingEntry[],
    clearExisting: boolean = true
  ): void {
    if (clearExisting) {
      this.cwProgressByChannelId.clear();
      this.cwNextEpisodeByChannelId.clear();
      this.cwTmdbIdByChannelId.clear();
      this.cwProgressPctCache.clear();
      this.invalidateRowCardViews();
    }
    for (const entry of entries || []) {
      const ch = entry?.channel;
      const chId = ch?.id;
      if (!ch || chId == null) continue;
      this.cwProgressByChannelId.set(chId, entry);
      if (entry.tmdb_id && entry.tmdb_id > 0) {
        this.cwTmdbIdByChannelId.set(chId, entry.tmdb_id);
      }
      if (entry.show_title) {
        if (ch.series_id != null) {
          this.seriesNameMap.set(`${ch.source_id}_${ch.series_id}`, entry.show_title);
        }
        if (entry.next_episode?.series_id != null) {
          this.seriesNameMap.set(
            `${entry.next_episode.source_id}_${entry.next_episode.series_id}`,
            entry.show_title
          );
        }
      }
      if (entry.season_number != null && entry.season_number > 0 && ch.season_id != null) {
        this.seasonNumCache.set(ch.season_id, entry.season_number);
      }
      if (entry.next_episode?.id != null) {
        this.cwNextEpisodeByChannelId.set(chId, entry.next_episode);
        if (
          entry.season_number != null &&
          entry.season_number > 0 &&
          entry.next_episode.season_id != null &&
          entry.next_episode.season_id === ch.season_id
        ) {
          this.seasonNumCache.set(entry.next_episode.season_id, entry.season_number);
        }
      }
    }
  }

  private invalidateCwCachesForId(id?: number | null): void {
    if (id == null) return;
    this.cwTitleCache.delete(id);
    this.cwArtworkCache.delete(id);
    this.cwProgressPctCache.delete(id);
    this.failedStillFetches.delete(id);
    this.episodeStillMap.delete(id);
  }

  public async refreshContinueWatching(): Promise<void> {
    if (this.isDestroyed) return;
    const refreshId = ++this.continueWatchingRefreshId;
    this.cachedWatchProgressStore = null;
    try {
      const enabledSourceIds = Array.from(this.memory.Sources.keys());
      if (enabledSourceIds.length === 0) return;

      const prevEntriesById = new Map(this.cwProgressByChannelId);
      const cwEntries = await this.fetchContinueWatchingEntries(enabledSourceIds);

      if (this.isDestroyed || refreshId !== this.continueWatchingRefreshId) return;

      const seenIds = new Set<number>();
      for (const entry of cwEntries) {
        const chId = entry?.channel?.id;
        if (chId == null) continue;
        seenIds.add(chId);
        const prev = prevEntriesById.get(chId);
        const changed =
          !prev ||
          prev.position_sec !== entry.position_sec ||
          prev.duration_sec !== entry.duration_sec ||
          prev.progress_percent !== entry.progress_percent ||
          prev.completed !== entry.completed ||
          prev.last_watched !== entry.last_watched ||
          prev.updated_at !== entry.updated_at ||
          prev.next_episode?.id !== entry.next_episode?.id;
        if (changed) {
          this.invalidateCwCachesForId(chId);
          this.invalidateCwCachesForId(prev?.next_episode?.id);
          this.invalidateCwCachesForId(entry.next_episode?.id);
        }
      }
      for (const [prevId, prev] of prevEntriesById.entries()) {
        if (!seenIds.has(prevId)) {
          this.invalidateCwCachesForId(prevId);
          this.invalidateCwCachesForId(prev?.next_episode?.id);
        }
      }
      this.invalidateRowCardViews();

      const historyChannels = cwEntries.map((entry) => entry.channel).filter(Boolean);
      if (historyChannels.length > 0) {
        this.indexChannelsInPool(historyChannels);
        this.lastHistoryRes = historyChannels;
      }
      const deduplicatedHistory = await this.deduplicateContinueWatching(cwEntries);
      if (this.isDestroyed || refreshId !== this.continueWatchingRefreshId) return;

      const cwRowIndex = this.masterDiscoveryRows.findIndex(
        (r) => r.id === "row-continue-watching"
      );

      if (deduplicatedHistory.length > 0) {
        const cwRow: DiscoveryRow = {
          id: "row-continue-watching",
          title: "Continue Watching",
          icon: "play-circle",
          badge: `${deduplicatedHistory.length}`,
          items: deduplicatedHistory,
        };

        if (cwRowIndex !== -1) {
          this.masterDiscoveryRows[cwRowIndex] = cwRow;
        } else {
          this.masterDiscoveryRows.unshift(cwRow);
          this.masterDiscoveryRows.sort(
            (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
          );
        }

        for (const item of deduplicatedHistory) {
          if (this.isTvShow(item)) {
            this.resolveEpisodeStill(item);
          }
        }
      } else if (cwRowIndex !== -1) {
        this.masterDiscoveryRows.splice(cwRowIndex, 1);
      }

      this.cwLastAppliedRefreshId = refreshId;
      this.applyContentPreferences();
      this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
      this.cacheLocalRows();
      this.cdr.markForCheck();
    } catch (err) {
      console.warn("Failed to refresh continue watching:", err);
    }
  }

  private async refreshFavorites(): Promise<void> {
    if (this.isDestroyed) return;
    try {
      const enabledSourceIds = Array.from(this.memory.Sources.keys());
      if (enabledSourceIds.length === 0) return;

      const favorites = await this.fetchSafe({
        source_ids: enabledSourceIds,
        view_type: ViewMode.Favorites,
        media_types: [MediaType.movie, MediaType.serie],
        page: 1,
        sort: SortType.alphabeticalAscending,
        use_keywords: false,
      });

      if (this.isDestroyed) return;
      const rowIndex = this.masterDiscoveryRows.findIndex((row) => row.id === "row-favorites");
      if (favorites.length > 0) {
        const favoritesRow: DiscoveryRow = {
          id: "row-favorites",
          title: "Your Favorites",
          icon: "star",
          badge: `${favorites.length}`,
          items: favorites,
        };
        if (rowIndex !== -1) {
          this.masterDiscoveryRows[rowIndex] = favoritesRow;
        } else {
          this.masterDiscoveryRows.push(favoritesRow);
          this.masterDiscoveryRows.sort(
            (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
          );
        }
      } else if (rowIndex !== -1) {
        this.masterDiscoveryRows.splice(rowIndex, 1);
      }

      this.applyContentPreferences();
      this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
      this.cacheLocalRows();
      this.cdr.markForCheck();
    } catch (err) {
      console.warn("Failed to refresh favorites:", err);
    }
  }

  private cacheLocalRows(): void {
    this.discoveryState.setLocalRows(
      this.masterDiscoveryRows.filter(
        (row) => row.id === "row-continue-watching" || row.id === "row-favorites"
      )
    );
  }

  private triggerTmdbDiscoveryPipeline(
    sourceIds: number[],
    historyRes: Channel[],
    favoritesRes: Channel[],
    initialMovies: Channel[],
    initialSeries: Channel[],
    categoriesRes: Channel[] = []
  ): void {
    if (this.discoveryState.isPipelineRunning()) {
      return;
    }

    const runId = this.discoveryState.startNewRun();
    const pipelinePromise = (async () => {
      try {
        await this.loadTmdbHomeDiscoveryPipeline(
          sourceIds,
          historyRes,
          favoritesRes,
          initialMovies,
          initialSeries,
          categoriesRes,
          runId
        );
      } catch (err) {
        console.warn("TMDB discovery pipeline execution error:", err);
      } finally {
        this.discoveryState.clearInFlightPipelineIfRun(runId);
      }
    })();

    this.discoveryState.setInFlightPipeline(pipelinePromise);
  }

  private async fetchSafe(filters: Filters): Promise<Channel[]> {
    try {
      const res = (await invoke("search", { filters })) as Channel[];
      return res || [];
    } catch {
      return [];
    }
  }

  private computeRecommendations(
    history: Channel[],
    favorites: Channel[],
    movies: Channel[],
    series: Channel[],
  ): Channel[] {
    const affinityMap = new Map<number, number>();

    // 1. Collect affinity signals from Favorites and Watch History
    for (const fav of favorites) {
      if (fav.group_id) {
        affinityMap.set(fav.group_id, (affinityMap.get(fav.group_id) || 0) + 15);
      }
    }
    history.forEach((h, index) => {
      if (h.group_id) {
        const weight = index < 5 ? 12 : 6;
        affinityMap.set(h.group_id, (affinityMap.get(h.group_id) || 0) + weight);
      }
    });

    // 2. Media Type Preference (Movie vs Series)
    let seriesInteractions = 0;
    let movieInteractions = 0;
    for (const item of [...favorites, ...history]) {
      if (item.media_type === MediaType.serie) seriesInteractions++;
      else if (item.media_type === MediaType.movie) movieInteractions++;
    }

    const preferSeries = seriesInteractions > movieInteractions * 1.3;
    const preferMovies = movieInteractions > seriesInteractions * 1.3;

    // 3. Set of watched titles to avoid repeating items in Recommendations
    const watchedTitleSet = new Set(
      history.map((h) => cleanMediaTitle(h.name).toLowerCase()),
    );

    const candidatePool = [...movies, ...series].filter(
      (c) => c.media_type === MediaType.movie || c.media_type === MediaType.serie,
    );

    const scoredCandidates: { channel: Channel; score: number }[] = [];
    const seenTitles = new Set<string>();

    for (let i = 0; i < candidatePool.length; i++) {
      const c = candidatePool[i];
      const clean = cleanMediaTitle(c.name).toLowerCase();
      if (seenTitles.has(clean)) continue;
      seenTitles.add(clean);

      // Base score
      let score = 20;

      // Reward valid poster imagery
      if (c.image && c.image.startsWith("http")) {
        score += 30;
      }

      // Reward category affinity
      if (c.group_id && affinityMap.has(c.group_id)) {
        const affinity = affinityMap.get(c.group_id)!;
        score += Math.min(affinity * 2.5, 50);
      }

      // Media type preference alignment
      if (preferSeries && c.media_type === MediaType.serie) score += 12;
      if (preferMovies && c.media_type === MediaType.movie) score += 12;

      // Quality indicator bonus
      const quality = extractQuality(c.name);
      if (quality === "4K UHD") score += 8;
      else if (quality === "1080p") score += 4;

      // Popularity by catalog position (earlier in provider list)
      score += Math.max(0, 15 - Math.floor(i / 4));

      // Fresh discovery: penalize already watched titles so fresh recommendations appear
      if (watchedTitleSet.has(clean)) {
        score -= 35;
      }

      scoredCandidates.push({ channel: c, score });
    }

    // Cold start fallback if user has no history or favorites
    if (affinityMap.size === 0 && history.length === 0 && favorites.length === 0) {
      return this.curateColdStartRecommendations(movies, series);
    }

    scoredCandidates.sort((a, b) => b.score - a.score);
    const seenFranchises = new Set<string>();
    const diversified: Channel[] = [];
    for (const sc of scoredCandidates) {
      const fKey = this.getFranchiseKey(sc.channel.name);
      if (!seenFranchises.has(fKey)) {
        seenFranchises.add(fKey);
        diversified.push(sc.channel);
      }
      if (diversified.length >= 24) break;
    }
    return diversified;
  }

  private curateColdStartRecommendations(movies: Channel[], series: Channel[]): Channel[] {
    const curated: Channel[] = [];
    const seenTitles = new Set<string>();
    const seenFranchises = new Set<string>();

    const validMovies = movies.filter((m) => m.image && m.image.startsWith("http"));
    const validSeries = series.filter((s) => s.image && s.image.startsWith("http"));

    const maxLen = Math.max(validMovies.length, validSeries.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < validMovies.length) {
        const m = validMovies[i];
        const title = cleanMediaTitle(m.name).toLowerCase();
        const franchise = this.getFranchiseKey(m.name);
        if (!seenTitles.has(title) && !seenFranchises.has(franchise)) {
          seenTitles.add(title);
          seenFranchises.add(franchise);
          curated.push(m);
        }
      }
      if (i < validSeries.length) {
        const s = validSeries[i];
        const title = cleanMediaTitle(s.name).toLowerCase();
        const franchise = this.getFranchiseKey(s.name);
        if (!seenTitles.has(title) && !seenFranchises.has(franchise)) {
          seenTitles.add(title);
          seenFranchises.add(franchise);
          curated.push(s);
        }
      }
      if (curated.length >= 24) break;
    }

    return curated;
  }

  private getRowPriority(rowId: string): number {
    if (rowId === "row-continue-watching") return 10;
    if (rowId === "row-recommended") return 20;
    if (rowId === "row-trending-movies") return 30;
    if (rowId === "row-trending-series") return 40;
    if (rowId === "row-popular-movies") return 50;
    if (rowId === "row-popular-series") return 60;
    if (rowId === "row-favorites") return 65;
    if (rowId === "row-anime-animation") return 70;
    if (rowId === "row-korean-series") return 75;
    if (rowId.startsWith("row-genre-")) {
      const idx = parseInt(rowId.replace("row-genre-", ""), 10);
      return isNaN(idx) ? 100 : 100 + idx;
    }
    return 200;
  }

  setContentPreference(pref: ContentPreference): void {
    this.selectedContentPref = pref;
    try {
      localStorage.setItem("fred_tv_home_content_pref", pref);
    } catch {
      // ignore
    }
    this.applyContentPreferences();
  }

  private applyHeroPreferences(): void {
    const prevHeroCount = this.heroItems.length;
    const prevHeroId = this.currentHero?.channel?.id;

    if (this.selectedContentPref === "all") {
      this.heroItems = this.masterHeroItems;
    } else {
      // The master pool is built only from language-filtered TMDB discovery
      // results. Do not rebuild it from the broader provider catalog here.
      const prefHeroPool = this.masterHeroItems.filter((hero) =>
        this.matchesContentPreference(hero.channel, this.selectedContentPref)
      );
      this.heroItems = prefHeroPool.length > 0 ? prefHeroPool : [...this.masterHeroItems];
    }

    if (prevHeroId != null) {
      const preservedIdx = this.heroItems.findIndex((h) => h.channel?.id === prevHeroId);
      if (preservedIdx !== -1) {
        this.currentHeroIndex = preservedIdx;
      } else if (this.currentHeroIndex >= this.heroItems.length) {
        this.currentHeroIndex = 0;
      }
    } else if (this.currentHeroIndex >= this.heroItems.length) {
      this.currentHeroIndex = 0;
    }
    this.hydrateHeroFromSyncCache(this.currentHero, true);

    if (prevHeroCount <= 1 && this.heroItems.length > 1) {
      this.updateHeroTimer();
    } else if (this.heroItems.length <= 1) {
      this.stopHeroTimer(false);
    }

    if (this.currentHero?.channel?.id !== prevHeroId) {
      this.recordHeroShown(this.currentHero?.channel?.id);
      this.preloadVisibleHeroImages();
    }
  }

  private applyContentPreferences(): void {
    if (this.selectedContentPref === "all") {
      this.discoveryRows = this.masterDiscoveryRows;
    } else {
      this.discoveryRows = this.masterDiscoveryRows
        .map((row) => {
          if (row.id === "row-continue-watching") {
            return row;
          }
          const filtered = row.items.filter((item) =>
            this.matchesContentPreference(item, this.selectedContentPref)
          );
          return {
            ...row,
            items: filtered,
          };
        })
        .filter((row) => row.items.length > 0);
    }

    this.applyHeroPreferences();
    this.rowCanScrollLeft = {};
    this.rowCanScrollRight = {};
    this.rowPreloadedEndIndex.clear();
    this.invalidateRowCardViews();
    this.debouncedCheckAllRowsScrollState();
  }

  matchesContentPreference(channel: Channel, pref: ContentPreference): boolean {
    if (pref === "all") return true;

    const rawName = channel.name || "";
    const groupName =
      (channel.group_id ? this.groupsMap.get(channel.group_id) : "") || "";
    const combined = `${groupName} ${rawName}`.toLowerCase();

    const cached = this.tmdbEnrichment.getEnrichmentSync(channel);
    const origLang = (cached?.originalLanguage || "").toLowerCase();

    if (pref === "english") {
      const hasNonEnglishTag =
        /\b(?:hindi|bollywood|punjabi|tamil|telugu|malayalam|kannada|korean|k-drama|kdrama|spanish|espanol|french|francais|german|deutsch|italian|italiano|arabic|turkish|chinese|japanese|anime)\b/i.test(
          combined
        ) ||
        /(?:\[|\||\()(?:hi|hin|ind|kr|kor|es|esp|fr|fra|de|ger|it|ita|ar|ara|tr|tur|cn|zh|jp|jpn)(?:\]|\||\))/i.test(
          rawName
        );

      if (hasNonEnglishTag) {
        return false;
      }
      if (origLang) {
        return origLang === "en";
      }
      return true;
    }

    if (pref === "hindi") {
      if (
        origLang &&
        ["hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu"].includes(origLang)
      ) {
        return true;
      }
      return (
        /\b(?:hindi|bollywood|punjabi|tamil|telugu|malayalam|kannada|indian|india|bengali|marathi|gujarati|tollywood|kollywood)\b/i.test(
          combined
        ) ||
        /(?:\[|\||\()(?:hi|hin|ind|bolly|pun|tam|tel|mal|kan)(?:\]|\||\))/i.test(
          rawName
        )
      );
    }

    if (pref === "korean") {
      if (
        origLang === "ko" ||
        (cached?.originCountry &&
          cached.originCountry.some((c) => c.toUpperCase() === "KR"))
      ) {
        return true;
      }
      return (
        /\b(?:korean|k-drama|kdrama|korea)\b/i.test(combined) ||
        /(?:\[|\||\()(?:kr|kor|kdrama)(?:\]|\||\))/i.test(rawName)
      );
    }

    return true;
  }

  private getSessionSeed(): number {
    let seedStr = sessionStorage.getItem("lighthouse_discovery_seed");
    if (!seedStr) {
      const seedVal = Math.floor(Math.random() * 1000000) + 1;
      seedStr = String(seedVal);
      try {
        sessionStorage.setItem("lighthouse_discovery_seed", seedStr);
      } catch {
        // ignore
      }
    }
    return parseInt(seedStr, 10) || 12345;
  }

  private getLastFeaturedIds(): Set<number> {
    try {
      const stored = localStorage.getItem("lighthouse_last_featured_ids");
      if (stored) {
        const arr = JSON.parse(stored);
        if (Array.isArray(arr)) {
          return new Set<number>(arr);
        }
      }
    } catch {
      // ignore
    }
    return new Set<number>();
  }

  private saveCurrentFeaturedIds(ids: number[]): void {
    try {
      localStorage.setItem("lighthouse_last_featured_ids", JSON.stringify(ids.slice(0, 50)));
    } catch {
      // ignore
    }
  }

  private getHeroPoolHistory(): number[][] {
    try {
      const raw = localStorage.getItem("lighthouse_hero_pool_history");
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .slice(0, HERO_POOL_HISTORY_SIZE)
        .map((pool) =>
          Array.isArray(pool)
            ? pool.map((id) => Number(id)).filter((id) => !isNaN(id) && id > 0)
            : [],
        )
        .filter((pool) => pool.length > 0);
    } catch {
      return [];
    }
  }

  private recordHeroPoolHistory(channelIds: number[]): void {
    const clean = Array.from(new Set(channelIds.filter((id) => !isNaN(id) && id > 0)));
    if (clean.length === 0) return;
    try {
      const existing = this.getHeroPoolHistory();
      if (existing.length > 0 && existing[0].length === clean.length) {
        const prevSet = new Set(existing[0]);
        if (clean.every((id) => prevSet.has(id))) {
          return;
        }
      }
      const next = [clean, ...existing].slice(0, HERO_POOL_HISTORY_SIZE);
      localStorage.setItem("lighthouse_hero_pool_history", JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }

  private getTopRatedCursors(): { movieIndex: number; tvIndex: number } {
    try {
      const raw = localStorage.getItem("lighthouse_hero_top_rated_cursor");
      if (raw) {
        const parsed = JSON.parse(raw);
        const movieIndex = Math.max(0, Number(parsed?.movieIndex) || 0);
        const tvIndex = Math.max(0, Number(parsed?.tvIndex) || 0);
        return { movieIndex, tvIndex };
      }
    } catch {
      // Ignore storage read errors
    }
    return { movieIndex: 0, tvIndex: 0 };
  }

  private saveTopRatedCursors(movieIndex: number, tvIndex: number): void {
    try {
      localStorage.setItem(
        "lighthouse_hero_top_rated_cursor",
        JSON.stringify({
          movieIndex: Math.max(0, Math.floor(movieIndex)),
          tvIndex: Math.max(0, Math.floor(tvIndex)),
        }),
      );
    } catch {
      // Ignore storage write errors
    }
  }

  private getOpenedHeroIds(): Set<number> {
    try {
      const raw = localStorage.getItem("lighthouse_hero_opened_ids");
      if (!raw) return new Set<number>();
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return new Set<number>();
      return new Set(parsed.map((id) => Number(id)).filter((id) => !isNaN(id) && id > 0));
    } catch {
      return new Set<number>();
    }
  }

  private recordHeroOpened(channelId?: number): void {
    if (!channelId) return;
    try {
      const existing = Array.from(this.getOpenedHeroIds()).filter((id) => id !== channelId);
      const next = [channelId, ...existing].slice(0, 200);
      localStorage.setItem("lighthouse_hero_opened_ids", JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }

  private getRecentHeroIds(): number[] {
    try {
      const stored = localStorage.getItem("lighthouse_recent_hero_ids");
      if (stored) {
        const arr = JSON.parse(stored);
        if (Array.isArray(arr)) {
          const seen = new Set<number>();
          const result: number[] = [];
          for (const item of arr) {
            const id = Number(item);
            if (!isNaN(id) && id > 0 && !seen.has(id)) {
              seen.add(id);
              result.push(id);
            }
          }
          return result;
        }
      }
    } catch {
      // ignore
    }
    return [];
  }

  private recordHeroShown(channelId?: number): void {
    if (!channelId || isNaN(channelId) || channelId <= 0) return;
    this.discoveryState.setActiveHero(channelId);
    try {
      const recent = this.getRecentHeroIds();
      if (recent.length > 0 && recent[0] === channelId) {
        return;
      }
      const updated = [channelId, ...recent.filter((id) => id !== channelId)].slice(0, 24);
      localStorage.setItem("lighthouse_recent_hero_ids", JSON.stringify(updated));
    } catch {
      // ignore
    }
  }

  /**
   * Intelligently selects an initial hero index from candidate items, prioritizing titles that have
   * not been shown recently according to the persisted recent hero history.
   * If all candidates appear in recent history, falls back to the least recently displayed candidates.
   */
  private selectStartupHeroIndex(items: HeroItem[], excludeChannelId?: number): number {
    if (!items || items.length === 0) return 0;
    if (items.length === 1) return 0;

    const recentIds = this.getRecentHeroIds();
    const recentSet = new Set<number>(recentIds);

    // 1. Find candidates that have not been shown in recent history
    const freshCandidates: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const chId = items[i]?.channel?.id;
      if (chId != null && excludeChannelId != null && chId === excludeChannelId) {
        continue;
      }
      if (chId != null && !recentSet.has(chId)) {
        freshCandidates.push(i);
      }
    }

    if (freshCandidates.length > 0) {
      const randomIndex = Math.floor(Math.random() * freshCandidates.length);
      return freshCandidates[randomIndex];
    }

    // 2. Fallback: All candidates have been shown recently.
    // Rank candidates by their position in recentIds (higher index in recentIds = shown longer ago = least recently shown).
    interface CandidateRecency {
      index: number;
      recencyRank: number;
    }

    const eligibleCandidates: CandidateRecency[] = [];
    for (let i = 0; i < items.length; i++) {
      const chId = items[i]?.channel?.id;
      if (chId != null && excludeChannelId != null && chId === excludeChannelId) {
        continue;
      }
      const pos = chId != null ? recentIds.indexOf(chId) : -1;
      const recencyRank = pos === -1 ? Number.MAX_SAFE_INTEGER : pos;
      eligibleCandidates.push({ index: i, recencyRank });
    }

    if (eligibleCandidates.length === 0) {
      return 0;
    }

    eligibleCandidates.sort((a, b) => b.recencyRank - a.recencyRank);

    // Collect all candidates in the top tier of least recently displayed
    const maxRank = eligibleCandidates[0].recencyRank;
    const minAcceptableRank = Math.max(0, maxRank - 2);
    const leastRecentCandidates = eligibleCandidates.filter(
      (c) => c.recencyRank >= minAcceptableRank
    );

    const chosen = leastRecentCandidates[Math.floor(Math.random() * leastRecentCandidates.length)];
    return chosen.index;
  }

  private getFranchiseKey(title?: string): string {
    const clean = cleanMediaTitle(title || "").toLowerCase();
    const franchises = [
      "spider-man", "spiderman", "batman", "superman", "star wars", "star trek",
      "fast & furious", "fast and furious", "harry potter", "fantastic beasts",
      "lord of the rings", "hobbit", "marvel", "avengers", "iron man", "thor",
      "captain america", "guardians of the galaxy", "deadpool", "x-men", "wolverine",
      "jurassic park", "jurassic world", "mission impossible", "mission: impossible",
      "transformers", "matrix", "john wick", "indiana jones", "toy story",
      "shrek", "despicable me", "minions", "kung fu panda", "ice age",
      "pirates of the caribbean", "hunger games", "twilight", "divergent",
      "planet of the apes", "alien", "predator", "terminator", "die hard",
      "lethal weapon", "bad boys", "james bond", "007", "rocky", "creed"
    ];
    for (const f of franchises) {
      if (clean.includes(f)) return f;
    }
    const words = clean.replace(/[^a-z0-9\s]/g, "").trim().split(/\s+/).filter((w) => w.length > 2);
    if (words.length >= 2) {
      return `${words[0]} ${words[1]}`;
    }
    return words[0] || clean;
  }

  private async loadTmdbHomeDiscoveryPipeline(
    sourceIds: number[],
    historyRes: Channel[],
    favoritesRes: Channel[],
    initialMovies: Channel[],
    initialSeries: Channel[],
    categoriesRes: Channel[] = [],
    runId?: number
  ): Promise<void> {
    if (runId !== undefined && runId !== this.discoveryState.getCurrentRunId()) {
      return;
    }

    if (!this.tmdbConfig.isEnabled()) {
      this.tmdbRecommendationsUnavailable = true;
      this.splashScreen.markHomeReady();
      this.cdr.markForCheck();
      return;
    }

    try {
      const moviesPool = [...initialMovies];
      const seriesPool = [...initialSeries];
      this.allLoadedMovies = moviesPool;
      this.allLoadedSeries = seriesPool;

      // 1. Expand in-memory catalog pool in background without blocking initial row matching
      const page2Promise = Promise.all([
        this.fetchSafe({
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.movie],
          page: 2,
          sort: SortType.provider,
          use_keywords: false,
        }),
        this.fetchSafe({
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.serie],
          page: 2,
          sort: SortType.provider,
          use_keywords: false,
        }),
      ]).then(([page2Movies, page2Series]) => {
        if (page2Movies && page2Movies.length > 0) {
          moviesPool.push(...page2Movies);
          this.indexChannelsInPool(page2Movies);
        }
        if (page2Series && page2Series.length > 0) {
          seriesPool.push(...page2Series);
          this.indexChannelsInPool(page2Series);
        }
      }).catch(() => {});

      // 2. Run Hero discovery and primary recommendation rows concurrently
      // (TMDB list calls and catalog matches are in-flight deduplicated, so rows no longer wait
      // behind all 8 hero buckets and Bollywood logo lookups).
      const isStale = () => runId !== undefined && runId !== this.discoveryState.getCurrentRunId();

      const heroPromise = this.refreshHeroPoolFromTmdbDiscovery(
        sourceIds,
        historyRes,
        favoritesRes,
        moviesPool,
        seriesPool,
        runId
      ).then(() => {
        if (isStale()) return;
        if (this.currentHero?.imageUrl || !this.tmdbConfig.isEnabled()) {
          this.markHeroReadyAfterDecode(this.currentHero?.imageUrl);
        }
      });

      const primaryRowsPromise = Promise.allSettled([
        this.loadTmdbRecommendedRow(sourceIds, historyRes, favoritesRes, moviesPool, seriesPool, runId),
        this.loadTrendingMoviesRow(sourceIds, moviesPool, runId),
        this.loadTrendingTvRow(sourceIds, seriesPool, runId),
        this.loadTmdbPopularMoviesRow(sourceIds, moviesPool, runId),
        this.loadTmdbPopularTvRow(sourceIds, seriesPool, runId),
      ]);

      await Promise.allSettled([heroPromise, primaryRowsPromise]);
      if (isStale()) return;

      // Yield to UI thread
      await this.yieldToMain();
      if (isStale()) return;

      // Stage D: Niche rows (Korean & Anime)
      await Promise.allSettled([
        this.loadKoreanContentRows(sourceIds, seriesPool, runId),
        this.loadAnimeContentRows(sourceIds, categoriesRes, moviesPool, seriesPool, runId),
      ]);
      await page2Promise;

      if (isStale()) {
        return;
      }

      // One short backoff retry for any primary row that returned empty due to transient 429/timeout
      const hasRow = (id: string) =>
        this.masterDiscoveryRows.some((r) => r.id === id && r.items && r.items.length >= 4);
      const missingPrimaryRows = [
        { id: "row-trending-movies", run: () => this.loadTrendingMoviesRow(sourceIds, moviesPool, runId) },
        { id: "row-trending-series", run: () => this.loadTrendingTvRow(sourceIds, seriesPool, runId) },
        { id: "row-popular-movies", run: () => this.loadTmdbPopularMoviesRow(sourceIds, moviesPool, runId) },
        { id: "row-popular-series", run: () => this.loadTmdbPopularTvRow(sourceIds, seriesPool, runId) },
      ].filter((entry) => !hasRow(entry.id));

      if (missingPrimaryRows.length > 0 && missingPrimaryRows.length <= 4) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (isStale()) return;
        await Promise.allSettled(missingPrimaryRows.map((entry) => entry.run()));
        if (isStale()) return;
      }

      const stillMissingPrimary =
        !hasRow("row-trending-movies") ||
        !hasRow("row-trending-series") ||
        !hasRow("row-popular-movies") ||
        !hasRow("row-popular-series");

      // 4. Save completed snapshot to HomeDiscoveryStateService so it survives navigation
      const tmdbRows = this.masterDiscoveryRows.filter(
        (r) => r.id !== "row-continue-watching" && r.id !== "row-favorites"
      );
      this.tmdbRecommendationsUnavailable = tmdbRows.length === 0;
      this.cdr.markForCheck();
      this.discoveryState.markPipelineSuccess(
        tmdbRows,
        this.masterHeroItems,
        this.allRecommended,
        this.allLoadedMovies,
        this.allLoadedSeries,
        stillMissingPrimary
      );

      if (tmdbRows.length > 0) {
        this.splashScreen.markRowsReady();
      } else {
        this.splashScreen.markHomeReady();
      }
      if (this.currentHero?.imageUrl || !this.tmdbConfig.isEnabled()) {
        this.markHeroReadyAfterDecode(this.currentHero?.imageUrl);
      }
    } catch (err) {
      console.warn("Error in TMDB discovery pipeline:", err);
      this.tmdbRecommendationsUnavailable = true;
      this.splashScreen.markHomeReady();
      this.cdr.markForCheck();
    }
  }

  private async loadTmdbRecommendedRow(
    sourceIds: number[],
    history: Channel[],
    favorites: Channel[],
    moviesPool: Channel[],
    seriesPool: Channel[],
    runId?: number
  ): Promise<void> {
    const isStale = () => runId !== undefined && runId !== this.discoveryState.getCurrentRunId();
    try {
      // 1. If refreshHeroPoolFromTmdbDiscovery already matched personalized recommendations,
      // reuse them immediately with zero duplicate requests or catalog lookups
      if (this.allRecommended && this.allRecommended.length >= 4) {
        this.upsertDiscoveryRow({
          id: "row-recommended",
          title: "Recommended for You",
          icon: "sparkles",
          items: this.allRecommended,
        }, runId);
        return;
      }

      // 2. Fallback: get personalized candidates via shared helper
      const persDiscovery = await this.getOrStartPersonalizedDiscovery(history, favorites);
      const candidates = persDiscovery.items;
      if (candidates.length === 0) return;

      const watchedTitles = new Set(
        (history || []).map((h) => cleanMediaTitle(h.name).toLowerCase())
      );
      const lastFeaturedIds = this.getLastFeaturedIds();

      const scoredList = candidates
        .filter((entry) => {
          const title = (entry.item.title || entry.item.name || "").toLowerCase();
          return !watchedTitles.has(title);
        })
        .map((entry) => {
          const item = entry.item;
          let score = entry.fromSeed ? 35 : 15;
          if (item.vote_average) score += item.vote_average * 5;
          if (item.vote_count) score += Math.min(25, Math.log10(Math.max(1, item.vote_count)) * 7);
          if (item.genre_ids && Array.isArray(item.genre_ids) && this.userGenreSet.size > 0) score += 15;
          const dateStr = item.release_date || item.first_air_date;
          if (dateStr && dateStr.length >= 4) {
            const year = parseInt(dateStr.substring(0, 4), 10);
            if (!isNaN(year) && year >= 2021) score += 10;
          }
          if (item.popularity) score += Math.min(20, Math.log10(Math.max(1, item.popularity)) * 6);
          if (lastFeaturedIds.has(item.id)) score -= 15;
          return { item, isTv: entry.isTv, score };
        })
        .sort((a, b) => b.score - a.score);

      const matchedChannels = await this.matchCandidatesConcurrently(
        scoredList,
        6,
        (cand) => {
          const pool = cand.isTv ? seriesPool : moviesPool;
          return this.matchTmdbItemToCatalog(
            cand.item,
            cand.isTv,
            pool,
            sourceIds
          );
        },
        24,
        (partial) => {
          if (isStale()) return;
          this.allRecommended = partial;
          this.upsertDiscoveryRow({
            id: "row-recommended",
            title: "Recommended for You",
            icon: "sparkles",
            items: partial,
          }, runId);
        }
      );

      if (!isStale() && matchedChannels.length >= 4) {
        this.allRecommended = matchedChannels;
        this.upsertDiscoveryRow({
          id: "row-recommended",
          title: "Recommended for You",
          icon: "sparkles",
          items: matchedChannels,
        }, runId);
      }
    } catch (err) {
      console.warn("Failed to load TMDB recommendations row:", err);
    }
  }

  private async loadTmdbPopularMoviesRow(
    sourceIds: number[],
    moviesPool: Channel[],
    runId?: number
  ): Promise<void> {
    const isStale = () => runId !== undefined && runId !== this.discoveryState.getCurrentRunId();
    try {
      const [page1, page2] = await Promise.allSettled([
        this.tmdbEnrichment.getPopularMovies(1),
        this.tmdbEnrichment.getPopularMovies(2),
      ]);

      const candidates: any[] = [];
      if (page1.status === "fulfilled" && Array.isArray(page1.value)) {
        candidates.push(...page1.value);
      }
      if (page2.status === "fulfilled" && Array.isArray(page2.value)) {
        candidates.push(...page2.value);
      }

      if (candidates.length === 0) return;

      // Ranked strictly by TMDB popularity descending
      candidates.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

      const recommendedIds = new Set(this.allRecommended.map((r) => r.id));

      const matchedMovies = await this.matchCandidatesConcurrently(
        candidates,
        6,
        (item) => this.matchTmdbItemToCatalog(item, false, moviesPool, sourceIds),
        32,
        (partial) => {
          if (!isStale() && partial.length >= 4) {
            this.upsertDiscoveryRow({
              id: "row-popular-movies",
              title: "Popular Movies",
              icon: "film",
              items: partial.slice(0, 24),
            }, runId);
          }
        },
        (matched, item, count) => {
          if (recommendedIds.has(matched.id) && count >= 12) {
            return false;
          }
          return true;
        }
      );

      if (matchedMovies.length >= 4) {
        // Session-to-session deterministic rotation offset
        const seed = this.getSessionSeed();
        const maxOffset = Math.min(6, Math.max(0, matchedMovies.length - 20));
        const offset = maxOffset > 0 ? seed % maxOffset : 0;
        const rotated = [
          ...matchedMovies.slice(offset),
          ...matchedMovies.slice(0, offset),
        ].slice(0, 24);

        this.upsertDiscoveryRow({
          id: "row-popular-movies",
          title: "Popular Movies",
          icon: "film",
          items: rotated,
        }, runId);
      }
    } catch (err) {
      console.warn("Failed to load TMDB popular movies row:", err);
    }
  }

  private async loadTmdbPopularTvRow(
    sourceIds: number[],
    seriesPool: Channel[],
    runId?: number
  ): Promise<void> {
    const isStale = () => runId !== undefined && runId !== this.discoveryState.getCurrentRunId();
    try {
      const [page1, page2] = await Promise.allSettled([
        this.tmdbEnrichment.getPopularTv(1),
        this.tmdbEnrichment.getPopularTv(2),
      ]);

      const candidates: any[] = [];
      if (page1.status === "fulfilled" && Array.isArray(page1.value)) {
        candidates.push(...page1.value);
      }
      if (page2.status === "fulfilled" && Array.isArray(page2.value)) {
        candidates.push(...page2.value);
      }

      if (candidates.length === 0) return;

      candidates.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

      const recommendedIds = new Set(this.allRecommended.map((r) => r.id));

      const matchedSeries = await this.matchCandidatesConcurrently(
        candidates,
        6,
        (item) => this.matchTmdbItemToCatalog(item, true, seriesPool, sourceIds),
        32,
        (partial) => {
          if (!isStale() && partial.length >= 4) {
            this.upsertDiscoveryRow({
              id: "row-popular-series",
              title: "Popular TV Shows",
              icon: "tv",
              items: partial.slice(0, 24),
            }, runId);
          }
        },
        (matched, item, count) => {
          if (recommendedIds.has(matched.id) && count >= 12) {
            return false;
          }
          return true;
        }
      );

      if (matchedSeries.length >= 4) {
        const seed = this.getSessionSeed();
        const maxOffset = Math.min(6, Math.max(0, matchedSeries.length - 20));
        const offset = maxOffset > 0 ? seed % maxOffset : 0;
        const rotated = [
          ...matchedSeries.slice(offset),
          ...matchedSeries.slice(0, offset),
        ].slice(0, 24);

        this.upsertDiscoveryRow({
          id: "row-popular-series",
          title: "Popular TV Shows",
          icon: "tv",
          items: rotated,
        }, runId);
      }
    } catch (err) {
      console.warn("Failed to load TMDB popular series row:", err);
    }
  }

  private async refreshHeroPoolFromTmdbDiscovery(
    sourceIds?: number[],
    historyRes?: Channel[],
    favoritesRes?: Channel[],
    moviesPool?: Channel[],
    seriesPool?: Channel[],
    runId?: number
  ): Promise<void> {
    const isStale = () => runId !== undefined && runId !== this.discoveryState.getCurrentRunId();
    const sIds = sourceIds && sourceIds.length > 0
      ? sourceIds
      : Array.from(this.memory.Sources.keys());
    const history = historyRes || this.lastHistoryRes;
    const favorites = favoritesRes || this.lastFavoritesRes;
    const mPool = moviesPool || this.allLoadedMovies;
    const sPool = seriesPool || this.allLoadedSeries;

    // 1. Build taste profile synchronously first, then fetch the 5 category sources + personalized seeds concurrently
    this.buildUserTasteProfileSync(history, favorites);
    this.personalizedSeedTitleByChannelId.clear();
    this.personalizedSeedHitsByChannelId.clear();
    this.heroTrendingChannelIds.clear();
    this.heroBucketByChannelId.clear();
    this.lastHeroBucketInputs = undefined;

    const [heroBuckets, personalizedResult] = await Promise.all([
      this.getOrStartHeroTmdbDiscovery(),
      this.getOrStartPersonalizedDiscovery(history, favorites),
    ]);
    if (isStale()) return;

    const personalizedMatchedMovies: Channel[] = [];
    const personalizedMatchedSeries: Channel[] = [];

    // 2. Match personalized ("Because you watched") candidates to catalog
    const personalizedItems = personalizedResult.items;
    if (personalizedItems.length > 0) {
      const watchedTitles = new Set(
        (history || []).map((h) => cleanMediaTitle(this.isTvShow(h) ? this.getSeriesTitle(h) : h.name).toLowerCase())
      );
      const scoredPersonalized = personalizedItems
        .filter((entry) => {
          const title = cleanMediaTitle(entry.item.title || entry.item.name || "").toLowerCase();
          return !watchedTitles.has(title);
        })
        .map((entry) => {
          const item = entry.item;
          const seedHits = Number(item._seedHits) || 1;
          let score = entry.fromSeed ? (item._fromRecommendation !== false ? 45 : 22) : 10;
          score += Math.min(30, (seedHits - 1) * 15);
          if (item.vote_average) score += Number(item.vote_average) * 6;
          if (item.vote_count) score += Math.min(12, Math.log10(Math.max(1, item.vote_count)) * 4);
          if (item.genre_ids && Array.isArray(item.genre_ids) && this.userGenreSet.size > 0) {
            score += 12;
          }
          const lang = (item.original_language || "").toLowerCase();
          if (lang && this.userLanguageWeights.has(lang)) {
            score += Math.min(16, (this.userLanguageWeights.get(lang) || 0) * 3);
          }
          return { ...entry, score, seedHits, seedTitle: item._seedTitle as string | undefined };
        })
        .sort((a, b) => b.score - a.score);

      for (let i = 0; i < scoredPersonalized.length; i += 6) {
        if (personalizedMatchedMovies.length >= 16 && personalizedMatchedSeries.length >= 16) break;
        const chunk = scoredPersonalized.slice(i, i + 6);
        const matchedResults = await Promise.all(
          chunk.map((cand) => {
            const pool = cand.isTv ? sPool : mPool;
            return this.matchTmdbItemToCatalog(cand.item, cand.isTv, pool, sIds);
          })
        );
        for (let j = 0; j < chunk.length; j++) {
          const cand = chunk[j];
          const matched = matchedResults[j];
          if (matched?.id) {
            if (cand.fromSeed && cand.seedTitle) {
              this.personalizedSeedTitleByChannelId.set(matched.id, cand.seedTitle);
            }
            if (cand.fromSeed && cand.seedHits > 1) {
              this.personalizedSeedHitsByChannelId.set(matched.id, cand.seedHits);
            }
            if (cand.isTv) {
              if (personalizedMatchedSeries.length < 16) {
                personalizedMatchedSeries.push(matched);
              }
            } else {
              if (personalizedMatchedMovies.length < 16) {
                personalizedMatchedMovies.push(matched);
              }
            }
          }
        }
      }
    }

    // Populate Recommended for You row
    if (isStale()) return;
    const allMatchedPersonalized = [...personalizedMatchedMovies, ...personalizedMatchedSeries];
    if (allMatchedPersonalized.length >= 4) {
      this.allRecommended = allMatchedPersonalized;
      this.upsertDiscoveryRow({
        id: "row-recommended",
        title: "Recommended for You",
        icon: "sparkles",
        items: allMatchedPersonalized,
      }, runId);
    }

    // Helper to match a ranked/ordered TMDB list into catalog channels while preserving order
    const tmdbIdByChannelId = new Map<number, number>();
    const matchBucketList = async (
      tmdbList: any[],
      isTv: boolean,
      markTrending: boolean = false,
      onMatchedReady?: (list: Channel[]) => void,
    ): Promise<Channel[]> => {
      const pool = isTv ? sPool : mPool;
      const matchedList: Channel[] = [];
      const seenIds = new Set<number>();

      for (let i = 0; i < tmdbList.length; i += 6) {
        if (isStale()) return matchedList;
        const chunk = tmdbList.slice(i, i + 6);
        const results = await Promise.all(
          chunk.map((item) => this.matchTmdbItemToCatalog(item, isTv, pool, sIds)),
        );
        for (let j = 0; j < chunk.length; j++) {
          const item = chunk[j];
          const matched = results[j];
          if (!matched?.id || seenIds.has(matched.id)) continue;
          if (item?.id) {
            tmdbIdByChannelId.set(matched.id, item.id);
          }
          if (markTrending || item?._isTrending) {
            this.heroTrendingChannelIds.add(matched.id);
          }
          seenIds.add(matched.id);
          matchedList.push(matched);
        }
      }
      if (!isStale() && onMatchedReady && matchedList.length >= 4) {
        onMatchedReady(matchedList);
      }
      return matchedList;
    };

    // 3. Match all 4 discovery categories concurrently in their ranked order
    // (immediately publish trending rows as soon as matched; check Indian logos concurrently afterwards)
    const [
      matchedTopRatedMovies,
      matchedTopRatedTv,
      rawIndianMovies,
      rawIndianTv,
      matchedKoreanMovies,
      matchedKoreanTv,
      matchedTrendingMovies,
      matchedTrendingTv,
    ] = await Promise.all([
      matchBucketList(heroBuckets.topRatedMovies, false),
      matchBucketList(heroBuckets.topRatedTv, true),
      matchBucketList(heroBuckets.indianMovies, false),
      matchBucketList(heroBuckets.indianTv, true),
      matchBucketList(heroBuckets.koreanMovies, false),
      matchBucketList(heroBuckets.koreanTv, true),
      matchBucketList(heroBuckets.trendingMovies, false, true, (list) => {
        this.upsertDiscoveryRow({
          id: "row-trending-movies",
          title: "Top Trending Movies",
          icon: "film",
          items: list.slice(0, 24),
        }, runId);
      }),
      matchBucketList(heroBuckets.trendingTv, true, true, (list) => {
        this.upsertDiscoveryRow({
          id: "row-trending-series",
          title: "Top Trending TV Shows",
          icon: "tv",
          items: list.slice(0, 24),
        }, runId);
      }),
    ]);
    if (isStale()) return;

    const filterWithLogo = async (items: Channel[], isTv: boolean): Promise<Channel[]> => {
      if (items.length === 0) return [];
      const results = await Promise.all(
        items.slice(0, 16).map(async (matched) => {
          const tmdbId = matched.id != null ? tmdbIdByChannelId.get(matched.id) : undefined;
          const logoPath = await this.tmdbEnrichment.resolveChannelLogo(matched, tmdbId, isTv);
          return logoPath ? matched : null;
        }),
      );
      return results.filter((c): c is Channel => c !== null);
    };
    const [matchedIndianMovies, matchedIndianTv] = await Promise.all([
      filterWithLogo(rawIndianMovies, false),
      filterWithLogo(rawIndianTv, true),
    ]);
    if (isStale()) return;

    const hasWatchHistory = (history && history.length > 0) || (favorites && favorites.length > 0);
    const seedMoviesForHero = hasWatchHistory
      ? personalizedMatchedMovies.filter((c) => c.id != null && this.personalizedSeedTitleByChannelId.has(c.id))
      : [];
    const seedSeriesForHero = hasWatchHistory
      ? personalizedMatchedSeries.filter((c) => c.id != null && this.personalizedSeedTitleByChannelId.has(c.id))
      : [];

    console.log(
      `[HeroDiscovery] Category catalog matches — TopRated: ${matchedTopRatedMovies.length}M/${matchedTopRatedTv.length}TV, ` +
      `Indian: ${matchedIndianMovies.length}M/${matchedIndianTv.length}TV, ` +
      `Korean: ${matchedKoreanMovies.length}M/${matchedKoreanTv.length}TV, ` +
      `BecauseWatched: ${seedMoviesForHero.length}M/${seedSeriesForHero.length}TV, ` +
      `Trending: ${matchedTrendingMovies.length}M/${matchedTrendingTv.length}TV`
    );

    const newHeroPool = this.assembleCategorizedHeroPool({
      topRatedMovies: matchedTopRatedMovies,
      topRatedTv: matchedTopRatedTv,
      indianMovies: matchedIndianMovies,
      indianTv: matchedIndianTv,
      koreanMovies: matchedKoreanMovies,
      koreanTv: matchedKoreanTv,
      becauseWatchedMovies: seedMoviesForHero,
      becauseWatchedTv: seedSeriesForHero,
      trendingMovies: matchedTrendingMovies,
      trendingTv: matchedTrendingTv,
      fallbackMovies: mPool,
      fallbackSeries: sPool,
    });

    if (newHeroPool.length > 0) {
      // Keep active hero index if it's already part of the 24-title categorized pool; never exceed 24 titles
      const activeHeroId = this.currentHero?.channel?.id || this.discoveryState.getActiveHero();
      if (activeHeroId) {
        const existingIdx = newHeroPool.findIndex((h) => h.channel?.id === activeHeroId);
        if (existingIdx !== -1) {
          // Keep the currently visible hero's active backdrop steady until next rotation/cycle
          if (this.currentHero?.channel?.id === activeHeroId && this.currentHero.imageUrl) {
            newHeroPool[existingIdx] = {
              ...newHeroPool[existingIdx],
              backdropPath: this.currentHero.backdropPath,
              imageUrl: this.currentHero.imageUrl,
            };
          }
          this.currentHeroIndex = existingIdx;
        } else {
          this.currentHeroIndex = 0;
        }
      } else {
        this.currentHeroIndex = 0;
      }

      const prevHeroCount = this.heroItems.length;
      this.masterHeroItems = newHeroPool;
      this.heroItems = [...this.masterHeroItems];
      this.discoveryState.setHeroPool(newHeroPool);
      this.discoveryState.setLoadedPools(
        this.allLoadedMovies,
        this.allLoadedSeries,
        this.allRecommended
      );
      this.recordHeroShown(this.currentHero?.channel?.id);
      this.discoveryState.setActiveHero(this.currentHero?.channel?.id);

      // Save top featured IDs
      const featuredIds: number[] = [];
      const currentHeroId = this.heroItems[this.currentHeroIndex]?.channel?.id;
      if (currentHeroId) featuredIds.push(currentHeroId);
      this.saveCurrentFeaturedIds(featuredIds);

      if (!this.isDestroyed) {
        this.applyContentPreferences();
        if (prevHeroCount <= 1 && this.heroItems.length > 1) {
          this.updateHeroTimer();
        }
        this.cdr.markForCheck();
      }
      if (this.currentHero?.imageUrl) {
        this.markHeroReadyAfterDecode(this.currentHero.imageUrl);
      }
    }
  }

  private async loadHeroTmdbDiscovery(): Promise<HeroTmdbBuckets> {
    const emptyBuckets: HeroTmdbBuckets = {
      topRatedMovies: [],
      topRatedTv: [],
      indianMovies: [],
      indianTv: [],
      koreanMovies: [],
      koreanTv: [],
      trendingMovies: [],
      trendingTv: [],
    };

    const [
      topM1, topM2, topM3,
      topT1, topT2, topT3,
      inM1, inM2, inT1, inT2,
      krM1, krM2, krT1, krT2,
      trendM, trendT, popM1, popT1,
    ] = await Promise.allSettled([
      // 1. All-time top rated (pages 1-3 for deep sequential cursor progression)
      this.tmdbEnrichment.getTopRatedMovies(1),
      this.tmdbEnrichment.getTopRatedMovies(2),
      this.tmdbEnrichment.getTopRatedMovies(3),
      this.tmdbEnrichment.getTopRatedTv(1),
      this.tmdbEnrichment.getTopRatedTv(2),
      this.tmdbEnrichment.getTopRatedTv(3),
      // 2. Bollywood / Indian (with_origin_country=IN + minimum vote count & high rating)
      this.tmdbEnrichment.discoverMovies({
        with_origin_country: "IN",
        "vote_count.gte": 100,
        "vote_average.gte": 6.6,
        sort_by: "vote_average.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverMovies({
        with_origin_country: "IN",
        "vote_count.gte": 60,
        "vote_average.gte": 6.5,
        sort_by: "popularity.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverTv({
        with_origin_country: "IN",
        "vote_count.gte": 35,
        "vote_average.gte": 6.6,
        sort_by: "vote_average.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverTv({
        with_origin_country: "IN",
        "vote_count.gte": 25,
        "vote_average.gte": 6.5,
        sort_by: "popularity.desc",
        page: 1,
      }),
      // 3. Korean (with_origin_country=KR + minimum vote count & high rating)
      this.tmdbEnrichment.discoverMovies({
        with_origin_country: "KR",
        "vote_count.gte": 120,
        "vote_average.gte": 6.8,
        sort_by: "vote_average.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverMovies({
        with_origin_country: "KR",
        "vote_count.gte": 80,
        "vote_average.gte": 6.7,
        sort_by: "popularity.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverTv({
        with_origin_country: "KR",
        "vote_count.gte": 50,
        "vote_average.gte": 7.0,
        sort_by: "vote_average.desc",
        page: 1,
      }),
      this.tmdbEnrichment.discoverTv({
        with_origin_country: "KR",
        "vote_count.gte": 35,
        "vote_average.gte": 6.8,
        sort_by: "popularity.desc",
        page: 1,
      }),
      // 5. Trending / Popular
      this.tmdbEnrichment.getTrendingMovies("week"),
      this.tmdbEnrichment.getTrendingTv("week"),
      this.tmdbEnrichment.getPopularMovies(1),
      this.tmdbEnrichment.getPopularTv(1),
    ]);

    const collectUnique = (
      batches: PromiseSettledResult<any[]>[],
      filterFn: (item: any) => boolean,
      tagTrending: boolean = false,
    ): any[] => {
      const out: any[] = [];
      const seen = new Set<number>();
      batches.forEach((res, idx) => {
        if (res.status !== "fulfilled" || !Array.isArray(res.value)) return;
        for (const item of res.value) {
          if (!item?.id || seen.has(item.id)) continue;
          if (!filterFn(item)) continue;
          seen.add(item.id);
          out.push(tagTrending && idx === 0 ? { ...item, _isTrending: true } : item);
        }
      });
      return out;
    };

    const isValidReleaseDate = (item: any, isTv: boolean): boolean => {
      const date = isTv ? (item.first_air_date || item.release_date) : (item.release_date || item.first_air_date);
      if (!date || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
      const t = Date.parse(date);
      return !isNaN(t) && t <= Date.now() + 24 * 60 * 60 * 1000;
    };

    emptyBuckets.topRatedMovies = collectUnique(
      [topM1, topM2, topM3],
      (item) =>
        isValidReleaseDate(item, false) &&
        (Number(item.vote_count) || 0) >= 1000 &&
        this.isEligibleHeroTmdbItem(item, false),
    );
    emptyBuckets.topRatedTv = collectUnique(
      [topT1, topT2, topT3],
      (item) =>
        isValidReleaseDate(item, true) &&
        (Number(item.vote_count) || 0) >= 300 &&
        this.isEligibleHeroTmdbItem(item, true),
    );
    emptyBuckets.indianMovies = collectUnique(
      [inM1, inM2],
      (item) => isValidReleaseDate(item, false) && (Number(item.vote_count) || 0) >= 60,
    );
    emptyBuckets.indianTv = collectUnique(
      [inT1, inT2],
      (item) => isValidReleaseDate(item, true) && (Number(item.vote_count) || 0) >= 25,
    );
    emptyBuckets.koreanMovies = collectUnique(
      [krM1, krM2],
      (item) => isValidReleaseDate(item, false) && (Number(item.vote_count) || 0) >= 80,
    );
    emptyBuckets.koreanTv = collectUnique(
      [krT1, krT2],
      (item) => isValidReleaseDate(item, true) && (Number(item.vote_count) || 0) >= 35,
    );
    emptyBuckets.trendingMovies = collectUnique(
      [trendM, popM1],
      (item) => this.isEligibleHeroTmdbItem(item, false),
      true,
    );
    emptyBuckets.trendingTv = collectUnique(
      [trendT, popT1],
      (item) => this.isEligibleHeroTmdbItem(item, true),
      true,
    );

    return emptyBuckets;
  }

  private getHeroTmdbCategory(item: any): HeroCategory | undefined {
    const language = (item?.original_language || "").toLowerCase();
    if (language === "ja" && Array.isArray(item.genre_ids) && item.genre_ids.includes(16)) return "anime";
    if (language === "ko") return "korean";
    if (language === "hi") return "hindi";
    if (language === "en") {
      return Array.isArray(item.origin_country) && item.origin_country.includes("GB") ? "uk" : "english";
    }
    if (["es", "fr", "de", "it", "da", "sv", "no", "nb", "nn", "fi"].includes(language)) {
      return "international";
    }
    return undefined;
  }

  private isEligibleHeroTmdbItem(
    item: any,
    isTv: boolean,
    category?: HeroCategory
  ): boolean {
    if (!item) return false;

    let language = (item?.original_language || item?.originalLanguage || "").toLowerCase().trim();
    if (!language && item?.origin_country && Array.isArray(item.origin_country) && item.origin_country.length > 0) {
      const countryLangMap: Record<string, string> = {
        US: "en", GB: "en", CA: "en", AU: "en", NZ: "en",
        IN: "hi", KR: "ko", JP: "ja", ES: "es", MX: "es",
        FR: "fr", DE: "de", IT: "it", DK: "da", SE: "sv",
        NO: "no", FI: "fi",
      };
      const country = String(item.origin_country[0]).toUpperCase();
      if (countryLangMap[country]) {
        language = countryLangMap[country];
      }
    }

    const categoryLanguages: Record<HeroCategory, string[]> = {
      english: ["en"],
      hindi: ["hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu"],
      korean: ["ko"],
      uk: ["en"],
      anime: ["ja"],
      international: ["es", "fr", "de", "it", "da", "sv", "no", "nb", "nn", "fi"],
    };
    const allowedLanguages = [
      "en", "hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu",
      "ko", "ja",
      "es", "fr", "de", "it",
      "da", "sv", "no", "nb", "nn", "fi",
    ];

    const countries = Array.isArray(item.origin_country)
      ? item.origin_country.map((c: any) => String(c).toUpperCase())
      : [];
    const isIndianOrKorean =
      countries.includes("IN") ||
      countries.includes("KR") ||
      ["hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu", "ko"].includes(language);

    if (!language || !allowedLanguages.includes(language)) {
      return false;
    }
    if (category && !categoryLanguages[category]?.includes(language)) {
      if (!(category === "hindi" && countries.includes("IN"))) {
        return false;
      }
    }
    if (category === "uk" && countries.length > 0 && !countries.includes("GB")) {
      return false;
    }

    const date = isTv ? (item.first_air_date || item.release_date) : (item.release_date || item.first_air_date);
    if (!date || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const releaseTime = Date.parse(date);
    if (isNaN(releaseTime)) return false;

    const newestAllowed = Date.now() + 24 * 60 * 60 * 1000;
    if (releaseTime > newestAllowed) return false;

    const isFavorite = !!(item.is_favorite || item.favorite);
    const isHistory = !!(item.is_history || item.history || item.watched);
    if (isFavorite || isHistory) {
      return true;
    }

    const voteAverage = Number(item.vote_average ?? item.rating ?? 0);
    const voteCount = Number(item.vote_count ?? item.voteCount ?? 0);
    const popularity = Number(item.popularity ?? 0);

    const fourYearsAgo = new Date();
    fourYearsAgo.setFullYear(fourYearsAgo.getFullYear() - 4);
    if (releaseTime >= fourYearsAgo.getTime()) {
      const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
      if (releaseTime >= ninetyDaysAgo) {
        return (voteAverage >= 6.2 && voteCount >= 20) || (voteCount < 20 && popularity >= 25);
      }
      const minRecentVotes = isTv ? 25 : 45;
      return voteAverage >= 6.4 && voteCount >= minRecentVotes;
    }

    // Older Indian/Korean catalog titles use regional vote thresholds
    if (isIndianOrKorean) {
      const minRegionalVotes = isTv ? 25 : 60;
      return voteAverage >= 6.6 && voteCount >= minRegionalVotes;
    }

    // Older catalog classics require strong acclaim
    const minRating = 7.5;
    const minVotes = isTv ? 300 : 500;
    return voteAverage >= minRating && voteCount >= minVotes;
  }

  isEligibleHeroChannel(channel: Channel, allowFallbackWithoutMetadata: boolean = false): boolean {
    if (this.isChannelHidden(channel)) {
      return false;
    }
    const metadata = this.tmdbEnrichment.getEnrichmentSync(channel);
    if (!metadata) {
      return allowFallbackWithoutMetadata && !!(channel.image && channel.image.startsWith("http"));
    }
    if (this.isBollywood(channel, metadata) && (!metadata.logoPath || metadata.logoPath.trim() === "" || metadata.logoVersion !== 2)) {
      return false;
    }
    const isTv = this.isTvShow(channel);
    const isFav = !!(channel.favorite || (channel.id && this.favoritesService.isFavorite(channel.id)));
    const isWatched = !!(channel.id && this.isWatched(channel));
    return this.isEligibleHeroTmdbItem(
      {
        original_language: metadata.originalLanguage,
        release_date: metadata.releaseDate,
        first_air_date: metadata.releaseDate,
        vote_average: metadata.rating,
        vote_count: metadata.voteCount,
        origin_country: metadata.originCountry,
        is_favorite: isFav,
        is_history: isWatched,
      },
      isTv
    );
  }

  isBollywood(channel?: Channel, enrichment?: TmdbMediaEnrichment | null): boolean {
    if (!channel) return false;
    const meta = enrichment ?? this.tmdbEnrichment.getEnrichmentSync(channel);
    const lang = (meta?.originalLanguage || "").toLowerCase();
    if (lang === "hi" || ["hi", "te", "ta", "ml", "kn", "pa", "bn", "mr", "gu"].includes(lang)) {
      return true;
    }
    if (meta?.originCountry && meta.originCountry.some((c) => String(c).toUpperCase() === "IN")) {
      return true;
    }
    return this.matchesContentPreference(channel, "hindi");
  }

  private async loadTrendingMoviesRow(
    sourceIds: number[],
    moviesPool: Channel[],
    runId?: number
  ): Promise<void> {
    try {
      const trending = await this.tmdbEnrichment.getTrendingMovies("week");
      if (!trending || trending.length === 0) return;

      const matchedChannels = await this.matchCandidatesConcurrently(
        trending,
        6,
        (item) => this.matchTmdbItemToCatalog(item, false, moviesPool, sourceIds),
        24,
        (partial) => {
          this.upsertDiscoveryRow({
            id: "row-trending-movies",
            title: "Top Trending Movies",
            icon: "film",
            items: partial,
          }, runId);
        }
      );

      if (matchedChannels.length >= 4) {
        this.upsertDiscoveryRow({
          id: "row-trending-movies",
          title: "Top Trending Movies",
          icon: "film",
          items: matchedChannels,
        }, runId);
      }
    } catch (err) {
      console.warn("Failed to load trending movies row:", err);
    }
  }

  private async loadTrendingTvRow(
    sourceIds: number[],
    seriesPool: Channel[],
    runId?: number
  ): Promise<void> {
    try {
      const trending = await this.tmdbEnrichment.getTrendingTv("week");
      if (!trending || trending.length === 0) return;

      const matchedChannels = await this.matchCandidatesConcurrently(
        trending,
        6,
        (item) => this.matchTmdbItemToCatalog(item, true, seriesPool, sourceIds),
        24,
        (partial) => {
          this.upsertDiscoveryRow({
            id: "row-trending-series",
            title: "Top Trending TV Shows",
            icon: "tv",
            items: partial,
          }, runId);
        }
      );

      if (matchedChannels.length >= 4) {
        this.upsertDiscoveryRow({
          id: "row-trending-series",
          title: "Top Trending TV Shows",
          icon: "tv",
          items: matchedChannels,
        }, runId);
      }
    } catch (err) {
      console.warn("Failed to load trending series row:", err);
    }
  }

  private async matchTmdbItemToCatalog(
    item: any,
    isTv: boolean,
    inMemoryPool: Channel[],
    sourceIds: number[]
  ): Promise<Channel | null> {
    if (!item) return null;

    // 0. Fast in-memory cache lookup in HomeDiscoveryStateService
    if (item.id) {
      const stateMatch = this.discoveryState.getCachedCatalogMatch(item.id, isTv);
      if (this.isValidCatalogMatch(stateMatch, isTv)) {
        return stateMatch;
      }
    }

    const matchKey = `${isTv ? "tv" : "movie"}_${item.id || cleanMediaTitle(item.name || item.title || "")}`;
    if (this.negativeCatalogMatchKeys.has(matchKey)) {
      return null;
    }

    const inFlight = this.inFlightCatalogMatches.get(matchKey);
    if (inFlight) {
      return await inFlight;
    }

    const expectedMediaType: "movie" | "tv" = isTv ? "tv" : "movie";

    const matchPromise = (async () => {
      // 1. Check hot memory cache by TMDB ID and mediaType
      if (item.id) {
        const cached = this.tmdbCache.getEnrichmentByTmdbIdSync(item.id, expectedMediaType);
        if (cached?.providerItemId && cached.mediaType === expectedMediaType) {
          const poolMatch =
            this.catalogPoolById.get(cached.providerItemId) ||
            inMemoryPool.find((c) => c.id === cached.providerItemId);
          if (this.isValidCatalogMatch(poolMatch, isTv)) {
            this.discoveryState.setCachedCatalogMatch(item.id, isTv, poolMatch);
            return poolMatch;
          }
        }
      }

      const candidateTitles: string[] = [];
      if (isTv) {
        if (item.name) candidateTitles.push(item.name);
        if (item.original_name && item.original_name !== item.name) {
          candidateTitles.push(item.original_name);
        }
      } else {
        if (item.title) candidateTitles.push(item.title);
        if (item.original_title && item.original_title !== item.title) {
          candidateTitles.push(item.original_title);
        }
      }

      if (candidateTitles.length === 0) {
        this.negativeCatalogMatchKeys.add(matchKey);
        return null;
      }

      const dateStr = item.release_date || item.first_air_date;
      const targetYear =
        dateStr && dateStr.length >= 4
          ? parseInt(dateStr.substring(0, 4), 10)
          : undefined;

      const seenCleanTitles = new Set<string>();

      for (const rawTitle of candidateTitles) {
        const clean = cleanMediaTitle(rawTitle);
        if (!clean || seenCleanTitles.has(clean.toLowerCase())) continue;
        seenCleanTitles.add(clean.toLowerCase());

        const norm = this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(clean)
        );

        // 2. Try matching from in-memory pool first
        const poolMatch = this.findBestCatalogMatch(
          norm,
          clean,
          targetYear,
          inMemoryPool,
          isTv
        );
        if (poolMatch) {
          this.tmdbEnrichment.seedEnrichmentFromTmdbItem(poolMatch, item);
          if (item.id) {
            this.discoveryState.setCachedCatalogMatch(item.id, isTv, poolMatch);
          }
          return poolMatch;
        }

        // Try matching from indexed in-memory catalog pool
        const indexedCandidates = [
          ...(this.catalogPoolByNormTitle.get(norm) || []),
          ...(this.catalogPoolByExactClean.get(clean.toLowerCase()) || []),
        ];
        if (indexedCandidates.length > 0) {
          const indexedMatch = this.findBestCatalogMatch(
            norm,
            clean,
            targetYear,
            indexedCandidates,
            isTv
          );
          if (indexedMatch) {
            this.tmdbEnrichment.seedEnrichmentFromTmdbItem(indexedMatch, item);
            if (item.id) {
              this.discoveryState.setCachedCatalogMatch(item.id, isTv, indexedMatch);
            }
            return indexedMatch;
          }
        }

        // 3. Query SQLite via fetchSafeWithLimiter (concurrency controlled to max 2)
        try {
          const searchResults = await this.fetchSafeWithLimiter({
            source_ids: sourceIds,
            view_type: ViewMode.All,
            media_types: isTv ? [MediaType.serie] : [MediaType.movie],
            query: clean,
            page: 1,
            sort: SortType.alphabeticalAscending,
            use_keywords: false,
          });

          if (searchResults && searchResults.length > 0) {
            this.indexChannelsInPool(searchResults);
            const dbMatch = this.findBestCatalogMatch(
              norm,
              clean,
              targetYear,
              searchResults,
              isTv
            );
            if (dbMatch) {
              this.tmdbEnrichment.seedEnrichmentFromTmdbItem(dbMatch, item);
              if (item.id) {
                this.discoveryState.setCachedCatalogMatch(item.id, isTv, dbMatch);
              }
              return dbMatch;
            }
          }
        } catch {
          // ignore
        }
      }

      this.negativeCatalogMatchKeys.add(matchKey);
      return null;
    })();

    this.inFlightCatalogMatches.set(matchKey, matchPromise);
    try {
      return await matchPromise;
    } finally {
      this.inFlightCatalogMatches.delete(matchKey);
    }
  }

  private async matchTrendingItemToCatalog(
    item: any,
    isTv: boolean,
    inMemoryPool: Channel[],
    sourceIds: number[]
  ): Promise<Channel | null> {
    return this.matchTmdbItemToCatalog(item, isTv, inMemoryPool, sourceIds);
  }

  private findBestCatalogMatch(
    targetNorm: string,
    targetClean: string,
    targetYear: number | undefined,
    candidates: Channel[],
    isTv: boolean
  ): Channel | null {
    let bestCandidate: Channel | null = null;
    let bestScore = 0;

    for (const cand of candidates) {
      if (!this.isValidCatalogMatch(cand, isTv)) continue;

      const candClean = cleanMediaTitle(cand.name);
      const candNorm = this.versionMatching.normalizeNumberTokens(
        normalizeForComparison(candClean)
      );

      let titleScore = 0;
      if (
        candNorm === targetNorm ||
        candClean.toLowerCase() === targetClean.toLowerCase()
      ) {
        titleScore = 1.0;
      } else {
        const dice = calculateDiceSimilarity(candNorm, targetNorm);
        const token = calculateTokenSimilarity(candNorm, targetNorm);
        const sim = Math.max(dice, token);
        if (sim >= 0.85) {
          titleScore = sim;
        }
      }

      if (titleScore < 0.85) continue;

      const candYearStr = extractYear(cand.name);
      if (targetYear && candYearStr) {
        const candYear = parseInt(candYearStr, 10);
        if (!isNaN(candYear) && Math.abs(candYear - targetYear) > 1) {
          continue;
        }
      }

      if (titleScore > bestScore) {
        bestScore = titleScore;
        bestCandidate = cand;
        if (bestScore === 1.0) break;
      }
    }

    return bestCandidate;
  }

  private async loadCuratedMixedGenreRows(
    sourceIds: number[],
    categoriesRes: Channel[],
    moviesPool: Channel[],
    seriesPool: Channel[]
  ): Promise<void> {
    const genreRows: DiscoveryRow[] = [];
    const basePool = [...moviesPool, ...seriesPool];

    for (let idx = 0; idx < MIXED_GENRES.length; idx++) {
      if (genreRows.length >= 8) break; // Maximum 5-8 genre rows
      const def = MIXED_GENRES[idx];

      // 1. Find provider categories matching this mixed genre
      const matchedCategoryIds = categoriesRes
        .filter((cat) => {
          if (!cat.id || !cat.name) return false;
          const lower = cat.name.toLowerCase();
          if (lower.includes("xxx") || lower.includes("adult")) return false;
          const cleaned = cleanCategoryTitle(cat.name) || "";
          return def.patterns.some((p) => p.test(cat.name!) || p.test(cleaned));
        })
        .map((cat) => cat.id!)
        .slice(0, 3);

      // 2. Query items from those categories
      let fetchedFromCats: Channel[] = [];
      if (matchedCategoryIds.length > 0) {
        const catPromises = matchedCategoryIds.map((gid) =>
          this.fetchSafe({
            source_ids: sourceIds,
            view_type: ViewMode.All,
            group_id: gid,
            media_types: [MediaType.movie, MediaType.serie],
            page: 1,
            sort: SortType.provider,
            use_keywords: false,
          })
        );
        const resList = await Promise.allSettled(catPromises);
        for (const res of resList) {
          if (res.status === "fulfilled" && res.value) {
            fetchedFromCats.push(...res.value);
          }
        }
      }

      // 3. Also check basePool items for category ID or cached TMDB genres
      const matchedFromPool: Channel[] = [];
      for (const item of basePool) {
        if (item.group_id && matchedCategoryIds.includes(item.group_id)) {
          matchedFromPool.push(item);
          continue;
        }
        const cached = this.tmdbEnrichment.getEnrichmentSync(item);
        if (cached?.genres && cached.genres.length > 0) {
          const hasTmdbMatch = cached.genres.some((g) =>
            def.tmdbGenres.some((tg) => g.toLowerCase().includes(tg))
          );
          if (hasTmdbMatch) {
            matchedFromPool.push(item);
          }
        }
      }

      // 4. Combine and deduplicate provider versions
      const allCandidates = [...fetchedFromCats, ...matchedFromPool];
      const uniqueItems: Channel[] = [];
      const seenTitles = new Set<string>();

      for (const cand of allCandidates) {
        const clean = cleanMediaTitle(cand.name);
        const norm = this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(clean)
        );
        if (!seenTitles.has(norm)) {
          seenTitles.add(norm);
          uniqueItems.push(cand);
        }
        if (uniqueItems.length >= 24) break;
      }

      // 5. "Only show a row with at least 8 useful titles. Skip sparse/empty genres."
      if (uniqueItems.length >= 8) {
        genreRows.push({
          id: `row-genre-${idx}`,
          title: def.title,
          icon: def.icon,
          items: uniqueItems,
        });
      }
    }

    if (genreRows.length > 0) {
      this.discoveryState.setGenreRows(genreRows);
      this.masterDiscoveryRows = this.masterDiscoveryRows.filter(
        (r) => !r.id.startsWith("row-genre-")
      );
      this.masterDiscoveryRows.push(...genreRows);
      this.masterDiscoveryRows.sort(
        (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
      );
      if (!this.isDestroyed) {
        this.applyContentPreferences();
        this.cdr.markForCheck();
      }
      if (this.currentHero?.imageUrl) {
        this.markHeroReadyAfterDecode(this.currentHero.imageUrl);
      }
    }
  }

  private upsertDiscoveryRow(newRow: DiscoveryRow, runId?: number): void {
    if (runId !== undefined && runId !== this.discoveryState.getCurrentRunId()) {
      return;
    }
    this.tmdbRecommendationsUnavailable = false;
    this.discoveryState.upsertTmdbRow(newRow);
    const existingIdx = this.masterDiscoveryRows.findIndex(
      (r) => r.id === newRow.id
    );
    if (existingIdx !== -1) {
      this.masterDiscoveryRows[existingIdx] = newRow;
    } else {
      this.masterDiscoveryRows.push(newRow);
    }
    this.masterDiscoveryRows.sort(
      (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
    );
    if (!this.isDestroyed) {
      this.applyContentPreferences();
      this.cdr.markForCheck();
    }
    if (
      newRow.id !== "row-continue-watching" &&
      newRow.id !== "row-favorites" &&
      newRow.items?.length > 0
    ) {
      this.splashScreen.markRowsReady();
    }
  }

  private syncFromSnapshot(snapshot: HomeDiscoverySnapshot): void {
    if (this.isDestroyed || !snapshot) return;

    const cachedCwEntries = this.discoveryState.getContinueWatchingEntries();
    if (cachedCwEntries && cachedCwEntries.length > 0 && this.cwProgressByChannelId.size === 0) {
      this.seedContinueWatchingState(cachedCwEntries, true);
    }

    this.allRecommended = (snapshot.allRecommended || []).filter(
      (c) => !this.isChannelHidden(c)
    );
    this.allLoadedMovies =
      snapshot.allLoadedMovies.length > 0
        ? snapshot.allLoadedMovies.filter((c) => !this.isChannelHidden(c))
        : this.allLoadedMovies;
    this.allLoadedSeries =
      snapshot.allLoadedSeries.length > 0
        ? snapshot.allLoadedSeries.filter((c) => !this.isChannelHidden(c))
        : this.allLoadedSeries;
    if (this.allLoadedSeries.length > 0 && this.seriesNameMap.size === 0) {
      for (const s of this.allLoadedSeries) {
        const sId = s.url || (s.id ? String(s.id) : undefined);
        if (sId && s.name) {
          this.seriesNameMap.set(`${s.source_id}_${sId}`, s.name);
          this.seriesNameMap.set(`${sId}`, s.name);
          if (s.id) {
            this.seriesNameMap.set(`${s.source_id}_${s.id}`, s.name);
            this.seriesNameMap.set(`${s.id}`, s.name);
          }
        }
        if (sId) {
          this.seriesLookupMap.set(`${s.source_id}_${sId}`, s);
          this.seriesLookupMap.set(`${sId}`, s);
        }
        if (s.id) {
          this.seriesLookupMap.set(`${s.source_id}_${s.id}`, s);
          this.seriesLookupMap.set(`${s.id}`, s);
        }
      }
      if (this.seriesNameMap.size > 0) {
        this.cwTitleCache.clear();
        this.invalidateRowCardViews();
      }
    }
    const activeHeroId = this.discoveryState.getActiveHero();
    const eligible = snapshot.masterHeroItems.filter(
      (hero) =>
        !this.isChannelHidden(hero.channel) &&
        this.isEligibleHeroChannel(hero.channel)
    );
    if (!activeHeroId) {
      this.masterHeroItems = this.shufflePool(eligible);
    } else {
      this.masterHeroItems = [...eligible];
    }
    const prevHeroCount = this.heroItems.length;
    this.heroItems = [...this.masterHeroItems];
    if (activeHeroId) {
      const activeIdx = this.heroItems.findIndex((h) => h.channel?.id === activeHeroId);
      this.currentHeroIndex = activeIdx !== -1 ? activeIdx : 0;
      this.restoreActiveHeroCountdown(activeHeroId);
    } else {
      this.currentHeroIndex = 0;
    }

    const mergedRows: DiscoveryRow[] = [];
    for (const row of snapshot.localRows || []) {
      const visibleItems = (row.items || []).filter((item) => !this.isChannelHidden(item));
      if (visibleItems.length > 0) {
        mergedRows.push({
          ...row,
          items: visibleItems,
          badge: `${visibleItems.length}`,
        });
      }
    }

    for (const tmdbRow of snapshot.tmdbRows) {
      if (tmdbRow.id !== "row-continue-watching" && tmdbRow.id !== "row-favorites") {
        const visibleItems = (tmdbRow.items || []).filter((item) => !this.isChannelHidden(item));
        if (visibleItems.length > 0) {
          mergedRows.push({ ...tmdbRow, items: visibleItems });
        }
      }
    }

    this.masterDiscoveryRows = mergedRows.sort(
      (a, b) => this.getRowPriority(a.id) - this.getRowPriority(b.id)
    );
    this.applyContentPreferences();
    if (prevHeroCount <= 1 && this.heroItems.length > 1) {
      this.updateHeroTimer();
    }
    if (!activeHeroId) {
      this.recordHeroShown(this.currentHero?.channel?.id);
      this.discoveryState.setActiveHero(this.currentHero?.channel?.id);
    }
    this.preloadVisibleHeroImages();
    this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
    this.cdr.markForCheck();
  }

  private getDiscoveryRotationCount(key: string): number {
    try {
      const storageKey = `lighthouse_rotation_${key}`;
      const current = parseInt(localStorage.getItem(storageKey) || "0", 10);
      const next = (isNaN(current) ? 0 : current + 1) % 1000;
      localStorage.setItem(storageKey, String(next));
      return next;
    } catch {
      return Math.floor(Math.random() * 10);
    }
  }

  private async loadKoreanContentRows(
    sourceIds: number[],
    seriesPool?: Channel[],
    runId?: number
  ): Promise<void> {
    await this.loadKoreanSeriesRow(sourceIds, seriesPool, runId);
  }

  private async loadKoreanSeriesRow(
    sourceIds: number[],
    seriesPool?: Channel[],
    runId?: number
  ): Promise<void> {
    try {
      const activeSeriesPool = seriesPool || this.allLoadedSeries;
      const koreanPatterns = [
        /\b(korean|k-drama|kdrama|korea|asia\s*series|asian\s*series|doramas?)\b/i,
      ];

      if (!this.tmdbConfig.isEnabled()) return;

      const rotation = this.getDiscoveryRotationCount("korean");
      const pageA = (rotation % 3) + 1; // 1, 2, or 3
      const pageB = pageA === 3 ? 1 : pageA + 1;

      // Discover Korean series from TMDB concurrently with category lookups
      const [tmdbPages, categoryIds] = await Promise.all([
        Promise.allSettled([
          this.tmdbEnrichment.getKoreanTv(pageA, "popularity.desc"),
          this.tmdbEnrichment.getKoreanTv(pageB, "vote_average.desc", {
            "vote_count.gte": 50,
          }),
        ]),
        this.findCategoryIdsMatching(
          sourceIds,
          [MediaType.serie],
          koreanPatterns,
          ["korean", "k-drama", "asia series"]
        ),
      ]);

      let folderPool: Channel[] = [];
      if (categoryIds.length > 0) {
        folderPool = await this.fetchChannelsForCategories(
          sourceIds,
          categoryIds.slice(0, 3),
          MediaType.serie
        );
      }

      const combinedPool = [...activeSeriesPool, ...folderPool];
      const tmdbItems: any[] = [];
      for (const res of tmdbPages) {
        if (res.status === "fulfilled" && Array.isArray(res.value)) {
          tmdbItems.push(...res.value);
        }
      }

      const eligible = await this.matchCandidatesConcurrently(
        tmdbItems,
        6,
        (item) => this.matchTmdbItemToCatalog(item, true, combinedPool, sourceIds),
        36,
        (partial) => {
          if (partial.length >= 8) {
            const shuffled = this.shuffleRowSelection(
              partial,
              "lighthouse_shuffled_korean_series",
              24
            );
            this.upsertDiscoveryRow({
              id: "row-korean-series",
              title: "Korean Series",
              icon: "tv",
              items: shuffled,
            }, runId);
          }
        },
        (matched, item) => {
          const norm = this.versionMatching.normalizeNumberTokens(
            normalizeForComparison(cleanMediaTitle(matched.name))
          );
          if (this.animeRowNorms.has(norm)) return false;
          this.koreanRowNorms.add(norm);
          this.tmdbEnrichment.seedEnrichmentFromTrending(matched, item);
          return true;
        }
      );

      if (eligible.length >= 8) {
        const shuffled = this.shuffleRowSelection(
          eligible,
          "lighthouse_shuffled_korean_series",
          24
        );
        this.upsertDiscoveryRow({
          id: "row-korean-series",
          title: "Korean Series",
          icon: "tv",
          items: shuffled,
        }, runId);

        // Enqueue visible items for background TMDB enrichment
        for (const item of shuffled.slice(0, 10)) {
          this.tmdbEnrichment.enqueue(item, "normal");
        }
      }
    } catch (err) {
      console.warn("Failed to load Korean Series row:", err);
    }
  }

  private async loadAnimeContentRows(
    sourceIds: number[],
    categoriesRes: Channel[],
    moviesPool: Channel[],
    seriesPool: Channel[],
    runId?: number
  ): Promise<void> {
    await this.loadAnimeAnimationRow(sourceIds, categoriesRes, moviesPool, seriesPool, runId);
  }

  private async loadAnimeAnimationRow(
    sourceIds: number[],
    categoriesRes: Channel[],
    moviesPool: Channel[],
    seriesPool: Channel[],
    runId?: number
  ): Promise<void> {
    try {
      const activeMoviesPool = moviesPool || this.allLoadedMovies;
      const activeSeriesPool = seriesPool || this.allLoadedSeries;
      const animePatterns = [/\b(anime|animation|animated)\b/i];

      if (!this.tmdbConfig.isEnabled()) return;

      const rotation = this.getDiscoveryRotationCount("anime");
      const pageOffset = (rotation % 3) + 1; // 1, 2, or 3
      const altSort =
        rotation % 2 === 1 ? "vote_average.desc" : "popularity.desc";
      const voteParams =
        altSort === "vote_average.desc" ? { "vote_count.gte": 50 } : {};

      // Discover diverse pool: Anime TV, Anime Movies, Global Animation TV, Global Animation Movies concurrently with categories
      const [tmdbQueries, categoryIds] = await Promise.all([
        Promise.allSettled([
          this.tmdbEnrichment.getAnimeTv(pageOffset, altSort, voteParams),
          this.tmdbEnrichment.getAnimeMovies(pageOffset, altSort, voteParams),
          this.tmdbEnrichment.getAnimationTv(1, "popularity.desc"),
          this.tmdbEnrichment.getAnimationMovies(1, "popularity.desc"),
        ]),
        this.findCategoryIdsMatching(
          sourceIds,
          [MediaType.movie, MediaType.serie],
          animePatterns,
          ["anime", "animation"]
        ),
      ]);

      let folderPool: Channel[] = [];
      if (categoryIds.length > 0) {
        folderPool = await this.fetchChannelsForCategories(
          sourceIds,
          categoryIds.slice(0, 3),
          MediaType.movie
        );
      }

      const combinedMoviePool = [
        ...activeMoviesPool,
        ...folderPool.filter((c) => !this.isTvShow(c)),
      ];
      const combinedSeriesPool = [
        ...activeSeriesPool,
        ...folderPool.filter((c) => this.isTvShow(c)),
      ];

      const tmdbCandidates: { item: any; isTv: boolean }[] = [];
      for (let i = 0; i < tmdbQueries.length; i++) {
        const res = tmdbQueries[i];
        if (res.status === "fulfilled" && Array.isArray(res.value)) {
          const isTv = i === 0 || i === 2;
          for (const item of res.value) {
            tmdbCandidates.push({ item, isTv });
          }
        }
      }

      const eligible = await this.matchCandidatesConcurrently(
        tmdbCandidates,
        6,
        (cand) => {
          const targetPool = cand.isTv
            ? combinedSeriesPool
            : combinedMoviePool;
          return this.matchTmdbItemToCatalog(
            cand.item,
            cand.isTv,
            targetPool,
            sourceIds
          );
        },
        36,
        (partial) => {
          if (partial.length >= 8) {
            const shuffled = this.shuffleRowSelection(
              partial,
              "lighthouse_shuffled_anime_animation",
              24
            );
            this.upsertDiscoveryRow({
              id: "row-anime-animation",
              title: "Anime and Animation",
              icon: "bookmark",
              items: shuffled,
            }, runId);
          }
        },
        (matched, cand) => {
          const norm = this.versionMatching.normalizeNumberTokens(
            normalizeForComparison(cleanMediaTitle(matched.name))
          );
          if (this.koreanRowNorms.has(norm)) return false;
          this.animeRowNorms.add(norm);
          this.tmdbEnrichment.seedEnrichmentFromTrending(
            matched,
            cand.item
          );
          return true;
        }
      );

      if (eligible.length >= 8) {
        const shuffled = this.shuffleRowSelection(
          eligible,
          "lighthouse_shuffled_anime_animation",
          24
        );
        this.upsertDiscoveryRow({
          id: "row-anime-animation",
          title: "Anime and Animation",
          icon: "bookmark",
          items: shuffled,
        }, runId);

        // Enqueue visible items for background TMDB enrichment
        for (const item of shuffled.slice(0, 10)) {
          this.tmdbEnrichment.enqueue(item, "normal");
        }
      }
    } catch (err) {
      console.warn("Failed to load Anime and Animation row:", err);
    }
  }

  private async findCategoryIdsMatching(
    sourceIds: number[],
    mediaTypes: MediaType[],
    patterns: RegExp[],
    queryKeywords: string[] = []
  ): Promise<number[]> {
    const matchedCategoryIds: number[] = [];

    // 1. Check in-memory groupsMap
    for (const [id, name] of this.groupsMap.entries()) {
      const cleaned = cleanCategoryTitle(name) || "";
      if (patterns.some((p) => p.test(name) || p.test(cleaned))) {
        if (!matchedCategoryIds.includes(id)) {
          matchedCategoryIds.push(id);
        }
      }
    }

    // 2. Search database for categories if fewer than 3 found and queryKeywords provided
    if (matchedCategoryIds.length < 3 && queryKeywords.length > 0) {
      for (const kw of queryKeywords) {
        for (const mt of mediaTypes) {
          try {
            const categories = await this.fetchSafe({
              source_ids: sourceIds,
              view_type: ViewMode.Categories,
              media_types: [mt],
              query: kw,
              page: 1,
              sort: SortType.alphabeticalAscending,
              use_keywords: false,
            });

            if (categories && categories.length > 0) {
              for (const cat of categories) {
                if (cat.id && cat.name) {
                  const cleaned = cleanCategoryTitle(cat.name) || "";
                  if (
                    patterns.some((p) => p.test(cat.name!) || p.test(cleaned))
                  ) {
                    if (!matchedCategoryIds.includes(cat.id)) {
                      matchedCategoryIds.push(cat.id);
                      this.groupsMap.set(cat.id, cat.name);
                    }
                  }
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }

    return matchedCategoryIds;
  }

  private async findKoreanCategoryIds(
    sourceIds: number[],
    mediaType: MediaType,
    targetFolderNames: string[]
  ): Promise<number[]> {
    return this.findCategoryIdsMatching(
      sourceIds,
      [mediaType],
      [
        /\b(korean|k-drama|kdrama|korea|asia\s*series|asian\s*series|doramas?)\b/i,
      ],
      targetFolderNames
    );
  }

  private async fetchChannelsForCategories(
    sourceIds: number[],
    categoryIds: number[],
    mediaType: MediaType
  ): Promise<Channel[]> {
    const results = await Promise.all(
      categoryIds.slice(0, 3).map((catId) =>
        this.fetchSafe({
          source_ids: sourceIds,
          view_type: ViewMode.All,
          group_id: catId,
          media_types: [mediaType],
          page: 1,
          sort: SortType.provider,
          use_keywords: false,
        })
      )
    );
    return results.flat();
  }

  private matchItemToFolderPool(
    item: any,
    isTv: boolean,
    folderPool: Channel[]
  ): Channel | null {
    const candidateTitles: string[] = [];
    if (isTv) {
      if (item.name) candidateTitles.push(item.name);
      if (item.original_name && item.original_name !== item.name) {
        candidateTitles.push(item.original_name);
      }
    } else {
      if (item.title) candidateTitles.push(item.title);
      if (item.original_title && item.original_title !== item.title) {
        candidateTitles.push(item.original_title);
      }
    }

    if (candidateTitles.length === 0) return null;

    const dateStr = item.release_date || item.first_air_date;
    const targetYear =
      dateStr && dateStr.length >= 4
        ? parseInt(dateStr.substring(0, 4), 10)
        : undefined;

    for (const rawTitle of candidateTitles) {
      const clean = cleanMediaTitle(rawTitle);
      const norm = this.versionMatching.normalizeNumberTokens(
        normalizeForComparison(clean)
      );

      const poolMatch = this.findBestCatalogMatch(
        norm,
        clean,
        targetYear,
        folderPool,
        isTv
      );
      if (poolMatch) {
        return poolMatch;
      }
    }

    return null;
  }

  private isTmdbKorean(enrichment?: TmdbMediaEnrichment): boolean {
    if (!enrichment) return false;
    if (enrichment.originalLanguage?.toLowerCase() === "ko") return true;
    if (
      enrichment.originCountry &&
      enrichment.originCountry.some((c) => c.toUpperCase() === "KR")
    ) {
      return true;
    }
    return false;
  }

  private hasKoreanNameTag(name: string): boolean {
    if (!name) return false;
    return (
      /\b(?:korean|k-drama|kdrama|korea)\b/i.test(name) ||
      /(?:\[|\(|\b)(?:kr|kor)(?:\]|\)|\b)/i.test(name)
    );
  }

  private isTmdbAnimeOrAnimation(enrichment?: TmdbMediaEnrichment): boolean {
    if (!enrichment) return false;
    if (
      enrichment.genres &&
      enrichment.genres.some((g) => /animation/i.test(g))
    ) {
      return true;
    }
    if (
      enrichment.originalLanguage?.toLowerCase() === "ja" &&
      enrichment.genres &&
      enrichment.genres.some((g) => /animation|anime/i.test(g))
    ) {
      return true;
    }
    return false;
  }

  private hasAnimeNameTag(name: string): boolean {
    if (!name) return false;
    return /\b(anime|animation|animated)\b/i.test(name);
  }

  private shuffleRowSelection(
    items: Channel[],
    storageKey: string,
    limit: number = 24
  ): Channel[] {
    if (!items || items.length === 0) return [];
    if (items.length <= 1) return [...items];

    let prevIds: number[] = [];
    try {
      const stored =
        sessionStorage.getItem(storageKey) || localStorage.getItem(storageKey);
      if (stored) {
        prevIds = JSON.parse(stored);
      }
    } catch {
      // ignore
    }

    const prevSet = new Set(prevIds);
    const freshItems: Channel[] = [];
    const repeatedItems: Channel[] = [];

    for (const item of items) {
      if (item.id && prevSet.has(item.id)) {
        repeatedItems.push(item);
      } else {
        freshItems.push(item);
      }
    }

    this.fisherYatesShuffle(freshItems);
    this.fisherYatesShuffle(repeatedItems);

    const combined = [...freshItems, ...repeatedItems];
    const selection = combined.slice(0, limit);

    if (freshItems.length === 0) {
      this.fisherYatesShuffle(selection);
    }

    try {
      const currentIds = selection
        .map((ch) => ch.id)
        .filter((id): id is number => id != null);
      sessionStorage.setItem(storageKey, JSON.stringify(currentIds));
      localStorage.setItem(storageKey, JSON.stringify(currentIds));
    } catch {
      // ignore
    }

    return selection;
  }

  private fisherYatesShuffle<T>(arr: T[]): void {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  async deduplicateContinueWatching(
    historyInput: (ContinueWatchingEntry | Channel)[]
  ): Promise<Channel[]> {
    const resolutionEpoch = ++this.cwResolutionEpoch;
    this.groupedHistoryIds.clear();
    this.nextEpisodeCardIds.clear();
    if (!historyInput || historyInput.length === 0) {
      this.cwProgressByChannelId.clear();
      this.cwNextEpisodeByChannelId.clear();
      this.cwTmdbIdByChannelId.clear();
      this.cwProgressPctCache.clear();
      return [];
    }

    const cwEntries: ContinueWatchingEntry[] = [];
    const history: Channel[] = [];
    for (const item of historyInput) {
      if (!item) continue;
      if ("channel" in item && item.channel) {
        cwEntries.push(item);
        history.push(item.channel);
      } else {
        history.push(item as Channel);
      }
    }
    if (cwEntries.length > 0) {
      this.seedContinueWatchingState(cwEntries, true);
    }

    let didFinishDedup = false;
    const pendingNextEpRepIds = new Set<number>();
    const droppedRepIds = new Set<number>();

    interface GroupCandidate {
      representative: Channel;
      isTv: boolean;
      clean: string;
      norm: string;
      year?: string;
      lastWatched: number;
      allHistoryIds: number[];
    }

    const groups: GroupCandidate[] = [];

    for (const h of history) {
      if (!h || !h.id) continue;

      const isTv = this.isTvShow(h);
      const clean = this.getCleanTitleForChannel(h);
      const norm = this.versionMatching.normalizeNumberTokens(
        normalizeForComparison(clean)
      );
      const year = extractYear(h.name);
      const itemLastWatched = this.cwProgressByChannelId.get(h.id)?.last_watched ?? 0;

      // Check if this item matches an existing group of the same media type
      const match = groups.find((g) => {
        if (g.isTv !== isTv) return false;

        // Same-source series_id match avoids colliding distinct providers sharing an integer ID
        if (
          isTv &&
          g.representative.series_id != null &&
          h.series_id != null &&
          (g.representative.source_id == null ||
            h.source_id == null ||
            g.representative.source_id === h.source_id) &&
          g.representative.series_id === h.series_id
        ) {
          return true;
        }

        // Compare normalized titles
        const sameNorm = g.norm === norm;
        const sameClean = g.clean.toLowerCase() === clean.toLowerCase();

        let isTitleMatch = sameNorm || sameClean;
        if (!isTitleMatch) {
          const dice = calculateDiceSimilarity(g.norm, norm);
          const token = calculateTokenSimilarity(g.norm, norm);
          if (Math.max(dice, token) >= 0.88) {
            isTitleMatch = true;
          }
        }

        if (!isTitleMatch) return false;

        // Verify years if both present (for movies only)
        if (!isTv && g.year && year) {
          const y1 = parseInt(g.year, 10);
          const y2 = parseInt(year, 10);
          if (!isNaN(y1) && !isNaN(y2) && Math.abs(y1 - y2) > 1) {
            return false;
          }
        }

        return true;
      });

      if (match) {
        // Group already exists. The history is ordered by last_watched DESC,
        // so the representative item remains the most recently watched version!
        if (!match.allHistoryIds.includes(h.id)) {
          match.allHistoryIds.push(h.id);
        }
        if (itemLastWatched > match.lastWatched) {
          match.lastWatched = itemLastWatched;
        }
        if (!match.year && year) {
          match.year = year;
        }
      } else {
        // New group
        const newGroup: GroupCandidate = {
          representative: h,
          isTv,
          clean,
          norm,
          year,
          lastWatched: itemLastWatched,
          allHistoryIds: [h.id],
        };
        groups.push(newGroup);
      }
    }

    // Inspect TV groups: if the representative episode was genuinely completed,
    // advance Continue Watching to the next available episode.
    for (const g of groups) {
      if (g.isTv && g.representative?.id) {
        const rep = g.representative;
        const isCompleted = this.isCwEpisodeCompleted(rep);

        if (isCompleted && rep.id != null) {
          const seriesKey = this.embeddedPlayer.getSeriesKey(rep);
          let nextEp: Channel | null | undefined = this.cwNextEpisodeByChannelId.get(rep.id);
          let lookupAnchor = rep;

          if (nextEp && nextEp.id != null && this.isCwEpisodeCompleted(nextEp)) {
            lookupAnchor = nextEp;
            nextEp = undefined;
          }

          if (nextEp === undefined) {
            const legacyNext = this.embeddedPlayer.getPersistedNextEpisode(seriesKey, rep.id);
            if (legacyNext !== undefined) {
              if (legacyNext && legacyNext.id != null && this.isCwEpisodeCompleted(legacyNext)) {
                lookupAnchor = legacyNext;
              } else {
                nextEp = legacyNext;
              }
            }
          }

          if (nextEp === undefined) {
            pendingNextEpRepIds.add(rep.id);
            // Asynchronously resolve next episode in the background without blocking initial Home render
            void this.embeddedPlayer.findNextEpisode(lookupAnchor).then((resolvedEp) => {
              if (this.isDestroyed || resolutionEpoch !== this.cwResolutionEpoch) return;
              if (seriesKey) {
                this.embeddedPlayer.setPersistedNextEpisode(seriesKey, rep.id!, resolvedEp);
              }
              this.syncNextEpisodeToWatchHistory(rep, resolvedEp);
              const validNext =
                resolvedEp && resolvedEp.id != null && !this.isCwEpisodeCompleted(resolvedEp)
                  ? resolvedEp
                  : null;

              if (!didFinishDedup) {
                pendingNextEpRepIds.delete(rep.id!);
                if (validNext) {
                  g.representative = validNext;
                  const progress = this.getWatchProgress(validNext);
                  if (progress === 0) {
                    this.nextEpisodeCardIds.add(validNext.id!);
                  }
                } else {
                  droppedRepIds.add(rep.id!);
                }
                return;
              }

              this.updateContinueWatchingNextEpisode(rep.id!, g.allHistoryIds, validNext);
            }).catch(() => {
              if (this.isDestroyed || resolutionEpoch !== this.cwResolutionEpoch) return;
              if (!didFinishDedup) {
                pendingNextEpRepIds.delete(rep.id!);
                droppedRepIds.add(rep.id!);
                return;
              }
              this.updateContinueWatchingNextEpisode(rep.id!, g.allHistoryIds, null);
            });
          } else if (nextEp && nextEp.id != null) {
            const isNextCompleted = this.isCwEpisodeCompleted(nextEp);
            if (!isNextCompleted) {
              g.representative = nextEp;
              const progress = this.getWatchProgress(nextEp);
              if (progress === 0) {
                this.nextEpisodeCardIds.add(nextEp.id);
              }
            }
          }
          // If nextEp is null, series has finished: keep current completed episode, do not point to nonexistent episode.
        }
      }
    }

    // Resolve missing season numbers in the background without blocking Continue Watching render
    for (const g of groups) {
      if (g.isTv && g.representative?.id) {
        const item = g.representative;
        if (
          item.season_id != null &&
          !this.seasonNumCache.has(item.season_id) &&
          item.series_id != null &&
          item.source_id != null
        ) {
          void this.invokeIpc("search", {
            filters: {
              source_ids: [item.source_id],
              series_id: item.series_id,
              media_types: [MediaType.serie],
              view_type: ViewMode.All,
              use_keywords: false,
              page: 1,
              sort: SortType.alphabeticalAscending,
            },
          }).then((seasonsRes: any) => {
            if (this.isDestroyed || resolutionEpoch !== this.cwResolutionEpoch) return;
            const seasons = seasonsRes as Channel[];
            if (seasons && Array.isArray(seasons)) {
              for (let i = 0; i < seasons.length; i++) {
                const s = seasons[i];
                if (s?.id != null) {
                  const match = s.name?.match(/(\d+)/);
                  const sNum = match ? parseInt(match[1], 10) : i + 1;
                  this.seasonNumCache.set(s.id, sNum);
                }
              }
              this.cwTitleCache.clear();
              const itemKey = item.id != null ? item.id : (item.url || item.name);
              if (itemKey != null && this.seasonNumCache.has(item.season_id!)) {
                this.cwArtworkCache.delete(itemKey);
                this.episodeStillMap.delete(itemKey);
                this.failedStillFetches.delete(itemKey);
                if (item.id != null) {
                  this.cwArtworkCache.delete(item.id);
                  this.episodeStillMap.delete(item.id);
                  this.failedStillFetches.delete(item.id);
                }
                void this.resolveEpisodeStill(item);
              }
              this.invalidateRowCardViews();
              this.cdr.markForCheck();
            }
          }).catch(() => {});
        }
      }
    }

    // Only show titles with persisted progress. Completed TV episodes can still
    // contribute their next episode card, but completed series and untouched
    // history entries are excluded.
    const activeGroups: GroupCandidate[] = [];
    for (const g of groups) {
      if (g.isTv) {
        const isNextEpisode = g.representative.id != null && this.nextEpisodeCardIds.has(g.representative.id);
        const isPendingNextEpisode =
          g.representative.id != null &&
          pendingNextEpRepIds.has(g.representative.id) &&
          !droppedRepIds.has(g.representative.id);
        if (
          isNextEpisode ||
          isPendingNextEpisode ||
          (this.hasMeaningfulWatchProgress(g.representative) && !this.isCwEpisodeCompleted(g.representative))
        ) {
          activeGroups.push(g);
        }
      } else {
        const isCompleted = this.isCwMovieCompleted(
          g.representative,
          g.allHistoryIds
        );
        if (!isCompleted && this.hasMeaningfulWatchProgress(g.representative, g.allHistoryIds)) {
          activeGroups.push(g);
        }
      }
    }

    activeGroups.sort((a, b) => b.lastWatched - a.lastWatched);

    // Store history IDs for complete removal and watched check
    for (const g of activeGroups) {
      if (g.representative.id) {
        this.groupedHistoryIds.set(g.representative.id, g.allHistoryIds);
      }
    }

    didFinishDedup = true;
    return activeGroups.map((g) => g.representative);
  }

  private updateContinueWatchingNextEpisode(
    repId: number,
    allHistoryIds: number[],
    validNext: Channel | null
  ): void {
    const cwRowIndex = this.masterDiscoveryRows.findIndex(
      (r) => r.id === "row-continue-watching"
    );
    if (cwRowIndex === -1) return;

    const cwRow = this.masterDiscoveryRows[cwRowIndex];
    const itemIdx = cwRow.items.findIndex((item) => item.id === repId);
    if (itemIdx === -1) return;

    if (validNext && validNext.id != null) {
      const progress = this.getWatchProgress(validNext);
      if (progress === 0) {
        this.nextEpisodeCardIds.add(validNext.id);
      }
      const histIds = this.groupedHistoryIds.get(repId) || allHistoryIds;
      this.groupedHistoryIds.delete(repId);
      this.groupedHistoryIds.set(validNext.id, histIds);
      this.cwTitleCache.delete(validNext.id);
      this.cwArtworkCache.delete(validNext.id);

      const updatedItems = [...cwRow.items];
      updatedItems[itemIdx] = validNext;
      this.masterDiscoveryRows[cwRowIndex] = {
        ...cwRow,
        badge: `${updatedItems.length}`,
        items: updatedItems,
      };
      this.resolveEpisodeStill(validNext);
    } else {
      this.groupedHistoryIds.delete(repId);
      const updatedItems = cwRow.items.filter((item) => item.id !== repId);
      if (updatedItems.length > 0) {
        this.masterDiscoveryRows[cwRowIndex] = {
          ...cwRow,
          badge: `${updatedItems.length}`,
          items: updatedItems,
        };
      } else {
        this.masterDiscoveryRows.splice(cwRowIndex, 1);
      }
    }

    this.applyContentPreferences();
    this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
    this.cacheLocalRows();
    this.cdr.markForCheck();
  }

  isNextEpisodeCard(channel: Channel): boolean {
    if (!channel || channel.id == null || !this.isTvShow(channel)) return false;
    return this.nextEpisodeCardIds.has(channel.id);
  }

  isTvShow(channel?: Channel): boolean {
    if (!channel) return false;
    const key = channel.id != null ? channel.id : (channel.url || channel.name);
    if (key != null) {
      const cached = this.isTvShowCache.get(key);
      if (cached !== undefined) return cached;
    }
    let res = false;
    if (channel.media_type === MediaType.serie) {
      res = true;
    } else if (
      channel.season_id != null ||
      channel.series_id != null ||
      channel.episode_num != null
    ) {
      res = true;
    } else {
      const name = channel.name || "";
      if (
        /\b(?:s\d{1,2}\s*e\d{1,2}|season\s*\d+|\b\d{1,2}x\d{1,2}\b)/i.test(name)
      ) {
        res = true;
      }
    }
    if (key != null) {
      this.isTvShowCache.set(key, res);
    }
    return res;
  }

  isMovie(channel?: Channel): boolean {
    return !this.isTvShow(channel);
  }

  getCleanTitle(itemOrRaw?: Channel | string): string {
    if (!itemOrRaw) return "Untitled";
    if (typeof itemOrRaw === "string") {
      return cleanMediaTitle(itemOrRaw);
    }
    const key = itemOrRaw.id != null ? itemOrRaw.id : (itemOrRaw.url || itemOrRaw.name);
    if (key != null) {
      const cached = this.cleanTitleCache.get(key);
      if (cached !== undefined) return cached;
    }
    const res = this.getCleanTitleForChannel(itemOrRaw);
    if (key != null) {
      this.cleanTitleCache.set(key, res);
    }
    return res;
  }

  getSeriesTitle(channel: Channel): string {
    if (!channel) return "Untitled";

    if (channel.series_id != null) {
      const key = `${channel.source_id}_${channel.series_id}`;
      if (this.seriesNameMap.has(key)) {
        return cleanMediaTitle(this.seriesNameMap.get(key));
      }
      const sIdStr = String(channel.series_id);
      if (this.seriesNameMap.has(sIdStr)) {
        return cleanMediaTitle(this.seriesNameMap.get(sIdStr));
      }
      for (const [mapKey, name] of this.seriesNameMap.entries()) {
        if (mapKey.endsWith(`_${channel.series_id}`)) {
          return cleanMediaTitle(name);
        }
      }
      const sMatch =
        this.seriesLookupMap.get(key) ||
        this.seriesLookupMap.get(sIdStr);
      if (sMatch?.name) {
        return cleanMediaTitle(sMatch.name);
      }
      const seriesList =
        this.loadedSeries && this.loadedSeries.length > 0
          ? this.loadedSeries
          : this.allLoadedSeries;
      if (seriesList && seriesList.length > 0) {
        const sMatchLinear = seriesList.find(
          (s) =>
            (channel.source_id == null || s.source_id === channel.source_id) &&
            (s.url === sIdStr || s.id === channel.series_id)
        );
        if (sMatchLinear?.name) {
          return cleanMediaTitle(sMatchLinear.name);
        }
      }
    }

    // Strip season and episode tokens from channel.name
    const raw = cleanMediaTitle(channel.name || "");
    const stripped = raw
      .replace(/\s*[-:]?\s*(?:s\d{1,2}\s*e\d{1,2}|season\s*\d+|s\d{1,2}\b|episode\s*\d+|e\d{1,2}\b|\b\d{1,2}x\d{1,2}\b).*$/i, "")
      .trim();

    if (stripped.length > 0) {
      return stripped;
    }
    return raw || "Untitled";
  }

  getCleanTitleForChannel(channel: Channel): string {
    if (!channel) return "Untitled";

    if (this.isTvShow(channel)) {
      return this.getSeriesTitle(channel);
    }

    return cleanMediaTitle(channel.name);
  }

  getContinueWatchingTitle(channel: Channel): string {
    if (!channel) return "Untitled";
    const key = channel.id != null ? channel.id : (channel.url || channel.name);
    if (key != null) {
      const cached = this.cwTitleCache.get(key);
      if (cached !== undefined) return cached;
    }

    let res: string;
    if (!this.isTvShow(channel)) {
      res = this.getCleanTitleForChannel(channel);
    } else {
      const rawName = channel.name || "";
      const seriesTitle = this.getSeriesTitle(channel);
      const { seasonNum, episodeNum } = this.resolveRawEpisodeCoordinates(channel);

      // Prefer TMDB episode name (matching TV Detail) from hot memory cache,
      // falling back to sanitized provider episode title.
      let episodeTitle = "";
      const syncTmdbId = this.getTmdbIdSync(channel);
      const tmdbSeasonNum = seasonNum > 0 ? seasonNum : (episodeNum > 0 ? 1 : 0);
      if (syncTmdbId && tmdbSeasonNum > 0 && episodeNum > 0) {
        episodeTitle =
          this.tmdbEnrichment.getEpisodeNameSync?.(
            syncTmdbId,
            tmdbSeasonNum,
            episodeNum
          ) || "";
      }

      const isGenericEpTitle = (title: string): boolean =>
        !title ||
        (Boolean(seriesTitle) && title.toLowerCase() === seriesTitle.toLowerCase()) ||
        /^(?:season\s*\d+|s\d+|episode\s*\d+|ep\.?\s*\d+|e\d+)$/i.test(title);

      if (isGenericEpTitle(episodeTitle)) {
        episodeTitle = sanitizeEpisodeTitle(
          rawName,
          seriesTitle,
          episodeNum > 0 ? episodeNum : undefined,
          seasonNum > 0 ? seasonNum : undefined
        );
      }

      // Format episode code with uppercase S and uppercase E (e.g., "S1 E5")
      let episodeCode = "";
      if (seasonNum > 0 && episodeNum > 0) {
        episodeCode = `S${seasonNum} E${episodeNum}`;
      } else if (seasonNum > 0) {
        episodeCode = `S${seasonNum}`;
      } else if (episodeNum > 0) {
        episodeCode = `E${episodeNum}`;
      }

      const validEpTitle = isGenericEpTitle(episodeTitle) ? "" : episodeTitle;

      let epPart = "";
      if (episodeCode && validEpTitle) {
        epPart = `${episodeCode} · ${validEpTitle}`;
      } else if (episodeCode) {
        epPart = episodeCode;
      } else if (validEpTitle) {
        epPart = validEpTitle;
      }

      const showName = seriesTitle && seriesTitle !== "Untitled" ? seriesTitle : "";

      if (showName && epPart) {
        res = `${showName} · ${epPart}`;
      } else if (showName) {
        res = showName;
      } else if (epPart) {
        res = epPart;
      } else {
        res = cleanMediaTitle(rawName) || "Untitled";
      }
    }

    if (key != null) {
      this.cwTitleCache.set(key, res);
    }
    return res;
  }

  parseYear(raw?: string): string | undefined {
    return extractYear(raw);
  }

  parseQuality(raw?: string): string | undefined {
    return extractQuality(raw);
  }

  /**
   * Assembles a diverse, balanced, and deduplicated candidate pool of ~20 to 30 titles for the Hero banner.
   * Ensures both Movies and TV Shows are represented when available, prioritizes items with valid
   * backdrops/TMDB enrichment, deduplicates grouped versions, and shuffles the pool for freshness.
   */
  private buildHeroPool(
    movies: Channel[],
    series: Channel[],
    recommended: Channel[],
  ): HeroItem[] {
    const targetPoolSize = 24; // ~20 to 30 titles
    const halfTarget = Math.floor(targetPoolSize / 2); // 12
    const recentHeroIds = this.getRecentHeroIds();
    const recentSet = new Set(recentHeroIds);

    const recommendedIds = new Set<number>(recommended.map((r) => r.id!).filter(Boolean));
    this.heroSelectedSeedIds.clear();

    // 1. Separate recommendations into movies & series
    const recMovies: Channel[] = [];
    const recSeries: Channel[] = [];
    for (const r of recommended) {
      if (this.isTvShow(r)) {
        recSeries.push(r);
      } else {
        recMovies.push(r);
      }
    }

    // 2. Score candidate function: prioritize personalization + TMDB quality + taste alignment
    const hasLangProfile = this.userLanguageWeights.size > 0;
    const getHeroScore = (c: Channel): number => {
      let score = 0;
      const cached = this.tmdbEnrichment.getEnrichmentSync(c);
      const isFav = c.favorite || (c.id != null && this.favoritesService.isFavorite(c.id));

      // Personalization: Cap direct seed recommendation boost to 2-3 selected Hero picks
      if (c.id != null && this.heroSelectedSeedIds.has(c.id)) {
        score += 36;
        const hits = this.personalizedSeedHitsByChannelId.get(c.id) || 1;
        if (hits > 1) {
          score += Math.min(18, (hits - 1) * 9);
        }
      }

      // Personalization: Weighted genre affinity
      if (cached?.genres && this.userGenreWeights.size > 0) {
        let genreScore = 0;
        for (const g of cached.genres) {
          const w = this.userGenreWeights.get(g.toLowerCase().trim()) || 0;
          if (w > 0) genreScore += Math.min(10, w * 2.5);
        }
        score += Math.min(28, genreScore);
      }

      // Personalization: Language affinity based on watch history & favorites
      const lang = (cached?.originalLanguage || "").toLowerCase().trim();
      if (hasLangProfile && lang) {
        const langW = this.userLanguageWeights.get(lang) || 0;
        if (langW > 0) {
          score += Math.min(20, 8 + langW * 2.5);
        } else if ((cached?.rating || 0) < 7.8) {
          score -= 14;
        }
      }

      // TMDB quality & community confidence
      const rating = cached?.rating || 0;
      if (rating >= 8.0) score += 22;
      else if (rating >= 7.5) score += 16;
      else if (rating >= 7.0) score += 10;
      else if (rating >= 6.5) score += 4;
      else if (rating > 0 && rating < 6.0) score -= 20;

      if (cached?.voteCount && cached.voteCount > 0) {
        score += Math.min(10, Math.log10(cached.voteCount) * 2.5);
      }
      if (c.id != null && this.heroTrendingChannelIds.has(c.id)) {
        score += 10;
      }

      if (isFav) score += 12;

      // Artwork & stream readiness as a lightweight tie-breaker (not dominant over relevance)
      if (cached?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION && cached.heroBackdropPath) {
        score += 10;
      } else if (cached?.backdropPath) {
        score += 5;
      } else if (cached?.posterPath) {
        score += 2;
      }
      if (cached?.logoPath) score += 5;
      const q = extractQuality(c.name);
      if (q === "4K UHD") score += 5;
      else if (q === "1080p") score += 2;

      // Personalization: Deprioritize already watched titles unless actively favorited
      const pct = this.getWatchProgress(c);
      if (pct > 5 && pct < 90) {
        score += 4;
      } else if ((pct >= 90 || this.isWatched(c)) && !isFav) {
        score -= 28;
      }

      return score;
    };

    // 3. Fast candidate deduplication with pre-computed norm keys and franchise diversity
    interface CandidateNorm {
      channel: Channel;
      clean: string;
      norm: string;
      year?: string;
      franchise?: string;
    }

    const deduplicateCandidates = (rawList: Channel[]): Channel[] => {
      const candidates: CandidateNorm[] = rawList.map((c) => {
        const clean = cleanMediaTitle(c.name).toLowerCase();
        const norm = this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(clean)
        );
        const year = extractYear(c.name);
        const franchise = this.getFranchiseKey(c.name);
        return { channel: c, clean, norm, year, franchise };
      });

      const unique: CandidateNorm[] = [];
      const seenExactClean = new Set<string>();
      const seenNormYear = new Set<string>();
      const seenFranchises = new Set<string>();

      for (const cand of candidates) {
        if (seenExactClean.has(cand.clean)) continue;

        const normYearKey = `${cand.norm}_${cand.year || ''}`;
        if (seenNormYear.has(normYearKey)) continue;

        if (cand.franchise && seenFranchises.has(cand.franchise)) continue;

        let isDup = false;
        for (const item of unique) {
          if (item.clean === cand.clean) {
            isDup = true;
            break;
          }
          if (item.norm === cand.norm) {
            if (!cand.year || !item.year || cand.year === item.year) {
              isDup = true;
              break;
            }
          }
          if (calculateTokenSimilarity(cand.clean, item.clean) > 0.88) {
            isDup = true;
            break;
          }
        }

        if (!isDup) {
          unique.push(cand);
          seenExactClean.add(cand.clean);
          seenNormYear.add(normYearKey);
          if (cand.franchise) seenFranchises.add(cand.franchise);
        }
      }

      return unique.map((u) => u.channel);
    };

    // Sort helper with gentle tie-breaking jitter so top personalized & high-quality picks win
    const sortWithVariety = (items: Channel[]): Channel[] => {
      return [...items].sort((a, b) => {
        const scoreDiff = getHeroScore(b) - getHeroScore(a);
        const jitter = (Math.random() - 0.5) * 10;
        return scoreDiff + jitter;
      });
    };

    const isFreshHeroCandidate = (c: Channel): boolean => {
      if (!c.image || !c.image.startsWith("http")) return false;
      const isFav = !!(c.favorite || (c.id != null && this.favoritesService.isFavorite(c.id)));
      if (!isFav && this.getWatchProgress(c) >= 90) return false;
      return true;
    };

    // Select at most 3 seed-based "Because you watched" picks (distinct seed titles, balanced movie/TV)
    const selectHeroSeedPicks = (): { seedMovies: Channel[]; seedSeries: Channel[] } => {
      const usedSeedTitles = new Set<string>();
      const usedFranchises = new Set<string>();
      const pickPool = (list: Channel[], maxCount: number): Channel[] => {
        const eligible = list.filter((c) => isFreshHeroCandidate(c) && this.isEligibleHeroChannel(c));
        const ordered = [
          ...sortWithVariety(eligible.filter((c) => c.id != null && !recentSet.has(c.id))),
          ...sortWithVariety(eligible.filter((c) => c.id != null && recentSet.has(c.id))),
        ];
        const chosen: Channel[] = [];
        for (const c of ordered) {
          if (chosen.length >= maxCount || this.heroSelectedSeedIds.size >= 3) break;
          if (!c.id) continue;
          const seedTitle = (this.personalizedSeedTitleByChannelId.get(c.id) || "").toLowerCase();
          if (seedTitle && usedSeedTitles.has(seedTitle)) continue;
          const franchise = this.getFranchiseKey(c.name);
          if (franchise && usedFranchises.has(franchise)) continue;

          this.heroSelectedSeedIds.add(c.id);
          if (seedTitle) usedSeedTitles.add(seedTitle);
          if (franchise) usedFranchises.add(franchise);
          chosen.push(c);
        }
        return chosen;
      };

      const seedMovies = pickPool(recMovies, 2);
      const remainingTotal = Math.max(0, 3 - seedMovies.length);
      const seedSeries = pickPool(recSeries, Math.min(2, remainingTotal));
      if (seedMovies.length + seedSeries.length < 3) {
        const extra = pickPool(
          recMovies.filter((m) => !seedMovies.some((sm) => sm.id === m.id)),
          3 - (seedMovies.length + seedSeries.length),
        );
        seedMovies.push(...extra);
      }
      return { seedMovies, seedSeries };
    };

    const { seedMovies, seedSeries } = selectHeroSeedPicks();
    const generalMovies = movies.filter((m) => !m.id || !recommendedIds.has(m.id));
    const generalSeries = series.filter((s) => !s.id || !recommendedIds.has(s.id));

    // 4. Collect and deduplicate movie candidates (2-3 seed picks + general quality discovery)
    let rawMovies = [...seedMovies, ...generalMovies].filter(
      (m) => isFreshHeroCandidate(m) && this.isEligibleHeroChannel(m),
    );
    if (rawMovies.length < halfTarget) {
      const backfill = [...recMovies, ...movies].filter(
        (m) => isFreshHeroCandidate(m) && this.isEligibleHeroChannel(m),
      );
      rawMovies = [...rawMovies, ...backfill];
    }
    if (rawMovies.length === 0) {
      rawMovies = [...recMovies, ...movies].filter(
        (m) => m.image && m.image.startsWith("http") && this.isEligibleHeroChannel(m, true),
      );
    }

    const uniqueMovies = deduplicateCandidates(rawMovies);

    const freshMovies = uniqueMovies.filter((m) => m.id && !recentSet.has(m.id));
    const recentMovies = uniqueMovies.filter((m) => m.id && recentSet.has(m.id));

    let poolMovies: Channel[] = [];
    const sortedFreshMovies = sortWithVariety(freshMovies);

    if (sortedFreshMovies.length >= halfTarget) {
      poolMovies = sortedFreshMovies.slice(0, halfTarget);
    } else {
      poolMovies = [...sortedFreshMovies];
      // Backfill with least recently shown movies
      const sortedRecentMovies = [...recentMovies].sort((a, b) => {
        const idxA = a.id ? recentHeroIds.indexOf(a.id) : -1;
        const idxB = b.id ? recentHeroIds.indexOf(b.id) : -1;
        return idxB - idxA;
      });
      const needed = halfTarget - poolMovies.length;
      poolMovies.push(...sortedRecentMovies.slice(0, needed));
    }

    // 5. Collect and deduplicate series candidates
    let rawSeries = [...seedSeries, ...generalSeries].filter(
      (s) => isFreshHeroCandidate(s) && this.isEligibleHeroChannel(s),
    );
    if (rawSeries.length < halfTarget) {
      const backfill = [...recSeries, ...series].filter(
        (s) => isFreshHeroCandidate(s) && this.isEligibleHeroChannel(s),
      );
      rawSeries = [...rawSeries, ...backfill];
    }
    if (rawSeries.length === 0) {
      rawSeries = [...recSeries, ...series].filter(
        (s) => s.image && s.image.startsWith("http") && this.isEligibleHeroChannel(s, true),
      );
    }

    const uniqueSeries = deduplicateCandidates(rawSeries);

    const freshSeries = uniqueSeries.filter((s) => s.id && !recentSet.has(s.id));
    const recentSeries = uniqueSeries.filter((s) => s.id && recentSet.has(s.id));

    console.log(
      `[HeroDiscovery] Candidates before pool assembly: ${uniqueMovies.length} movies (${freshMovies.length} fresh), ${uniqueSeries.length} TV series (${freshSeries.length} fresh)`
    );

    let poolSeries: Channel[] = [];
    const sortedFreshSeries = sortWithVariety(freshSeries);

    if (sortedFreshSeries.length >= halfTarget) {
      poolSeries = sortedFreshSeries.slice(0, halfTarget);
    } else {
      poolSeries = [...sortedFreshSeries];
      // Backfill with least recently shown series
      const sortedRecentSeries = [...recentSeries].sort((a, b) => {
        const idxA = a.id ? recentHeroIds.indexOf(a.id) : -1;
        const idxB = b.id ? recentHeroIds.indexOf(b.id) : -1;
        return idxB - idxA;
      });
      const needed = halfTarget - poolSeries.length;
      poolSeries.push(...sortedRecentSeries.slice(0, needed));
    }

    // 6. Balance Movies and Series
    if (poolMovies.length + poolSeries.length < targetPoolSize) {
      const remaining = targetPoolSize - (poolMovies.length + poolSeries.length);
      if (poolMovies.length > poolSeries.length) {
        const extraMovies = sortWithVariety(uniqueMovies.filter((m) => !poolMovies.some((pm) => pm.id === m.id)));
        poolMovies.push(...extraMovies.slice(0, remaining));
      } else if (poolSeries.length > poolMovies.length) {
        const extraSeries = sortWithVariety(uniqueSeries.filter((s) => !poolSeries.some((ps) => ps.id === s.id)));
        poolSeries.push(...extraSeries.slice(0, remaining));
      }
    }

    // 7. Interleave to avoid long streaks of one type
    const combinedPool: Channel[] = [];
    const maxLen = Math.max(poolMovies.length, poolSeries.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < poolMovies.length) combinedPool.push(poolMovies[i]);
      if (i < poolSeries.length) combinedPool.push(poolSeries[i]);
    }

    // 8. Tiered shuffle: keep the highest-scoring personalized & top-rated picks in the opening slots
    const topTierCount = Math.min(8, combinedPool.length);
    const topTier = this.shufflePool(combinedPool.slice(0, topTierCount));
    const restTier = this.shufflePool(combinedPool.slice(topTierCount));
    const shuffled = [...topTier, ...restTier];

    // 9. Avoid opening with recently shown hero titles if an alternative in the top tier exists
    if (shuffled.length > 1 && recentHeroIds.length > 0) {
      const freshTopIdx = shuffled.slice(0, topTierCount).findIndex((ch) => ch.id != null && !recentSet.has(ch.id));
      const freshIdx = freshTopIdx >= 0 ? freshTopIdx : shuffled.findIndex((ch) => ch.id != null && !recentSet.has(ch.id));
      if (freshIdx > 0) {
        [shuffled[0], shuffled[freshIdx]] = [shuffled[freshIdx], shuffled[0]];
      } else if (shuffled[0].id === recentHeroIds[0]) {
        const swapPoolMax = Math.max(1, topTierCount - 1);
        const swapIdx = Math.floor(Math.random() * swapPoolMax) + 1;
        [shuffled[0], shuffled[swapIdx]] = [shuffled[swapIdx], shuffled[0]];
      }
    }

    console.log(
      `[HeroDiscovery] Final hero pool composition: ${poolMovies.length} movies, ${poolSeries.length} TV series (target: ${targetPoolSize}, actual: ${shuffled.length})`
    );

    // 10. Map to HeroItem, enqueuing priority ONLY for the active hero item (idx === 0)
    return shuffled.map((ch, idx) =>
      this.toHeroItem(ch, idx === 0 ? "high" : "normal", idx === 0, true)
    );
  }

  /**
   * Builds the fixed 24-title categorized Hero pool (12 movies + 12 TV series):
   * - 8 All-Time Top Rated (4M + 4TV, sequential from persisted cursor, no repeats until loop)
   * - 4 Indian / Bollywood (2M + 2TV)
   * - 4 Korean (2M + 2TV)
   * - 2 "Because you watched" (1M + 1TV, fallback to Trending if no watch history)
   * - 6 Trending / Popular (3M + 3TV, plus any backfill needed to reach 12M + 12TV)
   * Enforces max HERO_MAX_REPEATS_PER_POOL (4) repeats, HERO_REPEAT_COOLDOWN_POOLS (2) pool cooldown,
   * unopened-first repeat ordering, oldest-shown-first reuse, and zero duplicates across buckets.
   */
  private assembleCategorizedHeroPool(input: {
    topRatedMovies: Channel[];
    topRatedTv: Channel[];
    indianMovies: Channel[];
    indianTv: Channel[];
    koreanMovies: Channel[];
    koreanTv: Channel[];
    becauseWatchedMovies: Channel[];
    becauseWatchedTv: Channel[];
    trendingMovies: Channel[];
    trendingTv: Channel[];
    fallbackMovies: Channel[];
    fallbackSeries: Channel[];
  }): HeroItem[] {
    this.lastHeroBucketInputs = input;
    const targetPerType = Math.floor(HERO_POOL_TARGET_SIZE / 2); // 12 movies + 12 TV
    const poolHistory = this.getHeroPoolHistory();
    const ageByChannelId = new Map<number, number>();
    for (let poolIdx = 0; poolIdx < poolHistory.length; poolIdx++) {
      for (const id of poolHistory[poolIdx]) {
        if (!ageByChannelId.has(id)) {
          ageByChannelId.set(id, poolIdx);
        }
      }
    }

    const openedIds = this.getOpenedHeroIds();
    const isOpenedOrWatched = (c: Channel): boolean =>
      c.id != null && (openedIds.has(c.id) || this.isWatched(c) || this.getWatchProgress(c) > 0);
    const getAge = (c: Channel): number =>
      c.id != null && ageByChannelId.has(c.id) ? ageByChannelId.get(c.id)! : Infinity;
    const isRepeat = (c: Channel): boolean => getAge(c) < HERO_POOL_HISTORY_SIZE;
    const isInCooldown = (c: Channel): boolean => getAge(c) < HERO_REPEAT_COOLDOWN_POOLS;

    const usedChannelIds = new Set<number>();
    const usedCleanTitles = new Set<string>();
    const usedNormYears = new Set<string>();
    const usedNormEntries: { clean: string; norm: string; year?: string }[] = [];
    let repeatsUsed = 0;

    const computeNorm = (c: Channel) => {
      const clean = cleanMediaTitle(c.name).toLowerCase();
      const norm = this.versionMatching.normalizeNumberTokens(normalizeForComparison(clean));
      const year = extractYear(c.name);
      return { clean, norm, year };
    };

    const isDuplicateInPool = (c: Channel): boolean => {
      if (!c?.id || usedChannelIds.has(c.id)) return true;
      const { clean, norm, year } = computeNorm(c);
      if (usedCleanTitles.has(clean)) return true;
      const normYearKey = `${norm}_${year || ""}`;
      if (usedNormYears.has(normYearKey)) return true;
      for (const entry of usedNormEntries) {
        if (entry.norm === norm && (!year || !entry.year || year === entry.year)) {
          return true;
        }
        if (calculateTokenSimilarity(clean, entry.clean) > 0.88) {
          return true;
        }
      }
      return false;
    };

    const markUsedInPool = (c: Channel, bucket: HeroPoolBucket): void => {
      if (!c.id) return;
      const { clean, norm, year } = computeNorm(c);
      usedChannelIds.add(c.id);
      usedCleanTitles.add(clean);
      usedNormYears.add(`${norm}_${year || ""}`);
      usedNormEntries.push({ clean, norm, year });
      this.heroBucketByChannelId.set(c.id, bucket);
      if (bucket === "because_watched") {
        this.heroSelectedSeedIds.add(c.id);
      }
      if (isRepeat(c)) {
        repeatsUsed++;
      }
    };

    const getFeedback = (c: Channel): HeroFeedbackState | null =>
      this.heroFeedback?.getState(c, this.tmdbEnrichment.getEnrichmentSync(c)) ?? null;

    const sortLikedFirst = (list: Channel[]): Channel[] => [
      ...list.filter((c) => getFeedback(c) === "up"),
      ...list.filter((c) => getFeedback(c) === null),
    ];

    const sortRepeatCandidates = (list: Channel[]): Channel[] =>
      [...list].sort((a, b) => {
        const aLiked = getFeedback(a) === "up" ? 0 : 1;
        const bLiked = getFeedback(b) === "up" ? 0 : 1;
        if (aLiked !== bLiked) return aLiked - bLiked; // Liked first
        const aOpened = isOpenedOrWatched(a) ? 1 : 0;
        const bOpened = isOpenedOrWatched(b) ? 1 : 0;
        if (aOpened !== bOpened) return aOpened - bOpened; // Unopened / unwatched first
        const ageDiff = getAge(b) - getAge(a);
        if (ageDiff !== 0) return ageDiff; // Oldest-shown first
        const aRating = this.tmdbEnrichment.getEnrichmentSync(a)?.rating || 0;
        const bRating = this.tmdbEnrichment.getEnrichmentSync(b)?.rating || 0;
        return bRating - aRating;
      });

    const isBaseEligible = (c: Channel, allowFallbackMeta: boolean): boolean =>
      !this.isChannelHidden(c) &&
      !!(c.image && c.image.startsWith("http")) &&
      !isDuplicateInPool(c) &&
      this.isEligibleHeroChannel(c, allowFallbackMeta);

    const pickSequentialTopRated = (
      list: Channel[],
      needed: number,
      startCursor: number,
    ): { picked: Channel[]; nextCursor: number } => {
      if (list.length === 0 || needed <= 0) {
        return { picked: [], nextCursor: startCursor };
      }
      const total = list.length;
      const safeStart = ((startCursor % total) + total) % total;
      const picked: Channel[] = [];
      let lastPickedIdx = -1;

      // Pass 1: Move forward sequentially without repeating (skipping disliked titles)
      for (let step = 0; step < total && picked.length < needed; step++) {
        const idx = (safeStart + step) % total;
        const cand = list[idx];
        if (!isBaseEligible(cand, true)) continue;
        if (getFeedback(cand) === "down") continue;
        if (isRepeat(cand)) continue;
        markUsedInPool(cand, "top_rated");
        picked.push(cand);
        lastPickedIdx = idx;
      }

      // Pass 2: Non-disliked repeats if list looped
      if (picked.length < needed && repeatsUsed < HERO_MAX_REPEATS_PER_POOL) {
        const repeatPool: { ch: Channel; idx: number }[] = [];
        for (let step = 0; step < total; step++) {
          const idx = (safeStart + step) % total;
          const cand = list[idx];
          if (!isBaseEligible(cand, true)) continue;
          if (getFeedback(cand) === "down") continue;
          if (!isRepeat(cand)) continue;
          repeatPool.push({ ch: cand, idx });
        }
        repeatPool.sort((a, b) => {
          const lkDiff = (getFeedback(a.ch) === "up" ? 0 : 1) - (getFeedback(b.ch) === "up" ? 0 : 1);
          if (lkDiff !== 0) return lkDiff;
          const cdDiff = (isInCooldown(a.ch) ? 1 : 0) - (isInCooldown(b.ch) ? 1 : 0);
          if (cdDiff !== 0) return cdDiff;
          const opDiff = (isOpenedOrWatched(a.ch) ? 1 : 0) - (isOpenedOrWatched(b.ch) ? 1 : 0);
          if (opDiff !== 0) return opDiff;
          return getAge(b.ch) - getAge(a.ch);
        });
        for (const entry of repeatPool) {
          if (picked.length >= needed || repeatsUsed >= HERO_MAX_REPEATS_PER_POOL) break;
          if (isDuplicateInPool(entry.ch)) continue;
          markUsedInPool(entry.ch, "top_rated");
          picked.push(entry.ch);
          lastPickedIdx = entry.idx;
        }
      }

      // Pass 3 (last resort): allow disliked titles only if pool ran completely dry
      if (picked.length < needed) {
        for (let step = 0; step < total && picked.length < needed; step++) {
          const idx = (safeStart + step) % total;
          const cand = list[idx];
          if (!isBaseEligible(cand, true)) continue;
          if (getFeedback(cand) !== "down") continue;
          if (isDuplicateInPool(cand)) continue;
          markUsedInPool(cand, "top_rated");
          picked.push(cand);
          lastPickedIdx = idx;
        }
      }

      const nextCursor =
        lastPickedIdx >= 0 ? (lastPickedIdx + 1) % total : (safeStart + picked.length) % total;
      return { picked, nextCursor };
    };

    const pickCategoryItems = (
      list: Channel[],
      needed: number,
      bucket: HeroPoolBucket,
      allowExceedRepeatCap: boolean = false,
      preferUnopenedFresh: boolean = false,
    ): Channel[] => {
      if (list.length === 0 || needed <= 0) return [];
      const picked: Channel[] = [];

      const strictEligible = list.filter((c) => isBaseEligible(c, false));
      const pool = strictEligible.length >= needed ? strictEligible : list.filter((c) => isBaseEligible(c, true));
      const nonDislikedPool = pool.filter((c) => getFeedback(c) !== "down");

      // Pass 1: Fresh non-disliked titles never seen in the last 3 pools (liked floated ahead)
      let fresh = nonDislikedPool.filter((c) => !isRepeat(c));
      if (preferUnopenedFresh) {
        fresh = [
          ...sortLikedFirst(fresh.filter((c) => !isOpenedOrWatched(c))),
          ...sortLikedFirst(fresh.filter((c) => isOpenedOrWatched(c))),
        ];
      } else {
        fresh = sortLikedFirst(fresh);
      }
      for (const c of fresh) {
        if (picked.length >= needed) break;
        if (isDuplicateInPool(c)) continue;
        markUsedInPool(c, bucket);
        picked.push(c);
      }

      // Pass 2: Non-disliked repeats outside the 2-pool cooldown (liked/unopened/oldest-shown first)
      if (picked.length < needed && (allowExceedRepeatCap || repeatsUsed < HERO_MAX_REPEATS_PER_POOL)) {
        const nonCooldownRepeats = sortRepeatCandidates(
          nonDislikedPool.filter((c) => isRepeat(c) && !isInCooldown(c)),
        );
        for (const c of nonCooldownRepeats) {
          if (picked.length >= needed) break;
          if (!allowExceedRepeatCap && repeatsUsed >= HERO_MAX_REPEATS_PER_POOL) break;
          if (isDuplicateInPool(c)) continue;
          markUsedInPool(c, bucket);
          picked.push(c);
        }
      }

      // Pass 3: Non-disliked cooldown repeats ONLY if category ran out of non-cooldown titles
      if (picked.length < needed && (allowExceedRepeatCap || repeatsUsed < HERO_MAX_REPEATS_PER_POOL)) {
        const cooldownRepeats = sortRepeatCandidates(nonDislikedPool.filter((c) => isInCooldown(c)));
        for (const c of cooldownRepeats) {
          if (picked.length >= needed) break;
          if (!allowExceedRepeatCap && repeatsUsed >= HERO_MAX_REPEATS_PER_POOL) break;
          if (isDuplicateInPool(c)) continue;
          markUsedInPool(c, bucket);
          picked.push(c);
        }
      }

      // Pass 4 (last resort): allow disliked titles only if category has no other eligible items
      if (picked.length < needed) {
        const dislikedFallback = pool.filter((c) => getFeedback(c) === "down");
        for (const c of dislikedFallback) {
          if (picked.length >= needed) break;
          if (isDuplicateInPool(c)) continue;
          markUsedInPool(c, bucket);
          picked.push(c);
        }
      }

      return picked;
    };

    const cursors = this.getTopRatedCursors();
    this.heroSelectedSeedIds.clear();

    // --- Assemble 12 Movies ---
    const movieSlots: Channel[] = [];
    const topRatedM = pickSequentialTopRated(input.topRatedMovies, 4, cursors.movieIndex);
    movieSlots.push(...topRatedM.picked);

    const bwMovie = pickCategoryItems(input.becauseWatchedMovies, 1, "because_watched", false, true);
    if (bwMovie.length > 0) {
      movieSlots.push(...bwMovie);
    } else {
      movieSlots.push(...pickCategoryItems(input.trendingMovies, 1, "trending"));
    }

    movieSlots.push(...pickCategoryItems(input.indianMovies, 2, "indian"));
    movieSlots.push(...pickCategoryItems(input.koreanMovies, 2, "korean"));

    if (movieSlots.length < targetPerType) {
      movieSlots.push(...pickCategoryItems(input.trendingMovies, targetPerType - movieSlots.length, "trending"));
    }
    if (movieSlots.length < targetPerType) {
      movieSlots.push(...pickCategoryItems(input.fallbackMovies, targetPerType - movieSlots.length, "trending"));
    }
    if (movieSlots.length < targetPerType) {
      movieSlots.push(
        ...pickCategoryItems(
          [...input.trendingMovies, ...input.indianMovies, ...input.koreanMovies, ...input.fallbackMovies],
          targetPerType - movieSlots.length,
          "trending",
          true,
        ),
      );
    }

    // --- Assemble 12 TV Series ---
    const tvSlots: Channel[] = [];
    const topRatedT = pickSequentialTopRated(input.topRatedTv, 4, cursors.tvIndex);
    tvSlots.push(...topRatedT.picked);

    const bwTv = pickCategoryItems(input.becauseWatchedTv, 1, "because_watched", false, true);
    if (bwTv.length > 0) {
      tvSlots.push(...bwTv);
    } else {
      tvSlots.push(...pickCategoryItems(input.trendingTv, 1, "trending"));
    }

    tvSlots.push(...pickCategoryItems(input.indianTv, 2, "indian"));
    tvSlots.push(...pickCategoryItems(input.koreanTv, 2, "korean"));

    if (tvSlots.length < targetPerType) {
      tvSlots.push(...pickCategoryItems(input.trendingTv, targetPerType - tvSlots.length, "trending"));
    }
    if (tvSlots.length < targetPerType) {
      tvSlots.push(...pickCategoryItems(input.fallbackSeries, targetPerType - tvSlots.length, "trending"));
    }
    if (tvSlots.length < targetPerType) {
      tvSlots.push(
        ...pickCategoryItems(
          [...input.trendingTv, ...input.indianTv, ...input.koreanTv, ...input.fallbackSeries],
          targetPerType - tvSlots.length,
          "trending",
          true,
        ),
      );
    }

    this.saveTopRatedCursors(topRatedM.nextCursor, topRatedT.nextCursor);

    // Shuffle within Movies and TV separately for varied category presentation, then interleave M/TV
    const mixedMovies = this.shufflePool(movieSlots.slice(0, targetPerType));
    const mixedTv = this.shufflePool(tvSlots.slice(0, targetPerType));

    const combinedPool: Channel[] = [];
    const maxLen = Math.max(mixedMovies.length, mixedTv.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < mixedMovies.length) combinedPool.push(mixedMovies[i]);
      if (i < mixedTv.length) combinedPool.push(mixedTv[i]);
    }

    const recentHeroIds = this.getRecentHeroIds();
    if (combinedPool.length > 1 && recentHeroIds.length > 0 && combinedPool[0].id === recentHeroIds[0]) {
      const swapIdx = combinedPool.findIndex((c, idx) => idx > 0 && c.id !== recentHeroIds[0]);
      if (swapIdx > 0) {
        [combinedPool[0], combinedPool[swapIdx]] = [combinedPool[swapIdx], combinedPool[0]];
      }
    }

    const finalIds = combinedPool.map((c) => c.id!).filter((id) => id > 0);
    this.recordHeroPoolHistory(finalIds);

    console.log(
      `[HeroDiscovery] Assembled categorized Hero pool: ${mixedMovies.length} movies + ${mixedTv.length} TV series ` +
      `(total: ${combinedPool.length}, repeats used: ${repeatsUsed}/${HERO_MAX_REPEATS_PER_POOL}, ` +
      `next TopRated cursors: M=${topRatedM.nextCursor}, TV=${topRatedT.nextCursor})`
    );

    return combinedPool.map((ch, idx) =>
      this.toHeroItem(ch, idx === 0 ? "high" : "normal", idx === 0, true),
    );
  }

  private shufflePool<T>(array: T[]): T[] {
    const copy = [...array];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  toHeroItem(
    channel: Channel,
    priority: 'high' | 'normal' = 'high',
    shouldEnqueue: boolean = false,
    advanceBackdrop: boolean = false,
  ): HeroItem {
    const isSeries = this.isTvShow(channel);
    let year = extractYear(channel.name);
    const quality = extractQuality(channel.name);
    const rawGenre = channel.group_id ? this.groupsMap.get(channel.group_id) : undefined;
    let genre = cleanCategoryTitle(rawGenre);
    const cleanTitle = cleanMediaTitle(channel.name);
    let description = selectSynopsis(channel);
    // A hero is backdrop-only. Provider artwork has no separate backdrop field,
    // so use the existing neutral hero treatment until TMDB supplies a backdrop.
    let backdropPath: string | undefined;
    let imageUrl: string | undefined;
    let rating: number | undefined;
    let contentRating: string | undefined;
    let logoUrl: string | undefined;

    // Check TMDB cached enrichment
    const cached = this.tmdbEnrichment.getEnrichmentSync(channel);
    if (cached) {
      const preferredBackdrop = this.resolvePreferredHeroBackdropPath(cached, advanceBackdrop);
      if (preferredBackdrop) {
        if (cached.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION) {
          backdropPath = preferredBackdrop;
        }
        const bd = this.resolveHeroBackdropUrl(preferredBackdrop, 'w1280');
        if (bd) imageUrl = bd;
      }
      if (cached.logoPath && cached.logoVersion === CURRENT_LOGO_ALGO_VERSION) {
        const candidateLogo = getTmdbLogoUrl(cached.logoPath, 'w500');
        if (candidateLogo && !this.failedHeroLogoUrls.has(candidateLogo)) {
          logoUrl = candidateLogo;
        }
      }
      if (cached.overview) {
        description = cached.overview;
      }
      if (cached.releaseYear) {
        year = cached.releaseYear;
      }
      if (cached.genres && cached.genres.length > 0) {
        genre = cached.genres[0];
      }
      if (cached.rating) {
        rating = cached.rating;
      }
      contentRating = cached.contentRating;
    }

    // Queue background enrichment for hero if configured and requested
    if (shouldEnqueue && this.tmdbConfig.isEnabled()) {
      this.tmdbEnrichment.enqueue(channel, priority);
    }

    let recommendationReason: string | undefined;
    if (channel.id != null) {
      const bucket = this.heroBucketByChannelId.get(channel.id);
      if (bucket === "because_watched") {
        const seedTitle = this.personalizedSeedTitleByChannelId.get(channel.id);
        recommendationReason =
          seedTitle && seedTitle.length <= 20 ? `Because you watched ${seedTitle}` : "Recommended for You";
      } else if (bucket === "top_rated") {
        recommendationReason = "All-Time Top Rated";
      } else if (bucket === "indian") {
        recommendationReason = "Indian Top Rated";
      } else if (bucket === "korean") {
        recommendationReason = "Korean Top Rated";
      } else if (bucket === "trending") {
        recommendationReason = this.heroTrendingChannelIds.has(channel.id)
          ? "Trending Now"
          : "Popular on TMDB";
      } else {
        const seedTitle = this.heroSelectedSeedIds.has(channel.id)
          ? this.personalizedSeedTitleByChannelId.get(channel.id)
          : undefined;
        if (seedTitle) {
          recommendationReason = seedTitle.length <= 20 ? `Because you watched ${seedTitle}` : "For You";
        } else if (this.heroTrendingChannelIds.has(channel.id)) {
          recommendationReason = "Trending Now";
        }
      }
    }

    return {
      channel,
      cleanTitle,
      year,
      quality,
      genre,
      mediaTypeLabel: isSeries ? "SERIES" : "MOVIE",
      description,
      backdropPath,
      imageUrl,
      logoUrl,
      favorite: channel.favorite,
      rating,
      contentRating,
      recommendationReason,
    };
  }

  getHeroFeedback(hero?: HeroItem): HeroFeedbackState | null {
    if (!hero?.channel || !this.heroFeedback) return null;
    return this.heroFeedback.getState(
      hero.channel,
      this.tmdbEnrichment.getEnrichmentSync(hero.channel),
    );
  }

  onHeroThumbsUp(hero: HeroItem, event: Event): void {
    event.stopPropagation();
    if (!hero?.channel || !this.heroFeedback) return;
    const enrichment = this.tmdbEnrichment.getEnrichmentSync(hero.channel);
    const next = this.heroFeedback.toggle(hero.channel, enrichment, "up");
    if (next === "up") {
      this.toastr.info("Got it — we'll prioritize titles like this.");
    }
    this.cdr.markForCheck();
  }

  onHeroThumbsDown(hero: HeroItem, event: Event): void {
    event.stopPropagation();
    if (!hero?.channel || !this.heroFeedback) return;
    const enrichment = this.tmdbEnrichment.getEnrichmentSync(hero.channel);
    const next = this.heroFeedback.toggle(hero.channel, enrichment, "down");
    if (next === "down") {
      this.toastr.info("We'll recommend this less.");
      this.removeHeroItem(hero.channel.id, true);
    }
    this.cdr.markForCheck();
  }

  private pickReplacementHeroItem(removedHero?: HeroItem): HeroItem | null {
    const usedChannelIds = new Set<number>();
    const usedCleanTitles = new Set<string>();
    const usedNormYears = new Set<string>();
    const usedNormEntries: { clean: string; norm: string; year?: string }[] = [];

    const computeNorm = (c: Channel) => {
      const clean = cleanMediaTitle(c.name).toLowerCase();
      const norm = this.versionMatching.normalizeNumberTokens(normalizeForComparison(clean));
      const year = extractYear(c.name);
      return { clean, norm, year };
    };

    const seedUsed = (c?: Channel | null): void => {
      if (!c) return;
      if (c.id != null) usedChannelIds.add(c.id);
      const { clean, norm, year } = computeNorm(c);
      if (clean) usedCleanTitles.add(clean);
      usedNormYears.add(`${norm}_${year || ""}`);
      usedNormEntries.push({ clean, norm, year });
    };

    for (const h of this.masterHeroItems) {
      seedUsed(h.channel);
    }
    seedUsed(removedHero?.channel);

    const isDuplicate = (c: Channel): boolean => {
      const { clean, norm, year } = computeNorm(c);
      if (clean && usedCleanTitles.has(clean)) return true;
      if (usedNormYears.has(`${norm}_${year || ""}`)) return true;
      for (const entry of usedNormEntries) {
        if (entry.norm === norm && (!year || !entry.year || year === entry.year)) {
          return true;
        }
        if (calculateTokenSimilarity(clean, entry.clean) > 0.88) {
          return true;
        }
      }
      return false;
    };

    const poolHistory = this.getHeroPoolHistory();
    const ageByChannelId = new Map<number, number>();
    for (let poolIdx = 0; poolIdx < poolHistory.length; poolIdx++) {
      for (const id of poolHistory[poolIdx]) {
        if (!ageByChannelId.has(id)) {
          ageByChannelId.set(id, poolIdx);
        }
      }
    }

    const openedIds = this.getOpenedHeroIds();
    const isOpenedOrWatched = (c: Channel): boolean =>
      c.id != null && (openedIds.has(c.id) || this.isWatched(c) || this.getWatchProgress(c) > 0);
    const getAge = (c: Channel): number =>
      c.id != null && ageByChannelId.has(c.id) ? ageByChannelId.get(c.id)! : Infinity;
    const isRepeat = (c: Channel): boolean => getAge(c) < HERO_POOL_HISTORY_SIZE;
    const isInCooldown = (c: Channel): boolean => getAge(c) < HERO_REPEAT_COOLDOWN_POOLS;
    const getFeedback = (c: Channel): HeroFeedbackState | null =>
      this.heroFeedback?.getState(c, this.tmdbEnrichment.getEnrichmentSync(c)) ?? null;

    const preferTv = removedHero ? this.isTvShow(removedHero.channel) : false;
    const removedBucket =
      removedHero?.channel?.id != null
        ? this.heroBucketByChannelId.get(removedHero.channel.id)
        : undefined;

    const orderedSources: { list: Channel[]; bucket?: HeroPoolBucket }[] = [];
    if (this.lastHeroBucketInputs) {
      const inputs = this.lastHeroBucketInputs;
      const bucketLists = (isTv: boolean): { bucket: HeroPoolBucket; list: Channel[] }[] => [
        { bucket: "because_watched", list: isTv ? inputs.becauseWatchedTv : inputs.becauseWatchedMovies },
        { bucket: "top_rated", list: isTv ? inputs.topRatedTv : inputs.topRatedMovies },
        { bucket: "indian", list: isTv ? inputs.indianTv : inputs.indianMovies },
        { bucket: "korean", list: isTv ? inputs.koreanTv : inputs.koreanMovies },
        { bucket: "trending", list: isTv ? inputs.trendingTv : inputs.trendingMovies },
      ];

      const primaryBuckets = bucketLists(preferTv);
      const secondaryBuckets = bucketLists(!preferTv);

      if (removedBucket) {
        const matchPrimary = primaryBuckets.find((b) => b.bucket === removedBucket);
        if (matchPrimary) orderedSources.push(matchPrimary);
      }
      for (const b of primaryBuckets) {
        if (b.bucket !== removedBucket) orderedSources.push(b);
      }
      if (removedBucket) {
        const matchSecondary = secondaryBuckets.find((b) => b.bucket === removedBucket);
        if (matchSecondary) orderedSources.push(matchSecondary);
      }
      for (const b of secondaryBuckets) {
        if (b.bucket !== removedBucket) orderedSources.push(b);
      }
      orderedSources.push({
        list: preferTv ? inputs.fallbackSeries : inputs.fallbackMovies,
        bucket: "trending",
      });
      orderedSources.push({
        list: preferTv ? inputs.fallbackMovies : inputs.fallbackSeries,
        bucket: "trending",
      });
    }

    const recPrimary = this.allRecommended.filter((c) => this.isTvShow(c) === preferTv);
    const recSecondary = this.allRecommended.filter((c) => this.isTvShow(c) !== preferTv);
    orderedSources.push({ list: recPrimary });
    orderedSources.push({ list: recSecondary });
    orderedSources.push({ list: preferTv ? this.allLoadedSeries : this.allLoadedMovies });
    orderedSources.push({ list: preferTv ? this.allLoadedMovies : this.allLoadedSeries });

    const matchesPref = (c: Channel): boolean =>
      this.selectedContentPref === "all" || this.matchesContentPreference(c, this.selectedContentPref);

    const sortCandidates = (list: Channel[]): Channel[] =>
      [...list].sort((a, b) => {
        const lkDiff = (getFeedback(a) === "up" ? 0 : 1) - (getFeedback(b) === "up" ? 0 : 1);
        if (lkDiff !== 0) return lkDiff;
        const repDiff = (isRepeat(a) ? 1 : 0) - (isRepeat(b) ? 1 : 0);
        if (repDiff !== 0) return repDiff;
        const cdDiff = (isInCooldown(a) ? 1 : 0) - (isInCooldown(b) ? 1 : 0);
        if (cdDiff !== 0) return cdDiff;
        const opDiff = (isOpenedOrWatched(a) ? 1 : 0) - (isOpenedOrWatched(b) ? 1 : 0);
        if (opDiff !== 0) return opDiff;
        const ageDiff = getAge(b) - getAge(a);
        if (ageDiff !== 0) return ageDiff;
        const aRating = this.tmdbEnrichment.getEnrichmentSync(a)?.rating || 0;
        const bRating = this.tmdbEnrichment.getEnrichmentSync(b)?.rating || 0;
        return bRating - aRating;
      });

    const passes = [
      { allowFallbackMeta: false, allowRepeat: false },
      { allowFallbackMeta: false, allowRepeat: true },
      { allowFallbackMeta: true, allowRepeat: false },
      { allowFallbackMeta: true, allowRepeat: true },
    ];

    for (const pass of passes) {
      for (const source of orderedSources) {
        if (!source.list || source.list.length === 0) continue;
        const eligible = source.list.filter((c) => {
          if (!c?.id || usedChannelIds.has(c.id)) return false;
          if (this.isChannelHidden(c)) return false;
          if (!c.image || !c.image.startsWith("http")) return false;
          if (getFeedback(c) === "down") return false;
          if (!matchesPref(c)) return false;
          if (!pass.allowRepeat && isRepeat(c)) return false;
          return this.isEligibleHeroChannel(c, pass.allowFallbackMeta);
        });
        if (eligible.length === 0) continue;

        for (const cand of sortCandidates(eligible)) {
          if (isDuplicate(cand)) continue;
          if (cand.id != null && source.bucket) {
            this.heroBucketByChannelId.set(cand.id, source.bucket);
            if (source.bucket === "because_watched") {
              this.heroSelectedSeedIds.add(cand.id);
            }
          }
          return this.toHeroItem(cand, "normal", true, true);
        }
      }
    }

    return null;
  }

  private removeHeroItem(channelId?: number, backfill: boolean = false): void {
    if (channelId == null) return;
    const removedHero =
      this.masterHeroItems.find((h) => h.channel.id === channelId) ||
      this.heroItems.find((h) => h.channel.id === channelId);
    const replacement = backfill ? this.pickReplacementHeroItem(removedHero) : null;

    if (backfill && this.heroItems.length <= 1 && !replacement) {
      return;
    }

    const nextMaster = this.masterHeroItems.filter((h) => h.channel.id !== channelId);
    if (replacement) {
      nextMaster.push(replacement);
    }
    this.masterHeroItems = nextMaster;

    if (this.selectedContentPref === "all") {
      this.heroItems = this.masterHeroItems;
    } else {
      const nextVisible = this.heroItems.filter((h) => h.channel.id !== channelId);
      if (
        replacement &&
        this.matchesContentPreference(replacement.channel, this.selectedContentPref)
      ) {
        nextVisible.push(replacement);
      }
      this.heroItems = nextVisible;
    }

    if (this.heroItems.length === 0 && this.masterHeroItems.length > 0) {
      this.heroItems = [...this.masterHeroItems];
    }
    if (this.currentHeroIndex >= this.heroItems.length) {
      this.currentHeroIndex = 0;
    }

    this.discoveryState.setHeroPool(this.masterHeroItems);
    this.hydrateHeroFromSyncCache(this.currentHero, true);
    this.recordHeroShown(this.currentHero?.channel?.id);
    this.discoveryState.setActiveHero(this.currentHero?.channel?.id);
    this.preloadVisibleHeroImages();
    this.cdr.markForCheck();
  }

  private isChannelHidden(channel?: Channel | null): boolean {
    if (!channel) return false;
    if (channel.hidden) return true;
    if (channel.id != null && this.hiddenChannelIds.has(channel.id)) return true;
    if (channel.group_id != null && this.hiddenGroupIds.has(channel.group_id)) return true;
    if (this.versionMatching.isHiddenTitleOrGroup?.(channel)) return true;
    return false;
  }

  private applyHiddenIds(
    channelIds: Iterable<number>,
    groupIds: Iterable<number>,
    replaceSets: boolean = false,
  ): boolean {
    if (replaceSets) {
      this.hiddenChannelIds = new Set(channelIds);
      this.hiddenGroupIds = new Set(groupIds);
    } else {
      for (const id of channelIds) {
        if (id != null) this.hiddenChannelIds.add(id);
      }
      for (const gid of groupIds) {
        if (gid != null) this.hiddenGroupIds.add(gid);
      }
    }

    if (this.hiddenChannelIds.size === 0 && this.hiddenGroupIds.size === 0) {
      return false;
    }

    let changed = false;
    const prevHeroId = this.currentHero?.channel?.id;

    const filterHeroList = (list: HeroItem[]): HeroItem[] => {
      const next = list.filter((h) => !this.isChannelHidden(h.channel));
      if (next.length !== list.length) changed = true;
      return next;
    };

    const filterChannelList = (list: Channel[]): Channel[] => {
      const next = list.filter((c) => !this.isChannelHidden(c));
      if (next.length !== list.length) changed = true;
      return next;
    };

    this.masterHeroItems = filterHeroList(this.masterHeroItems);
    this.heroItems = filterHeroList(this.heroItems);
    this.allRecommended = filterChannelList(this.allRecommended);
    this.allLoadedMovies = filterChannelList(this.allLoadedMovies);
    this.allLoadedSeries = filterChannelList(this.allLoadedSeries);

    const nextRows: DiscoveryRow[] = [];
    for (const row of this.masterDiscoveryRows) {
      const items = filterChannelList(row.items || []);
      if (items.length === 0) {
        changed = true;
        continue;
      }
      const needsBadgeUpdate =
        row.id === "row-continue-watching" || row.id === "row-favorites";
      nextRows.push(
        needsBadgeUpdate ? { ...row, items, badge: `${items.length}` } : { ...row, items }
      );
    }
    this.masterDiscoveryRows = nextRows;

    for (const [id, ch] of this.catalogPoolById.entries()) {
      if (this.isChannelHidden(ch)) {
        this.catalogPoolById.delete(id);
        changed = true;
      }
    }
    for (const [key, list] of this.catalogPoolByNormTitle.entries()) {
      const filtered = list.filter((c) => !this.isChannelHidden(c));
      if (filtered.length !== list.length) {
        if (filtered.length === 0) this.catalogPoolByNormTitle.delete(key);
        else this.catalogPoolByNormTitle.set(key, filtered);
        changed = true;
      }
    }
    for (const [key, list] of this.catalogPoolByExactClean.entries()) {
      const filtered = list.filter((c) => !this.isChannelHidden(c));
      if (filtered.length !== list.length) {
        if (filtered.length === 0) this.catalogPoolByExactClean.delete(key);
        else this.catalogPoolByExactClean.set(key, filtered);
        changed = true;
      }
    }

    if (changed) {
      this.applyContentPreferences();
      if (this.currentHeroIndex >= this.heroItems.length) {
        this.currentHeroIndex = 0;
      }
      if (this.currentHero?.channel?.id !== prevHeroId) {
        this.discoveryState.setActiveHero(this.currentHero?.channel?.id);
        this.hydrateHeroFromSyncCache(this.currentHero, true);
        this.recordHeroShown(this.currentHero?.channel?.id);
        this.preloadVisibleHeroImages();
      }
      this.hasAnyContent = this.heroItems.length > 0 || this.discoveryRows.length > 0;
    }

    return changed;
  }

  private async syncHiddenIdsFromDb(): Promise<void> {
    try {
      const res = await this.invokeIpc<{
        channel_ids?: number[];
        group_ids?: number[];
        hidden_vod_channels?: Channel[];
      }>("get_hidden_ids");
      if (this.isDestroyed || !res) return;
      const channelIds = Array.isArray(res.channel_ids) ? res.channel_ids : [];
      const groupIds = Array.isArray(res.group_ids) ? res.group_ids : [];
      const hiddenVodChannels = Array.isArray(res.hidden_vod_channels)
        ? res.hidden_vod_channels
        : [];
      this.versionMatching.setHiddenBaseline?.(hiddenVodChannels, channelIds, groupIds);
      const changed = this.applyHiddenIds(channelIds, groupIds, true);
      if (changed) {
        this.discoveryState.removeHiddenItems(channelIds, groupIds, hiddenVodChannels);
        this.cdr.markForCheck();
      }
      if (hiddenVodChannels.length > 0 && this.versionMatching.syncSiblingVersionsForHiddenTitles) {
        void this.versionMatching.syncSiblingVersionsForHiddenTitles().then((newlyHidden) => {
          if (this.isDestroyed || !newlyHidden || newlyHidden.length === 0) return;
          const newIds = newlyHidden
            .map((c) => c.id)
            .filter((id): id is number => id != null);
          if (newIds.length > 0) {
            this.applyHiddenIds(newIds, [], false);
            this.discoveryState.removeHiddenItems(newIds, [], newlyHidden);
            this.cdr.markForCheck();
          }
        });
      }
    } catch {
      // Ignore if backend command is unavailable (e.g. unit tests)
    }
  }

  applyEnrichmentUpdate(enrichment: TmdbMediaEnrichment): void {
    if (!enrichment.providerItemId) return;

    this.cardArtworkCache.delete(enrichment.providerItemId);
    this.cwArtworkCache.delete(enrichment.providerItemId);
    this.invalidateRowCardViews();

    if (
      this.discoveryRows.some((row) =>
        row.items.some((item) => item.id === enrichment.providerItemId),
      )
    ) {
      this.cdr.markForCheck();
    }

    const cwRow = this.masterDiscoveryRows.find((r) => r.id === "row-continue-watching");
    if (cwRow && cwRow.items.length > 0 && enrichment.mediaType === "tv") {
      let cwUpdated = false;
      for (const cwItem of cwRow.items) {
        if (!this.isTvShow(cwItem)) continue;
        const cwKey = cwItem.id != null ? cwItem.id : (cwItem.url || cwItem.name);
        if (cwKey == null) continue;
        const parentSeries = this.findSeriesChannelSync(cwItem);
        const matchesSeries =
          cwItem.id === enrichment.providerItemId ||
          parentSeries?.id === enrichment.providerItemId ||
          (!!enrichment.normalizedTitle &&
            cleanMediaTitle(this.getSeriesTitle(cwItem) || cwItem.name).toLowerCase() ===
              enrichment.normalizedTitle.toLowerCase());
        if (!matchesSeries) continue;

        this.cwArtworkCache.delete(cwKey);
        this.cwTitleCache.delete(cwKey);
        if (cwItem.id != null) {
          this.cwArtworkCache.delete(cwItem.id);
          this.cwTitleCache.delete(cwItem.id);
        }
        if (this.episodeStillMap.get(cwKey) === '' || this.failedStillFetches.has(cwKey)) {
          this.episodeStillMap.delete(cwKey);
          this.failedStillFetches.delete(cwKey);
          this.resolveEpisodeStill(cwItem);
        }
        cwUpdated = true;
      }
      if (cwUpdated) {
        this.cdr.markForCheck();
      }
    }

    const matchSet = new Set<HeroItem>([
      ...this.masterHeroItems.filter((h) => h.channel.id === enrichment.providerItemId),
      ...this.heroItems.filter((h) => h.channel.id === enrichment.providerItemId),
    ]);
    const matches = Array.from(matchSet);

    for (const heroMatch of matches) {
      if (this.isBollywood(heroMatch.channel, enrichment) && (!enrichment.logoPath || enrichment.logoPath.trim() === '')) {
        this.removeHeroItem(heroMatch.channel.id);
        continue;
      }
      let snapshotImageUrl = heroMatch.imageUrl;
      let snapshotBackdropPath = heroMatch.backdropPath;
      let pendingUpgradePath: string | undefined;
      if (enrichment.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION) {
        const candidates = this.getHeroBackdropCandidates(enrichment);
        if (candidates.length > 0) {
          const chosenPath =
            heroMatch.backdropPath && candidates.includes(heroMatch.backdropPath)
              ? heroMatch.backdropPath
              : this.pickRotatedHeroBackdropPath(enrichment, false);
          if (chosenPath) {
            heroMatch.backdropPath = chosenPath;
            snapshotBackdropPath = chosenPath;
            const fastBd = this.resolveHeroBackdropUrl(chosenPath, 'w1280');
            const origBd = this.resolveHeroBackdropUrl(chosenPath, 'original');
            if (fastBd) {
              snapshotImageUrl = fastBd;
              if (heroMatch.imageUrl !== origBd) {
                heroMatch.imageUrl = fastBd;
              }
            }
            pendingUpgradePath = chosenPath;
          }
        } else {
          heroMatch.backdropPath = undefined;
          heroMatch.imageUrl = undefined;
          snapshotBackdropPath = undefined;
          snapshotImageUrl = undefined;
        }
      } else if (enrichment.backdropPath && !heroMatch.imageUrl) {
        const bd = this.resolveHeroBackdropUrl(enrichment.backdropPath, 'w1280');
        if (bd) {
          heroMatch.imageUrl = bd;
          snapshotImageUrl = bd;
        }
      }
      let pendingLogoUrl: string | undefined;
      if (enrichment.logoPath && enrichment.logoVersion === CURRENT_LOGO_ALGO_VERSION) {
        const nextLogoUrl = getTmdbLogoUrl(enrichment.logoPath, 'w500');
        if (nextLogoUrl && !this.failedHeroLogoUrls.has(nextLogoUrl)) {
          pendingLogoUrl = nextLogoUrl;
          if (this.decodedHeroLogoUrls.has(nextLogoUrl)) {
            heroMatch.logoUrl = nextLogoUrl;
          } else {
            this.applyHeroLogoWhenDecoded(heroMatch, nextLogoUrl, true);
          }
        } else if (nextLogoUrl && this.failedHeroLogoUrls.has(nextLogoUrl)) {
          heroMatch.logoUrl = undefined;
        }
      } else {
        heroMatch.logoUrl = undefined;
      }

      if (heroMatch.channel?.id === this.currentHero?.channel?.id && pendingUpgradePath) {
        this.scheduleHeroOriginalUpgrade(heroMatch, pendingUpgradePath, pendingLogoUrl);
      }
      if (enrichment.overview) {
        heroMatch.description = enrichment.overview;
      }
      if (enrichment.releaseYear) {
        heroMatch.year = enrichment.releaseYear;
      }
      if (enrichment.genres && enrichment.genres.length > 0) {
        heroMatch.genre = enrichment.genres[0];
      }
      if (enrichment.rating) {
        heroMatch.rating = enrichment.rating;
      }
      heroMatch.contentRating = enrichment.contentRating;

      if (heroMatch.channel?.id) {
        this.discoveryState.updateHeroItemMetadata(heroMatch.channel.id, {
          logoUrl: heroMatch.logoUrl,
          backdropPath: snapshotBackdropPath,
          imageUrl: snapshotImageUrl,
          description: heroMatch.description,
          contentRating: heroMatch.contentRating,
        });
      }
    }

    if (this.currentHero && matches.some((h) => h.channel.id === this.currentHero?.channel.id)) {
      if (this.currentHero.imageUrl) {
        this.markHeroReadyAfterDecode(this.currentHero.imageUrl);
      }
      this.cdr.markForCheck();
    }
  }

  onHeroLogoError(hero?: HeroItem): void {
    if (!hero) return;
    if (hero.logoUrl) {
      this.failedHeroLogoUrls.add(hero.logoUrl);
      this.decodedHeroLogoUrls.delete(hero.logoUrl);
    }
    hero.logoUrl = undefined;
    if (hero.channel?.id) {
      this.discoveryState.updateHeroItemMetadata(hero.channel.id, { logoUrl: undefined });
    }
    if (this.isBollywood(hero.channel)) {
      this.removeHeroItem(hero.channel.id);
    }
  }

  getCardArtwork(channel: Channel): string | undefined {
    if (!channel) return undefined;
    const key = channel.id != null ? channel.id : (channel.url || channel.name);
    if (key != null) {
      const cached = this.cardArtworkCache.get(key);
      if (cached !== undefined) return cached;
    }

    let art: string | undefined;
    const cachedTmdb = this.tmdbEnrichment.getEnrichmentSync(channel);
    if (cachedTmdb?.posterPath) {
      const poster = getTmdbPosterUrl(cachedTmdb.posterPath, 'w500');
      if (poster) art = poster;
    }
    if (!art && channel.image) {
      art = channel.image;
    }

    // For episodes, fall back to parent series image if available
    if (!art && this.isTvShow(channel) && channel.series_id != null) {
      const sMatch =
        this.seriesLookupMap.get(`${channel.source_id}_${channel.series_id}`) ||
        this.seriesLookupMap.get(String(channel.series_id));
      if (sMatch?.image) {
        art = sMatch.image;
      } else if (this.loadedSeries && this.loadedSeries.length > 0) {
        const sMatchLinear = this.loadedSeries.find(
          (s) =>
            (channel.source_id == null || s.source_id === channel.source_id) &&
            (s.url === String(channel.series_id) || s.id === channel.series_id)
        );
        if (sMatchLinear?.image) art = sMatchLinear.image;
      }
    }

    if (key != null) {
      this.cardArtworkCache.set(key, art);
    }
    return art;
  }

  private findSeriesChannelSync(channel: Channel): Channel | undefined {
    if (channel.series_id == null) return undefined;
    const mapMatch =
      this.seriesLookupMap.get(`${channel.source_id}_${channel.series_id}`) ||
      this.seriesLookupMap.get(String(channel.series_id));
    if (mapMatch) return mapMatch;

    if (this.loadedSeries && this.loadedSeries.length > 0) {
      return this.loadedSeries.find(
        (s) =>
          (channel.source_id == null || s.source_id === channel.source_id) &&
          (s.url === String(channel.series_id) || s.id === channel.series_id)
      );
    }
    return undefined;
  }

  private resolveContinueWatchingStillFromPath(
    key: number | string,
    channelId: number | undefined,
    stillPath: string,
  ): string | undefined {
    const originalUrl = getTmdbStillUrl(stillPath, 'original');
    const fastUrl = getTmdbStillUrl(stillPath, 'w300') || originalUrl;
    if (!fastUrl) return undefined;

    if (originalUrl && this.decodedOriginalUrls.has(originalUrl)) {
      this.episodeStillMap.set(key, originalUrl);
      this.cwArtworkCache.set(key, originalUrl);
      if (channelId != null) {
        this.episodeStillMap.set(channelId, originalUrl);
        this.cwArtworkCache.set(channelId, originalUrl);
      }
      return originalUrl;
    }

    this.episodeStillMap.set(key, fastUrl);
    this.cwArtworkCache.set(key, fastUrl);
    if (channelId != null) {
      this.episodeStillMap.set(channelId, fastUrl);
      this.cwArtworkCache.set(channelId, fastUrl);
    }
    if (originalUrl && originalUrl !== fastUrl) {
      this.upgradeContinueWatchingStillToOriginal(key, channelId, originalUrl);
    }
    return fastUrl;
  }

  /**
   * Speed-first progressive upgrade for Continue Watching episode cards:
   * paints w300 immediately and swaps to TMDB 'original' once decoded.
   */
  private upgradeContinueWatchingStillToOriginal(
    key: number | string,
    channelId: number | undefined,
    originalUrl: string,
  ): void {
    if (!originalUrl || typeof Image === 'undefined') return;
    if (this.isDestroyed || this.isPageInactive() || this.isImageBroken(channelId)) return;

    if (this.decodedOriginalUrls.has(originalUrl)) {
      this.episodeStillMap.set(key, originalUrl);
      this.cwArtworkCache.set(key, originalUrl);
      if (channelId != null) {
        this.episodeStillMap.set(channelId, originalUrl);
        this.cwArtworkCache.set(channelId, originalUrl);
      }
      this.invalidateRowCardViews();
      this.cdr.markForCheck();
      return;
    }

    if (this.cwOriginalUpgradeUrls.has(originalUrl)) return;
    this.cwOriginalUpgradeUrls.add(originalUrl);

    const img = new Image();
    this.preloadedImages.add(img);
    const onReady = () => {
      this.preloadedImages.delete(img);
      this.cwOriginalUpgradeUrls.delete(originalUrl);
      this.decodedOriginalUrls.add(originalUrl);
      if (this.isDestroyed || this.isImageBroken(channelId)) return;

      this.episodeStillMap.set(key, originalUrl);
      this.cwArtworkCache.set(key, originalUrl);
      if (channelId != null) {
        this.episodeStillMap.set(channelId, originalUrl);
        this.cwArtworkCache.set(channelId, originalUrl);
      }
      this.invalidateRowCardViews();
      this.cdr.markForCheck();
    };
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(onReady, onReady);
      } else {
        onReady();
      }
    };
    img.onerror = () => {
      this.preloadedImages.delete(img);
      this.cwOriginalUpgradeUrls.delete(originalUrl);
    };
    img.src = originalUrl;
  }

  getContinueWatchingArtwork(channel: Channel): string | undefined {
    if (!channel) return undefined;
    const key = channel.id != null ? channel.id : (channel.url || channel.name);
    if (key != null) {
      const cached = this.cwArtworkCache.get(key);
      if (cached !== undefined) return cached;
    }

    if (this.isTvShow(channel)) {
      // 1. Check if episode still is already resolved in episodeStillMap
      if (key != null && this.episodeStillMap.has(key)) {
        const still = this.episodeStillMap.get(key);
        if (still) {
          this.cwArtworkCache.set(key, still);
          return still;
        }
      }

      // 2. Check synchronous hot memory cache (paint w300 immediately, upgrade to original)
      const coords = this.getEpisodeCoordinates(channel);
      if (coords.seasonNum >= 0 && coords.episodeNum > 0) {
        const syncTmdbId = this.getTmdbIdSync(channel);
        if (syncTmdbId) {
          const stillPath = this.tmdbEnrichment.getEpisodeStillPathSync?.(
            syncTmdbId,
            coords.seasonNum,
            coords.episodeNum
          );
          if (stillPath && key != null) {
            return this.resolveContinueWatchingStillFromPath(key, channel.id, stillPath);
          }
          const syncStill = this.tmdbEnrichment.getEpisodeStillSync(
            syncTmdbId,
            coords.seasonNum,
            coords.episodeNum,
            'w300'
          );
          if (syncStill) {
            if (key != null) {
              this.episodeStillMap.set(key, syncStill);
              this.cwArtworkCache.set(key, syncStill);
            }
            return syncStill;
          }
        }
      }

      // 3. Fallback series artwork while waiting or if still unavailable
      const fallbackArt = this.getContinueWatchingTvFallbackArtwork(channel);

      // If already failed or no still available on TMDB, cache fallback and return
      if (key != null && (this.failedStillFetches.has(key) || this.episodeStillMap.get(key) === '')) {
        this.cwArtworkCache.set(key, fallbackArt);
        return fallbackArt;
      }

      // 4. Trigger background resolution if not already in-flight
      if (key != null && !this.inFlightStillFetches.has(key)) {
        this.resolveEpisodeStill(channel);
      }

      // Return fallback while in-flight without setting cwArtworkCache
      return fallbackArt;
    } else {
      // For movies in landscape, prefer high-res TMDB backdrop if available
      let art: string | undefined;
      const cachedTmdb = this.tmdbEnrichment.getEnrichmentSync(channel);
      const movieBd =
        cachedTmdb?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION && cachedTmdb.heroBackdropPath
          ? cachedTmdb.heroBackdropPath
          : cachedTmdb?.backdropPath;
      if (movieBd) {
        art = getTmdbBackdropUrl(movieBd, 'w780');
      }
      if (!art) {
        art = this.getCardArtwork(channel) || channel.image;
      }
      if (key != null) {
        this.cwArtworkCache.set(key, art);
      }
      return art;
    }
  }

  private getContinueWatchingTvFallbackArtwork(channel: Channel): string | undefined {
    const sMatch = this.findSeriesChannelSync(channel);

    // 1. Prefer 16:9 landscape TMDB backdrop (matching Continue Watching movies)
    const seriesTmdb = sMatch ? this.tmdbEnrichment.getEnrichmentSync(sMatch) : undefined;
    const channelTmdb = this.tmdbEnrichment.getEnrichmentSync(channel);
    const preferredSeriesBd =
      seriesTmdb?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION && seriesTmdb.heroBackdropPath
        ? seriesTmdb.heroBackdropPath
        : seriesTmdb?.backdropPath;
    if (preferredSeriesBd) {
      const bd = getTmdbBackdropUrl(preferredSeriesBd, 'w780');
      if (bd) return bd;
    }

    const preferredChannelBd =
      channelTmdb?.heroBackdropVersion === CURRENT_HERO_BACKDROP_ALGO_VERSION && channelTmdb.heroBackdropPath
        ? channelTmdb.heroBackdropPath
        : channelTmdb?.backdropPath;
    if (preferredChannelBd) {
      const bd = getTmdbBackdropUrl(preferredChannelBd, 'w780');
      if (bd) return bd;
    }

    // 2. Fall back to parent series poster / provider artwork only when no 16:9 backdrop exists
    if (sMatch) {
      const sArt = this.getCardArtwork(sMatch) || sMatch.image;
      if (sArt) return sArt;
    }
    if (channelTmdb?.posterPath) {
      const p = getTmdbPosterUrl(channelTmdb.posterPath, 'w500');
      if (p) return p;
    }
    return this.getCardArtwork(channel) || channel.image;
  }

  private getTmdbIdSync(channel: Channel): number | undefined {
    const channelCached = this.tmdbEnrichment.getEnrichmentSync(channel);
    if (channelCached?.tmdbId) return channelCached.tmdbId;

    if (channel.id != null && this.cwTmdbIdByChannelId.has(channel.id)) {
      return this.cwTmdbIdByChannelId.get(channel.id);
    }

    const sMatch = this.findSeriesChannelSync(channel);
    if (sMatch) {
      const sCached = this.tmdbEnrichment.getEnrichmentSync(sMatch);
      if (sCached?.tmdbId) return sCached.tmdbId;
    }
    return undefined;
  }

  private resolveRawEpisodeCoordinates(channel: Channel): { seasonNum: number; episodeNum: number } {
    let seasonNum = 0;
    const rawName = channel.name || "";
    const chAny = channel as any;

    if (channel.season_id != null && this.seasonNumCache.has(channel.season_id)) {
      seasonNum = this.seasonNumCache.get(channel.season_id)!;
    }

    if (seasonNum <= 0) {
      seasonNum = this.extractSeasonNumber(rawName, 0);
    }

    if (seasonNum <= 0) {
      if (chAny?.seasonNum != null && chAny.seasonNum > 0 && chAny.seasonNum !== channel.season_id) {
        seasonNum = Number(chAny.seasonNum);
      } else if (chAny?.season_number != null && chAny.season_number > 0 && chAny.season_number !== channel.season_id) {
        seasonNum = Number(chAny.season_number);
      } else if (chAny?.season != null && !isNaN(Number(chAny.season)) && Number(chAny.season) > 0 && Number(chAny.season) !== channel.season_id) {
        seasonNum = Number(chAny.season);
      }
    }

    let episodeNum = 0;
    if (channel.episode_num != null && channel.episode_num > 0) {
      episodeNum = channel.episode_num;
    } else if (chAny?.episodeNum != null && chAny.episodeNum > 0) {
      episodeNum = Number(chAny.episodeNum);
    } else if (chAny?.episode_number != null && chAny.episode_number > 0) {
      episodeNum = Number(chAny.episode_number);
    } else {
      episodeNum = this.extractEpisodeNumber(rawName, 0);
    }

    return { seasonNum, episodeNum };
  }

  getEpisodeCoordinates(channel: Channel): { seasonNum: number; episodeNum: number } {
    const { seasonNum, episodeNum } = this.resolveRawEpisodeCoordinates(channel);
    return { seasonNum: seasonNum > 0 ? seasonNum : 1, episodeNum };
  }

  private invalidateCwTitleAfterMetadata(key: number | string, channelId?: number): void {
    this.cwTitleCache.delete(key);
    if (channelId != null) {
      this.cwTitleCache.delete(channelId);
    }
    this.invalidateRowCardViews();
  }

  async resolveEpisodeStill(channel: Channel): Promise<void> {
    if (!channel || !this.isTvShow(channel)) return;
    const key = channel.id != null ? channel.id : (channel.url || channel.name);
    if (key == null) return;

    if (
      this.episodeStillMap.has(key) ||
      this.inFlightStillFetches.has(key) ||
      this.failedStillFetches.has(key)
    ) {
      return;
    }

    if (!this.tmdbConfig.isEnabled()) {
      const fallbackArt = this.getContinueWatchingTvFallbackArtwork(channel);
      this.cwArtworkCache.set(key, fallbackArt);
      return;
    }

    this.inFlightStillFetches.add(key);
    try {
      const coords = this.getEpisodeCoordinates(channel);
      const seasonNum = coords.seasonNum;
      const epNum = coords.episodeNum;

      if (epNum <= 0) {
        this.failedStillFetches.add(key);
        this.episodeStillMap.set(key, '');
        const fallbackArt = this.getContinueWatchingTvFallbackArtwork(channel);
        this.cwArtworkCache.set(key, fallbackArt);
        return;
      }

      // 1. Resolve TMDB ID: first synchronous check, then parent series, then channel
      let tmdbId = this.getTmdbIdSync(channel);

      if (!tmdbId) {
        const seriesChannel = await this.resolveSeriesChannel(channel);
        if (seriesChannel) {
          const seriesCached = this.tmdbEnrichment.getEnrichmentSync(seriesChannel);
          if (seriesCached?.tmdbId) {
            tmdbId = seriesCached.tmdbId;
          } else {
            const enrichedSeries = await this.tmdbEnrichment.getEnrichment(
              seriesChannel,
              true,
              'high'
            );
            if (enrichedSeries?.tmdbId) {
              tmdbId = enrichedSeries.tmdbId;
            }
          }
        }
      }

      if (!tmdbId) {
        const enrichedChannel = await this.tmdbEnrichment.getEnrichment(
          channel,
          true,
          'high'
        );
        if (enrichedChannel?.tmdbId) {
          tmdbId = enrichedChannel.tmdbId;
        }
      }

      if (tmdbId && seasonNum >= 0 && epNum > 0) {
        const stillPath = this.tmdbEnrichment.getEpisodeStillPath
          ? await this.tmdbEnrichment.getEpisodeStillPath(tmdbId, seasonNum, epNum)
          : undefined;
        if (stillPath) {
          this.resolveContinueWatchingStillFromPath(key, channel.id, stillPath);
          this.invalidateCwTitleAfterMetadata(key, channel.id);
          this.cdr.markForCheck();
          return;
        }
        const stillUrl = await this.tmdbEnrichment.getEpisodeStill(
          tmdbId,
          seasonNum,
          epNum,
          'original'
        );
        if (stillUrl) {
          this.episodeStillMap.set(key, stillUrl);
          if (channel.id != null) {
            this.episodeStillMap.set(channel.id, stillUrl);
          }
          this.cwArtworkCache.set(key, stillUrl);
          if (channel.id != null) {
            this.cwArtworkCache.set(channel.id, stillUrl);
          }
          this.invalidateCwTitleAfterMetadata(key, channel.id);
          this.cdr.markForCheck();
          return;
        }
      }

      // No still found on TMDB: cache fallback to prevent repeated API calls
      this.failedStillFetches.add(key);
      this.episodeStillMap.set(key, '');
      const fallbackArt = this.getContinueWatchingTvFallbackArtwork(channel);
      this.cwArtworkCache.set(key, fallbackArt);
      this.invalidateCwTitleAfterMetadata(key, channel.id);
      this.cdr.markForCheck();
    } catch (e) {
      console.warn("Failed to resolve episode still for CW card:", e);
      this.failedStillFetches.add(key);
      this.episodeStillMap.set(key, '');
      const fallbackArt = this.getContinueWatchingTvFallbackArtwork(channel);
      this.cwArtworkCache.set(key, fallbackArt);
    } finally {
      this.inFlightStillFetches.delete(key);
    }
  }

  extractSeasonNumber(rawName?: string, fallback: number = 1): number {
    if (!rawName) return fallback;
    const match =
      rawName.match(/\b(?:s|season\s*|series\s*)(\d{1,2})[\s._-]*(?:e|ep|episode|\b)/i) ||
      rawName.match(/\b(\d{1,2})x\d{1,2}\b/i) ||
      rawName.match(/\b(?:season|series)\s*(\d{1,2})\b/i);
    if (match) {
      const parsed = parseInt(match[1], 10);
      if (!isNaN(parsed) && parsed >= 0) return parsed;
    }
    return fallback;
  }

  extractEpisodeNumber(rawName?: string, fallback: number = 1): number {
    if (!rawName) return fallback;
    const combined = rawName.match(/\b(?:s|season\s*)\d{1,2}[\s._-]*(?:e|ep|episode)[\s._-]*(\d{1,3})\b/i);
    if (combined) {
      const parsed = parseInt(combined[1], 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    const match =
      rawName.match(/(?:^|[^a-zA-Z0-9])(?:e|ep|episode)[\s._-]*(\d{1,3})\b/i) ||
      rawName.match(/\b\d{1,2}x(\d{1,3})\b/i);
    if (match) {
      const parsed = parseInt(match[1], 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return fallback;
  }

  getEpisodeLabel(channel: Channel): string | undefined {
    if (!this.isTvShow(channel)) return undefined;
    const coords = this.getEpisodeCoordinates(channel);
    const sn = coords.seasonNum;
    const ep = coords.episodeNum;
    if (sn != null && ep != null && ep > 0) {
      return `S${sn} • E${ep}`;
    }
    if (ep != null && ep > 0) {
      return `Episode ${ep}`;
    }
    return undefined;
  }

  private hasDbProgressState(entry?: ContinueWatchingEntry): boolean {
    return Boolean(
      entry &&
        (entry.completed ||
          entry.position_sec > 0 ||
          entry.duration_sec > 0 ||
          entry.progress_percent > 0)
    );
  }

  private computeDbProgressPercent(entry: ContinueWatchingEntry): number {
    if (entry.completed) return 100;
    if (Number.isFinite(entry.progress_percent) && entry.progress_percent > 0) {
      return Math.min(100, Math.max(1, Math.round(entry.progress_percent)));
    }
    if (
      Number.isFinite(entry.duration_sec) &&
      entry.duration_sec > 0 &&
      Number.isFinite(entry.position_sec) &&
      entry.position_sec > 0
    ) {
      return Math.min(
        100,
        Math.max(1, Math.round((entry.position_sec / entry.duration_sec) * 100))
      );
    }
    return 0;
  }

  private isDbEntryCompleted(entry: ContinueWatchingEntry, isEpisode: boolean): boolean {
    if (entry.completed) return true;
    const threshold = isEpisode ? 90 : 95;
    const ratio = isEpisode ? 0.9 : 0.95;
    if (Number.isFinite(entry.progress_percent) && entry.progress_percent >= threshold) {
      return true;
    }
    if (entry.duration_sec > 0 && entry.position_sec > 0) {
      if (entry.duration_sec > 30 && entry.position_sec >= entry.duration_sec - 30) {
        return true;
      }
      if (entry.position_sec / entry.duration_sec >= ratio) {
        return true;
      }
    }
    return false;
  }

  private isCwEpisodeCompleted(channel?: Channel): boolean {
    if (!channel) return false;
    const db = channel.id != null ? this.cwProgressByChannelId.get(channel.id) : undefined;
    if (this.hasDbProgressState(db)) {
      return this.isDbEntryCompleted(db!, true);
    }
    if (db != null) {
      // DB record has only a timestamp without saved progress metrics; avoid overriding newer DB state
      const legacy = channel.id != null ? this.readLegacyStoreEntry(channel.id) : null;
      if (
        legacy &&
        db.updated_at > 0 &&
        legacy.updatedAtSec != null &&
        legacy.updatedAtSec < db.updated_at
      ) {
        return false;
      }
    }
    return this.embeddedPlayer.isEpisodeCompleted(channel);
  }

  private isCwMovieCompleted(channel?: Channel, alternateIds: number[] = []): boolean {
    if (!channel && alternateIds.length === 0) return false;
    const primaryId = channel?.id;
    const primaryDb = primaryId != null ? this.cwProgressByChannelId.get(primaryId) : undefined;

    if (this.hasDbProgressState(primaryDb)) {
      if (this.isDbEntryCompleted(primaryDb!, false)) return true;
      // Only let an alternate catalog version override as completed if its DB record is newer
      for (const altId of alternateIds) {
        if (altId === primaryId) continue;
        const altDb = this.cwProgressByChannelId.get(altId);
        if (
          this.hasDbProgressState(altDb) &&
          this.isDbEntryCompleted(altDb!, false) &&
          altDb!.updated_at > primaryDb!.updated_at
        ) {
          return true;
        }
      }
      return false;
    }

    let anyDbState = primaryDb != null;
    for (const altId of alternateIds) {
      const altDb = this.cwProgressByChannelId.get(altId);
      if (altDb != null) anyDbState = true;
      if (this.hasDbProgressState(altDb)) {
        if (this.isDbEntryCompleted(altDb!, false)) return true;
        return false;
      }
    }

    if (anyDbState && primaryId != null) {
      const legacy = this.readLegacyStoreEntry(primaryId);
      if (
        legacy &&
        primaryDb &&
        primaryDb.updated_at > 0 &&
        legacy.updatedAtSec != null &&
        legacy.updatedAtSec < primaryDb.updated_at
      ) {
        return false;
      }
    }

    return this.embeddedPlayer.isMovieCompleted(channel, undefined, alternateIds);
  }

  private readLegacyStoreEntry(id: number): {
    pct: number;
    time: number;
    dur: number;
    completed: boolean;
    updatedAtSec?: number;
  } | null {
    try {
      const now = Date.now();
      if (!this.cachedWatchProgressStore || now - this.lastWatchProgressReadTime > 2000) {
        const storeRaw = localStorage.getItem("fred_tv_watch_progress");
        this.cachedWatchProgressStore = storeRaw ? JSON.parse(storeRaw) : {};
        this.lastWatchProgressReadTime = now;
      }
      const entry = this.cachedWatchProgressStore?.[id];
      if (entry == null) return null;
      if (typeof entry === "number") {
        if (!Number.isFinite(entry) || entry <= 0) return null;
        return { pct: Math.min(100, Math.round(entry)), time: 0, dur: 0, completed: false };
      }
      if (typeof entry !== "object") return null;
      const t = Number(entry.time);
      const d = Number(entry.duration);
      const p = Number(entry.percent);
      const rawTs = Number(entry.updatedAt);
      const updatedAtSec =
        Number.isFinite(rawTs) && rawTs > 0
          ? rawTs > 1e11
            ? Math.floor(rawTs / 1000)
            : Math.floor(rawTs)
          : undefined;
      const time = Number.isFinite(t) && t > 0 ? t : 0;
      const dur = Number.isFinite(d) && d > 0 ? d : 0;
      const pct =
        Number.isFinite(p) && p > 0
          ? p
          : dur > 0 && time > 0
            ? (time / dur) * 100
            : 0;
      return {
        pct: pct > 0 ? Math.min(100, Math.max(1, Math.round(pct))) : 0,
        time,
        dur,
        completed: entry.completed === true,
        updatedAtSec,
      };
    } catch {
      return null;
    }
  }

  private syncLegacyEntryIfMissingInDb(
    id: number,
    channel: Channel | undefined,
    legacy: { pct: number; time: number; dur: number; completed: boolean; updatedAtSec?: number }
  ): void {
    if (this.cwSyncedLegacyIds.has(id)) return;
    if (legacy.time <= 5 && legacy.dur <= 0 && !legacy.completed) return;
    this.cwSyncedLegacyIds.add(id);
    const tmdbId = channel ? this.getTmdbIdSync(channel) : undefined;
    void this.invokeIpc("upsert_watch_progress", {
      payload: {
        channel_id: id,
        position_sec: legacy.time,
        duration_sec: legacy.dur,
        progress_percent: legacy.pct,
        completed: legacy.completed,
        tmdb_id: tmdbId ?? null,
        updated_at: legacy.updatedAtSec ?? null,
      },
    }).catch(() => {});
  }

  private syncNextEpisodeToWatchHistory(
    rep: Channel,
    nextEp: Channel | null
  ): void {
    if (!rep?.id || !nextEp?.id) return;
    const db = this.cwProgressByChannelId.get(rep.id);
    if (!db) return;
    const nextSeasonNum =
      (nextEp as any).seasonNum ?? this.extractSeasonNumber(nextEp.name, 0);
    const nextEpNum =
      nextEp.episode_num ?? this.extractEpisodeNumber(nextEp.name, 0);
    const tmdbId = this.getTmdbIdSync(rep);
    void this.invokeIpc("upsert_watch_progress", {
      payload: {
        channel_id: rep.id,
        position_sec: db.position_sec,
        duration_sec: db.duration_sec,
        progress_percent: db.progress_percent,
        completed: true,
        tmdb_id: tmdbId ?? db.tmdb_id ?? null,
        next_ep_channel_id: nextEp.id,
        next_ep_stream_id: nextEp.stream_id ?? null,
        next_ep_season_number: nextSeasonNum > 0 ? nextSeasonNum : null,
        next_ep_episode_number: nextEpNum > 0 ? nextEpNum : null,
      },
    }).catch(() => {});
  }

  getWatchProgress(channel: Channel): number {
    if (!channel || channel.id == null) return 0;
    const memo = this.cwProgressPctCache.get(channel.id);
    if (memo !== undefined) return memo;

    const chAny = channel as any;
    if (chAny.progress != null && chAny.duration != null && chAny.duration > 0) {
      const pct = Math.min(
        100,
        Math.max(0, Math.round((chAny.progress / chAny.duration) * 100))
      );
      this.cwProgressPctCache.set(channel.id, pct);
      return pct;
    }
    if (
      chAny.progress_percent != null &&
      !isNaN(chAny.progress_percent) &&
      chAny.progress_percent > 0
    ) {
      const pct = Math.min(100, Math.max(0, Math.round(chAny.progress_percent)));
      this.cwProgressPctCache.set(channel.id, pct);
      return pct;
    }

    const idsToCheck = [channel.id];
    if (!this.isTvShow(channel) && this.groupedHistoryIds.has(channel.id)) {
      const grouped = this.groupedHistoryIds.get(channel.id) || [];
      for (const gId of grouped) {
        if (!idsToCheck.includes(gId)) idsToCheck.push(gId);
      }
    }

    const primaryDb = this.cwProgressByChannelId.get(channel.id);
    if (this.hasDbProgressState(primaryDb)) {
      const pct = this.computeDbProgressPercent(primaryDb!);
      this.cwProgressPctCache.set(channel.id, pct);
      return pct;
    }

    for (const id of idsToCheck) {
      const dbEntry = this.cwProgressByChannelId.get(id);
      if (this.hasDbProgressState(dbEntry)) {
        const pct = this.computeDbProgressPercent(dbEntry!);
        this.cwProgressPctCache.set(channel.id, pct);
        return pct;
      }
    }

    // Legacy localStorage fallback only when authoritative watch_history has no progress
    for (const id of idsToCheck) {
      const legacy = this.readLegacyStoreEntry(id);
      if (legacy) {
        const dbMeta = this.cwProgressByChannelId.get(id);
        if (
          dbMeta &&
          dbMeta.updated_at > 0 &&
          legacy.updatedAtSec != null &&
          legacy.updatedAtSec < dbMeta.updated_at
        ) {
          continue;
        }
        if (legacy.pct > 0) {
          if (dbMeta) {
            this.syncLegacyEntryIfMissingInDb(id, id === channel.id ? channel : undefined, legacy);
          }
          this.cwProgressPctCache.set(channel.id, legacy.pct);
          return legacy.pct;
        }
      }
    }

    this.cwProgressPctCache.set(channel.id, 0);
    return 0;
  }

  private hasMeaningfulWatchProgress(channel: Channel, alternateIds: number[] = []): boolean {
    if (channel?.id == null) return false;
    const ids = [channel.id, ...alternateIds];
    let coveredByDb = false;

    for (const id of ids) {
      const dbEntry = this.cwProgressByChannelId.get(id);
      if (this.hasDbProgressState(dbEntry)) {
        coveredByDb = true;
        if (
          dbEntry!.position_sec > 5 ||
          this.computeDbProgressPercent(dbEntry!) > 0
        ) {
          return true;
        }
      }
    }

    if (coveredByDb) {
      return false;
    }

    if (this.getWatchProgress(channel) > 0) return true;

    for (const id of ids) {
      const legacy = this.readLegacyStoreEntry(id);
      if (!legacy) continue;
      const dbMeta = this.cwProgressByChannelId.get(id);
      if (
        dbMeta &&
        dbMeta.updated_at > 0 &&
        legacy.updatedAtSec != null &&
        legacy.updatedAtSec < dbMeta.updated_at
      ) {
        continue;
      }
      if (legacy.time > 5) {
        if (dbMeta) {
          this.syncLegacyEntryIfMissingInDb(id, id === channel.id ? channel : undefined, legacy);
        }
        return true;
      }
    }

    return false;
  }

  getCardYear(channel: Channel): string | undefined {
    if (!channel) return undefined;
    const parentSeries =
      this.isTvShow(channel) && channel.series_id != null
        ? this.findSeriesChannelSync(channel)
        : undefined;
    const target = parentSeries || channel;
    const cached =
      this.tmdbEnrichment.getEnrichmentSync(target) ||
      (target !== channel ? this.tmdbEnrichment.getEnrichmentSync(channel) : undefined);
    return (
      extractYear(channel.name) ||
      (target !== channel ? extractYear(target.name) : undefined) ||
      cached?.releaseYear
    );
  }

  enqueueVisibleCardsEnrichment(): void {
    if (!this.tmdbConfig.isEnabled()) return;
    const candidates = this.discoveryRows.slice(0, 2);
    for (const row of candidates) {
      for (const item of row.items.slice(0, 10)) {
        this.tmdbEnrichment.enqueue(item, 'normal');
      }
    }
  }

  onImageError(channelId?: number) {
    if (channelId) {
      this.imageErrorSet.add(channelId);
      this.invalidateRowCardViews();
      this.cdr.markForCheck();
    }
  }

  isImageBroken(channelId?: number): boolean {
    return channelId ? this.imageErrorSet.has(channelId) : true;
  }

  async onPlayCardClick(channel: Channel, rowId: string | undefined, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (rowId === 'row-continue-watching') {
      this.resume.emit(channel);
      return;
    }
    await this.embeddedPlayer.playMediaDirectly(channel);
  }

  private isTvRow(rowId?: string): boolean {
    return (
      rowId === 'row-trending-series' ||
      rowId === 'row-popular-series' ||
      rowId === 'row-korean-series'
    );
  }

  private async findSeriesCounterpart(channel: Channel): Promise<Channel | undefined> {
    const clean = this.getCleanTitleForChannel(channel);
    if (!clean || clean === 'Untitled') return undefined;
    const targetNorm = this.versionMatching.normalizeNumberTokens(
      normalizeForComparison(clean),
    );
    if (!targetNorm) return undefined;

    const indexed = [
      ...(this.catalogPoolByNormTitle.get(targetNorm) || []),
      ...(this.catalogPoolByExactClean.get(clean.toLowerCase()) || []),
      ...(this.loadedSeries || []),
      ...(this.allLoadedSeries || []),
    ];
    const localMatch = indexed.find(
      (s) =>
        this.isValidCatalogMatch(s, true) &&
        this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(cleanMediaTitle(s.name)),
        ) === targetNorm,
    );
    if (localMatch) return localMatch;

    try {
      const sourceIds = channel.source_id
        ? [channel.source_id]
        : Array.from(this.memory.Sources.keys());
      if (sourceIds.length === 0) return undefined;
      const results = await this.invokeIpc<Channel[]>('search', {
        filters: {
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.serie],
          query: clean,
          use_keywords: false,
          page: 1,
          sort: SortType.alphabeticalAscending,
        },
      });
      return (results || []).find(
        (s) =>
          this.isValidCatalogMatch(s, true) &&
          this.versionMatching.normalizeNumberTokens(
            normalizeForComparison(cleanMediaTitle(s.name)),
          ) === targetNorm,
      );
    } catch {
      return undefined;
    }
  }

  async handleCardClick(channel: Channel, rowId?: string): Promise<void> {
    if (rowId === 'row-continue-watching') {
      if (this.isTvShow(channel)) {
        let seriesChannel: Channel | undefined;
        if (channel.media_type === MediaType.serie && !this.isEpisodeChannel(channel)) {
          seriesChannel = channel;
        } else {
          const sTitle = this.getSeriesTitle(channel);
          if (channel.series_id != null) {
            const key = `${channel.source_id}_${channel.series_id}`;
            seriesChannel = this.seriesLookupMap.get(key) || this.seriesLookupMap.get(String(channel.series_id));
            if (!seriesChannel && this.loadedSeries) {
              seriesChannel = this.loadedSeries.find(
                (s) =>
                  (channel.source_id == null || s.source_id === channel.source_id) &&
                  (s.url === String(channel.series_id) || s.id === channel.series_id)
              );
            }
          }
          if (!seriesChannel) {
            seriesChannel = {
              ...channel,
              name: sTitle,
              media_type: MediaType.serie,
              id: channel.series_id || channel.id,
              url: channel.series_id ? String(channel.series_id) : channel.url,
            };
          }
        }
        this.tvDetailService.openTvDetail(seriesChannel);
        return;
      } else if (channel.media_type === MediaType.movie) {
        this.movieDetailService.openMovieDetail(channel);
        return;
      } else {
        this.resume.emit(channel);
        return;
      }
    }

    if (this.isTvShow(channel)) {
      if (channel.media_type === MediaType.serie && !this.isEpisodeChannel(channel)) {
        this.tvDetailService.openTvDetail(channel);
      } else {
        const seriesChannel = await this.resolveSeriesChannel(channel);
        this.tvDetailService.openTvDetail(seriesChannel);
      }
      return;
    }

    if (channel.media_type === MediaType.movie) {
      const cachedEnrichment = this.tmdbEnrichment.getEnrichmentSync(channel);
      if (this.isTvRow(rowId) || cachedEnrichment?.mediaType === 'tv') {
        const seriesMatch = await this.findSeriesCounterpart(channel);
        if (seriesMatch) {
          this.tvDetailService.openTvDetail(seriesMatch);
          return;
        }
      }
      this.movieDetailService.openMovieDetail(channel);
    } else {
      this.play.emit(channel);
    }
  }

  onCardMouseEnter(event: MouseEvent): void {
    const card = event.currentTarget as HTMLElement;
    if (!card) return;
    const track = card.closest('.row-track');
    if (track && (track.classList.contains('is-dragging') || track.classList.contains('is-scrolling'))) {
      return;
    }
    const wrap = card.querySelector('.overlay-title-wrap') as HTMLElement;
    const text = card.querySelector('.overlay-title-text') as HTMLElement;
    if (!wrap || !text) return;

    wrap.classList.remove('is-overflowing');
    text.style.removeProperty('--marquee-start');
    text.style.removeProperty('--marquee-end');
    text.style.removeProperty('--marquee-duration');

    const containerWidth = wrap.clientWidth;
    const textWidth = text.scrollWidth;

    if (textWidth > containerWidth + 2) {
      const distance = containerWidth + textWidth;
      // Smooth, natural reading speed of ~45px/sec
      const duration = Math.max(4.5, distance / 45);
      text.style.setProperty('--marquee-start', `${containerWidth}px`);
      text.style.setProperty('--marquee-end', `-${textWidth}px`);
      text.style.setProperty('--marquee-duration', `${duration.toFixed(2)}s`);
      wrap.classList.add('is-overflowing');
    }
  }

  onCardMouseLeave(event: MouseEvent): void {
    const card = event.currentTarget as HTMLElement;
    if (!card) return;
    const wrap = card.querySelector('.overlay-title-wrap') as HTMLElement;
    const text = card.querySelector('.overlay-title-text') as HTMLElement;
    if (wrap) {
      wrap.classList.remove('is-overflowing');
    }
    if (text) {
      text.style.removeProperty('--marquee-start');
      text.style.removeProperty('--marquee-end');
      text.style.removeProperty('--marquee-duration');
    }
  }

  async goToDetail(channel: Channel, event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
    }

    if (this.isTvShow(channel)) {
      const seriesChannel = await this.resolveSeriesChannel(channel);
      if (seriesChannel) {
        this.tvDetailService.openTvDetail(seriesChannel);
      }
    } else {
      this.movieDetailService.openMovieDetail(channel);
    }
  }

  private async resolveSeriesChannel(channel: Channel): Promise<Channel> {
    if (
      channel.media_type === MediaType.serie &&
      channel.series_id == null &&
      channel.season_id == null
    ) {
      return channel;
    }

    const clean = this.getCleanTitleForChannel(channel);
    const sourceIds = channel.source_id
      ? [channel.source_id]
      : Array.from(this.memory.Sources.keys());
    const seriesIdStr =
      channel.series_id != null ? String(channel.series_id) : undefined;

    // 1. Check fast seriesLookupMap
    if (channel.series_id != null) {
      const mapMatch =
        this.seriesLookupMap.get(`${channel.source_id}_${channel.series_id}`) ||
        this.seriesLookupMap.get(String(channel.series_id));
      if (mapMatch) return mapMatch;
    }

    // 2. Check cached loaded series
    if (this.loadedSeries && this.loadedSeries.length > 0) {
      const match = this.loadedSeries.find(
        (s) =>
          (channel.source_id == null || s.source_id === channel.source_id) &&
          seriesIdStr != null &&
          (s.url === seriesIdStr || String(s.id) === seriesIdStr)
      );
      if (match) return match;
    }

    // 2. Query SQLite for series by clean title
    try {
      const results = (await invoke("search", {
        filters: {
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.serie],
          query: clean,
          use_keywords: false,
          page: 1,
          sort: SortType.alphabeticalAscending,
        },
      })) as Channel[];

      if (results && results.length > 0) {
        if (seriesIdStr) {
          const exact = results.find(
            (s) => s.url === seriesIdStr || String(s.id) === seriesIdStr
          );
          if (exact) return exact;
        }

        const targetNorm = this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(clean)
        );
        const normMatch = results.find((s) => {
          const candClean = cleanMediaTitle(s.name);
          const candNorm = this.versionMatching.normalizeNumberTokens(
            normalizeForComparison(candClean)
          );
          return candNorm === targetNorm;
        });
        if (normMatch) return normMatch;

        return results[0];
      }
    } catch (e) {
      console.warn("Failed to find series in SQLite:", e);
    }

    // 3. Fallback: synthesize series Channel with correct series ID and source ID
    return {
      id: channel.series_id || channel.id,
      name: clean,
      media_type: MediaType.serie,
      source_id: channel.source_id,
      url: seriesIdStr,
      image: channel.image,
      favorite: false,
    };
  }

  async removeFromContinueWatching(channel: Channel, event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
    }

    const idsToRemove =
      this.groupedHistoryIds.get(channel.id!) || (channel.id ? [channel.id] : []);

    try {
      await Promise.all(
        idsToRemove.map((id) => invoke("remove_from_history", { id }))
      );
      if (idsToRemove.length > 0) {
        this.embeddedPlayer.clearWatchHistoryCaches(idsToRemove);
      }

      // Remove from Continue Watching row & in-memory DB caches
      this.cwProgressPctCache.delete(channel.id!);
      for (const id of idsToRemove) {
        this.cwProgressByChannelId.delete(id);
        this.cwNextEpisodeByChannelId.delete(id);
        this.cwTmdbIdByChannelId.delete(id);
        this.cwProgressPctCache.delete(id);
      }
      const prevCachedCw = this.discoveryState.getContinueWatchingEntries();
      if (prevCachedCw) {
        this.discoveryState.setContinueWatchingEntries(
          prevCachedCw.filter(
            (e) => !idsToRemove.includes(e.channel?.id!) && e.channel?.id !== channel.id
          )
        );
      }

      const seriesKey = this.embeddedPlayer.getSeriesKey(channel);
      if (seriesKey) {
        this.embeddedPlayer.clearPersistedNextEpisode(seriesKey);
      }

      const cwRow = this.masterDiscoveryRows.find(
        (r) => r.id === "row-continue-watching"
      );
      if (cwRow) {
        cwRow.items = cwRow.items.filter(
          (item) => !idsToRemove.includes(item.id!) && item.id !== channel.id
        );
        cwRow.badge = `${cwRow.items.length}`;
        if (cwRow.items.length === 0) {
          this.masterDiscoveryRows = this.masterDiscoveryRows.filter(
            (r) => r.id !== "row-continue-watching"
          );
        }
      }
      this.applyContentPreferences();

      this.toastr.success(
        `Removed "${this.getCleanTitleForChannel(channel)}" from Continue Watching`
      );
    } catch (err) {
      console.error("Failed to remove from Continue Watching:", err);
      this.toastr.error("Failed to remove title from Continue Watching");
    }
  }

  async handleHeroPlay(hero: HeroItem): Promise<void> {
    this.recordHeroOpened(hero?.channel?.id);
    await this.embeddedPlayer.playMediaDirectly(hero.channel);
  }

  async handleHeroDetails(hero: HeroItem): Promise<void> {
    this.recordHeroOpened(hero?.channel?.id);
    const channel = hero.channel;
    if (this.isTvShow(channel)) {
      if (channel.media_type === MediaType.serie && !this.isEpisodeChannel(channel)) {
        this.tvDetailService.openTvDetail(channel);
      } else {
        const seriesChannel = await this.resolveSeriesChannel(channel);
        this.tvDetailService.openTvDetail(seriesChannel);
      }
    } else if (channel.media_type === MediaType.movie) {
      const cachedEnrichment = this.tmdbEnrichment.getEnrichmentSync(channel);
      if (cachedEnrichment?.mediaType === 'tv') {
        const seriesMatch = await this.findSeriesCounterpart(channel);
        if (seriesMatch) {
          this.tvDetailService.openTvDetail(seriesMatch);
          return;
        }
      }
      this.movieDetailService.openMovieDetail(channel);
    } else {
      this.play.emit(channel);
    }
  }

  private findChannelInAllRows(channelId: number): Channel | undefined {
    for (const row of this.masterDiscoveryRows) {
      for (const item of row.items) {
        if (Number(item.id) === Number(channelId)) return item;
      }
    }
    return undefined;
  }

  toggleFavorite(channel: Channel, event: Event): void {
    event.stopPropagation();
    if (!channel) return;
    this.favoritesService.toggleFavorite(channel);
  }

  getRecommendationLabel(hero?: HeroItem): string | undefined {
    if (!hero) return undefined;
    const ratingVal =
      hero.rating != null && hero.rating > 0
        ? (hero.rating <= 10 ? hero.rating.toFixed(1) : (hero.rating / 10).toFixed(1))
        : undefined;

    if (hero.recommendationReason) {
      return ratingVal && !hero.recommendationReason.startsWith("Because you watched")
        ? `${hero.recommendationReason} · ★ ${ratingVal}`
        : hero.recommendationReason;
    }
    if (ratingVal) {
      const num = parseFloat(ratingVal);
      return num >= 7.8 ? `Top Rated · ★ ${ratingVal}` : `★ ${ratingVal} on TMDB`;
    }
    return undefined;
  }

  isWatched(channel?: Channel): boolean {
    if (!channel || channel.id == null) return false;
    return this.groupedHistoryIds.has(channel.id);
  }

  goToLiveTV() {
    this.navigateTab.emit(NavTab.LiveTV);
  }

  goToProfile() {
    this.navigateTab.emit(NavTab.Profile);
  }

  goToSettings() {
    this.navigateTab.emit(NavTab.Settings);
  }
}
