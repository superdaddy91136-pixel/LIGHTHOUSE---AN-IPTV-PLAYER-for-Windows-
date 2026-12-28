import { Directive, ElementRef, NgZone, OnDestroy, OnInit } from '@angular/core';

@Directive({
  selector: '[appDragScroll], .row-track, .cast-track, .season-selector-track'
})
export class DragScrollDirective implements OnInit, OnDestroy {
  private el: HTMLElement;
  private isDown = false;
  private activePointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private startScrollLeft = 0;
  private draggedPastThreshold = false;
  private hasPointerCapture = false;
  private clearThresholdTimer: any = null;
  private dragRafId: number | null = null;
  private momentumRafId: number | null = null;
  private pendingScrollLeft: number | null = null;
  private velocitySamples: { x: number; t: number }[] = [];
  private readonly DRAG_THRESHOLD = 6;
  private readonly VELOCITY_WINDOW_MS = 90;
  private readonly MAX_RELEASE_VELOCITY = 1.8;
  private readonly MOMENTUM_DECAY = 0.007;

  constructor(
    private elementRef: ElementRef<HTMLElement>,
    private ngZone: NgZone
  ) {
    this.el = this.elementRef.nativeElement;
  }

  ngOnInit(): void {
    // Run outside Angular zone for high-performance 60fps+ tracking
    this.ngZone.runOutsideAngular(() => {
      // Allow vertical page scroll gestures on touch while handling horizontal drag
      this.el.style.touchAction = 'pan-y';

      this.el.addEventListener('pointerdown', this.onPointerDown);
      this.el.addEventListener('pointercancel', this.onPointerCancel);
      this.el.addEventListener('lostpointercapture', this.onLostPointerCapture);
      this.el.addEventListener('dragstart', this.onDragStart);
      this.el.addEventListener('wheel', this.onWheel, { passive: true });

      // Capture phase click listener ensures we intercept clicks BEFORE child card click handlers
      this.el.addEventListener('click', this.onClickCapture, true);

      // Permanent safety listeners to guarantee cleanup on focus loss or swallowed release events
      window.addEventListener('blur', this.onWindowBlur);
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      document.addEventListener('pointerenter', this.onDocumentPointerEnter, true);
    });
  }

  ngOnDestroy(): void {
    this.cleanupDrag(true);
    this.stopMomentum();

    this.el.removeEventListener('pointerdown', this.onPointerDown);
    this.el.removeEventListener('pointercancel', this.onPointerCancel);
    this.el.removeEventListener('lostpointercapture', this.onLostPointerCapture);
    this.el.removeEventListener('dragstart', this.onDragStart);
    this.el.removeEventListener('wheel', this.onWheel);
    this.el.removeEventListener('click', this.onClickCapture, true);

    window.removeEventListener('blur', this.onWindowBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('pointerenter', this.onDocumentPointerEnter, true);

    if (this.clearThresholdTimer) {
      clearTimeout(this.clearThresholdTimer);
      this.clearThresholdTimer = null;
    }
  }

  private onDragStart = (event: DragEvent) => {
    // Prevent default browser image/link drag which interrupts pointermove
    event.preventDefault();
  };

  private onPointerDown = (event: PointerEvent) => {
    // Only handle primary pointer and left mouse button
    if (!event.isPrimary || event.button !== 0) return;

    // If a stale dragging state ever survived, clear it before starting a new gesture
    if (this.isDown || this.activePointerId !== null || this.el.classList.contains('is-dragging')) {
      this.cleanupDrag(true);
    }

    // If click was on an interactive button or control, do not initiate drag unless it's a draggable track item
    const target = event.target as HTMLElement | null;
    if (target) {
      const isTrackItemButton = !!target.closest('.season-pill-btn, .season-selector-track button');
      if (!isTrackItemButton && target.closest('button, a, input, select, textarea, [mat-menu-item], .btn-card-menu, .card-fav-btn, .card-cw-menu-btn, [role="button"]')) {
        return;
      }
    }

    // If click was on a native scrollbar track/thumb, do not intercept
    if (event.offsetX > this.el.clientWidth || event.offsetY > this.el.clientHeight) {
      return;
    }

    this.stopMomentum();

    this.isDown = true;
    this.activePointerId = event.pointerId;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.startScrollLeft = this.el.scrollLeft;
    this.velocitySamples = [{ x: event.clientX, t: performance.now() }];
    this.draggedPastThreshold = false;
    this.hasPointerCapture = false;

    if (this.clearThresholdTimer) {
      clearTimeout(this.clearThresholdTimer);
      this.clearThresholdTimer = null;
    }

    // Attach tracking listeners to window so dragging smoothly tracks anywhere
    window.addEventListener('pointermove', this.onPointerMove, { passive: false });
    window.addEventListener('pointerup', this.onPointerUp, true);
    window.addEventListener('pointercancel', this.onPointerCancel, true);
    window.addEventListener('mouseup', this.onMouseUpFallback, true);
    window.addEventListener('contextmenu', this.onContextMenu, true);
    document.addEventListener('mouseleave', this.onDocumentMouseLeave);
  };

  private onPointerMove = (event: PointerEvent) => {
    if (!this.isDown) {
      if (this.el.classList.contains('is-dragging')) {
        this.cleanupDrag(true);
      }
      return;
    }

    // Ignore unrelated pointers
    if (this.activePointerId !== null && event.pointerId !== this.activePointerId) return;

    // Safety failsafe: if mouse button was released outside window without event, stop immediately
    if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      this.cleanupDrag(true);
      return;
    }

    const dx = event.clientX - this.startX;
    const dy = event.clientY - this.startY;

    if (!this.draggedPastThreshold) {
      // If user moved past threshold horizontally, start drag mode
      if (Math.abs(dx) >= this.DRAG_THRESHOLD) {
        this.draggedPastThreshold = true;
        // Re-anchor origin so drag starts smoothly without an initial threshold jump
        this.startX = event.clientX;
        this.startScrollLeft = this.el.scrollLeft;
        this.velocitySamples = [{ x: event.clientX, t: performance.now() }];

        // Disable smooth scroll during active mouse dragging for direct 1:1 response
        this.el.style.scrollBehavior = 'auto';

        // Capture pointer BEFORE adding .is-dragging (which sets pointer-events: none on cards)
        try {
          this.el.setPointerCapture(event.pointerId);
          this.hasPointerCapture = true;
        } catch {
          this.hasPointerCapture = false;
        }

        this.el.classList.add('is-dragging');
      } else if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > this.DRAG_THRESHOLD) {
        // User is scrolling vertically - cancel horizontal tracking to allow smooth page scroll
        this.cleanupDrag(true);
        return;
      }
    }

