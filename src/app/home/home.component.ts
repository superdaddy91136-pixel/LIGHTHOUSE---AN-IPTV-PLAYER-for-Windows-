import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  NgZone,
  OnDestroy,
  ViewChild,
} from "@angular/core";
import { Router } from "@angular/router";
import { AllowIn, ShortcutInput } from "ng-keyboard-shortcuts";
import {
  Subject,
  Subscription,
  debounceTime,
  distinctUntilChanged,
  filter,
  fromEvent,
  map,
  skip,
  takeUntil,
} from "rxjs";
import { MemoryService } from "../memory.service";
import { Channel } from "../models/channel";
import { EPG } from "../models/epg";
import { ViewMode } from "../models/viewMode";
import { MediaType } from "../models/mediaType";
import { ToastrService } from "ngx-toastr";
import { FocusArea, FocusAreaPrefix } from "../models/focusArea";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { Source } from "../models/source";
import { Filters } from "../models/filters";
import { SourceType } from "../models/sourceType";
import { animate, state, style, transition, trigger } from "@angular/animations";
import { ErrorService } from "../error.service";
import { Settings } from "../models/settings";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { SortType } from "../models/sortType";
import { TvDetailService } from "../services/tv-detail.service";
import { isInputFocused } from "../utils";
import { Node } from "../models/node";
import { NodeType, fromMediaType } from "../models/nodeType";
import { Stack } from "../models/stack";

import { BulkActionType } from '../models/bulkActionType';
import { NavTab } from '../models/navTab';
import {
  cleanMediaTitle,
  extractYear,
  sanitizeShowTitle,
  formatPlayerEpisodeLabel,
  isEpisodicOrTvContent,
  parseLiveFolderName,
  normalizeFolderSearchText,
} from '../utils/media-presentation';
import { EpgQueueManager } from '../services/epg-queue-manager';
import { PinService } from '../services/pin.service';
import { EmbeddedPlayerService } from '../services/embedded-player.service';
import { MovieDetailService } from '../services/movie-detail.service';
import {
  SearchStateService,
  UniversalSearchResults,
  UniversalSearchPagination,
  TabSearchState,
} from '../services/search-state.service';
import { VersionMatchingService } from '../services/version-matching.service';
import { FavoritesService } from '../services/favorites.service';
import { HomeDiscoveryStateService } from '../services/home-discovery-state.service';

export interface CategoryOption {
  id: number;
  name: string;
  sourceId: number;
  sourceName?: string;
  channelCount?: number;
  favoriteCount?: number;
  lastWatched?: number;
  regionPrefix?: string;
  cleanName?: string;
  cleanNameLower?: string;
  searchText?: string;
  isPinned?: boolean;
}

export interface CategoryGroupInfo {
  id: number;
  name: string;
  source_id: number;
  channel_count: number;
  favorite_count: number;
  last_watched?: number | null;
}

export interface LiveFolderBucket {
  key: string;
  label: string;
  folders: CategoryOption[];
  renderedFolders: CategoryOption[];
  totalChannels: number;
  favoriteCount: number;
  maxLastWatched: number;
  expanded: boolean;
}

export type SortOption = 'default' | 'title-asc' | 'title-desc' | 'year-desc' | 'year-asc';

export type LiveFolderSort =
  | 'default'
  | 'recent'
  | 'favorites'
  | 'region-asc'
  | 'name-asc'
  | 'name-desc'
  | 'count-desc'
  | 'count-asc';

const LIVE_FOLDER_SORT_VALUES: readonly LiveFolderSort[] = [
  'default',
  'recent',
  'favorites',
  'region-asc',
  'name-asc',
  'name-desc',
  'count-desc',
  'count-asc',
];

export interface TabFilterSortState {
  sourceId: number | 'all';
  categoryId?: number;
  sort: SortOption;
}

export { UniversalSearchResults, TabSearchState };

@Component({
  selector: "app-home",
  templateUrl: "./home.component.html",
  styleUrl: "./home.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  animations: [
    trigger("fadeInOut", [
      transition(":enter", [
        style({ opacity: 0, height: 0, padding: "0", margin: "0" }),
        animate("250ms", style({ opacity: 1, height: "*", padding: "*", margin: "*" })),
      ]),
      transition(":leave", [
        style({ opacity: 1, height: "*", padding: "*", margin: "*" }),
        animate("250ms", style({ opacity: 0, height: 0, padding: "0", margin: "0" })),
      ]),
    ]),
    trigger("fade", [
      state(
        "visible",
        style({
          opacity: 1,
        }),
      ),
      state(
        "hidden",
        style({
          opacity: 0,
        }),
      ),
      transition("visible => hidden", [animate("250ms ease-out")]),
      transition("hidden => visible", [animate("250ms ease-in")]),
    ]),
  ],
})
export class HomeComponent implements AfterViewInit, OnDestroy {
  channels: Channel[] = [];
  readonly viewModeEnum = ViewMode;
  bulkActionType = BulkActionType;
  readonly mediaTypeEnum = MediaType;
  @ViewChild("search") search!: ElementRef;
  shortcuts: ShortcutInput[] = [];
  focus: number = 0;
  focusArea = FocusArea.Tiles;
  viewType = ViewMode.All;
  currentWindowSize: number = window.innerWidth;
  subscriptions: Subscription[] = [];
  filters?: Filters;
  chkLiveStream = true;
  chkMovie = true;
  chkSerie = true;
  reachedMax = false;
  readonly PAGE_SIZE = 36;
  private catalogLoadRequestId = 0;
  channelsVisible = true;
  loading = false;
  get nodeStack(): Stack {
    return this.memory.nodeStack;
  }
  showScrollTop = false;
  livePlayingChannel?: Channel;

  rawSearchResults: UniversalSearchResults = {
    channels: [],
    movies: [],
    tvShows: [],
    categories: [],
  };
  searchKeyword = "";
  isSearchExpanded = false;
  searchTypeFilter: 'all' | 'movies' | 'tv' = 'all';
  searchSortBy: 'relevance' | 'provider' | 'alphabetical' = 'relevance';
  searchSortOrder: 'asc' | 'desc' = 'asc';
  allSearchResultsList: Channel[] = [];
  displayedSearchResults: Channel[] = [];
  searchError = '';
  private searchRequestId = 0;
  private lastLoadedQuery = "";
  searchPagination: UniversalSearchPagination = this.createInitialSearchPagination();
  private readonly RECENT_SEARCHES_KEY = "lighthouse_recent_searches";
  private readonly RECENT_LIVE_SEARCHES_KEY = "lighthouse_recent_live_searches";
  private readonly MAX_RECENT_SEARCHES = 8;
  private recentSearchesByScope: Record<'vod' | 'live', string[]> = { vod: [], live: [] };
  isSearchFocused = false;
  activeRecentSearchIndex = -1;
  searchInputDraft = "";

  private get recentSearchScope(): 'vod' | 'live' {
    return this.isLiveTvTab ? 'live' : 'vod';
  }

  private getRecentSearchKey(scope: 'vod' | 'live'): string {
    return scope === 'live' ? this.RECENT_LIVE_SEARCHES_KEY : this.RECENT_SEARCHES_KEY;
  }

  get recentSearches(): string[] {
    return this.recentSearchesByScope[this.recentSearchScope];
  }

  private createInitialSearchPagination(): UniversalSearchPagination {
    return {
      movies: { page: 1, reachedMax: true },
      tvShows: { page: 1, reachedMax: true },
      channels: { page: 1, reachedMax: true },
      categories: { page: 1, reachedMax: true },
    };
  }

  private cloneSearchPagination(p?: UniversalSearchPagination): UniversalSearchPagination {
    if (!p) return this.createInitialSearchPagination();
    return {
      movies: { ...p.movies },
      tvShows: { ...p.tvShows },
      channels: { ...p.channels },
      categories: { ...p.categories },
    };
  }
  private activeScorerQuery: string = '';
  private activeScoreFn?: (name: string, cleanTitle?: string) => number;
  private pendingTabClick?: NavTab;
  private currentScrollPosition: number = 0;

  @ViewChild('filterSortWrapper') filterSortWrapper?: ElementRef;
  @ViewChild('liveFolderFilterWrapper') liveFolderFilterWrapper?: ElementRef;
  @ViewChild('liveSearchInput') liveSearchInput?: ElementRef;
  @ViewChild('liveTvContent') set liveTvContentRef(ref: ElementRef<HTMLElement> | undefined) {
    if (ref) {
      this.liveTvContent = ref;
      this.setupLiveContentScroll();
    } else {
      this.liveScrollSub?.unsubscribe();
      this.liveTvContent = undefined;
    }
  }
  liveTvContent?: ElementRef<HTMLElement>;
  @ViewChild('liveSidebarScroll') set liveSidebarScrollRef(ref: ElementRef<HTMLElement> | undefined) {
    if (ref) {
      this.liveSidebarScroll = ref;
      this.setupLiveSidebarScroll();
    } else {
      this.liveSidebarScrollSub?.unsubscribe();
      this.liveSidebarScroll = undefined;
    }
  }
  liveSidebarScroll?: ElementRef<HTMLElement>;
  private liveSidebarScrollSub?: Subscription;
  private folderSearchTimeout?: any;
  private static readonly folderCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  private savedLiveContentScroll = 0;
  private savedLiveSidebarScroll = 0;

  liveFolderSort: LiveFolderSort = 'default';
  hideEmptyLiveFolders: boolean = true;
  groupLiveFoldersByPrefix: boolean = true;
  liveFolderSourceFilter: number | 'all' = 'all';
  liveFolderRegionFilter: string = 'all';
  liveFolderOnlyFavorites: boolean = false;
  liveFolderOnlyRecent: boolean = false;
  availableLiveFolderRegions: Array<{ key: string; label: string; count: number }> = [];
  liveFolderSourceCounts: Map<number, number> = new Map();
  liveFavoritesFolderCount: number = 0;
  liveRecentFolderCount: number = 0;
  pinnedLiveCategories: CategoryOption[] = [];
  liveFolderBuckets: LiveFolderBucket[] = [];
  private expandedLiveBucketKeys: Set<string> = new Set();
  private expandedBucketRenderLimits: Map<string, number> = new Map();
  pinnedLiveGroupCount: number = 0;
  pinnedLiveGroupPosition: Map<number, number> = new Map();
  isLiveManageMode: boolean = false;
  selectedManageFolderIds: Set<number> = new Set();
  private lastManageAnchorIndex: number = -1;
  pendingBulkHideOtherIds: number[] | null = null;
  isBulkHidingFolders: boolean = false;
  liveFolderSearchQuery = '';
  isFolderFilterMenuOpen = false;
  liveSearchSourceId: number | 'all' = 'all';
  liveSearchPage: number = 1;
  liveSearchReachedMax: boolean = false;
  highlightedChannelId?: number;
  categoryByIdMap: Map<number, CategoryOption> = new Map();
  liveCategoryByIdMap: Map<number, CategoryOption> = new Map();
  private preloadedLiveCategoriesSourceKey?: string;
  private preloadLiveCategoriesInFlightKey?: string;
  startingPlayChannelId?: number;
  liveTvDisplayMode: 'grid' | 'guide' = 'grid';
  liveSidebarSelection: {
    type: 'favorites' | 'all' | 'recent' | 'category';
    id?: number;
    name?: string;
    sourceId?: number;
  } | null = null;
  private cachedSettingsSnapshot?: Settings;
  selectedSourceId: number | 'all' = 'all';
  selectedCategoryId?: number;
  selectedSort: SortOption = 'default';
  isFilterMenuOpen = false;
  availableCategories: CategoryOption[] = [];
  displayedLiveCategories: CategoryOption[] = [];
  renderedLiveCategories: CategoryOption[] = [];
  private liveCategoryRenderLimit: number = 60;
  categorySearchTerm = '';
  categoryLoading = false;
  private categoryLoadingInFlight = new Set<string>();
  private categoryCache: Map<string, CategoryOption[]> = new Map();
  private unlistenSourceRefreshComplete?: UnlistenFn;
  private unlistenSourceDeleted?: UnlistenFn;
  private tabFilterStates: Map<NavTab, TabFilterSortState> = new Map();

  get isSearching(): boolean {
    return !!(this.filters?.query && this.filters.query.trim().length > 0);
  }

  currentPinnedItems: Channel[] = [];
  regularChannels: Channel[] = [];
  renderedRegularChannels: Channel[] = [];
  liveContentPinnedItems: Channel[] = [];
  private renderLimit: number = 48;
  private destroy$ = new Subject<void>();
  private liveScrollSub?: Subscription;

  updateRegularChannels(preserveLimit = false): void {
    let list = this.channels;
    const pinnedList = this.isLiveTvTab ? this.liveContentPinnedItems : this.currentPinnedItems;
    if (pinnedList.length > 0) {
      const pinnedIds = new Set(pinnedList.map((p) => p.id));
      list = list.filter((c) => c.id != null && !pinnedIds.has(c.id));
    }
    this.regularChannels = this.applySortToChannels(list);
    if (!preserveLimit) {
      this.renderLimit = 48;
    }
    this.renderedRegularChannels = this.regularChannels.slice(0, this.renderLimit);
    this.cdr.markForCheck();
  }

  trackChannelById(_index: number, channel: Channel): number | string {
    return channel.id ?? channel.name ?? _index;
  }

  trackPinnedChannelById(_index: number, channel: Channel): number | string {
    return `pin_${channel.id ?? channel.name ?? _index}`;
  }

  get totalSearchResultsCount(): number {
    return this.allSearchResultsList.length;
  }

  get canLoadMoreUniversalSearch(): boolean {
    if (!this.isSearching || this.loading) return false;
    const currentTab = this.memory.activeNavTab.value;
    if (currentTab === NavTab.LiveTV) return false;
    if (currentTab === NavTab.Movies) {
      return !this.searchPagination.movies.reachedMax;
    }
    if (currentTab === NavTab.TVShows) {
      return !this.searchPagination.tvShows.reachedMax;
    }
    if (this.searchTypeFilter === 'movies') {
      return !this.searchPagination.movies.reachedMax;
    }
    if (this.searchTypeFilter === 'tv') {
      return !this.searchPagination.tvShows.reachedMax;
    }
    return (
      !this.searchPagination.movies.reachedMax ||
      !this.searchPagination.tvShows.reachedMax ||
      !this.searchPagination.categories.reachedMax
    );
  }

  setSearchTypeFilter(filter: 'all' | 'movies' | 'tv'): void {
    this.searchTypeFilter = filter;
    this.applySearchSortAndFilter();
    this.saveCurrentTabSearchState();
  }

  setSearchSortBy(sortBy: 'relevance' | 'provider' | 'alphabetical'): void {
    this.searchSortBy = sortBy;
    this.applySearchSortAndFilter();
    this.saveCurrentTabSearchState();
  }

  setSearchSortOrder(order: 'asc' | 'desc'): void {
    if (this.searchSortBy === 'relevance') return;
    this.searchSortOrder = order;
    this.applySearchSortAndFilter();
    this.saveCurrentTabSearchState();
  }

  private saveCurrentTabSearchState(): void {
    const tab = this.memory.activeNavTab.value;
    if (this.isSearching) {
      const scrollPos =
        (window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0) ||
        this.currentScrollPosition ||
        0;
      this.searchStateService.setSearchState(tab, {
        query: this.filters?.query || "",
        searchKeyword: this.searchKeyword,
        sourceIds: [...(this.filters?.source_ids || [])],
        rawSearchResults: this.rawSearchResults,
        allSearchResultsList: this.allSearchResultsList,
        displayedSearchResults: this.displayedSearchResults,
        searchTypeFilter: this.searchTypeFilter,
        searchSortBy: this.searchSortBy,
        searchSortOrder: this.searchSortOrder,
        isSearchExpanded: this.isSearchExpanded,
        scrollPosition: scrollPos,
        selectedCategoryId:
          tab === NavTab.Movies || tab === NavTab.TVShows ? this.selectedCategoryId : undefined,
        pagination: this.cloneSearchPagination(this.searchPagination),
        liveSearchPage: this.liveSearchPage,
        liveSearchReachedMax: this.liveSearchReachedMax,
        liveSearchSourceId: this.liveSearchSourceId,
      });
      this.memory.searchScrollPositions.set(tab, scrollPos);
    } else {
      this.searchStateService.clearSearchState(tab);
      this.memory.searchScrollPositions.delete(tab);
    }
  }

  saveOriginatingScrollPosition(): void {
    const currentScroll =
      (window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0) ||
      this.currentScrollPosition ||
      0;
    const tab = this.memory.activeNavTab.value;

    if (this.isSearching) {
      this.memory.searchScrollPositions.set(tab, currentScroll);
      const searchState = this.searchStateService.getSearchState(tab);
      if (searchState) {
        searchState.scrollPosition = currentScroll;
      }
    } else if (this.filters?.group_id) {
      const key = `${tab}_${this.filters.group_id}`;
      this.memory.folderScrollPositions.set(key, currentScroll);
    } else if (this.isHomeDiscoveryMode) {
      this.memory.homeDiscoveryScrollPosition = currentScroll;
    } else if (this.filters?.view_type === ViewMode.All || !this.filters?.group_id) {
      this.memory.allScrollPositions.set(tab, currentScroll);
    }
  }

