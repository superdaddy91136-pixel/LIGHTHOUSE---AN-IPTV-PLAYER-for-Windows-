import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  Input,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap';
import { invoke } from '@tauri-apps/api/core';
import { MemoryService } from '../memory.service';
import { Channel } from '../models/channel';
import { Filters } from '../models/filters';
import { MediaType } from '../models/mediaType';
import { SortType } from '../models/sortType';
import { Source } from '../models/source';
import {
  TmdbCreditCard,
  TmdbPersonCredit,
  TmdbPersonDetail,
} from '../models/tmdb';
import { ViewMode } from '../models/viewMode';
import { TmdbCacheService } from '../services/tmdb-cache.service';
import { TmdbConfigService } from '../services/tmdb-config.service';
import { TmdbService } from '../services/tmdb.service';
import { VersionMatchingService } from '../services/version-matching.service';
import { cleanMediaTitle, extractYear } from '../utils/media-presentation';
import { getTmdbPosterUrl, getTmdbProfileUrl } from '../utils/tmdb-image';
import {
  calculateDiceSimilarity,
  calculateTokenSimilarity,
  normalizeForComparison,
} from '../utils/tmdb-matcher';

export interface PersonMatchedWork {
  credit: TmdbPersonCredit;
  channel: Channel;
  cleanTitle: string;
  artworkUrl?: string;
  releaseYear?: string;
  isTv: boolean;
}

const PAGE_SIZE = 12;
const MATCH_CONCURRENCY = 4;

