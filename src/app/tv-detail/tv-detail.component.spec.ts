import { ChangeDetectorRef, ElementRef, SecurityContext } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { ContinueWatchingEntry } from '../services/home-discovery-state.service';
import { TvDetailComponent } from './tv-detail.component';

describe('TvDetailComponent (Phase 4C Authoritative Series & Episode Progress)', () => {
  let component: TvDetailComponent;
  let ipcCalls: Array<{ cmd: string; args?: Record<string, unknown> }>;
  let seriesEntriesResponse: ContinueWatchingEntry[];
  let seasonChannelsResponse: Channel[];
  let episodeChannelsResponse: Channel[];

  beforeEach(() => {
    localStorage.clear();
    ipcCalls = [];
    seriesEntriesResponse = [];
    seasonChannelsResponse = [];
    episodeChannelsResponse = [];

    const mockEmbeddedPlayer: any = {
      isPlayingEmbedded$: new Subject<boolean>(),
      playbackProgress$: new Subject(),
      lastWatchedUpdated$: new Subject<number>(),
      isPlayingEmbedded: false,
      getCachedProgressRecord: () => undefined,
      seedCachedProgressRecords: () => {},
      isEpisodeCompleted: () => false,
      markItemWatched: jasmine.createSpy('markItemWatched').and.callFake(async (ch: any) => ({
        identity_key: `manual:${ch.id}`,
        channel_id: ch.id,
        position_sec: 1800,
        duration_sec: 1800,
        progress_percent: 100,
        completed: true,
        updated_at: 9999,
        last_watched: 9999,
        tmdb_id: null,
      })),
      extractSeasonNumber: () => 1,
      extractEpisodeNumber: (name: string) => {
        const m = name.match(/E(\d+)/i);
        return m ? parseInt(m[1], 10) : 1;
      },
      startPlayer: () => Promise.resolve(),
    };

    const mockCdr = { markForCheck: () => {}, detectChanges: () => {} } as unknown as ChangeDetectorRef;
    const mockSanitizer = {
      sanitize: (_ctx: SecurityContext, v: string) => v,
      bypassSecurityTrustResourceUrl: (v: string) => v,
    } as unknown as DomSanitizer;

    component = new TvDetailComponent(
      { getSelectedShow: () => undefined, setSelectedShow: () => {} } as any,
      { getEnrichmentSync: () => undefined, getEnrichment: () => Promise.resolve(undefined), getSeasonDetails: () => Promise.resolve(undefined), enrichmentUpdated$: new Subject() } as any,
      { saveEnrichment: () => {} } as any,
      { isEnabled: () => false } as any,
      { Sources: new Map([[1, { id: 1, enabled: true }]]), SeriesRefreshed: new Map() } as any,
      {
        getCachedVersions: () => undefined,
        getPreferredVersion: () => undefined,
        isUserSelectedVersion: () => false,
        isEnglishVersion: () => true,
        getDefaultVersion: (vs: any[]) => vs[0],
        findVersions: () => Promise.resolve([]),
        channelToVersion: (c: any) => ({ channel: c, isSelected: true, cleanTitle: c.name, rawName: c.name }),
        savePreferredVersion: () => {},
      } as any,
      { nativeElement: document.createElement('div') } as ElementRef,
      { navigate: () => Promise.resolve(true) } as any,
      { back: () => {} } as any,
      { info: () => {}, success: () => {}, error: () => {} } as any,
      { handleError: () => {} } as any,
      mockSanitizer,
      mockCdr,
      mockEmbeddedPlayer,
      { setArtwork: () => {}, resetToDefault: () => {} } as any,
      { favoriteChanged$: new Subject(), toggleFavorite: () => {} } as any,
    );

    spyOn(component as any, 'invokeIpc').and.callFake(
      async (cmd: string, args?: Record<string, unknown>) => {
        ipcCalls.push({ cmd, args });
        if (cmd === 'get_series_watch_progress') {
          return seriesEntriesResponse;
        }
        if (cmd === 'search') {
          const filters: any = args?.['filters'];
          if (filters?.media_types?.includes(MediaType.serie)) {
            return seasonChannelsResponse;
          }
          return episodeChannelsResponse;
        }
        return null;
      },
    );
  });

  afterEach(() => {
    localStorage.clear();
    component.ngOnDestroy();
  });

  it('loads batched series watch_history progress (no N+1 calls), marks watched episodes, ignores stale localStorage, and selects next episode after completed episode', async () => {
    localStorage.setItem(
      'fred_tv_watch_progress',
      JSON.stringify({
        2002: { time: 200, duration: 2400, percent: 8, completed: false, updatedAt: 1000 },
      }),
    );

    const show: Channel = {
      id: 100,
      name: 'Breaking Bad',
      url: '300',
      media_type: MediaType.serie,
      source_id: 2,
    };
    component.show = show;
    component.cleanTitle = 'Breaking Bad';

    const ep1: Channel = {
      id: 2001,
      name: 'Breaking Bad S01E01 - Pilot',
      media_type: MediaType.movie,
      source_id: 2,
      series_id: 300,
      season_id: 20,
      episode_num: 1,
    };
    const ep2: Channel = {
      id: 2002,
      name: 'Breaking Bad S01E02 - Cat Bag',
      media_type: MediaType.movie,
      source_id: 2,
      series_id: 300,
      season_id: 20,
      episode_num: 2,
    };
    const ep3: Channel = {
      id: 2003,
      name: 'Breaking Bad S01E03 - And the Bag',
      media_type: MediaType.movie,
      source_id: 2,
      series_id: 300,
      season_id: 20,
      episode_num: 3,
    };

    seasonChannelsResponse = [
      { id: 20, name: 'Season 1', media_type: MediaType.serie, source_id: 2 },
    ];
    episodeChannelsResponse = [ep1, ep2, ep3];
    seriesEntriesResponse = [
      {
        identity_key: 'wh:v1:fp1:ep:s300:sn1:e2',
        channel: ep2,
        position_sec: 1200,
        duration_sec: 2400,
        progress_percent: 50,
        completed: false,
        last_watched: 5000,
        updated_at: 5000,
        is_episode: true,
        show_title: 'Breaking Bad',
        season_number: 1,
        episode_number: 2,
      },
      {
        identity_key: 'wh:v1:fp1:ep:s300:sn1:e1',
        channel: ep1,
        position_sec: 2350,
        duration_sec: 2400,
        progress_percent: 98,
        completed: true,
        last_watched: 4000,
        updated_at: 4000,
        is_episode: true,
        show_title: 'Breaking Bad',
        season_number: 1,
        episode_number: 1,
        next_episode: ep2,
      },
    ];

    await component.loadSeasonsAndEpisodes(show);

    expect(ipcCalls.filter((c) => c.cmd === 'get_series_watch_progress').length).toBe(1);
    expect(ipcCalls.filter((c) => c.cmd === 'get_watch_progress').length).toBe(0);
    expect(component.enrichedEpisodes.length).toBe(3);
    expect(component.enrichedEpisodes[0].isWatched).toBeTrue();
    expect(component.enrichedEpisodes[1].isWatched).toBeTrue();
    expect(component.enrichedEpisodes[2].isWatched).toBeFalse();
    expect(component.getEpisodeProgress(component.enrichedEpisodes[0])).toBe(100);
    // DB says 50%, overriding stale 8% localStorage
    expect(component.getEpisodeProgress(component.enrichedEpisodes[1])).toBe(50);
    expect(component.getEpisodeProgress(component.enrichedEpisodes[2])).toBe(0);
    expect(component.continueEpisode?.channel.id).toBe(2002);
  });

  it('advances to DB-resolved next_episode across seasons when latest episode is completed', async () => {
    const show: Channel = {
      id: 100,
      name: 'Severance',
      url: '700',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.show = show;
    component.cleanTitle = 'Severance';

    const s1e9: Channel = {
      id: 109,
      name: 'Severance S01E09',
      media_type: MediaType.movie,
      source_id: 1,
      series_id: 700,
      season_id: 10,
      episode_num: 9,
    };
    const s2e1: Channel = {
      id: 201,
      name: 'Severance S02E01',
      media_type: MediaType.movie,
      source_id: 1,
      series_id: 700,
      season_id: 20,
      episode_num: 1,
    };

    seasonChannelsResponse = [
      { id: 10, name: 'Season 1', media_type: MediaType.serie, source_id: 1 },
      { id: 20, name: 'Season 2', media_type: MediaType.serie, source_id: 1 },
    ];
    episodeChannelsResponse = [s2e1];
    seriesEntriesResponse = [
      {
        identity_key: 'wh:v1:fp1:ep:s700:sn1:e9',
        channel: s1e9,
        position_sec: 2900,
        duration_sec: 3000,
        progress_percent: 97,
        completed: true,
        last_watched: 6000,
        updated_at: 6000,
        is_episode: true,
        show_title: 'Severance',
        season_number: 1,
        episode_number: 9,
        next_episode: s2e1,
      },
    ];

    await component.loadSeasonsAndEpisodes(show);

    expect(component.selectedSeason?.id).toBe(20);
    expect(component.continueEpisode?.channel.id).toBe(201);
  });

  it('builds display-only upcomingEpisodes from TMDB season details without altering enrichedEpisodes or continueEpisode', async () => {
    spyOn((component as any).tmdbEnrichment, 'getSeasonDetails').and.returnValue(
      Promise.resolve({
        id: 500,
        tmdbId: 9001,
        seasonNumber: 1,
        name: 'Season 1',
        episodeCount: 4,
        lastUpdated: Date.now(),
        episodes: [
          { id: 1, episodeNumber: 1, seasonNumber: 1, name: 'Pilot', overview: 'Ep 1' },
          { id: 2, episodeNumber: 2, seasonNumber: 1, name: 'Second', overview: 'Ep 2', airDate: '2020-01-10' },
          { id: 3, episodeNumber: 3, seasonNumber: 1, name: 'Future Ep', overview: 'Coming soon', airDate: '2099-12-15' },
          { id: 4, episodeNumber: 4, seasonNumber: 1, name: 'TBA Ep', airDate: undefined },
        ],
      }),
    );

    const show: Channel = {
      id: 701,
      name: 'Weekly Show',
      media_type: MediaType.serie,
      source_id: 1,
      series_id: 701,
    };
    component.show = show;
    component.enrichment = { tmdbId: 9001 } as any;

    seasonChannelsResponse = [{ id: 10, name: 'Season 1', media_type: MediaType.serie, source_id: 1 }];
    episodeChannelsResponse = [
      { id: 101, name: 'Weekly Show S01E01', media_type: MediaType.movie, source_id: 1, series_id: 701, season_id: 10, episode_num: 1 },
      { id: 102, name: 'Weekly Show S01E02', media_type: MediaType.movie, source_id: 1, series_id: 701, season_id: 10, episode_num: 2 },
    ];

    await component.loadSeasonsAndEpisodes(show);
    await Promise.resolve();

    expect(component.enrichedEpisodes.length).toBe(2);
    expect(component.upcomingEpisodes.length).toBe(2);
    expect(component.upcomingEpisodes[0].episodeNum).toBe(3);
    expect(component.upcomingEpisodes[0].isFutureRelease).toBeTrue();
    expect(component.upcomingEpisodes[0].statusLabel).toContain('Releases');
    expect(component.upcomingEpisodes[1].episodeNum).toBe(4);
    expect(component.upcomingEpisodes[1].statusLabel).toBe('Release Date TBA');
    expect(component.continueEpisode?.episodeNum).toBe(1);
  });

  it('opens directly on the last-watched season using entry season_number even when episode title and season_id do not match', async () => {
    const show: Channel = {
      id: 100,
      name: 'EN | Dexter Resurrection (2025)',
      url: '500',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.show = show;
    component.cleanTitle = 'Dexter Resurrection';

    seasonChannelsResponse = [
      { id: 10, name: 'Season 1', media_type: MediaType.serie, source_id: 1 },
      { id: 20, name: 'Season 2', media_type: MediaType.serie, source_id: 1 },
    ];
    episodeChannelsResponse = [
      { id: 201, name: 'Chapter 1', media_type: MediaType.movie, source_id: 1, series_id: 500, season_id: 20, episode_num: 1 },
      { id: 202, name: 'Chapter 2', media_type: MediaType.movie, source_id: 1, series_id: 500, season_id: 20, episode_num: 2 },
    ];
    seriesEntriesResponse = [
      {
        identity_key: 'wh:v1:fp1:ep:s500:sn2:e2',
        channel: {
          id: 9999,
          name: 'Chapter 2',
          media_type: MediaType.movie,
          source_id: 2,
          series_id: 501,
          season_id: 99,
          episode_num: 2,
        },
        position_sec: 900,
        duration_sec: 3000,
        progress_percent: 30,
        completed: false,
        last_watched: 7000,
        updated_at: 7000,
        is_episode: true,
        show_title: 'Dexter Resurrection',
        season_number: 2,
        episode_number: 2,
      },
    ];

    await component.loadSeasonsAndEpisodes(show);

    expect(component.selectedSeason?.id).toBe(20);
    expect(component.selectedSeasonNumber).toBe(2);
    expect(component.continueEpisode?.channel.id).toBe(202);
  });

  it('advances to Season 2 Episode 1 when Season 1 finale is completed without pre-resolved next_episode', async () => {
    const show: Channel = {
      id: 100,
      name: 'Severance',
      url: '700',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.show = show;
    component.cleanTitle = 'Severance';

    const s1e9: Channel = {
      id: 109,
      name: 'Severance S01E09',
      media_type: MediaType.movie,
      source_id: 1,
      series_id: 700,
      season_id: 10,
      episode_num: 9,
    };
    const s2e1: Channel = {
      id: 201,
      name: 'Severance S02E01',
      media_type: MediaType.movie,
      source_id: 1,
      series_id: 700,
      season_id: 20,
      episode_num: 1,
    };

    seasonChannelsResponse = [
      { id: 10, name: 'Season 1', media_type: MediaType.serie, source_id: 1 },
      { id: 20, name: 'Season 2', media_type: MediaType.serie, source_id: 1 },
    ];
    (component as any).invokeIpc.and.callFake(async (cmd: string, args?: Record<string, unknown>) => {
      ipcCalls.push({ cmd, args });
      if (cmd === 'get_series_watch_progress') return seriesEntriesResponse;
      if (cmd === 'search') {
        const filters: any = args?.['filters'];
        if (filters?.media_types?.includes(MediaType.serie)) return seasonChannelsResponse;
        if (filters?.season === 10) return [s1e9];
        if (filters?.season === 20) return [s2e1];
      }
      return null;
    });

    seriesEntriesResponse = [
      {
        identity_key: 'wh:v1:fp1:ep:s700:sn1:e9',
        channel: s1e9,
        position_sec: 2950,
        duration_sec: 3000,
        progress_percent: 98,
        completed: true,
        last_watched: 6000,
        updated_at: 6000,
        is_episode: true,
        show_title: 'Severance',
        season_number: 1,
        episode_number: 9,
      },
    ];

    await component.loadSeasonsAndEpisodes(show);

    expect(component.selectedSeason?.id).toBe(20);
    expect(component.selectedSeasonNumber).toBe(2);
    expect(component.continueEpisode?.channel.id).toBe(201);
  });

  it('paginates episodes past 36 and sorts seasons and episodes numerically', async () => {
    const show: Channel = {
      id: 900,
      name: 'Long Anime',
      url: '900',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.show = show;
    component.cleanTitle = 'Long Anime';

    const season10: Channel = { id: 110, name: 'Season 10', media_type: MediaType.serie, source_id: 1 };
    const season2: Channel = { id: 102, name: 'Season 2', media_type: MediaType.serie, source_id: 1 };
    const season1: Channel = { id: 101, name: 'Season 1', media_type: MediaType.serie, source_id: 1 };

    const epPage1: Channel[] = Array.from({ length: 36 }, (_, idx) => {
      const epNum = 36 - idx; // deliberately out of numeric order
      return {
        id: 1000 + epNum,
        name: `Long Anime S01E${String(epNum).padStart(2, '0')}`,
        media_type: MediaType.movie,
        source_id: 1,
        series_id: 900,
        season_id: 101,
        episode_num: epNum,
      };
    });
    const epPage2: Channel[] = [
      {
        id: 1037,
        name: 'Long Anime S01E37',
        media_type: MediaType.movie,
        source_id: 1,
        series_id: 900,
        season_id: 101,
        episode_num: 37,
      },
      {
        id: 1038,
        name: 'Long Anime S01E38',
        media_type: MediaType.movie,
        source_id: 1,
        series_id: 900,
        season_id: 101,
        episode_num: 38,
      },
    ];

    (component as any).invokeIpc.and.callFake(async (cmd: string, args?: Record<string, unknown>) => {
      ipcCalls.push({ cmd, args });
      if (cmd === 'get_series_watch_progress') return [];
      if (cmd === 'search') {
        const filters: any = args?.['filters'];
        if (filters?.media_types?.includes(MediaType.serie)) {
          return [season10, season2, season1];
        }
        if (filters?.season === 101) {
          return filters?.page === 2 ? epPage2 : epPage1;
        }
      }
      return [];
    });

    await component.loadSeasonsAndEpisodes(show);

    expect(component.seasons.map((s) => s.id)).toEqual([101, 102, 110]);
    expect(component.enrichedEpisodes.length).toBe(38);
    expect(component.enrichedEpisodes[0].episodeNum).toBe(1);
    expect(component.enrichedEpisodes[36].episodeNum).toBe(37);
    expect(component.enrichedEpisodes[37].episodeNum).toBe(38);
  });

  it('computes continueRemainingText and marks episodes watched', async () => {
    const show: Channel = {
      id: 800,
      name: 'Test Series',
      url: '800',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.show = show;
    component.cleanTitle = 'Test Series';

    const ep1: Channel = { id: 801, name: 'S01E01 Pilot', media_type: MediaType.movie, source_id: 1, series_id: 800, season_id: 80, episode_num: 1 };
    const ep2: Channel = { id: 802, name: 'S01E02 Signal', media_type: MediaType.movie, source_id: 1, series_id: 800, season_id: 80, episode_num: 2 };
    const ep3: Channel = { id: 803, name: 'S01E03 Finale', media_type: MediaType.movie, source_id: 1, series_id: 800, season_id: 80, episode_num: 3 };

    seasonChannelsResponse = [{ id: 80, name: 'Season 1', media_type: MediaType.serie, source_id: 1 }];
    episodeChannelsResponse = [ep1, ep2, ep3];
    seriesEntriesResponse = [
      {
        identity_key: 'wh:v1:fp1:ep:s800:sn1:e1',
        channel: ep1,
        position_sec: 1200,
        duration_sec: 2700,
        progress_percent: 44,
        completed: false,
        last_watched: 5000,
        updated_at: 5000,
        is_episode: true,
        show_title: 'Test Series',
        season_number: 1,
        episode_number: 1,
      },
    ];

    await component.loadSeasonsAndEpisodes(show);

    expect(component.continueEpisode?.channel.id).toBe(801);
    expect(component.continueRemainingText).toBe('25m left');

    await component.markEpisodeWatched(component.enrichedEpisodes[1], new MouseEvent('click'));
    expect(component.enrichedEpisodes[1].isWatched).toBeTrue();
    expect(component.enrichedEpisodes[2].isWatched).toBeFalse();
  });

  it('resets stale synopsis/contentRating on initShow and avoids double-loading cached preferred versions', async () => {
    (window as any).__TAURI_INTERNALS__ = {
      invoke: async () => [],
    };
    try {
      const clickedShow: Channel = { id: 601, name: 'Show FR', url: '601', media_type: MediaType.serie, source_id: 1 };
      const preferredShow: Channel = { id: 602, name: 'Show EN', url: '602', media_type: MediaType.serie, source_id: 2 };
      const cachedVers = [
        { channel: clickedShow, isSelected: false, cleanTitle: 'Show', rawName: 'Show FR' },
        { channel: preferredShow, isSelected: true, cleanTitle: 'Show', rawName: 'Show EN' },
      ];

      spyOn((component as any).versionMatching, 'getCachedVersions').and.returnValue(cachedVers);
      spyOn((component as any).versionMatching, 'getPreferredVersion').and.returnValue(cachedVers[1]);
      spyOn((component as any).versionMatching, 'findVersions').and.resolveTo(cachedVers);

      component.isSynopsisExpanded = true;
      component.contentRating = 'TV-MA';
      seasonChannelsResponse = [{ id: 10, name: 'Season 1', media_type: MediaType.serie, source_id: 2 }];

      component.initShow({
        ...clickedShow,
        overview: 'Z'.repeat(320),
      } as any);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(component.isSynopsisExpanded).toBeFalse();
      expect(component.contentRating).toBeUndefined();
      expect(component.show?.id).toBe(602);
      expect(ipcCalls.filter((c) => c.cmd === 'get_series_watch_progress').length).toBe(1);
      expect(ipcCalls.filter((c) => c.cmd === 'get_episodes').length).toBe(0);
    } finally {
      delete (window as any).__TAURI_INTERNALS__;
    }
  });
});
