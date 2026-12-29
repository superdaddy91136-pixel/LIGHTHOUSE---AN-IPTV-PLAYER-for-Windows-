import { Location } from '@angular/common';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostBinding,
  HostListener,
  OnDestroy,
  OnInit,
  ViewChild,
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { invoke } from '@tauri-apps/api/core';
import { ToastrService } from 'ngx-toastr';
import { Subscription } from 'rxjs';
import { ErrorService } from '../error.service';
import { MemoryService } from '../memory.service';
import { Channel } from '../models/channel';
import { Filters } from '../models/filters';
import { MediaType } from '../models/mediaType';
import { SortType } from '../models/sortType';
import { ViewMode } from '../models/viewMode';
import {
  TmdbCreditCard,
  TmdbMediaEnrichment,
  TmdbSeasonDetail,
  TmdbVideo,
} from '../models/tmdb';
import { buildCastAndCrewCards } from '../utils/tmdb-credits';
import { MediaVersion } from '../models/version';
import { CURRENT_LOGO_ALGO_VERSION, TmdbCacheService } from '../services/tmdb-cache.service';
import { TmdbConfigService } from '../services/tmdb-config.service';
import { TmdbEnrichmentService } from '../services/tmdb-enrichment.service';
import { TvDetailService } from '../services/tv-detail.service';
import { MovieDetailService } from '../services/movie-detail.service';
import { PersonDetailService } from '../services/person-detail.service';
import { VersionMatchingService } from '../services/version-matching.service';
import { FavoritesService } from '../services/favorites.service';
import { EmbeddedPlayerService } from '../services/embedded-player.service';
import { ContinueWatchingEntry } from '../services/home-discovery-state.service';
import { AmbientBackgroundService } from '../services/ambient-background.service';
import { isInputFocused } from '../utils';
import {
  cleanMediaTitle,
  extractQuality,
  extractYear,
  selectSynopsis,
  sanitizeShowTitle,
  sanitizeEpisodeTitle,
  formatPlayerEpisodeLabel,
} from '../utils/media-presentation';
import {
  formatDetailRuntime,
  formatRemainingDuration,
  pickRotatedBackdropPath,
  querySimilarCatalogItems,
  resetDetailScrollPosition,
  resolveFallbackBackdropUrl,
} from '../utils/detail-page-helpers';
import {
  getTmdbBackdropUrl,
  getTmdbLogoUrl,
  getTmdbPosterUrl,
  getTmdbProfileUrl,
  getTmdbStillUrl,
} from '../utils/tmdb-image';

export interface EnrichedEpisode {
  channel: Channel;
  episodeNum: number;
  seasonNum: number;
  title: string;
  overview?: string;
  stillUrl?: string;
  airDate?: string;
  runtimeText?: string;
  rating?: number;
  isWatched?: boolean;
  progressPercent?: number;
}

export interface UpcomingEpisode {
  tmdbEpisodeId: number;
  episodeNum: number;
  seasonNum: number;
  title: string;
  overview?: string;
  stillUrl?: string;
  airDate?: string;
  formattedAirDate?: string;
  statusLabel: string;
  isFutureRelease: boolean;
  runtimeText?: string;
}

