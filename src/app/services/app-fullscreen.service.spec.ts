import { NgZone } from '@angular/core';
import { AppFullscreenService } from './app-fullscreen.service';

describe('AppFullscreenService', () => {
  let service: AppFullscreenService;
  let mockMemory: any;
  let mockPrefs: any;
  let mockEmbeddedPlayer: any;
  const mockZone = {
    run: (fn: () => any) => fn(),
  } as unknown as NgZone;

  beforeEach(() => {
    document.body.classList.remove(
      'app-fullscreen-active',
      'theater-mode-active',
      'fullscreen-player-active',
    );
    mockMemory = { ModalRef: null, currentContextMenu: null };
    mockPrefs = { isCapturingShortcut: false };
    mockEmbeddedPlayer = { isPlayingEmbedded: false };
    service = new AppFullscreenService(mockZone, mockMemory, mockPrefs, mockEmbeddedPlayer);
  });

  afterEach(() => {
    service.destroy();
    document.body.classList.remove(
      'app-fullscreen-active',
      'theater-mode-active',
      'fullscreen-player-active',
    );
  });

  it('toggles fullscreen on F11 and ignores repeat events or text inputs', () => {
    const toggleSpy = spyOn(service, 'toggleAppFullscreen').and.returnValue(Promise.resolve(true));
    (service as any).attachKeyListener();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', cancelable: true }));
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', repeat: true, cancelable: true }));
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', cancelable: true }));
      expect(toggleSpy).toHaveBeenCalledTimes(1);
    } finally {
      input.remove();
    }
  });

  it('exits fullscreen on Escape only when active and no playback, modal, or text input blocks it', () => {
    const setSpy = spyOn(service, 'setAppFullscreen').and.returnValue(Promise.resolve(false));
    (service as any).attachKeyListener();

    // Windowed mode: Escape is ignored
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(setSpy).not.toHaveBeenCalled();

    // Activate fullscreen state
    (service as any).applyLocalState(true);

    // Blocked while playback is active
    mockEmbeddedPlayer.isPlayingEmbedded = true;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(setSpy).not.toHaveBeenCalled();
    mockEmbeddedPlayer.isPlayingEmbedded = false;

    // Blocked while shortcut capture is active
    mockPrefs.isCapturingShortcut = true;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(setSpy).not.toHaveBeenCalled();
    mockPrefs.isCapturingShortcut = false;

    // Blocked while a modal/dialog is open
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(setSpy).not.toHaveBeenCalled();
    dialog.remove();

    // Normal app-wide fullscreen: Escape exits fullscreen
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(setSpy).toHaveBeenCalledOnceWith(false);
  });

  it('cleans up key listeners on destroy', () => {
    const toggleSpy = spyOn(service, 'toggleAppFullscreen').and.returnValue(Promise.resolve(true));
    (service as any).attachKeyListener();
    service.destroy();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', cancelable: true }));
    expect(toggleSpy).not.toHaveBeenCalled();
  });
});
