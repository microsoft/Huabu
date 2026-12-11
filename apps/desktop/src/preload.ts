// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Preload script — runs in an isolated context with access to both
 * the DOM and a limited set of Node.js APIs.
 *
 * Expose only runtime constants and narrow native capabilities through
 * contextBridge. Application data uses the selected Server's HTTP API;
 * local-Agent IPC exposes lifecycle controls and state, never credentials
 * or arbitrary process execution.
 *
 * Compatible with `webPreferences.sandbox: true` — only touches
 * `contextBridge`, `process.versions` and `process.platform`, all
 * of which are available inside the renderer sandbox.
 *
 * ⚠️ Sandbox constraint: Electron's sandboxed preload uses a
 * polyfilled `require` that ONLY resolves a tiny allowlist of
 * built-in modules (`events`, `timers`, `url`, and a limited
 * `electron`). It cannot `require('./local-file.js')`. That's
 * why `TITLE_BAR_HEIGHT` is duplicated here as a literal instead
 * of imported from `./title-bar.ts` — importing a sibling module
 * crashes preload with "module not found" and silently kills the
 * `contextBridge` exposure, breaking every Electron-only UI bit.
 *
 * If you change the value below, **also update**
 * `apps/desktop/src/title-bar.ts` to match — main.ts feeds that
 * constant to the Windows title-bar configuration. The main Shell's
 * native overlay is one pixel shorter than this HTML strip so its
 * bottom divider remains visible below the OS-drawn caption buttons.
 */

import { contextBridge, ipcRenderer } from 'electron';

import type { LocalAgentState } from './local-agent.js';
import type {
  DESKTOP_BRIDGE_PROTOCOL as SharedBridgeProtocol,
  DesktopTabNavigation,
  DesktopTabNotice,
  DesktopTabReport,
  DesktopTabResult,
  DesktopTabsApi,
  DesktopTabsSnapshot,
} from '@huabu/shared/desktop-tabs' with { 'resolution-mode': 'import' };

/**
 * Height (CSS pixels) of the HTML title bar strip. MUST match
 * `TITLE_BAR_HEIGHT` in `./title-bar.ts` — see header comment.
 */
const TITLE_BAR_HEIGHT = 36;
/**
 * The bridge protocol this desktop app speaks. A sandboxed preload cannot
 * import the shared constant, so the number is written again here; its type
 * is the shared constant's, so a different number does not compile.
 */
