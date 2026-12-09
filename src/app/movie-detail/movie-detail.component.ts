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
import { emit, listen, UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ToastrService } from 'ngx-toastr';
import { Subscription } from 'rxjs';
import { ErrorService } from '../error.service';
import { MemoryService } from '../memory.service';
import { Channel } from '../models/channel';
import { Filters } from '../models/filters';
import { MediaType } from '../models/mediaType';
import { SortType } from '../models/sortType';
import { ViewMode } from '../models/viewMode';
import { TmdbCreditCard, TmdbMediaEnrichment, TmdbVideo } from '../models/tmdb';
import { buildCastAndCrewCards } from '../utils/tmdb-credits';
import { MediaVersion } from '../models/version';
import {
  EmbeddedPlayerService,
  WatchProgressRecord,
} from '../services/embedded-player.service';
import { AmbientBackgroundService } from '../services/ambient-background.service';
import { MovieDetailService } from '../services/movie-detail.service';
import { TmdbCacheService } from '../services/tmdb-cache.service';
import { TmdbConfigService } from '../services/tmdb-config.service';
import { TmdbEnrichmentService } from '../services/tmdb-enrichment.service';
import { VersionMatchingService } from '../services/version-matching.service';
import { FavoritesService } from '../services/favorites.service';
import { isInputFocused } from '../utils';
import {
  cleanMediaTitle,
  extractQuality,
  extractYear,
  selectSynopsis,
} from '../utils/media-presentation';
import {
  getTmdbBackdropUrl,
  getTmdbPosterUrl,
  getTmdbProfileUrl,
} from '../utils/tmdb-image';

