import { ChangeDetectorRef, NgZone } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { NavTab } from '../models/navTab';
import { SortType } from '../models/sortType';
import { Source } from '../models/source';
import { SourceType } from '../models/sourceType';
import { Stack } from '../models/stack';
import { ViewMode } from '../models/viewMode';
import { SearchStateService, TabSearchState } from '../services/search-state.service';
import { HomeComponent } from './home.component';

describe('HomeComponent (Search regression)', () => {
  let activeNavTab$: BehaviorSubject<NavTab>;
  let mockMemory: any;
  let searchStateService: SearchStateService;
  let invokeHandler: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  let createdComponents: HomeComponent[];

  const mockZone = {
    run: (fn: () => any) => fn(),
    runOutsideAngular: (fn: () => any) => fn(),
  } as unknown as NgZone;

  const mockCdr = {
    markForCheck: () => {},
    detectChanges: () => {},
  } as unknown as ChangeDetectorRef;

  function makeSource(id: number, name = `Source ${id}`): Source {
    return {
      id,
      name,
      enabled: true,
      source_type: SourceType.Xtream,
    };
  }

  function makeMoviePage(startId: number, count: number, namePrefix: string): Channel[] {
    return Array.from({ length: count }, (_, idx) => {
      const num = startId + idx;
      return {
        id: num,
        name: `${namePrefix} ${String(num).padStart(3, '0')}`,
        media_type: MediaType.movie,
        source_id: 1,
      };
    });
  }

  function createComponent(): HomeComponent {
    const component = new HomeComponent(
      { navigate: () => Promise.resolve(true) } as any,
      mockMemory,
      { success: () => {}, error: () => {}, info: () => {} } as any,
      { handleError: () => {} } as any,
      {} as any,
      {} as any,
      { getPinnedChannelsForTab: () => [], isPinned: () => false } as any,
      { isPlayingEmbedded: false, stopPlayer: () => Promise.resolve() } as any,
      searchStateService,
      {
        isHiddenTitleOrGroup: () => false,
        syncSiblingVersionsForHiddenTitles: () => Promise.resolve([]),
        ensureHiddenBaselineLoaded: () => Promise.resolve(),
        clearVersionCache: () => {},
      } as any,
      { resetToDefault: () => {}, setArtwork: () => {} } as any,
      { favoriteChanged$: new Subject() } as any,
      {
        removeHiddenItems: () => {},
        clearCache: () => {},
        markSnapshotStaleOnUnhide: () => {},
      } as any,
      mockCdr,
      mockZone,
    );
    createdComponents.push(component);
    return component;
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.setItem('epgCheckedOnStart', 'true');
    createdComponents = [];
    activeNavTab$ = new BehaviorSubject<NavTab>(NavTab.Home);
    searchStateService = new SearchStateService();

    mockMemory = {
      activeNavTab: activeNavTab$,
      Sources: new Map<number, Source>([
        [1, makeSource(1)],
        [2, makeSource(2)],
      ]),
      CustomSourceIds: new Set<number>(),
      XtreamSourceIds: new Set<number>([1, 2]),
      SeriesRefreshed: new Map<number, boolean>(),
      Sort: new BehaviorSubject<[number, boolean]>([SortType.provider, false]),
      nodeStack: new Stack(),
      categoryScrollPositions: new Map(),
      allScrollPositions: new Map(),
      folderScrollPositions: new Map(),
      searchScrollPositions: new Map(),
      homeDiscoveryScrollPosition: 0,
      SetNode: new Subject(),
      SetFocus: new Subject(),
      Refresh: new Subject(),
      RefreshSources: new Subject(),
      HideChannels: new Subject(),
      clearCatalogPageCache: () => {},
    };

    invokeHandler = async (cmd: string) => {
      if (cmd === 'get_settings') return {};
      if (cmd === 'get_sources') return [makeSource(1), makeSource(2)];
      if (cmd === 'get_category_groups') return [];
      if (cmd === 'cancel_search') return null;
      return [];
    };

    (window as any).__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args?: Record<string, unknown>) => invokeHandler(cmd, args),
      transformCallback: () => 1,
    };
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };
  });

  afterEach(() => {
    for (const c of createdComponents) {
      c.ngOnDestroy();
    }
    delete (window as any).__TAURI_INTERNALS__;
    delete (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__;
    localStorage.clear();
    sessionStorage.clear();
  });

  it('re-sorts globally by relevance across all accumulated items when loading more after page 2', async () => {
    activeNavTab$.next(NavTab.Movies);
    const page1 = makeMoviePage(1, 36, 'Other Matrix Sequel');
    const page2 = makeMoviePage(37, 36, 'Other Matrix Sequel');
    const page3: Channel[] = [
      { id: 999, name: 'Matrix', media_type: MediaType.movie, source_id: 1 },
    ];

    invokeHandler = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_settings') return {};
      if (cmd === 'get_sources') return [makeSource(1), makeSource(2)];
      if (cmd === 'cancel_search') return null;
      if (cmd === 'search') {
        const filters = args?.['filters'] as { page?: number } | undefined;
        if (filters?.page === 1) return page1;
        if (filters?.page === 2) return page2;
        if (filters?.page === 3) return page3;
      }
      return [];
    };

    const component = createComponent();
    await new Promise((resolve) => setTimeout(resolve, 0));

    component.filters = {
      source_ids: [1, 2],
      view_type: ViewMode.All,
      media_types: [MediaType.movie],
      page: 1,
      use_keywords: false,
      sort: SortType.provider,
      query: 'matrix',
    };
    component.searchSortBy = 'relevance';

    await component.performUniversalSearch('matrix');
    expect(component.allSearchResultsList.length).toBe(72);
    expect(component.canLoadMoreUniversalSearch).toBeTrue();
    expect(component.displayedSearchResults.some((item) => item.id === 999)).toBeFalse();

    await component.loadMoreUniversalSearch();

    expect(component.allSearchResultsList.length).toBe(73);
    expect(component.displayedSearchResults.length).toBe(73);
    expect(component.displayedSearchResults[0].id).toBe(999);
    expect(component.displayedSearchResults[0].name).toBe('Matrix');
  });

  it('re-sorts globally alphabetically across all accumulated items when loading more after page 2', async () => {
    activeNavTab$.next(NavTab.Home);
    const page1 = makeMoviePage(1, 36, 'Zebra Quest');
    const page2 = makeMoviePage(37, 36, 'Zebra Quest');
    const page3: Channel[] = [
      { id: 500, name: 'Aardvark Quest', media_type: MediaType.movie, source_id: 1 },
    ];

    invokeHandler = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_settings') return {};
      if (cmd === 'get_sources') return [makeSource(1), makeSource(2)];
      if (cmd === 'get_category_groups') return [];
      if (cmd === 'cancel_search') return null;
      if (cmd === 'search') {
        const filters = args?.['filters'] as {
          page?: number;
          media_types?: MediaType[];
          view_type?: ViewMode;
        } | undefined;
        if (filters?.view_type === ViewMode.All && filters.media_types?.length === 1 && filters.media_types[0] === MediaType.movie) {
          if (filters.page === 1) return page1;
          if (filters.page === 2) return page2;
          if (filters.page === 3) return page3;
        }
        return [];
      }
      return [];
    };

    const component = createComponent();
    await new Promise((resolve) => setTimeout(resolve, 0));

    component.filters = {
      source_ids: [1, 2],
      view_type: ViewMode.All,
      media_types: [MediaType.movie, MediaType.serie, MediaType.livestream],
      page: 1,
      use_keywords: false,
      sort: SortType.provider,
      query: 'quest',
    };
    component.searchSortBy = 'alphabetical';
    component.searchSortOrder = 'asc';

    await component.performUniversalSearch('quest');
    expect(component.allSearchResultsList.length).toBe(36);

    await component.loadMoreUniversalSearch();
    expect(component.allSearchResultsList.length).toBe(72);

    await component.loadMoreUniversalSearch();
    expect(component.allSearchResultsList.length).toBe(73);
    expect(component.displayedSearchResults[0].id).toBe(500);
    expect(component.displayedSearchResults[0].name).toBe('Aardvark Quest');
  });

  it('restores saved search sourceIds and retains them after getSources resolves', async () => {
    const savedState: TabSearchState = {
      query: 'matrix',
      searchKeyword: 'matrix',
      sourceIds: [2, 99],
      rawSearchResults: {
        channels: [],
        movies: [{ id: 10, name: 'Matrix', media_type: MediaType.movie, source_id: 2 }],
        tvShows: [],
        categories: [],
      },
      allSearchResultsList: [{ id: 10, name: 'Matrix', media_type: MediaType.movie, source_id: 2 }],
      displayedSearchResults: [{ id: 10, name: 'Matrix', media_type: MediaType.movie, source_id: 2 }],
      searchTypeFilter: 'all',
      searchSortBy: 'relevance',
      searchSortOrder: 'asc',
      isSearchExpanded: true,
    };
    searchStateService.setSearchState(NavTab.Home, savedState);

    const component = createComponent();
    expect(component.filters?.source_ids).toEqual([2]);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(component.filters?.source_ids).toEqual([2]);
    expect(component.searchKeyword).toBe('matrix');
    expect(component.displayedSearchResults.map((item) => item.id)).toEqual([10]);
  });

  it('exposes searchError on search failure while keeping cancelled searches silent', async () => {
    activeNavTab$.next(NavTab.Movies);
    let rejectPending!: (reason?: unknown) => void;
    let notifySearchStarted!: () => void;
    const searchStarted = new Promise<void>((resolve) => {
      notifySearchStarted = resolve;
    });
    let searchCallCount = 0;

    invokeHandler = async (cmd: string) => {
      if (cmd === 'get_settings') return {};
      if (cmd === 'get_sources') return [makeSource(1), makeSource(2)];
      if (cmd === 'cancel_search') return null;
      if (cmd === 'search') {
        searchCallCount++;
        if (searchCallCount === 1) {
          return Promise.reject(new Error('SQL failure'));
        }
        return new Promise((_, reject) => {
          rejectPending = reject;
          notifySearchStarted();
        });
      }
      return [];
    };

    const component = createComponent();
    await new Promise((resolve) => setTimeout(resolve, 0));

    component.filters = {
      source_ids: [1, 2],
      view_type: ViewMode.All,
      media_types: [MediaType.movie],
      page: 1,
      use_keywords: false,
      sort: SortType.provider,
      query: 'matrix',
    };

    await component.performUniversalSearch('matrix');
    expect(component.searchError).not.toBe('');

    const inFlight = component.performUniversalSearch('alien');
    await searchStarted;
    // Simulate a newer search/cancel superseding the in-flight request before it rejects
    (component as any).searchRequestId++;
    rejectPending(new Error('Cancelled'));
    await inFlight;

    expect(component.searchError).toBe('');
  });

  it('surfaces searchError on Home Load More bucket failure, preserves pagination, and clears on retry', async () => {
    activeNavTab$.next(NavTab.Home);
    const page1 = makeMoviePage(1, 36, 'Matrix');
    const page2: Channel[] = [
      { id: 200, name: 'Matrix Reloaded', media_type: MediaType.movie, source_id: 1 },
    ];
    let failMoviePage2 = true;

    invokeHandler = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_settings') return {};
      if (cmd === 'get_sources') return [makeSource(1), makeSource(2)];
      if (cmd === 'get_category_groups') return [];
      if (cmd === 'cancel_search') return null;
      if (cmd === 'search') {
        const filters = args?.['filters'] as {
          page?: number;
          media_types?: MediaType[];
          view_type?: ViewMode;
        } | undefined;
        if (filters?.view_type === ViewMode.All && filters.media_types?.length === 1 && filters.media_types[0] === MediaType.movie) {
          if (filters.page === 1) return page1;
          if (filters.page === 2) {
            if (failMoviePage2) {
              return Promise.reject(new Error('Load more failed'));
            }
            return page2;
          }
        }
        return [];
      }
      return [];
    };

    const component = createComponent();
    await new Promise((resolve) => setTimeout(resolve, 0));

    component.filters = {
      source_ids: [1, 2],
      view_type: ViewMode.All,
      media_types: [MediaType.movie, MediaType.serie, MediaType.livestream],
      page: 1,
      use_keywords: false,
      sort: SortType.provider,
      query: 'matrix',
    };

    await component.performUniversalSearch('matrix');
    expect(component.searchError).toBe('');
    expect(component.canLoadMoreUniversalSearch).toBeTrue();

    await component.loadMoreUniversalSearch();
    expect(component.searchError).not.toBe('');
    expect(component.canLoadMoreUniversalSearch).toBeTrue();

    failMoviePage2 = false;
    await component.loadMoreUniversalSearch();
    expect(component.searchError).toBe('');
    expect(component.allSearchResultsList.some((item) => item.id === 200)).toBeTrue();
  });
});
