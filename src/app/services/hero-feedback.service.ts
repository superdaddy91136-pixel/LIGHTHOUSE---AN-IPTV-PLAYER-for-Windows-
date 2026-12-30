import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { Channel } from '../models/channel';
import { MediaType } from '../models/mediaType';
import { TmdbMediaEnrichment } from '../models/tmdb';

export type HeroFeedbackState = 'up' | 'down';

export interface HeroFeedbackEntry {
  state: HeroFeedbackState;
  updatedAt: number;
}

export interface HeroFeedbackCounts {
  total: number;
  up: number;
  down: number;
}

const HERO_FEEDBACK_STORAGE_KEY = 'lighthouse_hero_feedback';
const MAX_FEEDBACK_ENTRIES = 500;

@Injectable({
  providedIn: 'root',
})
export class HeroFeedbackService {
  private entries: Record<string, HeroFeedbackEntry> = {};
  private countsSubject = new BehaviorSubject<HeroFeedbackCounts>({ total: 0, up: 0, down: 0 });
  public counts$: Observable<HeroFeedbackCounts> = this.countsSubject.asObservable();

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const raw = localStorage.getItem(HERO_FEEDBACK_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

      const cleaned: Record<string, HeroFeedbackEntry> = {};
      for (const [key, val] of Object.entries(parsed)) {
        if (!val || typeof val !== 'object') continue;
        const entry = val as Partial<HeroFeedbackEntry>;
        if (entry.state !== 'up' && entry.state !== 'down') continue;
        cleaned[key] = {
          state: entry.state,
          updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : 0,
        };
      }
      this.entries = cleaned;
      this.emitCounts();
    } catch {
      this.entries = {};
    }
  }

  private persist(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const allKeys = Object.keys(this.entries);
      if (allKeys.length > MAX_FEEDBACK_ENTRIES) {
        allKeys.sort((a, b) => (this.entries[b]?.updatedAt || 0) - (this.entries[a]?.updatedAt || 0));
        const pruned: Record<string, HeroFeedbackEntry> = {};
        for (const k of allKeys.slice(0, MAX_FEEDBACK_ENTRIES)) {
          pruned[k] = this.entries[k];
        }
        this.entries = pruned;
      }
      localStorage.setItem(HERO_FEEDBACK_STORAGE_KEY, JSON.stringify(this.entries));
    } catch {
      // ignore storage quota errors
    }
    this.emitCounts();
  }

  private emitCounts(): void {
    this.countsSubject.next(this.getCounts());
  }

  public buildKeys(channel?: Channel | null, enrichment?: TmdbMediaEnrichment | null): string[] {
    if (!channel) return [];
    const keys: string[] = [];
    const media = channel.media_type === MediaType.serie ? 'tv' : 'movie';

    const tmdbId = enrichment?.tmdbId;
    if (typeof tmdbId === 'number' && Number.isFinite(tmdbId) && tmdbId > 0) {
      keys.push(`tmdb:${media}:${tmdbId}`);
    }

    const rawTitle = enrichment?.matchedTitle || channel.name || '';
    const cleanTitle = rawTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const year = String(enrichment?.releaseYear || '').trim();
    if (cleanTitle) {
      keys.push(`title:${media}:${cleanTitle}:${year}`);
    }

    if (keys.length === 0 && channel.id != null && channel.id > 0) {
      keys.push(`ch:${channel.id}`);
    }

    return keys;
  }

  public getState(channel?: Channel | null, enrichment?: TmdbMediaEnrichment | null): HeroFeedbackState | null {
    const keys = this.buildKeys(channel, enrichment);
    for (const key of keys) {
      const entry = this.entries[key];
      if (entry?.state === 'up' || entry?.state === 'down') {
        return entry.state;
      }
    }
    return null;
  }

  public toggle(
    channel: Channel | null | undefined,
    enrichment: TmdbMediaEnrichment | null | undefined,
    target: HeroFeedbackState,
  ): HeroFeedbackState | null {
    const keys = this.buildKeys(channel, enrichment);
    if (keys.length === 0) return null;

    const current = this.getState(channel, enrichment);
    for (const key of keys) {
      delete this.entries[key];
    }

    if (current === target) {
      this.persist();
      return null;
    }

    this.entries[keys[0]] = {
      state: target,
      updatedAt: Date.now(),
    };
    this.persist();
    return target;
  }

  public getCounts(): HeroFeedbackCounts {
    let up = 0;
    let down = 0;
    for (const entry of Object.values(this.entries)) {
      if (entry.state === 'up') up++;
      else if (entry.state === 'down') down++;
    }
    return { total: up + down, up, down };
  }

  public clear(): void {
    this.entries = {};
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.removeItem(HERO_FEEDBACK_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    this.emitCounts();
  }
}
