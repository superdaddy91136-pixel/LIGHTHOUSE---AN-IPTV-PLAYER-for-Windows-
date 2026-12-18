import { ChangeDetectorRef, NgZone } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { MediaType } from '../models/mediaType';
import { NavTab } from '../models/navTab';
import { ChannelTileComponent } from './channel-tile.component';

describe('ChannelTileComponent (Year Display)', () => {
  let activeNavTab$: BehaviorSubject<NavTab>;
  let enrichmentUpdated$: Subject<any>;
  let enrichmentMap: Map<number, { releaseYear?: string }>;
  let component: ChannelTileComponent;

  const mockZone = {
    run: (fn: () => any) => fn(),
  } as unknown as NgZone;

  const mockCdr = {
    markForCheck: () => {},
    detectChanges: () => {},
  } as unknown as ChangeDetectorRef;

  beforeEach(() => {
    activeNavTab$ = new BehaviorSubject<NavTab>(NavTab.Movies);
    enrichmentUpdated$ = new Subject<any>();
    enrichmentMap = new Map();

    const mockMemory: any = {
      activeNavTab: activeNavTab$,
      Sources: new Map([[1, { id: 1, name: 'Main IPTV', enabled: true }]]),
    };

    const mockTmdbEnrichment: any = {
      enrichmentUpdated$,
      getEnrichmentSync: (ch: any) => (ch?.id != null ? enrichmentMap.get(ch.id) : undefined),
    };

    component = new ChannelTileComponent(
      mockMemory,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { isPinned: () => false } as any,
      {} as any,
      { favoriteChanged$: new Subject() } as any,
      {} as any,
      {} as any,
      {} as any,
      mockCdr,
      mockZone,
      mockTmdbEnrichment,
    );
  });

  afterEach(() => {
    component.ngOnDestroy();
  });

  it('extracts releaseYear from movie/series title while keeping cleanTitle intact', () => {
    component.channel = {
      id: 10,
      name: 'Inception (2010) 4K',
      media_type: MediaType.movie,
      source_id: 1,
    };
    component.ngOnChanges({
      channel: {
        currentValue: component.channel,
        previousValue: undefined,
        firstChange: true,
        isFirstChange: () => true,
      },
    });

    expect(component.cleanTitle).toBe('Inception');
    expect(component.releaseYear).toBe('2010');
  });

  it('falls back to cached TMDB releaseYear and updates on enrichmentUpdated$', () => {
    activeNavTab$.next(NavTab.TVShows);
    enrichmentMap.set(20, { releaseYear: '2008' });

    component.channel = {
      id: 20,
      name: 'Breaking Bad',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.ngOnChanges({
      channel: {
        currentValue: component.channel,
        previousValue: undefined,
        firstChange: true,
        isFirstChange: () => true,
      },
    });
    expect(component.releaseYear).toBe('2008');

    component.channel = {
      id: 21,
      name: 'Severance',
      media_type: MediaType.serie,
      source_id: 1,
    };
    component.ngOnChanges({
      channel: {
        currentValue: component.channel,
        previousValue: undefined,
        firstChange: true,
        isFirstChange: () => true,
      },
    });
    component.ngOnInit();
    expect(component.releaseYear).toBe('');

    enrichmentUpdated$.next({ providerItemId: 21, releaseYear: '2022' });
    expect(component.releaseYear).toBe('2022');
  });

  it('does not display a year for category or live tiles', () => {
    component.channel = {
      id: 30,
      name: 'Sports 2025',
      media_type: MediaType.group,
      source_id: 1,
    };
    component.ngOnChanges({
      channel: {
        currentValue: component.channel,
        previousValue: undefined,
        firstChange: true,
        isFirstChange: () => true,
      },
    });
    expect(component.releaseYear).toBe('');

    component.channel = {
      id: 31,
      name: 'News 2025',
      media_type: MediaType.livestream,
      source_id: 1,
    };
    component.ngOnChanges({
      channel: {
        currentValue: component.channel,
        previousValue: undefined,
        firstChange: true,
        isFirstChange: () => true,
      },
    });
    expect(component.releaseYear).toBe('');
  });
});
