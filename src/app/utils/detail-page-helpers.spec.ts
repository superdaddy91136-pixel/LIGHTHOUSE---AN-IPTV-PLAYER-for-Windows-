import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { TmdbMediaEnrichment } from '../models/tmdb';
import {
  formatDetailRuntime,
  formatRemainingDuration,
  pickRotatedBackdropPath,
  querySimilarCatalogItems,
  resolveFallbackBackdropUrl,
} from './detail-page-helpers';

describe('detail-page-helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
    localStorage.clear();
  });

  it('formats runtime and remaining duration labels', () => {
    expect(formatDetailRuntime(undefined)).toBeUndefined();
    expect(formatDetailRuntime(45)).toBe('45m');
    expect(formatDetailRuntime(120)).toBe('2h');
    expect(formatDetailRuntime(135)).toBe('2h 15m');

    expect(formatRemainingDuration(0, 3600)).toBeUndefined();
    expect(formatRemainingDuration(3600, 3600)).toBeUndefined();
    expect(formatRemainingDuration(3570, 3600)).toBe('< 1m left');
    expect(formatRemainingDuration(1800, 7200)).toBe('1h 30m left');
    expect(formatRemainingDuration(1200, 2640)).toBe('24m left');
  });

  it('rotates eligible backdrop paths across visits and skips poster duplicates', () => {
    const enr = {
      tmdbId: 901,
      backdropVersion: 1,
      posterPath: '/poster.jpg',
      backdropPath: '/b1.jpg',
      backdropPaths: ['/poster.jpg', '/b1.jpg', '/b2.jpg'],
    } as TmdbMediaEnrichment;

    const firstState = { backdropRotationApplied: false, currentBackdropPath: undefined };
    expect(pickRotatedBackdropPath(enr, firstState)).toBe('/b1.jpg');

    const secondState = { backdropRotationApplied: false, currentBackdropPath: undefined };
    expect(pickRotatedBackdropPath(enr, secondState)).toBe('/b2.jpg');

    const thirdState = { backdropRotationApplied: false, currentBackdropPath: undefined };
    expect(pickRotatedBackdropPath(enr, thirdState)).toBe('/b1.jpg');
  });

  it('resolves fallback backdrop URL only for w1280 primary loads', () => {
    expect(
      resolveFallbackBackdropUrl(
        'https://image.tmdb.org/t/p/w1280/abc.jpg',
        false,
        '/abc.jpg',
      ),
    ).toBe('https://image.tmdb.org/t/p/original/abc.jpg');

    expect(
      resolveFallbackBackdropUrl(
        'https://image.tmdb.org/t/p/original/abc.jpg',
        true,
        '/abc.jpg',
      ),
    ).toBeUndefined();
  });

  it('deduplicates multi-version similar titles and ranks TMDB genre matches first', async () => {
    const current: Channel = {
      id: 1,
      name: 'Inception (2010)',
      media_type: MediaType.movie,
      source_id: 1,
      group_id: 10,
    };

    const page1: Channel[] = [
      { id: 1, name: 'Inception (2010)', media_type: MediaType.movie, source_id: 1, group_id: 10 },
      { id: 2, name: 'EN | Inception 4K (2010)', media_type: MediaType.movie, source_id: 2, group_id: 10 },
      { id: 3, name: 'Romcom Title (2020)', media_type: MediaType.movie, source_id: 1, group_id: 10 },
      { id: 4, name: 'Interstellar (2014)', media_type: MediaType.movie, source_id: 1, group_id: 10 },
      { id: 5, name: 'Interstellar 4K (2014)', media_type: MediaType.movie, source_id: 2, group_id: 10 },
    ];

    (window as any).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => (cmd === 'search' ? page1 : []),
    };

    const enrichmentById = new Map<number, TmdbMediaEnrichment>([
      [3, { genres: ['Romance'], releaseYear: '2020', rating: 6.1 } as TmdbMediaEnrichment],
      [4, { genres: ['Sci-Fi', 'Thriller'], releaseYear: '2014', rating: 8.7 } as TmdbMediaEnrichment],
    ]);

    const similar = await querySimilarCatalogItems(
      current,
      MediaType.movie,
      [1, 2],
      () => false,
      {
        currentGenres: ['Sci-Fi', 'Thriller'],
        currentYear: '2010',
        getEnrichmentSync: (ch) => (ch.id != null ? enrichmentById.get(ch.id) : undefined),
      },
    );

    expect(similar.map((item) => item.id)).toEqual([4, 3]);
  });
});
