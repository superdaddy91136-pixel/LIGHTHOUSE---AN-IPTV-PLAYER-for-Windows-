import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, UnlistenFn } from '@tauri-apps/api/event';
import { BehaviorSubject } from 'rxjs';
import { Settings } from '../models/settings';

function hexToRgbString(hex: string): string {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num) || full.length !== 6) {
    return '255, 77, 109';
  }
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `${r}, ${g}, ${b}`;
}

function getContrastTextColor(hex: string): '#0b1120' | '#ffffff' {
  const [r, g, b] = hexToRgbString(hex)
    .split(',')
    .map((v) => {
      const c = Number(v.trim()) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.34 ? '#0b1120' : '#ffffff';
}

export function normalizeHexColor(value?: string): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return null;
  const raw = match[1];
  const full =
    raw.length === 3
      ? raw
          .split('')
          .map((c) => c + c)
          .join('')
      : raw;
  return `#${full.toLowerCase()}`;
}

function getHoverHexColor(hex: string): string {
  const [r, g, b] = hexToRgbString(hex)
    .split(',')
    .map((v) => Number(v.trim()));
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const target = lum > 0.75 ? [15, 23, 42] : [255, 255, 255];
  const mix = lum > 0.75 ? 0.1 : 0.16;
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r + (target[0] - r) * mix)}${toHex(g + (target[1] - g) * mix)}${toHex(b + (target[2] - b) * mix)}`;
}

export type AccentPresetId =
  | 'crimson'
  | 'ocean'
  | 'steel-blue'
  | 'deep-teal'
  | 'sage'
  | 'violet'
  | 'burgundy'
  | 'dusty-rose'
  | 'warm-taupe'
  | 'white';

export interface AccentPreset {
  id: AccentPresetId;
  label: string;
  color: string;
  hover: string;
  glow: string;
  soft: string;
  border: string;
  overlayPrimary: string;
  overlayHover: string;
  overlayGlow: string;
}

export const ACCENT_PRESETS: AccentPreset[] = [
  {
    id: 'crimson',
    label: 'Crimson',
    color: '#ff4d6d',
    hover: '#ff758f',
    glow: 'rgba(255, 77, 109, 0.35)',
    soft: 'rgba(255, 77, 109, 0.14)',
    border: 'rgba(255, 77, 109, 0.45)',
    overlayPrimary: '#e50914',
    overlayHover: '#f40612',
    overlayGlow: 'rgba(229, 9, 20, 0.45)',
  },
  {
    id: 'ocean',
    label: 'Ocean Blue',
    color: '#38bdf8',
    hover: '#7dd3fc',
    glow: 'rgba(56, 189, 248, 0.35)',
    soft: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.45)',
    overlayPrimary: '#0ea5e9',
    overlayHover: '#38bdf8',
    overlayGlow: 'rgba(14, 165, 233, 0.45)',
  },
  {
    id: 'steel-blue',
    label: 'Steel Blue',
    color: '#5279a3',
    hover: '#7096bf',
    glow: 'rgba(82, 121, 163, 0.35)',
    soft: 'rgba(82, 121, 163, 0.14)',
    border: 'rgba(82, 121, 163, 0.55)',
    overlayPrimary: '#5279a3',
    overlayHover: '#7096bf',
    overlayGlow: 'rgba(82, 121, 163, 0.45)',
  },
  {
    id: 'deep-teal',
    label: 'Deep Teal',
    color: '#2c7a7b',
    hover: '#3c9495',
    glow: 'rgba(44, 122, 123, 0.35)',
    soft: 'rgba(44, 122, 123, 0.14)',
    border: 'rgba(44, 122, 123, 0.55)',
    overlayPrimary: '#2c7a7b',
    overlayHover: '#3c9495',
    overlayGlow: 'rgba(44, 122, 123, 0.45)',
  },
  {
    id: 'sage',
    label: 'Sage',
    color: '#5f8575',
    hover: '#7ba392',
    glow: 'rgba(95, 133, 117, 0.35)',
    soft: 'rgba(95, 133, 117, 0.14)',
    border: 'rgba(95, 133, 117, 0.55)',
    overlayPrimary: '#5f8575',
    overlayHover: '#7ba392',
    overlayGlow: 'rgba(95, 133, 117, 0.45)',
  },
  {
    id: 'violet',
    label: 'Violet',
    color: '#a78bfa',
    hover: '#c4b5fd',
    glow: 'rgba(167, 139, 250, 0.35)',
    soft: 'rgba(167, 139, 250, 0.14)',
    border: 'rgba(167, 139, 250, 0.45)',
    overlayPrimary: '#8b5cf6',
    overlayHover: '#a78bfa',
    overlayGlow: 'rgba(139, 92, 246, 0.45)',
  },
  {
    id: 'burgundy',
    label: 'Burgundy',
    color: '#962d3e',
    hover: '#b24052',
    glow: 'rgba(150, 45, 62, 0.35)',
    soft: 'rgba(150, 45, 62, 0.14)',
    border: 'rgba(150, 45, 62, 0.55)',
    overlayPrimary: '#962d3e',
    overlayHover: '#b24052',
    overlayGlow: 'rgba(150, 45, 62, 0.45)',
  },
  {
    id: 'dusty-rose',
    label: 'Dusty Rose',
    color: '#9e6b78',
    hover: '#b88592',
    glow: 'rgba(158, 107, 120, 0.35)',
    soft: 'rgba(158, 107, 120, 0.14)',
    border: 'rgba(158, 107, 120, 0.55)',
    overlayPrimary: '#9e6b78',
    overlayHover: '#b88592',
    overlayGlow: 'rgba(158, 107, 120, 0.45)',
  },
  {
    id: 'warm-taupe',
    label: 'Warm Taupe',
    color: '#9c8d79',
    hover: '#b3a490',
    glow: 'rgba(156, 141, 121, 0.35)',
    soft: 'rgba(156, 141, 121, 0.14)',
    border: 'rgba(156, 141, 121, 0.55)',
    overlayPrimary: '#9c8d79',
    overlayHover: '#b3a490',
    overlayGlow: 'rgba(156, 141, 121, 0.45)',
  },
  {
    id: 'white',
    label: 'White',
    color: '#ffffff',
    hover: '#f8fafc',
    glow: 'rgba(255, 255, 255, 0.35)',
    soft: 'rgba(255, 255, 255, 0.14)',
    border: 'rgba(255, 255, 255, 0.55)',
    overlayPrimary: '#ffffff',
    overlayHover: '#f8fafc',
    overlayGlow: 'rgba(255, 255, 255, 0.45)',
  },
];

export function resolveAccentTheme(accentColor?: string): Omit<AccentPreset, 'id'> & { id: string } {
  const preset = ACCENT_PRESETS.find((p) => p.id === accentColor);
  if (preset) return preset;

  const customHex = normalizeHexColor(accentColor);
  if (customHex) {
    const rgb = hexToRgbString(customHex);
    const hover = getHoverHexColor(customHex);
    return {
      id: customHex,
      label: 'Custom',
      color: customHex,
      hover,
      glow: `rgba(${rgb}, 0.35)`,
      soft: `rgba(${rgb}, 0.14)`,
      border: `rgba(${rgb}, 0.55)`,
      overlayPrimary: customHex,
      overlayHover: hover,
      overlayGlow: `rgba(${rgb}, 0.45)`,
    };
  }

  return ACCENT_PRESETS[0];
}

export type ShortcutActionId =
  | 'togglePlay'
  | 'seekBack'
  | 'seekForward'
  | 'volumeUp'
  | 'volumeDown'
  | 'toggleMute'
  | 'speedUp'
  | 'speedDown'
  | 'toggleFullscreen'
  | 'toggleNerdStats'
  | 'toggleChannelsDrawer'
  | 'nextChannel'
  | 'prevChannel'
  | 'recallChannel'
  | 'screenshot';

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  description: string;
  defaultBinding: string;
}

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  { id: 'togglePlay', label: 'Play / Pause', description: 'Toggle playback or activate contextual prompt', defaultBinding: 'Space' },
  { id: 'seekBack', label: 'Seek Backward', description: 'Jump back 10 seconds (Movies & TV)', defaultBinding: 'ArrowLeft' },
  { id: 'seekForward', label: 'Seek Forward', description: 'Jump ahead 10 seconds (Movies & TV)', defaultBinding: 'ArrowRight' },
  { id: 'volumeUp', label: 'Volume Up', description: 'Increase player volume by 5%', defaultBinding: 'ArrowUp' },
  { id: 'volumeDown', label: 'Volume Down', description: 'Decrease player volume by 5%', defaultBinding: 'ArrowDown' },
  { id: 'toggleMute', label: 'Mute / Unmute', description: 'Toggle audio mute state', defaultBinding: 'KeyM' },
  { id: 'speedUp', label: 'Increase Playback Speed', description: 'Increase playback speed by 0.25x (Movies & TV)', defaultBinding: 'BracketRight' },
  { id: 'speedDown', label: 'Decrease Playback Speed', description: 'Decrease playback speed by 0.25x (Movies & TV)', defaultBinding: 'BracketLeft' },
  { id: 'toggleFullscreen', label: 'Fullscreen', description: 'Toggle embedded player fullscreen mode', defaultBinding: 'KeyF' },
  { id: 'toggleNerdStats', label: 'Playback Stats', description: 'Toggle stream diagnostics overlay', defaultBinding: 'KeyI' },
  { id: 'toggleChannelsDrawer', label: 'Channel Switcher', description: 'Open or close Live TV channel drawer', defaultBinding: 'KeyC' },
  { id: 'nextChannel', label: 'Next Live Channel', description: 'Switch to next channel in Live TV', defaultBinding: 'PageUp' },
  { id: 'prevChannel', label: 'Previous Live Channel', description: 'Switch to previous channel in Live TV', defaultBinding: 'PageDown' },
  { id: 'recallChannel', label: 'Last Channel Recall', description: 'Quick-switch back to previous Live TV channel', defaultBinding: 'KeyL' },
  { id: 'screenshot', label: 'Take Screenshot', description: 'Save frame capture to screenshot folder', defaultBinding: 'Ctrl+Shift+KeyS' },
];

export const DEFAULT_KEYBINDINGS: Record<ShortcutActionId, string> = SHORTCUT_DEFINITIONS.reduce(
  (acc, def) => {
    acc[def.id] = def.defaultBinding;
    return acc;
  },
  {} as Record<ShortcutActionId, string>,
);

@Injectable({
  providedIn: 'root',
})
export class AppPreferencesService {
  private currentSettings: Settings = {};
  private activeBindings: Record<ShortcutActionId, string> = { ...DEFAULT_KEYBINDINGS };
  private unlistenSettingsUpdated?: UnlistenFn;
  private unlistenRequestOverlayPrefs?: UnlistenFn;
  private initPromise: Promise<void> | null = null;

  public isLocked$ = new BehaviorSubject<boolean>(false);

  constructor() {
    void this.init();
  }

  public init(): Promise<void> {
    if (this.initPromise) return this.initPromise;

    const loadSettings = (async () => {
      try {
        const s = await invoke<Settings>('get_settings');
        this.applySettings(s || {}, true);
      } catch (err) {
        console.warn('Failed to initialize app preferences:', err);
      }
    })();

    const setupListeners = (async () => {
      try {
        this.unlistenSettingsUpdated = await listen<Settings>('settings-updated', (event) => {
          this.applySettings(event?.payload || {}, false);
        });
      } catch {}
      try {
        this.unlistenRequestOverlayPrefs = await listen('request-overlay-preferences', async () => {
          await loadSettings;
          this.emitOverlayPreferences();
        });
      } catch {}
    })();

    this.initPromise = Promise.all([loadSettings, setupListeners]).then(() => undefined);
    return this.initPromise;
  }

  public get settingsSnapshot(): Settings {
    return this.currentSettings;
  }

  public applySettings(settings: Settings, isStartup: boolean): void {
    this.currentSettings = settings || {};
    this.activeBindings = this.parseKeybindings(settings?.keybindings);
    this.applyAppearance(this.currentSettings);
    this.emitOverlayPreferences();
    if (isStartup && settings?.pin_lock_enabled && settings?.app_pin_hash) {
      this.isLocked$.next(true);
    }
  }

  public applyAppearance(settings: Settings): void {
    const preset = resolveAccentTheme(settings?.accent_color);
    const root = document.documentElement.style;
    root.setProperty('--lh-accent', preset.color);
    root.setProperty('--lh-accent-hover', preset.hover);
    root.setProperty('--lh-accent-rgb', hexToRgbString(preset.color));
    root.setProperty('--lh-accent-glow', preset.glow);
    root.setProperty('--lh-accent-soft', preset.soft);
    root.setProperty('--lh-accent-border', preset.border);
    root.setProperty('--lh-accent-contrast', getContrastTextColor(preset.color));
  }

  public emitOverlayPreferences(): void {
    const s = this.currentSettings;
    const preset = resolveAccentTheme(s?.accent_color);
    const blur = typeof s?.overlay_glass_blur === 'number' ? Math.max(0, Math.min(120, s.overlay_glass_blur)) : 64;
    const opacity =
      typeof s?.overlay_glass_opacity === 'number' ? Math.max(40, Math.min(100, s.overlay_glass_opacity)) : 80;
    const overlayRgb = hexToRgbString(preset.overlayPrimary);

    emit('overlay-appearance', {
      blur,
      opacity,
      accent: preset.overlayPrimary,
      accentHover: preset.overlayHover,
      accentRgb: overlayRgb,
      accentGlow: preset.overlayGlow,
      accentSoft: `rgba(${overlayRgb}, 0.20)`,
      accentBorder: `rgba(${overlayRgb}, 0.55)`,
      accentContrast: getContrastTextColor(preset.overlayPrimary),
    }).catch(() => {});

    emit('overlay-keybindings', {
      bindings: this.activeBindings,
      defaultAudioLang: s?.default_audio_lang || '',
      defaultSubtitleLang: s?.default_subtitle_lang || '',
    }).catch(() => {});
  }

  public parseKeybindings(raw?: string): Record<ShortcutActionId, string> {
    const merged: Record<ShortcutActionId, string> = { ...DEFAULT_KEYBINDINGS };
    if (!raw || !raw.trim()) return merged;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const def of SHORTCUT_DEFINITIONS) {
          const val = parsed[def.id];
          if (typeof val === 'string' && val.trim().length > 0) {
            merged[def.id] = val.trim();
          }
        }
      }
    } catch {}
    return merged;
  }

  public getBindings(): Record<ShortcutActionId, string> {
    return { ...this.activeBindings };
  }

  public normalizeEventToBinding(event: KeyboardEvent): string | null {
    const code = event.code || event.key;
    if (!code) return null;
    const ignored = [
      'ControlLeft',
      'ControlRight',
      'ShiftLeft',
      'ShiftRight',
      'AltLeft',
      'AltRight',
      'MetaLeft',
      'MetaRight',
      'Control',
      'Shift',
      'Alt',
      'Meta',
      'Escape',
    ];
    if (ignored.includes(code)) return null;

    const parts: string[] = [];
    if (event.ctrlKey) parts.push('Ctrl');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    if (event.metaKey) parts.push('Meta');
    parts.push(code);
    return parts.join('+');
  }

  public matchesAction(event: KeyboardEvent, actionId: ShortcutActionId): boolean {
    const target = this.activeBindings[actionId] || DEFAULT_KEYBINDINGS[actionId];
    const normalized = this.normalizeEventToBinding(event);
    if (!normalized) return false;
    return normalized === target;
  }

  public formatBindingLabel(binding: string): string {
    if (!binding) return '';
    const punctuationLabels: Record<string, string> = {
      ArrowLeft: 'Left Arrow',
      ArrowRight: 'Right Arrow',
      ArrowUp: 'Up Arrow',
      ArrowDown: 'Down Arrow',
      BracketLeft: '[',
      BracketRight: ']',
      Equal: '=',
      Minus: '-',
      Comma: ',',
      Period: '.',
      Slash: '/',
      Backslash: '\\',
      Semicolon: ';',
      Quote: "'",
      Backquote: '`',
      NumpadAdd: 'Numpad +',
      NumpadSubtract: 'Numpad -',
    };
    return binding
      .split('+')
      .map((part) => {
        if (part.startsWith('Key')) return part.slice(3);
        if (part.startsWith('Digit')) return part.slice(5);
        return punctuationLabels[part] || part;
      })
      .join(' + ');
  }

  public async hashPin(pin: string, existingSalt?: string): Promise<string> {
    const salt = existingSalt || this.randomSaltHex();
    const input = new TextEncoder().encode(`${salt}:${pin}`);
    if (typeof window !== 'undefined' && window.crypto?.subtle) {
      const digest = await window.crypto.subtle.digest('SHA-256', input);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `v1:${salt}:${hex}`;
    }
    // Fallback deterministic mixer only when subtle crypto is unavailable
    let h1 = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
      h1 ^= input[i];
      h1 = Math.imul(h1, 0x01000193);
    }
    return `v1:${salt}:${(h1 >>> 0).toString(16).padStart(8, '0')}`;
  }

  private randomSaltHex(): string {
    const bytes = new Uint8Array(12);
    if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  public async verifyPin(pin: string, storedHash?: string): Promise<boolean> {
    const targetHash = storedHash ?? this.currentSettings.app_pin_hash;
    if (!targetHash) return false;
    const parts = targetHash.split(':');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const candidate = await this.hashPin(pin, parts[1]);
    return candidate === targetHash;
  }

  public async unlockWithPin(pin: string): Promise<boolean> {
    const ok = await this.verifyPin(pin);
    if (ok) {
      this.isLocked$.next(false);
    }
    return ok;
  }

  public lockApp(): void {
    if (this.currentSettings.pin_lock_enabled && this.currentSettings.app_pin_hash) {
      this.isLocked$.next(true);
    }
  }
}
