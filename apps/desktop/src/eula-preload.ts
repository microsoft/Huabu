// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { contextBridge, ipcRenderer } from 'electron';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula' with { 'resolution-mode': 'import' };

const api: DesktopEulaApi = {
  read: () => ipcRenderer.invoke('eula:read') as Promise<DesktopEulaDocument>,
  respond: (decision) =>
    ipcRenderer.invoke('eula:respond', decision) as Promise<void>,
  setLanguage: (language) =>
    ipcRenderer.invoke('eula:set-language', language) as Promise<void>,
};
contextBridge.exposeInMainWorld('huabuEula', api);
