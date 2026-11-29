import { buildCastAndCrewCards, extractCuratedCrew } from './tmdb-credits';

describe('TMDB crew curation and Cast & Crew card building', () => {
  it('prioritizes key creative roles, deduplicates multi-role crew, and includes TV creators first', () => {
    const crew = extractCuratedCrew(
      [
        { id: 99, name: 'Gaffer Person', job: 'Gaffer', department: 'Lighting' },
        { id: 10, name: 'Hans Zimmer', job: 'Original Music Composer', department: 'Sound', profile_path: '/hz.jpg' },
        { id: 2, name: 'Christopher Nolan', job: 'Director', department: 'Directing', profile_path: '/cn.jpg' },
        { id: 2, name: 'Christopher Nolan', job: 'Screenplay', department: 'Writing', profile_path: '/cn.jpg' },
        { id: 2, name: 'Christopher Nolan', job: 'Producer', department: 'Production' },
        { id: 5, name: 'Emma Thomas', job: 'Producer', department: 'Production', profile_path: '/et.jpg' },
      ],
      [{ id: 1, name: 'Show Creator', profile_path: '/sc.jpg' }],
    );

    expect(crew.map((m) => m.id)).toEqual([1, 2, 5, 10]);
    expect(crew[0]).toEqual({
      id: 1,
      name: 'Show Creator',
      job: 'Creator',
      department: 'Directing',
      profilePath: '/sc.jpg',
    });
    expect(crew[1]).toEqual({
      id: 2,
      name: 'Christopher Nolan',
      job: 'Director, Screenplay',
      department: 'Directing',
      profilePath: '/cn.jpg',
    });
  });

  it('orders director(s) first, then cast, then remaining crew without treating Director of Photography as director', () => {
    const cards = buildCastAndCrewCards(
      [
        { id: 100, name: 'Actor A', character: 'Hero', profilePath: '/a.jpg' },
        { id: 101, name: 'Actor B', character: 'Villain', profilePath: '/b.jpg' },
      ],
      [
        { id: 200, name: 'Dir Person', job: 'Director, Writer', profilePath: '/d.jpg' },
        { id: 201, name: 'DP Person', job: 'Director of Photography', profilePath: '/dp.jpg' },
        { id: 202, name: 'Prod Person', job: 'Producer', profilePath: '/p.jpg' },
      ],
    );

    expect(cards).toEqual([
      { key: 'crew-200', id: 200, name: 'Dir Person', role: 'Director, Writer', profilePath: '/d.jpg' },
      { key: 'cast-100', id: 100, name: 'Actor A', role: 'Hero', profilePath: '/a.jpg' },
      { key: 'cast-101', id: 101, name: 'Actor B', role: 'Villain', profilePath: '/b.jpg' },
      { key: 'crew-201', id: 201, name: 'DP Person', role: 'Director of Photography', profilePath: '/dp.jpg' },
      { key: 'crew-202', id: 202, name: 'Prod Person', role: 'Producer', profilePath: '/p.jpg' },
    ]);
  });
});