const DESKTOP_BRIDGE_PROTOCOL: typeof SharedBridgeProtocol = 1;
const isRemoteServer = process.argv.includes('--huabu-remote-server');
const readArgument = (name: string): string =>
  decodeURIComponent(
    process.argv
      .find((arg) => arg.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? '',
  );
const desktopRole = readArgument('--huabu-desktop-role');
const subscribe = <T>(
  channel: string,
  callback: (value: T) => void,
): (() => void) => {
  const listener = (_event: unknown, value: T): void => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};
const tabs: DesktopTabsApi | undefined =
  desktopRole === 'shell' || desktopRole === 'home' || desktopRole === 'space'
    ? {
        context: {
          role: desktopRole,
          workspaceId: readArgument('--huabu-workspace-id') || null,
          canvasId: readArgument('--huabu-canvas-id') || null,
        },
        getPreference: (key) =>
          ipcRenderer.sendSync('tabs:get-preference', key),
        storageSnapshot: (legacy) =>
          ipcRenderer.sendSync('tabs:storage-snapshot', legacy),
        setPreference: (key, value, expectedValue) =>
          ipcRenderer.sendSync(
            'tabs:set-preference',
            key,
            value,
            expectedValue,
          ),
        onPreference: (callback) => subscribe('tabs:preference', callback),
        getState: () =>
          ipcRenderer.invoke('tabs:get-state') as Promise<DesktopTabsSnapshot>,
        onState: (callback) => subscribe('tabs:state', callback),
        open: (target) =>
          ipcRenderer.invoke('tabs:open', target) as Promise<DesktopTabResult>,
        activate: (target) =>
          ipcRenderer.invoke(
            'tabs:activate',
            target,
          ) as Promise<DesktopTabResult>,
        close: (id) =>
          ipcRenderer.invoke('tabs:close', id) as Promise<DesktopTabResult>,
        reload: (id) =>
          ipcRenderer.invoke('tabs:reload', id) as Promise<DesktopTabResult>,
        command: (command) =>
          ipcRenderer.invoke(
            'tabs:command',
            command,
          ) as Promise<DesktopTabResult>,
        onHomeMenu: (callback) => subscribe('tabs:home-menu', callback),
        ready: () => ipcRenderer.send('tabs:ready'),
        report: (report: DesktopTabReport) =>
          ipcRenderer.send('tabs:report', report),
        notify: (notice: DesktopTabNotice) =>
          ipcRenderer.send('tabs:notify', notice),
        workspaceReady: (id) =>
          ipcRenderer.invoke(
            'tabs:workspace-ready',
            id,
          ) as Promise<DesktopTabResult>,
        beginWorkspaceChange: () =>
          ipcRenderer.invoke(
            'tabs:begin-workspace-change',
          ) as Promise<DesktopTabResult>,
        endWorkspaceChange: () =>
          ipcRenderer.invoke(
            'tabs:end-workspace-change',
          ) as Promise<DesktopTabResult>,
        onNavigate: (callback: (target: DesktopTabNavigation) => void) =>
          subscribe('tabs:navigate', callback),
        onPrepareClose: (callback) => subscribe('tabs:prepare-close', callback),
        onSpacesDeleted: (callback) =>
          subscribe('tabs:spaces-deleted', callback),
        keepPrepareCloseAlive: (id) =>
          ipcRenderer.send('tabs:preparing-close', id),
        onClosePrepared: (callback) =>
          subscribe('tabs:close-prepared', callback),
        finishPrepareClose: (id, result) =>
          ipcRenderer.send('tabs:finish-close', id, result),
        onResume: (callback) => subscribe('tabs:resume', callback),
      }
    : undefined;

/**
 * Another site's web page, shown by the main process in a view of its own
 * over the rectangle a Space's page names. See `page-previews.ts`.
 */
const pagePreview =
  desktopRole === 'space'
    ? {
        show: (
          id: string,
          url: string,
        ): Promise<{ ok: true } | { ok: false; error: string }> =>
          ipcRenderer.invoke('page-preview:show', id, url) as Promise<
            { ok: true } | { ok: false; error: string }
          >,
        place: (
          id: string,
          rect: { x: number; y: number; width: number; height: number },
        ): void => ipcRenderer.send('page-preview:place', id, rect),
        /** Resolves to a picture of the page to show while it is away. */
        hide: (id: string): Promise<string | null> =>
          ipcRenderer.invoke('page-preview:hide', id) as Promise<string | null>,
        reload: (id: string): void =>
          ipcRenderer.send('page-preview:reload', id),
        close: (id: string): void => ipcRenderer.send('page-preview:close', id),
        onState: (
          callback: (state: {
            id: string;
            loading: boolean;
            error: string | null;
          }) => void,
        ) => subscribe('page-preview:state', callback),
        onFocus: (callback: (id: string) => void) =>
          subscribe('page-preview:focus', callback),
      }
    : undefined;

contextBridge.exposeInMainWorld('electronBridge', {
  eula: {
    open: (): Promise<void> => ipcRenderer.invoke('eula:open') as Promise<void>,
  },
  ...(tabs ? { tabs } : {}),
  /** Lets the web app tell a desktop app older or newer than itself. */
  protocol: DESKTOP_BRIDGE_PROTOCOL,
  ...(pagePreview ? { pagePreview } : {}),
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  /** Flag for the web app to detect it is running inside Electron. */
  isElectron: true,
  /** Remote mode must not expose client-machine filesystem affordances. */
  isRemoteServer,
  ...(isRemoteServer
    ? {
        localAgent: {
          getState: (): Promise<LocalAgentState> =>
            ipcRenderer.invoke('local-agent:get-state'),
          setEnabled: (enabled: boolean): Promise<LocalAgentState> =>
            ipcRenderer.invoke('local-agent:set-enabled', enabled),
          onState: (
            callback: (state: LocalAgentState) => void,
          ): (() => void) => {
            const listener = (_event: unknown, state: LocalAgentState): void =>
              callback(state);
            ipcRenderer.on('local-agent:state', listener);
            return () =>
              ipcRenderer.removeListener('local-agent:state', listener);
          },
        },
      }
    : {}),
  /**
   * `process.platform` value forwarded to the renderer. Used by the
   * custom title bar (`WindowChrome`) to leave a left-side gutter on
   * macOS for the traffic-light buttons.
   */
  platform: process.platform,
  /**
   * Height (CSS pixels) of the HTML title bar strip. Sourced from the
   * same `title-bar.ts` constant that the main process feeds to
   * the Windows title-bar configuration, so the renderer can size its
   * HTML strip without re-declaring the magic number. The main Shell
   * reserves the strip's last pixel below the native overlay for a divider.
   */
  titleBarHeight: TITLE_BAR_HEIGHT,
  window: {
    isFullScreen: (): Promise<boolean> =>
      ipcRenderer.invoke('window:is-fullscreen') as Promise<boolean>,
    onFullScreenChange: (cb: (fullScreen: boolean) => void): (() => void) => {
      const listener = (_event: unknown, fullScreen: boolean): void => {
        cb(fullScreen);
      };
      ipcRenderer.on('window:fullscreen', listener);
      return () => {
        ipcRenderer.removeListener('window:fullscreen', listener);
      };
    },
  },

  diagnostics: {
    openServerLog: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('diagnostics:open-server-log') as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    openDeveloperTools: (): Promise<
      { ok: true } | { ok: false; error: string }
    > =>
      ipcRenderer.invoke('diagnostics:open-developer-tools') as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    getSystemInfo: (): Promise<{
      appVersion: string;
      platform: NodeJS.Platform;
      osRelease: string;
      architecture: string;
      electronVersion: string;
    }> =>
      ipcRenderer.invoke('diagnostics:get-system-info') as Promise<{
        appVersion: string;
        platform: NodeJS.Platform;
        osRelease: string;
        architecture: string;
        electronVersion: string;
      }>,
  },

  /**
   * Native macOS menu bar bridge. `configure` pushes localized labels +
   * capability flags to the main process so it can (re)build the menu in
   * the in-app language; `onCommand` subscribes to menu-item activations
   * so the renderer can dispatch them onto the same handlers that back
   * the in-app `AppMenu`. No-op on Windows / Linux (no native menu bar).
   */
  menu: {
    configure: (config: unknown): void => {
      ipcRenderer.send('menu:configure', config);
    },
    onCommand: (cb: (command: string) => void): (() => void) => {
      const listener = (_event: unknown, command: string): void => {
        cb(command);
      };
      ipcRenderer.on('menu:command', listener);
      return () => {
        ipcRenderer.removeListener('menu:command', listener);
      };
    },
  },

  /**
   * Native OS dialogs forwarded from the main process. Currently only
   * `pickFolder` is exposed — used by Settings panels and the
   * workspace setup flow to swap the server's legacy PowerShell
   * `FolderBrowserDialog` for Electron's modern `openDirectory`
   * dialog (IFileOpenDialog on Windows, NSOpenPanel on macOS).
   */
  ...(isRemoteServer
    ? {}
    : {
        // The local Server's files: the system browser cannot open them.
        files: {
          open: (url: string): Promise<void> =>
            ipcRenderer.invoke('files:open', url) as Promise<void>,
        },
        dialog: {
          pickFolder: (
            title?: string,
          ): Promise<
            { ok: true; path: string } | { ok: false; reason: 'cancelled' }
          > =>
            ipcRenderer.invoke('dialog:pick-folder', title) as Promise<
              { ok: true; path: string } | { ok: false; reason: 'cancelled' }
            >,
        },
      }),

  /**
   * Auto-update bridge (electron-updater). Real update operations only
   * work in the packaged app; unpackaged dev runs return an unavailable
   * result instead of throwing. The main process drives the check →
   * download → install lifecycle and pushes every transition over
   * `update:status`; `getState` returns the latest snapshot so a
   * freshly-mounted renderer can sync immediately. The `check` /
   * `download` / `install` actions map onto explicit user intent —
   * nothing downloads or restarts without a click.
   */
  updater: {
    check: (): Promise<
      { ok: true; status: unknown } | { ok: false; error: string }
    > =>
      ipcRenderer.invoke('update:check') as Promise<
        { ok: true; status: unknown } | { ok: false; error: string }
      >,
    download: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('update:download') as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    install: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('update:install') as Promise<
        { ok: true } | { ok: false; error: string }
      >,
    getState: (): Promise<unknown> =>
      ipcRenderer.invoke('update:get-state') as Promise<unknown>,
    onStatus: (cb: (status: unknown) => void): (() => void) => {
      const listener = (_event: unknown, status: unknown): void => {
        cb(status);
      };
      ipcRenderer.on('update:status', listener);
      return () => {
        ipcRenderer.removeListener('update:status', listener);
      };
    },
  },
});
