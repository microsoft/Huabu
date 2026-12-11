// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { app, BrowserWindow, ipcMain } from 'electron';

import { EULA_VERSION } from './eula-consent.js';
import { WINDOWS_TITLE_BAR_OVERLAY } from './title-bar.js';

import type { DesktopEulaDocument } from '@huabu/shared/desktop-eula' with {
  'resolution-mode': 'import',
};

let activeWindow: BrowserWindow | null = null;
let pending: Promise<boolean> | undefined;

export function showEula(
  requiresAcceptance: boolean,
  parent?: BrowserWindow,
): Promise<boolean> {
  if (pending) {
    activeWindow?.show();
    activeWindow?.focus();
    return pending;
  }
  pending = openEula(requiresAcceptance, parent).finally(() => {
    pending = undefined;
  });
  return pending;
}

async function openEula(
  requiresAcceptance: boolean,
  parent?: BrowserWindow,
): Promise<boolean> {
  const text = await readFile(
    app.isPackaged
      ? join(process.resourcesPath, 'EULA.txt')
      : join(app.getAppPath(), 'packaging', 'EULA.txt'),
    'utf8',
  );
  if (!text.trim()) throw new Error('The packaged EULA is empty.');
  const htmlPath = join(__dirname, 'eula', 'eula.html');
  const expectedUrl = pathToFileURL(htmlPath).href;
  return new Promise<boolean>((resolve, reject) => {
    const window = new BrowserWindow({
      width: 1000,
      height: 760,
      minWidth: 640,
      minHeight: 480,
      show: false,
      title: 'Huabu End-User License Agreement',
      autoHideMenuBar: true,
      modal: true,
      ...(process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden',
            titleBarOverlay: WINDOWS_TITLE_BAR_OVERLAY,
          }
        : {}),
      ...(parent ? { parent } : {}),
      webPreferences: {
        preload: join(__dirname, 'eula-preload.js'),
        partition: 'huabu-eula',
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: false,
      },
    });
    activeWindow = window;
    window.setMenu(null);
    window.webContents.session.setPermissionRequestHandler(
      (_contents, _permission, callback) => callback(false),
    );
    window.webContents.session.setPermissionCheckHandler(() => false);
    let settled = false;
    const finish = (accepted: boolean, error?: Error): void => {
      if (settled) return;
      settled = true;
      ipcMain.removeHandler('eula:read');
      ipcMain.removeHandler('eula:respond');
      activeWindow = null;
      if (!window.isDestroyed()) window.destroy();
      if (error) reject(error);
      else resolve(accepted);
    };
    const assertSender = (event: Electron.IpcMainInvokeEvent): void => {
      if (
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== expectedUrl
      ) {
        throw new Error('EULA IPC is restricted to the local license window.');
      }
    };
    ipcMain.handle('eula:read', (event): DesktopEulaDocument => {
      assertSender(event);
      return { text, version: EULA_VERSION, requiresAcceptance };
    });
    ipcMain.handle('eula:respond', (event, decision: unknown) => {
      assertSender(event);
      if (
        requiresAcceptance
          ? decision !== 'agree' && decision !== 'decline'
          : decision !== 'close'
      ) {
        throw new Error('Invalid EULA decision.');
      }
      finish(decision === 'agree');
    });
    window.on('closed', () => finish(false));
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.once('render-process-gone', (_event, details) =>
      finish(false, new Error(`The EULA window stopped: ${details.reason}`)),
    );
    window.once('ready-to-show', () => {
      window.show();
      window.focus();
    });
    void window
      .loadFile(htmlPath)
      .catch((error: unknown) =>
        finish(
          false,
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
  });
}
