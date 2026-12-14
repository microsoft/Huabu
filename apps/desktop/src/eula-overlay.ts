// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { app, ipcMain, WebContentsView, type BrowserWindow } from 'electron';

import { EULA_VERSION } from './eula-consent.js';
import { TITLE_BAR_HEIGHT } from './title-bar.js';

import type {
  DesktopEulaDocument,
  DesktopEulaMode,
} from '@huabu/shared/desktop-eula' with { 'resolution-mode': 'import' };

/** How the agreement was left. Closing the window answers nothing. */
export type EulaOutcome = 'agree' | 'decline' | 'close' | 'window-closed';

/** The app's interface language, which the agreement reads and may change. */
export interface EulaLanguage {
  get: () => string | null;
  set: (language: string) => void;
}

let pending: Promise<EulaOutcome> | undefined;

/**
 * Show the agreement as a dialog over the whole main window and answer how
 * it was left.
 *
 * The dialog is a page shipped with the desktop app, in a view of its own
 * laid over every other view of the window. Whatever the Server serves
 * underneath (another machine's, or an older version's) can neither draw
 * over it nor be reached through it, and the text is the one packaged with
 * this app. One agreement is shown at a time; a second request joins it.
 */
export function showEula(
  window: BrowserWindow,
  mode: DesktopEulaMode,
  language: EulaLanguage,
): Promise<EulaOutcome> {
  pending ??= openEula(window, mode, language).finally(() => {
    pending = undefined;
  });
  return pending;
}

async function openEula(
  window: BrowserWindow,
  mode: DesktopEulaMode,
  language: EulaLanguage,
): Promise<EulaOutcome> {
  const text = await readFile(
    app.isPackaged
      ? join(process.resourcesPath, 'EULA.txt')
      : join(app.getAppPath(), 'packaging', 'EULA.txt'),
    'utf8',
  );
  if (!text.trim()) throw new Error('The packaged EULA is empty.');
  if (window.isDestroyed()) return 'window-closed';
  const htmlPath = join(__dirname, 'eula', 'eula.html');
  const expectedUrl = pathToFileURL(htmlPath).href;
  return new Promise<EulaOutcome>((resolve, reject) => {
    const view = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, 'eula-preload.js'),
        partition: 'huabu-eula',
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: false,
      },
    });
    const contents = view.webContents;
    // The page paints its own scrim; the app shows through the rest.
    view.setBackgroundColor('#00000000');
    contents.session.setPermissionRequestHandler(
      (_contents, _permission, callback) => callback(false),
    );
    contents.session.setPermissionCheckHandler(() => false);
    const cover = (): void => {
      const { width, height } = window.getContentBounds();
      view.setBounds({ x: 0, y: 0, width, height });
    };
    // Views added later (a Tab opening as the app starts) go above earlier
    // ones; adding this one again puts it back on top. It is left alone
    // while it already is.
    const raise = (): void => {
      if (window.isDestroyed()) return;
      const { children } = window.contentView;
      if (children[children.length - 1] !== view)
        window.contentView.addChildView(view);
    };
    const raiseTimer = setInterval(raise, 250);
    let settled = false;
    const finish = (outcome: EulaOutcome, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearInterval(raiseTimer);
      ipcMain.removeHandler('eula:read');
      ipcMain.removeHandler('eula:respond');
      ipcMain.removeHandler('eula:set-language');
      if (!window.isDestroyed()) {
        window.off('resize', cover);
        window.off('closed', onClosed);
        window.contentView.removeChildView(view);
      }
      if (!contents.isDestroyed()) contents.close();
      if (error) reject(error);
      else resolve(outcome);
    };
    const onClosed = (): void => finish('window-closed');
    const assertSender = (event: Electron.IpcMainInvokeEvent): void => {
      if (
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        event.senderFrame.url !== expectedUrl
      ) {
        throw new Error('EULA IPC is restricted to the local license page.');
      }
    };
    ipcMain.handle('eula:read', (event): DesktopEulaDocument => {
      assertSender(event);
      return {
        text,
        version: EULA_VERSION,
        mode,
        language: language.get(),
        topInset: TITLE_BAR_HEIGHT,
      };
    });
    ipcMain.handle('eula:respond', (event, decision: unknown) => {
      assertSender(event);
      if (mode === 'view' && decision === 'close') finish('close');
      else if (mode !== 'view' && decision === 'agree') finish('agree');
      else if (mode !== 'view' && decision === 'decline') finish('decline');
      else throw new Error('Invalid EULA decision.');
    });
    ipcMain.handle('eula:set-language', (event, value: unknown) => {
      assertSender(event);
      if (typeof value !== 'string' || value.length > 32)
        throw new Error('Invalid language.');
      language.set(value);
    });
    window.on('resize', cover);
    window.on('closed', onClosed);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.once('render-process-gone', (_event, details) =>
      finish('close', new Error(`The EULA page stopped: ${details.reason}`)),
    );
    cover();
    raise();
    // Keys go to the agreement, not to the page underneath.
    contents.once('did-finish-load', () => contents.focus());
    void contents
      .loadFile(htmlPath)
      .catch((error: unknown) =>
        finish(
          'close',
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
  });
}
