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

/**
 * How the agreement was left. Closing the window answers nothing, and
 * declining does not leave it at all: it stays until the app has quit.
 */
export type EulaOutcome = 'agree' | 'close' | 'window-closed';

/** What the main process does with an answer, while the dialog still shows. */
export interface EulaAnswers {
  /**
   * Record the acceptance. The dialog closes only once this has succeeded; a
   * failure is shown in it, and it can be answered again.
   */
  agree: () => Promise<void>;
  /**
   * Quit. The dialog stays where it is, so a quit that is cancelled or fails
   * leaves the app as out of reach as before.
   */
  decline: () => void;
}

/** The app's interface language, which the agreement reads and may change. */
export interface EulaLanguage {
  get: () => string | null;
  set: (language: string) => void;
}

/** The agreement being shown, or about to be, by the window it is for. */
const pending = new WeakMap<BrowserWindow, Promise<EulaOutcome>>();
/** The agreement's view while it shows, by the window it covers. */
const shown = new WeakMap<BrowserWindow, WebContentsView>();
/** Takes the keys back for the agreement over a window, from what it covers. */
const guards = new WeakMap<BrowserWindow, () => void>();
/** How to close an agreement that is only being read, by its window. */
const dismissals = new WeakMap<BrowserWindow, () => void>();

/**
 * Close the agreement over this window if it is one opened to be read, as
 * its own Close button does. One that has to be answered stays.
 */
export function dismissEula(window: BrowserWindow): void {
  dismissals.get(window)?.();
}

/**
 * Put the agreement back above every other view of the window. A view added
 * later goes above earlier ones, so whoever adds one to a main window calls
 * this straight after; it does nothing when no agreement is showing.
 */
export function raiseEula(window: BrowserWindow): void {
  const view = shown.get(window);
  if (!view || window.isDestroyed()) return;
  const { children } = window.contentView;
  if (children[children.length - 1] !== view)
    window.contentView.addChildView(view);
  // The view just added is watched too, and gives back any focus it took.
  guards.get(window)?.();
}

/**
 * Show the agreement as a dialog over the whole main window and answer how
 * it was left.
 *
 * The dialog is a page shipped with the desktop app, in a view of its own
 * laid over every other view of the window. Whatever the Server serves
 * underneath (another machine's, or an older version's) can neither draw
 * over it nor be reached through it, and the text is the one packaged with
 * this app. A second request for the same window joins the first.
 */
export function showEula(
  window: BrowserWindow,
  mode: DesktopEulaMode,
  language: EulaLanguage,
  answers?: EulaAnswers,
): Promise<EulaOutcome> {
  // A window that replaces a closed one starts over; it does not join the
  // request of a window that is gone.
  const joined = pending.get(window);
  if (joined) return joined;
  const request = openEula(window, mode, language, answers).finally(() => {
    pending.delete(window);
  });
  pending.set(window, request);
  return request;
}

function openEula(
  window: BrowserWindow,
  mode: DesktopEulaMode,
  language: EulaLanguage,
  answers?: EulaAnswers,
): Promise<EulaOutcome> {
  if (window.isDestroyed()) return Promise.resolve('window-closed');
  // The view goes over the window before anything is awaited, so the app is
  // never within reach while the text is still being read. The page waits for
  // the text; a text that cannot be read leaves the page saying so, in place.
  const text = readFile(
    app.isPackaged
      ? join(process.resourcesPath, 'EULA.txt')
      : join(app.getAppPath(), 'packaging', 'EULA.txt'),
    'utf8',
  ).then((value) => {
    if (!value.trim()) throw new Error('The packaged EULA is empty.');
    return value;
  });
  text.catch((error: unknown) => {
    console.error('[desktop] Could not read the EULA:', error);
  });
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
    // Whatever takes keyboard focus underneath (a Tab restored as the app
    // starts) gives it straight back: keys go to the agreement only.
    const keepFocus = (): void => {
      if (!settled && !window.isDestroyed() && window.isFocused())
        contents.focus();
    };
    // A page underneath that takes focus (a Tab restored and shown as the
    // app starts focuses itself) is told apart by its own `focus` event, which
    // arrives after the agreement's `blur`; both hand the keys back.
    const watched = new Set<Electron.WebContents>();
    // After the page's own focus has landed, not in the middle of it.
    const reclaim = (): void => void setImmediate(keepFocus);
    const guard = (): void => {
      if (settled || window.isDestroyed()) return;
      const underneath = [
        window.webContents,
        ...window.contentView.children.flatMap((child) =>
          child !== view && child instanceof WebContentsView
            ? [child.webContents]
            : [],
        ),
      ];
      for (const other of underneath) {
        if (watched.has(other) || other.isDestroyed()) continue;
        watched.add(other);
        other.on('focus', reclaim);
      }
      if (underneath.some((other) => !other.isDestroyed() && other.isFocused()))
        keepFocus();
    };
    let settled = false;
    const finish = (outcome: EulaOutcome, error?: Error): void => {
      if (settled) return;
      settled = true;
      shown.delete(window);
      guards.delete(window);
      dismissals.delete(window);
      contents.off('blur', keepFocus);
      for (const other of watched)
        if (!other.isDestroyed()) other.off('focus', reclaim);
      ipcMain.removeHandler('eula:read');
      ipcMain.removeHandler('eula:respond');
      ipcMain.removeHandler('eula:set-language');
      if (!window.isDestroyed()) {
        window.off('resize', cover);
        window.off('focus', keepFocus);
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
    ipcMain.handle('eula:read', async (event): Promise<DesktopEulaDocument> => {
      assertSender(event);
      return {
        text: await text,
        version: EULA_VERSION,
        mode,
        language: language.get(),
        topInset: TITLE_BAR_HEIGHT,
      };
    });
    ipcMain.handle('eula:respond', async (event, decision: unknown) => {
      assertSender(event);
      if (mode === 'view' && decision === 'close') finish('close');
      else if (mode !== 'view' && answers && decision === 'agree') {
        // Recorded first: the dialog does not go before the acceptance is kept.
        await answers.agree();
        finish('agree');
      } else if (mode !== 'view' && answers && decision === 'decline')
        answers.decline();
      else throw new Error('Invalid EULA decision.');
    });
    ipcMain.handle('eula:set-language', (event, value: unknown) => {
      assertSender(event);
      if (typeof value !== 'string' || value.length > 32)
        throw new Error('Invalid language.');
      language.set(value);
    });
    window.on('resize', cover);
    // Focus taken underneath while Huabu was in the background is taken back
    // when the window is returned to.
    window.on('focus', keepFocus);
    window.on('closed', onClosed);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.once('render-process-gone', (_event, details) =>
      finish('close', new Error(`The EULA page stopped: ${details.reason}`)),
    );
    cover();
    shown.set(window, view);
    guards.set(window, guard);
    if (mode === 'view') dismissals.set(window, () => finish('close'));
    window.contentView.addChildView(view);
    contents.on('blur', keepFocus);
    contents.once('did-finish-load', () => {
      contents.focus();
      guard();
    });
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
