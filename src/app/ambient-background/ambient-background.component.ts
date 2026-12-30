import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
} from '@angular/core';
import { Subscription } from 'rxjs';
import {
  AppPreferencesService,
  DEFAULT_BACKGROUND_STATE,
  ResolvedBackgroundState,
} from '../services/app-preferences.service';

@Component({
  selector: 'app-ambient-background',
  templateUrl: './ambient-background.component.html',
  styleUrls: ['./ambient-background.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AmbientBackgroundComponent implements OnInit, OnDestroy {
  public bgState: ResolvedBackgroundState = DEFAULT_BACKGROUND_STATE;
  private bgSub?: Subscription;

  constructor(
    private appPreferences: AppPreferencesService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.bgSub = this.appPreferences.backgroundState$.subscribe((state) => {
      this.bgState = state;
      this.cdr.markForCheck();
    });
  }

  ngOnDestroy(): void {
    this.bgSub?.unsubscribe();
  }

  get colorBaseBackground(): string {
    if (this.bgState.mode !== 'color') {
      return 'var(--lh-bg-base, #090a0d)';
    }
    if (this.bgState.baseColor === this.bgState.glowColor) {
      return this.bgState.baseColor;
    }
    return `radial-gradient(ellipse 90% 70% at 50% 18%, ${this.bgState.glowColor} 0%, ${this.bgState.baseColor} 78%)`;
  }

  get imageFilter(): string {
    return this.bgState.blurPx > 0 ? `blur(${this.bgState.blurPx}px)` : 'none';
  }
}
