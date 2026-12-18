import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  EventEmitter,
  Input,
  NgZone,
  OnChanges,
  OnDestroy,
  OnInit,
  Optional,
  Output,
  SimpleChanges,
  ViewChild,
} from "@angular/core";
import { MatMenuTrigger } from "@angular/material/menu";
import { Channel } from "../models/channel";
import { MemoryService } from "../memory.service";
import { MediaType } from "../models/mediaType";
import { invoke } from "@tauri-apps/api/core";
import { ToastrService } from "ngx-toastr";
import { ErrorService } from "../error.service";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { EditChannelModalComponent } from "../edit-channel-modal/edit-channel-modal.component";
import { EditGroupModalComponent } from "../edit-group-modal/edit-group-modal.component";
import { DeleteGroupModalComponent } from "../delete-group-modal/delete-group-modal.component";
import { EpgModalComponent } from "../epg-modal/epg-modal.component";
import { EPG } from "../models/epg";
import { RestreamModalComponent } from "../restream-modal/restream-modal.component";
import { Subscription } from "rxjs";
import { save } from "@tauri-apps/plugin-dialog";
import { CHANNEL_EXTENSION, GROUP_EXTENSION } from "../models/extensions";
import { sanitizeFileName } from "../utils";
import { NodeType, fromMediaType } from "../models/nodeType";

import { ViewMode } from "../models/viewMode";
import { MovieDetailService } from "../services/movie-detail.service";
import { TvDetailService } from "../services/tv-detail.service";
import { PinService } from "../services/pin.service";
import { EmbeddedPlayerService } from "../services/embedded-player.service";
import { FavoritesService } from "../services/favorites.service";
import { HomeDiscoveryStateService } from "../services/home-discovery-state.service";
import { SearchStateService } from "../services/search-state.service";
import { VersionMatchingService } from "../services/version-matching.service";
import { NavTab } from "../models/navTab";
import { cleanMediaTitle, extractYear } from "../utils/media-presentation";
import { EpgQueueManager } from "../services/epg-queue-manager";
import { TmdbEnrichmentService } from "../services/tmdb-enrichment.service";

