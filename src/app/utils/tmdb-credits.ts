import { TmdbCastMember, TmdbCreditCard, TmdbCrewMember } from '../models/tmdb';

const CREW_JOB_PRIORITY: ReadonlyMap<string, number> = new Map([
  ['creator', 1],
  ['director', 2],
  ['series director', 2],
  ['screenplay', 3],
  ['writer', 3],
  ['story', 3],
  ['novel', 3],
  ['characters', 3],
  ['showrunner', 4],
  ['executive producer', 4],
  ['producer', 4],
  ['director of photography', 5],
  ['cinematography', 5],
  ['original music composer', 6],
  ['music', 6],
  ['composer', 6],
  ['editor', 7],
  ['film editor', 7],
  ['production design', 8],
  ['art direction', 8],
  ['costume design', 9],
]);

interface CrewAccumulator {
  id: number;
  name: string;
  jobs: string[];
  department?: string;
  profilePath?: string;
  bestRank: number;
  order: number;
}

/**
 * Curates, ranks, and deduplicates TMDB crew records into key creative roles.
 * Multiple prioritized roles held by the same person are merged into one entry.
 */
export function extractCuratedCrew(
  rawCrew?: any[] | null,
  createdBy?: any[] | null,
  maxCount: number = 12,
): TmdbCrewMember[] {
  const byPerson = new Map<number, CrewAccumulator>();
  let orderCounter = 0;

  const addCandidate = (person: any, explicitJob?: string, explicitDepartment?: string): void => {
    const id = Number(person?.id);
    const name = typeof person?.name === 'string' ? person.name.trim() : '';
    const job = typeof (explicitJob ?? person?.job) === 'string' ? (explicitJob ?? person.job).trim() : '';
    if (!id || !name || !job) return;

    const rank = CREW_JOB_PRIORITY.get(job.toLowerCase());
    if (rank === undefined) return;

    const profilePath =
      typeof person?.profile_path === 'string' && person.profile_path.trim() !== ''
        ? person.profile_path.trim()
        : undefined;
    const department =
      typeof (explicitDepartment ?? person?.department) === 'string'
        ? (explicitDepartment ?? person.department).trim() || undefined
        : undefined;

    const existing = byPerson.get(id);
    if (existing) {
      if (!existing.jobs.some((j) => j.toLowerCase() === job.toLowerCase())) {
        existing.jobs.push(job);
      }
      if (rank < existing.bestRank) {
        existing.bestRank = rank;
        if (department) existing.department = department;
      }
      if (!existing.profilePath && profilePath) {
        existing.profilePath = profilePath;
      }
      return;
    }

    byPerson.set(id, {
      id,
      name,
      jobs: [job],
      department,
      profilePath,
      bestRank: rank,
      order: orderCounter++,
    });
  };

  if (Array.isArray(createdBy)) {
    for (const creator of createdBy) {
      addCandidate(creator, 'Creator', 'Directing');
    }
  }

  if (Array.isArray(rawCrew)) {
    for (const member of rawCrew) {
      addCandidate(member);
    }
  }

  return Array.from(byPerson.values())
    .sort((a, b) => (a.bestRank !== b.bestRank ? a.bestRank - b.bestRank : a.order - b.order))
    .slice(0, maxCount)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      job: entry.jobs.slice(0, 2).join(', '),
      department: entry.department,
      profilePath: entry.profilePath,
    }));
}

function isDirectorRole(member: TmdbCrewMember): boolean {
  if (!member?.job) return false;
  return member.job.split(',').some((part) => {
    const normalized = part.trim().toLowerCase();
    return normalized === 'director' || normalized === 'series director';
  });
}

function toCrewCard(member: TmdbCrewMember): TmdbCreditCard {
  return {
    key: `crew-${member.id}`,
    id: member.id,
    name: member.name,
    role: member.job || member.department || undefined,
    profilePath: member.profilePath,
  };
}

/**
 * Combines TMDB cast and crew lists into a single horizontal-track card array
 * with director(s) first, followed by cast, and then the rest of the crew.
 */
export function buildCastAndCrewCards(
  cast?: TmdbCastMember[] | null,
  crew?: TmdbCrewMember[] | null,
): TmdbCreditCard[] {
  const validCrew = Array.isArray(crew)
    ? crew.filter((member) => !!(member?.id && member?.name))
    : [];
  const directors = validCrew.filter(isDirectorRole);
  const directorIds = new Set(directors.map((d) => d.id));
  const remainingCrew = validCrew.filter((member) => !directorIds.has(member.id));

  const cards: TmdbCreditCard[] = directors.map(toCrewCard);

  if (Array.isArray(cast)) {
    for (const member of cast) {
      if (!member?.id || !member?.name) continue;
      cards.push({
        key: `cast-${member.id}`,
        id: member.id,
        name: member.name,
        role: member.character || undefined,
        profilePath: member.profilePath,
      });
    }
  }

  for (const member of remainingCrew) {
    cards.push(toCrewCard(member));
  }

  return cards;
}
