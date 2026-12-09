import { Component, ElementRef, OnDestroy, OnInit } from "@angular/core";
import { Router } from "@angular/router";
import { combineLatest, Subscription } from "rxjs";
import { MemoryService } from "../memory.service";
import { NavTab } from "../models/navTab";
import { AmbientBackgroundService, RgbColor } from "../services/ambient-background.service";
import { AppPreferencesService } from "../services/app-preferences.service";

@Component({
  selector: "app-nav-bar",
  templateUrl: "./nav-bar.component.html",
  styleUrl: "./nav-bar.component.css",
})
export class NavBarComponent implements OnInit, OnDestroy {
  navTabEnum = NavTab;
  activeTab: NavTab = NavTab.Home;
  private sub?: Subscription;
  private contrastSub?: Subscription;

  private lastHomeClickTime: number = 0;
  private tabOnFirstClick: NavTab | null = null;
  private lastHomeRefreshTime: number = 0;

  constructor(
    public memory: MemoryService,
    private router: Router,
    private hostRef: ElementRef<HTMLElement>,
    private ambientBackground: AmbientBackgroundService,
    private appPreferences: AppPreferencesService,
  ) {}

  ngOnInit(): void {
    this.sub = this.memory.activeNavTab.subscribe((tab) => {
      this.activeTab = tab;
      if (tab !== NavTab.Home) {
        this.tabOnFirstClick = null;
        this.lastHomeClickTime = 0;
      }
    });

    this.contrastSub = combineLatest([
      this.ambientBackground.currentPalette$,
      this.appPreferences.backgroundState$,
      this.appPreferences.accentHex$,
    ]).subscribe(([palette, bgState, accentHex]) => {
      const baseRgb = this.parseHexRgb(bgState.baseColor);
      const bgLum =
        bgState.mode === "image"
          ? Math.max(0.04, 0.5 * (1 - bgState.dimOpacity))
          : this.relativeLuminance(baseRgb);

      const hasHeroRegion = !palette.isDefault && !!palette.navRegion;
      const heroLum = hasHeroRegion ? palette.navRegion!.luminance : 0;
      const effLum = Math.max(bgLum, heroLum);
      const backdropRgb = hasHeroRegion ? palette.navRegion!.avgRgb : baseRgb;

      const scrim = effLum <= 0.16 ? 0 : Math.min(0.56, ((effLum - 0.16) / 0.59) * 0.56);
      const iconShadow = Math.min(0.82, 0.28 + effLum * 0.72);

      const accentRgb = this.parseHexRgb(accentHex);
      const colorDist = Math.hypot(
        accentRgb.r - backdropRgb.r,
        accentRgb.g - backdropRgb.g,
        accentRgb.b - backdropRgb.b,
      );
      const needsActiveHalo = effLum > 0.34 || (hasHeroRegion && colorDist < 95);

      const style = this.hostRef.nativeElement.style;
      style.setProperty("--lh-nav-scrim", scrim.toFixed(3));
      style.setProperty("--lh-nav-icon-shadow", iconShadow.toFixed(2));
      style.setProperty("--lh-nav-active-halo", needsActiveHalo ? "rgba(8, 9, 12, 0.50)" : "transparent");
    });
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
    this.contrastSub?.unsubscribe();
  }

  private parseHexRgb(hex: string): RgbColor {
    const clean = (hex || "").replace("#", "").trim();
    const full =
      clean.length === 3
        ? clean
            .split("")
            .map((c) => c + c)
            .join("")
        : clean;
    const num = parseInt(full, 16);
    if (Number.isNaN(num) || full.length !== 6) {
      return { r: 14, g: 15, b: 18 };
    }
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }

  private relativeLuminance(c: RgbColor): number {
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
  }

  onHomeClick(event?: MouseEvent): void {
    const isAlreadyOnHome =
      this.activeTab === NavTab.Home &&
      (this.router.url === "/" || this.router.url === "");
    const now = Date.now();
    const timeSinceLastClick = now - this.lastHomeClickTime;

    // Check if this click completes a double-click on Home
    if (
      isAlreadyOnHome &&
      this.tabOnFirstClick === NavTab.Home &&
      timeSinceLastClick > 0 &&
      timeSinceLastClick <= 500
    ) {
      this.lastHomeClickTime = 0;
      this.tabOnFirstClick = null;
      this.triggerHomeRefresh();
      return;
    }

    // First click or click outside double-click window
    if (isAlreadyOnHome) {
      this.tabOnFirstClick = NavTab.Home;
      this.lastHomeClickTime = now;
    } else {
      this.tabOnFirstClick = null;
      this.lastHomeClickTime = 0;
    }

    this.selectTab(NavTab.Home);
  }

  onHomeDoubleClick(event?: MouseEvent): void {
    if (event) {
      event.preventDefault();
    }

    // Only refresh if double-click started while already on Home
    if (this.tabOnFirstClick !== NavTab.Home) {
      return;
    }

    const isAlreadyOnHome =
      this.activeTab === NavTab.Home &&
      (this.router.url === "/" || this.router.url === "");

    if (isAlreadyOnHome) {
      this.tabOnFirstClick = null;
      this.lastHomeClickTime = 0;
      this.triggerHomeRefresh();
    }
  }

  private triggerHomeRefresh(): void {
    const now = Date.now();
    // Throttle to prevent overlapping / duplicate refreshes within 1 second
    if (now - this.lastHomeRefreshTime < 1000) {
      return;
    }
    this.lastHomeRefreshTime = now;
    this.memory.Refresh.next(true);
  }

  selectTab(tab: NavTab): void {
    if (tab !== NavTab.Home) {
      this.tabOnFirstClick = null;
      this.lastHomeClickTime = 0;
    }

    if (tab === NavTab.Profile) {
      this.memory.activeNavTab.next(NavTab.Profile);
      this.router.navigateByUrl("profile");
      return;
    }
    if (tab === NavTab.Settings) {
      this.memory.activeNavTab.next(NavTab.Settings);
      this.router.navigateByUrl("settings");
      return;
    }

    this.memory.activeNavTab.next(tab);
    if (this.router.url !== "/" && this.router.url !== "") {
      this.router.navigateByUrl("").then(() => {
        this.memory.navTabClick.next(tab);
      });
    } else {
      this.memory.navTabClick.next(tab);
    }
  }
}
