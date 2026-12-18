import { invoke } from '@tauri-apps/api/core';
import { Channel } from '../models/channel';
import { Filters } from '../models/filters';
import { MediaType } from '../models/mediaType';
import { SortType } from '../models/sortType';
import { TmdbMediaEnrichment } from '../models/tmdb';
import { ViewMode } from '../models/viewMode';
import { cleanMediaTitle, extractYear } from './media-presentation';
import { getTmdbBackdropUrl } from './tmdb-image';

export interface BackdropRotationState {
  backdropRotationApplied: boolean;
  currentBackdropPath?: string;
}

export interface SimilarCatalogOptions {
  currentGenres?: string[];
  currentYear?: string;
  getEnrichmentSync?: (channel: Channel) => TmdbMediaEnrichment | undefined;
}

/**
 * Resets window and main-container scroll positions when opening or switching a detail view.
 */
export function resetDetailScrollPosition(): void {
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

/**
 * Formats a duration in minutes into a compact human-readable label (e.g. `1h 45m`).
 */
export function formatDetailRuntime(mins?: number): string | undefined {
  if (!mins || mins <= 0) return undefined;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

/**
 * Formats remaining playback time from seconds into a compact label (e.g. `1h 12m left`).
 */
export function formatRemainingDuration(
  positionSec?: number,
  durationSec?: number,
): string | undefined {
  if (
    positionSec == null ||
    durationSec == null ||
    !Number.isFinite(positionSec) ||
    !Number.isFinite(durationSec) ||
    positionSec <= 0 ||
    durationSec <= positionSec
  ) {
    return undefined;
  }
  const remainingSec = durationSec - positionSec;
  if (remainingSec < 60) {
    return '< 1m left';
  }
  const mins = Math.ceil(remainingSec / 60);
  const formatted = formatDetailRuntime(mins);
  return formatted ? `${formatted} left` : undefined;
}

/**
 * Picks a rotated backdrop path for a detail-screen visit and persists the rotation
 * index in localStorage so subsequent visits cycle through eligible backdrops.
 */
export function pickRotatedBackdropPath(
  enr: TmdbMediaEnrichment,
  state: BackdropRotationState,
): string | undefined {
  if (enr.backdropVersion !== 1 || !enr.backdropPath) {
    return undefined;
  }

  const paths = (
    enr.backdropPaths && enr.backdropPaths.length > 0 ? enr.backdropPaths : [enr.backdropPath]
  ).filter(
    (p) =>
      p &&
      p.trim() !== '' &&
      (!enr.posterPath ||
        p.trim().replace(/^\//, '') !== enr.posterPath.trim().replace(/^\//, '')),
  );

  if (paths.length === 0) {
    state.currentBackdropPath = undefined;
    return undefined;
  }

  if (paths.length === 1) {
    state.currentBackdropPath = paths[0];
    return paths[0];
  }

  const storageKey = `lh_backdrop_idx_${enr.tmdbId}`;
  const pathKey = `lh_backdrop_path_${enr.tmdbId}`;

  if (!state.backdropRotationApplied) {
    state.backdropRotationApplied = true;
    try {
      const persistedPath = localStorage.getItem(pathKey);
      const prev = localStorage.getItem(storageKey);
      const prevIdx = prev != null ? parseInt(prev, 10) : -1;
      const isPersistedValid = !!(persistedPath && paths.includes(persistedPath));
      const nextIdx =
        !isPersistedValid || isNaN(prevIdx) || prevIdx < 0 || prevIdx >= paths.length
          ? 0
          : (prevIdx + 1) % paths.length;

      const chosen = paths[nextIdx] || paths[0];
      localStorage.setItem(storageKey, String(nextIdx));
      localStorage.setItem(pathKey, chosen);
      state.currentBackdropPath = chosen;
      return chosen;
    } catch {
      state.currentBackdropPath = paths[0];
      return paths[0];
    }
  }

  if (state.currentBackdropPath && paths.includes(state.currentBackdropPath)) {
    return state.currentBackdropPath;
  }

  try {
    const persistedPath = localStorage.getItem(pathKey);
    if (persistedPath && paths.includes(persistedPath)) {
      state.currentBackdropPath = persistedPath;
      return persistedPath;
    }
    const idx = parseInt(localStorage.getItem(storageKey) || '0', 10);
    const chosen =
      paths[isNaN(idx) || idx < 0 || idx >= paths.length ? 0 : idx % paths.length] || paths[0];
    state.currentBackdropPath = chosen;
    return chosen;
  } catch {
    state.currentBackdropPath = paths[0];
    return paths[0];
  }
}

/**
 * Resolves the `original` TMDB backdrop URL when `/w1280/` fails to load.
 */
export function resolveFallbackBackdropUrl(
  backdropUrl: string | undefined,
  isBackdropFallback: boolean,
  backdropPath?: string,
): string | undefined {
  if (!backdropUrl || isBackdropFallback || !backdropPath) {
    return undefined;
  }
  if (!backdropUrl.includes('/w1280/')) {
    return undefined;
  }
  const orig = getTmdbBackdropUrl(backdropPath, 'original');
  return orig && orig !== backdropUrl ? orig : undefined;
}

/**
 * Queries similar catalog items from local SQLite for the given movie or TV show,
 * deduplicates multi-version entries, and ranks candidates by TMDB genre/year/quality affinity.
 */
export async function querySimilarCatalogItems(
  item: Channel,
  mediaType: MediaType,
  availableSourceIds: number[],
  isStale: () => boolean,
  options?: SimilarCatalogOptions,
): Promise<Channel[]> {
  const sourceIds = item.source_id ? [item.source_id] : availableSourceIds;
  if (sourceIds.length === 0) return [];

  const filters: Filters = {
    source_ids: sourceIds,
    group_id: item.group_id,
    media_types: [mediaType],
    view_type: ViewMode.All,
    use_keywords: false,
    page: 1,
    sort: SortType.provider,
  };

  const page1 = ((await invoke('search', { filters })) as Channel[]) || [];
  if (isStale()) return [];

  let rawCandidates = [...page1];
  if (item.group_id != null && page1.length >= 36) {
    const page2 =
      ((await invoke('search', { filters: { ...filters, page: 2 } })) as Channel[]) || [];
    if (isStale()) return [];
    rawCandidates = rawCandidates.concat(page2);
  }

  const currentCleanLower = cleanMediaTitle(item.name).toLowerCase();
  const seenTitles = new Set<string>();
  const seenIds = new Set<number>();
  const deduped: Channel[] = [];

  const addCandidates = (items: Channel[]) => {
    for (const candidate of items) {
      if (!candidate || candidate.id === item.id) continue;
      if (candidate.id != null) {
        if (seenIds.has(candidate.id)) continue;
        seenIds.add(candidate.id);
      }
      const cleanLower = cleanMediaTitle(candidate.name).toLowerCase();
      if (currentCleanLower && cleanLower === currentCleanLower) continue;
      if (cleanLower) {
        if (seenTitles.has(cleanLower)) continue;
        seenTitles.add(cleanLower);
      }
      deduped.push(candidate);
    }
  };

  addCandidates(rawCandidates);

  if (deduped.length < 8) {
    const fallbackFilters: Filters = {
      source_ids: sourceIds,
      media_types: [mediaType],
      view_type: ViewMode.All,
      use_keywords: false,
      page: 1,
      sort: SortType.provider,
    };
    const fallbackRes = ((await invoke('search', { filters: fallbackFilters })) as Channel[]) || [];
    if (isStale()) return [];
    addCandidates(fallbackRes);
  }

  const genreSet = new Set(
    (options?.currentGenres || []).map((g) => g.trim().toLowerCase()).filter(Boolean),
  );
  const currentYearNum = options?.currentYear ? parseInt(options.currentYear, 10) : NaN;

  const scored = deduped.map((candidate, index) => {
    let score = 0;
    if (item.group_id != null && candidate.group_id === item.group_id) {
      score += 15;
    }
    const enr = options?.getEnrichmentSync?.(candidate);
    if (genreSet.size > 0 && enr?.genres?.length) {
      for (const g of enr.genres) {
        if (genreSet.has(g.trim().toLowerCase())) {
          score += 25;
        }
      }
    }
    const candYearStr = enr?.releaseYear || extractYear(candidate.name);
    const candYearNum = candYearStr ? parseInt(candYearStr, 10) : NaN;
    if (!isNaN(currentYearNum) && !isNaN(candYearNum)) {
      const diff = Math.abs(currentYearNum - candYearNum);
      if (diff <= 3) score += 10;
      else if (diff <= 8) score += 5;
    }
    if (enr?.rating && enr.rating >= 7.0) {
      score += 5;
    }
    if (enr?.posterPath || candidate.image) {
      score += 3;
    }
    return { candidate, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, 18).map((entry) => entry.candidate);
}
