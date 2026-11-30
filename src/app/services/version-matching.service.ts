import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { MemoryService } from '../memory.service';
import { Channel } from '../models/channel';
import { Filters } from '../models/filters';
import { MediaType } from '../models/mediaType';
import { SortType } from '../models/sortType';
import { ViewMode } from '../models/viewMode';
import { MediaVersion } from '../models/version';
import {
  cleanMediaTitle,
  extractQuality,
  extractYear,
} from '../utils/media-presentation';
import {
  calculateDiceSimilarity,
  calculateTokenSimilarity,
  normalizeForComparison,
} from '../utils/tmdb-matcher';

@Injectable({
  providedIn: 'root',
})
export class VersionMatchingService {
  private versionCache = new Map<string, MediaVersion[]>();
  private versionRequests = new Map<string, Promise<MediaVersion[]>>();
  private titleInfoCache = new Map<string, { cleanTitle: string; normalizedTitle: string; year?: string }>();
  private englishVersionCache = new Map<string, boolean>();
  private hiddenChannelIds = new Set<number>();
  private hiddenGroupIds = new Set<number>();
  private hiddenVodByTitleKey = new Map<string, Channel[]>();
  private hiddenBaselineLoaded = false;
  private hiddenBaselinePromise: Promise<void> | null = null;
  private siblingSyncPromise: Promise<Channel[]> | null = null;

  constructor(private memory: MemoryService) {}

