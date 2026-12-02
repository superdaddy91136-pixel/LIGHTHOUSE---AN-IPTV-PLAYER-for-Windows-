import { NgZone } from "@angular/core";
import { invoke } from "@tauri-apps/api/core";
import { Channel } from "../models/channel";
import { EPG } from "../models/epg";

export interface NowNextEpg {
  current: EPG | null;
  next: EPG | null;
}

/**
 * Concurrency-limited background EPG queue manager.
 * Prevents flooding network and CPU with 50-100 simultaneous requests.
 * Caches program info and prioritizes currently visible channels.
 */
export class EpgQueueManager {
  private static cache = new Map<number, { current: EPG | null; next: EPG | null; expiresAt: number }>();
  private static inFlight = new Map<number, Promise<EPG | null>>();
  private static activeFetches = new Map<number, Promise<NowNextEpg>>();
  private static queue: { channel: Channel; resolve: (val: EPG | null) => void; shouldFetch?: () => boolean }[] = [];
  private static activeCount = 0;

  private static timelineCache = new Map<number, { programs: EPG[]; expiresAt: number }>();
  private static timelineInFlight = new Map<number, Promise<EPG[]>>();
  private static timelineQueue: {
    channel: Channel;
    pastHours: number;
    resolve: (val: EPG[]) => void;
    shouldFetch?: () => boolean;
  }[] = [];
  private static timelineActiveCount = 0;

  private static readonly MAX_CONCURRENT = 4;
  private static readonly TIMELINE_CACHE_TTL_MS = 30 * 60 * 1000;
  private static readonly EMPTY_CACHE_TTL_MS = 10 * 60 * 1000;
  private static readonly ERROR_CACHE_TTL_MS = 20 * 1000;
  private static readonly PROGRESS_TICK_MS = 30 * 1000;
  private static isPaused = false;
  private static tickListeners = new Set<() => boolean>();
  private static tickIntervalId: ReturnType<typeof setInterval> | null = null;
  private static tickZone?: NgZone;

  static isQueuePaused(): boolean {
    return this.isPaused;
  }

  static subscribeTick(listener: () => boolean, ngZone: NgZone): () => void {
    this.tickZone = ngZone;
    this.tickListeners.add(listener);
    if (this.tickIntervalId === null) {
      ngZone.runOutsideAngular(() => {
        this.tickIntervalId = setInterval(() => this.runTick(), this.PROGRESS_TICK_MS);
      });
    }
    return () => {
      this.tickListeners.delete(listener);
      if (this.tickListeners.size === 0 && this.tickIntervalId !== null) {
        clearInterval(this.tickIntervalId);
        this.tickIntervalId = null;
      }
    };
  }

  private static runTick(): void {
    let anyChanged = false;
    for (const fn of Array.from(this.tickListeners)) {
      try {
        if (fn()) anyChanged = true;
      } catch {
        // Ignored
      }
    }
    if (anyChanged && this.tickZone) {
      this.tickZone.run(() => {});
    }
  }

  static setPaused(paused: boolean): void {
    this.isPaused = paused;
    if (paused) {
      this.clearQueue();
      this.clearTimelineQueue();
    } else {
      this.processNext();
      this.processNextTimeline();
      this.runTick();
    }
  }

