// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Detect whether the renderer is hosted inside the Huabu Electron
 * shell, and access the small set of constants the preload script
 * forwards via `contextBridge.exposeInMainWorld('electronBridge', …)`.
 *
 * In a plain browser (vite dev server, deployed SPA) `window.electronBridge`
 * is simply undefined, and both helpers below report "not Electron".
 *
 * Despite living under `apps/web/src/hooks/`, neither export is a real
 * React hook — they are plain synchronous reads of a global. Naming
 * them `useElectron` / `useIsElectron` previously tricked
 * `react-hooks/rules-of-hooks` and humans into treating them as hooks.
 * They are now `getElectronBridge()` and `isElectron()` to make the
 * non-hook nature obvious; safe to call from anywhere, including
 * outside the render phase.
 */

import { APP_NAME } from '@/config/app';
import { copyToClipboard } from '@/utils/io/clipboard';

import type {
  DesktopTabResult,
  DesktopTabsApi,
} from '@huabu/shared/desktop-tabs';

interface ElectronWindowApi {
  isFullScreen: () => Promise<boolean>;
  onFullScreenChange: (cb: (fullScreen: boolean) => void) => () => void;
}

export function requireDesktopTabSuccess(result: DesktopTabResult): void {
  if (!result.ok) throw new Error(result.error);
}

export interface ElectronSystemInfo {
  appVersion: string;
  platform: NodeJS.Platform;
  osRelease: string;
  architecture: string;
  electronVersion: string;
}

type DiagnosticsActionResult = { ok: true } | { ok: false; error: string };

interface ElectronDiagnosticsApi {
  openServerLog: () => Promise<DiagnosticsActionResult>;
  openDeveloperTools: () => Promise<DiagnosticsActionResult>;
  getSystemInfo: () => Promise<ElectronSystemInfo>;
}

/**
 * Labels forwarded to the native macOS menu bar. Covers both custom
 * items and standard `role` items — Electron's built-in role labels are
 * English-only and do not track a language switch, so we push explicit
 * localized labels for all of them to keep the menu in the in-app
 * language.
 */
interface ElectronMenuLabels {
  file: string;
  edit: string;
  view: string;
  window: string;
  help: string;
  about: string;
  services: string;
  hide: string;
  hideOthers: string;
  unhide: string;
  quit: string;
  undo: string;
  redo: string;
  cut: string;
  copy: string;
  paste: string;
  pasteAndMatchStyle: string;
  selectAll: string;
  minimize: string;
  zoom: string;
  front: string;
  close: string;
  toggleFullScreen: string;
  newCanvas: string;
  import: string;
  switchWorkspace: string;
  settings: string;
  checkForUpdates: string;
  userHandbook: string;
  keyboardShortcuts: string;
  troubleshooting: string;
  openServerLog: string;
  openDeveloperTools: string;
  copySystemInfo: string;
}

/**
 * Native macOS menu bar bridge. On macOS the workspace-level actions
 * live in the OS menu bar (platform convention) rather than the in-app
 * `AppMenu` dropdown; both surfaces reuse the same renderer handlers.
 * On Windows / Linux these calls are harmless no-ops — there is no
 * native menu bar and the title-bar dropdown stays the entry point.
 */
interface ElectronMenuApi {
  /**
   * Push localized labels + capability flags to the main process so it
   * can (re)build the menu bar. Call on mount and whenever the language
   * or `canChangeWorkspace` capability changes.
   */
  configure: (config: {
    labels: ElectronMenuLabels;
    canChangeWorkspace: boolean;
    canCheckForUpdates: boolean;
  }) => void;
  /**
   * Subscribe to native menu-item activations; returns an unsubscribe
   * function. Command ids: 'new-canvas' | 'import-canvas' |
   * 'switch-workspace' | 'open-settings' | 'open-handbook' |
   * 'open-shortcuts'.
   */
  onCommand: (cb: (command: string) => void) => () => void;
}

