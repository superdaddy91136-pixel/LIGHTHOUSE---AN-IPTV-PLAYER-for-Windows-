import { Injectable } from '@angular/core';
import { NavTab } from '../models/navTab';
import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';

export interface UniversalSearchResults {
  channels: Channel[];
  movies: Channel[];
  tvShows: Channel[];
  categories: Channel[];
}

export interface SearchTypePagination {
  page: number;
  reachedMax: boolean;
}

export interface UniversalSearchPagination {
  movies: SearchTypePagination;
  tvShows: SearchTypePagination;
  channels: SearchTypePagination;
  categories: SearchTypePagination;
}

export interface TabSearchState {
  query: string;
  searchKeyword: string;
  rawSearchResults: UniversalSearchResults;
  allSearchResultsList?: Channel[];
  displayedSearchResults?: Channel[];
  searchTypeFilter: 'all' | 'movies' | 'tv' | 'live';
  searchSortBy: 'relevance' | 'provider' | 'alphabetical';
  searchSortOrder: 'asc' | 'desc';
  isSearchExpanded: boolean;
  scrollPosition?: number;
  selectedCategoryId?: number;
  pagination?: UniversalSearchPagination;
  liveSearchPage?: number;
  liveSearchReachedMax?: boolean;
  liveSearchSourceId?: number | 'all';
}

@Injectable({
  providedIn: 'root',
})
export class SearchStateService {
  private tabStates: Map<NavTab, TabSearchState> = new Map();

  public getSearchState(tab: NavTab): TabSearchState | undefined {
    return this.tabStates.get(tab);
  }

  public setSearchState(tab: NavTab, state: TabSearchState): void {
    this.tabStates.set(tab, state);
  }

  public clearSearchState(tab: NavTab): void {
    this.tabStates.delete(tab);
  }

  public clearAll(): void {
    this.tabStates.clear();
  }

  public hasSearch(tab: NavTab): boolean {
    const state = this.tabStates.get(tab);
    return !!(state && state.query && state.query.trim().length > 0);
  }

  public removeHiddenItems(channelIds: number[], groupIds: number[] = []): void {
    const hiddenChannelSet = new Set(
      (channelIds || []).filter((id): id is number => id != null)
    );
    const hiddenGroupSet = new Set(
      (groupIds || []).filter((id): id is number => id != null)
    );
    if (hiddenChannelSet.size === 0 && hiddenGroupSet.size === 0) {
      return;
    }

    const keep = (ch: Channel): boolean => {
      if (!ch) return false;
      if (ch.media_type === MediaType.group) {
        return !(ch.id != null && hiddenGroupSet.has(ch.id));
      }
      if (ch.id != null && hiddenChannelSet.has(ch.id)) return false;
      if (ch.group_id != null && hiddenGroupSet.has(ch.group_id)) return false;
      return true;
    };

    for (const state of this.tabStates.values()) {
      state.rawSearchResults = {
        channels: (state.rawSearchResults.channels || []).filter(keep),
        movies: (state.rawSearchResults.movies || []).filter(keep),
        tvShows: (state.rawSearchResults.tvShows || []).filter(keep),
        categories: (state.rawSearchResults.categories || []).filter(keep),
      };
      if (state.allSearchResultsList) {
        state.allSearchResultsList = state.allSearchResultsList.filter(keep);
      }
      if (state.displayedSearchResults) {
        state.displayedSearchResults = state.displayedSearchResults.filter(keep);
      }
    }
  }
}
