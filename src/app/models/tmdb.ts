export interface TmdbConfig {
  enabled: boolean;
  token?: string;
}

export type TmdbConnectionStatus =
  | 'not_configured'
  | 'testing'
  | 'connected'
  | 'invalid_token'
  | 'error';

export interface TmdbCastMember {
  id: number;
  name: string;
  character?: string;
  profilePath?: string;
}

export interface TmdbCrewMember {
  id: number;
  name: string;
  job: string;
  department?: string;
  profilePath?: string;
}

export interface TmdbCreditCard {
  key: string;
  id: number;
  name: string;
  role?: string;
  profilePath?: string;
}

export interface TmdbPersonCredit {
  id: number;
  mediaType: 'movie' | 'tv';
  title: string;
  originalTitle?: string;
  releaseYear?: string;
  posterPath?: string;
  backdropPath?: string;
  popularity: number;
  voteCount: number;
  voteAverage: number;
  role?: string;
  department?: 'cast' | 'crew';
  job?: string;
}

export interface TmdbPersonDetail {
  id: number;
  name: string;
  biography?: string;
  profilePath?: string;
  birthday?: string;
  deathday?: string;
  placeOfBirth?: string;
  knownForDepartment?: string;
  credits: TmdbPersonCredit[];
}

export interface TmdbVideo {
  id: string;
  key: string;
  name: string;
  site: string;
  type: string;
  official?: boolean;
}

export interface TmdbEpisodeDetail {
  id: number;
  episodeNumber: number;
  seasonNumber: number;
  name: string;
  overview?: string;
  stillPath?: string;
  airDate?: string;
  voteAverage?: number;
  runtime?: number;
}

export interface TmdbSeasonDetail {
  id?: number;
  tmdbId: number;
  seasonNumber: number;
  name?: string;
  overview?: string;
  posterPath?: string;
  airDate?: string;
  episodeCount?: number;
  episodes?: TmdbEpisodeDetail[];
  lastUpdated: number;
}

/**
 * Enriched metadata model linked to an IPTV provider channel.
 * Designed to power Home discovery as well as future Movie & TV detail screens.
 */
export interface TmdbMediaEnrichment {
  /** The local IPTV channel ID linking this metadata to the provider stream */
  providerItemId?: number;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  normalizedTitle: string;
  matchedTitle: string;
  originalTitle?: string;
  /** Match confidence level between 0.0 and 1.0 */
  matchConfidence: number;
  overview?: string;
  posterPath?: string;
  backdropPath?: string;
  /** All valid landscape backdrop paths starting from index 1, quality-sorted (best first). Used for detail-screen rotation. */
  backdropPaths?: string[];
  backdropVersion?: number;
  /** Best HD/4K landscape backdrop path selected for the Home Hero banner (allows TMDB primary/index-0 art). */
  heroBackdropPath?: string;
  /** Curated top 1-3 Full-HD/4K clean landscape backdrop paths for Home Hero rotation. */
  heroBackdropPaths?: string[];
  heroBackdropVersion?: number;
  logoPath?: string;
  logoLanguage?: string;
  logoVersion?: number;
  releaseDate?: string;
  releaseYear?: string;
  genres?: string[];
  rating?: number;
  /** Country-prioritized audience classification from TMDB (IN, then US). */
  contentRating?: string;
  /** Records a completed rating lookup, including titles with no published rating. */
  contentRatingCheckedAt?: number;
  voteCount?: number;
  runtime?: number;
  tagline?: string;
  cast?: TmdbCastMember[];
  crew?: TmdbCrewMember[];
  /** Records a completed crew lookup, including titles with no published crew. */
  crewCheckedAt?: number;
  director?: string;
  imdbId?: string;
  originalLanguage?: string;
  originCountry?: string[];
  trailers?: TmdbVideo[];
  numberOfSeasons?: number;
  numberOfEpisodes?: number;
  lastAirDate?: string;
  status?: string;
  creator?: string;
  lastUpdated: number;
}

/**
 * Negative cache record to avoid repeating futile searches for unmatched items.
 */
export interface TmdbFailedMatch {
  searchKey: string;
  normalizedTitle: string;
  mediaType: 'movie' | 'tv';
  year?: string;
  attemptedAt: number;
  retryAfter: number;
}