@Component({
  selector: 'app-person-detail',
  templateUrl: './person-detail.component.html',
  styleUrl: './person-detail.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PersonDetailComponent implements OnInit, OnDestroy {
  @Input() person?: TmdbCreditCard;

  personDetail?: TmdbPersonDetail;
  profilePhotoUrl?: string;
  profileBroken = false;
  isBioExpanded = false;
  isBioLong = false;

  loading = true;
  loadingMore = false;
  tmdbDisabled = false;
  errorMessage?: string;

  activeFilter: 'all' | 'movie' | 'tv' = 'all';
  matchedWorks: PersonMatchedWork[] = [];
  brokenImageIds = new Set<number>();
  skeletonPlaceholders = [1, 2, 3, 4, 5, 6];

  private allCredits: TmdbPersonCredit[] = [];
  private nextCreditIndex = 0;
  private enabledSourceIds: number[] = [];
  private seenTitleKeys = new Set<string>();
  private seenChannelIds = new Set<number>();
  private abortController?: AbortController;
  private requestSeq = 0;
  private isDestroyed = false;

  constructor(
    public activeModal: NgbActiveModal,
    private tmdbService: TmdbService,
    private tmdbCache: TmdbCacheService,
    public tmdbConfig: TmdbConfigService,
    public memory: MemoryService,
    private versionMatching: VersionMatchingService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    if (!this.person?.id) {
      this.close();
      return;
    }
    this.profilePhotoUrl = getTmdbProfileUrl(this.person.profilePath, 'h632');
    void this.loadPerson(this.person);
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    this.abortController?.abort();
  }

  get hasMoreCredits(): boolean {
    return this.nextCreditIndex < this.allCredits.length;
  }

  get movieCount(): number {
    return this.matchedWorks.filter((w) => !w.isTv).length;
  }

  get tvCount(): number {
    return this.matchedWorks.filter((w) => w.isTv).length;
  }

  get displayedWorks(): PersonMatchedWork[] {
    if (this.activeFilter === 'movie') {
      return this.matchedWorks.filter((w) => !w.isTv);
    }
    if (this.activeFilter === 'tv') {
      return this.matchedWorks.filter((w) => w.isTv);
    }
    return this.matchedWorks;
  }

  get primaryRoleLabel(): string | undefined {
    return this.person?.role || this.personDetail?.knownForDepartment;
  }

  get lifespanText(): string | undefined {
    const b = this.personDetail?.birthday;
    if (!b) return undefined;
    const bYear = b.slice(0, 4);
    const dYear = this.personDetail?.deathday?.slice(0, 4);
    return dYear ? `${bYear} – ${dYear}` : `Born ${bYear}`;
  }

  setFilter(filter: 'all' | 'movie' | 'tv'): void {
    this.activeFilter = filter;
  }

  toggleBio(): void {
    this.isBioExpanded = !this.isBioExpanded;
  }

  onProfileError(): void {
    this.profileBroken = true;
  }

  onWorkImageError(channelId?: number): void {
    if (channelId != null) {
      this.brokenImageIds.add(channelId);
    }
  }

  isWorkImageBroken(channelId?: number): boolean {
    return channelId != null && this.brokenImageIds.has(channelId);
  }

  trackByWork(_index: number, item: PersonMatchedWork): string {
    return `${item.credit.mediaType}:${item.credit.id}:${item.channel.id ?? _index}`;
  }

  openWork(work: PersonMatchedWork): void {
    this.activeModal.close({ channel: work.channel, isTv: work.isTv });
  }

  close(): void {
    this.activeModal.dismiss();
  }

  async loadMore(): Promise<void> {
    if (this.loading || this.loadingMore || !this.hasMoreCredits) return;
    const reqId = this.requestSeq;
    this.loadingMore = true;
    this.cdr.markForCheck();
    try {
      await this.matchNextBatch(reqId, PAGE_SIZE);
    } finally {
      if (reqId === this.requestSeq && !this.isDestroyed) {
        this.loadingMore = false;
        this.cdr.markForCheck();
      }
    }
  }

  private async loadPerson(person: TmdbCreditCard): Promise<void> {
    this.abortController?.abort();
    this.abortController = new AbortController();
    const reqId = ++this.requestSeq;

    this.loading = true;
    this.loadingMore = false;
    this.errorMessage = undefined;
    this.tmdbDisabled = false;
    this.matchedWorks = [];
    this.allCredits = [];
    this.nextCreditIndex = 0;
    this.seenTitleKeys.clear();
    this.seenChannelIds.clear();
    this.brokenImageIds.clear();
    this.activeFilter = 'all';
    this.isBioExpanded = false;
    this.cdr.markForCheck();

    if (!this.tmdbConfig.isEnabled()) {
      this.tmdbDisabled = true;
      this.loading = false;
      this.cdr.markForCheck();
      return;
    }

    try {
      this.enabledSourceIds = await this.getEnabledSourceIds();
      if (reqId !== this.requestSeq || this.isDestroyed) return;

      const detail = await this.tmdbService.getPersonDetails(
        person.id,
        this.abortController.signal,
      );
      if (reqId !== this.requestSeq || this.isDestroyed) return;

      if (!detail) {
        this.errorMessage = 'Could not load details from TMDB right now.';
        this.loading = false;
        this.cdr.markForCheck();
        return;
      }

      this.personDetail = detail;
      if (detail.profilePath) {
        this.profilePhotoUrl = getTmdbProfileUrl(detail.profilePath, 'h632');
        this.profileBroken = false;
      }
      this.isBioLong = !!detail.biography && detail.biography.length > 220;
      this.isBioExpanded = !this.isBioLong;

      this.allCredits = this.prioritizeCredits(detail.credits, person);
      this.nextCreditIndex = 0;

      if (this.enabledSourceIds.length > 0 && this.allCredits.length > 0) {
        await this.matchNextBatch(reqId, PAGE_SIZE);
      }
    } catch (e) {
      if (reqId !== this.requestSeq || this.isDestroyed) return;
      console.warn('Failed to load person details:', e);
      this.errorMessage = 'Failed to load filmography.';
    } finally {
      if (reqId === this.requestSeq && !this.isDestroyed) {
        this.loading = false;
        this.cdr.markForCheck();
      }
    }
  }

  private prioritizeCredits(
    credits: TmdbPersonCredit[],
    clicked: TmdbCreditCard,
  ): TmdbPersonCredit[] {
    const clickedCrew = clicked.key.startsWith('crew-');
    const clickedDirector = /director|creator/i.test(clicked.role || '');

    return [...credits].sort((a, b) => {
      const aBoost = this.getDepartmentPriority(a, clickedCrew, clickedDirector);
      const bBoost = this.getDepartmentPriority(b, clickedCrew, clickedDirector);
      if (aBoost !== bBoost) return bBoost - aBoost;
      return 0;
    });
  }

  private getDepartmentPriority(
    credit: TmdbPersonCredit,
    clickedCrew: boolean,
    clickedDirector: boolean,
  ): number {
    if (clickedCrew) {
      if (clickedDirector && /director|creator/i.test(credit.job || '')) return 2;
      if (credit.department === 'crew') return 1;
      return 0;
    }
    return credit.department === 'cast' ? 1 : 0;
  }

  private async getEnabledSourceIds(): Promise<number[]> {
    const fromMemory = Array.from(this.memory.Sources.values())
      .filter((s) => s.enabled && s.id != null)
      .map((s) => s.id!);
    if (fromMemory.length > 0) return fromMemory;

    try {
      const fetched = (await invoke('get_sources')) as Source[];
      return (fetched || [])
        .filter((s) => s.enabled && s.id != null)
        .map((s) => s.id!);
    } catch {
      return [];
    }
  }

  private async matchNextBatch(reqId: number, targetNewMatches: number): Promise<void> {
    let addedInBatch = 0;

    while (
      this.nextCreditIndex < this.allCredits.length &&
      addedInBatch < targetNewMatches
    ) {
      if (reqId !== this.requestSeq || this.isDestroyed) return;

      const chunk = this.allCredits.slice(
        this.nextCreditIndex,
        this.nextCreditIndex + MATCH_CONCURRENCY,
      );
      this.nextCreditIndex += chunk.length;

      const results = await Promise.all(
        chunk.map((credit) => this.matchCreditToCatalog(credit)),
      );
      if (reqId !== this.requestSeq || this.isDestroyed) return;

      let appendedAny = false;
      for (let i = 0; i < results.length; i++) {
        const channel = results[i];
        const credit = chunk[i];
        if (!channel || channel.id == null) continue;
        if (this.seenChannelIds.has(channel.id)) continue;

        const normKey = `${credit.mediaType}:${this.versionMatching.normalizeNumberTokens(
          normalizeForComparison(cleanMediaTitle(channel.name)),
        )}`;
        if (this.seenTitleKeys.has(normKey)) continue;

        this.seenChannelIds.add(channel.id);
        this.seenTitleKeys.add(normKey);

        this.matchedWorks = [
          ...this.matchedWorks,
          {
            credit,
            channel,
            cleanTitle: cleanMediaTitle(channel.name) || credit.title,
            artworkUrl: getTmdbPosterUrl(credit.posterPath, 'w342') || channel.image || undefined,
            releaseYear: credit.releaseYear || extractYear(channel.name),
            isTv: credit.mediaType === 'tv',
          },
        ];
        addedInBatch++;
        appendedAny = true;
      }

      if (appendedAny) {
        this.cdr.markForCheck();
      }
    }
  }

  private isEpisodeChannel(channel: Channel): boolean {
    return (
      channel.series_id != null ||
      channel.season_id != null ||
      channel.episode_num != null
    );
  }

  private async matchCreditToCatalog(credit: TmdbPersonCredit): Promise<Channel | null> {
    if (!credit.title || this.enabledSourceIds.length === 0) return null;

    const mediaType = credit.mediaType === 'tv' ? MediaType.serie : MediaType.movie;
    const query = cleanMediaTitle(credit.title);
    if (!query || query.length < 2) return null;

    const cachedByTmdb = await this.tmdbCache.getEnrichmentsByTmdbId(credit.id);
    const cachedIds = new Set(
      cachedByTmdb
        .filter((e) => e.mediaType === credit.mediaType && e.providerItemId != null)
        .map((e) => e.providerItemId!),
    );

    const filters: Filters = {
      source_ids: this.enabledSourceIds,
      media_types: [mediaType],
      view_type: ViewMode.All,
      page: 1,
      query,
      sort: SortType.alphabeticalAscending,
      use_keywords: false,
    };

    let candidates: Channel[] = [];
    try {
      candidates = ((await invoke('search', { filters })) as Channel[]) || [];
    } catch {
      return null;
    }

    const validCandidates = candidates.filter(
      (c) =>
        c &&
        c.id != null &&
        !c.hidden &&
        !this.isEpisodeChannel(c) &&
        c.media_type === mediaType &&
        !this.versionMatching.isHiddenTitleOrGroup?.(c),
    );
    if (validCandidates.length === 0) return null;

    if (cachedIds.size > 0) {
      const exactCached = validCandidates.find((c) => cachedIds.has(c.id!));
      if (exactCached) return exactCached;
    }

    const targetNorm = this.versionMatching.normalizeNumberTokens(
      normalizeForComparison(credit.title),
    );
    const origNorm = credit.originalTitle
      ? this.versionMatching.normalizeNumberTokens(normalizeForComparison(credit.originalTitle))
      : '';
    const targetYear = credit.releaseYear ? parseInt(credit.releaseYear, 10) : undefined;

    let best: Channel | null = null;
    let bestScore = 0;

    for (const cand of validCandidates) {
      const candClean = cleanMediaTitle(cand.name);
      const candNorm = this.versionMatching.normalizeNumberTokens(
        normalizeForComparison(candClean),
      );
      if (!candNorm) continue;

      let titleSim = Math.max(
        calculateDiceSimilarity(candNorm, targetNorm),
        calculateTokenSimilarity(candNorm, targetNorm),
      );
      if (origNorm && origNorm !== targetNorm) {
        titleSim = Math.max(
          titleSim,
          calculateDiceSimilarity(candNorm, origNorm),
          calculateTokenSimilarity(candNorm, origNorm),
        );
      }

      if (candNorm === targetNorm || (origNorm && candNorm === origNorm)) {
        titleSim = 1;
      }

      if (titleSim < 0.86) continue;

      let score = titleSim;
      const candYearStr = extractYear(cand.name);
      if (targetYear && candYearStr) {
        const candYear = parseInt(candYearStr, 10);
        const yearDiff = Math.abs(targetYear - candYear);
        if (yearDiff === 0) {
          score += 0.15;
        } else if (yearDiff === 1) {
          score += 0.05;
        } else if (yearDiff >= 3) {
          continue;
        }
      } else if (titleSim < 0.94) {
        continue;
      }

      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    return best;
  }
}
