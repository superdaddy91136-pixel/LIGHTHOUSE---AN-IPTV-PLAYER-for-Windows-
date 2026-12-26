import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  NgZone,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { invoke } from '@tauri-apps/api/core';
import { fromEvent, Subject, Subscription } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { EpgModalComponent } from '../../epg-modal/epg-modal.component';
import { ErrorService } from '../../error.service';
import { MemoryService } from '../../memory.service';
import { Channel } from '../../models/channel';
import { EPG } from '../../models/epg';
import { EPGNotify } from '../../models/epgNotify';
import { MediaType } from '../../models/mediaType';
import { EmbeddedPlayerService } from '../../services/embedded-player.service';
import { EpgQueueManager } from '../../services/epg-queue-manager';
import { cleanMediaTitle } from '../../utils/media-presentation';

export type TimelineZoomLevel = 'compact' | 'normal' | 'expanded';

interface TimeTick {
  ts: number;
  leftPx: number;
  label: string;
  dayLabel?: string;
  isHour: boolean;
}

export interface TimelineProgramBlock {
  epg: EPG;
  leftPx: number;
  widthPx: number;
  timeLabel: string;
  durationLabel: string;
  isLive: boolean;
  isPast: boolean;
  isFuture: boolean;
  progressPct: number;
}

export interface TimelineRow {
  channel: Channel;
  channelId: number;
  isPinned: boolean;
  cleanName: string;
  initials: string;
  canEpg: boolean;
}