@Component({
  selector: 'app-movie-detail',
  templateUrl: './movie-detail.component.html',
  styleUrl: './movie-detail.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MovieDetailComponent implements OnInit, AfterViewInit, OnDestroy {
  @HostBinding('class.skeleton-animations-paused')
  skeletonAnimationsPaused = document.hidden;

  movie?: Channel;
  enrichment?: TmdbMediaEnrichment;

  cleanTitle: string = '';
  backdropUrl?: string;
  currentBackdropPath?: string;

  private updateAmbientBackground(): void {
    const art = (!this.backdropError && this.backdropUrl) ? this.backdropUrl : (this.posterUrl || this.movie?.image);
    if (art) {
      this.ambientBackground.setArtwork(art, `movie-${this.movie?.id}`);
    } else {
      this.ambientBackground.resetToDefault(`movie-${this.movie?.id}`);
    }
  }
  posterUrl?: string;
  synopsis?: string;
  isSynopsisLong: boolean = false;
  isSynopsisExpanded: boolean = false;
  releaseYear?: string;
  runtimeText?: string;
  genres: string[] = [];
  qualityBadge?: string;
  rating?: number;
  contentRating?: string;
  voteCount?: number;
  director?: string;
  castAndCrew: TmdbCreditCard[] = [];
  trailer?: TmdbVideo;
  safeTrailerUrl?: SafeResourceUrl;
  showTrailerModal: boolean = false;

  // Versions state
  versions: MediaVersion[] = [];
  selectedVersion?: MediaVersion;
  showVersionsMenu: boolean = false;
  loadingVersions: boolean = false;
  hasWatchProgress: boolean = false;

  similarMovies: Channel[] = [];
  loadingSimilar: boolean = false;
  canScrollSimilarLeft: boolean = false;
  loadingEnrichment: boolean = false;
  skeletonCastPlaceholders: number[] = [1, 2, 3, 4, 5, 6, 7];
  skeletonSimilarPlaceholders: number[] = [1, 2, 3, 4, 5, 6];
  private enrichmentTimeout?: any;
  isStartingPlayback: boolean = false;
  imageError: boolean = false;
  backdropError: boolean = false;
  isBackdropFallback: boolean = false;
  castImageErrors: Set<number> = new Set();

  // Embedded player state (Step 2 POC & Step 4 Controls)
  isPlayingEmbedded: boolean = false;
  isFullscreen: boolean = false;
  private unlistenStopped?: UnlistenFn;
  private unlistenFullscreen?: UnlistenFn;
  private unlistenSyncBounds?: UnlistenFn;
  private unlistenAspect?: UnlistenFn;
  private videoResizeObserver: ResizeObserver | null = null;
  private syncScheduled: boolean = false;
  private boundScrollHandler = () => this.syncVideoBounds();

  private subs: Subscription[] = [];
  private enrichmentLoadRequestId = 0;
  private versionLoadRequestId = 0;
  private similarLoadRequestId = 0;
  private watchProgressRefreshSeq = 0;
  private dbProgressByChannelId = new Map<number, WatchProgressRecord>();
  private dbFetchedChannelIds = new Set<number>();
  @ViewChild('similarTrack') similarTrack?: ElementRef<HTMLDivElement>;

  protected invokeIpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    return invoke<T>(cmd, args);
  }

  constructor(
    private movieDetailService: MovieDetailService,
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
    try {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    } catch {
      window.scrollTo(0, 0);
    }
    if (document.documentElement) {
      document.documentElement.scrollTop = 0;
    }
    if (document.body) {
      document.body.scrollTop = 0;
    }
    const main = document.querySelector('.app-main');
    if (main) {
      main.scrollTop = 0;
    }
  }

  private savedScrollTop: number = 0;
  private savedMainScrollTop: number = 0;
  private lastFullscreenExitAt: number = 0;
  private revealGeneration: number = 0;
  private isWaitingForReveal: boolean = false;
  private cancelPendingReveal?: () => void;

  private saveScrollPosition(): void {
    try {
      this.savedScrollTop = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    } catch {
      this.savedScrollTop = 0;
    }
    const main = document.querySelector('.app-main');
    this.savedMainScrollTop = main ? main.scrollTop : 0;
  }

  private applySavedScrollPosition(): void {
    try {
      window.scrollTo({ top: this.savedScrollTop, behavior: 'instant' as ScrollBehavior });
    } catch {
      window.scrollTo(0, this.savedScrollTop);
    }
    const main = document.querySelector('.app-main');
    if (main) {
      main.scrollTop = this.savedMainScrollTop;
    }
  }

  private restoreScrollPosition(): void {
    this.applySavedScrollPosition();
    requestAnimationFrame(() => {
      this.applySavedScrollPosition();
    });
  }

  private cancelReveal(): void {
    this.revealGeneration++;
    this.isWaitingForReveal = false;
    if (this.cancelPendingReveal) {
      this.cancelPendingReveal();
      this.cancelPendingReveal = undefined;
    }
  }

  private finishEmbeddedReveal(refreshProgress: boolean): void {
    this.cancelPendingReveal = undefined;
    this.isWaitingForReveal = false;
    this.isFullscreen = false;
    document.body.classList.remove('theater-mode-active');
    document.body.classList.remove('fullscreen-player-active');
    this.isPlayingEmbedded = false;
    this.restoreScrollPosition();
    this.cdr.detectChanges();
    if (refreshProgress) {
      void this.refreshAuthoritativeWatchProgress(true);
    }
  }

  private waitForFullscreenResizeThenReveal(exitedFullscreen: boolean, refreshProgress: boolean): void {
    this.cancelReveal();
    if (!exitedFullscreen) {
      this.finishEmbeddedReveal(refreshProgress);
      return;
    }

    this.isWaitingForReveal = true;
    const gen = this.revealGeneration;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;

    const cleanup = () => {
      window.removeEventListener('resize', onResize);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const complete = () => {
      if (settled || gen !== this.revealGeneration) return;
      settled = true;
      cleanup();
      this.finishEmbeddedReveal(refreshProgress);
    };

    const onResize = () => {
      if (settled || gen !== this.revealGeneration) return;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => complete());
    };

    window.addEventListener('resize', onResize, { passive: true });
    timer = setTimeout(() => complete(), 160);
    this.cancelPendingReveal = cleanup;
  }

  ngOnInit(): void {
    this.resetScrollPosition();
    const selected = this.movieDetailService.getSelectedMovie();
    if (!selected) {
      this.goBack();
      return;
    }

    this.initMovie(selected);

    // Synchronize favorite changes from anywhere in the app
    this.subs.push(
      this.favoritesService.favoriteChanged$.subscribe((event) => {
        if (!this.movie) return;
        const matchesMovie = Number(this.movie.id) === Number(event.channelId);
        const matchesVersion = this.versions?.some((v) => Number(v.channel.id) === Number(event.channelId));
        if (matchesMovie || matchesVersion) {
          this.movie.favorite = event.isFavorite;
          if (this.versions?.length) {
            this.versions.forEach((v) => {
              v.channel.favorite = event.isFavorite;
            });
          }
          this.cdr.markForCheck();
        }
      }),
    );

    // Listen for background TMDB updates
    this.subs.push(
      this.tmdbEnrichment.enrichmentUpdated$.subscribe((updated) => {
        if (!this.movie) return;

        const matchesProviderId = Number(updated.providerItemId) === Number(this.movie.id);
        const matchesVersion =
          this.versions?.length > 0 &&
          this.versions.some((v) => Number(v.channel.id) === Number(updated.providerItemId));
        const matchesTmdbId = !!this.enrichment?.tmdbId && updated.tmdbId === this.enrichment.tmdbId;
        const currentCleanTitle = cleanMediaTitle(this.movie.name).toLowerCase();
        const updatedNormTitle = (updated.normalizedTitle || '').toLowerCase();
        const matchesTitle =
          currentCleanTitle.length > 0 &&
          currentCleanTitle === updatedNormTitle &&
          (!this.releaseYear || !updated.releaseYear || this.releaseYear === updated.releaseYear);

        const isMatch = matchesProviderId || matchesVersion || matchesTmdbId || matchesTitle;

        if (isMatch) {
          this.loadingEnrichment = false;
          this.applyEnrichment(updated, this.movie.id);
          if (this.movie?.id && Number(updated.providerItemId) !== Number(this.movie.id)) {
            this.tmdbCache.saveEnrichment({ ...updated, providerItemId: this.movie.id });
          }
        }
      }),
    );

    // Listen for embedded player stopped event (from overlay or MPV EOF)
    listen('embedded-poc-stopped', () => {
      if (this.isStoppingEmbedded || this.isWaitingForReveal) return;
      const shouldStopBackend = this.isPlayingEmbedded;
      if (shouldStopBackend) {
        void this.embeddedPlayer?.flushCurrentProgress?.(this.movie?.id);
      }
      const exitedFullscreen =
        this.isFullscreen ||
        document.body.classList.contains('fullscreen-player-active') ||
        Date.now() - this.lastFullscreenExitAt < 250;
      this.cleanupVideoResizeObserver();
      if (this.isFullscreen) {
        this.isFullscreen = false;
        invoke('set_main_window_fullscreen', { fullscreen: false }).catch(console.warn);
      }
      if (shouldStopBackend) {
        invoke('stop_embedded_poc').catch((e) => console.warn('stop_embedded_poc error', e));
      }
      this.waitForFullscreenResizeThenReveal(exitedFullscreen, true);
    }).then((un) => (this.unlistenStopped = un));

    // Listen for fullscreen state changes from the Rust backend
    listen('player-fullscreen-changed', (event: any) => {
      this.applyFullscreenState(!!event.payload);
    }).then((un) => (this.unlistenFullscreen = un));

    // Listen for video bounds sync triggers from backend (e.g. window resize/restore)
    listen('sync-video-bounds', () => {
      this.syncVideoBounds();
    }).then((un) => (this.unlistenSyncBounds = un));

    // Listen for video display aspect ratio changes from MPV backend
    listen('video-aspect-changed', (event: any) => {
      const aspect = typeof event.payload === 'number' ? event.payload : parseFloat(event.payload);
      if (aspect && !isNaN(aspect) && isFinite(aspect) && aspect > 0) {
        this.updateVideoAspect(aspect);
      }
    }).then((un) => (this.unlistenAspect = un));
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
    this.subs.forEach((s) => s.unsubscribe());
    if (this.enrichmentTimeout) {
      clearTimeout(this.enrichmentTimeout);
      this.enrichmentTimeout = undefined;
    }
    if (this.unlistenStopped) {
      this.unlistenStopped();
      this.unlistenStopped = undefined;
    }
    if (this.unlistenFullscreen) {
      this.unlistenFullscreen();
      this.unlistenFullscreen = undefined;
    }
    if (this.unlistenSyncBounds) {
      this.unlistenSyncBounds();
      this.unlistenSyncBounds = undefined;
    }
    if (this.unlistenAspect) {
      this.unlistenAspect();
      this.unlistenAspect = undefined;
    }
    this.cancelReveal();
    this.cleanupVideoResizeObserver();
    document.body.classList.remove('theater-mode-active');
    document.body.classList.remove('fullscreen-player-active');
    if (this.isFullscreen) {
      this.isFullscreen = false;
      invoke('set_main_window_fullscreen', { fullscreen: false }).catch(console.warn);
    }
    if (this.isPlayingEmbedded) {
      void this.embeddedPlayer?.flushCurrentProgress?.(this.movie?.id);
      invoke('stop_embedded_poc').catch(console.error);
      this.isPlayingEmbedded = false;
    }
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    if (this.isPlayingEmbedded) {
      if (
        event.key === 'Escape' ||
        event.key === 'BrowserBack' ||
        (event.key === 'Backspace' && !isInputFocused())
      ) {
        if (this.isFullscreen) {
          invoke('toggle_player_fullscreen').catch(console.error);
        } else {
          this.stopEmbedded();
        }
        event.preventDefault();
        return;
      }
      if (event.key === ' ' || event.code === 'Space') {
        invoke('send_embedded_poc_ipc', {
          command: JSON.stringify({ command: ['cycle', 'pause'] }),
        }).catch(console.warn);
        event.preventDefault();
        return;
      }
      if (event.key === 'ArrowLeft') {
        emit('player-seek-left').catch(console.warn);
        event.preventDefault();
        return;
      }
      if (event.key === 'ArrowRight') {
        emit('player-seek-right').catch(console.warn);
        event.preventDefault();
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'AudioVolumeUp') {
        emit('player-volume-up').catch(console.warn);
        event.preventDefault();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'AudioVolumeDown') {
        emit('player-volume-down').catch(console.warn);
        event.preventDefault();
        return;
      }
      if (event.key === 'f' || event.key === 'F') {
        invoke('toggle_player_fullscreen').catch(console.error);
        event.preventDefault();
        return;
      }
      if (event.key === 'm' || event.key === 'M') {
        invoke('send_embedded_poc_ipc', {
          command: JSON.stringify({ command: ['cycle', 'mute'] }),
        }).catch(console.warn);
        event.preventDefault();
        return;
      }
      if (
        (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !isInputFocused()
      ) {
        emit('player-sub-delay-up').catch(console.warn);
        event.preventDefault();
        return;
      }
      if (
        (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !isInputFocused()
      ) {
        emit('player-sub-delay-down').catch(console.warn);
        event.preventDefault();
        return;
      }
    }

    if (
      event.key === 'Escape' ||
      event.key === 'BrowserBack' ||
      (event.key === 'Backspace' && !isInputFocused())
    ) {
      if (this.showVersionsMenu) {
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
    if (this.showVersionsMenu) {
      const target = event.target as HTMLElement;
      const container = this.elementRef.nativeElement.querySelector(
        '.versions-dropdown-container',
      );
      if (container && !container.contains(target)) {
        this.showVersionsMenu = false;
      }
    }
  }

  initMovie(movie: Channel): void {
    const enrichmentReqId = ++this.enrichmentLoadRequestId;
    const versionReqId = ++this.versionLoadRequestId;
    this.resetScrollPosition();
    this.showVersionsMenu = false;

    // Reset previous title state completely to prevent stale backdrop/metadata leakage
    this.movie = movie;
    this.cleanTitle = cleanMediaTitle(movie.name);
    this.releaseYear = extractYear(movie.name);
    this.qualityBadge = extractQuality(movie.name);
    this.synopsis = selectSynopsis(movie);
    this.posterUrl = movie.image;
    this.enrichment = undefined;
    this.versions = [];
    this.selectedVersion = undefined;
    this.similarMovies = [];
    this.canScrollSimilarLeft = false;
    this.loadingSimilar = true;
    this.loadingVersions = true;
    this.genres = [];
    this.rating = undefined;
    this.voteCount = undefined;
    this.director = undefined;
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
    this.castImageErrors.clear();
    this.hasWatchProgress = false;
    this.dbProgressByChannelId.clear();
    this.dbFetchedChannelIds.clear();
    this.watchProgressRefreshSeq++;

    // 1. Synchronous cache read: check movie ID, or cached versions for THIS movie
    let cached = this.tmdbEnrichment.getEnrichmentSync(movie);
    if (!cached) {
      const cachedVersions = this.versionMatching.getCachedVersions(movie, this.releaseYear);
      if (cachedVersions?.length) {
        for (const v of cachedVersions) {
          cached = this.tmdbEnrichment.getEnrichmentSync(v.channel);
          if (cached?.backdropPath && cached.backdropVersion === 1) break;
        }
      }
    }

    if (cached) {
      this.applyEnrichment(cached, movie.id);
      // Keep skeleton shimmer active while async enrichment retrieves backdrops if cache lacks one
      this.loadingEnrichment = !this.backdropUrl;
    } else {
      this.loadingEnrichment = true;
    }
    this.updateAmbientBackground();

    // 2. Cache-first async retrieval / background enrichment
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

    this.tmdbEnrichment.getEnrichment(movie, true, 'high')
      .then((res) => {
        if (enrichmentReqId !== this.enrichmentLoadRequestId) return;
        if (res) {
          this.applyEnrichment(res);
        }
      })
      .catch((err) => {
        console.warn('Failed to retrieve enrichment for movie:', err);
      })
      .finally(() => {
        if (enrichmentReqId === this.enrichmentLoadRequestId) {
          this.loadingEnrichment = false;
          this.cdr.markForCheck();
        }
      });

    // 3. Load "More Like This" from existing local catalog
    this.loadSimilarMovies(movie);

    // 4. Load alternative versions from provider catalog
    this.loadVersions(movie);

    // Check synopsis length
    this.checkSynopsisLength();
    this.updateWatchProgress();
    void this.refreshAuthoritativeWatchProgress();
  }

  async loadVersions(movie: Channel): Promise<void> {
    const requestId = ++this.versionLoadRequestId;
    this.loadingVersions = true;
    try {
      const vers = await this.versionMatching.findVersions(
        movie,
        this.enrichment?.releaseYear,
      );
      if (requestId !== this.versionLoadRequestId) return;
      this.versions = vers;

      const versionIds = vers
        .map((v) => v.channel?.id)
        .filter((id): id is number => id != null && id > 0);
      if (versionIds.length > 0) {
        const missingIds = versionIds.filter((id) => !this.dbFetchedChannelIds.has(id));
        if (missingIds.length > 0) {
          try {
            const batchRecords = await this.invokeIpc<WatchProgressRecord[]>(
              'get_watch_progress_batch',
              { channelIds: missingIds },
            );
            missingIds.forEach((id) => this.dbFetchedChannelIds.add(id));
            if (Array.isArray(batchRecords)) {
              this.embeddedPlayer.seedCachedProgressRecords(batchRecords);
              for (const rec of batchRecords) {
                if (rec?.channel_id != null) {
                  this.dbProgressByChannelId.set(rec.channel_id, rec);
                }
              }
            }
          } catch {}
        }
      }
      if (requestId !== this.versionLoadRequestId) return;

      const versionDbRecords = versionIds
        .map((id) => this.dbProgressByChannelId.get(id))
        .filter((r): r is WatchProgressRecord => r != null);

      // Check for previously saved version preference or playback history
      const preferred = this.versionMatching.getPreferredVersion(
        movie,
        this.versions,
        this.enrichment?.releaseYear,
        versionDbRecords,
      );

      const isManual = this.versionMatching.isUserSelectedVersion(movie, this.enrichment?.releaseYear);
      let targetVersion: MediaVersion | undefined;

      if (preferred && isManual) {
        // User explicitly picked this version in the UI - never override it
        targetVersion = preferred;
      } else if (preferred && this.versionMatching.isEnglishVersion(preferred)) {
        // Preferred version is already an English version
        targetVersion = preferred;
      } else {
        // Automatically prefer English whenever available, otherwise fall back to preferred/default
        targetVersion = this.versionMatching.getDefaultVersion(this.versions, movie) || preferred;
      }

      if (targetVersion) {
        this.selectedVersion = targetVersion;
        this.versions.forEach(
          (v) => (v.isSelected = v.channel.id === targetVersion.channel.id),
        );
        if (this.movie && this.movie.id !== targetVersion.channel.id) {
          if (requestId !== this.versionLoadRequestId) return;
          this.movie = targetVersion.channel;
          this.qualityBadge =
            targetVersion.qualityBadge || extractQuality(targetVersion.channel.name);
          if (!this.enrichment || !this.enrichment.backdropPath) {
            const verCached = this.tmdbEnrichment.getEnrichmentSync(targetVersion.channel);
            if (verCached?.backdropPath && verCached.backdropVersion === 1) {
              this.applyEnrichment(verCached, this.movie.id);
            }
          }
        }
      } else {
        this.selectedVersion =
          this.versions.find((v) => v.channel.id === movie.id) || this.versions[0];
        this.versions.forEach(
          (v) => (v.isSelected = v.channel.id === this.selectedVersion?.channel.id),
        );
      }

      // If we still do not have a TMDB backdrop, check if any discovered version has one in cache
      if (!this.enrichment?.backdropPath && this.versions?.length) {
        for (const v of this.versions) {
          const vCached = this.tmdbEnrichment.getEnrichmentSync(v.channel);
          if (vCached?.backdropPath && vCached.backdropVersion === 1) {
            this.applyEnrichment(vCached, this.movie?.id);
            break;
          }
        }
      }
    } catch (err) {
      if (requestId !== this.versionLoadRequestId) return;
      console.warn('Failed to discover versions for movie:', err);
      this.versions = [this.versionMatching.channelToVersion(movie, true)];
      this.selectedVersion = this.versions[0];
    } finally {
      if (requestId === this.versionLoadRequestId) {
        this.loadingVersions = false;
        this.updateWatchProgress();
        this.cdr.markForCheck();
      }
    }
  }

  toggleVersionsMenu(event?: Event): void {
    if (event) event.stopPropagation();
    this.showVersionsMenu = !this.showVersionsMenu;
  }

  selectVersion(ver: MediaVersion): void {
    if (!ver) return;
    if (this.isPlayingEmbedded) {
      this.stopEmbedded();
    }
    this.showVersionsMenu = false;

    // Persist this selection for this grouped title as an explicit user choice
    this.versionMatching.savePreferredVersion(
      this.movie || ver.channel,
      ver,
      this.enrichment?.releaseYear,
      true,
    );

    if (this.movie?.id === ver.channel.id) {
      this.updateWatchProgress();
      return;
    }

    this.movie = ver.channel;
    this.qualityBadge = ver.qualityBadge || extractQuality(ver.channel.name);
    this.selectedVersion = ver;
    this.versions.forEach(
      (v) => (v.isSelected = v.channel.id === ver.channel.id),
    );

    // Preserve existing enrichment for the newly selected version
    if (this.enrichment) {
      this.applyEnrichment(this.enrichment, this.movie?.id);
      this.tmdbCache.saveEnrichment({ ...this.enrichment, providerItemId: ver.channel.id });
    } else {
      const verCached = this.tmdbEnrichment.getEnrichmentSync(ver.channel);
      if (verCached) {
        this.applyEnrichment(verCached, this.movie?.id);
      }
    }

    this.updateWatchProgress();
    this.toastr.info(`Selected ${ver.badgeLabel || ver.cleanTitle}`);
  }

  /** Tracks whether backdrop rotation index has been chosen for the current visit */
  private backdropRotationApplied: boolean = false;

  /**
   * Picks a rotated backdrop path for this detail-screen visit.
   * Only uses eligible backdrop images starting from index 1 (never index 0).
   * Rotates through eligible backdrops on each reopening of the detail screen.
   * Persists the chosen index and path in localStorage.
   */
  private pickRotatedBackdrop(enr: TmdbMediaEnrichment): string | undefined {
    // Only accept backdrops verified by the new selection logic (backdropVersion === 1)
    if (enr.backdropVersion !== 1 || !enr.backdropPath) {
      return undefined;
    }

    const paths = (enr.backdropPaths && enr.backdropPaths.length > 0
      ? enr.backdropPaths
      : [enr.backdropPath]
    ).filter(
      (p) =>
        p &&
        p.trim() !== '' &&
        (!enr.posterPath ||
          p.trim().replace(/^\//, '') !== enr.posterPath.trim().replace(/^\//, '')),
    );

    if (paths.length === 0) {
      this.currentBackdropPath = undefined;
      return undefined;
    }

    // If only one eligible backdrop exists, display it without rotation.
    if (paths.length === 1) {
      this.currentBackdropPath = paths[0];
      return paths[0];
    }

    const storageKey = `lh_backdrop_idx_${enr.tmdbId}`;
    const pathKey = `lh_backdrop_path_${enr.tmdbId}`;

    if (!this.backdropRotationApplied) {
      this.backdropRotationApplied = true;
      try {
        const persistedPath = localStorage.getItem(pathKey);
        const prev = localStorage.getItem(storageKey);
        const prevIdx = prev != null ? parseInt(prev, 10) : -1;

        // If persisted path is not in eligible paths (e.g. was the old index 0 or invalid), start fresh at 0
        const isPersistedValid = !!(persistedPath && paths.includes(persistedPath));
        const nextIdx =
          !isPersistedValid || isNaN(prevIdx) || prevIdx < 0 || prevIdx >= paths.length
            ? 0
            : (prevIdx + 1) % paths.length;

        const chosen = paths[nextIdx] || paths[0];
        localStorage.setItem(storageKey, String(nextIdx));
        localStorage.setItem(pathKey, chosen);
        this.currentBackdropPath = chosen;
        return chosen;
      } catch {
        this.currentBackdropPath = paths[0];
        return paths[0];
      }
    }

    if (this.currentBackdropPath && paths.includes(this.currentBackdropPath)) {
      return this.currentBackdropPath;
    }

    try {
      const persistedPath = localStorage.getItem(pathKey);
      if (persistedPath && paths.includes(persistedPath)) {
        this.currentBackdropPath = persistedPath;
        return persistedPath;
      }
      const idx = parseInt(localStorage.getItem(storageKey) || '0', 10);
      const chosen =
        paths[isNaN(idx) || idx < 0 || idx >= paths.length ? 0 : idx % paths.length] ||
        paths[0];
      this.currentBackdropPath = chosen;
      return chosen;
    } catch {
      this.currentBackdropPath = paths[0];
      return paths[0];
    }
  }

  applyEnrichment(enr: TmdbMediaEnrichment, forMovieId?: number): void {
    if (forMovieId != null && this.movie?.id !== forMovieId) return;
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
      }
    } else {
      this.currentBackdropPath = undefined;
      this.backdropUrl = undefined;
      this.isBackdropFallback = false;
      this.updateAmbientBackground();
    }

    if (enr.posterPath && !this.imageError) {
      const p = getTmdbPosterUrl(enr.posterPath, 'w500');
      if (p) this.posterUrl = p;
    }

    if (enr.overview) {
      this.synopsis = enr.overview;
      this.checkSynopsisLength();
    }

    if (enr.releaseYear) {
      this.releaseYear = enr.releaseYear;
    }

    if (enr.runtime) {
      this.runtimeText = this.formatRuntime(enr.runtime);
    }

    if (enr.genres && enr.genres.length > 0) {
      this.genres = enr.genres;
    }

    if (enr.rating) {
      this.rating = enr.rating;
      this.voteCount = enr.voteCount;
    }

    this.contentRating = enr.contentRating;

    if (enr.director) {
      this.director = enr.director;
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
    if (!mins || mins <= 0) return undefined;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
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

  public async refreshAuthoritativeWatchProgress(forceRefresh: boolean = false): Promise<void> {
    if (!this.movie) return;
    const reqSeq = ++this.watchProgressRefreshSeq;
    const movieAtStart = this.movie;
    const idsToFetch: number[] = [];
    const pushId = (id?: number) => {
      if (id != null && id > 0 && !idsToFetch.includes(id)) {
        if (forceRefresh || !this.dbFetchedChannelIds.has(id)) {
          idsToFetch.push(id);
        }
      }
    };
    pushId(this.movie.id);
    pushId(this.selectedVersion?.channel?.id);
    for (const v of this.versions) {
      pushId(v.channel?.id);
    }

    if (idsToFetch.length > 0) {
      try {
        const records = await this.invokeIpc<WatchProgressRecord[]>(
          'get_watch_progress_batch',
          { channelIds: idsToFetch },
        );
        if (reqSeq !== this.watchProgressRefreshSeq || this.movie !== movieAtStart) {
          return;
        }
        for (const id of idsToFetch) {
          this.dbFetchedChannelIds.add(id);
          if (forceRefresh) {
            this.dbProgressByChannelId.delete(id);
          }
        }
        if (Array.isArray(records)) {
          this.embeddedPlayer.seedCachedProgressRecords(records);
          for (const rec of records) {
            if (rec?.channel_id != null) {
              this.dbProgressByChannelId.set(rec.channel_id, rec);
            }
          }
        }
      } catch {
        // Fallback to cache / localStorage cleanly if DB lookup fails
      }
    }

    this.updateWatchProgress();
  }

  private computeMovieDbRecordState(rec: WatchProgressRecord): {
    hasMetrics: boolean;
    isCompleted: boolean;
    isResumable: boolean;
  } {
    const pos = Number.isFinite(rec.position_sec) && rec.position_sec > 0 ? rec.position_sec : 0;
    const dur = Number.isFinite(rec.duration_sec) && rec.duration_sec > 0 ? rec.duration_sec : 0;
    const pct =
      Number.isFinite(rec.progress_percent) && rec.progress_percent >= 0
        ? rec.progress_percent
        : dur > 0
          ? (pos / dur) * 100
          : 0;
    const hasMetrics = rec.completed || pos > 0 || dur > 0 || pct > 0;
    const isCompleted =
      rec.completed === true ||
      pct >= 95 ||
      (dur > 30 && pos >= dur - 30) ||
      (dur > 0 && pos / dur >= 0.95);
    const isResumable = !isCompleted && (pos > 10 || pct > 1);
    return { hasMetrics, isCompleted, isResumable };
  }

  private getMovieDbRecord(id: number): WatchProgressRecord | undefined {
    const local = this.dbProgressByChannelId.get(id);
    const shared = this.embeddedPlayer.getCachedProgressRecord?.(id);
    if (local && shared) {
      return shared.updated_at > local.updated_at ? shared : local;
    }
    return shared || local;
  }

  updateWatchProgress(): void {
    this.hasWatchProgress = this.checkWatchProgress();
    this.cdr.markForCheck();
  }

  checkWatchProgress(): boolean {
    if (!this.movie) return false;

    const primaryId = this.selectedVersion?.channel?.id ?? this.movie.id;
    const idsToCheck: number[] = [];
    if (primaryId != null) idsToCheck.push(primaryId);
    if (this.movie.id != null && !idsToCheck.includes(this.movie.id)) {
      idsToCheck.push(this.movie.id);
    }
    for (const v of this.versions) {
      if (v.channel?.id != null && !idsToCheck.includes(v.channel.id)) {
        idsToCheck.push(v.channel.id);
      }
    }

    // 1. Check authoritative watch_history DB records first (primary version, then alternates)
    if (primaryId != null) {
      const primaryDb = this.getMovieDbRecord(primaryId);
      if (primaryDb) {
        const primaryState = this.computeMovieDbRecordState(primaryDb);
        if (primaryState.hasMetrics) {
          if (primaryState.isCompleted) {
            return false;
          }
          for (const id of idsToCheck) {
            if (id === primaryId) continue;
            const altDb = this.getMovieDbRecord(id);
            if (altDb && altDb.updated_at > primaryDb.updated_at) {
              const altState = this.computeMovieDbRecordState(altDb);
              if (altState.hasMetrics && altState.isCompleted) {
                return false;
              }
            }
          }
          return primaryState.isResumable;
        }
      }
    }

    let anyDbState = false;
    for (const id of idsToCheck) {
      const dbRec = this.getMovieDbRecord(id);
      if (!dbRec) continue;
      anyDbState = true;
      const state = this.computeMovieDbRecordState(dbRec);
      if (state.hasMetrics) {
        return state.isResumable;
      }
    }

    // 2. Check Channel object properties
    const chAny = this.movie as any;
    if (chAny.progress_percent != null && !isNaN(chAny.progress_percent)) {
      if (chAny.progress_percent >= 95) return false;
      if (chAny.progress_percent > 1) return true;
    }
    if (chAny.progress != null && !isNaN(chAny.progress) && chAny.progress > 10) {
      return true;
    }

    // 3. Fallback to legacy localStorage ONLY when DB progress is absent
    try {
      const storeRaw = localStorage.getItem('fred_tv_watch_progress');
      if (storeRaw) {
        const store = JSON.parse(storeRaw);
        if (store) {
          for (const id of idsToCheck) {
            const entry = store[id];
            if (entry) {
              if (entry.completed === true) continue;
              const time = typeof entry === 'number' ? entry : (entry.time || 0);
              const dur = entry.duration || 0;
              const pct = entry.percent || (dur > 0 ? (time / dur) * 100 : 0);
              if (dur > 0 && (time >= dur - 30 || pct >= 95)) {
                continue;
              }
              if (time > 10 || pct > 1) {
                return true;
              }
            }
          }
        }
      }
    } catch {}

    try {
      for (const id of idsToCheck) {
        const pctRaw = localStorage.getItem(`watch_progress_${id}`);
        if (pctRaw) {
          const pct = parseFloat(pctRaw);
          if (!isNaN(pct) && pct > 1 && pct < 95) {
            return true;
          }
        }
        const posRaw = localStorage.getItem(`playback_pos_${id}`);
        if (posRaw) {
          const pos = parseFloat(posRaw);
          const durRaw = localStorage.getItem(`playback_dur_${id}`);
          const dur = durRaw ? parseFloat(durRaw) : 0;
          if (dur > 0 && (pos >= dur - 30 || (pos / dur) >= 0.95)) {
            continue;
          }
          if (!isNaN(pos) && pos > 10) {
            return true;
          }
        }
      }
    } catch {}

    // 4. Legacy last_watched fallback only when DB has no record for primary channel
    if (!anyDbState && chAny.last_watched != null && chAny.last_watched > 0) {
      return true;
    }

    return false;
  }

  async watchNow(): Promise<void> {
    if (!this.movie || this.isStartingPlayback) return;

    if (this.isPlayingEmbedded) {
      await this.stopEmbedded();
      return;
    }

    this.isStartingPlayback = true;

    try {
      let playChannel: Channel = {
        ...this.movie,
        id: this.movie.id,
        name: this.movie.name || this.cleanTitle,
        url: this.movie.url,
        media_type: MediaType.movie,
        source_id: this.movie.source_id,
        favorite: !!this.movie.favorite,
      };

      // Fallback: reload fresh channel data from SQLite if url or source_id is missing
      if (!playChannel.url || !playChannel.source_id) {
        try {
          const results = (await invoke('search', {
            filters: {
              source_ids: playChannel.source_id ? [playChannel.source_id] : Array.from(this.memory.Sources.keys()),
              view_type: ViewMode.All,
              media_types: [MediaType.movie],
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
              favorite: !!fresh.favorite,
            };
            this.movie = playChannel;
          }
        } catch (err) {
          console.warn('Failed to query fresh channel record:', err);
        }
      }

      // Resolve authoritative playback progress via Phase 4A helper BEFORE add_last_watched
      let startTime = 0;
      let savedDuration = 0;
      if (playChannel.id != null) {
        const resolved = await this.embeddedPlayer.resolveAuthoritativeProgress(
          playChannel.id,
          playChannel,
          'movie',
        );
        startTime = resolved.positionSec;
        savedDuration = resolved.durationSec;
        const freshCached = this.embeddedPlayer.getCachedProgressRecord(playChannel.id);
        if (freshCached) {
          this.dbFetchedChannelIds.add(playChannel.id);
          this.dbProgressByChannelId.set(playChannel.id, freshCached);
        }
      }

      if (playChannel.id != null) {
        if (typeof this.embeddedPlayer?.markLastWatched === 'function') {
          void this.embeddedPlayer.markLastWatched(playChannel.id);
        } else {
          invoke('add_last_watched', { id: playChannel.id }).catch(console.error);
        }
      }

      // Persist this played version preference
      if (this.movie && this.selectedVersion) {
        this.versionMatching.savePreferredVersion(
          this.movie,
          this.selectedVersion,
          this.enrichment?.releaseYear,
        );
      }

      // Save scroll position before activating theater mode
      this.cancelReveal();
      this.saveScrollPosition();

      // Render the embedded video canvas host in DOM in theater mode
      this.isPlayingEmbedded = true;
      document.body.classList.add('theater-mode-active');
      this.cdr.detectChanges();

      // Wait a frame so layout/bounding rect computes
      await new Promise((resolve) => requestAnimationFrame(resolve));

      const el = document.getElementById('movie-video-canvas');
      let x = 0, y = 0, width = 800, height = 600;
      if (el) {
        const rect = el.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        x = Math.round(rect.x * dpr);
        y = Math.round(rect.y * dpr);
        width = Math.round(rect.width * dpr);
        height = Math.round(rect.height * dpr);
      }

      const displayTitle = this.cleanTitle || cleanMediaTitle(playChannel.name);
      const playerChannel: Channel = {
        ...playChannel,
        name: displayTitle,
      };
      this.embeddedPlayer?.registerExternalPlaybackChannel?.(playerChannel, 'movie');

      await invoke('start_embedded_player', {
        channel: playerChannel,
        x,
        y,
        width,
        height,
        zOrder: 'top',
      });

      emit('embedded-player-started', {
        name: displayTitle,
        channel_id: playChannel.id,
        channelId: playChannel.id,
        url: playChannel.url,
        source_id: playChannel.source_id,
        startTime,
        duration: savedDuration,
        mode: 'movie',
        stableMediaKey: this.embeddedPlayer.computeStableMediaKey(playerChannel, {
          title: displayTitle,
          mode: 'movie',
        }),
      }).catch(console.warn);

      this.embeddedPlayer.emitPlaybackSegments(playerChannel, {
        mode: 'movie',
        seriesTitle: displayTitle,
      }).catch(console.warn);

      this.setupVideoResizeObserver();
      setTimeout(() => this.syncVideoBounds(), 50);
      setTimeout(() => this.syncVideoBounds(), 150);
    } catch (e) {
      console.error('Movie embedded playback error:', e);
      this.cleanupVideoResizeObserver();
      this.isPlayingEmbedded = false;
      document.body.classList.remove('theater-mode-active');
      document.body.classList.remove('fullscreen-player-active');
      this.restoreScrollPosition();
      this.error.handleError(e, 'Failed to start embedded playback');
    } finally {
      this.isStartingPlayback = false;
      this.cdr.detectChanges();
    }
  }



  private isStoppingEmbedded = false;

  async stopEmbedded(): Promise<void> {
    this.isStoppingEmbedded = true;
    const exitedFullscreen =
      this.isFullscreen ||
      document.body.classList.contains('fullscreen-player-active') ||
      Date.now() - this.lastFullscreenExitAt < 250;
    try {
      if (typeof this.embeddedPlayer?.flushCurrentProgress === 'function') {
        await this.embeddedPlayer.flushCurrentProgress(this.movie?.id);
      }
      this.cleanupVideoResizeObserver();
      try {
        await invoke('stop_embedded_poc');
      } catch (e) {
        console.warn('stop_embedded_poc error', e);
      }
      if (this.isFullscreen) {
        this.isFullscreen = false;
        try {
          await invoke('set_main_window_fullscreen', { fullscreen: false });
        } catch {}
      }
      this.waitForFullscreenResizeThenReveal(exitedFullscreen, true);
    } finally {
      this.isStoppingEmbedded = false;
    }
  }

  updateVideoAspect(_aspect: number): void {
    // Theater mode fills the whole content area; MPV letterboxes automatically.
  }

  applyFullscreenState(isFs: boolean): void {
    this.isFullscreen = isFs;
    if (isFs) {
      document.body.classList.add('fullscreen-player-active');
    } else {
      this.lastFullscreenExitAt = Date.now();
      document.body.classList.remove('fullscreen-player-active');
      if (this.isPlayingEmbedded && !this.isStoppingEmbedded && !this.isWaitingForReveal) {
        setTimeout(() => this.syncVideoBounds(true), 50);
      }
    }
    this.cdr.detectChanges();
  }

  async toggleFullscreen(): Promise<void> {
    if (!this.isPlayingEmbedded) return;
    try {
      await invoke('toggle_player_fullscreen');
    } catch (e) {
      console.warn('Failed to toggle fullscreen:', e);
    }
  }

  syncVideoBounds(immediate: boolean = false): void {
    if (!this.isPlayingEmbedded || this.isFullscreen) return;
    const doSync = () => {
      this.syncScheduled = false;
      if (!this.isPlayingEmbedded || this.isFullscreen) return;
      const el = document.getElementById('movie-video-canvas');
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const x = Math.round(rect.x * dpr);
      const y = Math.round(rect.y * dpr);
      const width = Math.round(rect.width * dpr);
      const height = Math.round(rect.height * dpr);
      if (width <= 0 || height <= 0) return;

      invoke('resize_embedded_poc', { x, y, width, height }).catch((err) => {
        console.warn('resize_embedded_poc error', err);
      });
    };

    if (immediate) {
      doSync();
      return;
    }

    if (this.syncScheduled) return;
    this.syncScheduled = true;
    requestAnimationFrame(doSync);
  }

  setupVideoResizeObserver(): void {
    this.cleanupVideoResizeObserver();
    const el = document.getElementById('movie-video-canvas');
    if (!el) return;
    if (typeof ResizeObserver !== 'undefined') {
      this.videoResizeObserver = new ResizeObserver(() => {
        this.syncVideoBounds();
      });
      this.videoResizeObserver.observe(el);
      const parent = el.parentElement;
      if (parent) {
        this.videoResizeObserver.observe(parent);
      }
    }

    const appMain = document.querySelector('.app-main');
    if (appMain) {
      appMain.addEventListener('scroll', this.boundScrollHandler, { passive: true });
    }
    window.addEventListener('scroll', this.boundScrollHandler, { passive: true });
    window.addEventListener('resize', this.boundScrollHandler, { passive: true });
  }

  cleanupVideoResizeObserver(): void {
    if (this.videoResizeObserver) {
      this.videoResizeObserver.disconnect();
      this.videoResizeObserver = null;
    }
    const appMain = document.querySelector('.app-main');
    if (appMain) {
      appMain.removeEventListener('scroll', this.boundScrollHandler);
    }
    window.removeEventListener('scroll', this.boundScrollHandler);
    window.removeEventListener('resize', this.boundScrollHandler);
  }

  toggleFavorite(event?: Event): void {
    if (event) event.stopPropagation();
    if (!this.movie) return;

    this.favoritesService.toggleFavorite(this.movie);
    if (this.versions?.length) {
      const fav = !!this.movie.favorite;
      this.versions.forEach((v) => {
        v.channel.favorite = fav;
      });
    }
    this.cdr.markForCheck();
  }

  openTrailer(): void {
    if (this.trailer && this.safeTrailerUrl) {
      this.showTrailerModal = true;
    }
  }

  closeTrailer(): void {
    this.showTrailerModal = false;
  }

  openTrailerExternal(): void {
    if (this.trailer?.key) {
      const url = `https://www.youtube.com/watch?v=${this.trailer.key}`;
      window.open(url, '_blank');
    }
  }

  async loadSimilarMovies(movie: Channel): Promise<void> {
    const requestId = ++this.similarLoadRequestId;
    this.loadingSimilar = true;
    try {
      const sourceIds = movie.source_id
        ? [movie.source_id]
        : Array.from(this.memory.Sources.keys());

      // Query local SQLite for movies sharing the same group/category
      const filters: Filters = {
        source_ids: sourceIds,
        group_id: movie.group_id,
        media_types: [MediaType.movie],
        view_type: ViewMode.All,
        use_keywords: false,
        page: 1,
        sort: SortType.alphabeticalAscending,
      };

      let results = (await invoke('search', { filters })) as Channel[];
      if (requestId !== this.similarLoadRequestId) return;
      let filtered = (results || []).filter((m) => m.id !== movie.id);

      // If category has few items, fallback to general movies from provider
      if (filtered.length < 4) {
        const fallbackFilters: Filters = {
          source_ids: sourceIds,
          media_types: [MediaType.movie],
          view_type: ViewMode.All,
          use_keywords: false,
          page: 1,
          sort: SortType.provider,
        };
        const fallbackRes = (await invoke('search', { filters: fallbackFilters })) as Channel[];
        if (requestId !== this.similarLoadRequestId) return;
        const extra = (fallbackRes || []).filter((m) => m.id !== movie.id && !filtered.some(f => f.id === m.id));
        filtered = filtered.concat(extra);
      }

      this.similarMovies = filtered.slice(0, 18);
    } catch (e) {
      if (requestId !== this.similarLoadRequestId) return;
      console.warn('Failed to load similar movies', e);
      this.similarMovies = [];
    } finally {
      if (requestId === this.similarLoadRequestId) {
        this.loadingSimilar = false;
        this.cdr.markForCheck();
      }
    }
  }

  async onPlaySimilarClick(movie: Channel, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (this.isPlayingEmbedded) {
      await this.stopEmbedded();
    }
    await this.embeddedPlayer.playMediaDirectly(movie, 'movie-video-canvas');
  }

  selectSimilarMovie(channel: Channel): void {
    if (this.isPlayingEmbedded) {
      this.stopEmbedded();
    }
    this.movieDetailService.setSelectedMovie(channel);
    this.initMovie(channel);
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
    if (this.movie?.image && this.posterUrl !== this.movie.image) {
      this.posterUrl = this.movie.image;
      this.imageError = false;
    }
  }

  onBackdropError(): void {
    if (this.backdropUrl && !this.isBackdropFallback) {
      const path = this.currentBackdropPath || this.enrichment?.backdropPath;
      if (path && this.backdropUrl.includes('/w1280/')) {
        const orig = getTmdbBackdropUrl(path, 'original');
        if (orig && orig !== this.backdropUrl) {
          this.backdropUrl = orig;
          this.isBackdropFallback = true;
          this.backdropError = false;
          this.updateAmbientBackground();
          return;
        }
      }
    }
    this.backdropError = true;
    this.backdropUrl = undefined;
    this.updateAmbientBackground();
  }

  goBack(): void {
    if (this.isPlayingEmbedded) {
      this.stopEmbedded();
    }
    if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigateByUrl('');
    }
  }
}
