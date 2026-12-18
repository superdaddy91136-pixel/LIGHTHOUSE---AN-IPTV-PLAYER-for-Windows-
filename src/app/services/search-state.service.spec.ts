import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { NavTab } from '../models/navTab';
import { SearchStateService, TabSearchState } from './search-state.service';

describe('SearchStateService', () => {
  let service: SearchStateService;

  beforeEach(() => {
    service = new SearchStateService();
  });

  function makeState(overrides: Partial<TabSearchState> = {}): TabSearchState {
    return {
      query: 'matrix',
      searchKeyword: 'matrix',
      sourceIds: [1, 3],
      rawSearchResults: {
        channels: [],
        movies: [],
        tvShows: [],
        categories: [],
      },
      searchTypeFilter: 'all',
      searchSortBy: 'relevance',
      searchSortOrder: 'asc',
      isSearchExpanded: true,
      ...overrides,
    };
  }

  it('stores and restores TabSearchState including sourceIds per tab', () => {
    const homeState = makeState({ query: 'matrix', searchKeyword: 'matrix', sourceIds: [2] });
    const moviesState = makeState({ query: 'alien', searchKeyword: 'alien', sourceIds: [1, 3] });

    service.setSearchState(NavTab.Home, homeState);
    service.setSearchState(NavTab.Movies, moviesState);

    expect(service.getSearchState(NavTab.Home)?.sourceIds).toEqual([2]);
    expect(service.getSearchState(NavTab.Movies)?.sourceIds).toEqual([1, 3]);
    expect(service.getSearchState(NavTab.TVShows)).toBeUndefined();
  });

  it('clears state per tab or across all tabs', () => {
    service.setSearchState(NavTab.Home, makeState());
    service.setSearchState(NavTab.Movies, makeState({ query: 'alien', searchKeyword: 'alien' }));

    service.clearSearchState(NavTab.Home);
    expect(service.getSearchState(NavTab.Home)).toBeUndefined();
    expect(service.getSearchState(NavTab.Movies)).toBeDefined();

    service.clearAll();
    expect(service.getSearchState(NavTab.Movies)).toBeUndefined();
  });

  it('removeHiddenItems filters hidden channels, groups, and derived lists', () => {
    const visibleMovie: Channel = { id: 10, name: 'Visible Movie', media_type: MediaType.movie, group_id: 100 };
    const hiddenMovie: Channel = { id: 11, name: 'Hidden Movie', media_type: MediaType.movie, group_id: 100 };
    const hiddenGroupMovie: Channel = { id: 12, name: 'Grouped Movie', media_type: MediaType.movie, group_id: 200 };
    const visibleGroup: Channel = { id: 100, name: 'Visible Group', media_type: MediaType.group };
    const hiddenGroup: Channel = { id: 200, name: 'Hidden Group', media_type: MediaType.group };

    service.setSearchState(
      NavTab.Home,
      makeState({
        rawSearchResults: {
          channels: [],
          movies: [visibleMovie, hiddenMovie, hiddenGroupMovie],
          tvShows: [],
          categories: [visibleGroup, hiddenGroup],
        },
        allSearchResultsList: [visibleMovie, hiddenMovie, hiddenGroupMovie, visibleGroup, hiddenGroup],
        displayedSearchResults: [visibleMovie, hiddenMovie, hiddenGroupMovie, visibleGroup, hiddenGroup],
      }),
    );

    service.removeHiddenItems([11], [200]);

    const updated = service.getSearchState(NavTab.Home)!;
    expect(updated.rawSearchResults.movies.map((m) => m.id)).toEqual([10]);
    expect(updated.rawSearchResults.categories.map((c) => c.id)).toEqual([100]);
    expect(updated.allSearchResultsList?.map((i) => i.id)).toEqual([10, 100]);
    expect(updated.displayedSearchResults?.map((i) => i.id)).toEqual([10, 100]);
  });
});