  private static getCachedEntry(
    channelId: number,
  ): { current: EPG | null; next: EPG | null; expiresAt: number } | undefined {
    const entry = this.cache.get(channelId);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.cache.delete(channelId);
      return undefined;
    }
    return entry;
  }

  static getCached(channelId: number): EPG | null | undefined {
    const entry = this.getCachedEntry(channelId);
    return entry ? entry.current : undefined;
  }

  static getCachedNowNext(channelId: number): NowNextEpg | undefined {
    const entry = this.getCachedEntry(channelId);
    return entry ? { current: entry.current, next: entry.next } : undefined;
  }

  static requestEpg(channel: Channel, shouldFetch?: () => boolean): Promise<EPG | null> {
    if (!channel.id) return Promise.resolve(null);
    const cached = this.getCached(channel.id);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    if (this.isPaused) {
      return Promise.resolve(null);
    }
    if (this.inFlight.has(channel.id)) {
      return this.inFlight.get(channel.id)!;
    }

    const promise = new Promise<EPG | null>((resolve) => {
      // Preserve FIFO order so top visible channels load first without starvation
      this.queue.push({ channel, resolve, shouldFetch });
      this.processNext();
    });

    this.inFlight.set(channel.id, promise);
    return promise;
  }

  static getNowNextForChannel(channel: Channel): Promise<NowNextEpg> {
    if (!channel?.id || !channel.stream_id || channel.stream_id <= 0) {
      return Promise.resolve({ current: null, next: null });
    }
    const cached = this.getCachedEntry(channel.id);
    if (cached !== undefined) {
      return Promise.resolve({ current: cached.current, next: cached.next });
    }
    return this.fetchAndCacheEpg(channel);
  }

  private static computeNowNextEntry(
    epgList: EPG[],
    nowMs: number,
  ): { current: EPG | null; next: EPG | null; expiresAt: number } {
    const now = Math.floor(nowMs / 1000);
    const sorted = [...epgList].sort(
      (a, b) => (a.start_timestamp ?? 0) - (b.start_timestamp ?? 0),
    );
    const isCurrent = (p: EPG) =>
      p.start_timestamp != null &&
      p.stop_timestamp != null &&
      p.start_timestamp <= now &&
      now < p.stop_timestamp;
    const current =
      sorted.find((p) => p.now_playing && isCurrent(p)) ||
      sorted.find(isCurrent) ||
      null;
    const next = current
      ? sorted.find(
          (p) =>
            p !== current &&
            p.start_timestamp != null &&
            p.start_timestamp >= current.stop_timestamp,
        ) || null
      : sorted.find((p) => p.start_timestamp != null && p.start_timestamp > now) || null;

    let expiresAt: number;
    if (current) {
      const stopMs = current.stop_timestamp * 1000;
      const nextStartMs =
        next?.start_timestamp != null && next.start_timestamp > now
          ? next.start_timestamp * 1000
          : Infinity;
      expiresAt = Math.min(stopMs, nextStartMs);
    } else if (next?.start_timestamp != null) {
      expiresAt = Math.min(nowMs + this.EMPTY_CACHE_TTL_MS, next.start_timestamp * 1000);
    } else {
      expiresAt = nowMs + this.EMPTY_CACHE_TTL_MS;
    }
    return { current, next, expiresAt };
  }

  private static fetchAndCacheEpg(channel: Channel): Promise<NowNextEpg> {
    const channelId = channel.id!;
    const existing = this.activeFetches.get(channelId);
    if (existing) {
      return existing;
    }

    const fetchPromise = invoke('get_now_next_epg', { channel })
      .then((data: any): NowNextEpg => {
        const entry = this.computeNowNextEntry((data as EPG[]) || [], Date.now());
        this.cache.set(channelId, entry);
        return { current: entry.current, next: entry.next };
      })
      .catch((): NowNextEpg => {
        this.cache.set(channelId, {
          current: null,
          next: null,
          expiresAt: Date.now() + this.ERROR_CACHE_TTL_MS,
        });
        return { current: null, next: null };
      })
      .finally(() => {
        if (this.activeFetches.get(channelId) === fetchPromise) {
          this.activeFetches.delete(channelId);
        }
      });

    this.activeFetches.set(channelId, fetchPromise);
    return fetchPromise;
  }

  static getCachedTimeline(channelId: number): EPG[] | undefined {
    const entry = this.timelineCache.get(channelId);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.timelineCache.delete(channelId);
      return undefined;
    }
    return entry.programs;
  }

  static requestTimelineEpg(
    channel: Channel,
    shouldFetch?: () => boolean,
    pastHours = 12,
  ): Promise<EPG[]> {
    if (!channel?.id || !channel.stream_id || channel.stream_id <= 0) {
      return Promise.resolve([]);
    }
    const cached = this.getCachedTimeline(channel.id);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    if (this.isPaused) {
      return Promise.resolve([]);
    }
    const existing = this.timelineInFlight.get(channel.id);
    if (existing) {
      return existing;
    }

    const promise = new Promise<EPG[]>((resolve) => {
      this.timelineQueue.push({ channel, pastHours, resolve, shouldFetch });
      this.processNextTimeline();
    });

    this.timelineInFlight.set(channel.id, promise);
    return promise;
  }

  static clearTimelineQueue(): void {
    const pending = this.timelineQueue.splice(0, this.timelineQueue.length);
    for (const item of pending) {
      if (item.channel.id != null) {
        this.timelineInFlight.delete(item.channel.id);
      }
      item.resolve([]);
    }
  }

  private static fetchTimelineEpg(channel: Channel, pastHours: number): Promise<EPG[]> {
    const channelId = channel.id!;
    return invoke('get_epg_timeline', { channel, pastHours })
      .then((data: any): EPG[] => {
        const list = ((data as EPG[]) || []).filter(
          (p) =>
            p.start_timestamp != null &&
            p.stop_timestamp != null &&
            p.stop_timestamp > p.start_timestamp,
        );
        list.sort((a, b) => a.start_timestamp - b.start_timestamp);
        const nowMs = Date.now();
        const ttl = list.length > 0 ? this.TIMELINE_CACHE_TTL_MS : this.EMPTY_CACHE_TTL_MS;
        this.timelineCache.set(channelId, {
          programs: list,
          expiresAt: nowMs + ttl,
        });
        // Opportunistically warm Now/Next cache if not already populated
        if (list.length > 0 && !this.getCachedEntry(channelId)) {
          this.cache.set(channelId, this.computeNowNextEntry(list, nowMs));
        }
        return list;
      })
      .catch((): EPG[] => {
        this.timelineCache.set(channelId, {
          programs: [],
          expiresAt: Date.now() + this.ERROR_CACHE_TTL_MS,
        });
        return [];
      });
  }

  private static processNextTimeline(): void {
    if (
      this.isPaused ||
      this.timelineActiveCount >= this.MAX_CONCURRENT ||
      this.timelineQueue.length === 0
    ) {
      return;
    }

    let item = this.timelineQueue.shift();
    while (item && item.shouldFetch && !item.shouldFetch()) {
      if (item.channel.id != null) {
        this.timelineInFlight.delete(item.channel.id);
      }
      item.resolve([]);
      item = this.timelineQueue.shift();
    }
    if (!item) return;

    this.timelineActiveCount++;
    const { channel, pastHours, resolve } = item;

    this.fetchTimelineEpg(channel, pastHours)
      .then((programs) => {
        this.timelineInFlight.delete(channel.id!);
        resolve(programs);
      })
      .finally(() => {
        this.timelineActiveCount--;
        this.processNextTimeline();
      });
  }

  static clearQueue(): void {
    const pending = this.queue.splice(0, this.queue.length);
    for (const item of pending) {
      if (item.channel.id != null) {
        this.inFlight.delete(item.channel.id);
      }
      item.resolve(null);
    }
  }

  private static processNext(): void {
    if (this.isPaused || this.activeCount >= this.MAX_CONCURRENT || this.queue.length === 0) {
      return;
    }

    let item = this.queue.shift();
    while (item && item.shouldFetch && !item.shouldFetch()) {
      if (item.channel.id != null) {
        this.inFlight.delete(item.channel.id);
      }
      item.resolve(null);
      item = this.queue.shift();
    }
    if (!item) return;

    this.activeCount++;
    const { channel, resolve } = item;

    this.fetchAndCacheEpg(channel)
      .then((result) => {
        this.inFlight.delete(channel.id!);
        resolve(result.current);
      })
      .finally(() => {
        this.activeCount--;
        this.processNext();
      });
  }
}