@Component({
  selector: 'app-tv-detail',
  templateUrl: './tv-detail.component.html',
  styleUrl: './tv-detail.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TvDetailComponent implements OnInit, AfterViewInit, OnDestroy {
  @HostBinding('class.skeleton-animations-paused')
  skeletonAnimationsPaused = document.hidden;

  show?: Channel;
  enrichment?: TmdbMediaEnrichment;

  cleanTitle: string = '';
  backdropUrl?: string;
  currentBackdropPath?: string;
  titleLogoUrl?: string;
  titleLogoLoaded: boolean = false;
  titleLogoError: boolean = false;

  private updateAmbientBackground(): void {
    const art = (!this.backdropError && this.backdropUrl) ? this.backdropUrl : (this.posterUrl || this.show?.image);
    if (art) {
      this.ambientBackground.setArtwork(art, `tv-${this.show?.id}`);
    } else {
      this.ambientBackground.resetToDefault(`tv-${this.show?.id}`);
    }
  }
  posterUrl?: string;
  synopsis?: string;
  isSynopsisLong: boolean = false;
  isSynopsisExpanded: boolean = false;
  releaseYear?: string;
  genres: string[] = [];
  qualityBadge?: string;
  rating?: number;
  contentRating?: string;
  numberOfSeasons?: number;
  status?: string;
  creator?: string;
  castAndCrew: TmdbCreditCard[] = [];
  trailer?: TmdbVideo;
  safeTrailerUrl?: SafeResourceUrl;
  showTrailerModal: boolean = false;

  // Versions state
  versions: MediaVersion[] = [];
  selectedVersion?: MediaVersion;
  showVersionsMenu: boolean = false;
  loadingVersions: boolean = false;

  // Seasons & Episodes
  seasons: Channel[] = [];
  selectedSeason?: Channel;
  selectedSeasonNumber: number = 1;
  showSeasonMenu: boolean = false;
  episodes: Channel[] = [];
  enrichedEpisodes: EnrichedEpisode[] = [];
  upcomingEpisodes: UpcomingEpisode[] = [];
  continueEpisode?: EnrichedEpisode;
  continueRemainingText?: string;
  lastWatchedEpisode?: Channel;
  highlightedEpisodeId?: number;
  loadingSeasons: boolean = false;
  loadingEpisodes: boolean = false;
  private markingEpisodeIds = new Set<number>();

  // Similar Shows
  similarShows: Channel[] = [];
  loadingSimilar: boolean = false;
  canScrollSimilarLeft: boolean = false;
  loadingEnrichment: boolean = false;
  skeletonCastPlaceholders: number[] = [1, 2, 3, 4, 5, 6, 7];
  skeletonSimilarPlaceholders: number[] = [1, 2, 3, 4, 5, 6];
  skeletonEpisodePlaceholders: number[] = [1, 2, 3, 4];
  private enrichmentTimeout?: any;
  isStartingPlayback: boolean = false;
  imageError: boolean = false;
  backdropError: boolean = false;
  isBackdropFallback: boolean = false;
  castImageErrors: Set<number> = new Set();
  episodeImageErrors: Set<number> = new Set();

  private subs: Subscription[] = [];
  private seasonLoadRequestId = 0;
  private episodeLoadRequestId = 0;
  private enrichmentLoadRequestId = 0;
  private versionLoadRequestId = 0;
  private similarLoadRequestId = 0;
  private episodeCache = new Map<string, Channel[]>();
  private episodeRequests = new Map<string, Promise<Channel[]>>();
  @ViewChild('similarTrack') similarTrack?: ElementRef<HTMLDivElement>;
  private livePlaybackProgress: Record<number, number> = {};
  private seriesProgressByChannelId = new Map<number, ContinueWatchingEntry>();
  private seriesProgressByCoord = new Map<string, ContinueWatchingEntry>();
  private seriesNextEpByChannelId = new Map<number, Channel>();
  private seriesProgressLoaded: boolean = false;
  private cachedLegacyProgressStore: Record<string, any> | null = null;
  private lastLegacyProgressReadAt: number = 0;
  private versionLoadPromise?: Promise<void>;

  protected invokeIpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    return invoke<T>(cmd, args);
  }

  constructor(
    private tvDetailService: TvDetailService,
    private movieDetailService: MovieDetailService,
    private personDetailService: PersonDetailService,
    private tmdbEnrichment: TmdbEnrichmentService,
    private tmdbCache: TmdbCacheService,
    public tmdbConfig: TmdbConfigService,
    public memory: MemoryService,
    private versionMatching: VersionMatchingService,
    private elementRef: ElementRef,
    private router: Router,
    private location: Location,
    private toastr: ToastrService,
    private error: ErrorService,
    private sanitizer: DomSanitizer,
    private cdr: ChangeDetectorRef,
    public embeddedPlayer: EmbeddedPlayerService,
    private ambientBackground: AmbientBackgroundService,
    private favoritesService: FavoritesService,
  ) {}


  private resetScrollPosition(): void {
    resetDetailScrollPosition();
  }

  ngOnInit(): void {
    this.resetScrollPosition();
    const selected = this.tvDetailService.getSelectedShow();
    if (!selected) {
      this.goBack();
      return;
    }

    this.initShow(selected);

    // Synchronize favorite changes from anywhere in the app
    this.subs.push(
      this.favoritesService.favoriteChanged$.subscribe((event) => {
        if (!this.show) return;
        const matchesShow = Number(this.show.id) === Number(event.channelId);
        const matchesVersion = this.versions?.some((v) => Number(v.channel.id) === Number(event.channelId));
        if (matchesShow || matchesVersion) {
          this.show.favorite = event.isFavorite;
          if (this.versions?.length) {
            this.versions.forEach((v) => {
              v.channel.favorite = event.isFavorite;
            });
          }
          this.cdr.markForCheck();
        }
      }),
    );

    // Listen for reactive TMDB background enrichment updates
    this.subs.push(
      this.tmdbEnrichment.enrichmentUpdated$.subscribe((updated) => {
        if (!this.show) return;

        const matchesProviderId = Number(updated.providerItemId) === Number(this.show.id);
        const matchesVersion =
          this.versions?.length > 0 &&
          this.versions.some((v) => Number(v.channel.id) === Number(updated.providerItemId));
        const matchesTmdbId = !!this.enrichment?.tmdbId && updated.tmdbId === this.enrichment.tmdbId;
        const currentCleanTitle = cleanMediaTitle(this.show.name).toLowerCase();
        const updatedNormTitle = (updated.normalizedTitle || '').toLowerCase();
        const matchesTitle =
          currentCleanTitle.length > 0 &&
          currentCleanTitle === updatedNormTitle &&
          (!this.releaseYear || !updated.releaseYear || this.releaseYear === updated.releaseYear);

        const isMatch = matchesProviderId || matchesVersion || matchesTmdbId || matchesTitle;

        if (isMatch) {
          this.loadingEnrichment = false;
          this.applyEnrichment(updated, this.show.id);
          if (this.show?.id && Number(updated.providerItemId) !== Number(this.show.id)) {
            this.tmdbCache.saveEnrichment({ ...updated, providerItemId: this.show.id });
          }
          // If we already have selected a season, re-enrich episodes
          if (this.selectedSeason) {
            this.reEnrichEpisodes();
          }
        }
      }),
    );

    let wasPlayingEmbedded = false;
    this.subs.push(
      this.embeddedPlayer.isPlayingEmbedded$.subscribe((isPlaying) => {
        if (wasPlayingEmbedded && !isPlaying && this.show) {
          void this.refreshSeriesWatchProgress();
        }
        wasPlayingEmbedded = isPlaying;
        this.cdr.detectChanges();
      }),
      this.embeddedPlayer.playbackProgress$.subscribe((state) => {
        if (state.channelId) {
          const prev = this.livePlaybackProgress[state.channelId];
          if (prev === undefined || Math.abs(prev - state.percent) >= 0.5) {
            this.livePlaybackProgress[state.channelId] = state.percent;
            this.cdr.markForCheck();
          }
        }
      }),
      this.embeddedPlayer.lastWatchedUpdated$.subscribe((chId) => {
        if (chId) {
          const ep = this.enrichedEpisodes.find((e) => e.channel.id === chId);
          if (ep) {
            ep.isWatched = true;
            (ep.channel as any).last_watched = Date.now();
          }
          this.cdr.markForCheck();
        }
      }),
    );
  }

  ngAfterViewInit(): void {
    this.resetScrollPosition();
    setTimeout(() => this.resetScrollPosition(), 0);
  }

  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    this.skeletonAnimationsPaused = document.hidden;
    this.cdr.markForCheck();
  }

  ngOnDestroy(): void {
    // Invalidate outstanding promises so a detached detail component cannot be
    // updated after navigation.
    this.enrichmentLoadRequestId++;
    this.versionLoadRequestId++;
    this.similarLoadRequestId++;
    this.seasonLoadRequestId++;
    this.episodeLoadRequestId++;
    this.subs.forEach((s) => s.unsubscribe());
    if (this.enrichmentTimeout) {
      clearTimeout(this.enrichmentTimeout);
      this.enrichmentTimeout = undefined;
    }
    if (this.embeddedPlayer.isPlayingEmbedded) {
      this.embeddedPlayer.stopPlayer().catch(console.warn);
    }
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    if (this.embeddedPlayer.isPlayingEmbedded) {
      // Key events during embedded playback are handled directly by EmbeddedPlayerService
      return;
    }
    if (
      event.key === 'Escape' ||
      event.key === 'BrowserBack' ||
      (event.key === 'Backspace' && !isInputFocused())
    ) {
      if (this.showSeasonMenu) {
        this.showSeasonMenu = false;
      } else if (this.showVersionsMenu) {
        this.showVersionsMenu = false;
      } else if (this.showTrailerModal) {
        this.closeTrailer();
      } else {
        this.goBack();
      }
      event.preventDefault();
    }
  }


  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    if (this.showVersionsMenu) {
      const container = this.elementRef.nativeElement.querySelector(
        '.versions-dropdown-container',
      );
      if (container && !container.contains(target)) {
        this.showVersionsMenu = false;
      }
    }
    if (this.showSeasonMenu) {
      const seasonContainer = this.elementRef.nativeElement.querySelector(
        '.season-dropdown-container',
      );
      if (seasonContainer && !seasonContainer.contains(target)) {
        this.showSeasonMenu = false;
      }
    }
  }

  initShow(show: Channel): void {
    this.seasonLoadRequestId++;
    this.episodeLoadRequestId++;
    const enrichmentReqId = ++this.enrichmentLoadRequestId;
    this.resetScrollPosition();
    this.showSeasonMenu = false;
    this.showVersionsMenu = false;

    // Reset previous title state completely to prevent stale backdrop/metadata leakage
    this.show = show;
    if (this.show.media_type == null || Number(this.show.media_type) !== MediaType.serie) {
      this.show.media_type = MediaType.serie;
    }
    this.cleanTitle = cleanMediaTitle(show.name);
    this.releaseYear = extractYear(show.name);
    this.qualityBadge = extractQuality(show.name);
    this.synopsis = selectSynopsis(show);
    this.isSynopsisExpanded = false;
    this.posterUrl = show.image;
    this.enrichment = undefined;
    this.versions = [];
    this.selectedVersion = undefined;
    this.similarShows = [];
    this.canScrollSimilarLeft = false;
    this.loadingSimilar = true;
    this.loadingVersions = true;
    this.genres = [];
    this.rating = undefined;
    this.contentRating = undefined;
    this.numberOfSeasons = undefined;
    this.status = undefined;
    this.creator = undefined;
    this.castAndCrew = [];
    this.trailer = undefined;
    this.safeTrailerUrl = undefined;
    this.showTrailerModal = false;
    this.imageError = false;
    this.backdropError = false;
    this.backdropUrl = undefined;
    this.isBackdropFallback = false;
    this.currentBackdropPath = undefined;
    this.backdropRotationApplied = false;
    this.titleLogoUrl = undefined;
    this.titleLogoLoaded = false;
    this.titleLogoError = false;
    this.castImageErrors.clear();
    this.episodeImageErrors.clear();
    this.episodeCache.clear();
    this.episodeRequests.clear();
    this.seasons = [];
    this.selectedSeason = undefined;
    this.selectedSeasonNumber = 1;
    this.episodes = [];
    this.enrichedEpisodes = [];
    this.upcomingEpisodes = [];
    this.loadingSeasons = false;
    this.loadingEpisodes = false;
    this.markingEpisodeIds.clear();
    this.continueEpisode = undefined;
    this.continueRemainingText = undefined;
    this.lastWatchedEpisode = undefined;
    this.highlightedEpisodeId = undefined;

    // 1. Synchronous cache read: check cached versions and TMDB enrichment
    const cachedVersions = this.versionMatching.getCachedVersions(show, this.releaseYear);
    let activeShow = show;
    if (cachedVersions?.length) {
      const cachedTarget = this.resolveTargetVersion(show, cachedVersions);
      if (cachedTarget) {
        this.versions = cachedVersions;
        this.selectedVersion = cachedTarget;
        this.versions.forEach((v) => (v.isSelected = v.channel.id === cachedTarget.channel.id));
        if (cachedTarget.channel.id !== show.id) {
          activeShow = cachedTarget.channel;
          this.show = activeShow;
          if (this.show.media_type == null || Number(this.show.media_type) !== MediaType.serie) {
            this.show.media_type = MediaType.serie;
          }
          this.qualityBadge = cachedTarget.qualityBadge || extractQuality(cachedTarget.channel.name);
        }
      }
    }

    let cached = this.tmdbEnrichment.getEnrichmentSync(activeShow);
    if (!cached && activeShow !== show) {
      cached = this.tmdbEnrichment.getEnrichmentSync(show);
    }
    if (!cached && cachedVersions?.length) {
      for (const v of cachedVersions) {
        cached = this.tmdbEnrichment.getEnrichmentSync(v.channel);
        if (cached?.backdropPath && cached.backdropVersion === 1) break;
      }
    }

    if (cached) {
      this.applyEnrichment(cached, activeShow.id);
      // Keep skeleton shimmer active while async enrichment retrieves backdrops if cache lacks one
      this.loadingEnrichment = !this.backdropUrl;
    } else {
      this.loadingEnrichment = true;
    }
    this.updateAmbientBackground();

    if (this.enrichmentTimeout) {
      clearTimeout(this.enrichmentTimeout);
      this.enrichmentTimeout = undefined;
    }
    if (this.loadingEnrichment) {
      this.enrichmentTimeout = setTimeout(() => {
        if (this.loadingEnrichment && enrichmentReqId === this.enrichmentLoadRequestId) {
          this.loadingEnrichment = false;
          this.cdr.markForCheck();
        }
      }, 7000);
    }

    // 2. Cache-first async retrieval / background enrichment
    this.tmdbEnrichment.getEnrichment(activeShow, true, 'high')
      .then((res) => {
        if (enrichmentReqId !== this.enrichmentLoadRequestId) return;
        if (res) {
          const hadGenres = this.genres.length > 0;
          this.applyEnrichment(res);
          if (!hadGenres && this.genres.length > 0) {
            void this.loadSimilarShows(this.show || activeShow);
          }
          if (this.selectedSeason) {
            this.reEnrichEpisodes();
          }
        }
      })
      .catch((err) => {
        console.warn('Failed to retrieve enrichment for TV show:', err);
      })
      .finally(() => {
        if (enrichmentReqId === this.enrichmentLoadRequestId) {
          this.loadingEnrichment = false;
          this.cdr.markForCheck();
        }
      });

    // 3. Load seasons/episodes and versions in parallel; versionLoadPromise avoids
    // triggering a redundant Xtream get_episodes request before version selection settles.
    let trackedPromise: Promise<void> | undefined;
    trackedPromise = this.loadVersions(activeShow).finally(() => {
      if (this.versionLoadPromise === trackedPromise) {
        this.versionLoadPromise = undefined;
      }
    });
    this.versionLoadPromise = trackedPromise;
    void this.loadSeasonsAndEpisodes(activeShow);

    // 4. Load Similar Shows
    this.loadSimilarShows(activeShow);

    this.checkSynopsisLength();
  }

  private resolveTargetVersion(show: Channel, versions: MediaVersion[]): MediaVersion | undefined {
    const preferred = this.versionMatching.getPreferredVersion(
      show,
      versions,
      this.enrichment?.releaseYear,
    );
    const isManual = this.versionMatching.isUserSelectedVersion(show, this.enrichment?.releaseYear);
    if (preferred && isManual) {
      return preferred;
    }
    if (preferred && this.versionMatching.isEnglishVersion(preferred)) {
      return preferred;
    }
    return this.versionMatching.getDefaultVersion(versions, show) || preferred;
  }

  async loadVersions(show: Channel): Promise<void> {
    const requestId = ++this.versionLoadRequestId;
    this.loadingVersions = true;
    try {
      const vers = await this.versionMatching.findVersions(
        show,
        this.enrichment?.releaseYear,
      );
      if (requestId !== this.versionLoadRequestId) return;
      this.versions = vers;

      const targetVersion = this.resolveTargetVersion(show, this.versions);

      if (targetVersion) {
        this.selectedVersion = targetVersion;
        this.versions.forEach(
          (v) => (v.isSelected = v.channel.id === targetVersion.channel.id),
        );
        this.cdr.markForCheck();

        // If the target version is different from the currently loaded series,
        // switch to the target series and reload seasons & episodes!
        if (this.show && this.show.id !== targetVersion.channel.id) {
          if (requestId !== this.versionLoadRequestId) return;
          this.show = targetVersion.channel;
          if (
            this.show.media_type == null ||
            Number(this.show.media_type) !== MediaType.serie
          ) {
            this.show.media_type = MediaType.serie;
          }
          this.qualityBadge =
            targetVersion.qualityBadge || extractQuality(targetVersion.channel.name);

          if (!this.enrichment || !this.enrichment.backdropPath) {
            const verCached = this.tmdbEnrichment.getEnrichmentSync(targetVersion.channel);
            if (verCached?.backdropPath && verCached.backdropVersion === 1) {
              this.applyEnrichment(verCached, this.show.id);
            }
          }

          this.seasons = [];
          this.selectedSeason = undefined;
          this.episodes = [];
          this.enrichedEpisodes = [];
          this.upcomingEpisodes = [];
          this.continueEpisode = undefined;
          // Clear versionLoadPromise before awaiting loadSeasonsAndEpisodes so the
          // target-version load cannot wait on the outer loadVersions promise.
          this.versionLoadPromise = undefined;
          await this.loadSeasonsAndEpisodes(this.show);
        }
      } else {
        this.selectedVersion =
          this.versions.find((v) => v.channel.id === show.id) || this.versions[0];
        this.versions.forEach(
          (v) => (v.isSelected = v.channel.id === this.selectedVersion?.channel.id),
        );
      }

      // Keep the no-default path visible as soon as selection is resolved.
      this.cdr.markForCheck();

      // If we still do not have a TMDB backdrop, check if any discovered version has one in cache
      if (!this.enrichment?.backdropPath && this.versions?.length) {
        for (const v of this.versions) {
          const vCached = this.tmdbEnrichment.getEnrichmentSync(v.channel);
          if (vCached?.backdropPath && vCached.backdropVersion === 1) {
            this.applyEnrichment(vCached, this.show?.id);
            break;
          }
        }
      }
    } catch (err) {
      if (requestId !== this.versionLoadRequestId) return;
      console.warn('Failed to discover versions for TV show:', err);
      this.versions = [this.versionMatching.channelToVersion(show, true)];
      this.selectedVersion = this.versions[0];
    } finally {
      if (requestId === this.versionLoadRequestId) {
        this.loadingVersions = false;
        this.cdr.markForCheck();
      }
    }
  }

  toggleVersionsMenu(event?: Event): void {
    if (event) event.stopPropagation();
    this.showVersionsMenu = !this.showVersionsMenu;
    if (this.showVersionsMenu) {
      this.showSeasonMenu = false;
    }
  }

  toggleSeasonMenu(event?: Event): void {
    if (event) event.stopPropagation();
    this.showSeasonMenu = !this.showSeasonMenu;
    if (this.showSeasonMenu) {
      this.showVersionsMenu = false;
    }
  }

  closeSeasonMenu(): void {
    this.showSeasonMenu = false;
  }

  async selectVersion(ver: MediaVersion): Promise<void> {
    if (!ver) return;
    this.showVersionsMenu = false;

    // Persist this selection for this grouped title as an explicit user choice
    this.versionMatching.savePreferredVersion(
      this.show || ver.channel,
      ver,
      this.enrichment?.releaseYear,
      true,
    );

    if (this.show?.id === ver.channel.id) return;

    this.show = ver.channel;
    if (
      this.show.media_type == null ||
      Number(this.show.media_type) !== MediaType.serie
    ) {
      this.show.media_type = MediaType.serie;
    }
    this.qualityBadge = ver.qualityBadge || extractQuality(ver.channel.name);
    this.selectedVersion = ver;
    this.versions.forEach(
      (v) => (v.isSelected = v.channel.id === ver.channel.id),
    );

    this.toastr.info(`Selected ${ver.badgeLabel || ver.cleanTitle}`);

    // Preserve existing enrichment for the newly selected version
    if (this.enrichment) {
      this.applyEnrichment(this.enrichment, this.show?.id);
      this.tmdbCache.saveEnrichment({ ...this.enrichment, providerItemId: ver.channel.id });
    } else {
      const verCached = this.tmdbEnrichment.getEnrichmentSync(ver.channel);
      if (verCached) {
        this.applyEnrichment(verCached, this.show?.id);
      }
    }

    // Switch active provider series and reload its own seasons/episodes
    // TMDB enrichment metadata is preserved!
    this.seasons = [];
    this.selectedSeason = undefined;
    this.episodes = [];
    this.enrichedEpisodes = [];
    this.upcomingEpisodes = [];
    this.continueEpisode = undefined;
    await this.loadSeasonsAndEpisodes(this.show);
  }

  /** Tracks whether backdrop rotation index has been chosen for the current visit */
  private backdropRotationApplied: boolean = false;

  private pickRotatedBackdrop(enr: TmdbMediaEnrichment): string | undefined {
    const state = {
      backdropRotationApplied: this.backdropRotationApplied,
      currentBackdropPath: this.currentBackdropPath,
    };
    const chosen = pickRotatedBackdropPath(enr, state);
    this.backdropRotationApplied = state.backdropRotationApplied;
    this.currentBackdropPath = state.currentBackdropPath;
    return chosen;
  }

  applyEnrichment(enr: TmdbMediaEnrichment, forShowId?: number): void {
    if (forShowId != null && this.show?.id !== forShowId) return;
    this.enrichment = enr;
    this.loadingEnrichment = false;

    const chosenBackdrop = this.pickRotatedBackdrop(enr);
    if (chosenBackdrop) {
      this.currentBackdropPath = chosenBackdrop;
      // Prioritize w1280 first for instantaneous progressive loading, fall back to original
      const backdropUrl =
        getTmdbBackdropUrl(chosenBackdrop, 'w1280') ||
        getTmdbBackdropUrl(chosenBackdrop, 'original');
      if (backdropUrl) {
        this.backdropUrl = backdropUrl;
        this.isBackdropFallback = false;
        this.backdropError = false;
        this.updateAmbientBackground();
        this.upgradeBackdropToOriginal(chosenBackdrop, forShowId ?? this.show?.id);
      }
    } else {
      this.currentBackdropPath = undefined;
      this.backdropUrl = undefined;
      this.isBackdropFallback = false;
      this.updateAmbientBackground();
    }

    const candidateLogo =
      enr.logoPath && enr.logoVersion === CURRENT_LOGO_ALGO_VERSION
        ? getTmdbLogoUrl(enr.logoPath, 'w500')
        : undefined;
    if (candidateLogo !== this.titleLogoUrl) {
      this.titleLogoUrl = candidateLogo;
      this.titleLogoLoaded = false;
      this.titleLogoError = false;
    }

    if (enr.posterPath) {
      const p = getTmdbPosterUrl(enr.posterPath, 'w500');
      if (p) {
        this.posterUrl = p;
        this.imageError = false;
      }
    }

    if (enr.overview) {
      this.synopsis = enr.overview;
      this.checkSynopsisLength();
    }

    if (enr.releaseYear) {
      this.releaseYear = enr.releaseYear;
    }

    if (enr.status) {
      this.status = enr.status;
    }

    this.contentRating = enr.contentRating;

    if (enr.creator) {
      this.creator = enr.creator;
    }

    if (enr.numberOfSeasons) {
      this.numberOfSeasons = enr.numberOfSeasons;
    }

    if (enr.genres && enr.genres.length > 0) {
      this.genres = enr.genres;
    }

    if (enr.rating) {
      this.rating = enr.rating;
    }

    const credits = buildCastAndCrewCards(enr.cast, enr.crew);
    if (credits.length > 0) {
      this.castAndCrew = credits;
    }

    if (enr.trailers && enr.trailers.length > 0) {
      this.trailer = enr.trailers[0];
      const ytUrl = `https://www.youtube-nocookie.com/embed/${this.trailer.key}?autoplay=1`;
      this.safeTrailerUrl = this.sanitizer.bypassSecurityTrustResourceUrl(ytUrl);
    }
    this.updateAmbientBackground();
    this.cdr.markForCheck();
  }

  private checkSynopsisLength(): void {
    if (this.synopsis && this.synopsis.length > 280) {
      this.isSynopsisLong = true;
    } else {
      this.isSynopsisLong = false;
      this.isSynopsisExpanded = true;
    }
  }

  toggleSynopsis(): void {
    this.isSynopsisExpanded = !this.isSynopsisExpanded;
  }

  formatRuntime(mins?: number): string | undefined {
    return formatDetailRuntime(mins);
  }

  trackByVersionId(index: number, ver: MediaVersion): number | string {
    return ver.channel?.id ?? ver.rawName ?? index;
  }

  trackByChannelId(index: number, item: Channel): number | string {
    return item.id ?? item.name ?? index;
  }

  trackByEpisodeId(index: number, ep: EnrichedEpisode): number | string {
    return ep.channel?.id ?? `${ep.seasonNum}:${ep.episodeNum}:${index}`;
  }

  trackByUpcomingId(_index: number, up: UpcomingEpisode): number {
    return up.tmdbEpisodeId;
  }

  getActorPhoto(path?: string): string | undefined {
    return getTmdbProfileUrl(path, 'w185');
  }

  onCastImageError(actorId: number): void {
    this.castImageErrors.add(actorId);
  }

  isCastImageBroken(actorId: number): boolean {
    return this.castImageErrors.has(actorId);
  }

  trackByCreditKey(_index: number, item: TmdbCreditCard): string {
    return item.key;
  }

  async openPerson(member: TmdbCreditCard): Promise<void> {
    if (!member?.id) return;
    const selected = await this.personDetailService.openPersonDetail(member);
    if (!selected) return;
    if (this.embeddedPlayer.isPlayingEmbedded) {
      this.embeddedPlayer.stopPlayer().catch(console.warn);
    }
    if (selected.isTv) {
      this.selectSimilarShow(selected.channel);
    } else {
      this.movieDetailService.openMovieDetail(selected.channel);
    }
  }

  onEpisodeImageError(episodeId: number): void {
    this.episodeImageErrors.add(episodeId);
  }

  isEpisodeImageBroken(episodeId: number): boolean {
    return this.episodeImageErrors.has(episodeId);
  }

  // -------------------------------------------------------------
  // Seasons & Episodes Loading
  // -------------------------------------------------------------
  private getSeasonNumber(season: Channel, index: number = 0): number {
    const explicit = (season as any)?.season_number ?? (season as any)?.seasonNum;
    if (typeof explicit === 'number' && explicit > 0) return explicit;
    const match = season?.name?.match(/(\d+)/);
    return match ? parseInt(match[1], 10) : index + 1;
  }

  private findSeasonByNumber(seasonNum?: number | null): Channel | undefined {
    if (seasonNum == null || seasonNum <= 0 || this.seasons.length === 0) return undefined;
    return this.seasons.find((s, idx) => this.getSeasonNumber(s, idx) === seasonNum);
  }

  private extractSeasonNumberFromEpisode(ep?: Channel): number | undefined {
    if (!ep) return undefined;
    const explicit = (ep as any).seasonNum ?? (ep as any).season_number;
    if (typeof explicit === 'number' && explicit > 0) return explicit;
    const sMatch =
      ep.name?.match(/\bS(\d{1,2})\s*E\d{1,2}\b/i) ||
      ep.name?.match(/(\d+)x(\d+)/i) ||
      ep.name?.match(/\bSeason\s*(\d{1,2})\b/i);
    if (!sMatch) return undefined;
    const parsed = parseInt(sMatch[1], 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  private resolveInitialSeason(
    progressEntries: ContinueWatchingEntry[],
    initialTargetEp?: Channel,
    nextEpForLatest?: Channel,
  ): Channel | undefined {
    if (this.seasons.length === 0) return undefined;

    if (initialTargetEp) {
      if (initialTargetEp.season_id != null) {
        const byId = this.seasons.find((s) => s.id === initialTargetEp.season_id);
        if (byId) return byId;
      }

      const targetSeasonNum =
        this.extractSeasonNumberFromEpisode(initialTargetEp) ??
        (initialTargetEp !== nextEpForLatest ? progressEntries[0]?.season_number : undefined);
      const byNum = this.findSeasonByNumber(targetSeasonNum);
      if (byNum) return byNum;
    }

    for (const entry of progressEntries) {
      if (entry.channel?.season_id != null) {
        const byId = this.seasons.find((s) => s.id === entry.channel.season_id);
        if (byId) return byId;
      }
      const entrySeasonNum =
        entry.season_number ?? this.extractSeasonNumberFromEpisode(entry.channel);
      const byNum = this.findSeasonByNumber(entrySeasonNum);
      if (byNum) return byNum;
    }

    return this.seasons[0];
  }

  async loadSeasonsAndEpisodes(show: Channel): Promise<void> {
    const requestId = ++this.seasonLoadRequestId;
    this.loadingSeasons = true;
    try {
      const seriesId =
        show.series_id ||
        (show.url && /^\d+$/.test(show.url.trim())
          ? parseInt(show.url.trim(), 10)
          : parseInt(show.url || `${show.id}`, 10));
      const sourceIds = show.source_id
        ? [show.source_id]
        : Array.from(this.memory.Sources.keys());
      const progressSourceIds = Array.from(
        new Set([...sourceIds, ...Array.from(this.memory.Sources.keys())]),
      );

      const seasonFilters: Filters = {
        source_ids: sourceIds,
        series_id: seriesId,
        media_types: [MediaType.serie],
        view_type: ViewMode.All,
        use_keywords: false,
        page: 1,
        sort: SortType.alphabeticalAscending,
      };
      const cleanSeriesTitle = this.cleanTitle || sanitizeShowTitle(show.name || '');

      const [cachedSeasons, seriesProgress] = await Promise.all([
        this.fetchAllSearchPages(seasonFilters),
        this.invokeIpc<ContinueWatchingEntry[]>('get_series_watch_progress', {
          sourceIds: progressSourceIds,
          seriesId,
          seriesName: cleanSeriesTitle,
        }).catch((err) => {
          console.warn('Failed to query watch_history progress for series:', err);
          return [] as ContinueWatchingEntry[];
        }),
      ]);
      if (this.show !== show || requestId !== this.seasonLoadRequestId) return;

      let effectiveSeriesProgress = seriesProgress || [];
      let seasonChannels = cachedSeasons || [];
      if (seasonChannels.length === 0 && this.versionLoadPromise) {
        await this.versionLoadPromise;
        if (this.show !== show || requestId !== this.seasonLoadRequestId) return;
      }
      if (seasonChannels.length === 0 && !this.memory.SeriesRefreshed.has(show.id!)) {
        this.memory.SeriesRefreshed.set(show.id!, true);
        try {
          await this.invokeIpc('get_episodes', { channel: show });
          if (this.show !== show || requestId !== this.seasonLoadRequestId) return;
          const [refetchedSeasons, refetchedProgress] = await Promise.all([
            this.fetchAllSearchPages(seasonFilters),
            this.invokeIpc<ContinueWatchingEntry[]>('get_series_watch_progress', {
              sourceIds: progressSourceIds,
              seriesId,
              seriesName: cleanSeriesTitle,
            }).catch(() => effectiveSeriesProgress),
          ]);
          seasonChannels = refetchedSeasons || [];
          if (Array.isArray(refetchedProgress)) {
            effectiveSeriesProgress = refetchedProgress;
          }
        } catch (e) {
          console.warn('Failed to get_episodes from Xtream:', e);
        }
      }

      if (this.show !== show || requestId !== this.seasonLoadRequestId) return;
      this.seasons = this.sortSeasonsNumerically(seasonChannels || []);
      this.applySeriesProgressEntries(effectiveSeriesProgress);

      const latestEntry = effectiveSeriesProgress?.[0];
      const nextEpForLatest =
        latestEntry?.completed && latestEntry.next_episode ? latestEntry.next_episode : undefined;
      const lastWatchedEp: Channel | undefined = latestEntry?.channel;
      const initialTargetEp: Channel | undefined =
        nextEpForLatest && !this.isTvEpisodeCompleted(nextEpForLatest)
          ? nextEpForLatest
          : lastWatchedEp;

      this.lastWatchedEpisode = lastWatchedEp;

      const initialSeason = this.resolveInitialSeason(
        effectiveSeriesProgress,
        initialTargetEp,
        nextEpForLatest,
      );

      this.loadingSeasons = false;
      this.cdr.markForCheck();

      if (initialSeason) {
        await this.selectSeason(initialSeason, initialTargetEp);
        if (this.show !== show || requestId !== this.seasonLoadRequestId) return;

        // If the latest watched episode completed the finale of initialSeason and no next_episode
        // was pre-resolved, automatically advance to the first episode of the following season.
        if (
          latestEntry?.completed &&
          !nextEpForLatest &&
          lastWatchedEp &&
          this.enrichedEpisodes.length > 0 &&
          this.enrichedEpisodes[this.enrichedEpisodes.length - 1]?.channel.id === lastWatchedEp.id &&
          this.isTvEpisodeCompleted(lastWatchedEp)
        ) {
          const currentIdx = this.seasons.findIndex((s) => s.id === initialSeason.id);
          if (currentIdx !== -1 && currentIdx + 1 < this.seasons.length) {
            this.continueEpisode = undefined;
            await this.selectSeason(this.seasons[currentIdx + 1]);
          }
        }
      }
    } catch (err) {
      if (this.show !== show || requestId !== this.seasonLoadRequestId) return;
      console.error('Failed to load seasons:', err);
    } finally {
      if (this.show === show && requestId === this.seasonLoadRequestId) {
        this.loadingSeasons = false;
        this.cdr.markForCheck();
      }
    }
  }

  async selectSeason(season: Channel, targetEpisode?: Channel): Promise<void> {
    const requestId = ++this.episodeLoadRequestId;
    const show = this.show;
    if (!show) return;
    this.showSeasonMenu = false;
    this.selectedSeason = season;
    this.loadingEpisodes = true;
    this.episodeImageErrors.clear();

    try {
      const seriesId = this.getSeriesIdNumber() || parseInt(show.url || `${show.id}`, 10);
      const sourceIds = show.source_id
        ? [show.source_id]
        : Array.from(this.memory.Sources.keys());

      const seasonIdx = Math.max(0, this.seasons.findIndex((s) => s.id === season.id));
      this.selectedSeasonNumber = this.getSeasonNumber(season, seasonIdx);
      const seasonNumber = this.selectedSeasonNumber;

      // Query episodes from SQLite for this season
      const filters: Filters = {
        source_ids: sourceIds,
        series_id: seriesId,
        season: season.id, // season.id is season_id in SQLite
        media_types: [MediaType.movie], // In SQLite channels table, episodes have media_type = 1
        view_type: ViewMode.All,
        use_keywords: false,
        page: 1,
        sort: SortType.alphabeticalAscending,
      };

      const cacheKey = `${show.source_id ?? ''}:${seriesId}:${season.id ?? ''}`;
      const episodeChannels = await this.getCachedEpisodes(cacheKey, filters);
      if (this.show !== show || requestId !== this.episodeLoadRequestId) return;
      this.episodes = episodeChannels || [];
      this.mapEnrichedEpisodes();
      this.updateContinueEpisode(targetEpisode);
      this.loadingEpisodes = false;
      this.cdr.markForCheck();

      if (this.enrichment?.tmdbId) {
        const tmdbId = this.enrichment.tmdbId;
        void this.tmdbEnrichment.getSeasonDetails(tmdbId, seasonNumber).then(
          (tmdbSeason: TmdbSeasonDetail | undefined) => {
            if (this.show === show && requestId === this.episodeLoadRequestId && tmdbSeason) {
              this.mapEnrichedEpisodes(tmdbSeason);
              this.updateContinueEpisode(targetEpisode);
              this.cdr.markForCheck();
            }
          },
          (err) => console.warn('Failed to enrich season episodes:', err),
        );
      }

      // Scroll active season and highlighted episode into view
      setTimeout(() => {
        if (this.show !== show || requestId !== this.episodeLoadRequestId) return;
        const activeSeasonBtn = this.elementRef.nativeElement.querySelector('.season-pill-btn.active');
        if (activeSeasonBtn) {
          activeSeasonBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
        const highlightedCard = this.elementRef.nativeElement.querySelector('.episode-card.highlighted');
        if (highlightedCard) {
          highlightedCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }, 100);
    } catch (err) {
      if (this.show !== show || requestId !== this.episodeLoadRequestId) return;
      console.error('Failed to load episodes for season:', err);
      this.enrichedEpisodes = [];
      this.upcomingEpisodes = [];
    } finally {
      if (this.show === show && requestId === this.episodeLoadRequestId) {
        this.loadingEpisodes = false;
        this.cdr.markForCheck();
      }
    }
  }

  private getSeriesIdNumber(): number | undefined {
    if (this.show?.series_id) return this.show.series_id;
    if (this.show?.url && /^\d+$/.test(this.show.url.trim())) {
      return parseInt(this.show.url.trim(), 10);
    }
    return this.show?.id;
  }

  private async fetchAllSearchPages(
    baseFilters: Filters,
    maxPages: number = 50,
  ): Promise<Channel[]> {
    const all: Channel[] = [];
    const seenIds = new Set<number>();
    let page = 1;
    while (page <= maxPages) {
      const batch =
        (await this.invokeIpc<Channel[]>('search', {
          filters: { ...baseFilters, page },
        })) || [];
      if (batch.length === 0) break;
      let addedInBatch = 0;
      for (const item of batch) {
        if (item?.id != null) {
          if (seenIds.has(item.id)) continue;
          seenIds.add(item.id);
        }
        all.push(item);
        addedInBatch++;
      }
      if (batch.length < 36 || addedInBatch === 0) break;
      page++;
    }
    return all;
  }

  private sortSeasonsNumerically(seasons: Channel[]): Channel[] {
    return [...seasons].sort((a, b) => {
      const numA = this.getSeasonNumber(a, Number.MAX_SAFE_INTEGER);
      const numB = this.getSeasonNumber(b, Number.MAX_SAFE_INTEGER);
      if (numA !== numB) return numA - numB;
      return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
    });
  }

  private getCachedEpisodes(cacheKey: string, filters: Filters): Promise<Channel[]> {
    const cached = this.episodeCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);

    const inFlight = this.episodeRequests.get(cacheKey);
    if (inFlight) return inFlight;

    const request = this.fetchAllSearchPages(filters)
      .then((episodes) => {
        const result = episodes || [];
        this.episodeCache.set(cacheKey, result);
        return result;
      })
      .finally(() => this.episodeRequests.delete(cacheKey));
    this.episodeRequests.set(cacheKey, request);
    return request;
  }

  private mapEnrichedEpisodes(tmdbSeason?: TmdbSeasonDetail): void {
    const tmdbEpisodesByNumber = tmdbSeason
      ? new Map(tmdbSeason.episodes?.map((episode) => [episode.episodeNumber, episode]) || [])
      : undefined;
    const selectedSeasonId = this.selectedSeason?.id;
    const showSourceId = this.show?.source_id;
    const seriesId = this.getSeriesIdNumber();
    this.enrichedEpisodes = this.episodes.map((epChannel, index) => {
      const epNum = epChannel.episode_num ?? this.extractEpisodeNumber(epChannel.name, index + 1);
      const tmdbEp = tmdbEpisodesByNumber?.get(epNum);

      const title = tmdbEp?.name || epChannel.name || '';
      const stillUrl = tmdbEp?.stillPath
        ? getTmdbStillUrl(tmdbEp.stillPath, 'original')
        : epChannel.image;

      const cleanEpChannel: Channel = {
        ...epChannel,
        media_type: MediaType.movie,
        season_id: epChannel.season_id || selectedSeasonId,
        episode_num: epNum,
        source_id: epChannel.source_id || showSourceId,
        series_id: epChannel.series_id || seriesId,
        favorite: !!epChannel.favorite,
      };
      const dbEntry = this.findDbProgressForEpisode(
        cleanEpChannel,
        this.selectedSeasonNumber,
        epNum,
      );
      const isWatched = dbEntry
        ? Boolean(
            dbEntry.completed ||
              dbEntry.position_sec > 0 ||
              dbEntry.progress_percent > 0 ||
              dbEntry.last_watched > 0,
          )
        : Boolean((epChannel as any).last_watched != null || this.readLegacyEpisodeProgress(cleanEpChannel.id) > 0);

      const progressPercent = dbEntry
        ? (dbEntry.completed
            ? 100
            : Math.min(100, Math.max(0, Number(dbEntry.progress_percent) || 0)))
        : undefined;

      return {
        channel: cleanEpChannel,
        episodeNum: epNum,
        seasonNum: this.selectedSeasonNumber,
        title,
        overview: tmdbEp?.overview,
        stillUrl,
        airDate: tmdbEp?.airDate,
        runtimeText: this.formatRuntime(tmdbEp?.runtime),
        rating: tmdbEp?.voteAverage,
        isWatched,
        progressPercent,
      };
    });

    this.enrichedEpisodes.sort((a, b) => {
      if (a.episodeNum !== b.episodeNum) return a.episodeNum - b.episodeNum;
      return a.title.localeCompare(b.title, undefined, { numeric: true });
    });

    this.upcomingEpisodes = this.buildUpcomingEpisodes(tmdbSeason);
  }

  isMarkingEpisodeWatched(ep: EnrichedEpisode): boolean {
    return ep.channel?.id != null && this.markingEpisodeIds.has(ep.channel.id);
  }

  async markEpisodeWatched(ep: EnrichedEpisode, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const chId = ep.channel?.id;
    if (!chId || ep.isWatched || this.markingEpisodeIds.has(chId)) return;
    this.markingEpisodeIds.add(chId);
    this.cdr.markForCheck();
    try {
      const rec = await this.embeddedPlayer.markItemWatched(
        ep.channel,
        this.enrichment?.tmdbId ?? null,
      );
      ep.isWatched = true;
      (ep.channel as any).last_watched = Date.now();
      if (rec) {
        const entry: ContinueWatchingEntry = {
          identity_key: rec.identity_key,
          channel: ep.channel,
          position_sec: rec.position_sec,
          duration_sec: rec.duration_sec,
          progress_percent: 100,
          completed: true,
          last_watched: rec.last_watched,
          updated_at: rec.updated_at,
          is_episode: true,
          tmdb_id: rec.tmdb_id,
          season_number: ep.seasonNum,
          episode_number: ep.episodeNum,
        };
        this.seriesProgressByChannelId.set(chId, entry);
        this.seriesProgressByCoord.set(`${ep.seasonNum}:${ep.episodeNum}`, entry);
      }
      this.updateContinueEpisode();
      this.cdr.markForCheck();
    } catch (err) {
      console.warn('Failed to mark episode as watched:', err);
      this.toastr.error('Could not mark episode as watched');
    } finally {
      this.markingEpisodeIds.delete(chId);
      this.cdr.markForCheck();
    }
  }

  private getTodayIsoDate(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  private formatUpcomingAirDate(isoDate: string): string {
    const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return isoDate;
    const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isNaN(d.getTime())) return isoDate;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  private buildUpcomingEpisodes(tmdbSeason?: TmdbSeasonDetail): UpcomingEpisode[] {
    if (!tmdbSeason?.episodes || tmdbSeason.episodes.length === 0) return [];
    const availableEpNums = new Set(this.enrichedEpisodes.map((ep) => ep.episodeNum));
    const todayIso = this.getTodayIsoDate();

    return tmdbSeason.episodes
      .filter((ep) => ep.episodeNumber > 0 && !availableEpNums.has(ep.episodeNumber))
      .sort((a, b) => a.episodeNumber - b.episodeNumber)
      .map((ep, idx) => {
        const rawName = (ep.name || '').trim();
        const hasEpPrefix = /^(?:episode|ep\.?|e)\s*\d+/i.test(rawName);
        const title = rawName
          ? hasEpPrefix
            ? rawName
            : `E${ep.episodeNumber} · ${rawName}`
          : `Episode ${ep.episodeNumber}`;

        let isFutureRelease = true;
        let formattedAirDate: string | undefined;
        let statusLabel = 'Release Date TBA';

        if (ep.airDate) {
          formattedAirDate = this.formatUpcomingAirDate(ep.airDate);
          if (ep.airDate > todayIso) {
            isFutureRelease = true;
            statusLabel = `Releases ${formattedAirDate}`;
          } else {
            isFutureRelease = false;
            statusLabel = 'Aired · Not on source';
          }
        }

        return {
          tmdbEpisodeId: ep.id || (this.selectedSeasonNumber * 10000 + ep.episodeNumber + idx),
          episodeNum: ep.episodeNumber,
          seasonNum: this.selectedSeasonNumber,
          title,
          overview: ep.overview,
          stillUrl: ep.stillPath ? getTmdbStillUrl(ep.stillPath, 'original') : undefined,
          airDate: ep.airDate,
          formattedAirDate,
          statusLabel,
          isFutureRelease,
          runtimeText: this.formatRuntime(ep.runtime),
        };
      });
  }

  private async reEnrichEpisodes(): Promise<void> {
    if (!this.enrichment?.tmdbId || this.episodes.length === 0) return;
    const currentEpisodeRequestId = this.episodeLoadRequestId;
    const currentShowId = this.show?.id;
    try {
      const tmdbSeason = await this.tmdbEnrichment.getSeasonDetails(
        this.enrichment.tmdbId,
        this.selectedSeasonNumber,
      );
      if (this.show?.id !== currentShowId || this.episodeLoadRequestId !== currentEpisodeRequestId) return;
      if (tmdbSeason) {
        this.mapEnrichedEpisodes(tmdbSeason);
        this.updateContinueEpisode();
      }
    } catch {}
  }

  extractEpisodeNumber(rawName?: string, fallback: number = 1): number {
    if (!rawName) return fallback;
    const match = rawName.match(/\b(?:e|ep|episode)[\s._-]*(\d+)\b/i) || rawName.match(/(\d+)x(\d+)/i);
    if (match) {
      return parseInt(match[2] || match[1], 10);
    }
    return fallback;
  }

  public applySeriesProgressEntries(entries: ContinueWatchingEntry[]): void {
    this.seriesProgressByChannelId.clear();
    this.seriesProgressByCoord.clear();
    this.seriesNextEpByChannelId.clear();
    this.seriesProgressLoaded = true;

    const toSeed: Array<{
      identity_key: string;
      channel_id?: number | null;
      position_sec: number;
      duration_sec: number;
      progress_percent: number;
      completed: boolean;
      updated_at: number;
      last_watched: number;
      tmdb_id?: number | null;
    }> = [];

    for (const entry of entries || []) {
      const chId = entry?.channel?.id;
      if (chId != null) {
        this.seriesProgressByChannelId.set(chId, entry);
        toSeed.push({
          identity_key: entry.identity_key,
          channel_id: chId,
          position_sec: entry.position_sec,
          duration_sec: entry.duration_sec,
          progress_percent: entry.progress_percent,
          completed: entry.completed,
          updated_at: entry.updated_at,
          last_watched: entry.last_watched,
          tmdb_id: entry.tmdb_id ?? null,
        });
      }
      const sNum = entry.season_number;
      const eNum = entry.episode_number ?? entry.channel?.episode_num;
      if (sNum != null && eNum != null && sNum > 0 && eNum > 0) {
        const key = `${sNum}:${eNum}`;
        if (!this.seriesProgressByCoord.has(key)) {
          this.seriesProgressByCoord.set(key, entry);
        }
      }
      if (chId != null && entry.completed && entry.next_episode?.id != null) {
        this.seriesNextEpByChannelId.set(chId, entry.next_episode);
      }
    }

    if (toSeed.length > 0 && typeof this.embeddedPlayer?.seedCachedProgressRecords === 'function') {
      this.embeddedPlayer.seedCachedProgressRecords(toSeed);
    }
  }

  public async refreshSeriesWatchProgress(): Promise<void> {
    if (!this.show) return;
    const show = this.show;
    const seriesId = this.getSeriesIdNumber() || parseInt(show.url || `${show.id}`, 10);
    const sourceIds = Array.from(
      new Set([
        ...(show.source_id ? [show.source_id] : []),
        ...Array.from(this.memory.Sources.keys()),
      ]),
    );
    if (sourceIds.length === 0) return;
    const cleanSeriesTitle = this.cleanTitle || sanitizeShowTitle(show.name || '');

    try {
      const seriesProgress = await this.invokeIpc<ContinueWatchingEntry[]>(
        'get_series_watch_progress',
        { sourceIds, seriesId, seriesName: cleanSeriesTitle },
      );
      if (this.show !== show || !Array.isArray(seriesProgress)) return;
      this.applySeriesProgressEntries(seriesProgress);
      const latestEntry = seriesProgress[0];
      if (latestEntry?.channel) {
        this.lastWatchedEpisode = latestEntry.channel;
      }
      for (const ep of this.enrichedEpisodes) {
        const db = this.findDbProgressForEpisode(ep.channel, ep.seasonNum, ep.episodeNum);
        if (db) {
          ep.isWatched = Boolean(
            db.completed ||
              db.position_sec > 0 ||
              db.progress_percent > 0 ||
              db.last_watched > 0,
          );
        }
      }
      const targetEp =
        latestEntry?.completed && latestEntry.next_episode
          ? latestEntry.next_episode
          : undefined;
      this.updateContinueEpisode(targetEp);
      this.cdr.markForCheck();
    } catch {}
  }

  private findDbProgressForEpisode(
    channel?: Channel,
    seasonNum?: number,
    epNum?: number,
  ): ContinueWatchingEntry | undefined {
    if (channel?.id != null) {
      const byId = this.seriesProgressByChannelId.get(channel.id);
      if (byId) return byId;
    }
    const sNum =
      seasonNum && seasonNum > 0
        ? seasonNum
        : (channel as any)?.seasonNum ?? (channel as any)?.season_number;
    const eNum = epNum && epNum > 0 ? epNum : channel?.episode_num;
    if (sNum && eNum) {
      return this.seriesProgressByCoord.get(`${sNum}:${eNum}`);
    }
    return undefined;
  }

  private isTvEpisodeCompleted(
    channel?: Channel,
    seasonNum?: number,
    epNum?: number,
  ): boolean {
    if (!channel) return false;
    const chId = channel.id;
    const cached = chId != null ? this.embeddedPlayer.getCachedProgressRecord?.(chId) : undefined;
    const db = this.findDbProgressForEpisode(channel, seasonNum, epNum);
    const active =
      cached && (!db || cached.updated_at >= db.updated_at)
        ? cached
        : db;

    if (active) {
      const pos = Number.isFinite(active.position_sec) && active.position_sec > 0 ? active.position_sec : 0;
      const dur = Number.isFinite(active.duration_sec) && active.duration_sec > 0 ? active.duration_sec : 0;
      const pct =
        Number.isFinite(active.progress_percent) && active.progress_percent >= 0
          ? active.progress_percent
          : dur > 0
            ? (pos / dur) * 100
            : 0;
      if (active.completed || pos > 0 || dur > 0 || pct > 0) {
        return (
          active.completed === true ||
          pct >= 90 ||
          (dur > 30 && pos >= dur - 30) ||
          (dur > 0 && pos / dur >= 0.9)
        );
      }
    }

    return this.embeddedPlayer.isEpisodeCompleted(channel);
  }

  private readLegacyEpisodeProgress(chId?: number): number {
    if (!chId) return 0;
    try {
      const now = Date.now();
      if (!this.cachedLegacyProgressStore || now - this.lastLegacyProgressReadAt > 2000) {
        const storeRaw = localStorage.getItem('fred_tv_watch_progress');
        this.cachedLegacyProgressStore = storeRaw ? JSON.parse(storeRaw) : {};
        this.lastLegacyProgressReadAt = now;
      }
      const entry = this.cachedLegacyProgressStore?.[chId];
      if (entry) {
        const pct =
          typeof entry === 'number'
            ? entry
            : entry.percent ||
              (entry.time && entry.duration > 0 ? (entry.time / entry.duration) * 100 : 0);
        if (pct > 0) return Math.min(100, Math.max(0, Math.round(pct)));
      }
    } catch {}

    try {
      const pctRaw = localStorage.getItem(`watch_progress_${chId}`);
      if (pctRaw) {
        const parsed = parseFloat(pctRaw);
        if (!isNaN(parsed) && parsed > 0) {
          return Math.min(100, Math.max(0, Math.round(parsed)));
        }
      }
    } catch {}

    return 0;
  }

  private updateContinueEpisode(targetEpisode?: Channel): void {
    this.resolveContinueEpisode(targetEpisode);
    this.updateContinueRemainingText();
  }

  private updateContinueRemainingText(): void {
    const ep = this.continueEpisode;
    if (!ep || this.isTvEpisodeCompleted(ep.channel, ep.seasonNum, ep.episodeNum)) {
      this.continueRemainingText = undefined;
      return;
    }
    const chId = ep.channel?.id;
    const cached = chId != null ? this.embeddedPlayer.getCachedProgressRecord?.(chId) : undefined;
    const db = this.findDbProgressForEpisode(ep.channel, ep.seasonNum, ep.episodeNum);
    const active = cached && (!db || cached.updated_at >= db.updated_at) ? cached : db;
    this.continueRemainingText = active
      ? formatRemainingDuration(active.position_sec, active.duration_sec)
      : undefined;
  }

  private resolveContinueEpisode(targetEpisode?: Channel): void {
    if (this.enrichedEpisodes.length === 0) {
      if (!this.continueEpisode) {
        this.continueEpisode = undefined;
      }
      this.highlightedEpisodeId = undefined;
      return;
    }

    const candidate = targetEpisode || this.lastWatchedEpisode;

    if (candidate) {
      const isCandidateCompleted = this.isTvEpisodeCompleted(candidate);
      if (isCandidateCompleted && candidate.id != null) {
        const persistedNext = this.seriesNextEpByChannelId.get(candidate.id);
        if (persistedNext) {
          const nextIdx = this.enrichedEpisodes.findIndex(
            (ep) =>
              ep.channel.id === persistedNext.id ||
              (persistedNext.episode_num != null &&
                ep.episodeNum === persistedNext.episode_num &&
                (persistedNext.season_id == null || persistedNext.season_id === this.selectedSeason?.id)),
          );
          if (nextIdx !== -1) {
            const nextEp = this.enrichedEpisodes[nextIdx];
            this.continueEpisode = nextEp;
            this.highlightedEpisodeId = nextEp.channel.id;
            return;
          }
        }
      }

      const matchedIdx = this.enrichedEpisodes.findIndex(
        (ep) =>
          ep.channel.id === candidate.id ||
          (candidate.episode_num != null &&
            ep.episodeNum === candidate.episode_num &&
            (candidate.season_id == null || candidate.season_id === this.selectedSeason?.id))
      );
      if (matchedIdx !== -1) {
        const matched = this.enrichedEpisodes[matchedIdx];
        if (!isCandidateCompleted) {
          this.continueEpisode = matched;
          this.highlightedEpisodeId = matched.channel.id;
          return;
        } else if (matchedIdx + 1 < this.enrichedEpisodes.length) {
          const nextEp = this.enrichedEpisodes[matchedIdx + 1];
          this.continueEpisode = nextEp;
          this.highlightedEpisodeId = nextEp.channel.id;
          return;
        }
      }
      // If candidate belongs to another season and this.continueEpisode is already watched,
      // retain this.continueEpisode for hero play action, but clear highlightedEpisodeId for current season
      if (this.continueEpisode?.isWatched) {
        this.highlightedEpisodeId = undefined;
        return;
      }
    }

    // Check if any episode in current season was watched (via watch_history or fallback)
    const watchedInSeason = this.enrichedEpisodes.filter((ep) => ep.isWatched);
    if (watchedInSeason.length > 0) {
      const lastWatchedInSeason = watchedInSeason[watchedInSeason.length - 1];
      const lastIdx = this.enrichedEpisodes.indexOf(lastWatchedInSeason);
      const isCompleted = this.isTvEpisodeCompleted(
        lastWatchedInSeason.channel,
        lastWatchedInSeason.seasonNum,
        lastWatchedInSeason.episodeNum,
      );
      if (isCompleted && lastIdx !== -1 && lastIdx + 1 < this.enrichedEpisodes.length) {
        const nextEp = this.enrichedEpisodes[lastIdx + 1];
        this.continueEpisode = nextEp;
        this.highlightedEpisodeId = nextEp.channel.id;
        return;
      }
      this.continueEpisode = lastWatchedInSeason;
      this.highlightedEpisodeId = lastWatchedInSeason.channel.id;
      return;
    }

    // Fallback: If nothing watched in this season, find first unwatched or first episode
    const firstUnwatched = this.enrichedEpisodes.find((ep) => !ep.isWatched);
    this.continueEpisode = firstUnwatched || this.enrichedEpisodes[0];
    this.highlightedEpisodeId = undefined;
  }

  isEpisodeHighlighted(ep: EnrichedEpisode): boolean {
    if (this.highlightedEpisodeId && ep.channel?.id === this.highlightedEpisodeId) {
      return true;
    }
    if (
      this.continueEpisode?.isWatched &&
      this.continueEpisode.seasonNum === ep.seasonNum &&
      this.continueEpisode.episodeNum === ep.episodeNum
    ) {
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------
  getEpisodeProgress(ep: EnrichedEpisode): number {
    const chId = ep.channel?.id;
    if (!chId) return 0;

    // 1. If currently playing/seeking in embedded player, use real-time progress
    if (this.embeddedPlayer.isPlayingEmbedded && this.livePlaybackProgress[chId] !== undefined) {
      return Math.min(100, Math.max(0, Math.round(this.livePlaybackProgress[chId])));
    }

    // 2. Authoritative watch_history / synced cache lookup (O(1), zero per-frame IPC or JSON parse)
    const cached = this.embeddedPlayer.getCachedProgressRecord?.(chId);
    const dbEntry = this.findDbProgressForEpisode(ep.channel, ep.seasonNum, ep.episodeNum);
    const activeDb =
      cached && (!dbEntry || cached.updated_at >= dbEntry.updated_at)
        ? cached
        : dbEntry;

    if (activeDb) {
      const pos = Number.isFinite(activeDb.position_sec) && activeDb.position_sec > 0 ? activeDb.position_sec : 0;
      const dur = Number.isFinite(activeDb.duration_sec) && activeDb.duration_sec > 0 ? activeDb.duration_sec : 0;
      const pct =
        Number.isFinite(activeDb.progress_percent) && activeDb.progress_percent > 0
          ? activeDb.progress_percent
          : dur > 0 && pos > 0
            ? (pos / dur) * 100
            : 0;
      if (activeDb.completed) return 100;
      if (pct > 0 || pos > 0 || dur > 0) {
        return pct > 0 ? Math.min(100, Math.max(1, Math.round(pct))) : 0;
      }
      // If DB record exists cleanly with newer timestamp, do not override with stale localStorage
      if (activeDb.updated_at > 0 && this.seriesProgressLoaded) {
        return 0;
      }
    }

    // 3. Fallback to legacy localStorage ONLY when DB progress is unavailable
    return this.readLegacyEpisodeProgress(chId);
  }

  // Playback & Favorites
  // -------------------------------------------------------------
  async playEpisode(enrichedEp: EnrichedEpisode): Promise<void> {
    if (!enrichedEp.channel || this.isStartingPlayback) return;
    this.isStartingPlayback = true;

    try {
      const epChannel = enrichedEp.channel;
      let playChannel: Channel = {
        ...epChannel,
        id: epChannel.id,
        name: epChannel.name,
        url: epChannel.url,
        media_type: MediaType.movie,
        season_id: epChannel.season_id || this.selectedSeason?.id,
        episode_num: epChannel.episode_num ?? enrichedEp.episodeNum,
        source_id: epChannel.source_id || this.show?.source_id,
        series_id: epChannel.series_id || this.getSeriesIdNumber(),
        favorite: !!epChannel.favorite,
      };

      if (!playChannel.url || !playChannel.source_id) {
        try {
          const results = (await invoke('search', {
            filters: {
              source_ids: playChannel.source_id ? [playChannel.source_id] : Array.from(this.memory.Sources.keys()),
              view_type: ViewMode.All,
              media_types: [MediaType.movie],
              ...(playChannel.series_id && playChannel.season_id
                ? { series_id: playChannel.series_id, season: playChannel.season_id }
                : {}),
              query: playChannel.name,
              page: 1,
              sort: SortType.provider,
              use_keywords: false,
            },
          })) as Channel[];
          const fresh = results?.find((c) => c.id === playChannel.id);
          if (fresh) {
            playChannel = {
              ...fresh,
              media_type: MediaType.movie,
              season_id: playChannel.season_id,
              episode_num: playChannel.episode_num,
              series_id: playChannel.series_id,
              favorite: !!fresh.favorite,
            };
          }
        } catch (err) {
          console.warn('Failed to query fresh episode record:', err);
        }
      }

      invoke('add_last_watched', { id: playChannel.id }).catch(console.error);

      // Persist this played series version preference
      if (this.show && this.selectedVersion) {
        this.versionMatching.savePreferredVersion(
          this.show,
          this.selectedVersion,
          this.enrichment?.releaseYear,
        );
      }

      // Immediately mark as watched in UI
      enrichedEp.isWatched = true;
      (enrichedEp.channel as any).last_watched = Date.now();
      this.lastWatchedEpisode = playChannel;
      this.highlightedEpisodeId = playChannel.id;
      this.continueEpisode = enrichedEp;
      this.updateContinueRemainingText();

      // Format overlay title: "<Series> - S<season>E<episode>: <Episode title>"
      const seriesName = sanitizeShowTitle(this.show?.name || this.cleanTitle);
      const label = formatPlayerEpisodeLabel(seriesName, enrichedEp.title, enrichedEp.episodeNum, enrichedEp.seasonNum);
      const overlayTitle = label.full;

      // Ensure the season containing this episode is loaded so this.enrichedEpisodes matches enrichedEp.seasonNum
      if (this.selectedSeasonNumber !== enrichedEp.seasonNum && this.seasons.length > 0) {
        const targetSeason = this.seasons.find((s, idx) => {
          if (enrichedEp.channel.season_id != null && s.id === enrichedEp.channel.season_id) return true;
          return this.getSeasonNumber(s, idx) === enrichedEp.seasonNum;
        });
        if (targetSeason) {
          await this.selectSeason(targetSeason);
        }
      }

      this.cdr.detectChanges();

      await this.embeddedPlayer.startPlayer(playChannel, 'tv-video-canvas', {
        title: overlayTitle,
        mode: 'episode',
        skipHistory: this.embeddedPlayer.isPlayingEmbedded,
        seriesChannel: this.show,
        seriesTitle: seriesName,
        seasons: this.seasons.map((s, idx) => ({
          id: s.id!,
          seasonNum: this.getSeasonNumber(s, idx),
          name: s.name || `Season ${idx + 1}`,
        })),
        currentSeasonNum: enrichedEp.seasonNum,
        currentEpisodeNum: enrichedEp.episodeNum,
        episodes: this.enrichedEpisodes.map((e) => ({
          id: e.channel.id!,
          channel: e.channel,
          episodeNum: e.episodeNum,
          seasonNum: e.seasonNum,
          title: sanitizeEpisodeTitle(e.title, seriesName, e.episodeNum, e.seasonNum) || `Episode ${e.episodeNum}`,
          stillUrl: e.stillUrl,
          isWatched: e.isWatched,
          isCurrent: e.channel.id === playChannel.id,
          progressPercent: e.progressPercent,
        })),
        onSwitchEpisode: (ch: Channel) => this.onSwitchEpisode(ch),
      });
    } catch (e) {
      console.error('TV episode playback error:', e);
      this.toastr.error('Failed to start episode playback');
      this.error.handleError(e, 'Failed to start episode playback');
    } finally {
      this.isStartingPlayback = false;
      this.cdr.detectChanges();
    }
  }

  async onSwitchEpisode(channel: Channel): Promise<void> {
    let targetEnriched = this.enrichedEpisodes.find(
      (e) => e.channel.id === channel.id,
    );
    if (!targetEnriched) {
      const epNum = channel.episode_num || this.embeddedPlayer.extractEpisodeNumber(channel.name) || 1;
      const epSeason = (channel as any).seasonNum || this.embeddedPlayer.extractSeasonNumber(channel) || this.selectedSeasonNumber;
      targetEnriched = {
        channel,
        episodeNum: epNum,
        seasonNum: epSeason,
        title: channel.name || `Episode ${epNum}`,
      };
    }

    await this.playEpisode(targetEnriched);
  }

  resumeEpisode(): void {
    if (this.continueEpisode) {
      this.playEpisode(this.continueEpisode);
    } else if (this.enrichedEpisodes.length > 0) {
      this.playEpisode(this.enrichedEpisodes[0]);
    }
  }


  toggleFavorite(event?: Event): void {
    if (event) event.stopPropagation();
    if (!this.show) return;

    this.favoritesService.toggleFavorite(this.show);
    if (this.versions?.length) {
      const fav = !!this.show.favorite;
      this.versions.forEach((v) => {
        v.channel.favorite = fav;
      });
    }
    this.cdr.markForCheck();
  }

  // -------------------------------------------------------------
  // Trailer Modal
  // -------------------------------------------------------------
  openTrailer(): void {
    if (this.trailer?.key) {
      const ytUrl = `https://www.youtube-nocookie.com/embed/${this.trailer.key}?autoplay=1`;
      this.safeTrailerUrl = this.sanitizer.bypassSecurityTrustResourceUrl(ytUrl);
      this.showTrailerModal = true;
    }
  }

  closeTrailer(): void {
    this.showTrailerModal = false;
    this.safeTrailerUrl = undefined;
  }

  openTrailerExternal(): void {
    if (this.trailer?.key) {
      const url = `https://www.youtube.com/watch?v=${this.trailer.key}`;
      window.open(url, '_blank');
    }
  }

  // -------------------------------------------------------------
  // More Like This
  // -------------------------------------------------------------
  async loadSimilarShows(show: Channel): Promise<void> {
    const requestId = ++this.similarLoadRequestId;
    this.loadingSimilar = true;
    try {
      this.similarShows = await querySimilarCatalogItems(
        show,
        MediaType.serie,
        Array.from(this.memory.Sources.keys()),
        () => requestId !== this.similarLoadRequestId,
        {
          currentGenres: this.genres,
          currentYear: this.releaseYear,
          getEnrichmentSync: (ch) => this.tmdbEnrichment.getEnrichmentSync(ch),
        },
      );
    } catch (e) {
      if (requestId !== this.similarLoadRequestId) return;
      console.warn('Failed to load similar shows', e);
      this.similarShows = [];
    } finally {
      if (requestId === this.similarLoadRequestId) {
        this.loadingSimilar = false;
        this.cdr.markForCheck();
      }
    }
  }

  async onPlaySimilarClick(show: Channel, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (this.embeddedPlayer.isPlayingEmbedded) {
      await this.embeddedPlayer.stopPlayer();
    }
    await this.embeddedPlayer.playMediaDirectly(show, 'tv-video-canvas');
  }

  selectSimilarShow(channel: Channel): void {
    if (this.embeddedPlayer.isPlayingEmbedded) {
      this.embeddedPlayer.stopPlayer().catch(console.warn);
    }
    this.tvDetailService.setSelectedShow(channel);
    this.initShow(channel);
  }

  scrollSimilar(direction: 'left' | 'right'): void {
    if (!this.similarTrack) return;
    const track = this.similarTrack.nativeElement;
    const scrollAmount = track.clientWidth * 0.75;
    track.scrollBy({
      left: direction === 'left' ? -scrollAmount : scrollAmount,
      behavior: 'smooth',
    });
  }

  onSimilarScroll(): void {
    const canScrollLeft = (this.similarTrack?.nativeElement.scrollLeft || 0) > 1;
    if (this.canScrollSimilarLeft !== canScrollLeft) {
      this.canScrollSimilarLeft = canScrollLeft;
      this.cdr.markForCheck();
    }
  }

  getSimilarArtwork(channel: Channel): string | undefined {
    const cached = this.tmdbEnrichment.getEnrichmentSync(channel);
    if (cached?.posterPath) {
      return getTmdbPosterUrl(cached.posterPath, 'w500');
    }
    return channel.image;
  }

  getSimilarYear(channel: Channel): string | undefined {
    const cached = this.tmdbEnrichment.getEnrichmentSync(channel);
    return cached?.releaseYear || extractYear(channel.name);
  }

  getSimilarTitle(raw?: string): string {
    return cleanMediaTitle(raw);
  }

  onImageError(): void {
    this.imageError = true;
    if (this.show?.image && this.posterUrl !== this.show.image) {
      this.posterUrl = this.show.image;
      this.imageError = false;
    }
  }

  /**
   * Speed-first progressive upgrade: paints w1280 immediately and seamlessly
   * promotes the full-screen backdrop to TMDB 'original' resolution once decoded.
   */
  private upgradeBackdropToOriginal(backdropPath: string, forShowId?: number): void {
    if (!backdropPath || typeof Image === 'undefined') return;
    const originalUrl = getTmdbBackdropUrl(backdropPath, 'original');
    if (!originalUrl || this.backdropUrl === originalUrl) return;

    const reqId = this.enrichmentLoadRequestId;
    const img = new Image();
    const apply = () => {
      if (this.enrichmentLoadRequestId !== reqId) return;
      if (forShowId != null && this.show?.id !== forShowId) return;
      if (this.currentBackdropPath !== backdropPath || this.backdropError) return;
      if (this.backdropUrl !== originalUrl) {
        this.backdropUrl = originalUrl;
        this.cdr.markForCheck();
      }
    };
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(apply, apply);
      } else {
        apply();
      }
    };
    img.src = originalUrl;
  }

  onTitleLogoLoad(): void {
    this.titleLogoLoaded = true;
    this.cdr.markForCheck();
  }

  onTitleLogoError(): void {
    this.titleLogoError = true;
    this.titleLogoLoaded = false;
    this.cdr.markForCheck();
  }

  onBackdropError(): void {
    const orig = resolveFallbackBackdropUrl(
      this.backdropUrl,
      this.isBackdropFallback,
      this.currentBackdropPath || this.enrichment?.backdropPath,
    );
    if (orig) {
      this.backdropUrl = orig;
      this.isBackdropFallback = true;
      this.backdropError = false;
      this.updateAmbientBackground();
      return;
    }
    this.backdropError = true;
    this.backdropUrl = undefined;
    this.updateAmbientBackground();
  }

  goBack(): void {
    if (this.embeddedPlayer.isPlayingEmbedded) {
      this.embeddedPlayer.stopPlayer().catch(console.warn);
    }
    if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigateByUrl('');
    }
  }

}