    if (this.draggedPastThreshold) {
      const now = performance.now();
      this.recordVelocitySample(event.clientX, now);

      this.pendingScrollLeft = this.startScrollLeft - (event.clientX - this.startX);
      if (this.dragRafId === null) {
        this.dragRafId = requestAnimationFrame(() => {
          this.dragRafId = null;
          if (this.pendingScrollLeft !== null) {
            this.el.scrollLeft = this.pendingScrollLeft;
          }
        });
      }
      // Prevent accidental vertical scrolling or text selection while intentionally dragging
      event.preventDefault();
    }
  };

  private onPointerUp = (event: PointerEvent) => {
    if (this.activePointerId !== null && event.pointerId !== this.activePointerId) return;
    if (!this.isDown && !this.el.classList.contains('is-dragging')) return;

    const wasDragged = this.draggedPastThreshold;
    const releaseVelocity = wasDragged ? this.computeReleaseVelocity() : 0;
    this.cleanupDrag();

    if (wasDragged) {
      this.startMomentum(releaseVelocity);
      // Maintain threshold flag briefly so the immediately-fired 'click' event is intercepted
      this.draggedPastThreshold = true;
      this.clearThresholdTimer = setTimeout(() => {
        this.draggedPastThreshold = false;
        this.clearThresholdTimer = null;
      }, 120);
    }
  };

  private onMouseUpFallback = () => {
    if (!this.isDown && !this.el.classList.contains('is-dragging')) return;

    const wasDragged = this.draggedPastThreshold;
    const releaseVelocity = wasDragged ? this.computeReleaseVelocity() : 0;
    this.cleanupDrag();

    if (wasDragged) {
      this.startMomentum(releaseVelocity);
      this.draggedPastThreshold = true;
      if (this.clearThresholdTimer) {
        clearTimeout(this.clearThresholdTimer);
      }
      this.clearThresholdTimer = setTimeout(() => {
        this.draggedPastThreshold = false;
        this.clearThresholdTimer = null;
      }, 120);
    }
  };

  private onPointerCancel = () => {
    if (this.isDown || this.el.classList.contains('is-dragging')) {
      this.cleanupDrag(true);
    }
  };

  private onLostPointerCapture = () => {
    this.hasPointerCapture = false;
    if (this.isDown || this.el.classList.contains('is-dragging')) {
      this.cleanupDrag(true);
    }
  };

  private onContextMenu = () => {
    if (this.isDown || this.el.classList.contains('is-dragging')) {
      this.cleanupDrag(true);
    }
  };

  private onDocumentMouseLeave = (event: MouseEvent) => {
    // Only abort if pointer capture is NOT active (otherwise capture continues delivering pointerup)
    if (!this.hasPointerCapture && (this.isDown || this.el.classList.contains('is-dragging')) && (event.buttons & 1) === 0) {
      this.cleanupDrag(true);
    }
  };

  private onDocumentPointerEnter = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      if (this.isDown || this.el.classList.contains('is-dragging')) {
        this.cleanupDrag(true);
      }
    }
  };

  private onWindowBlur = () => {
    if (this.isDown || this.el.classList.contains('is-dragging')) {
      this.cleanupDrag(true);
    }
  };

  private onVisibilityChange = () => {
    if (document.hidden && (this.isDown || this.el.classList.contains('is-dragging'))) {
      this.cleanupDrag(true);
    }
  };

  private cleanupDrag(resetThreshold = false): void {
    const pointerId = this.activePointerId;
    const hadCapture = this.hasPointerCapture;

    this.hasPointerCapture = false;
    this.isDown = false;
    this.activePointerId = null;
    this.velocitySamples = [];

    // Remove window tracking listeners and dragging state unconditionally BEFORE releasing capture
    // so a synchronous lostpointercapture event cannot re-enter cleanupDrag(true) and clear click suppression.
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp, true);
    window.removeEventListener('pointercancel', this.onPointerCancel, true);
    window.removeEventListener('mouseup', this.onMouseUpFallback, true);
    window.removeEventListener('contextmenu', this.onContextMenu, true);
    document.removeEventListener('mouseleave', this.onDocumentMouseLeave);

    if (this.dragRafId !== null) {
      cancelAnimationFrame(this.dragRafId);
      this.dragRafId = null;
    }
    if (this.pendingScrollLeft !== null) {
      this.el.scrollLeft = this.pendingScrollLeft;
      this.pendingScrollLeft = null;
    }
    this.el.classList.remove('is-dragging');
    this.el.style.scrollBehavior = '';

    if (hadCapture && pointerId !== null) {
      try {
        if (this.el.hasPointerCapture(pointerId)) {
          this.el.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore
      }
    }

    if (resetThreshold) {
      this.draggedPastThreshold = false;
      if (this.clearThresholdTimer) {
        clearTimeout(this.clearThresholdTimer);
        this.clearThresholdTimer = null;
      }
    }
  }

  private onClickCapture = (event: MouseEvent) => {
    if (this.draggedPastThreshold) {
      // Suppress click event so card click / navigation handler is NOT triggered
      event.stopPropagation();
      event.stopImmediatePropagation();
      event.preventDefault();
      this.draggedPastThreshold = false;
      if (this.clearThresholdTimer) {
        clearTimeout(this.clearThresholdTimer);
        this.clearThresholdTimer = null;
      }
    }
  };

  private onWheel = () => {
    this.stopMomentum();
  };

  private recordVelocitySample(x: number, now: number): void {
    this.velocitySamples.push({ x, t: now });
    const cutoff = now - this.VELOCITY_WINDOW_MS;
    while (this.velocitySamples.length > 2 && this.velocitySamples[0].t < cutoff) {
      this.velocitySamples.shift();
    }
  }

  private computeReleaseVelocity(): number {
    if (this.velocitySamples.length < 2) return 0;
    const now = performance.now();
    const newest = this.velocitySamples[this.velocitySamples.length - 1];
    if (now - newest.t > 80) return 0;

    // Use the oldest sample in the recent window to eliminate high-polling mouse spikes
    const oldest = this.velocitySamples[0];
    const dt = newest.t - oldest.t;
    if (dt < 8) return 0;

    // Scroll direction is opposite pointer delta (dragging left increases scrollLeft)
    const scrollVel = -((newest.x - oldest.x) / dt);
    return Math.max(-this.MAX_RELEASE_VELOCITY, Math.min(this.MAX_RELEASE_VELOCITY, scrollVel));
  }

  private startMomentum(initialVelocity: number): void {
    this.stopMomentum();
    if (Math.abs(initialVelocity) < 0.08) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;

    const maxScroll = Math.max(0, this.el.scrollWidth - this.el.clientWidth);
    if (maxScroll <= 0) return;

    // Keep fractional scroll position internally so sub-pixel deltas aren't lost to scrollLeft rounding
    let currentScroll = this.el.scrollLeft;
    let velocity = initialVelocity;
    let lastTime = performance.now();
    this.el.style.scrollBehavior = 'auto';
    this.el.classList.add('is-scrolling');

    const step = (now: number) => {
      const dt = Math.min(now - lastTime, 32);
      lastTime = now;

      currentScroll = Math.max(0, Math.min(maxScroll, currentScroll + velocity * dt));
      this.el.scrollLeft = currentScroll;

      velocity *= Math.exp(-dt * this.MOMENTUM_DECAY);

      if (Math.abs(velocity) < 0.025 || currentScroll <= 0 || currentScroll >= maxScroll) {
        this.momentumRafId = null;
        this.el.classList.remove('is-scrolling');
        this.el.style.scrollBehavior = '';
        return;
      }
      this.momentumRafId = requestAnimationFrame(step);
    };

    this.momentumRafId = requestAnimationFrame(step);
  }

  private stopMomentum(): void {
    if (this.momentumRafId !== null) {
      cancelAnimationFrame(this.momentumRafId);
      this.momentumRafId = null;
      this.el.classList.remove('is-scrolling');
      this.el.style.scrollBehavior = '';
    }
  }
}
