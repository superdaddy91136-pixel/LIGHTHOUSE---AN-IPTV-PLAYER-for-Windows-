import { Injectable } from '@angular/core';

@Injectable({
  providedIn: 'root',
})
export class SplashScreenService {
  /** Whether the splash screen overlay is currently visible in the DOM */
  public visible: boolean = true;

  /** Whether the splash screen is currently playing its smooth exit transition */
  public fadingOut: boolean = false;

  /** Minimum display time so the 1.png -> 2.png dramatic intro (~4.35s) completes cleanly */
  private readonly MIN_DISPLAY_MS = 4350;

  /** Maximum duration before safety timeout dismisses splash screen */
  private readonly SAFETY_TIMEOUT_MS = 8000;

  /** Transition duration matching CSS transition (550ms) */
  private readonly TRANSITION_DURATION_MS = 550;

  private readonly startTimestamp =
    typeof window !== 'undefined' && typeof (window as any).__lhSplashT0 === 'number' && typeof performance !== 'undefined'
      ? (window as any).__lhSplashT0
      : typeof performance !== 'undefined'
        ? performance.now()
        : Date.now();
  private dismissed: boolean = false;
  private fadeStarted: boolean = false;
  private timeoutId: any = null;
  private minDelayTimerId: any = null;
  private fadeTimerId: any = null;

  private heroReady: boolean = false;
  private rowsReady: boolean = false;

  constructor() {
    // Safety timeout ensures user is never stuck on splash screen indefinitely
    this.timeoutId = setTimeout(() => {
      if (!this.dismissed) {
        this.dismiss('safety_timeout');
      }
    }, this.SAFETY_TIMEOUT_MS);
  }

  /**
   * Called as soon as the hero banner has usable TMDB content and artwork prepared.
   */
  public markHeroReady(): void {
    if (this.dismissed || this.fadingOut) return;
    this.heroReady = true;
    this.checkHomeReady();
  }

  /**
   * Called as soon as initial TMDB recommendation rows are populated.
   */
  public markRowsReady(): void {
    if (this.dismissed || this.fadingOut) return;
    this.rowsReady = true;
    this.checkHomeReady();
  }

  /**
   * Called when both hero and recommendation rows are ready (e.g. from cached snapshot or fallback).
   */
  public markHomeReady(): void {
    if (this.dismissed || this.fadingOut) return;
    this.heroReady = true;
    this.rowsReady = true;
    this.checkHomeReady();
  }

  private checkHomeReady(): void {
    if (this.heroReady && this.rowsReady) {
      this.dismiss('home_ready');
    }
  }

  private shouldBypassMinDisplay(reason: string): boolean {
    return (
      reason.startsWith('route-') ||
      reason === 'no-sources' ||
      reason === 'load-error' ||
      reason === 'destroyed' ||
      reason === 'pin-lock'
    );
  }

  /**
   * Initiates the smooth fade-out transition and removes the splash screen once faded.
   */
  public dismiss(reason: string = 'normal'): void {
    const immediate = this.shouldBypassMinDisplay(reason);
    if (this.fadeStarted) return;

    if (this.dismissed) {
      // Allow an immediate dismissal (e.g. route change / PIN lock) to cancel a pending min-display hold
      if (immediate && this.minDelayTimerId) {
        clearTimeout(this.minDelayTimerId);
        this.minDelayTimerId = null;
        this.beginFadeOut();
      }
      return;
    }

    this.dismissed = true;

    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = Math.max(0, now - this.startTimestamp);
    const remaining = immediate ? 0 : Math.max(0, this.MIN_DISPLAY_MS - elapsed);

    if (remaining === 0) {
      this.beginFadeOut();
    } else {
      this.minDelayTimerId = setTimeout(() => {
        this.minDelayTimerId = null;
        this.beginFadeOut();
      }, remaining);
    }
  }

  private beginFadeOut(): void {
    if (this.fadeStarted) return;
    this.fadeStarted = true;
    this.fadingOut = true;

    this.fadeTimerId = setTimeout(() => {
      this.fadeTimerId = null;
      this.visible = false;
      this.fadingOut = false;
    }, this.TRANSITION_DURATION_MS);
  }

  public isDismissed(): boolean {
    return this.dismissed;
  }
}