@Component({
  selector: "app-channel-tile",
  templateUrl: "./channel-tile.component.html",
  styleUrl: "./channel-tile.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChannelTileComponent implements OnInit, OnDestroy, OnChanges {
  constructor(
    public memory: MemoryService,
    private toastr: ToastrService,
    private error: ErrorService,
    private modal: NgbModal,
    private movieDetailService: MovieDetailService,
    private tvDetailService: TvDetailService,
    public pinService: PinService,
    public embeddedPlayer: EmbeddedPlayerService,
    private favoritesService: FavoritesService,
    private discoveryState: HomeDiscoveryStateService,
    private searchStateService: SearchStateService,
    private versionMatching: VersionMatchingService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    @Optional() private tmdbEnrichment?: TmdbEnrichmentService,
  ) { }
  @Input() channel?: Channel;
  @Input() id!: number;
  @Input() viewMode: number = 0;
  @Input() isLiveTvCard?: boolean;
  @Input() uniformPoster: boolean = false;
  @Input() selectable: boolean = false;
  @Input() selected: boolean = false;
  @Input() historyTimeLabel?: string;
  @Input() historyProgressPercent?: number;
  @Output() unhidden = new EventEmitter<Channel>();
  @Output() removedFromHistory = new EventEmitter<Channel>();
  @Output() selectionToggled = new EventEmitter<Channel>();
  @ViewChild(MatMenuTrigger, { static: true }) matMenuTrigger!: MatMenuTrigger;
  menuTopLeftPosition = { x: 0, y: 0 };
  showImage: boolean = true;
  starting: boolean = false;
  alreadyHidden = false;
  mediaTypeEnum = MediaType;
  viewModeEnum = ViewMode;
  subscriptions: Subscription[] = [];
  fade = false;
  nowPlayingEpg?: EPG;
  private isDestroyed = false;
  private unsubEpgTick?: () => void;
  private epgPendingChannelId: number | null = null;

  // Precomputed properties to avoid thousands of template method calls per second
  cleanTitle: string = '';
  releaseYear: string = '';
  sourceName: string = '';
  epgTimeDisplay: string = '';
  epgProgress: number = 0;
  isCard: boolean = true;
  isLivestreamChannel: boolean = false;
  isLiveTvMode: boolean = false;
  isGroupTile: boolean = false;
  isSeriesTile: boolean = false;
  isMovieTile: boolean = false;

  static brokenImages: Set<string> = new Set();

  ngOnInit(): void {
    this.updateChannelState();
    this.subscriptions.push(
      this.favoritesService.favoriteChanged$.subscribe((event) => {
        if (this.channel && Number(this.channel.id) === Number(event.channelId)) {
          this.channel.favorite = event.isFavorite;
          if (this.viewMode === ViewMode.Favorites && !event.isFavorite) {
            this.fade = true;
          }
          this.cdr.markForCheck();
        }
      }),
    );
    if (this.tmdbEnrichment?.enrichmentUpdated$) {
      this.subscriptions.push(
        this.tmdbEnrichment.enrichmentUpdated$.subscribe((updated) => {
          if (
            this.channel &&
            !this.releaseYear &&
            !this.isGroupTile &&
            !this.isLivestreamChannel &&
            !this.isLiveTvMode &&
            Number(updated.providerItemId) === Number(this.channel.id) &&
            updated.releaseYear
          ) {
            this.releaseYear = updated.releaseYear;
            this.cdr.markForCheck();
          }
        }),
      );
    }
    this.syncEpgTickSubscription();
    if (this.isEpgEligible()) {
      this.loadNowPlayingEPG();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    const chChange = changes['channel'];
    if (chChange) {
      const prev = chChange.previousValue as Channel | undefined;
      const curr = chChange.currentValue as Channel | undefined;

      this.updateChannelState();

      // If channel ID is identical, keep existing EPG and image state intact (prevents layout shifts & flickering)
      if (prev && curr && prev.id === curr.id) {
        if (this.tmdbEnrichment?.enrichmentUpdated$) {
      this.subscriptions.push(
        this.tmdbEnrichment.enrichmentUpdated$.subscribe((updated) => {
          if (
            this.channel &&
            !this.releaseYear &&
            !this.isGroupTile &&
            !this.isLivestreamChannel &&
            !this.isLiveTvMode &&
            Number(updated.providerItemId) === Number(this.channel.id) &&
            updated.releaseYear
          ) {
            this.releaseYear = updated.releaseYear;
            this.cdr.markForCheck();
          }
        }),
      );
    }
    this.syncEpgTickSubscription();
        this.cdr.markForCheck();
        return;
      }

      // Channel ID changed or initial assignment
      if (curr?.id) {
        const cached = EpgQueueManager.getCached(curr.id);
        if (cached !== undefined) {
          this.nowPlayingEpg = cached || undefined;
          this.updateEpgDisplay();
        } else {
          this.nowPlayingEpg = undefined;
          this.epgTimeDisplay = '';
          this.epgProgress = 0;
          if (this.isEpgEligible()) {
            this.loadNowPlayingEPG();
          }
        }
      } else {
        this.nowPlayingEpg = undefined;
        this.epgTimeDisplay = '';
        this.epgProgress = 0;
      }
    }
    if (this.tmdbEnrichment?.enrichmentUpdated$) {
      this.subscriptions.push(
        this.tmdbEnrichment.enrichmentUpdated$.subscribe((updated) => {
          if (
            this.channel &&
            !this.releaseYear &&
            !this.isGroupTile &&
            !this.isLivestreamChannel &&
            !this.isLiveTvMode &&
            Number(updated.providerItemId) === Number(this.channel.id) &&
            updated.releaseYear
          ) {
            this.releaseYear = updated.releaseYear;
            this.cdr.markForCheck();
          }
        }),
      );
    }
    this.syncEpgTickSubscription();
    this.cdr.markForCheck();
  }

  private updateChannelState(): void {
    if (!this.channel) {
      this.cleanTitle = '';
      this.releaseYear = '';
      this.sourceName = '';
      this.isCard = true;
      this.isLivestreamChannel = false;
      this.isLiveTvMode = false;
      this.isGroupTile = false;
      this.isSeriesTile = false;
      this.isMovieTile = false;
      return;
    }

    this.cleanTitle = cleanMediaTitle(this.channel.name || '');
    this.sourceName = this.channel.source_id ? this.memory.Sources.get(this.channel.source_id)?.name || '' : '';
    this.isCard = this.memory.activeNavTab.value !== NavTab.Settings;
    this.isLivestreamChannel = this.channel.media_type === MediaType.livestream;
    this.isLiveTvMode = !!this.isLiveTvCard || this.memory.activeNavTab.value === NavTab.LiveTV;
    this.isGroupTile = this.channel.media_type === MediaType.group;
    this.isSeriesTile = this.channel.media_type === MediaType.serie;
    this.isMovieTile = this.channel.media_type === MediaType.movie;
    this.releaseYear =
      !this.isGroupTile && !this.isLivestreamChannel && !this.isLiveTvMode
        ? extractYear(this.channel.name) ||
          this.tmdbEnrichment?.getEnrichmentSync(this.channel)?.releaseYear ||
          ''
        : '';

    if (this.channel.image && ChannelTileComponent.brokenImages.has(this.channel.image)) {
      this.showImage = false;
    } else {
      this.showImage = true;
    }
  }

  get isNonClickableHiddenGroup(): boolean {
    return !this.selectable && this.viewMode === ViewMode.Hidden && this.isGroupTile;
  }

  onSpaceKey(event: Event): void {
    if (!this.selectable) return;
    event.preventDefault();
    void this.click();
  }

  async onPlayClick(event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (this.selectable) {
      await this.click();
      return;
    }
    if (this.starting || this.isNonClickableHiddenGroup) return;
    if (this.isGroup()) {
      this.click();
      return;
    }
    if (this.channel) {
      this.starting = true;
      this.cdr.markForCheck();
      try {
        const canvas = this.embeddedPlayer.resolveVideoCanvasId();
        await this.embeddedPlayer.playMediaDirectly(this.channel, canvas);
      } catch (e) {
        this.error.handleError(e, 'Failed to start playback');
      } finally {
        this.starting = false;
        this.cdr.markForCheck();
      }
    }
  }

  async click() {
    if (this.selectable) {
      if (this.channel) {
        this.selectionToggled.emit(this.channel);
      }
      return;
    }
    if (this.starting === true || this.isNonClickableHiddenGroup) {
      return;
    }
    if (this.channel?.media_type === MediaType.serie) {
      this.tvDetailService.openTvDetail(this.channel);
      return;
    }
    if (
      this.channel?.media_type == MediaType.group ||
      this.channel?.media_type == MediaType.season
    ) {
      this.memory.SetNode.next({
        id: this.channel.id!,
        name: this.channel.name!,
        type: fromMediaType(this.channel.media_type),
        sourceId: this.channel.source_id,
      });
      return;
    }
    const isEpisode = !!(this.channel?.season_id != null || this.channel?.episode_num != null);
    if (this.channel?.media_type === MediaType.movie && !isEpisode) {
      this.movieDetailService.openMovieDetail(this.channel);
      return;
    }
    this.starting = true;
    this.cdr.markForCheck();
    this.memory.SetFocus.next(this.id);
    const playChannel = {
      ...this.channel,
      media_type: this.channel?.media_type,
      favorite: !!this.channel?.favorite,
    };
    invoke("add_last_watched", { id: this.channel?.id }).catch((e) => {
      console.error(e);
      this.error.handleError(e);
    });

    if (this.channel?.media_type === MediaType.livestream || this.isLiveTv()) {
      try {
        const canvas = this.embeddedPlayer.resolveVideoCanvasId();
        await this.embeddedPlayer.startPlayer(playChannel, canvas, {
          title: cleanMediaTitle(this.channel?.name || 'Live TV'),
          mode: 'live',
        });
      } catch (err) {
        console.warn('Failed to start embedded live player:', err);
        this.error.handleError(err);
      }
      this.starting = false;
      this.cdr.markForCheck();
      return;
    }

    try {
      const mode = isEpisode ? 'episode' : 'movie';
      const canvas = this.embeddedPlayer.resolveVideoCanvasId();
      await this.embeddedPlayer.startPlayer(playChannel, canvas, {
        title: cleanMediaTitle(this.channel?.name || (isEpisode ? 'Episode' : 'Video')),
        mode,
      });
    } catch (err) {
      console.warn('Failed to start embedded player:', err);
      this.error.handleError(err);
    }
    this.starting = false;
    this.cdr.markForCheck();
  }

  onRightClick(event: MouseEvent) {
    if (this.selectable) {
      event.preventDefault();
      return;
    }
    if (!this.channel || this.channel.media_type == MediaType.season) return;
    this.alreadyHidden = !!this.channel.hidden || this.viewMode === ViewMode.Hidden;
    if (!this.hasContextMenuItems()) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    this.menuTopLeftPosition.x = event.clientX;
    this.menuTopLeftPosition.y = event.clientY;
    if (this.memory.currentContextMenu?.menuOpen) this.memory.currentContextMenu.closeMenu();
    this.memory.currentContextMenu = this.matMenuTrigger;
    this.matMenuTrigger.openMenu();
  }

  isPinned(): boolean {
    if (!this.channel) return false;
    return this.pinService.isPinned(this.channel, this.memory.activeNavTab.value);
  }

  canPin(): boolean {
    if (
      !this.channel ||
      this.channel.media_type === MediaType.season ||
      this.viewMode === ViewMode.History ||
      this.viewMode === ViewMode.Hidden ||
      this.channel.hidden
    ) {
      return false;
    }
    const tab = this.memory.activeNavTab.value;
    return (
      tab === NavTab.LiveTV ||
      tab === NavTab.Movies ||
      tab === NavTab.TVShows ||
      this.channel.media_type === MediaType.livestream ||
      this.channel.media_type === MediaType.movie ||
      this.channel.media_type === MediaType.serie ||
      this.channel.media_type === MediaType.group
    );
  }

  canShowRemoveFromHistory(): boolean {
    return !!this.channel && this.viewMode === ViewMode.History;
  }

  canShowHide(): boolean {
    return (
      !!this.channel &&
      this.channel.media_type !== MediaType.season &&
      !this.isCustom() &&
      this.viewMode !== ViewMode.History
    );
  }

  canShowEpg(): boolean {
    return (
      !!this.channel &&
      this.viewMode !== ViewMode.History &&
      this.viewMode !== ViewMode.Hidden &&
      this.showEPG()
    );
  }

  canShowRestream(): boolean {
    return (
      !!this.channel &&
      this.viewMode !== ViewMode.History &&
      this.viewMode !== ViewMode.Hidden &&
      this.isLivestream()
    );
  }

  canShowCustomActions(): boolean {
    return (
      !!this.channel &&
      this.viewMode !== ViewMode.History &&
      this.viewMode !== ViewMode.Hidden &&
      this.isCustom()
    );
  }

  hasSecondaryMenuItems(): boolean {
    return (
      this.canShowRemoveFromHistory() ||
      this.canShowHide() ||
      this.canShowEpg() ||
      this.canShowRestream() ||
      this.canShowCustomActions()
    );
  }

  hasContextMenuItems(): boolean {
    return this.canPin() || this.hasSecondaryMenuItems();
  }

  togglePin(): void {
    if (!this.channel) return;
    const tab = this.pinService.getTabForChannel(this.channel, this.memory.activeNavTab.value);
    const wasPinned = this.isPinned();
    this.pinService.togglePin(this.channel, tab);
    const name = cleanMediaTitle(this.channel.name || '');
    if (wasPinned) {
      this.toastr.success(`Unpinned "${name}"`);
    } else {
      this.toastr.success(`Pinned "${name}"`);
    }
    this.cdr.markForCheck();
  }

  onError(event: Event) {
    this.showImage = false;
    if (this.channel?.image) {
      ChannelTileComponent.brokenImages.add(this.channel.image);
    }
    this.cdr.markForCheck();
  }

  favorite() {
    if (!this.channel) return;
    this.favoritesService.toggleFavorite(this.channel);
    if (this.viewMode === ViewMode.Favorites) {
      this.fade = !this.channel.favorite;
    }
    this.cdr.markForCheck();
  }

  async removeFromHistory() {
    try {
      await invoke("remove_from_history", { id: this.channel!.id });
      if (this.channel?.id != null) {
        this.embeddedPlayer.clearWatchHistoryCaches([this.channel.id]);
      }
      if (this.channel) {
        this.removedFromHistory.emit(this.channel);
      }
      this.memory.Refresh.next(false);
      this.toastr.success(`Removed "${this.channel?.name}" from history`);
      this.cdr.markForCheck();
    } catch (e) {
      this.error.handleError(e, `Failed to remove "${this.channel?.name}" from history`);
    }
  }

  private unpinChannels(channels: Channel[]): void {
    for (const ch of channels) {
      if (this.pinService.isPinned(ch)) {
        this.pinService.unpin(ch);
      }
    }
  }

  async unhideItem(event?: MouseEvent) {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    const isGroup = this.channel?.media_type === MediaType.group;

    try {
      if (isGroup) {
        await invoke("hide_group", { id: this.channel!.id, hidden: false });
        this.channel!.hidden = false;
        if (this.channel?.id != null) {
          this.versionMatching.removeUnhiddenItems([], [this.channel.id]);
        }
        this.unhidden.emit(this.channel!);
        this.toastr.success(`Unhidden "${this.channel?.name}"`);
      } else {
        const matchedChannels = await this.versionMatching.findStrictMatchingChannels(
          this.channel!,
          true,
        );
        const idsToUnhide = matchedChannels
          .map((c) => c.id)
          .filter((id): id is number => id != null);
        if (idsToUnhide.length > 1) {
          await invoke("hide_channels", { ids: idsToUnhide, hidden: false });
        } else {
          await invoke("hide_channel", { id: this.channel!.id, hidden: false });
        }
        this.channel!.hidden = false;
        this.versionMatching.removeUnhiddenItems(matchedChannels, []);
        for (const ch of matchedChannels) {
          this.unhidden.emit(ch);
        }
        const versionSuffix =
          idsToUnhide.length > 1 ? ` (${idsToUnhide.length} versions)` : "";
        this.toastr.success(`Unhidden "${this.channel?.name}"${versionSuffix}`);
      }
      this.alreadyHidden = false;
      this.fade = this.viewMode === ViewMode.Hidden;
      this.discoveryState.markSnapshotStaleOnUnhide();
      this.versionMatching.clearVersionCache();
      this.memory.clearCatalogPageCache();
      this.cdr.markForCheck();
    } catch (e) {
      this.error.handleError(e, `Failed to unhide "${this.channel?.name}"`);
    }
  }

  async hide() {
    if (!this.channel) return;
    if (this.viewMode === ViewMode.Hidden || this.channel.hidden) {
      await this.unhideItem();
      return;
    }

    const isGroup = this.channel.media_type === MediaType.group;

    try {
      if (isGroup) {
        await invoke("hide_group", { id: this.channel.id, hidden: true });
        this.channel.hidden = true;
        this.unpinChannels([this.channel]);
        if (this.channel.id != null) {
          this.versionMatching.addHiddenItems([], [this.channel.id]);
          this.discoveryState.removeHiddenItems([], [this.channel.id]);
          this.searchStateService.removeHiddenItems([], [this.channel.id]);
        }
        this.versionMatching.clearVersionCache();
        this.memory.clearCatalogPageCache();
        this.toastr.success(`Hidden group "${this.channel.name}"`);
      } else {
        const matchedChannels = await this.versionMatching.findStrictMatchingChannels(
          this.channel,
          false,
        );
        const idsToHide = matchedChannels
          .map((c) => c.id)
          .filter((id): id is number => id != null);
        if (idsToHide.length > 1) {
          await invoke("hide_channels", { ids: idsToHide, hidden: true });
        } else {
          await invoke("hide_channel", { id: this.channel.id, hidden: true });
        }
        this.channel.hidden = true;
        this.unpinChannels([this.channel, ...matchedChannels]);
        this.versionMatching.addHiddenItems(matchedChannels, []);
        this.discoveryState.removeHiddenItems(idsToHide, [], matchedChannels);
        this.searchStateService.removeHiddenItems(idsToHide, []);
        this.versionMatching.clearVersionCache();
        this.memory.clearCatalogPageCache();
        const versionSuffix =
          idsToHide.length > 1 ? ` (${idsToHide.length} versions)` : "";
        this.toastr.success(`Hidden "${this.channel.name}"${versionSuffix}`);
      }

      this.alreadyHidden = true;
      this.fade = true;
      this.cdr.markForCheck();
    } catch (e) {
      this.error.handleError(e, `Failed to hide "${this.channel?.name}"`);
    }
  }

  isMovie() {
    return this.channel?.media_type == MediaType.movie;
  }

  isLivestream() {
    return this.channel?.media_type == MediaType.livestream;
  }

  isGroup(): boolean {
    return this.channel?.media_type == MediaType.group;
  }

  isTvShow(): boolean {
    return this.channel?.media_type === MediaType.serie;
  }

  isLiveTv(): boolean {
    return !!this.isLiveTvCard || this.memory.activeNavTab.value === NavTab.LiveTV;
  }

  isCardMode(): boolean {
    const tab = this.memory.activeNavTab.value;
    if (tab === NavTab.Settings) {
      return false;
    }
    return true;
  }

  private isEpgEligible(): boolean {
    return (
      !this.isDestroyed &&
      !!this.channel?.id &&
      !!this.channel?.stream_id &&
      (this.isLivestreamChannel || this.isLiveTvMode) &&
      !this.isGroupTile &&
      this.showEPG()
    );
  }

  private syncEpgTickSubscription(): void {
    if (this.isEpgEligible()) {
      if (!this.unsubEpgTick) {
        this.unsubEpgTick = EpgQueueManager.subscribeTick(() => this.onEpgTick(), this.ngZone);
      }
    } else if (this.unsubEpgTick) {
      this.unsubEpgTick();
      this.unsubEpgTick = undefined;
    }
  }

  private onEpgTick(): boolean {
    if (this.isDestroyed) return false;
    if (!this.nowPlayingEpg) {
      if (
        this.isEpgEligible() &&
        !EpgQueueManager.isQueuePaused() &&
        this.epgPendingChannelId !== this.channel?.id &&
        EpgQueueManager.getCached(this.channel!.id!) === undefined
      ) {
        void this.loadNowPlayingEPG();
      }
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      this.nowPlayingEpg.stop_timestamp != null &&
      nowSec >= this.nowPlayingEpg.stop_timestamp
    ) {
      if (!EpgQueueManager.isQueuePaused()) {
        void this.loadNowPlayingEPG();
      }
      return false;
    }
    const prevProgress = this.epgProgress;
    this.updateEpgDisplay();
    if (this.epgProgress !== prevProgress) {
      this.cdr.markForCheck();
      return true;
    }
    return false;
  }

  async loadNowPlayingEPG() {
    if (!this.isEpgEligible()) return;
    const channelId = this.channel!.id!;
    if (this.epgPendingChannelId === channelId) return;
    this.epgPendingChannelId = channelId;
    try {
      const current = await EpgQueueManager.requestEpg(this.channel!, () => !this.isDestroyed);
      this.ngZone.run(() => {
        if (this.epgPendingChannelId === channelId) {
          this.epgPendingChannelId = null;
        }
        if (!this.isDestroyed && this.channel?.id === channelId) {
          this.nowPlayingEpg = current || undefined;
          this.updateEpgDisplay();
          this.cdr.markForCheck();
        }
      });
    } catch {
      if (this.epgPendingChannelId === channelId) {
        this.epgPendingChannelId = null;
      }
    }
  }

  updateEpgDisplay(): void {
    if (!this.nowPlayingEpg) {
      this.epgTimeDisplay = '';
      this.epgProgress = 0;
      return;
    }
    if (this.nowPlayingEpg.start_time && this.nowPlayingEpg.end_time) {
      const start = this.extractTimeOnly(this.nowPlayingEpg.start_time);
      const end = this.extractTimeOnly(this.nowPlayingEpg.end_time);
      this.epgTimeDisplay = `${start} – ${end}`;
    } else if (this.nowPlayingEpg.start_time) {
      this.epgTimeDisplay = this.extractTimeOnly(this.nowPlayingEpg.start_time);
    } else {
      this.epgTimeDisplay = '';
    }

    if (
      this.nowPlayingEpg.start_timestamp != null &&
      this.nowPlayingEpg.stop_timestamp != null &&
      this.nowPlayingEpg.stop_timestamp > this.nowPlayingEpg.start_timestamp
    ) {
      const nowSec = Math.floor(Date.now() / 1000);
      const start = this.nowPlayingEpg.start_timestamp;
      const stop = this.nowPlayingEpg.stop_timestamp;
      if (nowSec <= start) {
        this.epgProgress = 0;
      } else if (nowSec >= stop) {
        this.epgProgress = 100;
      } else {
        const pct = Math.round(((nowSec - start) / (stop - start)) * 100);
        this.epgProgress = Math.min(100, Math.max(0, pct));
      }
    } else {
      this.epgProgress = 0;
    }
  }

  private extractTimeOnly(timeStr: string): string {
    if (!timeStr) return '';
    if (timeStr.includes(',')) {
      const parts = timeStr.split(',');
      return parts[parts.length - 1].trim();
    }
    return timeStr.trim();
  }

  getCleanTitle(): string {
    return cleanMediaTitle(this.channel?.name || '');
  }

  toggleFavorite(event: MouseEvent) {
    event.stopPropagation();
    this.favorite();
  }

  isCustom(): boolean {
    return this.memory.CustomSourceIds!.has(this.channel?.source_id!);
  }

  showEPG(): boolean {
    return (
      (this.channel?.media_type == MediaType.livestream || (this.isLiveTv() && !this.isGroup())) &&
      !this.isCustom() &&
      this.memory.XtreamSourceIds.has(this.channel?.source_id!)
    );
  }

  getSourceName(): string {
    if (!this.channel?.source_id) return "";
    return this.memory.Sources.get(this.channel.source_id)?.name || "";
  }

  async showEPGModal() {
    try {
      let data: EPG[] = await invoke("get_epg", { channel: this.channel });
      if (data.length == 0) {
        this.toastr.info("No EPG data for this channel");
        return;
      }
      this.memory.ModalRef = this.modal.open(EpgModalComponent, {
        backdrop: "static",
        size: "xl",
        keyboard: false,
      });
      this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
      this.memory.ModalRef.componentInstance.epg = data;
      this.memory.ModalRef.componentInstance.name = this.channel?.name;
      this.memory.ModalRef.componentInstance.channelId = this.channel?.id;
      this.memory.ModalRef.componentInstance.sourceId = this.channel?.source_id;
    } catch (e) {
      this.error.handleError(
        e,
        "Missing stream id. Please refresh your sources (Settings -> Refresh All) to enable the EPG feature",
      );
    }
  }

  edit() {
    if (this.channel?.media_type == MediaType.group) this.edit_group();
    else {
      this.edit_channel();
    }
  }

  edit_group() {
    this.memory.ModalRef = this.modal.open(EditGroupModalComponent, {
      backdrop: "static",
      size: "xl",
      keyboard: false,
    });
    this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
    this.memory.ModalRef.componentInstance.name = "EditCustomGroupModal";
    this.memory.ModalRef.componentInstance.editing = true;
    this.memory.ModalRef.componentInstance.group = {
      id: this.channel!.id,
      name: this.channel!.name,
      image: this.channel!.image,
      source_id: this.channel!.source_id,
    };
    this.memory.ModalRef.componentInstance.originalName = this.channel!.name;
  }

  edit_channel() {
    this.memory.ModalRef = this.modal.open(EditChannelModalComponent, {
      backdrop: "static",
      size: "xl",
      keyboard: false,
    });
    this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
    this.memory.ModalRef.componentInstance.name = "EditCustomChannelModal";
    this.memory.ModalRef.componentInstance.editing = true;
    this.memory.ModalRef.componentInstance.channel.data = { ...this.channel };
  }

  async share() {
    let entityName = this.channel?.media_type == MediaType.group ? "group" : "channel";
    let file = await save({
      canCreateDirectories: true,
      title: `Select where to export ${entityName}`,
      defaultPath:
        sanitizeFileName(this.channel?.name!) +
        (this.channel?.media_type == MediaType.group ? GROUP_EXTENSION : CHANNEL_EXTENSION),
    });
    if (!file) {
      return;
    }
    if (this.channel?.media_type == MediaType.group) {
      this.memory.tryIPC(
        `Successfully exported category to ${file}`,
        "Failed to export channel",
        () => invoke("share_custom_group", { group: this.channel, path: file }),
      );
    } else {
      this.memory.tryIPC(
        `Successfully exported channel to ${file}`,
        "Failed to export channel",
        () => invoke("share_custom_channel", { channel: this.channel, path: file }),
      );
    }
  }

  async delete() {
    if (this.channel?.media_type == MediaType.group) this.deleteGroup();
    else await this.deleteChannel();
  }

  async deleteGroup() {
    try {
      if (await invoke("group_not_empty", { id: this.channel?.id })) {
        this.openDeleteGroupModal();
      } else await this.deleteGroupNoReplace();
    } catch (e) {
      this.error.handleError(e);
    }
  }

  async deleteGroupNoReplace() {
    try {
      await invoke("delete_custom_group", {
        id: this.channel?.id,
        doChannelsUpdate: false,
      });
      this.memory.Refresh.next(true);
      this.error.success("Successfully deleted category");
    } catch (e) {
      this.error.handleError(e);
    }
  }

  openDeleteGroupModal() {
    this.memory.ModalRef = this.modal.open(DeleteGroupModalComponent, {
      backdrop: "static",
      size: "xl",
      keyboard: false,
    });
    this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
    this.memory.ModalRef.componentInstance.name = "DeleteGroupModal";
    this.memory.ModalRef.componentInstance.group = { ...this.channel };
  }

  openRestreamModal() {
    this.memory.ModalRef = this.modal.open(RestreamModalComponent, {
      backdrop: "static",
      size: "xl",
      keyboard: false,
    });
    this.memory.ModalRef.componentInstance.channel = this.channel;
    this.memory.ModalRef.componentInstance.name = "RestreamModalComponent";
    this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
  }

  async deleteChannel() {
    await this.memory.tryIPC("Successfully deleted channel", "Failed to delete channel", () =>
      invoke("delete_custom_channel", { id: this.channel?.id }),
    );
    this.memory.Refresh.next(true);
  }

  ngOnDestroy() {
    this.isDestroyed = true;
    this.unsubEpgTick?.();
    this.unsubEpgTick = undefined;
    this.subscriptions.forEach((x) => x.unsubscribe());
  }
}