/**
 * Native OS dialogs forwarded from the Electron main process.
 *
 * `pickFolder` swaps the server's legacy PowerShell folder picker for
 * Electron's `dialog.showOpenDialog({ properties: ['openDirectory'] })`,
 * which uses the modern Vista+ IFileOpenDialog on Windows (Explorer
 * sidebar + path bar + "New folder" button) and NSOpenPanel on macOS.
 *
 * The result shape mirrors `PickFolderResult` from `@huabu/shared`
 * minus the `'no-picker'` reason — Electron always has a GUI, so only
 * `'cancelled'` is possible on the non-`ok` branch.
 */
/** Present only when the desktop app runs its own local Server. */
interface ElectronFilesApi {
  open: (url: string) => Promise<void>;
}

export interface PagePreviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PagePreviewState {
  id: string;
  loading: boolean;
  error: string | null;
}

/**
 * Another site's web page, shown by the desktop app in a view of its own
 * over a rectangle of this page. Present only in a Space's Tab.
 */
export interface ElectronPagePreviewApi {
  show: (
    id: string,
    url: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** `rect` is in this page's CSS pixels, from its top-left corner. */
  place: (id: string, rect: PagePreviewRect) => void;
  /** Resolves to a picture of the page to show while it is away. */
  hide: (id: string) => Promise<string | null>;
  reload: (id: string) => void;
  close: (id: string) => void;
  onState: (callback: (state: PagePreviewState) => void) => () => void;
  /** The user clicked into the page, which this page cannot see. */
  onFocus: (callback: (id: string) => void) => () => void;
}

interface ElectronDialogApi {
  pickFolder: (
    title?: string,
  ) => Promise<{ ok: true; path: string } | { ok: false; reason: 'cancelled' }>;
}

/**
 * Snapshot of the desktop auto-update lifecycle. Kept in lockstep with
 * the `UpdateStatus` type in `apps/desktop/src/updater.ts` (the main
 * process emits exactly these shapes over the `update:status` channel).
 */
export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | {
      state: 'available';
      version: string;
      releaseNotes?: string;
      releaseDate?: string;
    }
  | { state: 'not-available'; version: string }
  | {
      state: 'downloading';
      percent: number;
      transferred: number;
      total: number;
      bytesPerSecond: number;
    }
  | { state: 'downloaded'; version: string }
  | { state: 'error'; message: string };

type UpdateActionResult = { ok: true } | { ok: false; error: string };
type UpdateCheckResult =
  | { ok: true; status: UpdateStatus }
  | { ok: false; error: string };

/**
 * Desktop auto-update bridge (electron-updater). Present only inside the
 * packaged Electron shell; the whole `updater` field is absent in the
 * browser. Actions map onto explicit user intent — `download` and
 * `install` never fire without a click. `onStatus` streams every
 * lifecycle transition; `getState` returns the latest snapshot for a
 * freshly-mounted subscriber.
 */
interface ElectronUpdaterApi {
  check: () => Promise<UpdateCheckResult>;
  download: () => Promise<UpdateActionResult>;
  install: () => Promise<UpdateActionResult>;
  getState: () => Promise<UpdateStatus>;
  onStatus: (cb: (status: UpdateStatus) => void) => () => void;
}

export interface ElectronLocalAgentState {
  enabled: boolean;
  agentletId?: string;
  device?: { agentletId: string; displayName: string; version: string };
  status:
    | 'disabled'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'stopping'
    | 'authorization-required'
    | 'error';
  error: string | null;
}

interface ElectronBridge {
  versions: {
    node: string;
    chrome: string;
    electron: string;
  };
  isElectron: true;
  /**
   * The `DESKTOP_BRIDGE_PROTOCOL` the desktop app was built with. Missing in
   * a desktop app that predates the number.
   */
  protocol?: number;
  /** Whether Electron is connected to a separately hosted Huabu Server. */
  isRemoteServer: boolean;
  localAgent?: {
    getState(): Promise<ElectronLocalAgentState>;
    setEnabled(enabled: boolean): Promise<ElectronLocalAgentState>;
    onState(callback: (state: ElectronLocalAgentState) => void): () => void;
  };
  /** Forwarded `process.platform` value: 'win32' | 'darwin' | 'linux' | ... */
  platform: NodeJS.Platform;
  /**
   * Height (CSS pixels) of the HTML title bar strip. Forwarded from
   * the main process's `TITLE_BAR_HEIGHT` constant so the renderer's
   * `WindowChrome` can size itself without re-declaring the magic
   * number. Always present when the bridge itself is present.
   */
  titleBarHeight: number;
  window?: ElectronWindowApi;
  diagnostics?: ElectronDiagnosticsApi;
  eula?: { open(): Promise<void> };
  dialog?: ElectronDialogApi;
  files?: ElectronFilesApi;
  pagePreview?: ElectronPagePreviewApi;
  menu?: ElectronMenuApi;
  updater?: ElectronUpdaterApi;
  tabs?: DesktopTabsApi;
}
declare global {
  interface Window {
    electronBridge?: ElectronBridge;
  }
}

/**
 * Returns the Electron bridge if present, or `null` in the browser.
 * Plain function — not a React hook. Safe to call from event
 * handlers, module top-level, render bodies, etc.
 */
export function getElectronBridge(): ElectronBridge | null {
  if (typeof window === 'undefined') return null;
  return window.electronBridge ?? null;
}

/**
 * Shorthand boolean for the most common check. Equivalent to
 * `getElectronBridge() !== null`. Plain function — not a React hook.
 */
export function isElectron(): boolean {
  return getElectronBridge() !== null;
}

const PLATFORM_LABELS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

export function formatSystemInfo(info: ElectronSystemInfo): string {
  const platform = PLATFORM_LABELS[info.platform] ?? info.platform;
  return [
    `${APP_NAME}: ${info.appVersion}`,
    `OS: ${platform} ${info.osRelease}`,
    `Architecture: ${info.architecture}`,
    `Electron: ${info.electronVersion}`,
  ].join('\n');
}

/**
 * Open a file this Server stores from a link that would otherwise leave for
 * the system browser. The desktop app's local Server admits only the app's
 * own windows, so the browser would be refused; the app shows an image in a
 * window of its own and saves anything else. Returns whether the desktop app
 * took the link, so a caller in a plain browser lets it proceed.
 */
export function openServerFileInDesktop(url: string): boolean {
  const files = getElectronBridge()?.files;
  if (!files) return false;
  // Only what this Server serves. A link elsewhere, such as an image an
  // Agent left at its remote address, still belongs to the browser.
  let target: URL;
  try {
    target = new URL(url, window.location.href);
  } catch {
    return false;
  }
  if (
    target.origin !== window.location.origin ||
    !target.pathname.startsWith('/api/')
  )
    return false;
  void files.open(target.href).catch((error: unknown) => {
    console.error('[desktop] Could not open file:', error);
  });
  return true;
}

/**
 * `window.open(href, '_blank')`, except that a file this Server stores is
 * opened by the desktop app, which is the only thing its local Server admits.
 */
export function openInNewWindow(
  href: string,
  features = 'noopener,noreferrer',
): void {
  if (!openServerFileInDesktop(href)) window.open(href, '_blank', features);
}

function requireDiagnostics(): ElectronDiagnosticsApi {
  const diagnostics = getElectronBridge()?.diagnostics;
  if (!diagnostics) throw new Error('Desktop diagnostics are unavailable.');
  return diagnostics;
}

function assertActionSucceeded(result: DiagnosticsActionResult): void {
  if (!result.ok) throw new Error(result.error);
}

export function desktopDiagnosticsAvailable(): boolean {
  return !!getElectronBridge()?.diagnostics;
}

export async function openServerLog(): Promise<void> {
  assertActionSucceeded(await requireDiagnostics().openServerLog());
}

export async function openDeveloperTools(): Promise<void> {
  assertActionSucceeded(await requireDiagnostics().openDeveloperTools());
}

export async function copySystemInfo(): Promise<void> {
  const info = await requireDiagnostics().getSystemInfo();
  await copyToClipboard(formatSystemInfo(info));
}