  private cacheValue<T>(cache: Map<string, T>, key: string, value: T): T {
    // Bound long-lived caches: provider catalogs can be large, while detail
    // navigation only benefits from recently visited titles.
    if (cache.size >= 2_000) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey != null) cache.delete(oldestKey);
    }
    cache.set(key, value);
    return value;
  }

  private channelCacheKey(channel: Channel): string {
    return `${channel.source_id ?? ''}:${channel.id ?? ''}:${channel.name ?? ''}`;
  }

  private getTitleInfo(channel: Channel): { cleanTitle: string; normalizedTitle: string; year?: string } {
    const key = this.channelCacheKey(channel);
    const cached = this.titleInfoCache.get(key);
    if (cached) return cached;

    const cleanTitle = cleanMediaTitle(channel.name);
    return this.cacheValue(this.titleInfoCache, key, {
      cleanTitle,
      normalizedTitle: this.normalizeNumberTokens(normalizeForComparison(cleanTitle)),
      year: extractYear(channel.name),
    });
  }

  /**
   * Returns whether two catalog items are safe to present as one title in a
   * catalog title. This deliberately uses strict normalized-title equality:
   * the fuzzy matching used while discovering versions is useful for provider
   * metadata, but is too permissive for deciding which search cards to hide.
   */
  hasSameStrictTitleIdentity(
    first: Channel,
    second: Channel,
    firstKnownYear?: string,
  ): boolean {
    if (!first || !second) return false;
    if (!first.name?.trim() || !second.name?.trim()) return false;

    const firstMediaType =
      first.media_type != null ? Number(first.media_type) : MediaType.movie;
    const secondMediaType =
      second.media_type != null ? Number(second.media_type) : MediaType.movie;
    if (
      firstMediaType !== secondMediaType ||
      (firstMediaType !== MediaType.movie && firstMediaType !== MediaType.serie)
    ) {
      return false;
    }

    // Search cards represent top-level movies or series, never a season/episode.
    if (
      first.season_id != null ||
      second.season_id != null ||
      (firstMediaType === MediaType.movie &&
        (first.series_id != null || second.series_id != null))
    ) {
      return false;
    }

    const firstInfo = this.getTitleInfo(first);
    const secondInfo = this.getTitleInfo(second);
    const firstTitle = firstInfo.normalizedTitle;
    const secondTitle = secondInfo.normalizedTitle;
    if (!firstTitle || firstTitle !== secondTitle) return false;

    const firstYear = firstKnownYear || firstInfo.year;
    const secondYear = secondInfo.year;
    if (!firstYear || !secondYear) return true;

    const firstYearNumber = parseInt(firstYear, 10);
    const secondYearNumber = parseInt(secondYear, 10);
    return (
      isNaN(firstYearNumber) ||
      isNaN(secondYearNumber) ||
      Math.abs(firstYearNumber - secondYearNumber) <= 1
    );
  }

  /**
   * Finds all catalog entries across all enabled sources that share the same
   * strict title identity as `channel` (e.g., 4K/1080p/multi-provider versions).
   */
  async findStrictMatchingChannels(
    channel: Channel,
    hidden: boolean = false,
  ): Promise<Channel[]> {
    if (!channel?.id) return [];

    const targetMediaType =
      channel.media_type != null ? Number(channel.media_type) : MediaType.movie;
    const isTopLevelVod =
      (targetMediaType === MediaType.movie || targetMediaType === MediaType.serie) &&
      channel.season_id == null &&
      (targetMediaType !== MediaType.movie || channel.series_id == null);

    if (!isTopLevelVod) {
      return [channel];
    }

    const sourceIdSet = new Set<number>(Array.from(this.memory.Sources.keys()));
    if (channel.source_id != null) {
      sourceIdSet.add(channel.source_id);
    }
    const sourceIds = Array.from(sourceIdSet);
    if (sourceIds.length === 0) {
      return [channel];
    }

    const cleanTitle = this.getTitleInfo(channel).cleanTitle.trim();
    const rawWords = cleanTitle
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1);
    const nonNumericWords = rawWords.filter(
      (w) =>
        !/^(one|two|three|four|five|six|seven|eight|nine|ten|i|ii|iii|iv|v|vi|vii|viii|ix|x|\d+)$/i.test(
          w,
        ),
    );
    const keywordSource = nonNumericWords.length > 0 ? nonNumericWords : rawWords;
    const keywords = [...keywordSource]
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    if (keywords.length === 0 && cleanTitle) {
      keywords.push(cleanTitle);
    }

    const matchedById = new Map<number, Channel>();
    matchedById.set(channel.id, channel);

    if (keywords.length > 0) {
      try {
        const candidates = (await invoke('find_title_candidates', {
          sourceIds,
          mediaType: targetMediaType,
          keywords,
          hidden,
        })) as Channel[];

        for (const cand of candidates || []) {
          if (!cand?.id || matchedById.has(cand.id)) continue;
          if (this.hasSameStrictTitleIdentity(channel, cand)) {
            matchedById.set(cand.id, cand);
          }
        }
      } catch (err) {
        console.warn('Failed to find matching title versions:', err);
      }
    }

    return Array.from(matchedById.values());
  }

  private hiddenSeriesKeys = new Set<string>();

  private getTopLevelVodTitleKey(channel?: Channel | null): string | undefined {
    if (!channel) return undefined;
    const mt = channel.media_type != null ? Number(channel.media_type) : MediaType.movie;
    const isTopLevelVod =
      (mt === MediaType.movie || mt === MediaType.serie) &&
      channel.season_id == null &&
      (mt !== MediaType.movie || channel.series_id == null);
    if (!isTopLevelVod) return undefined;
    const norm = this.getTitleInfo(channel).normalizedTitle;
    return norm ? `${mt}_${norm}` : undefined;
  }

  private indexSeriesKeys(channel: Channel, target: Set<string>): void {
    if (
      Number(channel.media_type) === MediaType.serie &&
      channel.series_id == null &&
      channel.source_id != null
    ) {
      if (channel.url) target.add(`${channel.source_id}_${channel.url}`);
      if (channel.stream_id != null) target.add(`${channel.source_id}_${channel.stream_id}`);
      if (channel.id != null) target.add(`${channel.source_id}_${channel.id}`);
    }
  }

  setHiddenBaseline(
    hiddenVodChannels: Channel[],
    hiddenChannelIds: number[],
    hiddenGroupIds: number[],
  ): void {
    this.hiddenChannelIds = new Set(
      (hiddenChannelIds || []).filter((id): id is number => id != null),
    );
    this.hiddenGroupIds = new Set(
      (hiddenGroupIds || []).filter((id): id is number => id != null),
    );
    this.hiddenVodByTitleKey.clear();
    this.hiddenSeriesKeys.clear();

    for (const ch of hiddenVodChannels || []) {
      if (!ch) continue;
      if (ch.id != null) this.hiddenChannelIds.add(ch.id);
      this.indexSeriesKeys(ch, this.hiddenSeriesKeys);
      const key = this.getTopLevelVodTitleKey(ch);
      if (!key) continue;
      const list = this.hiddenVodByTitleKey.get(key);
      if (list) list.push(ch);
      else this.hiddenVodByTitleKey.set(key, [ch]);
    }
    this.hiddenBaselineLoaded = true;
  }

  addHiddenItems(channels: Channel[], groupIds: number[] = []): void {
    for (const gid of groupIds || []) {
      if (gid != null) this.hiddenGroupIds.add(gid);
    }
    for (const ch of channels || []) {
      if (!ch) continue;
      if (ch.id != null) this.hiddenChannelIds.add(ch.id);
      this.indexSeriesKeys(ch, this.hiddenSeriesKeys);
      const key = this.getTopLevelVodTitleKey(ch);
      if (!key) continue;
      const list = this.hiddenVodByTitleKey.get(key) || [];
      if (!list.some((existing) => existing.id === ch.id)) {
        list.push(ch);
        this.hiddenVodByTitleKey.set(key, list);
      }
    }
  }

  removeUnhiddenItems(channels: Channel[], groupIds: number[] = []): void {
    for (const gid of groupIds || []) {
      if (gid != null) this.hiddenGroupIds.delete(gid);
    }
    const removedIds = new Set(
      (channels || []).map((c) => c?.id).filter((id): id is number => id != null),
    );
    for (const id of removedIds) {
      this.hiddenChannelIds.delete(id);
    }
    for (const ch of channels || []) {
      if (!ch) continue;
      const key = this.getTopLevelVodTitleKey(ch);
      if (key) {
        const list = this.hiddenVodByTitleKey.get(key);
        if (list) {
          const next = list.filter((item) => item.id == null || !removedIds.has(item.id));
          if (next.length === 0) this.hiddenVodByTitleKey.delete(key);
          else this.hiddenVodByTitleKey.set(key, next);
        }
      }
      if (
        Number(ch.media_type) === MediaType.serie &&
        ch.series_id == null &&
        ch.source_id != null
      ) {
        if (ch.url) this.hiddenSeriesKeys.delete(`${ch.source_id}_${ch.url}`);
        if (ch.stream_id != null) this.hiddenSeriesKeys.delete(`${ch.source_id}_${ch.stream_id}`);
        if (ch.id != null) this.hiddenSeriesKeys.delete(`${ch.source_id}_${ch.id}`);
      }
    }
  }

  isHiddenTitleOrGroup(channel?: Channel | null): boolean {
    if (!channel) return false;
    if (channel.hidden) return true;
    if (channel.media_type === MediaType.group) {
      return channel.id != null && this.hiddenGroupIds.has(channel.id);
    }
    if (channel.id != null && this.hiddenChannelIds.has(channel.id)) return true;
    if (channel.group_id != null && this.hiddenGroupIds.has(channel.group_id)) return true;
    if (
      channel.series_id != null &&
      channel.source_id != null &&
      this.hiddenSeriesKeys.has(`${channel.source_id}_${channel.series_id}`)
    ) {
      return true;
    }
    if (this.hiddenVodByTitleKey.size > 0) {
      const key = this.getTopLevelVodTitleKey(channel);
      if (key) {
        const hiddenMatches = this.hiddenVodByTitleKey.get(key);
        if (hiddenMatches?.some((h) => this.hasSameStrictTitleIdentity(h, channel))) {
          return true;
        }
      }
    }
    return false;
  }

  async ensureHiddenBaselineLoaded(forceRefresh: boolean = false): Promise<void> {
    if (this.hiddenBaselineLoaded && !forceRefresh) return;
    if (this.hiddenBaselinePromise && !forceRefresh) {
      return this.hiddenBaselinePromise;
    }

    const request = (async () => {
      try {
        const res = (await invoke('get_hidden_ids')) as {
          channel_ids?: number[];
          group_ids?: number[];
          hidden_vod_channels?: Channel[];
        } | null;
        if (res) {
          this.setHiddenBaseline(
            res.hidden_vod_channels || [],
            res.channel_ids || [],
            res.group_ids || [],
          );
        }
      } catch {
        // Ignore outside Tauri runtime (e.g. unit tests)
      } finally {
        this.hiddenBaselinePromise = null;
      }
    })();

    this.hiddenBaselinePromise = request;
    return request;
  }

  async syncSiblingVersionsForHiddenTitles(): Promise<Channel[]> {
    if (this.siblingSyncPromise) {
      return this.siblingSyncPromise;
    }

    const syncTask = (async () => {
      await this.ensureHiddenBaselineLoaded();
      if (this.hiddenVodByTitleKey.size === 0) return [];

      const representatives = Array.from(this.hiddenVodByTitleKey.values())
        .map((list) => list[0])
        .filter((ch): ch is Channel => !!ch?.id);

      const newlyHidden: Channel[] = [];
      const newlyHiddenIds = new Set<number>();

      for (let i = 0; i < representatives.length; i += 4) {
        const batch = representatives.slice(i, i + 4);
        const results = await Promise.all(
          batch.map((rep) => this.findStrictMatchingChannels(rep, false)),
        );
        for (const matches of results) {
          for (const ch of matches) {
            if (
              ch?.id != null &&
              !this.hiddenChannelIds.has(ch.id) &&
              !newlyHiddenIds.has(ch.id)
            ) {
              newlyHiddenIds.add(ch.id);
              newlyHidden.push(ch);
            }
          }
        }
      }

      if (newlyHiddenIds.size > 0) {
        try {
          await invoke('hide_channels', {
            ids: Array.from(newlyHiddenIds),
            hidden: true,
          });
          this.addHiddenItems(newlyHidden, []);
        } catch (err) {
          console.warn('Failed to persist sibling hidden title versions:', err);
        }
      }

      return newlyHidden;
    })();

    this.siblingSyncPromise = syncTask;
    return syncTask;
  }

  /**
   * Extracts platform/provider tags: Netflix, Prime Video, Disney+, Apple TV+, Max, etc.
   */
  extractPlatformPrefix(rawTitle?: string): string | undefined {
    if (!rawTitle) return undefined;
    const match = rawTitle.match(
      /\b(?:4K-)?(NF|NETFLIX|AMZN|PRIME|ATVP|APPLE(?:\s*TV\+?)?|DSNP|DISNEY\+?|HMAX|MAX|HBO(?:\s*MAX)?|HULU|PEACOCK|PARAMOUNT\+?|BBC|SKY|CANAL\+?|CRUNCHYROLL|STARZ|SHOWTIME|MGM\+?)\b/i,
    );
    if (!match) return undefined;
    const tag = match[1].toUpperCase();
    if (tag === 'NF' || tag === 'NETFLIX') return 'Netflix';
    if (tag === 'AMZN' || tag === 'PRIME') return 'Prime Video';
    if (tag === 'ATVP' || tag.startsWith('APPLE')) return 'Apple TV+';
    if (tag === 'DSNP' || tag.startsWith('DISNEY')) return 'Disney+';
    if (tag === 'HMAX' || tag === 'MAX' || tag.startsWith('HBO')) return 'Max';
    if (tag === 'HULU') return 'Hulu';
    if (tag === 'PEACOCK') return 'Peacock';
    if (tag.startsWith('PARAMOUNT')) return 'Paramount+';
    if (tag === 'BBC') return 'BBC';
    if (tag === 'SKY') return 'Sky';
    if (tag.startsWith('CANAL')) return 'Canal+';
    if (tag === 'CRUNCHYROLL') return 'Crunchyroll';
    if (tag === 'STARZ') return 'Starz';
    if (tag === 'SHOWTIME') return 'Showtime';
    if (tag.startsWith('MGM')) return 'MGM+';
    return tag;
  }

  /**
   * Extracts country or language codes: US, UK, FR, VF, VOSTFR, Multi, etc.
   */
  extractLanguageOrCountry(rawTitle?: string): string | undefined {
    if (!rawTitle) return undefined;

    // 1. Pipe format: |EN|, |US|, |FR|, |UK|, | USA |, | ENGLISH |, etc.
    const pipeMatch = rawTitle.match(/\|\s*([A-Za-z]{2,8})\s*\|/);
    if (pipeMatch) {
      const p = pipeMatch[1].toUpperCase();
      if (p === 'ENG' || p === 'ENGLISH') return 'EN';
      if (p === 'USA') return 'US';
      if (p === 'GBR') return 'UK';
      return p;
    }

    // 2. Bracket, parenthesis, braces, or slashes format
    const bracketMatch = rawTitle.match(
      /[\(\[\{/]\s*(US|USA|UK|GB|GBR|CA|CAN|AU|AUS|NZ|IE|EN|ENG|English|FR|FRE|French|ES|ESP|Span?(?:ish)?|DE|GER|German|IT|ITA|Italian|NL|DUT|Dutch|PT|POR|Portuguese|BR|RU|RUS|Russian|IN|HI|HIN|Hindi|TAM|Tamil|TEL|Telugu|MAL|Malayalam|KAN|Kannada|AR|ARA|Arabic|TR|TUR|Turkish|PL|POL|Polish|JP|JPN|Japanese|KR|KOR|Korean|CN|CHI|Chinese|Multi(?:-Sub|-Audio)?|Dual(?:-Audio)?|Sub(?:bed)?|Dub(?:bed)?|VF|VFF|VOSTFR|VOST|VO)\s*[\)\]\}/]/i,
    );
    if (bracketMatch) {
      const code = bracketMatch[1].trim();
      if (/^multi/i.test(code)) return 'Multi';
      if (/^dual/i.test(code)) return 'Multi';
      if (/^vost/i.test(code)) return 'VOSTFR';
      if (/^vf/i.test(code)) return 'VF';
      if (/^vo$/i.test(code)) return 'VO';
      if (/^sub/i.test(code)) return 'Subbed';
      if (/^dub/i.test(code)) return 'Dubbed';
      if (/^(?:eng|english)$/i.test(code)) return 'EN';
      if (/^usa?$/i.test(code)) return 'US';
      if (/^(?:uk|gb|gbr)$/i.test(code)) return 'UK';
      if (/^(?:ca|can)$/i.test(code)) return 'CA';
      if (/^(?:au|aus)$/i.test(code)) return 'AU';
      if (/^french|fre$/i.test(code)) return 'FR';
      if (/^span?(?:ish)?|esp$/i.test(code)) return 'ES';
      if (/^german|ger$/i.test(code)) return 'DE';
      if (/^ita(?:lian)?$/i.test(code)) return 'IT';
      if (/^portuguese|por$/i.test(code)) return 'PT';
      if (/^russian|rus$/i.test(code)) return 'RU';
      if (/^hindi|hin$/i.test(code)) return 'HI';
      if (/^tamil|tam$/i.test(code)) return 'TAM';
      if (/^telugu|tel$/i.test(code)) return 'TEL';
      if (/^arabic|ara$/i.test(code)) return 'AR';
      if (/^turkish|tur$/i.test(code)) return 'TR';
      if (/^polish|pol$/i.test(code)) return 'PL';
      if (/^dutch|dut$/i.test(code)) return 'NL';
      if (/^japanese|jpn$/i.test(code)) return 'JP';
      if (/^korean|kor$/i.test(code)) return 'KR';
      if (/^chinese|chi$/i.test(code)) return 'CN';
      return code.toUpperCase();
    }

    // 3. Leading country/lang code with diverse separators: "EN |", "EN -", "EN –", "EN —", "EN:", "EN ·", "EN •", "EN_"
    const prefixMatch = rawTitle.match(/^([A-Za-z]{2,7})\s*[-:|–—·•_~/]/);
    if (prefixMatch) {
      const p = prefixMatch[1].toUpperCase();
      if (p === 'ENG' || p === 'ENGLISH') return 'EN';
      if (p === 'USA') return 'US';
      if (p === 'GBR') return 'UK';
      if (p === 'CAN') return 'CA';
      if (p === 'AUS') return 'AU';
      if (p === 'FRE' || p === 'FRENCH') return 'FR';
      if (p === 'GER' || p === 'GERMAN') return 'DE';
      if (p === 'SPA' || p === 'SPANISH') return 'ES';
      if (p === 'ITA' || p === 'ITALIAN') return 'IT';
      if (p === 'HIN' || p === 'HINDI') return 'HI';
      if (p === 'ARA' || p === 'ARABIC') return 'AR';
      if (p === 'TUR' || p === 'TURKISH') return 'TR';
      if (p === 'POL' || p === 'POLISH') return 'PL';
      if (p === 'DUT' || p === 'DUTCH') return 'NL';
      if (p === 'RUS' || p === 'RUSSIAN') return 'RU';
      return p;
    }

    return undefined;
  }

  /**
   * Refined quality badge extraction (supporting HDR, 4K, 1080p, 720p, etc.)
   */
  extractQualityBadge(rawTitle?: string): string | undefined {
    if (!rawTitle) return undefined;
    const is4K = /\b(4K|UHD|2160p)\b/i.test(rawTitle);
    const isHDR = /\b(HDR|HDR10|DV|Dolby\s*Vision)\b/i.test(rawTitle);
    if (is4K && isHDR) return '4K HDR';
    if (is4K) return '4K UHD';
    if (/\b(1080p|FHD|1080i)\b/i.test(rawTitle)) return '1080p';
    if (/\b(720p|HD)\b/i.test(rawTitle)) return '720p';
    if (/\b(480p|SD)\b/i.test(rawTitle)) return 'SD';
    return extractQuality(rawTitle);
  }

  /**
   * Normalizes number tokens such as "Part Two", "Part II", "Part 2" into digits for comparison.
   */
  normalizeNumberTokens(str: string): string {
    return str
      .replace(/\b(part|volume|vol|chapter|ch)\s+(one|i)\b/gi, '$1 1')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(two|ii)\b/gi, '$1 2')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(three|iii)\b/gi, '$1 3')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(four|iv)\b/gi, '$1 4')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(five|v)\b/gi, '$1 5')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(six|vi)\b/gi, '$1 6')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(seven|vii)\b/gi, '$1 7')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(eight|viii)\b/gi, '$1 8')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(nine|ix)\b/gi, '$1 9')
      .replace(/\b(part|volume|vol|chapter|ch)\s+(ten|x)\b/gi, '$1 10');
  }

  /**
   * Builds a human-readable badge label summarizing the version.
   */
  buildBadgeLabel(
    quality?: string,
    platform?: string,
    langOrCountry?: string,
    sourceName?: string,
  ): string {
    const parts: string[] = [];
    if (quality) parts.push(quality);
    if (platform) parts.push(platform);
    if (langOrCountry) parts.push(langOrCountry);
    if (parts.length === 0 && sourceName) parts.push(sourceName);
    return parts.join(' · ') || 'Standard';
  }

  /**
   * Maps a raw Channel into a structured MediaVersion object.
   */
  channelToVersion(channel: Channel, isSelected: boolean = false): MediaVersion {
    const rawName = channel.name || '';
    const titleInfo = this.getTitleInfo(channel);
    const cleanTitle = titleInfo.cleanTitle;
    const sourceName = channel.source_id
      ? this.memory.Sources.get(channel.source_id)?.name
      : undefined;
    const providerPlatform = this.extractPlatformPrefix(rawName);
    const countryOrLanguage = this.extractLanguageOrCountry(rawName);
    const qualityBadge = this.extractQualityBadge(rawName);
    const year = titleInfo.year;
    const badgeLabel = this.buildBadgeLabel(
      qualityBadge,
      providerPlatform,
      countryOrLanguage,
      sourceName,
    );

    return {
      channel,
      sourceName,
      providerPlatform,
      qualityBadge,
      year,
      countryOrLanguage,
      cleanTitle,
      rawName,
      badgeLabel,
      isSelected,
    };
  }

  /**
   * Queries SQLite database and discovers all alternative provider entries
   * representing the same movie or TV show.
   */
  async findVersions(channel: Channel, knownYear?: string): Promise<MediaVersion[]> {
    if (!channel) return [];

    const key = this.getGroupedTitleKey(channel, knownYear);
    const cached = this.versionCache.get(key);
    if (cached) return cached;

    const inFlight = this.versionRequests.get(key);
    if (inFlight) return inFlight;

    const request = this.findVersionsUncached(channel, knownYear);
    this.versionRequests.set(key, request);
    try {
      const versions = await request;
      this.versionCache.set(key, versions);
      return versions;
    } finally {
      this.versionRequests.delete(key);
    }
  }

  getCachedVersions(channel: Channel, knownYear?: string): MediaVersion[] | undefined {
    if (!channel) return undefined;
    return this.versionCache.get(this.getGroupedTitleKey(channel, knownYear));
  }

  clearVersionCache(): void {
    this.versionCache.clear();
  }

  private async findVersionsUncached(channel: Channel, knownYear?: string): Promise<MediaVersion[]> {
    if (!channel) return [];

    const targetInfo = this.getTitleInfo(channel);
    const cleanTitle = targetInfo.cleanTitle;
    const targetNorm = targetInfo.normalizedTitle;
    const targetYear = targetInfo.year || knownYear;
    const targetMediaType =
      channel.media_type != null ? Number(channel.media_type) : MediaType.movie;

    const sourceIds = Array.from(this.memory.Sources.keys());
    const querySourceIds =
      sourceIds.length > 0 ? sourceIds : channel.source_id ? [channel.source_id] : [];

    // Extract significant words from clean title for keyword searching in SQLite
    const words = cleanTitle
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1);

    const primaryKeywords =
      words.length > 3 ? words.slice(0, 3).join(' ') : words.join(' ');
    const searchQuery = primaryKeywords.trim() || cleanTitle.trim();

    const candidateMap = new Map<number, Channel>();
    candidateMap.set(channel.id!, channel);

    try {
      // 1. Primary Keyword Search in SQLite
      const filters: Filters = {
        source_ids: querySourceIds,
        media_types: [targetMediaType],
        view_type: ViewMode.All,
        query: searchQuery,
        use_keywords: true,
        page: 1,
        sort: SortType.alphabeticalAscending,
      };

      const primaryResults = (await invoke('search', { filters })) as Channel[];
      if (primaryResults) {
        for (const item of primaryResults) {
          if (item?.id) candidateMap.set(item.id, item);
        }
      }

      // 2. Secondary fallback search if few candidates and multiple words
      if (candidateMap.size <= 1 && words.length >= 2) {
        const fallbackFilters: Filters = {
          source_ids: querySourceIds,
          media_types: [targetMediaType],
          view_type: ViewMode.All,
          query: words.slice(0, 2).join(' '),
          use_keywords: true,
          page: 1,
          sort: SortType.alphabeticalAscending,
        };
        const fallbackResults = (await invoke('search', {
          filters: fallbackFilters,
        })) as Channel[];
        if (fallbackResults) {
          for (const item of fallbackResults) {
            if (item?.id) candidateMap.set(item.id, item);
          }
        }
      }
    } catch (err) {
      console.warn('Failed to query versions from SQLite:', err);
    }

    // 3. Filter candidates through intelligent title normalization & year matching
    const matchedVersions: MediaVersion[] = [];

    for (const cand of candidateMap.values()) {
      if (!cand.id) continue;

      // Always include the current channel
      if (cand.id === channel.id) {
        matchedVersions.push(this.channelToVersion(cand, true));
        continue;
      }

      // Ensure matching media type
      if (
        cand.media_type != null &&
        Number(cand.media_type) !== targetMediaType
      ) {
        continue;
      }

      // Filter out individual TV episodes from being matched as series versions
      if (targetMediaType === MediaType.serie) {
        if (cand.season_id != null) continue;
      } else {
        // Movies should not have season_id or series_id
        if (cand.season_id != null || cand.series_id != null) continue;
      }

      // Year verification
      const candidateInfo = this.getTitleInfo(cand);
      const candYear = candidateInfo.year;
      if (candYear && targetYear) {
        const yCand = parseInt(candYear, 10);
        const yTarget = parseInt(targetYear, 10);
        if (!isNaN(yCand) && !isNaN(yTarget)) {
          if (Math.abs(yCand - yTarget) > 1) {
            // Different release/reboot year (e.g. 1984 vs 2021)
            continue;
          }
        }
      }

      // Normalized title matching
      const candNorm = candidateInfo.normalizedTitle;

      let isMatch = false;

      if (targetNorm === candNorm) {
        isMatch = true;
      } else {
        // Fuzzy comparison for minor subtitle or punctuation differences
        const dice = calculateDiceSimilarity(targetNorm, candNorm);
        const token = calculateTokenSimilarity(targetNorm, candNorm);
        const score = Math.max(dice, token);

        if (candYear && targetYear && score >= 0.85) {
          isMatch = true;
        } else if (score >= 0.90) {
          isMatch = true;
        }
      }

      if (isMatch) {
        matchedVersions.push(this.channelToVersion(cand, false));
      }
    }

    // Sort versions:
    // 1. English versions near top (preferred non-4K English source first)
    // 2. Non-4K other versions in middle (preserving relative quality and order)
    // 3. 4K versions moved to the bottom of the list
    const orderScores = new Map(matchedVersions.map((version) => [version, this.scoreVersionOrder(version)]));
    matchedVersions.sort((a, b) => {
      const scoreDiff = orderScores.get(b)! - orderScores.get(a)!;
      if (scoreDiff !== 0) return scoreDiff;
      return a.rawName.localeCompare(b.rawName);
    });

    return matchedVersions;
  }

  /**
   * Determines if a version has explicit English audio/source markers (e.g. EN, ENG, English, US, USA, UK, GB, Multi, VOSTFR).
   */
  isExplicitEnglishVersion(version: MediaVersion | Channel): boolean {
    if (!version) return false;
    const rawName = 'channel' in version ? version.rawName || version.channel?.name || '' : version.name || '';
    const clean = 'cleanTitle' in version ? version.cleanTitle : cleanMediaTitle(rawName);
    const lang = 'countryOrLanguage' in version ? version.countryOrLanguage : this.extractLanguageOrCountry(rawName);

    // 1. Direct language code check from extractLanguageOrCountry
    if (lang) {
      const l = lang.toUpperCase();
      if (
        l === 'EN' || l === 'ENG' || l === 'ENGLISH' ||
        l === 'US' || l === 'USA' || l === 'UK' || l === 'GB' || l === 'GBR' ||
        l === 'CA' || l === 'CAN' || l === 'AU' || l === 'AUS' || l === 'NZ' || l === 'IE' ||
        l === 'MULTI' || l === 'VO' || l === 'VOST' || l === 'VOSTFR'
      ) {
        return true;
      }
    }

    // 2. Bracket, parenthesis, pipe, braces, or delimiter tags
    if (/[\(\[\|\/\{]\s*(?:EN|ENG|English|US|USA|UK|GB|GBR|CA|CAN|AU|AUS|NZ|Multi|Dual(?:\s*Audio)?|VO|VOST|VOSTFR)(?:[-_\s]*(?:Sub|Dub|Audio))?\s*[\)\]\|\/\}]/i.test(rawName)) {
      return true;
    }

    // 3. Leading prefixes: "EN -", "EN:", "EN |", "ENG -", "ENG:", "ENG |", "English -", "US -", "UK -", "USA -"
    if (/^(?:EN|ENG|English|US|USA|UK|GB|GBR|CA|CAN|AU|AUS|NZ)\s*[-:|–—·•_~/]/i.test(rawName.trim())) {
      return true;
    }

    // 4. Word boundary check in parts outside clean title
    const cleanEscaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const remaining = clean ? rawName.replace(new RegExp(cleanEscaped, 'i'), '') : rawName;
    if (/\b(?:EN|ENG|English|USA?|UK|GB|Multi(?:\s*Audio)?|Dual\s*Audio|VOSTFR?)\b/i.test(remaining)) {
      return true;
    }

    // 5. Explicit audio / dub phrases anywhere in rawName
    if (/\b(?:English|ENG)\s*(?:Audio|Dub(?:bed)?|Sub(?:bed)?|Version)\b/i.test(rawName)) {
      return true;
    }

    // 6. Source name tag check (e.g. source named "US VOD", "UK Movies", "EN Cinema")
    const sourceName = 'sourceName' in version
      ? version.sourceName
      : ('source_id' in version && version.source_id ? this.memory.Sources.get(version.source_id)?.name : undefined);
    if (sourceName && /\b(?:EN|ENG|ENGLISH|UK|US|USA|GB)\b/i.test(sourceName)) {
      return true;
    }

    return false;
  }

  /**
   * Determines if a version has explicit non-English (foreign) markers (e.g. FR, ES, DE, IT, Hindi, Arabic, etc.).
   */
  isExplicitNonEnglish(rawTitle?: string, sourceName?: string): boolean {
    if (!rawTitle) return false;

    // 1. Bracket, delimiter, or parenthesis tags for foreign languages
    if (/[\(\[\|\/\{]\s*(?:FR|FRE|French|VF|VFF|TrueFrench|ES|ESP|Span?(?:ish)?|Español|Latino|Castellano|DE|GER|German|Deutsch|IT|ITA|Italian|Italiano|PT|POR|Portuguese|Português|BR|Brazil|RU|RUS|Russian|HI|HIN|Hindi|TAM|Tamil|TEL|Telugu|MAL|Malayalam|KAN|Kannada|MAR|Marathi|PUN|Punjabi|BEN|Bengali|URDU|AR|ARA|Arabic|TR|TUR|Turkish|Türkçe|PL|POL|Polish|Polski|NL|DUT|Dutch|Flemish|JP|JPN|Japanese|KR|KOR|Korean|CN|CHI|Chinese|Mandarin|Cantonese|TH|THA|Thai|VN|VIE|Vietnamese|ID|IND|Indonesian|GR|GREEK|IL|HEBREW|RO|ROMANIAN|HU|HUNGARIAN|CZ|CZECH|SE|SWEDISH|NO|NORWEGIAN|DK|DANISH|FI|FINNISH)(?:[-_\s]*(?:Sub|Dub|Audio))?\s*[\)\]\|\/\}]/i.test(rawTitle)) {
      return true;
    }

    // 2. Leading prefixes for foreign languages
    if (/^(?:FR|FRE|French|VF|VFF|ES|ESP|Spanish|Español|Latino|Castellano|DE|GER|German|Deutsch|IT|ITA|Italian|PT|POR|Portuguese|RU|RUS|Russian|HI|HIN|Hindi|TAM|Tamil|TEL|Telugu|MAL|Malayalam|KAN|Kannada|AR|ARA|Arabic|TR|TUR|Turkish|PL|POL|Polish|NL|DUT|Dutch|JP|JPN|Japanese|KR|KOR|Korean|CN|CHI|Chinese)\s*[-:|–—·•_~/]/i.test(rawTitle.trim())) {
      return true;
    }

    // 3. Explicit foreign language full words anywhere in rawTitle
    if (/\b(?:FRENCH|TRUEFRENCH|VF|VFF|ESPAÑOL|CASTELLANO|LATINO|DEUTSCH|ITALIANO|PORTUGUÊS|RUSSIAN|HINDI|TAMIL|TELUGU|MALAYALAM|KANNADA|MARATHI|PUNJABI|BENGALI|ARABIC|TÜRKÇE|POLSKI|FLEMISH)\b/i.test(rawTitle)) {
      return true;
    }

    // 4. Source name indicating non-English content
    if (sourceName && /\b(?:FR|FRENCH|VF|ES|SPANISH|LATINO|DE|GERMAN|DEUTSCH|IT|ITALIAN|PT|PORTUGUESE|RU|RUSSIAN|HI|HINDI|TAMIL|TELUGU|AR|ARABIC|TR|TURKISH|PL|POLISH|NL|DUTCH)\b/i.test(sourceName)) {
      return true;
    }

    return false;
  }

  /**
   * Determines if a version represents an English audio/source version.
   * Handles explicit English labels (EN, ENG, English, US, UK, GB, Multi, etc.)
   * as well as standard untagged original releases that contain no foreign language indicators.
   */
  isEnglishVersion(version: MediaVersion | Channel): boolean {
    if (!version) return false;
    const rawName = 'channel' in version ? version.rawName || version.channel?.name || '' : version.name || '';
    const sourceId = 'channel' in version ? version.channel?.source_id : version.source_id;
    const cacheKey = `${sourceId ?? ''}:${rawName}`;
    const cached = this.englishVersionCache.get(cacheKey);
    if (cached != null) return cached;

    // 1. Explicit English indicators (tags, prefixes, regions, audio markers)
    if (this.isExplicitEnglishVersion(version)) {
      return this.cacheValue(this.englishVersionCache, cacheKey, true);
    }

    // 2. Explicit foreign language indicators -> definitely not English
    const sourceName = 'sourceName' in version
      ? version.sourceName
      : ('source_id' in version && version.source_id ? this.memory.Sources.get(version.source_id)?.name : undefined);
    if (this.isExplicitNonEnglish(rawName, sourceName)) {
      return this.cacheValue(this.englishVersionCache, cacheKey, false);
    }

    // 3. Untagged release with no foreign markers represents standard original/English catalog release
    return this.cacheValue(this.englishVersionCache, cacheKey, true);
  }

  /**
   * Determines if a version is 4K / UHD / 2160p.
   */
  is4KVersion(version: MediaVersion | Channel): boolean {
    if (!version) return false;
    const rawName = 'channel' in version ? version.rawName || version.channel?.name || '' : version.name || '';
    const quality = 'qualityBadge' in version ? version.qualityBadge : this.extractQualityBadge(rawName);
    if (quality && quality.includes('4K')) return true;

    return /\b(?:4K|UHD|2160p)\b/i.test(rawName);
  }

  /**
   * Scores version for ordering in the dropdown:
   * 1. Preferred explicit English non-4K versions at top (1000+)
   * 2. Untagged original English non-4K versions in upper tier (800+)
   * 3. Non-4K foreign versions in middle tier (500+)
   * 4. 4K explicit English versions near bottom (300+)
   * 5. 4K untagged English versions near bottom (200+)
   * 6. 4K foreign versions at very bottom (100+)
   * Within each tier, 1080p > 720p > others.
   */
  scoreVersionOrder(version: MediaVersion): number {
    const isExplicitEn = this.isExplicitEnglishVersion(version);
    const isEn = this.isEnglishVersion(version);
    const is4K = this.is4KVersion(version);

    let score = 0;
    if (!is4K && isExplicitEn) {
      score = 1000;
    } else if (!is4K && isEn) {
      // Untagged original English release
      score = 800;
    } else if (!is4K && !isEn) {
      // Foreign language release
      score = 500;
    } else if (is4K && isExplicitEn) {
      score = 300;
    } else if (is4K && isEn) {
      score = 200;
    } else {
      score = 100;
    }

    const q = (version.qualityBadge || '').toUpperCase();
    if (q.includes('1080P') || q.includes('FHD')) {
      score += 30;
    } else if (q.includes('720P') || q.includes('HD')) {
      score += 20;
    } else if (q.includes('4K')) {
      if (q.includes('HDR') || q.includes('DV')) {
        score += 15;
      } else {
        score += 10;
      }
    } else {
      score += 5;
    }

    return score;
  }

  /**
   * Selects the default version for a title opened for the first time:
   * Defaults to the preferred English version if available;
   * otherwise falls back to the current channel or top compatible version.
   */
  getDefaultVersion(
    versions: MediaVersion[],
    fallbackChannel?: Channel,
  ): MediaVersion | undefined {
    if (!versions || versions.length === 0) return undefined;

    // 1. Look for explicit English non-4K version first, then explicit English 4K
    const explicitEnNon4K = versions.find((v) => this.isExplicitEnglishVersion(v) && !this.is4KVersion(v));
    if (explicitEnNon4K) return explicitEnNon4K;

    const explicitEn = versions.find((v) => this.isExplicitEnglishVersion(v));
    if (explicitEn) return explicitEn;

    // 2. Look for any English / untagged version (prioritizing non-4K) if foreign versions exist alongside it
    const enNon4K = versions.find((v) => this.isEnglishVersion(v) && !this.is4KVersion(v));
    if (enNon4K && versions.some((v) => !this.isEnglishVersion(v))) {
      return enNon4K;
    }
    const enAny = versions.find((v) => this.isEnglishVersion(v));
    if (enAny && versions.some((v) => !this.isEnglishVersion(v))) {
      return enAny;
    }

    // 3. If all versions are the same language or no English exists, match fallbackChannel if present
    if (fallbackChannel?.id) {
      const match = versions.find((v) => v.channel.id === fallbackChannel.id);
      if (match) return match;
    }

    // 4. Otherwise return top compatible non-4K version, or versions[0]
    const non4K = versions.find((v) => !this.is4KVersion(v));
    return non4K || versions[0];
  }

  /**
   * Checks if any version in the list has previous playback history (preferring watch_history DB records).
   */
  getVersionWithPlaybackHistory(
    versions: MediaVersion[],
    dbProgressRecords?: Array<{
      channel_id?: number | null;
      position_sec: number;
      progress_percent: number;
      completed: boolean;
    }>,
  ): MediaVersion | undefined {
    if (!versions || versions.length === 0) return undefined;

    if (Array.isArray(dbProgressRecords) && dbProgressRecords.length > 0) {
      const dbById = new Map(
        dbProgressRecords
          .filter((r) => r?.channel_id != null)
          .map((r) => [r.channel_id!, r]),
      );
      for (const ver of versions) {
        if (ver.channel?.id == null) continue;
        const rec = dbById.get(ver.channel.id);
        if (
          rec &&
          (rec.position_sec > 10 || rec.progress_percent > 1 || rec.completed)
        ) {
          return ver;
        }
      }
      // If DB records exist for any versions without active incomplete choice, avoid stale localStorage overrides
      if (versions.some((v) => v.channel?.id != null && dbById.has(v.channel.id))) {
        return undefined;
      }
    }

    try {
      const storeRaw = localStorage.getItem('fred_tv_watch_progress');
      if (storeRaw) {
        const store = JSON.parse(storeRaw);
        if (store) {
          for (const ver of versions) {
            if (ver.channel?.id == null) continue;
            const entry = store[ver.channel.id];
            if (entry) {
              const time = typeof entry === 'number' ? entry : (entry.time || 0);
              const pct = entry.percent || 0;
              if (time > 10 || pct > 1) {
                return ver;
              }
            }
          }
        }
      }
    } catch {}

    try {
      for (const ver of versions) {
        if (ver.channel?.id == null) continue;
        const id = ver.channel.id;
        const pctRaw = localStorage.getItem(`watch_progress_${id}`);
        if (pctRaw) {
          const pct = parseFloat(pctRaw);
          if (!isNaN(pct) && pct > 1) {
            return ver;
          }
        }
        const posRaw = localStorage.getItem(`playback_pos_${id}`);
        if (posRaw) {
          const pos = parseFloat(posRaw);
          if (!isNaN(pos) && pos > 10) {
            return ver;
          }
        }
      }
    } catch {}

    return undefined;
  }

  /**
   * Generates a unique, normalized storage key for a grouped title.
   */
  getGroupedTitleKey(channel: Channel, knownYear?: string): string {
    const titleInfo = this.getTitleInfo(channel);
    const norm = titleInfo.normalizedTitle;
    const year = titleInfo.year || knownYear || '';
    const mediaType =
      channel.media_type != null ? Number(channel.media_type) : MediaType.movie;
    return `fred_tv_pref_ver_${mediaType}_${norm}_${year}`;
  }

  /**
   * Persists the user's selected version preference for a grouped title.
   * isManual indicates whether the user explicitly picked this version in the UI.
   */
  savePreferredVersion(
    channel: Channel,
    selected: MediaVersion,
    knownYear?: string,
    isManual: boolean = false,
  ): void {
    if (!channel || !selected?.channel) return;
    try {
      const key = this.getGroupedTitleKey(channel, knownYear);
      const data = {
        channelId: selected.channel.id,
        rawName: selected.rawName,
        sourceId: selected.channel.source_id,
        url: selected.channel.url,
        badgeLabel: selected.badgeLabel,
        cleanTitle: selected.cleanTitle,
        userSelected: isManual,
        timestamp: Date.now(),
      };
      localStorage.setItem(key, JSON.stringify(data));
    } catch (err) {
      console.warn('Failed to save preferred version to localStorage:', err);
    }
  }

  /**
   * Checks whether the user explicitly made a manual selection for this title.
   */
  isUserSelectedVersion(channel: Channel, knownYear?: string): boolean {
    if (!channel) return false;
    try {
      const key = this.getGroupedTitleKey(channel, knownYear);
      const raw = localStorage.getItem(key);
      if (raw) {
        const stored = JSON.parse(raw);
        return stored?.userSelected === true;
      }
    } catch {}
    return false;
  }

  /**
   * Retrieves the user's previously selected version for a grouped title, if one exists and matches
   * one of the available versions. Falls back to undefined if not found or no longer available.
   */
  getPreferredVersion(
    channel: Channel,
    versions: MediaVersion[],
    knownYear?: string,
    dbProgressRecords?: Array<{
      channel_id?: number | null;
      position_sec: number;
      progress_percent: number;
      completed: boolean;
    }>,
  ): MediaVersion | undefined {
    if (!channel || !versions || versions.length === 0) return undefined;
    try {
      const key = this.getGroupedTitleKey(channel, knownYear);
      const raw = localStorage.getItem(key);
      if (raw) {
        const stored = JSON.parse(raw);
        if (stored) {
          // 1. Match by channel ID
          if (stored.channelId != null) {
            const byId = versions.find((v) => v.channel.id === stored.channelId);
            if (byId) return byId;
          }

          // 2. Match by exact raw provider title and source ID (handles database re-indexing)
          if (stored.rawName) {
            const byNameAndSource = versions.find(
              (v) =>
                v.rawName === stored.rawName &&
                (stored.sourceId == null || v.channel.source_id === stored.sourceId),
            );
            if (byNameAndSource) return byNameAndSource;

            const byName = versions.find((v) => v.rawName === stored.rawName);
            if (byName) return byName;
          }

          // 3. Match by URL/stream identifier
          if (stored.url) {
            const byUrl = versions.find(
              (v) => v.channel.url && v.channel.url === stored.url,
            );
            if (byUrl) return byUrl;
          }
        }
      }
    } catch (err) {
      console.warn('Failed to read preferred version from localStorage:', err);
    }

    // 4. Check if any version has previous playback history
    const historyVersion = this.getVersionWithPlaybackHistory(versions, dbProgressRecords);
    if (historyVersion) {
      return historyVersion;
    }

    return undefined;
  }

  /**
   * Returns a saved preferred source when it contains enough stream metadata
   * to begin playback without waiting for a catalog-wide version lookup.
   */
  getStoredPreferredChannel(channel: Channel, knownYear?: string): Channel | undefined {
    if (!channel) return undefined;
    try {
      const raw = localStorage.getItem(this.getGroupedTitleKey(channel, knownYear));
      if (!raw) return undefined;

      const stored = JSON.parse(raw);
      if (
        stored?.channelId == null ||
        !stored.url ||
        stored.sourceId == null
      ) {
        return undefined;
      }

      return {
        ...channel,
        id: stored.channelId,
        name: stored.rawName || channel.name,
        url: stored.url,
        source_id: stored.sourceId,
        favorite: !!channel.favorite,
      };
    } catch (err) {
      console.warn('Failed to read saved preferred version for playback:', err);
      return undefined;
    }
  }
}
