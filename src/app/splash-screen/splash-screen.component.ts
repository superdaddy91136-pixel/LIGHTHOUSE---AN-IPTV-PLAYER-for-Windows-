import { Component } from '@angular/core';
import { SplashScreenService } from '../services/splash-screen.service';

@Component({
  selector: 'app-splash-screen',
  templateUrl: './splash-screen.component.html',
  styleUrl: './splash-screen.component.css',
})
export class SplashScreenComponent {
  /** Negative offset in ms so CSS keyframes pick up seamlessly where index.html boot-splash left off */
  public readonly splashOffset: string;

  constructor(public splashService: SplashScreenService) {
    const t0 = typeof window !== 'undefined' ? (window as any).__lhSplashT0 : undefined;
    const elapsedMs = typeof t0 === 'number' && typeof performance !== 'undefined'
      ? Math.max(0, Math.round(performance.now() - t0))
      : 0;
    this.splashOffset = `-${elapsedMs}ms`;
  }
}