@Component({
  selector: 'app-live-epg-timeline',
  templateUrl: './live-epg-timeline.component.html',
  styleUrl: './live-epg-timeline.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LiveEpgTimelineComponent
  implements OnInit, AfterViewInit, OnChanges, OnDestroy
{
  @Input() pinnedChannels: Channel[] = [];
  @Input() channels: Channel[] = [];
  @Input() highlightedChannelId?: number;
  @Input() startingPlayChannelId?: number;
  @Input() loading = false;
  @Input() reachedMax = true;
  @Input() emptyMessage = 'No channels found';

  @Output() channelPlay = new EventEmitter<Channel>();
  @Output() loadMore = new EventEmitter<void>();

  @ViewChild('scrollViewport') scrollViewport?: ElementRef<HTMLDivElement>;

  readonly ROW_HEIGHT = 64;
  readonly SIDEBAR_WIDTH = 224;
  readonly BUFFER_ROWS = 6;
  readonly WINDOW_HOURS_BEFORE = 6;
  readonly WINDOW_HOURS_TOTAL = 30;

  zoomLevel: TimelineZoomLevel = 'normal';
  private readonly zoomPxPerMin: Record<TimelineZoomLevel, number> = {
    compact: 3,
    normal: 4.5,
    expanded: 6.5,
  };

  windowStartSec = 0;
  windowEndSec = 0;
  timelineWidthPx = 0;
  timeTicks: TimeTick[] = [];

  playheadLeftPx = 0;
  playheadVisible = false;
  playheadTimeLabel = '';
  activeDateLabel = '';

  allRows: TimelineRow[] = [];
  visibleRows: TimelineRow[] = [];
  startIndex = 0;
  endIndex = 0;
  totalBodyHeightPx = 0;

  selectedProgram: {
    row: TimelineRow;
    block: TimelineProgramBlock;
  } | null = null;
  reminderBusy = false;
  catchupBusy = false;

  private rawSchedules = new Map<number, EPG[]>();
  private blocksByChannel = new Map<number, TimelineProgramBlock[]>();
  private loadingChannelIds = new Set<number>();
  private loadedChannelIds = new Set<number>();
  private visibleChannelIds = new Set<number>();

  private isDestroyed = false;
  private hasInitialCentered = false;
  private destroy$ = new Subject<void>();
  private scrollSub?: Subscription;
  private resizeSub?: Subscription;
  private fetchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubEpgTick?: () => void;

  constructor(
    public memory: MemoryService,
    private embeddedPlayer: EmbeddedPlayerService,
    private error: ErrorService,
    private modal: NgbModal,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef,
  ) {}

  get pxPerMin(): number {
    return this.zoomPxPerMin[this.zoomLevel];
  }

  get pxPerSec(): number {
    return this.pxPerMin / 60;
  }

  get activePlayingChannelId(): number | undefined {
    return this.highlightedChannelId;
  }

  ngOnInit(): void {
    const savedZoom = localStorage.getItem('lighthouse_epg_zoom') as TimelineZoomLevel | null;
    if (savedZoom && this.zoomPxPerMin[savedZoom]) {
      this.zoomLevel = savedZoom;
    }

    this.initWindowAroundNow();
    this.unsubEpgTick = EpgQueueManager.subscribeTick(
      () => this.onProgressTick(),
      this.ngZone,
    );

    if (this.memory.Watched_epgs.size === 0) {
      this.memory.get_epg_ids().catch(() => {});
    }
  }

  ngAfterViewInit(): void {
    this.setupScrollAndResizeListeners();
    this.recomputeVirtualWindow(true);
    setTimeout(() => {
      if (!this.isDestroyed && !this.hasInitialCentered) {
        this.scrollToNow(false);
        this.hasInitialCentered = true;
      }
    }, 0);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['pinnedChannels'] || changes['channels']) {
      this.rebuildRows();
      this.recomputeVirtualWindow(true);
      this.scheduleVisibleFetches(30);
    }
    if (changes['highlightedChannelId'] && this.highlightedChannelId != null) {
      this.scrollToChannelId(this.highlightedChannelId);
    }
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    this.destroy$.next();
    this.destroy$.complete();
    this.scrollSub?.unsubscribe();
    this.resizeSub?.unsubscribe();
    if (this.fetchDebounceTimer !== null) {
      clearTimeout(this.fetchDebounceTimer);
      this.fetchDebounceTimer = null;
    }
    if (this.unsubEpgTick) {
      this.unsubEpgTick();
      this.unsubEpgTick = undefined;
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.selectedProgram) {
      this.closeProgramDetail();
    }
  }

  private initWindowAroundNow(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const currentHourSec = Math.floor(nowSec / 3600) * 3600;
    this.setWindowStart(currentHourSec - this.WINDOW_HOURS_BEFORE * 3600);
  }

  private setWindowStart(startSec: number): void {
    this.windowStartSec = startSec;
    this.windowEndSec = startSec + this.WINDOW_HOURS_TOTAL * 3600;
    this.rebuildTimeAxis();
    this.rebuildAllCachedBlocks();
  }

  private rebuildTimeAxis(): void {
    const totalSec = this.windowEndSec - this.windowStartSec;
    this.timelineWidthPx = Math.round(totalSec * this.pxPerSec);

    const ticks: TimeTick[] = [];
    let prevDayKey = '';
    for (let ts = this.windowStartSec; ts <= this.windowEndSec; ts += 1800) {
      const d = new Date(ts * 1000);
      const isHour = d.getMinutes() === 0;
      const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let dayLabel: string | undefined;
      if (dayKey !== prevDayKey) {
        dayLabel = this.formatDayShort(d);
        prevDayKey = dayKey;
      }
      ticks.push({
        ts,
        leftPx: Math.round((ts - this.windowStartSec) * this.pxPerSec),
        label: this.formatTime(ts),
        dayLabel,
        isHour,
      });
    }
    this.timeTicks = ticks;
    this.updatePlayhead();
    this.updateActiveDateLabel();
  }

  private updatePlayhead(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= this.windowStartSec && nowSec <= this.windowEndSec) {
      this.playheadVisible = true;
      this.playheadLeftPx = Math.round((nowSec - this.windowStartSec) * this.pxPerSec);
      this.playheadTimeLabel = this.formatTime(nowSec);
    } else {
      this.playheadVisible = false;
      this.playheadTimeLabel = '';
    }
  }

  private updateActiveDateLabel(): void {
    const el = this.scrollViewport?.nativeElement;
    const centerPx = el
      ? el.scrollLeft + Math.max(0, (el.clientWidth - this.SIDEBAR_WIDTH) / 2)
      : (this.playheadVisible ? this.playheadLeftPx : 0);
    const centerTs = this.windowStartSec + Math.round(centerPx / this.pxPerSec);
    const d = new Date(centerTs * 1000);
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);

    if (this.isSameDay(d, today)) {
      this.activeDateLabel = 'Today';
    } else if (this.isSameDay(d, tomorrow)) {
      this.activeDateLabel = 'Tomorrow';
    } else if (this.isSameDay(d, yesterday)) {
      this.activeDateLabel = 'Yesterday';
    } else {
      this.activeDateLabel = this.formatDayShort(d);
    }
  }

  private rebuildRows(): void {
    const seen = new Set<number>();
    const rows: TimelineRow[] = [];

    const pushChannel = (channel: Channel, isPinned: boolean) => {
      if (channel.id == null || seen.has(channel.id)) return;
      seen.add(channel.id);
      const cleanName = cleanMediaTitle(channel.name || '') || channel.name || 'Channel';
      const canEpg =
        !!channel.stream_id &&
        channel.stream_id > 0 &&
        !this.memory.CustomSourceIds?.has(channel.source_id!) &&
        this.memory.XtreamSourceIds.has(channel.source_id!);

      rows.push({
        channel,
        channelId: channel.id,
        isPinned,
        cleanName,
        initials: this.computeInitials(cleanName),
        canEpg,
      });

      if (canEpg && !this.rawSchedules.has(channel.id)) {
        const cached = EpgQueueManager.getCachedTimeline(channel.id);
        if (cached !== undefined) {
          this.rawSchedules.set(channel.id, cached);
          this.loadedChannelIds.add(channel.id);
          this.blocksByChannel.set(channel.id, this.buildBlocksForSchedule(cached));
        }
      }
    };

    for (const c of this.pinnedChannels || []) {
      pushChannel(c, true);
    }
    for (const c of this.channels || []) {
      pushChannel(c, false);
    }

    this.allRows = rows;
    this.totalBodyHeightPx = rows.length * this.ROW_HEIGHT;
  }

  private setupScrollAndResizeListeners(): void {
    const viewport = this.scrollViewport?.nativeElement;
    if (!viewport) return;

    this.scrollSub?.unsubscribe();
    this.resizeSub?.unsubscribe();

    this.ngZone.runOutsideAngular(() => {
      let rafId: number | null = null;
      this.scrollSub = fromEvent(viewport, 'scroll')
        .pipe(takeUntil(this.destroy$))
        .subscribe(() => {
          if (rafId !== null) return;
          rafId = requestAnimationFrame(() => {
            rafId = null;
            this.handleViewportScroll();
          });
        });

      this.resizeSub = fromEvent(window, 'resize')
        .pipe(takeUntil(this.destroy$))
        .subscribe(() => {
          this.ngZone.run(() => {
            this.recomputeVirtualWindow(true);
            this.cdr.markForCheck();
          });
        });
    });
  }

  private handleViewportScroll(): void {
    const viewport = this.scrollViewport?.nativeElement;
    if (!viewport || this.isDestroyed) return;

    const prevDate = this.activeDateLabel;
    this.updateActiveDateLabel();
    const dateChanged = prevDate !== this.activeDateLabel;

    const rangeChanged = this.recomputeVirtualWindow(false);

    if (
      !this.loading &&
      !this.reachedMax &&
      viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - this.ROW_HEIGHT * 6
    ) {
      this.ngZone.run(() => {
        this.loadMore.emit();
      });
    }

    if (rangeChanged || dateChanged) {
      this.ngZone.run(() => {
        this.cdr.markForCheck();
      });
    }

    if (rangeChanged) {
      this.scheduleVisibleFetches(80);
    }
  }

  private recomputeVirtualWindow(forceSliceUpdate: boolean): boolean {
    const viewport = this.scrollViewport?.nativeElement;
    const scrollTop = viewport?.scrollTop ?? 0;
    const clientHeight = viewport?.clientHeight || 640;

    const nextStart = Math.max(
      0,
      Math.floor(scrollTop / this.ROW_HEIGHT) - this.BUFFER_ROWS,
    );
    const nextEnd = Math.min(
      this.allRows.length,
      Math.ceil((scrollTop + clientHeight) / this.ROW_HEIGHT) + this.BUFFER_ROWS,
    );

    const changed =
      forceSliceUpdate || nextStart !== this.startIndex || nextEnd !== this.endIndex;
    if (!changed) return false;

    this.startIndex = nextStart;
    this.endIndex = nextEnd;
    this.visibleRows = this.allRows.slice(nextStart, nextEnd);
    this.visibleChannelIds = new Set(this.visibleRows.map((r) => r.channelId));
    return true;
  }

  private scheduleVisibleFetches(delayMs: number): void {
    if (this.fetchDebounceTimer !== null) {
      clearTimeout(this.fetchDebounceTimer);
    }
    this.fetchDebounceTimer = setTimeout(() => {
      this.fetchDebounceTimer = null;
      if (!this.isDestroyed) {
        this.fetchVisibleChannelEpgs();
      }
    }, delayMs);
  }

  private fetchVisibleChannelEpgs(): void {
    if (EpgQueueManager.isQueuePaused()) return;

    for (const row of this.visibleRows) {
      if (!row.canEpg) continue;
      const id = row.channelId;

      if (this.rawSchedules.has(id)) continue;

      const cached = EpgQueueManager.getCachedTimeline(id);
      if (cached !== undefined) {
        this.rawSchedules.set(id, cached);
        this.loadedChannelIds.add(id);
        this.blocksByChannel.set(id, this.buildBlocksForSchedule(cached));
        this.cdr.markForCheck();
        continue;
      }

      if (this.loadingChannelIds.has(id)) continue;
      this.loadingChannelIds.add(id);
      this.cdr.markForCheck();

      EpgQueueManager.requestTimelineEpg(
        row.channel,
        () => !this.isDestroyed && this.visibleChannelIds.has(id),
        12,
      )
        .then((programs) => {
          this.ngZone.run(() => {
            this.loadingChannelIds.delete(id);
            // If aborted off-screen before fetch, only mark loaded if cached
            const cachedAfter = EpgQueueManager.getCachedTimeline(id);
            if (cachedAfter !== undefined) {
              this.rawSchedules.set(id, cachedAfter);
              this.loadedChannelIds.add(id);
              this.blocksByChannel.set(id, this.buildBlocksForSchedule(cachedAfter));
            } else if (programs.length > 0) {
              this.rawSchedules.set(id, programs);
              this.loadedChannelIds.add(id);
              this.blocksByChannel.set(id, this.buildBlocksForSchedule(programs));
            }
            this.cdr.markForCheck();
          });
        })
        .catch(() => {
          this.ngZone.run(() => {
            this.loadingChannelIds.delete(id);
            this.cdr.markForCheck();
          });
        });
    }
  }

  private onProgressTick(): boolean {
    if (this.isDestroyed) return false;
    this.updatePlayhead();
    this.rebuildAllCachedBlocks();
    this.cdr.markForCheck();
    return true;
  }

  private rebuildAllCachedBlocks(): void {
    for (const [channelId, programs] of this.rawSchedules.entries()) {
      this.blocksByChannel.set(channelId, this.buildBlocksForSchedule(programs));
    }
  }

  private resolveNonOverlappingPrograms(programs: EPG[]): Array<{
    epg: EPG;
    displayStart: number;
    displayStop: number;
  }> {
    const valid = programs
      .filter(
        (epg) =>
          epg &&
          epg.stop_timestamp > epg.start_timestamp &&
          epg.stop_timestamp > this.windowStartSec &&
          epg.start_timestamp < this.windowEndSec,
      )
      .slice()
      .sort((a, b) => {
        if (a.start_timestamp !== b.start_timestamp) {
          return a.start_timestamp - b.start_timestamp;
        }
        // Prefer the provider-flagged live show, then richer metadata
        if (!!a.now_playing !== !!b.now_playing) {
          return a.now_playing ? -1 : 1;
        }
        const aDesc = a.description?.trim().length || 0;
        const bDesc = b.description?.trim().length || 0;
        if (aDesc !== bDesc) return bDesc - aDesc;
        return b.stop_timestamp - a.stop_timestamp;
      });

    const resolved: Array<{ epg: EPG; displayStart: number; displayStop: number }> = [];

    for (const curr of valid) {
      let start = curr.start_timestamp;
      const stop = curr.stop_timestamp;

      if (resolved.length === 0) {
        resolved.push({ epg: curr, displayStart: start, displayStop: stop });
        continue;
      }

      const prev = resolved[resolved.length - 1];

      // Exact/near-identical duplicate start time (within 60s): keep the better listing
      if (Math.abs(start - prev.displayStart) <= 60) {
        const currBetter =
          (!!curr.now_playing && !prev.epg.now_playing) ||
          (!!curr.now_playing === !!prev.epg.now_playing &&
            (curr.description?.trim().length || 0) > (prev.epg.description?.trim().length || 0));
        if (currBetter) {
          resolved[resolved.length - 1] = { epg: curr, displayStart: start, displayStop: stop };
        }
        continue;
      }

      // No overlap
      if (start >= prev.displayStop) {
        resolved.push({ epg: curr, displayStart: start, displayStop: stop });
        continue;
      }

      // Partial or full overlap: honor now_playing when only one entry is flagged live
      if (curr.now_playing && !prev.epg.now_playing) {
        prev.displayStop = start;
        if (prev.displayStop <= prev.displayStart) {
          resolved.pop();
        }
        resolved.push({ epg: curr, displayStart: start, displayStop: stop });
      } else if (prev.epg.now_playing && !curr.now_playing) {
        start = prev.displayStop;
        if (stop > start) {
          resolved.push({ epg: curr, displayStart: start, displayStop: stop });
        }
      } else {
        // Default: trim the earlier show at the next show's start so both stay legible without overlap
        prev.displayStop = start;
        if (prev.displayStop <= prev.displayStart) {
          resolved.pop();
        }
        resolved.push({ epg: curr, displayStart: start, displayStop: stop });
      }
    }

    return resolved;
  }

  private buildBlocksForSchedule(programs: EPG[]): TimelineProgramBlock[] {
    const nowSec = Math.floor(Date.now() / 1000);
    const out: TimelineProgramBlock[] = [];
    const normalized = this.resolveNonOverlappingPrograms(programs);
    let minNextLeftPx = 0;

    for (const item of normalized) {
      const { epg, displayStart, displayStop } = item;
      const clampedStart = Math.max(displayStart, this.windowStartSec);
      const clampedStop = Math.min(displayStop, this.windowEndSec);
      let leftPx = Math.round((clampedStart - this.windowStartSec) * this.pxPerSec);
      let rightPx = Math.round((clampedStop - this.windowStartSec) * this.pxPerSec);
      if (leftPx < minNextLeftPx) {
        leftPx = minNextLeftPx;
      }
      const rawWidth = rightPx - leftPx;
      if (rawWidth < 2) continue;
      minNextLeftPx = rightPx;

      const isLive = displayStart <= nowSec && nowSec < displayStop;
      const isPast = displayStop <= nowSec;
      const isFuture = displayStart > nowSec;
      let progressPct = 0;
      if (isLive && displayStop > displayStart) {
        progressPct = Math.min(
          100,
          Math.max(
            0,
            Math.round(((nowSec - displayStart) / (displayStop - displayStart)) * 100),
          ),
        );
      }

      const durationMin = Math.max(1, Math.round((displayStop - displayStart) / 60));
      out.push({
        epg,
        leftPx,
        widthPx: rawWidth,
        timeLabel: `${this.formatTime(displayStart)} – ${this.formatTime(displayStop)}`,
        durationLabel:
          durationMin >= 60
            ? `${Math.floor(durationMin / 60)}h ${durationMin % 60 > 0 ? `${durationMin % 60}m` : ''}`.trim()
            : `${durationMin}m`,
        isLive,
        isPast,
        isFuture,
        progressPct,
      });
    }

    return out;
  }

  getRowBlocks(channelId: number): TimelineProgramBlock[] {
    return this.blocksByChannel.get(channelId) || [];
  }

  isRowLoading(channelId: number): boolean {
    return this.loadingChannelIds.has(channelId);
  }

  isRowLoaded(channelId: number): boolean {
    return this.loadedChannelIds.has(channelId);
  }

  isReminded(epgId: string): boolean {
    return !!epgId && this.memory.Watched_epgs.has(epgId);
  }

  setZoom(level: TimelineZoomLevel): void {
    if (this.zoomLevel === level) return;
    const viewport = this.scrollViewport?.nativeElement;
    let centerTs = Math.floor(Date.now() / 1000);
    if (viewport) {
      const visibleTrackWidth = Math.max(0, viewport.clientWidth - this.SIDEBAR_WIDTH);
      const centerPx = viewport.scrollLeft + visibleTrackWidth / 2;
      centerTs = this.windowStartSec + Math.round(centerPx / this.pxPerSec);
    }

    this.zoomLevel = level;
    localStorage.setItem('lighthouse_epg_zoom', level);
    this.rebuildTimeAxis();
    this.rebuildAllCachedBlocks();
    this.cdr.markForCheck();

    setTimeout(() => {
      if (viewport && !this.isDestroyed) {
        const visibleTrackWidth = Math.max(0, viewport.clientWidth - this.SIDEBAR_WIDTH);
        const targetScrollLeft = Math.max(
          0,
          Math.round((centerTs - this.windowStartSec) * this.pxPerSec - visibleTrackWidth / 2),
        );
        viewport.scrollTo({ left: targetScrollLeft, behavior: 'auto' });
      }
    }, 0);
  }

  shiftWindow(hoursDelta: number): void {
    const viewport = this.scrollViewport?.nativeElement;
    if (!viewport) return;

    const targetLeft = viewport.scrollLeft + hoursDelta * 3600 * this.pxPerSec;
    const maxScrollLeft = Math.max(0, this.timelineWidthPx - (viewport.clientWidth - this.SIDEBAR_WIDTH));

    if (targetLeft < 0 || targetLeft > maxScrollLeft) {
      const shiftedStart = this.windowStartSec + hoursDelta * 3600;
      this.setWindowStart(shiftedStart);
      this.cdr.markForCheck();
      return;
    }

    viewport.scrollTo({
      left: Math.max(0, Math.min(maxScrollLeft, targetLeft)),
      behavior: 'smooth',
    });
  }

  scrollToNow(smooth = true): void {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec < this.windowStartSec + 3600 || nowSec > this.windowEndSec - 3600) {
      this.initWindowAroundNow();
      this.cdr.markForCheck();
    }

    setTimeout(() => {
      const viewport = this.scrollViewport?.nativeElement;
      if (!viewport || this.isDestroyed) return;
      const trackViewportW = Math.max(0, viewport.clientWidth - this.SIDEBAR_WIDTH);
      const targetLeft = Math.max(0, this.playheadLeftPx - trackViewportW * 0.28);
      viewport.scrollTo({
        left: targetLeft,
        behavior: smooth ? 'smooth' : 'auto',
      });
    }, 0);
  }

  scrollToChannelId(channelId: number): void {
    const idx = this.allRows.findIndex((r) => r.channelId === channelId);
    if (idx === -1) return;
    const viewport = this.scrollViewport?.nativeElement;
    if (!viewport) return;
    const targetTop = Math.max(0, idx * this.ROW_HEIGHT - viewport.clientHeight / 2 + this.ROW_HEIGHT / 2);
    viewport.scrollTo({ top: targetTop, behavior: 'smooth' });
  }

  onTimelineWheel(event: WheelEvent): void {
    if (!event.shiftKey) return;
    const viewport = this.scrollViewport?.nativeElement;
    if (!viewport) return;
    event.preventDefault();
    viewport.scrollLeft += event.deltaY;
  }

  onChannelRowClick(row: TimelineRow, event: Event): void {
    event.stopPropagation();
    this.channelPlay.emit(row.channel);
  }

  onChannelRowContextMenu(row: TimelineRow, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.openFullEpgModal(row.channel);
  }

  onProgramClick(row: TimelineRow, block: TimelineProgramBlock, event: Event): void {
    event.stopPropagation();
    if (block.isLive) {
      this.channelPlay.emit(row.channel);
      return;
    }
    this.selectedProgram = { row, block };
    this.cdr.markForCheck();
  }

  onProgramInfoClick(row: TimelineRow, block: TimelineProgramBlock, event: Event): void {
    event.stopPropagation();
    this.selectedProgram = { row, block };
    this.cdr.markForCheck();
  }

  onProgramContextMenu(row: TimelineRow, block: TimelineProgramBlock, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.selectedProgram = { row, block };
    this.cdr.markForCheck();
  }

  closeProgramDetail(): void {
    this.selectedProgram = null;
    this.cdr.markForCheck();
  }

  watchChannelFromDetail(): void {
    if (!this.selectedProgram) return;
    const channel = this.selectedProgram.row.channel;
    this.closeProgramDetail();
    this.channelPlay.emit(channel);
  }

  async toggleReminderFromDetail(): Promise<void> {
    if (!this.selectedProgram || this.reminderBusy || this.memory.LoadingNotification) return;
    const { row, block } = this.selectedProgram;
    const epg = block.epg;
    if (!epg.epg_id) return;

    this.reminderBusy = true;
    this.memory.LoadingNotification = true;
    this.cdr.markForCheck();
    try {
      if (!this.isReminded(epg.epg_id)) {
        const notify: EPGNotify = {
          epg_id: epg.epg_id,
          channel_name: row.channel.name || row.cleanName,
          title: epg.title,
          start_timestamp: epg.start_timestamp,
        };
        await invoke('add_epg', { epg: notify });
        this.error.success('Added notification successfully');
      } else {
        await invoke('remove_epg', { epgId: epg.epg_id });
        this.error.success('Removed notification successfully');
      }
      await this.memory.get_epg_ids();
    } catch (e) {
      this.error.handleError(e);
    } finally {
      this.reminderBusy = false;
      this.memory.LoadingNotification = false;
      this.cdr.markForCheck();
    }
  }

  async watchCatchupFromDetail(): Promise<void> {
    if (!this.selectedProgram || this.catchupBusy) return;
    const { row, block } = this.selectedProgram;
    if (!block.epg.has_archive || !block.epg.timeshift_url) return;

    this.catchupBusy = true;
    this.cdr.markForCheck();
    const catchupChannel: Channel = {
      id: -1,
      url: block.epg.timeshift_url,
      name: block.epg.title,
      media_type: MediaType.movie,
      favorite: false,
      source_id: row.channel.source_id,
    };

    try {
      this.closeProgramDetail();
      await this.embeddedPlayer.startPlayer(
        catchupChannel,
        this.embeddedPlayer.resolveVideoCanvasId(),
        {
          title: cleanMediaTitle(block.epg.title || 'Catchup'),
          mode: 'movie',
        },
      );
    } catch (e) {
      console.error(e);
      this.error.handleError(e);
    } finally {
      this.catchupBusy = false;
      this.cdr.markForCheck();
    }
  }

  async openFullEpgModal(channel: Channel): Promise<void> {
    if (
      !channel.stream_id ||
      this.memory.CustomSourceIds?.has(channel.source_id!) ||
      !this.memory.XtreamSourceIds.has(channel.source_id!)
    ) {
      return;
    }
    try {
      const data: EPG[] = await invoke('get_epg', { channel });
      if (!data || data.length === 0) {
        this.error.handleError('No EPG data for this channel', 'No EPG data for this channel');
        return;
      }
      this.memory.ModalRef = this.modal.open(EpgModalComponent, {
        backdrop: 'static',
        size: 'xl',
        keyboard: false,
      });
      this.memory.ModalRef.result.then(() => (this.memory.ModalRef = undefined)).catch(() => {});
      this.memory.ModalRef.componentInstance.epg = data;
      this.memory.ModalRef.componentInstance.name = channel.name;
      this.memory.ModalRef.componentInstance.channelId = channel.id;
      this.memory.ModalRef.componentInstance.sourceId = channel.source_id;
    } catch (e) {
      this.error.handleError(
        e,
        'Missing stream id. Please refresh your sources (Settings -> Refresh All) to enable the EPG feature',
      );
    }
  }

  onLogoError(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (img) {
      img.style.display = 'none';
    }
  }

  trackRowById(_index: number, row: TimelineRow): number {
    return row.channelId;
  }

  trackTickByTs(_index: number, tick: TimeTick): number {
    return tick.ts;
  }

  trackBlockByKey(_index: number, block: TimelineProgramBlock): string {
    return `${block.epg.epg_id}_${block.epg.start_timestamp}_${block.epg.stop_timestamp}`;
  }

  private computeInitials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return 'TV';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase();
  }

  private formatTime(tsSec: number): string {
    const d = new Date(tsSec * 1000);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  private formatDayShort(d: Date): string {
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }

  private isSameDay(a: Date, b: Date): boolean {
    return (
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate()
    );
  }
}
