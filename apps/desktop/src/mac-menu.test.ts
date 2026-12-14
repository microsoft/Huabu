// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { BrowserWindow, Menu } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { applyApplicationMenu, setMenuLocked } from './mac-menu.js';

vi.mock('electron', () => ({
  app: { getName: () => 'Huabu' },
  ipcMain: { on: vi.fn() },
  BrowserWindow: class {
    close = vi.fn();
  },
  Menu: {
    buildFromTemplate: vi.fn(() => ({})),
    setApplicationMenu: vi.fn(),
  },
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, 'platform', { value: 'darwin' });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
});

function closeMenuItem() {
  const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
  const file = template?.find((item) => item.label === 'File');
  const submenu = file?.submenu;
  if (!Array.isArray(submenu)) throw new Error('Missing File menu');
  const item = submenu.find((entry) => entry.accelerator === 'CmdOrCtrl+W');
  if (!item?.click) throw new Error('Missing Close action');
  return item.click;
}

it('closes the active Space only when the main window is focused', () => {
  const main = new BrowserWindow();
  const closeTab = vi.fn();
  applyApplicationMenu(() => main, undefined, closeTab);
  closeMenuItem()({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(closeTab).toHaveBeenCalledOnce();
  expect(main.close).not.toHaveBeenCalled();
});

it('closes a focused auxiliary window without touching the active Space', () => {
  const main = new BrowserWindow();
  const auxiliary = new BrowserWindow();
  const closeTab = vi.fn();
  applyApplicationMenu(() => main, undefined, closeTab);
  closeMenuItem()(
    {} as Electron.MenuItem,
    auxiliary,
    {} as Electron.KeyboardEvent,
  );
  expect(auxiliary.close).toHaveBeenCalledOnce();
  expect(closeTab).not.toHaveBeenCalled();
  expect(main.close).not.toHaveBeenCalled();
});

it('does nothing when there is no focused window', () => {
  const main = new BrowserWindow();
  const closeTab = vi.fn();
  applyApplicationMenu(() => main, undefined, closeTab);
  closeMenuItem()(
    {} as Electron.MenuItem,
    undefined,
    {} as Electron.KeyboardEvent,
  );
  expect(closeTab).not.toHaveBeenCalled();
  expect(main.close).not.toHaveBeenCalled();
});

it('closes the focused main window normally when Tabs are not configured', () => {
  const main = new BrowserWindow();
  applyApplicationMenu(() => main);
  closeMenuItem()({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(main.close).toHaveBeenCalledOnce();
});

it('focuses active content before dispatching native Settings', () => {
  const main = new BrowserWindow();
  const contents = {
    isDestroyed: () => false,
    focus: vi.fn(),
    send: vi.fn(),
  };
  applyApplicationMenu(
    () => main,
    () => contents as never,
  );
  const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
  const submenu = template?.[0].submenu;
  if (!Array.isArray(submenu)) throw new Error('Missing application menu');
  const settings = submenu.find((item) => item.accelerator === 'CmdOrCtrl+,');
  if (!settings?.click) throw new Error('Missing Settings action');
  settings.click({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(contents.focus).toHaveBeenCalledOnce();
  expect(contents.send).toHaveBeenCalledWith('menu:command', 'open-settings');
  expect(contents.focus.mock.invocationCallOrder[0]).toBeLessThan(
    contents.send.mock.invocationCallOrder[0],
  );
});

it('switches off what acts on the app while the agreement waits, and back on after', () => {
  const main = new BrowserWindow();
  const closeTab = vi.fn();
  const send = vi.fn();
  const contents = { isDestroyed: () => false, focus: vi.fn(), send };
  applyApplicationMenu(
    () => main,
    () => contents as unknown as Electron.WebContents,
    closeTab,
  );
  const items = () => {
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
    return (template ?? []).flatMap((menu) =>
      Array.isArray(menu.submenu)
        ? menu.submenu.flatMap((item) =>
            Array.isArray(item.submenu) ? item.submenu : [item],
          )
        : [],
    );
  };
  const acting = () => items().filter((item) => item.click && !item.role);

  setMenuLocked(true);
  // Every command but closing the window is off; roles are left alone.
  expect(
    acting()
      .filter((item) => item.accelerator !== 'CmdOrCtrl+W')
      .map((item) => item.enabled),
  ).toSatisfy((enabled: unknown[]) =>
    enabled.every((value) => value === false),
  );
  expect(items().find((item) => item.role === 'quit')?.enabled).toBeUndefined();
  // Even an item that could still be reached sends nothing.
  for (const item of acting())
    if (item.accelerator !== 'CmdOrCtrl+W')
      item.click?.({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(send).not.toHaveBeenCalled();
  // Closing the window leaves the agreement unanswered; no Tab is closed.
  closeMenuItem()({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(closeTab).not.toHaveBeenCalled();
  expect(main.close).toHaveBeenCalledOnce();

  setMenuLocked(false);
  const settings = items().find((item) => item.accelerator === 'CmdOrCtrl+,');
  expect(settings?.enabled).toBe(true);
  settings?.click?.(
    {} as Electron.MenuItem,
    main,
    {} as Electron.KeyboardEvent,
  );
  expect(send).toHaveBeenCalledWith('menu:command', 'open-settings');
});

it('closes an agreement that is only being read with Close, not the Tab under it', () => {
  const main = new BrowserWindow();
  const closeTab = vi.fn();
  const closeAgreement = vi.fn();
  const send = vi.fn();
  const contents = { isDestroyed: () => false, focus: vi.fn(), send };
  applyApplicationMenu(
    () => main,
    () => contents as unknown as Electron.WebContents,
    closeTab,
  );
  const settings = () => {
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
    return (template ?? [])
      .flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []))
      .find((item) => item.accelerator === 'CmdOrCtrl+,');
  };

  setMenuLocked(true, closeAgreement);
  closeMenuItem()({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(closeAgreement).toHaveBeenCalledOnce();
  expect(closeTab).not.toHaveBeenCalled();
  expect(main.close).not.toHaveBeenCalled();
  // The page underneath is as out of reach as while an answer is awaited.
  expect(settings()?.enabled).toBe(false);
  settings()?.click?.(
    {} as Electron.MenuItem,
    main,
    {} as Electron.KeyboardEvent,
  );
  expect(send).not.toHaveBeenCalled();
  // Another window keeps its own Close.
  const auxiliary = new BrowserWindow();
  closeMenuItem()(
    {} as Electron.MenuItem,
    auxiliary,
    {} as Electron.KeyboardEvent,
  );
  expect(auxiliary.close).toHaveBeenCalledOnce();
  expect(closeAgreement).toHaveBeenCalledOnce();

  // Once it is closed, Close is the Tab's again.
  setMenuLocked(false);
  closeMenuItem()({} as Electron.MenuItem, main, {} as Electron.KeyboardEvent);
  expect(closeTab).toHaveBeenCalledOnce();
  expect(closeAgreement).toHaveBeenCalledOnce();
});
