import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { BehaviorSubject } from 'rxjs';
import { MemoryService } from '../memory.service';
import { AppPreferencesService } from './app-preferences.service';
import { EmbeddedPlayerService } from './embedded-player.service';

@Injectable({
  providedIn: 'root',
})
export class AppFullscreenService implements OnDestroy {
  private readonly isAppFullscreenSubject = new BehaviorSubject<boolean>(false);
  public readonly isAppFullscreen$ = this.isAppFullscreenSubject.asObservable();

  private initialized = false;
  private keyListenerAttached = false;
  private unlistenAppFullscreen?: UnlistenFn;
  private pendingTransition: Promise<boolean> | null = null;
  private readonly boundKeyDown = (event: KeyboardEvent) => this.handleKeyDown(event);

  constructor(
    private ngZone: NgZone,
    private memory: MemoryService,
    private appPreferences: AppPreferencesService,
    private embeddedPlayer: EmbeddedPlayerService,
  ) {}

  public get isAppFullscreen(): boolean {
    return this.isAppFullscreenSubject.value;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    this.attachKeyListener();

    try {
      this.unlistenAppFullscreen = await listen<boolean>('app-fullscreen-changed', (event) => {
        this.ngZone.run(() => {
          this.applyLocalState(!!event.payload);
        });
      });
    } catch (err) {
      console.warn('Failed to listen for app-fullscreen-changed:', err);
    }

    try {
      const current = await invoke<boolean>('get_app_fullscreen');
      this.ngZone.run(() => {
        this.applyLocalState(!!current);
      });
    } catch (err) {
      console.warn('Failed to read initial app fullscreen state:', err);
    }
  }

  public async setAppFullscreen(fullscreen: boolean): Promise<boolean> {
    if (this.pendingTransition) {
      await this.pendingTransition.catch(() => false);
    }
    const op = invoke<boolean>('set_app_fullscreen', { fullscreen })
      .then((res) => {
        this.ngZone.run(() => this.applyLocalState(!!res));
        return !!res;
      })
      .catch((err) => {
        console.warn('Failed to set app fullscreen:', err);
        return this.isAppFullscreen;
      })
      .finally(() => {
        if (this.pendingTransition === op) {
          this.pendingTransition = null;
        }
      });
    this.pendingTransition = op;
    return op;
  }

  public async toggleAppFullscreen(): Promise<boolean> {
    if (this.pendingTransition) {
      return this.pendingTransition;
    }
    const op = invoke<boolean>('toggle_app_fullscreen')
      .then((res) => {
        this.ngZone.run(() => this.applyLocalState(!!res));
        return !!res;
      })
      .catch((err) => {
        console.warn('Failed to toggle app fullscreen:', err);
        return this.isAppFullscreen;
      })
      .finally(() => {
        if (this.pendingTransition === op) {
          this.pendingTransition = null;
        }
      });
    this.pendingTransition = op;
    return op;
  }

  public destroy(): void {
    this.removeKeyListener();
    if (this.unlistenAppFullscreen) {
      this.unlistenAppFullscreen();
      this.unlistenAppFullscreen = undefined;
    }
    this.initialized = false;
  }

  ngOnDestroy(): void {
    this.destroy();
  }

  private applyLocalState(isFullscreen: boolean): void {
    if (this.isAppFullscreenSubject.value !== isFullscreen) {
      this.isAppFullscreenSubject.next(isFullscreen);
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('app-fullscreen-active', isFullscreen);
    }
  }

  private attachKeyListener(): void {
    if (!this.keyListenerAttached && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.boundKeyDown, true);
      this.keyListenerAttached = true;
    }
  }

  private removeKeyListener(): void {
    if (this.keyListenerAttached && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.boundKeyDown, true);
      this.keyListenerAttached = false;
    }
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
      return;
    }

    if (event.key === 'F11' || event.code === 'F11') {
      if (this.appPreferences.isCapturingShortcut || this.isTextInputFocused()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        void this.toggleAppFullscreen();
      }
      return;
    }

    if (event.key === 'Escape') {
      if (
        !this.isAppFullscreen ||
        this.appPreferences.isCapturingShortcut ||
        this.isTextInputFocused() ||
        this.isPlaybackActive() ||
        this.hasBlockingOverlayOpen()
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        void this.setAppFullscreen(false);
      }
    }
  }

  private isTextInputFocused(): boolean {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement as HTMLElement | null;
    if (!active) return false;
    if (active.isContentEditable) return true;
    const tag = active.tagName?.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
      const type = (active as HTMLInputElement).type?.toLowerCase() || 'text';
      return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range'].includes(type);
    }
    return false;
  }

  private isPlaybackActive(): boolean {
    return (
      this.embeddedPlayer.isPlayingEmbedded ||
      (typeof document !== 'undefined' &&
        (document.body.classList.contains('theater-mode-active') ||
          document.body.classList.contains('fullscreen-player-active')))
    );
  }

  private hasBlockingOverlayOpen(): boolean {
    if (this.memory.ModalRef || this.memory.currentContextMenu?.menuOpen) {
      return true;
    }
    if (typeof document === 'undefined') return false;
    return !!document.querySelector(
      '.modal.show, [role="dialog"], .trailer-modal-backdrop, .epg-detail-backdrop, .profile-confirm-overlay, .profile-bulk-bar, .versions-menu, .season-dropdown-menu, .filter-sort-popover, .cdk-overlay-pane',
    );
  }
}