  private getRelevanceScorer(query: string): (name: string, cleanTitle?: string) => number {
    const fold = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const qLower = fold(query.trim().toLowerCase());
    if (this.activeScoreFn && this.activeScorerQuery === qLower) {
      return this.activeScoreFn;
    }
    const escaped = qLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordRegex = new RegExp(`\\b${escaped}\\b`, 'i');
    const words = qLower.split(/[\s\-:._/'’()[\],&]+/).filter(Boolean);
    const multiWordRegexes = words.length > 1
      ? words.map((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'))
      : null;

    this.activeScorerQuery = qLower;

    this.activeScoreFn = (name: string, cleanTitle?: string): number => {
      if (!name || !qLower) return 0;
      const nLower = fold(name.trim().toLowerCase());
      const cLower = fold((cleanTitle || cleanMediaTitle(name)).trim().toLowerCase());

      // 1. Exact title match
      if (cLower === qLower || nLower === qLower) {
        return 10000 - Math.min(Math.abs(nLower.length - qLower.length), 500);
      }

      // 2. Title prefix match on clean or raw title
      if (cLower.startsWith(qLower) || nLower.startsWith(qLower)) {
        const prefLen = cLower.startsWith(qLower) ? cLower.length : nLower.length;
        return 8000 - Math.min(Math.abs(prefLen - qLower.length), 500);
      }

      // 3. Exact word match on word boundary
      if (wordRegex.test(cLower) || wordRegex.test(nLower)) {
        const idx = cLower.indexOf(qLower);
        const posPenalty = idx >= 0 ? Math.min(idx * 10, 500) : 500;
        return 6000 - posPenalty - Math.min(cLower.length, 200);
      }

      // 4. Multi-word / word-by-word match
      if (multiWordRegexes && multiWordRegexes.every((re) => re.test(cLower) || re.test(nLower))) {
        return 3000 - Math.min(cLower.length, 200);
      }

      // 5. Partial / substring match
      if (cLower.includes(qLower) || nLower.includes(qLower)) {
        const idx = cLower.indexOf(qLower);
        const pos = idx >= 0 ? idx : nLower.indexOf(qLower);
        return 1000 - Math.min(pos * 10, 500);
      }

      return 100;
    };

    return this.activeScoreFn;
  }

  computeRelevanceScore(name: string, query: string, cleanTitle?: string): number {
    if (!name || !query) return 0;
    return this.getRelevanceScorer(query)(name, cleanTitle);
  }

  private filterAndSortSearchItems(items: Channel[], query: string): Channel[] {
    let list = [...items];

    // Filter by category if scoped (Movies and TV Shows already scope by group_id in SQL)
    const currentTab = this.memory.activeNavTab.value;
    if (
      this.selectedCategoryId != null &&
      currentTab !== NavTab.LiveTV &&
      currentTab !== NavTab.Movies &&
      currentTab !== NavTab.TVShows
    ) {
      list = list.filter((c) => c.group_id === this.selectedCategoryId || (c.media_type === MediaType.group && c.id === this.selectedCategoryId));
    }

    // Filter by content type (Movies / TV / Live)
    if (currentTab === NavTab.LiveTV) {
      list = list.filter((c) => c.media_type === MediaType.livestream);
    } else if (this.searchTypeFilter === 'movies') {
      list = list.filter((c) => c.media_type === MediaType.movie);
    } else if (this.searchTypeFilter === 'tv') {
      list = list.filter((c) => c.media_type === MediaType.serie);
    }

    // Sorting
    if (this.searchSortBy === 'relevance') {
      const scored = list.map((item) => {
        const clean = cleanMediaTitle(item.name || '');
        return {
          item,
          score: this.computeRelevanceScore(item.name || '', query, clean),
        };
      });
      scored.sort((a, b) => {
        const diff = b.score - a.score;
        if (diff !== 0) return diff;
        return (a.item.name || '').localeCompare(b.item.name || '');
      });
      list = scored.map((s) => s.item);
    } else if (this.searchSortBy === 'alphabetical') {
      const mapped = list.map((item) => ({
        item,
        cleanName: cleanMediaTitle(item.name || '').toLowerCase(),
      }));
      mapped.sort((a, b) => a.cleanName.localeCompare(b.cleanName, undefined, { numeric: true }));
      list = mapped.map((m) => m.item);
      if (this.searchSortOrder === 'desc') {
        list.reverse();
      }
    } else {
      // Provider order
      if (this.searchSortOrder === 'desc') {
        list.reverse();
      }
    }

    return list;
  }

  applySearchSortAndFilter(): void {
    const query = this.searchKeyword || this.filters?.query || "";
    this.displayedSearchResults = this.filterAndSortSearchItems(this.allSearchResultsList, query);
  }

  get isHomeSearchTab(): boolean {
    return this.memory.activeNavTab.value === NavTab.Home;
  }

  get isLiveTvTab(): boolean {
    return this.memory.activeNavTab.value === NavTab.LiveTV;
  }

  setLiveTvDisplayMode(mode: 'grid' | 'guide'): void {
    if (this.liveTvDisplayMode === mode) return;
    this.liveTvDisplayMode = mode;
    localStorage.setItem('lighthouse_live_tv_view_mode', mode);
    if (mode === 'grid') {
      EpgQueueManager.clearTimelineQueue();
    } else {
      EpgQueueManager.clearQueue();
    }
    this.cdr.markForCheck();
  }

  onTimelineLoadMore(): void {
    if (!this.reachedMax && !this.loading) {
      this.loadMore();
    }
  }

  get liveSelectedTitle(): string {
    if (this.isSearching) {
      return `Search: "${this.searchKeyword}"`;
    }
    if (!this.liveSidebarSelection) {
      return '';
    }
    if (this.liveSidebarSelection.type === 'favorites') {
      return 'Favorites';
    }
    if (this.liveSidebarSelection.type === 'all') {
      return 'All Channels';
    }
    if (this.liveSidebarSelection.type === 'recent') {
      return 'Recent Channels';
    }
    if (this.liveSidebarSelection.type === 'category') {
      return cleanMediaTitle(this.liveSidebarSelection.name || 'Category');
    }
    return '';
  }

  get liveEmptyStateMessage(): string {
    if (!this.liveSidebarSelection) {
      return '';
    }
    if (this.liveSidebarSelection.type === 'favorites') {
      return 'No favorite channels yet. Click the heart on any channel to favorite it.';
    }
    if (this.liveSidebarSelection.type === 'all') {
      return 'No live channels available.';
    }
    if (this.liveSidebarSelection.type === 'recent') {
      return 'No recently watched channels yet.';
    }
    if (this.liveSidebarSelection.type === 'category') {
      return `No channels found in ${cleanMediaTitle(this.liveSidebarSelection.name || 'this folder')}.`;
    }
    return 'No channels found.';
  }

  get hasActiveFolderSort(): boolean {
    return (
      this.liveFolderSort !== 'default' ||
      !this.hideEmptyLiveFolders ||
      this.liveFolderSourceFilter !== 'all' ||
      this.liveFolderRegionFilter !== 'all' ||
      this.liveFolderOnlyFavorites ||
      this.liveFolderOnlyRecent
    );
  }

  get hasActiveLiveFolderQuickChips(): boolean {
    return (
      this.liveFolderSourceFilter !== 'all' ||
      this.liveFolderRegionFilter !== 'all' ||
      this.liveFolderOnlyFavorites ||
      this.liveFolderOnlyRecent
    );
  }

  get activeLiveSourceFilterName(): string {
    if (this.liveFolderSourceFilter === 'all') return '';
    return this.memory.Sources.get(this.liveFolderSourceFilter)?.name || `Source ${this.liveFolderSourceFilter}`;
  }

  get activeLiveRegionFilterLabel(): string {
    if (this.liveFolderRegionFilter === 'all') return '';
    if (this.liveFolderRegionFilter === '__none__') return 'Other';
    return this.liveFolderRegionFilter;
  }

  toggleFolderFilterMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.isFolderFilterMenuOpen = !this.isFolderFilterMenuOpen;
  }

  closeFolderFilterMenu(): void {
    this.isFolderFilterMenuOpen = false;
  }

  setFolderSort(sort: LiveFolderSort): void {
    this.liveFolderSort = sort;
    localStorage.setItem('lighthouse_live_folder_sort', sort);
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  get isPrefixBucketMode(): boolean {
    return (
      this.groupLiveFoldersByPrefix &&
      this.liveFolderRegionFilter === 'all' &&
      this.availableLiveFolderRegions.length > 0
    );
  }

  get allBucketsExpanded(): boolean {
    return this.liveFolderBuckets.length > 0 && this.liveFolderBuckets.every((b) => b.expanded);
  }

  toggleGroupByPrefix(): void {
    this.groupLiveFoldersByPrefix = !this.groupLiveFoldersByPrefix;
    localStorage.setItem('lighthouse_live_group_by_prefix', String(this.groupLiveFoldersByPrefix));
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  toggleLiveBucket(bucket: LiveFolderBucket): void {
    if (this.expandedLiveBucketKeys.has(bucket.key)) {
      this.expandedLiveBucketKeys.delete(bucket.key);
      bucket.expanded = false;
    } else {
      this.expandedLiveBucketKeys.add(bucket.key);
      bucket.expanded = true;
      const limit = this.expandedBucketRenderLimits.get(bucket.key) ?? 80;
      bucket.renderedFolders = bucket.folders.slice(0, limit);
    }
    this.cdr.markForCheck();
  }

  toggleExpandAllBuckets(): void {
    if (this.allBucketsExpanded) {
      this.expandedLiveBucketKeys.clear();
      for (const b of this.liveFolderBuckets) {
        b.expanded = false;
      }
    } else {
      for (const b of this.liveFolderBuckets) {
        this.expandedLiveBucketKeys.add(b.key);
        b.expanded = true;
        const limit = this.expandedBucketRenderLimits.get(b.key) ?? 80;
        b.renderedFolders = b.folders.slice(0, limit);
      }
    }
    this.cdr.markForCheck();
  }

  showMoreInBucket(bucket: LiveFolderBucket, event: MouseEvent): void {
    event.stopPropagation();
    const nextLimit = (this.expandedBucketRenderLimits.get(bucket.key) ?? 80) + 100;
    this.expandedBucketRenderLimits.set(bucket.key, nextLimit);
    bucket.renderedFolders = bucket.folders.slice(0, nextLimit);
    this.cdr.markForCheck();
  }

  trackBucketByKey(_index: number, bucket: LiveFolderBucket): string {
    return bucket.key;
  }

  isBucketFullySelected(bucket: LiveFolderBucket): boolean {
    return bucket.folders.length > 0 && bucket.folders.every((f) => this.selectedManageFolderIds.has(f.id));
  }

  isBucketPartiallySelected(bucket: LiveFolderBucket): boolean {
    if (bucket.folders.length === 0) return false;
    let count = 0;
    for (const f of bucket.folders) {
      if (this.selectedManageFolderIds.has(f.id)) count++;
    }
    return count > 0 && count < bucket.folders.length;
  }

  toggleBucketManageSelection(bucket: LiveFolderBucket, event: MouseEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.pendingBulkHideOtherIds = null;
    if (this.isBucketFullySelected(bucket)) {
      for (const f of bucket.folders) {
        this.selectedManageFolderIds.delete(f.id);
      }
    } else {
      for (const f of bucket.folders) {
        this.selectedManageFolderIds.add(f.id);
      }
    }
    this.cdr.markForCheck();
  }

  toggleHideEmptyLiveFolders(): void {
    this.hideEmptyLiveFolders = !this.hideEmptyLiveFolders;
    localStorage.setItem('lighthouse_live_hide_empty_folders', String(this.hideEmptyLiveFolders));
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  setLiveFolderSourceFilter(sourceId: number | 'all'): void {
    this.liveFolderSourceFilter = sourceId;
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  setLiveFolderRegionFilter(regionKey: string): void {
    this.liveFolderRegionFilter = regionKey;
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  toggleLiveFolderOnlyFavorites(): void {
    this.liveFolderOnlyFavorites = !this.liveFolderOnlyFavorites;
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  toggleLiveFolderOnlyRecent(): void {
    this.liveFolderOnlyRecent = !this.liveFolderOnlyRecent;
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  resetFolderSort(): void {
    this.liveFolderSort = 'default';
    this.hideEmptyLiveFolders = true;
    this.liveFolderSourceFilter = 'all';
    this.liveFolderRegionFilter = 'all';
    this.liveFolderOnlyFavorites = false;
    this.liveFolderOnlyRecent = false;
    localStorage.setItem('lighthouse_live_folder_sort', 'default');
    localStorage.setItem('lighthouse_live_hide_empty_folders', 'true');
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  private buildCategoryOption(raw: CategoryGroupInfo): CategoryOption {
    const parsed = parseLiveFolderName(raw.name);
    const sourceName = raw.source_id ? this.memory.Sources.get(raw.source_id)?.name : undefined;
    const searchText = normalizeFolderSearchText(
      `${parsed.searchText} ${sourceName || ''}`,
    );
    return {
      id: raw.id,
      name: raw.name,
      cleanName: parsed.label,
      cleanNameLower: parsed.label.toLowerCase(),
      regionPrefix: parsed.prefix,
      searchText,
      sourceId: raw.source_id ?? 0,
      sourceName,
      channelCount: raw.channel_count ?? 0,
      favoriteCount: raw.favorite_count ?? 0,
      lastWatched: raw.last_watched ?? 0,
    };
  }

  private compareFolderNames(a: CategoryOption, b: CategoryOption, desc: boolean = false): number {
    const collator = HomeComponent.folderCollator;
    const nameA = a.cleanName || a.name || '';
    const nameB = b.cleanName || b.name || '';
    const nameDiff = desc ? collator.compare(nameB, nameA) : collator.compare(nameA, nameB);
    if (nameDiff !== 0) return nameDiff;
    const regionDiff = collator.compare(a.regionPrefix || '', b.regionPrefix || '');
    if (regionDiff !== 0) return regionDiff;
    return collator.compare(a.sourceName || '', b.sourceName || '');
  }

  private sortFolders(list: CategoryOption[]): CategoryOption[] {
    if (!list || list.length <= 1) return list;
    const copy = [...list];
    const collator = HomeComponent.folderCollator;
    switch (this.liveFolderSort) {
      case 'recent':
        return copy.sort((a, b) => {
          const watchedDiff = (b.lastWatched ?? 0) - (a.lastWatched ?? 0);
          if (watchedDiff !== 0) return watchedDiff;
          const favDiff = (b.favoriteCount ?? 0) - (a.favoriteCount ?? 0);
          if (favDiff !== 0) return favDiff;
          return this.compareFolderNames(a, b);
        });
      case 'favorites':
        return copy.sort((a, b) => {
          const favDiff = (b.favoriteCount ?? 0) - (a.favoriteCount ?? 0);
          if (favDiff !== 0) return favDiff;
          const countDiff = (b.channelCount ?? 0) - (a.channelCount ?? 0);
          if (countDiff !== 0) return countDiff;
          return this.compareFolderNames(a, b);
        });
      case 'region-asc':
        return copy.sort((a, b) => {
          const hasA = !!a.regionPrefix;
          const hasB = !!b.regionPrefix;
          if (hasA !== hasB) return hasA ? -1 : 1;
          const regDiff = collator.compare(a.regionPrefix || '', b.regionPrefix || '');
          if (regDiff !== 0) return regDiff;
          return this.compareFolderNames(a, b);
        });
      case 'name-asc':
        return copy.sort((a, b) => this.compareFolderNames(a, b, false));
      case 'name-desc':
        return copy.sort((a, b) => this.compareFolderNames(a, b, true));
      case 'count-desc':
        return copy.sort((a, b) => {
          const countDiff = (b.channelCount ?? 0) - (a.channelCount ?? 0);
          if (countDiff !== 0) return countDiff;
          return this.compareFolderNames(a, b);
        });
      case 'count-asc':
        return copy.sort((a, b) => {
          const aEmpty = (a.channelCount ?? 0) === 0 ? 1 : 0;
          const bEmpty = (b.channelCount ?? 0) === 0 ? 1 : 0;
          if (aEmpty !== bEmpty) return aEmpty - bEmpty;
          const countDiff = (a.channelCount ?? 0) - (b.channelCount ?? 0);
          if (countDiff !== 0) return countDiff;
          return this.compareFolderNames(a, b);
        });
      case 'default':
      default:
        return copy;
    }
  }

  updateDisplayedLiveCategories(): void {
    const list = this.availableCategories;
    if (!list || list.length === 0) {
      this.displayedLiveCategories = [];
      this.renderedLiveCategories = [];
      this.pinnedLiveCategories = [];
      this.liveFolderBuckets = [];
      this.availableLiveFolderRegions = [];
      this.liveFolderSourceCounts = new Map();
      this.liveFavoritesFolderCount = 0;
      this.liveRecentFolderCount = 0;
      this.pinnedLiveGroupCount = 0;
      this.pinnedLiveGroupPosition = new Map();
      return;
    }

    const pinnedGroups = this.pinService.getOrderedPinnedGroupsForTab(NavTab.LiveTV);
    const pinnedIndexById = new Map<number, number>();
    const pinnedIndexByName = new Map<string, number>();
    pinnedGroups.forEach((item, idx) => {
      if (item.id != null && !pinnedIndexById.has(item.id)) {
        pinnedIndexById.set(item.id, idx);
      }
      const n = (item.name || '').trim().toLowerCase();
      if (n && !pinnedIndexByName.has(n)) {
        pinnedIndexByName.set(n, idx);
      }
    });

    const activeId = this.liveSidebarSelection?.id;
    const sourceCounts = new Map<number, number>();
    const regionCounts = new Map<string, number>();
    let otherRegionCount = 0;
    let favFolderCount = 0;
    let recentFolderCount = 0;

    if (this.liveFolderSourceFilter !== 'all' && !this.memory.Sources.has(this.liveFolderSourceFilter)) {
      this.liveFolderSourceFilter = 'all';
    }

    for (const cat of list) {
      const cleanName = (cat.name || '').trim().toLowerCase();
      const pinOrder =
        pinnedIndexById.get(cat.id) ?? (cleanName ? pinnedIndexByName.get(cleanName) : undefined);
      cat.isPinned = pinOrder !== undefined;

      if (cat.sourceId) {
        const liveSource = this.memory.Sources.get(cat.sourceId);
        if (liveSource?.name && cat.sourceName !== liveSource.name) {
          cat.sourceName = liveSource.name;
          cat.searchText = normalizeFolderSearchText(
            `${cat.name} ${cat.regionPrefix || ''} ${cat.cleanName || ''} ${liveSource.name}`,
          );
        }
      }

      const passesEmpty =
        !this.hideEmptyLiveFolders || (cat.channelCount ?? 0) > 0 || cat.isPinned || cat.id === activeId;
      if (passesEmpty) {
        if (cat.sourceId) {
          sourceCounts.set(cat.sourceId, (sourceCounts.get(cat.sourceId) ?? 0) + 1);
        }
        if (this.liveFolderSourceFilter === 'all' || cat.sourceId === this.liveFolderSourceFilter) {
          if ((cat.favoriteCount ?? 0) > 0) favFolderCount++;
          if ((cat.lastWatched ?? 0) > 0) recentFolderCount++;
          if (cat.regionPrefix) {
            regionCounts.set(cat.regionPrefix, (regionCounts.get(cat.regionPrefix) ?? 0) + 1);
          } else {
            otherRegionCount++;
          }
        }
      }
    }

    this.liveFolderSourceCounts = sourceCounts;
    this.liveFavoritesFolderCount = favFolderCount;
    this.liveRecentFolderCount = recentFolderCount;

    const regions: Array<{ key: string; label: string; count: number }> = Array.from(regionCounts.entries())
      .sort((a, b) => b[1] - a[1] || HomeComponent.folderCollator.compare(a[0], b[0]))
      .map(([key, count]) => ({ key, label: key, count }));
    if (otherRegionCount > 0 && regions.length > 0) {
      regions.push({ key: '__none__', label: 'Other', count: otherRegionCount });
    }
    this.availableLiveFolderRegions = regions;

    if (
      this.liveFolderRegionFilter !== 'all' &&
      this.liveFolderRegionFilter !== '__none__' &&
      !regionCounts.has(this.liveFolderRegionFilter)
    ) {
      this.liveFolderRegionFilter = 'all';
    }

    let filtered = list;
    if (this.hideEmptyLiveFolders) {
      filtered = filtered.filter(
        (cat) => (cat.channelCount ?? 0) > 0 || cat.isPinned || cat.id === activeId,
      );
    }
    if (this.liveFolderSourceFilter !== 'all') {
      filtered = filtered.filter((cat) => cat.sourceId === this.liveFolderSourceFilter);
    }
    if (this.liveFolderRegionFilter === '__none__') {
      filtered = filtered.filter((cat) => !cat.regionPrefix);
    } else if (this.liveFolderRegionFilter !== 'all') {
      filtered = filtered.filter((cat) => cat.regionPrefix === this.liveFolderRegionFilter);
    }
    if (this.liveFolderOnlyFavorites) {
      filtered = filtered.filter((cat) => (cat.favoriteCount ?? 0) > 0);
    }
    if (this.liveFolderOnlyRecent) {
      filtered = filtered.filter((cat) => (cat.lastWatched ?? 0) > 0);
    }

    const normalizedQuery = normalizeFolderSearchText(this.liveFolderSearchQuery);
    if (normalizedQuery.length > 0) {
      const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
      filtered = filtered.filter((cat) => {
        const haystack =
          cat.searchText ||
          normalizeFolderSearchText(`${cat.name} ${cat.cleanName || ''} ${cat.regionPrefix || ''} ${cat.sourceName || ''}`);
        return tokens.every((token) => haystack.includes(token));
      });
    }

    const pinnedFolders: CategoryOption[] = [];
    const unpinnedFolders: CategoryOption[] = [];

    for (const category of filtered) {
      if (category.isPinned) {
        pinnedFolders.push(category);
      } else {
        unpinnedFolders.push(category);
      }
    }

    // Preserve user's custom pin order for pinned folders while sorting unpinned folders
    pinnedFolders.sort((a, b) => {
      const idxA =
        pinnedIndexById.get(a.id) ??
        pinnedIndexByName.get((a.name || '').trim().toLowerCase()) ??
        Number.MAX_SAFE_INTEGER;
      const idxB =
        pinnedIndexById.get(b.id) ??
        pinnedIndexByName.get((b.name || '').trim().toLowerCase()) ??
        Number.MAX_SAFE_INTEGER;
      return idxA - idxB;
    });
    const sortedUnpinned = this.sortFolders(unpinnedFolders);

    this.pinnedLiveGroupCount = pinnedFolders.length;
    const posMap = new Map<number, number>();
    pinnedFolders.forEach((c, idx) => posMap.set(c.id, idx));
    this.pinnedLiveGroupPosition = posMap;

    this.pinnedLiveCategories = pinnedFolders;
    this.displayedLiveCategories = [...pinnedFolders, ...sortedUnpinned];

    if (this.isPrefixBucketMode) {
      const bucketMap = new Map<string, LiveFolderBucket>();
      for (const cat of sortedUnpinned) {
        const key = cat.regionPrefix || '__none__';
        const label = cat.regionPrefix || 'Other';
        let bucket = bucketMap.get(key);
        if (!bucket) {
          bucket = {
            key,
            label,
            folders: [],
            renderedFolders: [],
            totalChannels: 0,
            favoriteCount: 0,
            maxLastWatched: 0,
            expanded: false,
          };
          bucketMap.set(key, bucket);
        }
        bucket.folders.push(cat);
        bucket.totalChannels += cat.channelCount ?? 0;
        bucket.favoriteCount += cat.favoriteCount ?? 0;
        if ((cat.lastWatched ?? 0) > bucket.maxLastWatched) {
          bucket.maxLastWatched = cat.lastWatched ?? 0;
        }
      }

      const buckets = Array.from(bucketMap.values());
      const collator = HomeComponent.folderCollator;
      buckets.sort((a, b) => {
        const aOther = a.key === '__none__' ? 1 : 0;
        const bOther = b.key === '__none__' ? 1 : 0;
        if (aOther !== bOther) return aOther - bOther;

        switch (this.liveFolderSort) {
          case 'recent': {
            const diff = b.maxLastWatched - a.maxLastWatched;
            if (diff !== 0) return diff;
            return collator.compare(a.label, b.label);
          }
          case 'favorites': {
            const diff = b.favoriteCount - a.favoriteCount;
            if (diff !== 0) return diff;
            return collator.compare(a.label, b.label);
          }
          case 'count-desc': {
            const diff = b.totalChannels - a.totalChannels;
            if (diff !== 0) return diff;
            return collator.compare(a.label, b.label);
          }
          case 'count-asc': {
            const aEmpty = a.totalChannels === 0 ? 1 : 0;
            const bEmpty = b.totalChannels === 0 ? 1 : 0;
            if (aEmpty !== bEmpty) return aEmpty - bEmpty;
            const diff = a.totalChannels - b.totalChannels;
            if (diff !== 0) return diff;
            return collator.compare(a.label, b.label);
          }
          case 'name-desc':
            return collator.compare(b.label, a.label);
          case 'region-asc':
          case 'name-asc':
            return collator.compare(a.label, b.label);
          case 'default':
          default:
            return 0;
        }
      });

      const autoExpandForSearch = normalizedQuery.length > 0;
      for (const bucket of buckets) {
        const hasActiveFolder = activeId != null && bucket.folders.some((f) => f.id === activeId);
        if (hasActiveFolder) {
          this.expandedLiveBucketKeys.add(bucket.key);
        }
        bucket.expanded = autoExpandForSearch || this.expandedLiveBucketKeys.has(bucket.key);
        if (bucket.expanded) {
          const limit = this.expandedBucketRenderLimits.get(bucket.key) ?? 80;
          if (hasActiveFolder) {
            const activeBucketIdx = bucket.folders.findIndex((f) => f.id === activeId);
            if (activeBucketIdx >= limit) {
              this.expandedBucketRenderLimits.set(bucket.key, activeBucketIdx + 30);
            }
          }
          const finalLimit = this.expandedBucketRenderLimits.get(bucket.key) ?? 80;
          bucket.renderedFolders = bucket.folders.slice(0, finalLimit);
        }
      }

      this.liveFolderBuckets = buckets;
      this.renderedLiveCategories = [];
    } else {
      this.liveFolderBuckets = [];
      // Ensure the currently selected active folder is within the rendered slice
      if (activeId != null) {
        const activeIdx = this.displayedLiveCategories.findIndex((c) => c.id === activeId);
        if (activeIdx >= this.liveCategoryRenderLimit) {
          this.liveCategoryRenderLimit = activeIdx + 30;
        }
      }
      this.renderedLiveCategories = this.displayedLiveCategories.slice(0, this.liveCategoryRenderLimit);
    }
  }

  private setupLiveSidebarScroll(): void {
    if (!this.liveSidebarScroll?.nativeElement) return;
    this.liveSidebarScrollSub?.unsubscribe();
    this.ngZone.runOutsideAngular(() => {
      this.liveSidebarScrollSub = fromEvent(this.liveSidebarScroll!.nativeElement, 'scroll')
        .pipe(takeUntil(this.destroy$))
        .subscribe((event: any) => {
          const el = event.target as HTMLElement;
          if (!el) return;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 300) {
            if (this.renderedLiveCategories.length < this.displayedLiveCategories.length) {
              this.ngZone.run(() => {
                this.liveCategoryRenderLimit += 60;
                this.renderedLiveCategories = this.displayedLiveCategories.slice(0, this.liveCategoryRenderLimit);
                this.cdr.markForCheck();
              });
            }
          }
        });
    });
  }

  trackCategoryById(_index: number, item: CategoryOption): number {
    return item.id;
  }

  toCategoryChannel(cat: CategoryOption): Channel {
    return {
      id: cat.id,
      name: cat.name,
      media_type: MediaType.group,
      source_id: cat.sourceId,
    };
  }

  isCategoryPinned(cat: CategoryOption): boolean {
    return this.pinService.isPinned(this.toCategoryChannel(cat), NavTab.LiveTV);
  }

  toggleCategoryPin(cat: CategoryOption, event: MouseEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.pinService.togglePin(this.toCategoryChannel(cat), NavTab.LiveTV);
    this.updatePinnedItems();
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  moveCategoryPin(cat: CategoryOption, direction: 'up' | 'down', event: MouseEvent): void {
    event.stopPropagation();
    event.preventDefault();
    if (this.pinService.movePinnedGroup(this.toCategoryChannel(cat), NavTab.LiveTV, direction)) {
      this.updatePinnedItems();
      this.updateDisplayedLiveCategories();
      this.cdr.markForCheck();
    }
  }

  canMoveCategoryPin(cat: CategoryOption, direction: 'up' | 'down'): boolean {
    if (!cat.isPinned) return false;
    const pos = this.pinnedLiveGroupPosition.get(cat.id);
    if (pos === undefined) return false;
    return direction === 'up' ? pos > 0 : pos < this.pinnedLiveGroupCount - 1;
  }

  toggleLiveManageMode(): void {
    this.isLiveManageMode = !this.isLiveManageMode;
    this.selectedManageFolderIds.clear();
    this.lastManageAnchorIndex = -1;
    this.pendingBulkHideOtherIds = null;
    if (this.isLiveManageMode) {
      this.isFolderFilterMenuOpen = false;
    }
    this.cdr.markForCheck();
  }

  onLiveCategoryRowClick(cat: CategoryOption, event: MouseEvent): void {
    if (!this.isLiveManageMode) {
      this.selectLiveSidebarCategory(cat);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.pendingBulkHideOtherIds = null;
    const index = this.displayedLiveCategories.findIndex((c) => c.id === cat.id);
    if (event.shiftKey && index >= 0 && this.lastManageAnchorIndex >= 0 && this.lastManageAnchorIndex < this.displayedLiveCategories.length) {
      const start = Math.min(this.lastManageAnchorIndex, index);
      const end = Math.max(this.lastManageAnchorIndex, index);
      for (let i = start; i <= end; i++) {
        this.selectedManageFolderIds.add(this.displayedLiveCategories[i].id);
      }
    } else if (this.selectedManageFolderIds.has(cat.id)) {
      this.selectedManageFolderIds.delete(cat.id);
    } else {
      this.selectedManageFolderIds.add(cat.id);
    }
    if (index >= 0) {
      this.lastManageAnchorIndex = index;
    }
    this.cdr.markForCheck();
  }

  selectAllVisibleLiveFolders(): void {
    this.pendingBulkHideOtherIds = null;
    for (const cat of this.displayedLiveCategories) {
      this.selectedManageFolderIds.add(cat.id);
    }
    this.cdr.markForCheck();
  }

  clearManageFolderSelection(): void {
    this.selectedManageFolderIds.clear();
    this.lastManageAnchorIndex = -1;
    this.pendingBulkHideOtherIds = null;
    this.cdr.markForCheck();
  }

  private async hideGroupIdsBatch(ids: number[], successMessage: string): Promise<void> {
    if (!ids || ids.length === 0 || this.isBulkHidingFolders) return;
    this.isBulkHidingFolders = true;
    try {
      await invoke('hide_groups', { ids, hidden: true });
      const idSet = new Set(ids);
      const groupChannels = this.availableCategories
        .filter((c) => idSet.has(c.id))
        .map((c) => this.toCategoryChannel(c));
      this.pinService.unpinMany(groupChannels, NavTab.LiveTV);
      this.versionMatching.addHiddenItems([], ids);
      this.discoveryState.removeHiddenItems([], ids);
      this.searchStateService.removeHiddenItems([], ids);
      this.versionMatching.clearVersionCache();
      this.memory.clearCatalogPageCache();
      this.selectedManageFolderIds.clear();
      this.lastManageAnchorIndex = -1;
      this.pendingBulkHideOtherIds = null;
      this.removeHiddenGroupsFromSidebars(idSet);
      this.toast.success(successMessage);
    } catch (e) {
      this.error.handleError(e, 'Failed to hide selected folders');
    } finally {
      this.isBulkHidingFolders = false;
      this.cdr.markForCheck();
    }
  }

  async hideSelectedLiveCategories(): Promise<void> {
    const ids = Array.from(this.selectedManageFolderIds);
    if (ids.length === 0) return;
    await this.hideGroupIdsBatch(ids, `Hidden ${ids.length} folder${ids.length === 1 ? '' : 's'}`);
  }

  requestKeepOnlySelectedLiveCategories(): void {
    if (this.selectedManageFolderIds.size === 0) return;
    const otherIds = this.availableCategories
      .filter((c) => !this.selectedManageFolderIds.has(c.id))
      .map((c) => c.id);
    if (otherIds.length === 0) {
      this.toast.info('All folders are already selected.');
      return;
    }
    this.pendingBulkHideOtherIds = otherIds;
    this.cdr.markForCheck();
  }

  cancelKeepOnlySelectedLiveCategories(): void {
    this.pendingBulkHideOtherIds = null;
    this.cdr.markForCheck();
  }

  async confirmKeepOnlySelectedLiveCategories(): Promise<void> {
    const ids = this.pendingBulkHideOtherIds;
    if (!ids || ids.length === 0) return;
    const kept = this.selectedManageFolderIds.size;
    await this.hideGroupIdsBatch(
      ids,
      `Kept ${kept} folder${kept === 1 ? '' : 's'} and hidden ${ids.length}`,
    );
    this.isLiveManageMode = false;
  }

  private removeHiddenGroupsFromSidebars(groupIds: Set<number>): void {
    if (groupIds.size === 0) return;
    for (const id of groupIds) {
      this.liveCategoryByIdMap.delete(id);
      this.categoryByIdMap.delete(id);
    }
    for (const [key, list] of this.categoryCache.entries()) {
      this.categoryCache.set(
        key,
        list.filter((c) => !groupIds.has(c.id)),
      );
    }
    this.setAvailableCategories(this.availableCategories.filter((c) => !groupIds.has(c.id)));
    if (
      this.liveSidebarSelection?.type === 'category' &&
      this.liveSidebarSelection.id != null &&
      groupIds.has(this.liveSidebarSelection.id)
    ) {
      this.selectLiveSidebarFavorites();
    } else {
      this.updateDisplayedLiveCategories();
    }
  }

  async hideLiveCategory(cat: CategoryOption, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    event.preventDefault();
    await this.hideGroupIdsBatch([cat.id], `Hidden folder "${cat.cleanName || cat.name}"`);
  }

  private touchLiveFolderLastWatched(groupId?: number): void {
    if (groupId == null) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const updateCat = (cat?: CategoryOption) => {
      if (cat) {
        cat.lastWatched = Math.max(cat.lastWatched ?? 0, nowSec);
      }
    };
    updateCat(this.liveCategoryByIdMap.get(groupId));
    updateCat(this.availableCategories.find((c) => c.id === groupId));
    if (this.liveFolderSort === 'recent') {
      this.updateDisplayedLiveCategories();
      this.cdr.markForCheck();
    }
  }

  selectLiveSidebarFavorites(): void {
    this.selectLiveBuiltInFolder('favorites', ViewMode.Favorites);
  }

  selectLiveSidebarAll(): void {
    this.selectLiveBuiltInFolder('all', ViewMode.All);
  }

  selectLiveSidebarRecent(): void {
    this.selectLiveBuiltInFolder('recent', ViewMode.History);
  }

  private selectLiveBuiltInFolder(type: 'favorites' | 'all' | 'recent', viewType: ViewMode): void {
    EpgQueueManager.clearQueue();
    EpgQueueManager.clearTimelineQueue();
    this.liveSidebarSelection = { type };
    this.selectedCategoryId = undefined;
    if (this.filters) {
      this.filters.group_id = undefined;
      this.filters.view_type = viewType;
      this.filters.page = 1;
    }
    this.nodeStack.clear();
    this.saveTabFilterState();
    this.updatePinnedItems();
    this.load();
    if (this.liveTvContent?.nativeElement) {
      this.liveTvContent.nativeElement.scrollTop = 0;
    }
  }

  private resolveDefaultLiveView(): { type: 'favorites' | 'all' | 'recent'; viewType: ViewMode } {
    const pref = this.cachedSettingsSnapshot?.default_live_folder;
    if (pref === 'all') return { type: 'all', viewType: ViewMode.All };
    if (pref === 'recent') return { type: 'recent', viewType: ViewMode.History };
    return { type: 'favorites', viewType: ViewMode.Favorites };
  }

  private async tryAutoStartLastLiveChannel(): Promise<void> {
    if (
      this.cachedSettingsSnapshot?.live_start_last_channel !== true ||
      this.embeddedPlayer.isPlayingEmbedded ||
      sessionStorage.getItem('lighthouse_live_autostarted')
    ) {
      return;
    }
    const sourceIds = Array.from(this.memory.Sources.keys());
    if (sourceIds.length === 0) return;
    sessionStorage.setItem('lighthouse_live_autostarted', 'true');
    try {
      const recent = (await invoke('search', {
        filters: {
          source_ids: sourceIds,
          media_types: [MediaType.livestream],
          view_type: ViewMode.History,
          page: 1,
          use_keywords: false,
          sort: SortType.provider,
        },
      })) as Channel[];
      if (recent && recent.length > 0 && recent[0]?.id != null && !this.embeddedPlayer.isPlayingEmbedded && this.isLiveTvTab) {
        await this.playMedia(recent[0]);
      }
    } catch (e) {
      console.warn('Auto-start last live channel skipped:', e);
    }
  }

  selectLiveSidebarCategory(cat: CategoryOption): void {
    EpgQueueManager.clearQueue();
    EpgQueueManager.clearTimelineQueue();
    this.liveSidebarSelection = {
      type: 'category',
      id: cat.id,
      name: cat.name,
      sourceId: cat.sourceId,
    };
    this.selectedCategoryId = cat.id;
    if (this.filters) {
      this.filters.group_id = cat.id;
      this.filters.view_type = ViewMode.All;
      this.filters.page = 1;
    }
    this.nodeStack.clear();
    this.saveTabFilterState();
    this.updatePinnedItems();
    this.load();
    if (this.liveTvContent?.nativeElement) {
      this.liveTvContent.nativeElement.scrollTop = 0;
    }
  }

  cleanCategoryTitle(name: string): string {
    return cleanMediaTitle(name || '');
  }

  cleanChannelTitle(name: string): string {
    return cleanMediaTitle(name || '');
  }

  onLiveFolderSearchInput(event: Event): void {
    const val = (event.target as HTMLInputElement).value;
    this.liveFolderSearchQuery = val;
    clearTimeout(this.folderSearchTimeout);
    this.folderSearchTimeout = setTimeout(() => {
      this.liveCategoryRenderLimit = 60;
      this.updateDisplayedLiveCategories();
      this.cdr.markForCheck();
    }, 120);
  }

  onLiveFolderSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.liveFolderSearchQuery || this.liveSearchInput?.nativeElement?.value) {
        event.preventDefault();
        event.stopPropagation();
        this.clearLiveFolderSearch();
      }
    }
  }

  clearLiveFolderSearch(): void {
    clearTimeout(this.folderSearchTimeout);
    this.liveFolderSearchQuery = '';
    if (this.liveSearchInput?.nativeElement) {
      this.liveSearchInput.nativeElement.value = '';
    }
    this.liveCategoryRenderLimit = 60;
    this.updateDisplayedLiveCategories();
    this.cdr.markForCheck();
  }

  resolveLiveCategory(groupId?: number, sourceId?: number): CategoryOption | undefined {
    if (groupId == null) return undefined;
    let cat = this.liveCategoryByIdMap.get(groupId) ||
      this.categoryByIdMap.get(groupId) ||
      this.availableCategories.find((c) => c.id === groupId);
    if (!cat) {
      for (const list of this.categoryCache.values()) {
        const found = list.find((c) => c.id === groupId);
        if (found) {
          cat = found;
          this.liveCategoryByIdMap.set(found.id, found);
          break;
        }
      }
    }
    if (!cat && this.rawSearchResults?.categories?.length > 0) {
      const foundGroup = this.rawSearchResults.categories.find((c) => c.id === groupId);
      if (foundGroup && foundGroup.name) {
        const clean = cleanMediaTitle(foundGroup.name);
        cat = {
          id: foundGroup.id!,
          name: foundGroup.name,
          cleanName: clean,
          cleanNameLower: clean.toLowerCase(),
          sourceId: foundGroup.source_id ?? 0,
          sourceName: foundGroup.source_id ? this.memory.Sources.get(foundGroup.source_id)?.name : undefined,
        };
        this.liveCategoryByIdMap.set(cat.id, cat);
      }
    }
    return cat;
  }

  getChannelFolderName(channel: Channel): string {
    if (channel.group_id == null) return 'Uncategorized';
    const cat = this.resolveLiveCategory(channel.group_id, channel.source_id);
    return cat?.cleanName || cat?.name || 'Folder ' + channel.group_id;
  }

  syncLiveAvailableCategories(): void {
    const sourceIds = Array.from(this.memory.Sources.keys());
    const cacheKey = `${NavTab.LiveTV}_${sourceIds.slice().sort().join(',')}`;
    const cached = this.categoryCache.get(cacheKey);
    if (cached && cached.length > 0) {
      this.setAvailableCategories(cached);
      this.updateDisplayedLiveCategories();
    } else if (this.liveCategoryByIdMap.size > 0) {
      this.setAvailableCategories(Array.from(this.liveCategoryByIdMap.values()));
      this.updateDisplayedLiveCategories();
    } else {
      this.loadAvailableCategories();
    }
  }

  getChannelSourceName(channel: Channel): string {
    if (channel.source_id == null) return '';
    return this.memory.Sources.get(channel.source_id)?.name || `Source ${channel.source_id}`;
  }

  selectLiveSearchSource(sourceId: number | 'all'): void {
    if (this.liveSearchSourceId === sourceId) return;
    this.liveSearchSourceId = sourceId;
    this.liveSearchPage = 1;
    this.liveSearchReachedMax = false;
    if (this.searchKeyword) {
      this.loading = true;
      this.performUniversalSearch(this.searchKeyword);
    }
  }

  async loadMoreLiveSearch(): Promise<void> {
    if (!this.isSearching || this.liveSearchReachedMax || this.loading) return;
    const query = this.searchKeyword || this.filters?.query;
    if (!query) return;

    const expectedSearchId = this.searchRequestId;
    const expectedSourceId = this.liveSearchSourceId;
    const expectedTab = this.memory.activeNavTab.value;
    this.loading = true;
    this.searchError = '';
    const nextPage = this.liveSearchPage + 1;
    const sourceIds = expectedSourceId === 'all'
      ? Array.from(this.memory.Sources.keys())
      : [expectedSourceId];

    const filters: Filters = {
      source_ids: sourceIds,
      view_type: ViewMode.All,
      media_types: [MediaType.livestream],
      query: query,
      use_keywords: true,
      page: nextPage,
      sort: SortType.provider,
    };

    try {
      const moreChannels = (await invoke("search", { filters, scope: "home" })) as Channel[];
      if (
        expectedSearchId !== this.searchRequestId ||
        expectedSourceId !== this.liveSearchSourceId ||
        expectedTab !== this.memory.activeNavTab.value
      ) {
        return;
      }
      if (moreChannels && moreChannels.length > 0) {
        this.liveSearchPage = nextPage;
        this.rawSearchResults.channels = [
          ...this.rawSearchResults.channels,
          ...moreChannels,
        ];
        this.updateCombinedSearchResults();
        if (moreChannels.length < this.PAGE_SIZE) {
          this.liveSearchReachedMax = true;
        }
      } else {
        this.liveSearchReachedMax = true;
      }
      this.saveCurrentTabSearchState();
    } catch (e) {
      console.error("Failed to load more live search channels:", e);
      if (
        expectedSearchId === this.searchRequestId &&
        expectedSourceId === this.liveSearchSourceId &&
        expectedTab === this.memory.activeNavTab.value
      ) {
        this.searchError = 'Could not load more channels. Please try again.';
      }
    } finally {
      if (
        expectedSearchId === this.searchRequestId &&
        expectedSourceId === this.liveSearchSourceId &&
        expectedTab === this.memory.activeNavTab.value
      ) {
        this.loading = false;
        this.cdr.markForCheck();
      }
    }
  }

  async playLiveChannel(channel: Channel, event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
    }
    this.startingPlayChannelId = channel.id;
    this.cdr.markForCheck();

    const playChannel = {
      ...channel,
      media_type: MediaType.livestream,
      favorite: !!channel.favorite,
    };
    invoke("add_last_watched", { id: channel.id }).catch((e) => {
      console.error(e);
    });
    this.touchLiveFolderLastWatched(channel.group_id);

    try {
      const canvas = this.embeddedPlayer.resolveVideoCanvasId();
      await this.embeddedPlayer.playMediaDirectly(playChannel, canvas);
    } catch (err) {
      console.warn("Failed to play channel from search:", err);
      this.error.handleError(err);
    } finally {
      this.startingPlayChannelId = undefined;
      this.cdr.markForCheck();
    }
  }

  goToFolder(channel: Channel, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    if (channel.group_id == null) return;
    const cat = this.resolveLiveCategory(channel.group_id, channel.source_id) || {
      id: channel.group_id,
      name: `Folder ${channel.group_id}`,
      cleanName: `Folder ${channel.group_id}`,
      sourceId: channel.source_id ?? 0,
    };

    this.clearSearch();
    if (this.search?.nativeElement) {
      this.search.nativeElement.blur();
    }
    this.isSearchExpanded = false;

    if (this.memory.activeNavTab.value !== NavTab.LiveTV) {
      this.memory.activeNavTab.next(NavTab.LiveTV);
      this.chkLiveStream = true;
      this.chkMovie = false;
      this.chkSerie = false;
      if (this.filters) {
        this.filters.media_types = [MediaType.livestream];
        this.filters.source_ids = Array.from(this.memory.Sources.keys());
      }
      this.syncLiveAvailableCategories();
      this.cdr.detectChanges();
    }

    if (channel.source_id && this.filters && !this.filters.source_ids.includes(channel.source_id)) {
      this.selectedSourceId = 'all';
      this.filters.source_ids = Array.from(this.memory.Sources.keys());
    }

    this.selectLiveSidebarCategory(cat);
    this.scrollSidebarToCategory(cat.id);
    this.cdr.markForCheck();
  }

  async goToChannel(channel: Channel, event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
    }
    if (!channel || channel.id == null) return;
    const targetChannelId = channel.id;
    const cat = channel.group_id != null
      ? (this.resolveLiveCategory(channel.group_id, channel.source_id) || {
          id: channel.group_id,
          name: `Folder ${channel.group_id}`,
          cleanName: `Folder ${channel.group_id}`,
          sourceId: channel.source_id ?? 0,
        })
      : undefined;

    this.clearSearch();
    if (this.search?.nativeElement) {
      this.search.nativeElement.blur();
    }
    this.isSearchExpanded = false;

    if (this.memory.activeNavTab.value !== NavTab.LiveTV) {
      this.memory.activeNavTab.next(NavTab.LiveTV);
      this.chkLiveStream = true;
      this.chkMovie = false;
      this.chkSerie = false;
      if (this.filters) {
        this.filters.media_types = [MediaType.livestream];
        this.filters.source_ids = Array.from(this.memory.Sources.keys());
      }
      this.syncLiveAvailableCategories();
      this.cdr.detectChanges();
    }

    if (channel.source_id && this.filters && !this.filters.source_ids.includes(channel.source_id)) {
      this.selectedSourceId = 'all';
      this.filters.source_ids = Array.from(this.memory.Sources.keys());
    }

    if (cat) {
      EpgQueueManager.clearQueue();
      this.liveSidebarSelection = {
        type: 'category',
        id: cat.id,
        name: cat.name,
        sourceId: cat.sourceId,
      };
      this.selectedCategoryId = cat.id;
      if (this.filters) {
        this.filters.group_id = cat.id;
        this.filters.view_type = ViewMode.All;
        this.filters.page = 1;
      }
      this.nodeStack.clear();
      this.saveTabFilterState();
      this.updatePinnedItems();
      this.scrollSidebarToCategory(cat.id);
    }

    // Load initial page of the folder
    await this.load();

    // Look for targetChannelId in regularChannels
    let foundIndex = this.regularChannels.findIndex((c) => c.id === targetChannelId);

    // If not in first page, fetch subsequent pages until found or reachedMax
    let previousCount = this.channels.length;
    let stalledLoads = 0;
    while (foundIndex === -1 && !this.reachedMax) {
      await this.load(true);
      foundIndex = this.regularChannels.findIndex((c) => c.id === targetChannelId);
      if (this.channels.length <= previousCount) {
        stalledLoads++;
        if (stalledLoads >= 3) break;
      } else {
        stalledLoads = 0;
        previousCount = this.channels.length;
      }
    }

    const isPinnedMatch = this.liveContentPinnedItems.some((c) => c.id === targetChannelId);
    if (foundIndex !== -1 || isPinnedMatch) {
      if (foundIndex !== -1 && foundIndex >= this.renderLimit) {
        this.renderLimit = Math.max(this.renderLimit, foundIndex + 12);
        this.renderedRegularChannels = this.regularChannels.slice(0, this.renderLimit);
        this.cdr.markForCheck();
      }

      this.highlightedChannelId = targetChannelId;
      this.cdr.markForCheck();

      setTimeout(() => {
        const tileEl = (document.querySelector(`[data-channel-id="${targetChannelId}"]`) as HTMLElement) ||
          (foundIndex !== -1 ? document.getElementById(`tile-${foundIndex}`) : null);
        if (tileEl) {
          tileEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 120);

      setTimeout(() => {
        if (this.highlightedChannelId === targetChannelId) {
          this.highlightedChannelId = undefined;
          this.cdr.markForCheck();
        }
      }, 3000);
    }
  }

  scrollSidebarToCategory(categoryId: number): void {
    if (this.isPrefixBucketMode) {
      let changed = false;
      for (const bucket of this.liveFolderBuckets) {
        const idx = bucket.folders.findIndex((f) => f.id === categoryId);
        if (idx !== -1) {
          this.expandedLiveBucketKeys.add(bucket.key);
          bucket.expanded = true;
          const limit = Math.max(this.expandedBucketRenderLimits.get(bucket.key) ?? 80, idx + 20);
          this.expandedBucketRenderLimits.set(bucket.key, limit);
          bucket.renderedFolders = bucket.folders.slice(0, limit);
          changed = true;
          break;
        }
      }
      if (changed) this.cdr.markForCheck();
    } else {
      const catIndex = this.displayedLiveCategories.findIndex((c) => c.id === categoryId);
      if (catIndex >= this.liveCategoryRenderLimit) {
        this.liveCategoryRenderLimit = Math.max(this.liveCategoryRenderLimit, catIndex + 20);
        this.renderedLiveCategories = this.displayedLiveCategories.slice(0, this.liveCategoryRenderLimit);
        this.cdr.markForCheck();
      }
    }
    setTimeout(() => {
      const sidebarEl = document.querySelector('.live-sidebar-categories-scroll');
      const catEl = sidebarEl?.querySelector(`[data-cat-id="${categoryId}"]`) as HTMLElement;
      if (catEl) {
        catEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }, 80);
  }

  onImageError(event: any): void {
    if (event?.target) {
      (event.target as HTMLElement).style.display = 'none';
    }
  }

  private setupLiveContentScroll(): void {
    if (!this.liveTvContent?.nativeElement) return;
    this.liveScrollSub?.unsubscribe();
    this.ngZone.runOutsideAngular(() => {
      this.liveScrollSub = fromEvent(this.liveTvContent!.nativeElement, 'scroll')
        .pipe(takeUntil(this.destroy$))
        .subscribe((event: any) => {
          const el = event.target as HTMLElement;
          if (!el) return;
          const scrollHeight = el.scrollHeight;
          const scrollTop = el.scrollTop;
          const clientHeight = el.clientHeight;
          const isScrollTop = scrollTop > 300;
          if (this.showScrollTop !== isScrollTop) {
            this.ngZone.run(() => {
              this.showScrollTop = isScrollTop;
              this.cdr.markForCheck();
            });
          }
          if (this.loading) return;
          if (scrollTop + clientHeight >= scrollHeight * 0.75) {
            this.ngZone.run(() => {
              this.onLiveContentScrolledNearBottom();
            });
          }
        });
    });
  }

  onLiveContentScrolledNearBottom(): void {
    if (this.renderedRegularChannels.length < this.regularChannels.length) {
      this.renderLimit += 36;
      this.renderedRegularChannels = this.regularChannels.slice(0, this.renderLimit);
      this.cdr.markForCheck();
    } else if (this.reachedMax === false && this.loading === false) {
      this.loadMore();
    }
  }

  get isHomeDiscoveryMode(): boolean {
    return (
      this.memory.activeNavTab.value === NavTab.Home &&
      !this.nodeStack.hasNodes() &&
      !this.filters?.series_id &&
      !this.filters?.group_id &&
      !this.isSearching
    );
  }

  get isCatalogTab(): boolean {
    const tab = this.memory.activeNavTab.value;
    return tab === NavTab.LiveTV || tab === NavTab.Movies || tab === NavTab.TVShows;
  }

  get isCardGridMode(): boolean {
    const tab = this.memory.activeNavTab.value;
    if (tab === NavTab.Settings || this.isHomeDiscoveryMode) {
      return false;
    }
    return tab === NavTab.LiveTV || tab === NavTab.Movies || tab === NavTab.TVShows || this.filters?.view_type === ViewMode.Favorites;
  }

  getActiveCategoryName(): string {
    if (this.nodeStack.hasNodes()) {
      return this.nodeStack.get()?.name || '';
    }
    return '';
  }

  get enabledSourcesList(): Source[] {
    return Array.from(this.memory.Sources.values()).filter((s) => s.enabled !== false && s.id != null);
  }

  get displayedCategories(): CategoryOption[] {
    if (!this.categorySearchTerm) {
      return this.availableCategories;
    }
    const term = this.categorySearchTerm.toLowerCase().trim();
    return this.availableCategories.filter((c) => (c.name || '').toLowerCase().includes(term));
  }

  get hasActiveFilters(): boolean {
    return (
      this.selectedSourceId !== 'all' ||
      this.selectedCategoryId !== undefined ||
      this.selectedSort !== 'default'
    );
  }

  get activeFilterCount(): number {
    let count = 0;
    if (this.selectedSourceId !== 'all') count++;
    if (this.selectedCategoryId !== undefined) count++;
    if (this.selectedSort !== 'default') count++;
    return count;
  }

  getSelectedSourceName(): string {
    if (this.selectedSourceId === 'all') return 'All Sources';
    const s = this.memory.Sources.get(this.selectedSourceId);
    return s?.name || `Source ${this.selectedSourceId}`;
  }

  getSelectedCategoryName(): string {
    if (this.selectedCategoryId == null) return 'All Categories';
    const cat = this.availableCategories.find((c) => c.id === this.selectedCategoryId);
    return cat?.name || this.getActiveCategoryName() || 'Selected Category';
  }

  getSelectedSortLabel(): string {
    switch (this.selectedSort) {
      case 'title-asc':
        return 'Title: A–Z';
      case 'title-desc':
        return 'Title: Z–A';
      case 'year-desc':
        return 'Year: Newest';
      case 'year-asc':
        return 'Year: Oldest';
      case 'default':
      default:
        return 'Default';
    }
  }

  toggleFilterMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.isFilterMenuOpen = !this.isFilterMenuOpen;
    if (this.isFilterMenuOpen && this.availableCategories.length === 0) {
      this.loadAvailableCategories();
    }
  }

  closeFilterMenu(): void {
    this.isFilterMenuOpen = false;
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (this.isFilterMenuOpen && this.filterSortWrapper?.nativeElement) {
      if (!this.filterSortWrapper.nativeElement.contains(event.target)) {
        this.isFilterMenuOpen = false;
      }
    }
    if (this.isFolderFilterMenuOpen && this.liveFolderFilterWrapper?.nativeElement) {
      if (!this.liveFolderFilterWrapper.nativeElement.contains(event.target)) {
        this.isFolderFilterMenuOpen = false;
      }
    }
  }

  private saveTabFilterState(): void {
    const tab = this.memory.activeNavTab.value;
    if (tab === NavTab.LiveTV || tab === NavTab.Movies || tab === NavTab.TVShows) {
      this.tabFilterStates.set(tab, {
        sourceId: this.selectedSourceId,
        categoryId: this.selectedCategoryId,
        sort: this.selectedSort,
      });
    }
  }

  setAvailableCategories(cats: CategoryOption[]): void {
    this.availableCategories = cats;
    this.categoryByIdMap = new Map(cats.map((c) => [c.id, c]));
  }

  async loadAvailableCategories(forceReload = false): Promise<void> {
    const tab = this.memory.activeNavTab.value;
    if (tab !== NavTab.LiveTV && tab !== NavTab.Movies && tab !== NavTab.TVShows) {
      this.setAvailableCategories([]);
      this.updateDisplayedLiveCategories();
      return;
    }

    let mediaTypes: MediaType[] = [];
    if (tab === NavTab.LiveTV) mediaTypes = [MediaType.livestream];
    else if (tab === NavTab.Movies) mediaTypes = [MediaType.movie];
    else if (tab === NavTab.TVShows) mediaTypes = [MediaType.serie];

    const sourceIds = this.selectedSourceId === 'all'
      ? Array.from(this.memory.Sources.keys())
      : [this.selectedSourceId];

    if (sourceIds.length === 0) {
      this.setAvailableCategories([]);
      this.updateDisplayedLiveCategories();
      return;
    }

    const cacheKey = `${tab}_${sourceIds.slice().sort().join(',')}`;
    if (!forceReload && this.categoryCache.has(cacheKey)) {
      this.setAvailableCategories(this.categoryCache.get(cacheKey)!);
      this.updateDisplayedLiveCategories();
      return;
    }

    if (this.categoryLoadingInFlight.has(cacheKey)) {
      return;
    }
    this.categoryLoadingInFlight.add(cacheKey);

    this.categoryLoading = true;
    try {
      const groups = (await invoke('get_category_groups', {
        sourceIds,
        mediaTypes,
      })) as CategoryGroupInfo[];

      const collected: CategoryOption[] = [];
      for (const g of groups || []) {
        if (g && g.id != null && g.name) {
          const opt = this.buildCategoryOption(g);
          collected.push(opt);
          if (tab === NavTab.LiveTV) {
            this.liveCategoryByIdMap.set(opt.id, opt);
          }
        }
      }

      this.categoryCache.set(cacheKey, collected);
      if (this.memory.activeNavTab.value === tab) {
        this.setAvailableCategories(collected);
        this.updateDisplayedLiveCategories();
        this.cdr.markForCheck();
      }
    } catch (e) {
      console.error('Failed to load categories:', e);
    } finally {
      this.categoryLoadingInFlight.delete(cacheKey);
      this.categoryLoading = false;
      this.cdr.markForCheck();
    }
  }

  preloadLiveCategories(): void {
    const sourceIds = Array.from(this.memory.Sources.keys());
    if (sourceIds.length === 0) {
      this.preloadedLiveCategoriesSourceKey = undefined;
      return;
    }
    const sourceKey = sourceIds.slice().sort((a, b) => a - b).join(',');
    if (
      this.preloadedLiveCategoriesSourceKey === sourceKey ||
      this.preloadLiveCategoriesInFlightKey === sourceKey
    ) {
      return;
    }
    this.preloadLiveCategoriesInFlightKey = sourceKey;

    this.ngZone.runOutsideAngular(() => {
      (async () => {
        try {
          const groups = (await invoke('get_category_groups', {
            sourceIds,
            mediaTypes: [MediaType.livestream],
          })) as CategoryGroupInfo[];

          const currentSourceKey = Array.from(this.memory.Sources.keys())
            .slice()
            .sort((a, b) => a - b)
            .join(',');
          if (currentSourceKey !== sourceKey) {
            return;
          }

          const nextMap = new Map<number, CategoryOption>();
          const collected: CategoryOption[] = [];
          for (const g of groups || []) {
            if (g && g.id != null && g.name) {
              const opt = this.buildCategoryOption(g);
              nextMap.set(g.id, opt);
              collected.push(opt);
            }
          }
          this.liveCategoryByIdMap = nextMap;
          this.categoryCache.set(`${NavTab.LiveTV}_${sourceKey}`, collected);
          this.preloadedLiveCategoriesSourceKey = sourceKey;

          this.ngZone.run(() => {
            if (this.memory.activeNavTab.value === NavTab.LiveTV && this.availableCategories.length === 0) {
              this.setAvailableCategories(collected);
              this.updateDisplayedLiveCategories();
            }
            this.cdr.markForCheck();
          });
        } catch (err) {
          console.error('Failed to preload live categories:', err);
        } finally {
          if (this.preloadLiveCategoriesInFlightKey === sourceKey) {
            this.preloadLiveCategoriesInFlightKey = undefined;
          }
        }
      })();
    });
  }

  applySortToChannels(channels: Channel[]): Channel[] {
    if (!channels || channels.length <= 1) return channels;
    const copy = [...channels];
    switch (this.selectedSort) {
      case 'title-asc':
        return copy.sort((a, b) => {
          const nameA = cleanMediaTitle(a.name || '').toLowerCase();
          const nameB = cleanMediaTitle(b.name || '').toLowerCase();
          return nameA.localeCompare(nameB, undefined, { numeric: true });
        });
      case 'title-desc':
        return copy.sort((a, b) => {
          const nameA = cleanMediaTitle(a.name || '').toLowerCase();
          const nameB = cleanMediaTitle(b.name || '').toLowerCase();
          return nameB.localeCompare(nameA, undefined, { numeric: true });
        });
      case 'year-desc': {
        const withYear: { ch: Channel; yr: number }[] = [];
        const withoutYear: Channel[] = [];
        for (const ch of copy) {
          const y = extractYear(ch.name);
          const yr = y ? parseInt(y, 10) : NaN;
          if (!isNaN(yr) && yr > 1900 && yr < 2100) {
            withYear.push({ ch, yr });
          } else {
            withoutYear.push(ch);
          }
        }
        withYear.sort((a, b) => b.yr - a.yr || cleanMediaTitle(a.ch.name || '').localeCompare(cleanMediaTitle(b.ch.name || '')));
        return [...withYear.map((w) => w.ch), ...withoutYear];
      }
      case 'year-asc': {
        const withYear: { ch: Channel; yr: number }[] = [];
        const withoutYear: Channel[] = [];
        for (const ch of copy) {
          const y = extractYear(ch.name);
          const yr = y ? parseInt(y, 10) : NaN;
          if (!isNaN(yr) && yr > 1900 && yr < 2100) {
            withYear.push({ ch, yr });
          } else {
            withoutYear.push(ch);
          }
        }
        withYear.sort((a, b) => a.yr - b.yr || cleanMediaTitle(a.ch.name || '').localeCompare(cleanMediaTitle(b.ch.name || '')));
        return [...withYear.map((w) => w.ch), ...withoutYear];
      }
      case 'default':
      default:
        return copy;
    }
  }

  async selectSource(sourceId: number | 'all'): Promise<void> {
    this.selectedSourceId = sourceId;
    if (this.filters) {
      if (sourceId === 'all') {
        this.filters.source_ids = Array.from(this.memory.Sources.keys());
      } else {
        this.filters.source_ids = [sourceId];
      }
      this.filters.page = 1;
    }

    if (this.selectedCategoryId != null && sourceId !== 'all') {
      const selectedCat = this.availableCategories.find((c) => c.id === this.selectedCategoryId);
      if (selectedCat && selectedCat.sourceId !== sourceId) {
        this.selectedCategoryId = undefined;
        if (this.filters) {
          this.filters.group_id = undefined;
        }
        this.nodeStack.clear();
      }
    }

    this.searchPagination = this.createInitialSearchPagination();
    this.saveTabFilterState();
    await this.loadAvailableCategories();
    await this.load();
    this.cdr.markForCheck();
  }

  async selectCategory(cat?: CategoryOption): Promise<void> {
    if (!cat) {
      this.selectedCategoryId = undefined;
      if (this.filters) {
        this.filters.group_id = undefined;
        this.filters.page = 1;
      }
      this.nodeStack.clear();
    } else {
      this.selectedCategoryId = cat.id;
      if (this.filters) {
        this.filters.group_id = cat.id;
        this.filters.view_type = ViewMode.Categories;
        this.filters.page = 1;
      }
      this.nodeStack.clear();
      this.nodeStack.add(
        new Node(
          cat.id,
          cat.name,
          NodeType.Category,
          this.filters?.query,
          ViewMode.Categories,
          this.filters?.media_types ? [...this.filters.media_types] : undefined,
          0,
        ),
      );
    }
    this.searchPagination = this.createInitialSearchPagination();
    this.saveTabFilterState();
    await this.load();
    this.cdr.markForCheck();
  }

  async selectSort(sort: SortOption): Promise<void> {
    this.selectedSort = sort;
    if (this.filters) {
      if (sort === 'title-asc') {
        this.filters.sort = SortType.alphabeticalAscending;
      } else if (sort === 'title-desc') {
        this.filters.sort = SortType.alphabeticalDescending;
      } else {
        this.filters.sort = SortType.provider;
      }
      this.filters.page = 1;
    }
    this.saveTabFilterState();
    if (this.isSearching) {
      this.applySearchSortAndFilter();
    } else {
      await this.load();
    }
    this.cdr.markForCheck();
  }

  async resetFilters(): Promise<void> {
    this.selectedSourceId = 'all';
    this.selectedCategoryId = undefined;
    this.selectedSort = 'default';
    this.categorySearchTerm = '';
    if (this.filters) {
      this.filters.source_ids = Array.from(this.memory.Sources.keys());
      this.filters.group_id = undefined;
      this.filters.sort = SortType.provider;
      this.filters.page = 1;
    }
    this.searchPagination = this.createInitialSearchPagination();
    this.nodeStack.clear();
    this.saveTabFilterState();
    await this.loadAvailableCategories();
    await this.load();
    this.cdr.markForCheck();
  }

  scrollToTop() {
    if (this.isLiveTvTab && this.liveTvContent?.nativeElement) {
      this.liveTvContent.nativeElement.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async playMedia(channel: Channel) {
    if (channel.media_type === MediaType.serie) {
      this.saveOriginatingScrollPosition();
      await this.openSeries(channel);
      return;
    }
    if (channel.media_type === MediaType.movie) {
      this.saveOriginatingScrollPosition();
      this.movieDetailService.openMovieDetail(channel);
      return;
    }
    const isLive = channel.media_type === MediaType.livestream;
    const playChannel: Channel = {
      ...channel,
      media_type: channel.media_type,
      favorite: !!channel.favorite,
    };
    if (isLive) {
      this.livePlayingChannel = channel;
      this.touchLiveFolderLastWatched(channel.group_id);
      if (this.isLiveTvTab) {
        this.savedLiveContentScroll = this.liveTvContent?.nativeElement?.scrollTop || 0;
        const sidebar = document.querySelector('.live-tv-sidebar');
        this.savedLiveSidebarScroll = sidebar ? sidebar.scrollTop : 0;
      }
      if (this.embeddedPlayer.isPlayingEmbedded) {
        await this.embeddedPlayer.switchChannel(playChannel, cleanMediaTitle(channel.name || 'Live TV'));
        return;
      }
      try {
        await this.embeddedPlayer.startPlayer(playChannel, 'home-video-canvas', {
          title: cleanMediaTitle(channel.name || 'Live TV'),
          mode: 'live',
          currentGroupId: channel.group_id ?? this.filters?.group_id,
          channels: this.channels.map((c) => ({
            id: c.id!,
            name: cleanMediaTitle(c.name || ''),
            logo: c.image,
            group_id: c.group_id,
            channel: c,
          })),
          onSwitchChannel: (ch) => this.onSwitchChannel(ch),
        });
        return;
      } catch (err) {
        console.warn('Failed to start embedded live player:', err);
        this.livePlayingChannel = undefined;
        this.error.handleError(err);
      }
      return;
    }

    try {
      invoke("add_last_watched", { id: channel.id }).catch(console.error);
      await this.embeddedPlayer.startPlayer(playChannel, 'home-video-canvas', {
        title: cleanMediaTitle(channel.name || 'Video'),
        mode: 'movie',
      });
    } catch (e) {
      this.error.handleError(e);
    }
  }

  async resumeMedia(channel: Channel): Promise<void> {
    if (!channel || channel.id == null) return;
    const isTv =
      channel.media_type === MediaType.serie ||
      channel.season_id != null ||
      channel.series_id != null ||
      channel.episode_num != null ||
      /\b(?:s\d{1,2}\s*e\d{1,2}|season\s*\d+|\b\d{1,2}x\d{1,2}\b)/i.test(channel.name || "");

    const isEpisode =
      channel.season_id != null ||
      channel.episode_num != null ||
      (channel.series_id != null && channel.media_type !== MediaType.serie) ||
      (/\b(?:s\d{1,2}\s*e\d{1,2}|season\s*\d+|\b\d{1,2}x\d{1,2}\b)/i.test(channel.name || "") &&
        channel.media_type !== MediaType.serie);

    const playChannel: Channel = {
      ...channel,
      media_type: isEpisode
        ? MediaType.movie
        : (channel.media_type ?? (isTv ? MediaType.serie : MediaType.movie)),
      favorite: !!channel.favorite,
    };

    const seriesTitle = isTv ? (this.embeddedPlayer.extractSeriesTitle(channel) || sanitizeShowTitle(channel.name)) : undefined;
    const seasonNum = isTv ? this.embeddedPlayer.extractSeasonNumber(channel) : undefined;
    const epNum = isTv ? this.embeddedPlayer.extractEpisodeNumber(channel.name) : undefined;
    const title = isTv
      ? formatPlayerEpisodeLabel(seriesTitle, channel.name, epNum, seasonNum).full
      : cleanMediaTitle(channel.name || 'Movie');

    invoke("add_last_watched", { id: channel.id }).catch(console.error);

    try {
      await this.embeddedPlayer.startPlayer(playChannel, 'home-video-canvas', {
        title,
        mode: isTv ? 'episode' : 'movie',
        currentSeasonNum: seasonNum,
        seriesTitle: seriesTitle || undefined,
      });
    } catch (e) {
      console.error('Failed to resume media:', e);
      this.error.handleError(e);
    }
  }

  async onSwitchChannel(channel: Channel): Promise<void> {
    this.livePlayingChannel = channel;
    if (!this.embeddedPlayer.isPlayingEmbedded) {
      this.playMedia(channel);
    }
  }

  async openSeries(channel: Channel) {
    this.saveOriginatingScrollPosition();
    this.tvDetailService.openTvDetail(channel);
  }

  navigateToTab(tab: NavTab) {
    this.memory.activeNavTab.next(tab);
    if (tab === NavTab.Profile) {
      this.router.navigateByUrl("profile");
    } else if (tab === NavTab.Settings) {
      this.router.navigateByUrl("settings");
    } else {
      this.handleNavTabClick(tab);
    }
  }

  constructor(
    private router: Router,
    public memory: MemoryService,
    public toast: ToastrService,
    private error: ErrorService,
    private tvDetailService: TvDetailService,
    private movieDetailService: MovieDetailService,
    public pinService: PinService,
    public embeddedPlayer: EmbeddedPlayerService,
    private searchStateService: SearchStateService,
    private versionMatching: VersionMatchingService,
    private favoritesService: FavoritesService,
    private discoveryState: HomeDiscoveryStateService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
  ) {
    const savedFolderSort = localStorage.getItem('lighthouse_live_folder_sort') as LiveFolderSort;
    if (savedFolderSort && LIVE_FOLDER_SORT_VALUES.includes(savedFolderSort)) {
      this.liveFolderSort = savedFolderSort;
    }
    const savedHideEmpty = localStorage.getItem('lighthouse_live_hide_empty_folders');
    if (savedHideEmpty === 'false') {
      this.hideEmptyLiveFolders = false;
    }
    const savedGroupByPrefix = localStorage.getItem('lighthouse_live_group_by_prefix');
    if (savedGroupByPrefix === 'false') {
      this.groupLiveFoldersByPrefix = false;
    }
    const savedLiveViewMode = localStorage.getItem('lighthouse_live_tv_view_mode');
    if (savedLiveViewMode === 'grid' || savedLiveViewMode === 'guide') {
      this.liveTvDisplayMode = savedLiveViewMode;
    }
    if (this.memory.activeNavTab.value === NavTab.LiveTV) {
      this.liveSidebarSelection = { type: 'favorites' };
    }
    this.restoreSearchStateIfPresent();
    this.getSources();
    this.updatePinnedItems();

    listen<number>("source-refresh-complete", () => {
      this.ngZone.run(() => {
        this.categoryCache.clear();
        this.preloadedLiveCategoriesSourceKey = undefined;
        this.memory.clearCatalogPageCache();
        invoke<Source[]>("get_sources").then((sources) => {
          this.memory.Sources = new Map(sources.filter((x) => x.enabled).map((s) => [s.id!, s]));
          if ((this.isCatalogTab || this.isLiveTvTab) && !this.isSearching) {
            this.load();
            this.loadAvailableCategories();
          }
          this.cdr.markForCheck();
        }).catch(() => {});
      });
    }).then((unlisten) => {
      this.unlistenSourceRefreshComplete = unlisten;
    }).catch(() => {});

    listen<number>("source-deleted", (event) => {
      this.ngZone.run(() => {
        const sourceId = event.payload;
        if (sourceId != null) {
          this.memory.Sources.delete(sourceId);
          this.memory.XtreamSourceIds.delete(sourceId);
          this.memory.CustomSourceIds.delete(sourceId);
          this.memory.SeriesRefreshed.delete(sourceId);
        }
        this.categoryCache.clear();
        this.preloadedLiveCategoriesSourceKey = undefined;
        this.memory.clearCatalogPageCache();
        this.getSources();
        if ((this.isCatalogTab || this.isLiveTvTab) && !this.isSearching) {
          this.load();
          this.loadAvailableCategories();
        }
        this.cdr.markForCheck();
      });
    }).then((unlisten) => {
      this.unlistenSourceDeleted = unlisten;
    }).catch(() => {});
  }

  private restoreSearchStateIfPresent(): boolean {
    const currentTab = this.memory.activeNavTab.value;
    const savedSearch = this.searchStateService.getSearchState(currentTab);
    if (savedSearch && savedSearch.query && savedSearch.query.trim().length > 0) {
      const enabledSourceIds = this.memory.Sources ? Array.from(this.memory.Sources.keys()) : [];
      const sourceIds = savedSearch.sourceIds?.length
        ? (enabledSourceIds.length
          ? savedSearch.sourceIds.filter((id) => enabledSourceIds.includes(id))
          : [...savedSearch.sourceIds])
        : enabledSourceIds;
      let mediaTypes = [MediaType.movie, MediaType.serie, MediaType.livestream];
      if (currentTab === NavTab.Movies) {
        mediaTypes = [MediaType.movie];
      } else if (currentTab === NavTab.TVShows) {
        mediaTypes = [MediaType.serie];
      } else if (currentTab === NavTab.LiveTV) {
        mediaTypes = [MediaType.livestream];
      }
      const restoredCategoryId =
        currentTab === NavTab.Movies || currentTab === NavTab.TVShows
          ? savedSearch.selectedCategoryId
          : undefined;
      this.selectedCategoryId = restoredCategoryId;
      this.filters = {
        source_ids: sourceIds,
        view_type: ViewMode.All,
        media_types: mediaTypes,
        page: 1,
        use_keywords: false,
        sort: SortType.provider,
        query: savedSearch.query,
        ...(restoredCategoryId != null ? { group_id: restoredCategoryId } : {}),
      };
      if (restoredCategoryId != null) {
        this.saveTabFilterState();
      }
      this.searchKeyword = savedSearch.searchKeyword;
      this.searchError = '';
      this.lastLoadedQuery = savedSearch.query.trim();
      const keepVisible = (c: Channel) => !this.versionMatching.isHiddenTitleOrGroup(c);
      this.rawSearchResults = {
        channels: (savedSearch.rawSearchResults?.channels || []).filter(keepVisible),
        movies: (savedSearch.rawSearchResults?.movies || []).filter(keepVisible),
        tvShows: (savedSearch.rawSearchResults?.tvShows || []).filter(keepVisible),
        categories: (savedSearch.rawSearchResults?.categories || []).filter(keepVisible),
      };
      this.allSearchResultsList = (savedSearch.allSearchResultsList || []).filter(keepVisible);
      this.displayedSearchResults = (savedSearch.displayedSearchResults || []).filter(keepVisible);
      this.searchTypeFilter =
        savedSearch.searchTypeFilter === 'live' ? 'all' : savedSearch.searchTypeFilter;
      const wasReversedRelevance =
        savedSearch.searchSortBy === 'relevance' && savedSearch.searchSortOrder === 'desc';
      this.searchSortBy = savedSearch.searchSortBy;
      this.searchSortOrder = wasReversedRelevance ? 'asc' : savedSearch.searchSortOrder;
      this.isSearchExpanded = savedSearch.isSearchExpanded;
      this.searchPagination = this.cloneSearchPagination(savedSearch.pagination);
      if (currentTab === NavTab.LiveTV) {
        this.liveSearchPage = savedSearch.liveSearchPage ?? 1;
        this.liveSearchReachedMax = savedSearch.liveSearchReachedMax ?? false;
        this.liveSearchSourceId = savedSearch.liveSearchSourceId ?? 'all';
      }
      this.channelsVisible = true;
      if (
        wasReversedRelevance ||
        (this.displayedSearchResults.length === 0 && this.allSearchResultsList.length > 0)
      ) {
        this.applySearchSortAndFilter();
      }
      return true;
    }
    return false;
  }

  updatePinnedItems(): void {
    const tab = this.memory.activeNavTab.value;
    if (tab !== NavTab.LiveTV && tab !== NavTab.Movies && tab !== NavTab.TVShows) {
      this.currentPinnedItems = [];
      this.liveContentPinnedItems = [];
      return;
    }
    if (tab === NavTab.LiveTV && !this.liveSidebarSelection) {
      this.currentPinnedItems = [];
      this.liveContentPinnedItems = [];
      return;
    }
    const groupId = this.filters?.group_id;
    this.currentPinnedItems = this.pinService.getPinnedChannelsForTab(tab, groupId);
    if (tab === NavTab.LiveTV) {
      // Pinned folders belong exclusively to the categories sidebar list.
      // Channels content area must never display group/category tiles.
      const mediaItems = this.currentPinnedItems.filter((item) => item.media_type !== MediaType.group);
      if (this.liveSidebarSelection?.type === 'favorites') {
        // In Favorites view, only favorite channels that are pinned appear in the pinned channels section.
        this.liveContentPinnedItems = this.applySortToChannels(mediaItems.filter((item) => item.favorite));
      } else {
        this.liveContentPinnedItems = this.applySortToChannels(mediaItems);
      }
      this.updateRegularChannels(true);
    }
  }

  getSources() {
    let get_settings = invoke("get_settings");
    let get_sources = invoke("get_sources");
    Promise.all([get_settings, get_sources])
      .then((data) => {
        let settings = data[0] as Settings;
        this.cachedSettingsSnapshot = settings;
        let sources = data[1] as Source[];
        if (settings.zoom) getCurrentWebview().setZoom(Math.trunc(settings.zoom! * 100) / 10000);
        this.memory.Sources = new Map(sources.filter((x) => x.enabled).map(s => [s.id!, s]));
        if (sources.length == 0) this.reset();
        else {
          void this.versionMatching.syncSiblingVersionsForHiddenTitles().then((newlyHidden) => {
            if (!newlyHidden || newlyHidden.length === 0) return;
            const newIds = newlyHidden
              .map((c) => c.id)
              .filter((id): id is number => id != null);
            if (newIds.length > 0) {
              this.discoveryState.removeHiddenItems(newIds, [], newlyHidden);
              this.searchStateService.removeHiddenItems(newIds, []);
              this.memory.clearCatalogPageCache();
            }
          });
          if (this.availableCategories && this.availableCategories.length > 0) {
            this.updateDisplayedLiveCategories();
            this.cdr.markForCheck();
          }
          this.memory.CustomSourceIds = new Set(
            sources.filter((x) => x.source_type == SourceType.Custom).map((x) => x.id!)
          );
          this.memory.XtreamSourceIds = new Set(
            sources.filter((x) => x.source_type == SourceType.Xtream).map((x) => x.id!)
          );
          const epgHours = settings.epg_refresh_hours ?? 24;
          if (
            this.memory.XtreamSourceIds.size > 0 &&
            epgHours > 0 &&
            !sessionStorage.getItem("epgCheckedOnStart")
          ) {
            const lastEpgAt = parseInt(localStorage.getItem("lighthouse_last_epg_check") || "0", 10) || 0;
            if (Date.now() - lastEpgAt >= epgHours * 3600 * 1000) {
              sessionStorage.setItem("epgCheckedOnStart", "true");
              localStorage.setItem("lighthouse_last_epg_check", String(Date.now()));
              invoke("on_start_check_epg");
            }
          }
          const currentTab = this.memory.activeNavTab.value;
          const savedSearch = this.searchStateService.getSearchState(currentTab);
          if (savedSearch && savedSearch.query && savedSearch.query.trim().length > 0) {
            if (!this.filters) {
              this.restoreSearchStateIfPresent();
            }
            if (this.filters) {
              const enabledSourceIds = Array.from(this.memory.Sources.keys());
              this.filters.source_ids = savedSearch.sourceIds?.length
                ? savedSearch.sourceIds.filter((id) => enabledSourceIds.includes(id))
                : enabledSourceIds;
            }
            if (this.search?.nativeElement) {
              this.search.nativeElement.value = savedSearch.query;
            }
            if (this.displayedSearchResults.length === 0 && this.allSearchResultsList.length > 0) {
              this.applySearchSortAndFilter();
            }
            const targetSearchScroll = this.memory.searchScrollPositions.get(currentTab) ?? savedSearch.scrollPosition;
            if (targetSearchScroll && targetSearchScroll > 0) {
              this.restoreScrollPosition(targetSearchScroll);
            }
            return;
          }

          let initialMediaTypes = [MediaType.livestream, MediaType.movie, MediaType.serie];
          let initialViewType = ViewMode.All;
          if (currentTab === NavTab.LiveTV) {
            initialMediaTypes = [MediaType.livestream];
            this.chkLiveStream = true;
            this.chkMovie = false;
            this.chkSerie = false;
            const defLive = this.resolveDefaultLiveView();
            initialViewType = defLive.viewType;
            this.liveSidebarSelection = { type: defLive.type };
            this.memory.activeNavTab.next(NavTab.LiveTV);
            void this.tryAutoStartLastLiveChannel();
          } else if (currentTab === NavTab.Movies) {
            initialMediaTypes = [MediaType.movie];
            this.chkLiveStream = false;
            this.chkMovie = true;
            this.chkSerie = false;
            initialViewType = ViewMode.All;
            this.memory.activeNavTab.next(NavTab.Movies);
          } else if (currentTab === NavTab.TVShows) {
            initialMediaTypes = [MediaType.serie];
            this.chkLiveStream = false;
            this.chkMovie = false;
            this.chkSerie = true;
            initialViewType = ViewMode.All;
            this.memory.activeNavTab.next(NavTab.TVShows);
          } else {
            this.chkLiveStream = false;
            this.chkMovie = true;
            this.chkSerie = this.anyXtream();
            this.memory.activeNavTab.next(NavTab.Home);
            initialMediaTypes = [MediaType.movie, MediaType.serie];
            initialViewType = ViewMode.All;
          }

          this.filters = {
            source_ids: Array.from(this.memory.Sources.keys()),
            view_type: initialViewType,
            media_types: initialMediaTypes,
            page: 1,
            use_keywords: false,
            sort: SortType.provider,
          };
          if (settings.default_sort != undefined && settings.default_sort != SortType.provider) {
            this.memory.Sort.next([settings.default_sort, false]);
            this.filters.sort = settings.default_sort;
          }
          if (currentTab !== NavTab.LiveTV && currentTab !== NavTab.Movies && currentTab !== NavTab.TVShows) {
            this.chkSerie = this.anyXtream();
          }

          if (this.nodeStack.hasNodes()) {
            const topNode = this.nodeStack.get();
            if (topNode) {
              if (topNode.type === NodeType.Category) {
                this.filters.group_id = topNode.id;
                this.filters.view_type = ViewMode.Categories;
              } else if (topNode.type === NodeType.Series) {
                this.filters.series_id = topNode.id;
              } else if (topNode.type === NodeType.Season) {
                this.filters.season = topNode.id;
              }
            }
          }

          if (this.pendingTabClick !== undefined) {
            const tab = this.pendingTabClick;
            this.pendingTabClick = undefined;
            this.handleNavTabClick(tab);
            return;
          }

          if (settings.refresh_on_start === true && !sessionStorage.getItem("refreshedOnStart")) {
            sessionStorage.setItem("refreshedOnStart", "true");
            this.refreshOnStart().then((_) => _);
          }
          if (this.isHomeDiscoveryMode) {
            const savedHomeScroll = this.memory.homeDiscoveryScrollPosition;
            if (savedHomeScroll && savedHomeScroll > 0) {
              this.restoreScrollPosition(savedHomeScroll);
            }
            return;
          }
          this.load().then(async () => {
            if (this.filters?.view_type === ViewMode.Categories && !this.filters?.group_id) {
              const savedCatScroll = this.memory.categoryScrollPositions.get(currentTab);
              if (savedCatScroll && savedCatScroll > 0) {
                await this.restoreScrollPosition(savedCatScroll);
              }
            } else if (this.filters?.group_id) {
              const key = `${currentTab}_${this.filters.group_id}`;
              const savedFolderScroll = this.memory.folderScrollPositions.get(key);
              if (savedFolderScroll && savedFolderScroll > 0) {
                await this.restoreScrollPosition(savedFolderScroll);
              }
            } else if (this.isHomeDiscoveryMode) {
              const savedHomeScroll = this.memory.homeDiscoveryScrollPosition;
              if (savedHomeScroll && savedHomeScroll > 0) {
                await this.restoreScrollPosition(savedHomeScroll);
              }
            } else if (this.filters?.view_type === ViewMode.All || !this.filters?.group_id) {
              const savedAllScroll = this.memory.allScrollPositions.get(currentTab);
              if (savedAllScroll && savedAllScroll > 0) {
                await this.restoreScrollPosition(savedAllScroll);
              }
            }
            if (this.isCatalogTab) {
              this.loadAvailableCategories();
            } else {
              setTimeout(() => this.preloadLiveCategories(), 400);
            }
          });
        }
      })
      .catch((e) => {
        this.error.handleError(e);
        this.reset();
      });
  }

  async refreshOnStart() {
    this.toast.info("Refreshing all sources... (refresh on start enabled)");
    await this.memory.tryIPC(
      "Successfully refreshed all sources (refresh on start enabled)",
      "Failed to refresh all sources (refresh on start enabled)",
      async () => {
        await invoke("refresh_all");
      },
    );
  }

  async reload() {
    await this.load();
  }

  reset() {
    this.router.navigateByUrl("setup");
  }

  async addEvents() {
    this.subscriptions.push(
      this.memory.HideChannels.subscribe((val) => {
        this.channelsVisible = val;
      }),
    );
    this.subscriptions.push(
      this.memory.SetFocus.subscribe((focus) => {
        this.focus = focus;
      }),
    );
    this.subscriptions.push(
      this.memory.SetNode.subscribe(async (dto) => {
        const currentTab = this.memory.activeNavTab.value;
        const currentScroll = window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0;
        if (dto.type == NodeType.Category) {
          this.memory.categoryScrollPositions.set(currentTab, currentScroll);
        }
        this.nodeStack.add(
          new Node(
            dto.id,
            dto.name,
            dto.type,
            this.filters?.query,
            this.filters?.view_type,
            this.filters?.media_types ? [...this.filters.media_types] : undefined,
            currentScroll,
          ),
        );
        if (dto.type == NodeType.Category) {
          this.filters!.group_id = dto.id;
          this.selectedCategoryId = dto.id;
          this.saveTabFilterState();
          if (currentTab === NavTab.LiveTV) {
            this.filters!.media_types = [MediaType.livestream];
            this.liveSidebarSelection = {
              type: 'category',
              id: dto.id,
              name: dto.name,
              sourceId: dto.sourceId,
            };
          } else if (currentTab === NavTab.Movies) {
            this.filters!.media_types = [MediaType.movie];
          } else if (currentTab === NavTab.TVShows) {
            this.filters!.media_types = [MediaType.serie];
          } else {
            this.filters!.media_types = [MediaType.livestream, MediaType.movie, MediaType.serie];
          }
          this.filters!.view_type = ViewMode.Categories;
        } else if (dto.type == NodeType.Series) {
          this.filters!.series_id = dto.id;
          this.filters!.source_ids = [dto.sourceId!];
        } else if (dto.type == NodeType.Season) this.filters!.season = dto.id;

        if (this.filters!.view_type == ViewMode.Hidden) {
          this.filters!.view_type = ViewMode.Categories;
        }

        this.clearSearch();
        await this.load();
        window.scrollTo({ top: 0, behavior: "instant" });
        if (this.focusArea == FocusArea.Tiles) this.selectFirstChannelDelayed(100);
      }),
    );
    this.subscriptions.push(
      this.memory.Refresh.subscribe((scroll) => {
        this.memory.clearCatalogPageCache();
        if (!this.isHomeDiscoveryMode) {
          this.load();
        }
        if(scroll)
          window.scrollTo({ top: 0, behavior: "instant" });
      }),
    );
    this.subscriptions.push(
      this.memory.RefreshSources.subscribe(() => {
        this.categoryCache.clear();
        this.memory.clearCatalogPageCache();
        this.getSources();
      }),
    );
    this.subscriptions.push(
      this.memory.Sort.pipe(skip(1)).subscribe(async ([sort, load]) => {
        if (!this.filters || !load) return;
        this.filters!.sort = sort;
        await this.load();
      }),
    );
    this.subscriptions.push(
      this.memory.navTabClick.subscribe((tab: NavTab) => {
        this.handleNavTabClick(tab);
      }),
    );
    this.subscriptions.push(
      this.pinService.pinnedItems$.subscribe(() => {
        this.updatePinnedItems();
        this.updateDisplayedLiveCategories();
      }),
    );
    this.subscriptions.push(
      this.memory.activeNavTab.subscribe(() => {
        this.updatePinnedItems();
      }),
    );
    let wasPlayingEmbedded = false;
    this.subscriptions.push(
      this.embeddedPlayer.isPlayingEmbedded$.subscribe((isPlaying) => {
        if (isPlaying && !wasPlayingEmbedded) {
          if (this.isLiveTvTab) {
            this.savedLiveContentScroll = this.liveTvContent?.nativeElement?.scrollTop || 0;
            const sidebar = document.querySelector('.live-tv-sidebar');
            this.savedLiveSidebarScroll = sidebar ? sidebar.scrollTop : 0;
          } else if (this.isSearching) {
            this.saveCurrentTabSearchState();
          }
          EpgQueueManager.clearQueue();
          EpgQueueManager.setPaused(true);
          this.cdr.markForCheck();
        } else if (!isPlaying && wasPlayingEmbedded) {
          EpgQueueManager.setPaused(false);
          if (this.isLiveTvTab) {
            setTimeout(() => {
              if (this.liveTvContent?.nativeElement && this.savedLiveContentScroll > 0) {
                this.liveTvContent.nativeElement.scrollTop = this.savedLiveContentScroll;
              }
              const sidebar = document.querySelector('.live-tv-sidebar');
              if (sidebar && this.savedLiveSidebarScroll > 0) {
                sidebar.scrollTop = this.savedLiveSidebarScroll;
              }
              this.cdr.markForCheck();
            }, 30);
          } else {
            const currentTab = this.memory.activeNavTab.value;
            const savedSearch = this.searchStateService.getSearchState(currentTab);
            if (this.isSearching && savedSearch) {
              const targetSearchScroll = this.memory.searchScrollPositions.get(currentTab) ?? savedSearch.scrollPosition;
              if (targetSearchScroll && targetSearchScroll > 0) {
                this.restoreScrollPosition(targetSearchScroll);
              }
            }
            if (this.isSearching && this.search?.nativeElement && this.filters?.query) {
              this.search.nativeElement.value = this.filters.query;
            }
            this.cdr.markForCheck();
            setTimeout(() => {
              this.cdr.markForCheck();
            }, 30);
          }
        }
        wasPlayingEmbedded = isPlaying;
      }),
    );
    this.subscriptions.push(
      this.favoritesService.favoriteChanged$.subscribe((event) => {
        const channelId = event.channelId;
        const isFav = event.isFavorite;

        let changed = false;
        if (this.channels) {
          for (const ch of this.channels) {
            if (Number(ch.id) === Number(channelId)) {
              ch.favorite = isFav;
              changed = true;
            }
          }
        }
        if (this.regularChannels) {
          for (const ch of this.regularChannels) {
            if (Number(ch.id) === Number(channelId)) {
              ch.favorite = isFav;
              changed = true;
            }
          }
        }
        if (this.displayedSearchResults) {
          for (const ch of this.displayedSearchResults) {
            if (Number(ch.id) === Number(channelId)) {
              ch.favorite = isFav;
              changed = true;
            }
          }
        }
        if (this.allSearchResultsList) {
          for (const ch of this.allSearchResultsList) {
            if (Number(ch.id) === Number(channelId)) {
              ch.favorite = isFav;
              changed = true;
            }
          }
        }

        if (this.filters?.view_type === ViewMode.Favorites) {
          if (!isFav) {
            this.channels = (this.channels || []).filter((c) => Number(c.id) !== Number(channelId));
            this.regularChannels = (this.regularChannels || []).filter((c) => Number(c.id) !== Number(channelId));
            this.updatePinnedItems();
            changed = true;
          } else if (event.channel && this.matchesCurrentTabFilters(event.channel)) {
            if (!this.channels?.some((c) => Number(c.id) === Number(channelId))) {
              this.channels = [event.channel, ...(this.channels || [])];
              this.updatePinnedItems();
              this.updateRegularChannels(false);
              changed = true;
            }
          }
        }

        if (event.channel?.group_id != null && event.channel.media_type === MediaType.livestream) {
          const delta = isFav ? 1 : -1;
          const bumpFav = (cat?: CategoryOption) => {
            if (cat) {
              cat.favoriteCount = Math.max(0, (cat.favoriteCount ?? 0) + delta);
            }
          };
          bumpFav(this.liveCategoryByIdMap.get(event.channel.group_id));
          bumpFav(this.availableCategories.find((c) => c.id === event.channel!.group_id));
          if (this.liveFolderSort === 'favorites') {
            this.updateDisplayedLiveCategories();
          }
          changed = true;
        }

        if (changed) {
          this.cdr.markForCheck();
        }
      }),
    );

    this.subscriptions.push(
      this.discoveryState.hiddenItemsRemoved$.subscribe(({ channelIds, groupIds }) => {
        if (channelIds.size === 0 && groupIds.size === 0) return;
        if (groupIds.size > 0) {
          this.removeHiddenGroupsFromSidebars(groupIds);
        }
        const keep = (ch: Channel): boolean => {
          if (!ch) return false;
          if (ch.media_type === MediaType.group) {
            return !(ch.id != null && groupIds.has(ch.id));
          }
          if (ch.id != null && channelIds.has(ch.id)) return false;
          if (ch.group_id != null && groupIds.has(ch.group_id)) return false;
          return true;
        };

        this.channels = (this.channels || []).filter(keep);
        this.regularChannels = (this.regularChannels || []).filter(keep);
        this.renderedRegularChannels = (this.renderedRegularChannels || []).filter(keep);
        this.currentPinnedItems = (this.currentPinnedItems || []).filter(keep);

        if (this.rawSearchResults) {
          this.rawSearchResults = {
            channels: (this.rawSearchResults.channels || []).filter(keep),
            movies: (this.rawSearchResults.movies || []).filter(keep),
            tvShows: (this.rawSearchResults.tvShows || []).filter(keep),
            categories: (this.rawSearchResults.categories || []).filter(keep),
          };
        }
        this.allSearchResultsList = (this.allSearchResultsList || []).filter(keep);
        this.displayedSearchResults = (this.displayedSearchResults || []).filter(keep);
        if (this.isSearching) {
          this.saveCurrentTabSearchState();
        }
        this.cdr.markForCheck();
      }),
    );
  }

  private matchesCurrentTabFilters(channel: Channel): boolean {
    if (!channel || channel.media_type == null) return false;
    const tab = this.memory.activeNavTab.value;
    if (tab === NavTab.LiveTV && channel.media_type === MediaType.livestream) return true;
    if (tab === NavTab.Movies && channel.media_type === MediaType.movie) return true;
    if (tab === NavTab.TVShows && channel.media_type === MediaType.serie) return true;
    return false;
  }

  private resetSearchResultsState(clearInput: boolean): void {
    this.searchRequestId++;
    this.lastLoadedQuery = "";
    invoke("cancel_search", { scope: "home" }).catch(() => {});
    if (clearInput && this.search?.nativeElement) {
      this.search.nativeElement.value = "";
    }
    if (this.filters) {
      this.filters.query = "";
    }
    this.rawSearchResults = { channels: [], movies: [], tvShows: [], categories: [] };
    this.allSearchResultsList = [];
    this.displayedSearchResults = [];
    this.searchError = '';
    this.searchKeyword = "";
    this.searchPagination = this.createInitialSearchPagination();
    if (clearInput) {
      this.searchInputDraft = "";
      this.activeRecentSearchIndex = -1;
    }
    this.liveSearchPage = 1;
    this.liveSearchReachedMax = false;
    this.activeScorerQuery = "";
    this.loading = false;
    this.searchStateService.clearSearchState(this.memory.activeNavTab.value);
    this.memory.searchScrollPositions.delete(this.memory.activeNavTab.value);
  }

  clearSearch() {
    this.resetSearchResultsState(true);
  }

  retrySearch(): void {
    const query = (this.searchKeyword || this.filters?.query || '').trim();
    if (this.loading || query.length < 2 || !this.filters) return;
    this.lastLoadedQuery = '';
    this.filters.query = query;
    void this.performUniversalSearch(query);
  }

  async loadMore() {
    if (this.isSearching) return;
    this.load(true);
  }

  private getSearchDedupeKey(c: Channel): string {
    const clean = cleanMediaTitle(c.name || '').toLowerCase();
    // For live TV channels, keep duplicate channel names from different sources distinguishable
    if (c.media_type === MediaType.livestream) {
      return `${c.media_type}_${c.source_id ?? 0}_${c.id ?? clean}`;
    }
    // For categories, keep distinct category rows across sources/media scopes distinguishable
    if (c.media_type === MediaType.group) {
      return `${c.media_type}_${c.source_id ?? 0}_${c.id ?? clean}`;
    }
    const year = extractYear(c.name);
    return year ? `${c.media_type}_${clean}_${year}` : `${c.media_type}_${clean}`;
  }

  private getSearchQualityRank(name?: string): number {
    if (!name) return 0;
    const upper = name.toUpperCase();
    if (/\b(2160P|4K|UHD)\b/.test(upper)) return 4;
    if (/\b(1080P|FHD|FULL\s*HD|BLURAY|BLU-RAY|REMUX)\b/.test(upper)) return 3;
    if (/\b(720P|HD)\b/.test(upper)) return 2;
    if (/\b(CAM|HDCAM|TS|HDTS|TELESYNC|TC|SCR|SCREENER)\b/.test(upper)) return -2;
    return 1;
  }

  private dedupeSearchResults(channels: Channel[], seenKeys?: Set<string>): Channel[] {
    if (seenKeys) {
      const result: Channel[] = [];
      for (const c of channels) {
        if (!c) continue;
        const key = this.getSearchDedupeKey(c);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        result.push(c);
      }
      return result;
    }

    const result: Channel[] = [];
    const indexByKey = new Map<string, number>();
    for (const c of channels) {
      if (!c) continue;
      const key = this.getSearchDedupeKey(c);
      const existingIdx = indexByKey.get(key);
      if (existingIdx !== undefined) {
        if (
          (c.media_type === MediaType.movie || c.media_type === MediaType.serie) &&
          this.getSearchQualityRank(c.name) > this.getSearchQualityRank(result[existingIdx].name)
        ) {
          result[existingIdx] = c;
        }
        continue;
      }
      indexByKey.set(key, result.length);
      result.push(c);
    }
    return result;
  }

  private cacheSearchCategories(categories: Channel[]): void {
    for (const cat of categories) {
      if (cat && cat.id != null && cat.name && !this.liveCategoryByIdMap.has(cat.id)) {
        const clean = cleanMediaTitle(cat.name);
        this.liveCategoryByIdMap.set(cat.id, {
          id: cat.id,
          name: cat.name,
          cleanName: clean,
          cleanNameLower: clean.toLowerCase(),
          sourceId: cat.source_id ?? 0,
          sourceName: cat.source_id ? this.memory.Sources.get(cat.source_id)?.name : undefined,
        });
      }
    }
  }

  private updateCombinedSearchResults(): void {
    this.allSearchResultsList = [
      ...this.rawSearchResults.movies,
      ...this.rawSearchResults.tvShows,
      ...this.rawSearchResults.channels,
      ...this.rawSearchResults.categories,
    ];
    this.applySearchSortAndFilter();
    this.channelsVisible = true;
    this.cdr.markForCheck();
  }

  async performUniversalSearch(rawQuery: string): Promise<void> {
    const currentTab = this.memory.activeNavTab.value;
    const searchId = ++this.searchRequestId;
    this.loading = true;
    this.searchError = '';
    try {
      const query = rawQuery.trim();
      const handleSearchFailure = (error: unknown): void => {
        if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
        console.error('Search failed:', error);
        this.searchError = 'Some search results could not be loaded. Please try again.';
      };
      this.searchKeyword = query;
      this.searchPagination = this.createInitialSearchPagination();
      if (!query || query.length < 2) {
        invoke("cancel_search", { scope: "home" }).catch(() => {});
        this.rawSearchResults = { channels: [], movies: [], tvShows: [], categories: [] };
        this.allSearchResultsList = [];
        this.displayedSearchResults = [];
        this.activeScorerQuery = "";
        this.searchStateService.clearSearchState(currentTab);
        return;
      }

      await Promise.all([
        invoke("cancel_search", { scope: "home" }).catch(() => {}),
        this.versionMatching.ensureHiddenBaselineLoaded(),
      ]);
      if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
      this.activeScorerQuery = "";

      const sourceIds = this.filters?.source_ids?.length
        ? this.filters.source_ids
        : Array.from(this.memory.Sources.keys());

      if (sourceIds.length === 0) {
        this.rawSearchResults = { channels: [], movies: [], tvShows: [], categories: [] };
        this.allSearchResultsList = [];
        this.displayedSearchResults = [];
        this.searchStateService.clearSearchState(currentTab);
        return;
      }

      if (currentTab === NavTab.Home) {
        this.preloadLiveCategories();
        // Balanced candidate retrieval: query Movies, Series, Live TV, and Categories in parallel
        // so no media type starves the others in global search
        const movieFilters: Filters = {
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [MediaType.movie],
          query: query,
          use_keywords: true,
          page: 1,
          sort: SortType.provider,
        };
        const seriesFilters: Filters = {
          ...movieFilters,
          media_types: [MediaType.serie],
        };
        const categoryFilters: Filters = {
          ...movieFilters,
          view_type: ViewMode.Categories,
          media_types: [MediaType.movie, MediaType.serie],
        };

        const fetchMovies = (invoke("search", { filters: movieFilters, scope: "home" }) as Promise<Channel[]>).catch((error) => {
          handleSearchFailure(error);
          return [] as Channel[];
        });
        const fetchSeries = (invoke("search", { filters: seriesFilters, scope: "home" }) as Promise<Channel[]>).catch((error) => {
          handleSearchFailure(error);
          return [] as Channel[];
        });
        const fetchCategories = (invoke("search", { filters: categoryFilters, scope: "home" }) as Promise<Channel[]>).catch((error) => {
          handleSearchFailure(error);
          return [] as Channel[];
        });

        // Home search intentionally excludes Live TV channels & Live TV categories (dedicated search lives in Live TV tab)
        this.rawSearchResults.channels = [];
        this.searchPagination.channels = { page: 1, reachedMax: true };

        // Progressive streaming: update results as each content type resolves
        fetchMovies.then((movies) => {
          if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
          const rawMovies = movies || [];
          this.searchPagination.movies = { page: 1, reachedMax: rawMovies.length < this.PAGE_SIZE };
          const clean = rawMovies.filter(
            (m) => !isEpisodicOrTvContent(m) && !this.versionMatching.isHiddenTitleOrGroup(m)
          );
          this.rawSearchResults.movies = this.dedupeSearchResults(clean);
          this.updateCombinedSearchResults();
        });

        fetchSeries.then((series) => {
          if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
          const rawSeries = series || [];
          this.searchPagination.tvShows = { page: 1, reachedMax: rawSeries.length < this.PAGE_SIZE };
          const visibleSeries = rawSeries.filter(
            (s) => !this.versionMatching.isHiddenTitleOrGroup(s)
          );
          this.rawSearchResults.tvShows = this.dedupeSearchResults(visibleSeries);
          this.updateCombinedSearchResults();
        });

        fetchCategories.then((categories) => {
          if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
          const rawCategories = categories || [];
          this.searchPagination.categories = { page: 1, reachedMax: rawCategories.length < this.PAGE_SIZE };
          const visibleCategories = rawCategories.filter(
            (cat) => !this.versionMatching.isHiddenTitleOrGroup(cat)
          );
          this.rawSearchResults.categories = this.dedupeSearchResults(visibleCategories);
          this.cacheSearchCategories(this.rawSearchResults.categories);
          this.updateCombinedSearchResults();
        });

        await Promise.allSettled([fetchMovies, fetchSeries, fetchCategories]);
        if (searchId === this.searchRequestId && currentTab === this.memory.activeNavTab.value) {
          this.channelsVisible = true;
          this.saveCurrentTabSearchState();
          if (this.allSearchResultsList.length > 0) {
            this.saveRecentSearch(query, 'vod');
          }
        }
      } else {
        // Scoped search for specific tab (Movies, TV Shows, or Live TV)
        let mediaTypes: MediaType[];
        let effectiveSourceIds = sourceIds;
        let effectiveGroupId: number | undefined;
        if (currentTab === NavTab.Movies) {
          mediaTypes = [MediaType.movie];
          effectiveGroupId = this.selectedCategoryId ?? this.filters?.group_id;
        } else if (currentTab === NavTab.TVShows) {
          mediaTypes = [MediaType.serie];
          effectiveGroupId = this.selectedCategoryId ?? this.filters?.group_id;
        } else {
          mediaTypes = [MediaType.livestream];
          effectiveSourceIds = this.liveSearchSourceId === 'all'
            ? Array.from(this.memory.Sources.keys())
            : [this.liveSearchSourceId];
          this.liveSearchPage = 1;
          this.liveSearchReachedMax = false;
        }

        const p1: Filters = {
          source_ids: effectiveSourceIds,
          view_type: ViewMode.All,
          media_types: mediaTypes,
          query: query,
          use_keywords: true,
          page: 1,
          sort: SortType.provider,
          ...(effectiveGroupId != null ? { group_id: effectiveGroupId } : {}),
        };
        const p2: Filters = { ...p1, page: 2 };

        const [r1, r2] = await Promise.all([
          (invoke("search", { filters: p1, scope: "home" }).catch((error) => {
            handleSearchFailure(error);
            return [];
          }) as Promise<Channel[]>),
          (invoke("search", { filters: p2, scope: "home" }).catch((error) => {
            handleSearchFailure(error);
            return [];
          }) as Promise<Channel[]>),
        ]);
        if (searchId !== this.searchRequestId || currentTab !== this.memory.activeNavTab.value) return;
        const rawPage1: Channel[] = r1 || [];
        const rawPage2: Channel[] = r2 || [];
        let channelResults: Channel[] = rawPage1.length < this.PAGE_SIZE ? rawPage1 : [...rawPage1, ...rawPage2];

        if (currentTab === NavTab.LiveTV) {
          if (rawPage1.length < this.PAGE_SIZE) {
            this.liveSearchReachedMax = true;
          } else {
            this.liveSearchPage = 2;
            this.liveSearchReachedMax = rawPage2.length < this.PAGE_SIZE;
          }
        } else {
          const targetPagination =
            currentTab === NavTab.Movies ? this.searchPagination.movies : this.searchPagination.tvShows;
          if (rawPage1.length < this.PAGE_SIZE) {
            targetPagination.page = 1;
            targetPagination.reachedMax = true;
          } else {
            targetPagination.page = 2;
            targetPagination.reachedMax = rawPage2.length < this.PAGE_SIZE;
          }
        }

        let deduped: Channel[];
        const visibleChannelResults = (channelResults || []).filter(
          (c) => !this.versionMatching.isHiddenTitleOrGroup(c)
        );
        if (currentTab === NavTab.LiveTV) {
          // Live TV: preserve duplicate channel names as separate results
          deduped = visibleChannelResults;
        } else {
          const cleanChannels = visibleChannelResults.filter((m) => {
            if (m.media_type === MediaType.movie && isEpisodicOrTvContent(m)) return false;
            return true;
          });
          deduped = this.dedupeSearchResults(cleanChannels);
        }

        this.rawSearchResults = {
          movies: deduped.filter((c) => c.media_type === MediaType.movie),
          tvShows: deduped.filter((c) => c.media_type === MediaType.serie),
          channels: deduped.filter((c) => c.media_type === MediaType.livestream),
          categories: [],
        };
        this.updateCombinedSearchResults();
        this.channelsVisible = true;
        this.saveCurrentTabSearchState();
        if (this.allSearchResultsList.length > 0) {
          this.saveRecentSearch(query, currentTab === NavTab.LiveTV ? 'live' : 'vod');
        }
      }
    } catch (error) {
      if (searchId === this.searchRequestId && currentTab === this.memory.activeNavTab.value) {
        console.error('Search failed:', error);
        this.searchError = 'Search could not be completed. Please try again.';
      }
    } finally {
      if (searchId === this.searchRequestId) {
        this.loading = false;
        this.cdr.markForCheck();
      }
    }
  }

  async loadMoreUniversalSearch(): Promise<void> {
    if (!this.isSearching || this.loading || !this.canLoadMoreUniversalSearch) return;
    const currentTab = this.memory.activeNavTab.value;
    if (currentTab === NavTab.LiveTV) return;

    const query = (this.searchKeyword || this.filters?.query || "").trim();
    if (!query || query.length < 2) return;

    const expectedSearchId = this.searchRequestId;
    const expectedSourceId = this.selectedSourceId;
    const expectedCategoryId = this.selectedCategoryId ?? this.filters?.group_id;
    const sourceIds = this.filters?.source_ids?.length
      ? [...this.filters.source_ids]
      : Array.from(this.memory.Sources.keys());
    if (sourceIds.length === 0) return;

    const isStale = (): boolean =>
      expectedSearchId !== this.searchRequestId ||
      currentTab !== this.memory.activeNavTab.value ||
      expectedSourceId !== this.selectedSourceId ||
      expectedCategoryId !== (this.selectedCategoryId ?? this.filters?.group_id);

    this.loading = true;
    this.searchError = '';
    this.cdr.markForCheck();
    try {
      const seenKeys = new Set<string>(
        this.allSearchResultsList.map((item) => this.getSearchDedupeKey(item))
      );
      const newlyAdded: Channel[] = [];

      if (currentTab === NavTab.Home) {
        type HomeBucketKey = keyof UniversalSearchPagination;
        const specs: Array<{
          key: HomeBucketKey;
          filters: Filters;
          filterFn: (item: Channel) => boolean;
          onRows?: (items: Channel[]) => void;
        }> = [];

        const includeMovies = this.searchTypeFilter === 'all' || this.searchTypeFilter === 'movies';
        const includeTv = this.searchTypeFilter === 'all' || this.searchTypeFilter === 'tv';
        const includeCategories = this.searchTypeFilter === 'all';

        if (includeMovies && !this.searchPagination.movies.reachedMax) {
          specs.push({
            key: 'movies',
            filters: {
              source_ids: sourceIds,
              view_type: ViewMode.All,
              media_types: [MediaType.movie],
              query,
              use_keywords: true,
              page: this.searchPagination.movies.page + 1,
              sort: SortType.provider,
            },
            filterFn: (m) => !isEpisodicOrTvContent(m) && !this.versionMatching.isHiddenTitleOrGroup(m),
          });
        }
        if (includeTv && !this.searchPagination.tvShows.reachedMax) {
          specs.push({
            key: 'tvShows',
            filters: {
              source_ids: sourceIds,
              view_type: ViewMode.All,
              media_types: [MediaType.serie],
              query,
              use_keywords: true,
              page: this.searchPagination.tvShows.page + 1,
              sort: SortType.provider,
            },
            filterFn: (s) => !this.versionMatching.isHiddenTitleOrGroup(s),
          });
        }
        if (includeCategories && !this.searchPagination.categories.reachedMax) {
          specs.push({
            key: 'categories',
            filters: {
              source_ids: sourceIds,
              view_type: ViewMode.Categories,
              media_types: [MediaType.movie, MediaType.serie],
              query,
              use_keywords: true,
              page: this.searchPagination.categories.page + 1,
              sort: SortType.provider,
            },
            filterFn: (cat) => !this.versionMatching.isHiddenTitleOrGroup(cat),
            onRows: (cats) => this.cacheSearchCategories(cats),
          });
        }

        if (specs.length === 0) return;

        let hadBucketError = false;
        const responses = await Promise.all(
          specs.map((spec) =>
            (invoke("search", { filters: spec.filters, scope: "home" }) as Promise<Channel[]>).catch(
              (error) => {
                console.error("Failed to load more search results:", error);
                hadBucketError = true;
                return null;
              }
            )
          )
        );
        if (isStale()) return;

        specs.forEach((spec, idx) => {
          const raw = responses[idx];
          if (raw === null) return;
          this.searchPagination[spec.key] = {
            page: spec.filters.page,
            reachedMax: raw.length < this.PAGE_SIZE,
          };
          const visible = raw.filter(spec.filterFn);
          const deduped = this.dedupeSearchResults(visible, seenKeys);
          if (deduped.length > 0) {
            this.rawSearchResults[spec.key] = [...this.rawSearchResults[spec.key], ...deduped];
            spec.onRows?.(deduped);
            newlyAdded.push(...deduped);
          }
        });
        if (hadBucketError) {
          this.searchError = 'Could not load more results. Please try again.';
        }
      } else {
        const isMovies = currentTab === NavTab.Movies;
        const targetState = isMovies ? this.searchPagination.movies : this.searchPagination.tvShows;
        if (targetState.reachedMax) return;

        const nextPage = targetState.page + 1;
        const filters: Filters = {
          source_ids: sourceIds,
          view_type: ViewMode.All,
          media_types: [isMovies ? MediaType.movie : MediaType.serie],
          query,
          use_keywords: true,
          page: nextPage,
          sort: SortType.provider,
          ...(expectedCategoryId != null ? { group_id: expectedCategoryId } : {}),
        };

        const raw = (await invoke("search", { filters, scope: "home" })) as Channel[];
        if (isStale()) return;

        const rawRows = raw || [];
        targetState.page = nextPage;
        targetState.reachedMax = rawRows.length < this.PAGE_SIZE;

        const clean = rawRows.filter((item) => {
          if (this.versionMatching.isHiddenTitleOrGroup(item)) return false;
          if (item.media_type === MediaType.movie && isEpisodicOrTvContent(item)) return false;
          return true;
        });
        const deduped = this.dedupeSearchResults(clean, seenKeys);
        if (deduped.length > 0) {
          if (isMovies) {
            this.rawSearchResults.movies = [...this.rawSearchResults.movies, ...deduped];
          } else {
            this.rawSearchResults.tvShows = [...this.rawSearchResults.tvShows, ...deduped];
          }
          newlyAdded.push(...deduped);
        }
      }

      if (newlyAdded.length > 0) {
        this.allSearchResultsList = [...this.allSearchResultsList, ...newlyAdded];
        // A later page can contain a stronger relevance match or an earlier
        // alphabetical item, so re-apply the selected ordering to every result.
        this.applySearchSortAndFilter();
      }
      this.saveCurrentTabSearchState();
    } catch (e) {
      console.error("Failed to load more search results:", e);
      if (!isStale()) {
        this.searchError = 'Could not load more results. Please try again.';
      }
    } finally {
      if (!isStale()) {
        this.loading = false;
        this.cdr.markForCheck();
      }
    }
  }

  async load(more = false) {
    const requestId = ++this.catalogLoadRequestId;
    this.loading = true;
    if (this.isSearching) {
      await this.performUniversalSearch(this.filters!.query!);
      if (requestId === this.catalogLoadRequestId) this.loading = false;
      return;
    }

    if (this.isLiveTvTab && !this.liveSidebarSelection) {
      this.channels = [];
      this.reachedMax = true;
      if (requestId === this.catalogLoadRequestId) this.loading = false;
      this.updatePinnedItems();
      this.channelsVisible = true;
      this.cdr.markForCheck();
      return;
    }

    if (more) {
      this.filters!.page++;
    } else {
      this.filters!.page = 1;
    }

    const filters: Filters = {
      ...this.filters!,
      source_ids: [...this.filters!.source_ids],
      media_types: [...this.filters!.media_types],
    };
    const cacheKey =
      !more && (filters.view_type === ViewMode.All || filters.view_type === ViewMode.Favorites)
        ? JSON.stringify({
            ...filters,
            source_ids: [...filters.source_ids].sort((a, b) => a - b),
            media_types: [...filters.media_types].sort((a, b) => a - b),
          })
        : undefined;
    const cached = cacheKey ? this.memory.getCatalogPage(cacheKey) : undefined;
    if (cached) {
      this.channels =
        filters.view_type === ViewMode.Hidden
          ? cached.channels
          : cached.channels.filter((c) => !this.versionMatching.isHiddenTitleOrGroup(c));
      this.reachedMax = cached.reachedMax;
      this.channelsVisible = true;
      this.viewType = filters.view_type;
      this.loading = false;
      this.updatePinnedItems();
      this.updateRegularChannels(false);
      this.cdr.markForCheck();
      return;
    }

    try {
      const [channels] = await Promise.all([
        invoke("search", { filters }) as Promise<Channel[]>,
        filters.view_type !== ViewMode.Hidden
          ? this.versionMatching.ensureHiddenBaselineLoaded()
          : Promise.resolve(),
      ]);
      if (requestId !== this.catalogLoadRequestId) return;
      let sanitized = filters.media_types?.includes(MediaType.movie) && !filters.media_types?.includes(MediaType.serie)
        ? channels.filter((c) => !isEpisodicOrTvContent(c))
        : channels;
      if (filters.view_type !== ViewMode.Hidden) {
        sanitized = sanitized.filter((c) => !this.versionMatching.isHiddenTitleOrGroup(c));
      }
      if (!more) {
        this.channels = sanitized;
        this.channelsVisible = true;
        // prevent flicker of hiding opacity
        this.viewType = filters.view_type;
      } else {
        this.channels = this.channels.concat(sanitized);
      }
      this.reachedMax = channels.length < this.PAGE_SIZE;
      if (cacheKey) {
        this.memory.setCatalogPage(cacheKey, this.channels, this.reachedMax);
      }
    } catch (e) {
      if (requestId === this.catalogLoadRequestId) this.error.handleError(e);
    } finally {
      if (requestId === this.catalogLoadRequestId) {
        this.updatePinnedItems();
        this.updateRegularChannels(more);
        this.loading = false;
        this.cdr.markForCheck();
      }
    }
  }

  checkScrollTop() {
    const scrollPosition =
      window.pageYOffset || document.documentElement.scrollTop || document.body.scrollTop || 0;
    this.showScrollTop = scrollPosition > 300;
  }

  async checkScrollEnd() {
    if (this.isLiveTvTab) return;
    if (this.reachedMax === true || this.loading === true) return;
    const scrollHeight = document.documentElement.scrollHeight;
    const scrollTop = window.scrollY || document.documentElement.scrollTop;
    const clientHeight = window.innerHeight || document.documentElement.clientHeight;
    if (scrollTop + clientHeight >= scrollHeight * 0.75) {
      await this.loadMore();
    }
  }

  @HostListener("window:scroll", ["$event"])
  async scroll(event: any) {
    if (this.isLiveTvTab) return;
    this.checkScrollTop();
    const y = window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0;
    this.currentScrollPosition = y;
    await this.checkScrollEnd();
  }

  ngAfterViewInit(): void {
    if (this.search?.nativeElement && this.filters?.query) {
      this.search.nativeElement.value = this.filters.query;
    }
    const currentTab = this.memory.activeNavTab.value;
    const savedSearch = this.searchStateService.getSearchState(currentTab);
    if (this.isSearching && savedSearch && savedSearch.query && savedSearch.query.trim().length > 0) {
      const targetSearchScroll = this.memory.searchScrollPositions.get(currentTab) ?? savedSearch.scrollPosition;
      if (targetSearchScroll && targetSearchScroll > 0) {
        this.restoreScrollPosition(targetSearchScroll);
      }
    }
    this.addEvents().then((_) => _);
    this.loadRecentSearches();
    if (this.search?.nativeElement) {
      this.subscriptions.push(
        fromEvent<Event>(this.search.nativeElement, "input")
          .pipe(
            map((event: Event) => (event.target as HTMLInputElement).value || ""),
            map((term: string) => term.trim()),
            distinctUntilChanged(),
            debounceTime(160),
          )
          .subscribe(async (term: string) => {
            const currentInput = (this.search?.nativeElement?.value || "").trim();
            if (currentInput !== term) {
              return;
            }
            if (!term) {
              this.clearSearch();
              await this.load();
              return;
            }
            if (term.length < 2) {
              this.resetSearchResultsState(false);
              this.cdr.markForCheck();
              return;
            }
            if (term === this.lastLoadedQuery) {
              return;
            }
            this.focus = 0;
            this.focusArea = FocusArea.Tiles;
            this.lastLoadedQuery = term;
            this.filters!.query = term;
            await this.load();
          }),
      );
    }

    this.shortcuts.push(
      {
        key: ["ctrl + f", "ctrl + k", "cmd + f", "cmd + k", "ctrl + space"],
        label: "Search",
        description: "Go to search",
        preventDefault: true,
        allowIn: [AllowIn.Input],
        command: (_) => this.focusSearch(),
      },
      {
        key: ["ctrl + a", "cmd + a"],
        label: "Switching modes",
        description: "Selects the all channels view",
        preventDefault: true,
        command: async (_) => await this.switchMode(this.viewModeEnum.All),
      },
      {
        key: ["ctrl + s", "cmd + s"],
        label: "Switching modes",
        description: "Selects the categories view",
        command: async (_) => await this.switchMode(this.viewModeEnum.Categories),
      },
      {
        key: ["ctrl + d", "cmd + d"],
        label: "Switching modes",
        description: "Selects the history view",
        command: async (_) => await this.switchMode(this.viewModeEnum.History),
      },
      {
        key: ["ctrl + r", "cmd + r"],
        label: "Switching modes",
        description: "Selects the favorites view",
        command: async (_) => await this.switchMode(this.viewModeEnum.Favorites),
      },
      {
        key: "ctrl + q",
        label: "Media Type Filters",
        description: "Enable/Disable livestreams",
        preventDefault: true,
        allowIn: [AllowIn.Input],
        command: async (_) => {
          if (this.isHomeDiscoveryMode) return;
          this.chkLiveStream = !this.chkLiveStream;
          this.updateMediaTypes(MediaType.livestream);
        },
      },
      {
        key: "ctrl + w",
        label: "Media Type Filters",
        description: "Enable/Disable movies",
        preventDefault: true,
        allowIn: [AllowIn.Input],
        command: async (_) => {
          if (this.isHomeDiscoveryMode) return;
          this.chkMovie = !this.chkMovie;
          this.updateMediaTypes(MediaType.movie);
        },
      },
      {
        key: "ctrl + e",
        label: "Media Type Filters",
        description: "Enable/Disable series",
        preventDefault: true,
        allowIn: [AllowIn.Input],
        command: async (_) => {
          if (this.isHomeDiscoveryMode) return;
          this.chkSerie = !this.chkSerie;
          this.updateMediaTypes(MediaType.serie);
        },
      },
      {
        key: "left",
        label: "Navigation",
        description: "Go left",
        allowIn: [AllowIn.Input],
        command: async (_) => await this.nav("ArrowLeft"),
      },
      {
        key: "right",
        label: "Navigation",
        description: "Go right",
        allowIn: [AllowIn.Input],
        command: async (_) => await this.nav("ArrowRight"),
      },
      {
        key: "up",
        label: "Navigation",
        description: "Go up",
        allowIn: [AllowIn.Input],
        preventDefault: true,
        command: async (_) => await this.nav("ArrowUp"),
      },
      {
        key: "down",
        label: "Navigation",
        description: "Go down",
        allowIn: [AllowIn.Input],
        preventDefault: true,
        command: async (_) => await this.nav("ArrowDown"),
      },
    );
  }

  handleNavTabClick(tab: NavTab) {
    if (!this.filters) {
      this.pendingTabClick = tab;
      return;
    }
    this.isFilterMenuOpen = false;
    this.searchRequestId++;
    this.nodeStack.clear();
    this.memory.categoryScrollPositions.delete(tab);
    this.memory.allScrollPositions.delete(tab);
    this.memory.searchScrollPositions.delete(tab);
    this.clearSearch();
    this.isSearchExpanded = false;
    if (this.search?.nativeElement) {
      this.search.nativeElement.blur();
    }
    this.filters.series_id = undefined;
    this.filters.season = undefined;

    const isCatalog = tab === NavTab.LiveTV || tab === NavTab.Movies || tab === NavTab.TVShows;
    if (isCatalog) {
      const savedState = this.tabFilterStates.get(tab);
      if (savedState) {
        this.selectedSourceId = savedState.sourceId;
        this.selectedCategoryId = tab === NavTab.LiveTV ? undefined : savedState.categoryId;
        this.selectedSort = savedState.sort;
      } else {
        this.selectedSourceId = 'all';
        this.selectedCategoryId = undefined;
        this.selectedSort = 'default';
      }
    } else {
      this.selectedSourceId = 'all';
      this.selectedCategoryId = undefined;
      this.selectedSort = 'default';
    }

    if (this.selectedSourceId === 'all') {
      this.filters.source_ids = Array.from(this.memory.Sources.keys());
    } else {
      this.filters.source_ids = [this.selectedSourceId];
    }
    this.filters.group_id = this.selectedCategoryId;
    if (this.selectedSort === 'title-asc') {
      this.filters.sort = SortType.alphabeticalAscending;
    } else if (this.selectedSort === 'title-desc') {
      this.filters.sort = SortType.alphabeticalDescending;
    } else {
      this.filters.sort = SortType.provider;
    }

    switch (tab) {
      case NavTab.LiveTV:
        this.chkLiveStream = true;
        this.chkMovie = false;
        this.chkSerie = false;
        this.filters.media_types = [MediaType.livestream];
        {
          const defLive = this.resolveDefaultLiveView();
          this.liveSidebarSelection = { type: defLive.type };
          this.filters.view_type = defLive.viewType;
        }
        this.filters.group_id = undefined;
        this.selectedCategoryId = undefined;
        if (this.liveTvContent?.nativeElement) {
          this.liveTvContent.nativeElement.scrollTop = 0;
        }
        void this.tryAutoStartLastLiveChannel();
        break;
      case NavTab.Movies:
        this.chkLiveStream = false;
        this.chkMovie = true;
        this.chkSerie = false;
        this.filters.media_types = [MediaType.movie];
        this.filters.view_type = ViewMode.All;
        break;
      case NavTab.TVShows:
        this.chkLiveStream = false;
        this.chkMovie = false;
        this.chkSerie = true;
        this.filters.media_types = [MediaType.serie];
        this.filters.view_type = ViewMode.All;
        break;
      case NavTab.Home:
      default:
        this.chkLiveStream = false;
        this.chkMovie = true;
        this.chkSerie = this.anyXtream();
        this.filters.media_types = [MediaType.movie, MediaType.serie];
        this.filters.view_type = ViewMode.All;
        break;
    }
    EpgQueueManager.clearQueue();
    if (tab === NavTab.LiveTV) {
      this.load();
      setTimeout(() => {
        if (this.memory.activeNavTab.value === NavTab.LiveTV) {
          this.loadAvailableCategories();
        }
      }, 150);
    } else {
      if (isCatalog) {
        this.loadAvailableCategories();
      }
      if (tab !== NavTab.Home) {
        this.load();
      }
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  syncActiveNavTab() {
    if (this.chkLiveStream && !this.chkMovie && !this.chkSerie) {
      this.memory.activeNavTab.next(NavTab.LiveTV);
    } else if (!this.chkLiveStream && this.chkMovie && !this.chkSerie) {
      this.memory.activeNavTab.next(NavTab.Movies);
    } else if (!this.chkLiveStream && !this.chkMovie && this.chkSerie) {
      this.memory.activeNavTab.next(NavTab.TVShows);
    } else {
      this.memory.activeNavTab.next(NavTab.Home);
    }
  }

  updateMediaTypes(mediaType: MediaType) {
    if (this.isHomeDiscoveryMode) return;
    let index = this.filters!.media_types.indexOf(mediaType);
    if (index == -1) this.filters!.media_types.push(mediaType);
    else this.filters!.media_types.splice(index, 1);
    this.syncActiveNavTab();
    this.load();
  }

  filtersVisible() {
    return !this.filters?.series_id;
  }

  async switchMode(viewMode: ViewMode) {
    if (this.isHomeDiscoveryMode) return;
    if (viewMode == this.filters?.view_type && !this.filters?.group_id && !this.filters?.series_id) return;
    const wasInFolder = !!this.filters?.group_id;
    const currentTab = this.memory.activeNavTab.value;
    this.filters!.series_id = undefined;
    this.filters!.group_id = undefined;
    this.selectedCategoryId = undefined;
    this.saveTabFilterState();
    this.filters!.view_type = viewMode;
    this.filters!.season = undefined;
    this.clearSearch();
    this.nodeStack.clear();
    await this.load();
    if (viewMode === ViewMode.Categories && wasInFolder) {
      const savedCatScroll = this.memory.categoryScrollPositions.get(currentTab);
      if (savedCatScroll && savedCatScroll > 0) {
        await this.restoreScrollPosition(savedCatScroll);
      }
    }
  }

  mainSearchFocused(): boolean {
    return document.activeElement?.id == "search";
  }

  searchFocused(): boolean {
    return this.mainSearchFocused() || document.activeElement?.id == "liveSearchInput";
  }

  focusSearch() {
    this.isSearchExpanded = true;
    if (this.mainSearchFocused()) {
      this.selectFirstChannel();
      return;
    } else {
      this.focus = 0;
      this.focusArea = FocusArea.Tiles;
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
    setTimeout(() => {
      this.search?.nativeElement?.focus({
        preventScroll: true,
      });
    }, 50);
  }

  async goBackHotkey() {
    if (this.embeddedPlayer.isPlayingEmbedded) {
      await this.embeddedPlayer.stopPlayer();
      return;
    }
    if (this.isFilterMenuOpen) {
      this.isFilterMenuOpen = false;
      return;
    }
    if (this.memory.ModalRef) {
      if (
        this.memory.ModalRef.componentInstance.name != "RestreamModalComponent" ||
        !this.memory.ModalRef.componentInstance.started
      )
        this.memory.ModalRef.close("close");
      return;
    } else if (this.memory.currentContextMenu?.menuOpen) {
      this.closeContextMenu();
    } else if (this.searchFocused()) {
      this.selectFirstChannel();
    } else if (this.filters?.query) {
      if (this.filters?.query) {
        this.clearSearch();
        await this.load();
      }
      this.selectFirstChannelDelayed(100);
    } else if (this.nodeStack.hasNodes()) {
      await this.goBack();
      this.focusArea = FocusArea.Tiles;
      this.focus = 0;
      this.selectFirstChannel(true);
    } else {
      this.selectFirstChannel();
    }
  }

  selectFirstChannelDelayed(milliseconds: number) {
    setTimeout(() => this.selectFirstChannel(), milliseconds);
  }

  async goBack() {
    let targetScrollPosition: number | undefined;
    const currentTab = this.memory.activeNavTab.value;
    if (this.nodeStack.hasNodes()) {
      var node = this.nodeStack.pop();
      if (node.type == NodeType.Category) {
        this.memory.folderScrollPositions.delete(`${currentTab}_${node.id}`);
        this.filters!.group_id = undefined;
        this.selectedCategoryId = undefined;
        this.saveTabFilterState();
        targetScrollPosition = node.scrollPosition ?? this.memory.categoryScrollPositions.get(currentTab);
      } else if (node.type == NodeType.Series) {
        this.filters!.series_id = undefined;
        this.filters!.source_ids = Array.from(this.memory.Sources.keys());
        targetScrollPosition = node.scrollPosition;
      } else if (node.type == NodeType.Season) {
        this.filters!.season = undefined;
        targetScrollPosition = node.scrollPosition;
      }
      if (node.fromMediaTypes && node.fromMediaTypes.length > 0) {
        this.filters!.media_types = [...node.fromMediaTypes];
      }
      if (node.query) {
        this.search.nativeElement.value = node.query;
        this.filters!.query = node.query;
      }
      if (node.fromViewType && this.filters!.view_type !== node.fromViewType) {
        this.filters!.view_type = node.fromViewType;
      }
    } else {
      this.filters!.group_id = undefined;
      this.selectedCategoryId = undefined;
      this.saveTabFilterState();
      this.filters!.series_id = undefined;
      this.filters!.season = undefined;
      this.filters!.view_type = ViewMode.Categories;
      targetScrollPosition = this.memory.categoryScrollPositions.get(currentTab);
    }
    await this.load();
    if (targetScrollPosition !== undefined && targetScrollPosition > 0) {
      await this.restoreScrollPosition(targetScrollPosition);
    }
  }

  private async restoreScrollPosition(targetY: number): Promise<void> {
    if (!targetY || targetY <= 0) return;
    this.cdr.detectChanges();
    let safetyCount = 0;
    while (
      !this.reachedMax &&
      targetY > (document.documentElement.scrollHeight - window.innerHeight) &&
      this.channels.length > 0 &&
      safetyCount < 10
    ) {
      safetyCount++;
      await this.load(true);
      this.cdr.detectChanges();
    }

    const tryScroll = () => {
      window.scrollTo({ top: targetY, behavior: "instant" });
      if (document.documentElement) document.documentElement.scrollTop = targetY;
      if (document.body) document.body.scrollTop = targetY;
      const currentY = window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0;
      this.currentScrollPosition = currentY;
    };

    requestAnimationFrame(() => {
      tryScroll();
      requestAnimationFrame(() => {
        tryScroll();
        setTimeout(() => {
          const currentY = window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0;
          if (Math.abs(currentY - targetY) > 5) {
            tryScroll();
          }
        }, 60);
        setTimeout(() => {
          const currentY = window.scrollY || document.documentElement.scrollTop || window.pageYOffset || 0;
          if (Math.abs(currentY - targetY) > 5) {
            tryScroll();
          }
        }, 150);
      });
    });
  }

  get showRecentSearchesDropdown(): boolean {
    return (
      this.isSearchExpanded &&
      this.isSearchFocused &&
      !this.searchInputDraft &&
      this.recentSearches.length > 0
    );
  }

  get showMinCharsHint(): boolean {
    return this.isSearchExpanded && this.searchInputDraft.length === 1;
  }

  private loadRecentSearchesForScope(scope: 'vod' | 'live'): string[] {
    try {
      const raw = localStorage.getItem(this.getRecentSearchKey(scope));
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is string => typeof item === "string" && item.trim().length >= 2)
        .slice(0, this.MAX_RECENT_SEARCHES);
    } catch {
      return [];
    }
  }

  private loadRecentSearches(): void {
    this.recentSearchesByScope = {
      vod: this.loadRecentSearchesForScope('vod'),
      live: this.loadRecentSearchesForScope('live'),
    };
  }

  private saveRecentSearch(query: string, scope: 'vod' | 'live' = this.recentSearchScope): void {
    const clean = query.trim();
    if (clean.length < 2) return;
    const lower = clean.toLowerCase();
    const updated = [
      clean,
      ...this.recentSearchesByScope[scope].filter((item) => item.toLowerCase() !== lower),
    ].slice(0, this.MAX_RECENT_SEARCHES);
    this.recentSearchesByScope[scope] = updated;
    try {
      localStorage.setItem(this.getRecentSearchKey(scope), JSON.stringify(updated));
    } catch {
      // ignore storage errors
    }
  }

  removeRecentSearch(query: string, event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    const scope = this.recentSearchScope;
    const lower = query.toLowerCase();
    const updated = this.recentSearchesByScope[scope].filter((item) => item.toLowerCase() !== lower);
    this.recentSearchesByScope[scope] = updated;
    if (this.activeRecentSearchIndex >= updated.length) {
      this.activeRecentSearchIndex = updated.length - 1;
    }
    try {
      localStorage.setItem(this.getRecentSearchKey(scope), JSON.stringify(updated));
    } catch {
      // ignore
    }
  }

  clearRecentSearches(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    const scope = this.recentSearchScope;
    this.recentSearchesByScope[scope] = [];
    this.activeRecentSearchIndex = -1;
    try {
      localStorage.removeItem(this.getRecentSearchKey(scope));
    } catch {
      // ignore
    }
  }

  applyRecentSearch(query: string, event?: Event): void {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const clean = query.trim();
    if (!clean || clean.length < 2) return;
    this.isSearchExpanded = true;
    this.isSearchFocused = false;
    this.activeRecentSearchIndex = -1;
    this.searchInputDraft = clean;
    if (this.search?.nativeElement) {
      this.search.nativeElement.value = clean;
      this.search.nativeElement.blur();
    }
    this.focus = 0;
    this.focusArea = FocusArea.Tiles;
    this.lastLoadedQuery = clean;
    if (this.filters) {
      this.filters.query = clean;
    }
    void this.load();
  }

  onSearchFocus(): void {
    this.isSearchFocused = true;
    this.activeRecentSearchIndex = -1;
    this.searchInputDraft = (this.search?.nativeElement?.value || "").trim();
  }

  onSearchInputSync(value: string): void {
    this.searchInputDraft = (value || "").trim();
    this.activeRecentSearchIndex = -1;
  }

  onSearchKeydown(event: KeyboardEvent) {
    if (this.showRecentSearchesDropdown) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        this.activeRecentSearchIndex =
          (this.activeRecentSearchIndex + 1) % this.recentSearches.length;
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        this.activeRecentSearchIndex =
          this.activeRecentSearchIndex <= 0 ? -1 : this.activeRecentSearchIndex - 1;
        return;
      }
      if (event.key === "Enter" && this.activeRecentSearchIndex >= 0) {
        event.preventDefault();
        event.stopPropagation();
        this.applyRecentSearch(this.recentSearches[this.activeRecentSearchIndex]);
        return;
      }
    }

    if (
      event.key === "ArrowDown" &&
      this.isSearching &&
      this.displayedSearchResults.length > 0 &&
      !this.showRecentSearchesDropdown
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.search?.nativeElement?.blur();
      this.focus = 0;
      this.focusArea = FocusArea.Tiles;
      const firstTile = document.querySelector<HTMLElement>(
        ".search-results-container app-channel-tile .channel-tile, .search-results-container app-channel-tile",
      );
      firstTile?.focus();
      firstTile?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }

    if (event.key === "Escape") {
      const hasSearchToClear = !!(
        this.filters?.query ||
        this.search?.nativeElement?.value ||
        this.isSearchExpanded
      );
      if (hasSearchToClear) {
        event.preventDefault();
        event.stopPropagation();
        this.clearSearch();
        this.search?.nativeElement?.blur();
        this.isSearchExpanded = false;
        this.isSearchFocused = false;
        this.load();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const currentVal = (this.search?.nativeElement?.value || "").trim();
      if (!currentVal) {
        this.clearSearch();
        this.load();
        return;
      }
      if (currentVal === this.filters?.query) {
        // Query has already been finalized/executed. Do not trigger duplicate search!
        return;
      }
      if (currentVal.length >= 2) {
        this.focus = 0;
        this.focusArea = FocusArea.Tiles;
        this.lastLoadedQuery = currentVal;
        this.filters!.query = currentVal;
        this.isSearchFocused = false;
        this.load();
      }
    }
  }

  toggleSearchExpand(event?: Event): void {
    if (event) event.stopPropagation();
    this.isSearchExpanded = !this.isSearchExpanded;
    if (this.isSearchExpanded) {
      setTimeout(() => {
        this.search?.nativeElement?.focus();
      }, 50);
    } else {
      this.clearSearch();
      this.search?.nativeElement?.blur();
      this.load();
    }
  }

  expandSearch(event?: Event): void {
    if (!this.isSearchExpanded) {
      this.isSearchExpanded = true;
      setTimeout(() => {
        this.search?.nativeElement?.focus();
      }, 50);
    }
  }

  collapseAndClearSearch(event?: Event): void {
    if (event) event.stopPropagation();
    this.clearSearch();
    this.search?.nativeElement?.blur();
    this.isSearchExpanded = false;
    this.load();
  }

  onSearchBlur(): void {
    this.isSearchFocused = false;
    this.activeRecentSearchIndex = -1;
    if (!this.filters?.query && !this.search?.nativeElement?.value) {
      this.isSearchExpanded = false;
    }
  }

  openSettings() {
    this.router.navigateByUrl("settings");
  }

  async nav(key: string) {
    if (this.isHomeDiscoveryMode || this.searchFocused()) return;
    let lowSize = this.currentWindowSize < 768;
    if (this.memory.currentContextMenu?.menuOpen || this.memory.ModalRef) {
      return;
    }
    let tmpFocus = 0;
    switch (key) {
      case "ArrowUp":
        tmpFocus -= 3;
        break;
      case "ArrowDown":
        tmpFocus += 3;
        break;
      case "ShiftTab":
      case "ArrowLeft":
        tmpFocus -= 1;
        break;
      case "Tab":
      case "ArrowRight":
        tmpFocus += 1;
        break;
    }
    let goOverSize = this.shortFiltersMode() ? 1 : 2;
    if (lowSize && tmpFocus % 3 == 0 && this.focusArea == FocusArea.Tiles) tmpFocus / 3;
    tmpFocus += this.focus;
    if (tmpFocus < 0) {
      this.focusSearch();
      return;
    } else if (
      this.focusArea == FocusArea.Tiles &&
      tmpFocus >= this.filters!.page * 36 &&
      !this.reachedMax
    )
      await this.loadMore();
    else {
      if (tmpFocus >= this.channels.length && this.focusArea == FocusArea.Tiles)
        tmpFocus = (this.channels.length == 0 ? 1 : this.channels.length) - 1;
      this.focus = tmpFocus;
      setTimeout(() => {
        document.getElementById(`${FocusAreaPrefix[this.focusArea]}${this.focus}`)?.focus();
      }, 0);
    }
  }

  shortFiltersMode() {
    return this.filters?.source_ids.findIndex((x) => this.memory.XtreamSourceIds.has(x)) == -1;
  }

  anyXtream() {
    return Array.from(this.memory.Sources.values()).findIndex((x) => x.source_type == SourceType.Xtream) != -1;
  }

  changeFocusArea(down: boolean) {
    let increment = down ? 1 : -1;
    this.focusArea += increment;
    if (this.focusArea == FocusArea.Filters && !this.filtersVisible()) this.focusArea += increment;
    if (this.focusArea < 0) this.focusArea = 0;
    this.applyFocusArea(down);
  }

  applyFocusArea(down: boolean) {
    this.focus = down
      ? 0
      : this.focusArea == FocusArea.Filters
        ? this.shortFiltersMode()
          ? 1
          : 2
        : 4;
    let id = FocusAreaPrefix[this.focusArea] + this.focus;
    document.getElementById(id)?.focus();
  }

  //Temporary solution because the ng-keyboard-shortcuts library doesn't seem to support ESC
  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (
      event.key == "Escape" ||
      event.key == "BrowserBack" ||
      (event.key == "Backspace" && !isInputFocused())
    ) {
      if (this.embeddedPlayer.isPlayingEmbedded) {
        this.embeddedPlayer.stopPlayer().catch(console.warn);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      this.goBackHotkey();
      event.preventDefault();
    }
    if (event.key == "Tab" && !this.memory.ModalRef && !this.isHomeDiscoveryMode && !isInputFocused()) {
      event.preventDefault();
      this.nav(event.shiftKey ? "ShiftTab" : "Tab");
    }
    if (event.key == "Enter" && this.focusArea == FocusArea.Filters && !this.isHomeDiscoveryMode)
      (document.activeElement as any).click();
  }

  selectFirstChannel(preventScroll: boolean = false) {
    this.focusArea = FocusArea.Tiles;
    this.focus = 0;
    (document.getElementById("first")?.firstChild as HTMLElement)?.focus({ preventScroll });
  }

  closeContextMenu() {
    if (this.memory.currentContextMenu?.menuOpen) {
      this.memory.currentContextMenu?.closeMenu();
    }
  }

  ngOnDestroy() {
    this.destroy$.next();
    this.destroy$.complete();
    this.liveScrollSub?.unsubscribe();
    this.liveSidebarScrollSub?.unsubscribe();
    clearTimeout(this.folderSearchTimeout);
    EpgQueueManager.clearQueue();
    EpgQueueManager.setPaused(false);
    this.saveOriginatingScrollPosition();
    if (this.embeddedPlayer.isPlayingEmbedded) {
      this.embeddedPlayer.stopPlayer().catch(console.warn);
    }
    this.unlistenSourceRefreshComplete?.();
    this.unlistenSourceDeleted?.();
    this.subscriptions.forEach((x) => x.unsubscribe());
  }

  async toggleKeywords() {
    this.filters!.use_keywords = !this.filters!.use_keywords;
    await this.load();
  }

  async bulkAction(action: BulkActionType) {
    if (this.filters?.series_id && !this.filters?.season) {
      return;
    }
    const actionName = BulkActionType[action].toLowerCase();
    try {
      await invoke("bulk_update", { filters: this.filters, action: action });
      if (action === BulkActionType.Hide || action === BulkActionType.Unhide) {
        this.memory.clearCatalogPageCache();
        this.versionMatching.clearVersionCache();
        await this.versionMatching.ensureHiddenBaselineLoaded(true);
        if (action === BulkActionType.Hide) {
          this.discoveryState.clearCache();
          this.searchStateService.clearAll();
        } else {
          this.discoveryState.markSnapshotStaleOnUnhide();
        }
      }
      await this.load();
      this.toast.success(`Successfully executed bulk update: ${actionName}`);
    } catch (e) {
      this.error.handleError(e);
    }
  }
}
