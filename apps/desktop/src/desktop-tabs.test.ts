// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DesktopTabs, registerDesktopTabsIpc } from './desktop-tabs.js';

import type {
  DesktopPreferenceKey,
  DesktopTabNotice,
  DesktopTabReport,
} from '@huabu/shared/desktop-tabs' with {
  'resolution-mode': 'import',
};

interface TestContents {
  id: number;
  mainFrame: object;
  send: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  isDevToolsOpened: ReturnType<typeof vi.fn>;
  closeDevTools: ReturnType<typeof vi.fn>;
  openDevTools: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  callbacks: Map<string, (...args: never[]) => void>;
}

interface TestView {
  webContents: TestContents;
  setVisible: ReturnType<typeof vi.fn>;
  setBounds: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  views: [] as TestView[],
  options: [] as Electron.WebContentsViewConstructorOptions[],
  handlers: new Map<string, (...args: never[]) => unknown>(),
  listeners: new Map<string, (...args: never[]) => void>(),
  showErrorBox: vi.fn(),
  showMessageBox: vi.fn(),
  openExternal: vi.fn().mockResolvedValue(undefined),
  focused: true,
  windowCallbacks: new Map<string, () => void>(),
  notifications: [] as {
    options: { title: string; body: string; silent?: boolean };
    callbacks: Map<string, () => void>;
    show: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: never[]) => unknown) =>
      mocks.handlers.set(channel, handler),
    on: (channel: string, listener: (...args: never[]) => void) =>
      mocks.listeners.set(channel, listener),
  },
  dialog: {
    showErrorBox: mocks.showErrorBox,
    showMessageBox: mocks.showMessageBox,
  },
  shell: { openExternal: mocks.openExternal },
  Notification: class {
    static isSupported = () => true;
    callbacks = new Map<string, () => void>();
    show = vi.fn();
    close = vi.fn(() => this.callbacks.get('close')?.());
    constructor(
      public options: { title: string; body: string; silent?: boolean },
    ) {
      mocks.notifications.push(this);
    }
    on(event: string, callback: () => void) {
      this.callbacks.set(event, callback);
    }
  },
  WebContentsView: class {
    webContents = {
      id: mocks.views.length + 1,
      mainFrame: {},
      send: vi.fn(),
      loadURL: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      reload: vi.fn(),
      focus: vi.fn(),
      isDevToolsOpened: vi.fn().mockReturnValue(false),
      closeDevTools: vi.fn(),
      openDevTools: vi.fn(),
      isDestroyed: () => false,
      callbacks: new Map<string, (...args: never[]) => void>(),
      on: (event: string, callback: (...args: never[]) => void) =>
        this.webContents.callbacks.set(event, callback),
      setWindowOpenHandler: vi.fn(),
    };
    setVisible = vi.fn();
    setBounds = vi.fn();
    constructor(options: Electron.WebContentsViewConstructorOptions) {
      mocks.options.push(options);
      mocks.views.push(this);
    }
  },
}));

describe('desktop Space Tab lifecycle', () => {
  let directory: string;
  let tabs: DesktopTabs;
  let shell: {
    webContents: TestContents;
    contentView: {
      addChildView: ReturnType<typeof vi.fn>;
      removeChildView: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.views.length = 0;
    mocks.options.length = 0;
    mocks.handlers.clear();
    mocks.listeners.clear();
    mocks.notifications.length = 0;
    mocks.windowCallbacks.clear();
    mocks.focused = true;
    mocks.showMessageBox.mockReset().mockResolvedValue({ response: 1 });
    directory = mkdtempSync(join(tmpdir(), 'huabu-tabs-test-'));
    shell = {
      webContents: {
        id: 100,
        mainFrame: {},
        send: vi.fn(),
        loadURL: vi.fn(),
        close: vi.fn(),
        reload: vi.fn(),
        focus: vi.fn(),
        isDevToolsOpened: vi.fn().mockReturnValue(false),
        closeDevTools: vi.fn(),
        openDevTools: vi.fn(),
        isDestroyed: () => false,
        callbacks: new Map(),
      },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };
    tabs = makeTabs();
    tabs.ready(mocks.views[0].webContents as never);
    tabs.workspaceReady(mocks.views[0].webContents as never, 'workspace');
    tabs.command(
      { type: 'sync-workspace-capabilities', canChangeWorkspace: true },
      mocks.views[0].webContents as never,
    );
  });

  afterEach(() => {
    tabs.dispose();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function makeTabs(origin = 'http://localhost:3001', remote = false) {
    return new DesktopTabs(
      {
        ...shell,
        on: (event: string, callback: () => void) =>
          mocks.windowCallbacks.set(event, callback),
        isFocused: () => mocks.focused,
        isMinimized: () => false,
        show: vi.fn(),
        focus: vi.fn(),
        getContentSize: () => [1400, 900],
        isDestroyed: () => false,
      } as never,
      origin,
      directory,
      remote,
    );
  }

  it('opens active content DevTools detached and closes them on the next shortcut', () => {
    const view = open('devtools-space');
    const event = { preventDefault: vi.fn() };
    const input = { type: 'keyDown', key: 'F12' };
    tabs.handleInput(event as Electron.Event, input as Electron.Input);
    expect(view.webContents.openDevTools).toHaveBeenCalledWith({
      mode: 'detach',
    });
    view.webContents.isDevToolsOpened.mockReturnValue(true);
    tabs.handleInput(event as Electron.Event, input as Electron.Input);
    expect(view.webContents.closeDevTools).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
  });

  function open(canvasId: string): TestView {
    tabs.open({ canvasId });
    const view = mocks.views.at(-1)!;
    tabs.ready(view.webContents as never);
    return view;
  }

  const newTab = () => tabs.command('new-tab', shell.webContents as never);

  it.each([undefined, 'new-tab'] as const)(
    'opens a destination in another Tab without preparing or destroying the source: %s',
    async (openIn) => {
      const parent = open('parent');
      const parentId = tabs.snapshot.activeId;
      const target = {
        canvasId: 'child',
        openIn,
        search: '?node=n1',
        hash: '#focus',
        state: { selected: 'n1' },
      };
      await tabs.open(target, parent.webContents as never);
      expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
        null,
        'parent',
        'child',
      ]);
      expect(tabs.snapshot.activeId).not.toBe(parentId);
      expect(tabs.snapshot.busy).toBe(false);
      expect(parent.webContents.close).not.toHaveBeenCalled();
      expect(parent.webContents.send).not.toHaveBeenCalledWith(
        'tabs:prepare-close',
        expect.anything(),
      );
      const child = mocks.views.at(-1);
      if (!child) throw new Error('Missing destination view');
      expect(child.webContents.loadURL).toHaveBeenCalledWith(
        'http://localhost:3001/canvas/child?node=n1#focus',
      );
      tabs.ready(child.webContents as never);
      expect(child.webContents.send).toHaveBeenCalledWith(
        'tabs:navigate',
        target,
      );
      tabs.activate(parentId);
      expect(parent.webContents.loadURL).toHaveBeenCalledTimes(1);
    },
  );

  it('saves before replacing a Space in the same Tab and retains navigation intent', async () => {
    const parent = open('parent');
    const id = tabs.snapshot.activeId;
    open('other');
    tabs.activate(id);
    const target = {
      canvasId: 'child',
      openIn: 'current-tab',
      search: '?node=n1',
      hash: '#focus',
      state: { selected: 'n1' },
    };
    const navigation = tabs.open(target, parent.webContents as never);
    expect(tabs.snapshot.busy).toBe(true);
    expect(parent.webContents.close).not.toHaveBeenCalled();
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'parent',
      'other',
    ]);
    finish(parent);
    await navigation;
    expect(tabs.snapshot.activeId).toBe(id);
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'child',
      'other',
    ]);
    expect(parent.webContents.close).toHaveBeenCalledOnce();
    const child = mocks.views.at(-1);
    if (!child) throw new Error('Missing replacement view');
    expect(child.webContents.loadURL).toHaveBeenCalledWith(
      'http://localhost:3001/canvas/child?node=n1#focus',
    );
    tabs.ready(child.webContents as never);
    expect(child.webContents.send).toHaveBeenCalledWith(
      'tabs:navigate',
      target,
    );
    expect(tabs.snapshot.busy).toBe(false);
    expect(mocks.options.at(-1)?.webPreferences?.additionalArguments).toContain(
      '--huabu-canvas-id=child',
    );
  });

  it.each([undefined, 'new-tab', 'current-tab'] as const)(
    'activates an already open destination without replacing or saving the source: %s',
    async (openIn) => {
      const parent = open('parent');
      const parentId = tabs.snapshot.activeId;
      const child = open('child');
      const childId = tabs.snapshot.activeId;
      tabs.activate(parentId);
      await tabs.open(
        { canvasId: 'child', openIn },
        parent.webContents as never,
      );
      expect(tabs.snapshot.activeId).toBe(childId);
      expect(tabs.snapshot.tabs).toHaveLength(3);
      expect(parent.webContents.close).not.toHaveBeenCalled();
      expect(parent.webContents.send).not.toHaveBeenCalledWith(
        'tabs:prepare-close',
        expect.anything(),
      );
      expect(child.webContents.focus).toHaveBeenCalled();
    },
  );

  it('does not consume an unrelated blank Tab when a background Space opens an existing destination', async () => {
    const parent = open('parent');
    open('child');
    const childId = tabs.snapshot.activeId;
    newTab();
    await tabs.open({ canvasId: 'child' }, parent.webContents as never);
    expect(tabs.snapshot.activeId).toBe(childId);
    expect(tabs.snapshot.tabs.some((tab) => tab.id === 'new-tab')).toBe(true);
  });

  it.each(['save', 'persist', 'cancel'] as const)(
    'keeps the original Space when same-Tab navigation fails: %s',
    async (failure) => {
      const parent = open('parent');
      const id = tabs.snapshot.activeId;
      if (failure === 'persist')
        mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
      const navigation = tabs.open(
        { canvasId: 'child', openIn: 'current-tab' },
        parent.webContents as never,
      );
      const rejected = expect(navigation).rejects.toThrow();
      if (failure === 'cancel') {
        const request = parent.webContents.send.mock.calls.findLast(
          ([channel]) => channel === 'tabs:prepare-close',
        );
        if (!request) throw new Error('Missing save request');
        tabs.finishDrain(parent.webContents as never, request[1], {
          ok: false,
          error: 'Cancelled',
          cancelled: true,
        });
      } else finish(parent, failure !== 'save');
      await rejected;
      expect(tabs.snapshot.activeId).toBe(id);
      expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
        null,
        'parent',
      ]);
      expect(tabs.snapshot.busy).toBe(false);
      expect(parent.webContents.close).not.toHaveBeenCalled();
      expect(parent.webContents.send).toHaveBeenCalledWith('tabs:resume');
    },
  );

  it('selects the right neighbour, then the left, and only then Home on close', async () => {
    const a = open('a');
    const aId = tabs.snapshot.activeId;
    const b = open('b');
    const bId = tabs.snapshot.activeId;
    tabs.activate(aId);
    const closingA = tabs.close(aId);
    finish(a);
    await closingA;
    expect(tabs.snapshot.activeId).toBe(bId);
    newTab();
    const closingBlank = tabs.close('new-tab');
    finish(mocks.views[0]);
    await closingBlank;
    expect(tabs.snapshot.activeId).toBe(bId);
    const closingB = tabs.close(bId);
    finish(b);
    await closingB;
    expect(tabs.snapshot.activeId).toBe('home');
  });

  it('persists reordered Tabs without changing activation or reloading content', () => {
    const a = open('a');
    const aId = tabs.snapshot.activeId;
    open('b');
    const activeId = tabs.snapshot.activeId;
    newTab();
    tabs.activate(activeId);
    tabs.command(
      { type: 'move-tab', id: aId, index: 3 },
      shell.webContents as never,
    );
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'b',
      null,
      'a',
    ]);
    expect(tabs.snapshot.activeId).toBe(activeId);
    expect(a.webContents.close).not.toHaveBeenCalled();
    const saved = JSON.parse(
      readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'),
    );
    expect(saved[JSON.stringify(['local', 'workspace'])].canvasIds).toEqual([
      'b',
      'a',
    ]);
    tabs.command(
      { type: 'move-tab', id: 'new-tab', index: 1 },
      shell.webContents as never,
    );
    expect(tabs.snapshot.tabs[1].id).toBe('new-tab');
  });

  it('validates reorder ownership, fixed Home, bounds, and persistence failures', () => {
    const a = open('a');
    const id = tabs.snapshot.activeId;
    open('b');
    const before = tabs.snapshot;
    expect(() =>
      tabs.command({ type: 'move-tab', id, index: 2 }, a.webContents as never),
    ).toThrow('Only the desktop shell');
    for (const index of [0, -1, 3, 1.5, NaN]) {
      expect(() =>
        tabs.command(
          { type: 'move-tab', id, index },
          shell.webContents as never,
        ),
      ).toThrow('Invalid Tab position');
    }
    expect(() =>
      tabs.command(
        { type: 'move-tab', id: 'home', index: 1 },
        shell.webContents as never,
      ),
    ).toThrow('Invalid Tab position');
    expect(() =>
      tabs.command(
        { type: 'move-tab', id: 'missing', index: 1 },
        shell.webContents as never,
      ),
    ).toThrow('Tab no longer exists');
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    expect(() =>
      tabs.command(
        { type: 'move-tab', id, index: 2 },
        shell.webContents as never,
      ),
    ).toThrow();
    expect(tabs.snapshot).toEqual(before);
  });

  it('hides and rejects Workspace switching when Home reports a fixed server Workspace', () => {
    const a = open('a');
    const command = {
      type: 'sync-workspace-capabilities',
      canChangeWorkspace: false,
    };
    expect(() => tabs.command(command, a.webContents as never)).toThrow(
      'Only Home',
    );
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    tabs.command(command, mocks.views[0].webContents as never);
    expect(tabs.snapshot.canChangeWorkspace).toBe(false);
    expect(shell.webContents.send).toHaveBeenCalledWith('tabs:home-menu', null);
    expect(() =>
      tabs.command(
        { type: 'open-home-menu', x: 76 },
        shell.webContents as never,
      ),
    ).toThrow('Workspace switching is unavailable');
    expect(() =>
      tabs.command(
        { ...command, canChangeWorkspace: 'false' },
        mocks.views[0].webContents as never,
      ),
    ).toThrow('Invalid Workspace capabilities');
  });

  it('rejects reordering and competing navigation while a replacement is saving', async () => {
    const parent = open('parent');
    const id = tabs.snapshot.activeId;
    const replacing = tabs.open(
      { canvasId: 'child', openIn: 'current-tab' },
      parent.webContents as never,
    );
    expect(() =>
      tabs.command(
        { type: 'move-tab', id, index: 1 },
        shell.webContents as never,
      ),
    ).toThrow('Another Tab operation');
    expect(() => tabs.open({ canvasId: 'other' })).toThrow('Tabs are saving');
    finish(parent);
    await replacing;
  });

  it('prepares an open descendant before deleting a Space tree', async () => {
    const child = open('child');
    const preparing = tabs.command(
      {
        type: 'begin-space-deletion',
        canvasId: 'parent',
        canvasIds: ['parent', 'child'],
      },
      mocks.views[0].webContents as never,
    );
    expect(tabs.snapshot.busy).toBe(true);
    finish(child);
    await preparing;
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: ['child', 'parent'] },
      mocks.views[0].webContents as never,
    );
    expect(child.webContents.close).toHaveBeenCalledOnce();
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('coordinates saves once per renderer and routes blank Tab Settings and reload to Home', async () => {
    const space = open('a');
    const home = mocks.views[0];
    newTab();
    tabs.command('open-settings');
    expect(home.webContents.send).toHaveBeenCalledWith(
      'menu:command',
      'open-settings',
    );
    const saving = tabs.prepareCloseAll();
    expect(() => newTab()).toThrow('Another Tab operation');
    expect(
      home.webContents.send.mock.calls.filter(
        ([channel]) => channel === 'tabs:prepare-close',
      ),
    ).toHaveLength(1);
    finish(home);
    finish(space);
    await saving;
    tabs.resume();
    const reload = tabs.reload('new-tab');
    finish(home);
    await reload;
    expect(home.webContents.reload).toHaveBeenCalledOnce();
    expect(space.webContents.reload).not.toHaveBeenCalled();
  });

  it('returns to the Space list when activating a retained blank Tab after visiting Workspace setup', () => {
    newTab();
    tabs.open({ canvasId: null, homePath: '/setup' });
    tabs.activate('new-tab');
    expect(mocks.views[0].webContents.send).toHaveBeenCalledWith(
      'tabs:navigate',
      {
        canvasId: null,
        homePath: '/spaces',
      },
    );
  });

  it('keeps one blank Tab using the retained Home view and returns to the previous Space on close', async () => {
    const space = open('a');
    const previousId = tabs.snapshot.activeId;
    newTab();
    newTab();
    expect(
      tabs.snapshot.tabs.map((tab) => tab.id).filter((id) => id === 'new-tab'),
    ).toHaveLength(1);
    expect(tabs.snapshot.activeId).toBe('new-tab');
    expect(mocks.views).toHaveLength(2);
    expect(mocks.views[0].setVisible).toHaveBeenLastCalledWith(true);
    expect(space.setVisible).toHaveBeenLastCalledWith(false);
    expect(tabs.activeContents).toBe(mocks.views[0].webContents);
    const closingBlank = tabs.close('new-tab');
    expect(tabs.snapshot.activeId).toBe('new-tab');
    finish(mocks.views[0]);
    await closingBlank;
    expect(tabs.snapshot.activeId).toBe(previousId);
    expect(mocks.views[0].webContents.close).not.toHaveBeenCalled();
    expect(mocks.views[0].webContents.send).toHaveBeenCalledWith('tabs:resume');
    expect(space.webContents.send).not.toHaveBeenCalledWith(
      'tabs:prepare-close',
      expect.anything(),
    );
  });

  it('replaces the blank Tab in place when opening a Space, including an already open Space', () => {
    open('a');
    const a = tabs.snapshot.activeId;
    newTab();
    tabs.activate(a);
    open('b');
    tabs.activate('new-tab');
    open('c');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'c',
      'b',
    ]);
    newTab();
    tabs.open({ canvasId: 'a' });
    expect(tabs.snapshot.activeId).toBe(a);
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'c',
      'b',
    ]);
  });

  it('does not restore the blank Tab or save it as a Space', () => {
    open('a');
    newTab();
    const saved = JSON.parse(
      readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'),
    );
    expect(saved[JSON.stringify(['local', 'workspace'])]).toEqual({
      canvasIds: ['a'],
      activeCanvasId: null,
      titles: {},
    });
    const restored = makeTabs();
    const home = mocks.views.at(-1);
    if (!home) throw new Error('Missing restored Home view');
    restored.ready(home.webContents as never);
    restored.workspaceReady(home.webContents as never, 'workspace');
    expect(restored.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
    ]);
    expect(restored.snapshot.activeId).toBe('home');
    restored.dispose();
  });

  it('uses the new Tab shortcut and rejects unsupported callers', () => {
    const event = { preventDefault: vi.fn() };
    tabs.handleInput(
      event as Electron.Event,
      {
        type: 'keyDown',
        key: 't',
        meta: true,
        control: true,
      } as Electron.Input,
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(tabs.snapshot.activeId).toBe('new-tab');
    expect(() =>
      tabs.command('new-tab', mocks.views[0].webContents as never),
    ).toThrow('Only the desktop shell');
  });

  it('keeps the blank Tab when opening a Space cannot persist, and closes it to Home if its previous Space is gone', async () => {
    const space = open('a');
    const id = tabs.snapshot.activeId;
    newTab();
    const task = tabs.close(id);
    finish(space);
    await task;
    const closingBlank = tabs.close('new-tab');
    finish(mocks.views[0]);
    await closingBlank;
    expect(tabs.snapshot.activeId).toBe('home');
    newTab();
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    expect(() => tabs.open({ canvasId: 'b' })).toThrow();
    expect(tabs.snapshot.activeId).toBe('new-tab');
    expect(tabs.snapshot.tabs.map((tab) => tab.id)).toEqual([
      'home',
      'new-tab',
    ]);
  });

  function finish(view: TestView, ok = true): void {
    const message = view.webContents.send.mock.calls.findLast(
      ([channel]) => channel === 'tabs:prepare-close',
    );
    if (!message) throw new Error('Missing preparation request');
    tabs.finishDrain(
      view.webContents as never,
      typeof message[1] === 'string' ? message[1] : message[1].requestId,
      ok ? { ok: true } : { ok: false, error: 'Disk full' },
    );
  }

  function crash(view: TestView): void {
    const handler = view.webContents.callbacks.get('render-process-gone');
    if (!handler) throw new Error('Missing renderer failure handler');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      handler({} as never, { reason: 'crashed' } as never);
    } finally {
      log.mockRestore();
    }
  }

  const report = (patch: Partial<DesktopTabReport> = {}): DesktopTabReport => ({
    title: 'Space',
    running: false,
    error: null,
    attention: null,
    unseen: 0,
    ...patch,
  });

  it('notifies the retained Home renderer when a Space is activated and Home is selected again', () => {
    open('space-a');
    const home = mocks.views[0].webContents;
    expect(home.send).toHaveBeenCalledWith(
      'tabs:state',
      expect.objectContaining({
        activeId: tabs.snapshot.activeId,
      }),
    );
    tabs.activate('home');
    expect(home.send).toHaveBeenLastCalledWith(
      'tabs:state',
      expect.objectContaining({
        activeId: 'home',
        busy: false,
      }),
    );
  });

  it('opens the Home menu in Home, not underneath a Space view', () => {
    const space = open('space-a');
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    expect(tabs.snapshot.activeId).toBe('home');
    expect(mocks.views[0].webContents.send).toHaveBeenCalledWith(
      'tabs:home-menu',
      { x: 76 },
    );
    expect(shell.webContents.send).toHaveBeenCalledWith('tabs:home-menu', {
      x: 76,
    });
    expect(space.webContents.send).not.toHaveBeenCalledWith(
      'tabs:home-menu',
      expect.anything(),
    );
  });

  it('toggles the Home menu and restores Shell focus on Escape', () => {
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    tabs.command('close-home-menu', mocks.views[0].webContents as never);
    expect(shell.webContents.send).toHaveBeenLastCalledWith(
      'tabs:home-menu',
      null,
    );
    expect(shell.webContents.focus).toHaveBeenCalledOnce();
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    expect(shell.webContents.send).toHaveBeenLastCalledWith(
      'tabs:home-menu',
      null,
    );
    expect(shell.webContents.focus).toHaveBeenCalledTimes(2);
  });

  it('dismisses on an outside press without stealing focus', () => {
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    tabs.command('dismiss-home-menu', mocks.views[0].webContents as never);
    expect(shell.webContents.send).toHaveBeenLastCalledWith(
      'tabs:home-menu',
      null,
    );
    expect(shell.webContents.focus).not.toHaveBeenCalled();
  });

  it('closes Home menus when another Tab or Settings is opened', () => {
    open('space-a');
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    const spaceId = tabs.snapshot.tabs.find(
      (tab) => tab.canvasId === 'space-a',
    )?.id;
    if (!spaceId) throw new Error('Space Tab was not created');
    tabs.activate(spaceId);
    expect(
      mocks.views[0].webContents.send.mock.calls.findLast(
        ([channel]) => channel === 'tabs:home-menu',
      ),
    ).toEqual(['tabs:home-menu', null]);
    tabs.command({ type: 'open-home-menu', x: 76 }, shell.webContents as never);
    tabs.command('open-settings', shell.webContents as never);
    expect(shell.webContents.send).toHaveBeenLastCalledWith(
      'tabs:home-menu',
      null,
    );
    expect(mocks.views[0].webContents.send).toHaveBeenLastCalledWith(
      'menu:command',
      'open-settings',
    );
  });

  it.each([-1, NaN, Infinity, 1401])(
    'rejects an invalid Home menu anchor: %s',
    (x) => {
      expect(() =>
        tabs.command({ type: 'open-home-menu', x }, shell.webContents as never),
      ).toThrow('Invalid Home menu position');
    },
  );

  it('does not allow Space renderers to open or dismiss the Home menu', () => {
    const space = open('space-a');
    expect(() =>
      tabs.command(
        { type: 'open-home-menu', x: 76 },
        space.webContents as never,
      ),
    ).toThrow('Only the desktop shell');
    expect(() =>
      tabs.command('close-home-menu', space.webContents as never),
    ).toThrow('Only Home or the desktop shell');
  });

  it('keeps independent content pages alive and deduplicates navigation', () => {
    const a = open('a');
    const b = open('b');
    tabs.open({ canvasId: 'a', search: '?node=n1', state: { selected: 'n1' } });
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'b',
    ]);
    expect(mocks.views).toHaveLength(3);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(b.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(a.webContents.send).toHaveBeenCalledWith(
      'tabs:navigate',
      expect.objectContaining({
        search: '?node=n1',
        state: { selected: 'n1' },
      }),
    );
    expect(a.setVisible).toHaveBeenLastCalledWith(true);
    expect(b.setVisible).toHaveBeenLastCalledWith(false);
    expect(a.setBounds).toHaveBeenLastCalledWith({
      x: 0,
      y: 36,
      width: 1400,
      height: 864,
    });
    expect(mocks.options[1].webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    });
  });

  it('saves before destroying a Tab and makes repeated close idempotent', async () => {
    const a = open('a');
    const id = tabs.snapshot.activeId;
    const close = tabs.close(id);
    expect(tabs.close(id)).toBe(close);
    expect(a.webContents.close).not.toHaveBeenCalled();
    finish(a);
    await close;
    expect(a.webContents.close).toHaveBeenCalledWith({
      waitForBeforeUnload: false,
    });
    expect(tabs.snapshot.tabs).toHaveLength(1);
    expect(tabs.snapshot.activeId).toBe('home');
  });

  it('keeps native Shell focus during keyboard-driven Tab activation', () => {
    const a = open('a');
    a.webContents.focus.mockClear();
    shell.webContents.focus.mockClear();
    tabs.activate(tabs.snapshot.activeId, 'shell');
    expect(shell.webContents.focus).toHaveBeenCalledOnce();
    expect(a.webContents.focus).not.toHaveBeenCalled();
    tabs.activate(tabs.snapshot.activeId);
    expect(a.webContents.focus).toHaveBeenCalledOnce();
  });

  it('focuses active content before opening Settings from Shell', () => {
    const a = open('a');
    a.webContents.focus.mockClear();
    a.webContents.send.mockClear();
    tabs.command('open-settings', shell.webContents as never);
    expect(a.webContents.focus).toHaveBeenCalledOnce();
    expect(a.webContents.send).toHaveBeenCalledWith(
      'menu:command',
      'open-settings',
    );
    expect(a.webContents.focus.mock.invocationCallOrder[0]).toBeLessThan(
      a.webContents.send.mock.invocationCallOrder[0],
    );
  });

  it('skips unchanged reports but broadcasts changed fields', () => {
    const a = open('a');
    tabs.report(a.webContents as never, report());
    shell.webContents.send.mockClear();
    tabs.report(a.webContents as never, report());
    expect(shell.webContents.send).not.toHaveBeenCalled();
    tabs.report(a.webContents as never, report({ title: 'Renamed' }));
    tabs.report(
      a.webContents as never,
      report({ title: 'Renamed', running: true }),
    );
    tabs.report(a.webContents as never, report({ title: 'Renamed' }));
    tabs.report(
      a.webContents as never,
      report({ title: 'Renamed', error: 'Failed' }),
    );
    expect(shell.webContents.send).toHaveBeenCalledTimes(4);
  });

  it('rejects a competing preference replacement without overwriting the newer value', () => {
    const a = open('a');
    const b = open('b');
    tabs.setPreference(a.webContents as never, 'huabu-sketch-tools', 'initial');
    tabs.setPreference(
      b.webContents as never,
      'huabu-sketch-tools',
      'newer',
      'initial',
    );
    expect(() =>
      tabs.setPreference(
        a.webContents as never,
        'huabu-sketch-tools',
        'stale replacement',
        'initial',
      ),
    ).toThrow('changed in another Tab');
    expect(
      tabs.storageSnapshot(a.webContents as never, undefined)[
        'huabu-sketch-tools'
      ],
    ).toBe('newer');
    expect(() =>
      tabs.setPreference(
        a.webContents as never,
        'huabu-sketch-tools',
        'newer',
        'initial',
      ),
    ).not.toThrow();
  });

  it('allows shutdown to discard failed Home only after explicit confirmation and healthy saves', async () => {
    const a = open('a');
    crash(mocks.views[0]);
    const save = tabs.prepareCloseAll(true);
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    finish(a);
    await expect(save).resolves.toBeUndefined();
    expect(mocks.showMessageBox).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'warning',
        detail: expect.stringContaining('Home'),
        defaultId: 0,
        cancelId: 0,
      }),
    );
    expect(tabs.snapshot.busy).toBe(true);
    expect(a.webContents.close).not.toHaveBeenCalled();
  });

  it('retains pages and resumes input when unavailable-renderer discard is cancelled', async () => {
    const a = open('a');
    crash(mocks.views[0]);
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    const save = tabs.prepareCloseAll(true);
    finish(a);
    await expect(save).rejects.toThrow('cancelled');
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
  });

  it('does not discard a healthy page whose save fails alongside failed Home', async () => {
    const a = open('a');
    crash(mocks.views[0]);
    const save = tabs.prepareCloseAll(true);
    finish(a, false);
    await expect(save).rejects.toThrow('Disk full');
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.close).not.toHaveBeenCalled();
  });

  it('never offers to discard unavailable pages while changing Workspace', async () => {
    const a = open('a');
    const home = mocks.views[0];
    crash(home);
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    finish(a);
    await expect(change).rejects.toThrow('not ready');
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(tabs.snapshot.workspaceId).toBe('workspace');
    expect(a.webContents.close).not.toHaveBeenCalled();
  });

  it('does not navigate again when activating an existing Space without a link intent', () => {
    const a = open('a');
    open('b');
    a.webContents.send.mockClear();
    tabs.open({ canvasId: 'a' });
    expect(a.webContents.send).not.toHaveBeenCalledWith(
      'tabs:navigate',
      expect.anything(),
    );
  });

  it('uses independent persistent connection pools per Space', () => {
    open('a');
    open('b');
    const a = mocks.options[1].webPreferences?.partition;
    const b = mocks.options[2].webPreferences?.partition;
    expect(a).toMatch(/^persist:huabu-space-/);
    expect(b).not.toBe(a);
    expect(mocks.options[0].webPreferences?.partition).toBeUndefined();
  });

  it('does nothing with a Server file a page opens in a new window, whoever asks', () => {
    const a = open('a');
    const contents = a.webContents as typeof a.webContents & {
      downloadURL: ReturnType<typeof vi.fn>;
    };
    contents.downloadURL = vi.fn();
    const handler = a.webContents.setWindowOpenHandler.mock
      .calls[0][0] as (details: { url: string }) => { action: string };
    const artifact = 'http://localhost:3001/api/canvas/a/artifact';

    // A page framed on the Canvas can open a window too, so this is no
    // place to save or show a file; the browser would only be shown a 401.
    for (const url of [`${artifact}/shot.png`, `${artifact}/report.pdf`])
      expect(handler({ url })).toEqual({ action: 'deny' });
    expect(contents.downloadURL).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();

    expect(handler({ url: 'https://example.com/page' })).toEqual({
      action: 'deny',
    });
    expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com/page');
    expect(handler({ url: 'file:///etc/passwd' })).toEqual({ action: 'deny' });
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
  });

  it('opens native cross-Space navigation in another Tab without saving the source page', async () => {
    const a = open('a');
    const id = tabs.snapshot.activeId;
    const navigate = a.webContents.callbacks.get('will-navigate');
    if (!navigate) throw new Error('Missing navigation guard');
    const event = { preventDefault: vi.fn() };
    navigate(
      event as never,
      'http://localhost:3001/canvas/b?node=n#anchor' as never,
    );
    expect(event.preventDefault).toHaveBeenCalled();
    expect(a.webContents.close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(tabs.snapshot.busy).toBe(false));
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'b',
    ]);
    expect(tabs.snapshot.activeId).not.toBe(id);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.send).not.toHaveBeenCalledWith(
      'tabs:prepare-close',
      expect.anything(),
    );
    expect(a.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(mocks.views[2].webContents.loadURL).toHaveBeenCalledWith(
      'http://localhost:3001/canvas/b?node=n#anchor',
    );
  });

  it('keeps a saved Tab alive if session persistence fails before closing', async () => {
    const a = open('a');
    const id = tabs.snapshot.activeId;
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    const close = tabs.close(id);
    finish(a);
    await expect(close).rejects.toThrow();
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(tabs.snapshot.activeId).toBe(id);
    expect(tabs.snapshot.tabs).toHaveLength(2);
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
  });

  it('preserves the active page and Tab list when activation or opening cannot persist', () => {
    open('a');
    const b = open('b');
    const before = tabs.snapshot;
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    expect(() => tabs.activate(before.tabs[1].id)).toThrow();
    expect(tabs.snapshot).toEqual(before);
    expect(b.setVisible).toHaveBeenLastCalledWith(true);
    expect(() => tabs.open({ canvasId: 'c' })).toThrow();
    expect(tabs.snapshot).toEqual(before);
  });

  it('bootstraps legacy metadata and synchronizes only recognized application preferences', () => {
    const home = mocks.views[0];
    tabs.storageSnapshot(home.webContents as never, {
      'huabu-chat': 'legacy',
      'huabu.language': 'en',
    });

    const a = open('a');
    const b = open('b');
    expect(
      tabs.storageSnapshot(a.webContents as never, undefined)['huabu-chat'],
    ).toBe('legacy');
    tabs.setPreference(a.webContents as never, 'huabu.language', 'zh-CN');
    expect(b.webContents.send).toHaveBeenCalledWith('tabs:preference', {
      key: 'huabu.language',
      value: 'zh-CN',
    });
    expect(
      tabs.storageSnapshot(b.webContents as never, undefined)['huabu.language'],
    ).toBe('zh-CN');
    expect(() => tabs.storageSnapshot(a.webContents as never, {})).toThrow(
      'Only Home',
    );
    expect(() =>
      tabs.setPreference(a.webContents as never, 'huabu-chat', '{}'),
    ).toThrow('Invalid');
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    expect(() =>
      tabs.setPreference(a.webContents as never, 'huabu.language', 'en'),
    ).toThrow();
    expect(
      tabs.storageSnapshot(b.webContents as never, undefined)['huabu.language'],
    ).toBe('zh-CN');
  });
  it('persists migrated preferences before returning and notifies an already loaded Shell', () => {
    const home = mocks.views[0];
    expect(tabs.storageSnapshot(shell.webContents as never, undefined)).toEqual(
      {},
    );
    tabs.storageSnapshot(home.webContents as never, {
      'huabu.language': 'zh-CN',
      'huabu.minimapEnabled': 'true',
    });
    expect(
      JSON.parse(readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'))
        .preferences,
    ).toEqual({
      'huabu.language': 'zh-CN',
      'huabu.minimapEnabled': 'true',
    });
    expect(shell.webContents.send).toHaveBeenCalledWith('tabs:preference', {
      key: 'huabu.language',
      value: 'zh-CN',
    });
    tabs.setPreference(home.webContents as never, 'huabu.language', null);
    tabs.storageSnapshot(home.webContents as never, {});
    expect(
      tabs.storageSnapshot(home.webContents as never, undefined)[
        'huabu.language'
      ],
    ).toBeUndefined();
  });

  it('ignores retired World preference keys in persisted desktop-tabs.json and legacy storage', () => {
    tabs.dispose();
    writeFileSync(
      join(directory, 'desktop-tabs.json'),
      JSON.stringify({
        preferences: {
          'huabu.language': 'zh-CN',
          'huabu:world-enabled': 'true',
        },
      }),
    );
    mocks.showErrorBox.mockClear();
    tabs = makeTabs();
    expect(mocks.showErrorBox).not.toHaveBeenCalled();
    expect(tabs.getPreference('huabu.language')).toBe('zh-CN');
    expect(tabs.getPreference('huabu:world-enabled' as never)).toBeNull();

    const home = mocks.views.at(-1)!;
    const snapshot = tabs.storageSnapshot(home.webContents as never, {
      'huabu:world-enabled': 'true',
      'huabu.minimapEnabled': 'false',
    });
    expect(snapshot).toEqual({
      'huabu.language': 'zh-CN',
      'huabu.minimapEnabled': 'false',
    });
    expect(
      JSON.parse(readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'))
        .preferences,
    ).toEqual({
      'huabu.language': 'zh-CN',
      'huabu.minimapEnabled': 'false',
    });
  });

  it('migrates and restores the recent conversational Agent preference', () => {
    const key = 'huabu.recentConversationAgentProfile.v1';
    tabs.storageSnapshot(mocks.views[0].webContents as never, {
      [key]: 'huabu',
    });
    expect(
      JSON.parse(readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'))
        .preferences[key],
    ).toBe('huabu');
    const a = open('a');
    expect(tabs.storageSnapshot(a.webContents as never, undefined)[key]).toBe(
      'huabu',
    );
    tabs.dispose();
    tabs = makeTabs();
    expect(
      tabs.storageSnapshot(mocks.views[0].webContents as never, undefined)[key],
    ).toBe('huabu');
  });

  it('returns only the requested preference even with megabytes of legacy metadata', () => {
    tabs.storageSnapshot(mocks.views[0].webContents as never, {
      'huabu-chat': 'x'.repeat(2_000_000),
      'huabu.language': 'en',
      'huabu.recentConversationAgentProfile.v1': 'huabu',
    });
    const snapshot = vi.spyOn(tabs, 'storageSnapshot');
    registerDesktopTabsIpc(() => tabs);
    const handler = mocks.listeners.get('tabs:get-preference');
    if (!handler) throw new Error('Missing preference read handler');
    const event = {
      sender: shell.webContents,
      senderFrame: shell.webContents.mainFrame,
      returnValue: undefined as unknown,
    };
    handler(event as never, 'huabu.language' as never);
    expect(event.returnValue).toEqual({ ok: true, value: 'en' });
    expect(JSON.stringify(event.returnValue).length).toBeLessThan(100);
    expect(snapshot).not.toHaveBeenCalled();
    expect(tabs.getPreference('huabu.minimapEnabled')).toBeNull();
    expect(() => tabs.getPreference('huabu-chat')).toThrow('Invalid');
    expect(() => tabs.getPreference({})).toThrow('Invalid');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const subframe = { ...event, senderFrame: {} };
    handler(subframe as never, 'huabu.language' as never);
    expect(subframe.returnValue).toMatchObject({ ok: false });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    snapshot.mockRestore();
  });

  it('accepts every shared preference key for migration, reads and writes', () => {
    const preferences: Record<DesktopPreferenceKey, string> = {
      'huabu.language': 'en',
      'huabu-sketch-tools': '{}',
      'huabu-chat-preferences': '{}',
      'huabu.recentConversationAgentProfile.v1': 'huabu',
      'huabu.minimapEnabled': 'false',
      'huabu.notifyTurnDone': 'true',
      'huabu.notifyNeedsYou': 'true',
      'huabu.showEdgeTags': 'true',
    };
    const home = mocks.views[0].webContents;
    tabs.storageSnapshot(home as never, preferences);
    for (const [key, value] of Object.entries(preferences)) {
      expect(tabs.getPreference(key)).toBe(value);
      tabs.setPreference(home as never, key, null, value);
      expect(tabs.getPreference(key)).toBeNull();
    }
  });

  it('does not acknowledge migration or change authoritative preferences when persistence fails', () => {
    const path = join(directory, 'desktop-tabs.json');
    rmSync(path, { force: true });
    mkdirSync(path);
    expect(() =>
      tabs.storageSnapshot(mocks.views[0].webContents as never, {
        'huabu.language': 'zh-CN',
      }),
    ).toThrow();
    expect(
      tabs.storageSnapshot(shell.webContents as never, undefined)[
        'huabu.language'
      ],
    ).toBeUndefined();
  });

  it('keeps the Tab and resumes input if saving fails', async () => {
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    const a = open('a');
    const close = tabs.close(tabs.snapshot.activeId);
    finish(a, false);
    await expect(close).rejects.toThrow('Disk full');
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
    expect(tabs.snapshot.tabs).toHaveLength(2);
    expect(mocks.showMessageBox).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        buttons: ['Cancel', 'Close without saving'],
        defaultId: 0,
        cancelId: 0,
      }),
    );
  });

  it('times out without pretending a save succeeded', async () => {
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    vi.useFakeTimers();
    const a = open('a');
    const close = tabs.close(tabs.snapshot.activeId);
    const rejected = expect(close).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(tabs.snapshot.busy).toBe(false);
  });

  it.each(['close', 'reload'] as const)(
    'requires explicit discard approval to %s after an offline save failure',
    async (action) => {
      let confirm!: (value: { response: number }) => void;
      mocks.showMessageBox.mockReturnValueOnce(
        new Promise((resolve) => {
          confirm = resolve;
        }),
      );
      const a = open('a');
      const task = tabs[action](tabs.snapshot.activeId);
      const id = a.webContents.send.mock.calls.at(-1)?.[1];
      tabs.finishDrain(a.webContents as never, id, {
        ok: false,
        error: 'Network offline',
      });
      await vi.waitFor(() =>
        expect(mocks.showMessageBox).toHaveBeenCalledOnce(),
      );
      expect(a.webContents.close).not.toHaveBeenCalled();
      expect(a.webContents.reload).not.toHaveBeenCalled();
      expect(tabs.snapshot.busy).toBe(true);
      expect(a.webContents.send).toHaveBeenCalledWith('tabs:close-prepared');
      expect(mocks.showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          detail:
            'Network offline\n\nUnsaved changes and unfinished uploads may be lost. Cancel to keep this page.',
          buttons: [
            'Cancel',
            action === 'close'
              ? 'Close without saving'
              : 'Reload without saving',
          ],
          defaultId: 0,
          cancelId: 0,
        }),
      );
      confirm({ response: 1 });
      await task;
      expect(a.webContents[action]).toHaveBeenCalledOnce();
      expect(tabs.snapshot.busy).toBe(false);
    },
  );

  it('keeps failed reloads cancellable and retries saving after recovery', async () => {
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    const a = open('a');
    const id = tabs.snapshot.activeId;
    const reload = tabs.reload(id);
    finish(a, false);
    await expect(reload).rejects.toThrow('Disk full');
    expect(a.webContents.reload).not.toHaveBeenCalled();
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
    const retry = tabs.reload(id);
    finish(a);
    await retry;
    expect(a.webContents.reload).toHaveBeenCalledOnce();
  });

  it('ignores a late response from a cancelled request without settling its retry', async () => {
    const a = open('a');
    const id = tabs.snapshot.activeId;
    const closing = tabs.close(id);
    const requestId = a.webContents.send.mock.calls.at(-1)?.[1];
    tabs.finishDrain(a.webContents as never, requestId, {
      ok: false,
      error: 'Closing was cancelled.',
      cancelled: true,
    });
    await expect(closing).rejects.toMatchObject({
      name: 'DesktopCloseCancelledError',
    });
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    const retry = tabs.reload(id);
    expect(() =>
      tabs.finishDrain(a.webContents as never, requestId, { ok: true }),
    ).not.toThrow();
    expect(tabs.snapshot.busy).toBe(true);
    expect(a.webContents.reload).not.toHaveBeenCalled();
    finish(a);
    await retry;
    expect(a.webContents.reload).toHaveBeenCalledOnce();
  });

  it('waits beyond the old timeout while the owning renderer remains responsive', async () => {
    vi.useFakeTimers();
    const a = open('a');
    const close = tabs.close(tabs.snapshot.activeId);
    const id = a.webContents.send.mock.calls.at(-1)![1];
    for (let elapsed = 0; elapsed < 55_000; elapsed += 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      tabs.keepDrainAlive(a.webContents as never, id);
    }
    expect(tabs.snapshot.busy).toBe(true);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(() =>
      tabs.keepDrainAlive(mocks.views[0].webContents as never, id),
    ).toThrow('does not belong');
    finish(a);
    await close;
    expect(a.webContents.close).toHaveBeenCalledOnce();
    tabs.keepDrainAlive(a.webContents as never, id);
  });

  it.each(['close', 'reload'] as const)(
    'offers explicit discard for %s after 60s even with live heartbeats',
    async (action) => {
      vi.useFakeTimers();
      let confirm!: (value: { response: number }) => void;
      mocks.showMessageBox.mockReturnValueOnce(
        new Promise((resolve) => {
          confirm = resolve;
        }),
      );
      const a = open('a');
      const task = tabs[action](tabs.snapshot.activeId);
      const requestId = a.webContents.send.mock.calls.at(-1)?.[1];
      for (let elapsed = 0; elapsed < 55_000; elapsed += 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        tabs.keepDrainAlive(a.webContents as never, requestId);
      }
      await vi.advanceTimersByTimeAsync(4_999);
      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          defaultId: 0,
          cancelId: 0,
          message: `Saving "${tabs.snapshot.tabs.find((tab) => tab.id === tabs.snapshot.activeId)!.title}" timed out`,
          detail:
            'Unsaved changes and unfinished uploads may be lost. Cancel to keep this page.',
        }),
      );
      expect(a.webContents.close).not.toHaveBeenCalled();
      expect(a.webContents.reload).not.toHaveBeenCalled();
      expect(tabs.snapshot.busy).toBe(true);
      expect(a.webContents.send).toHaveBeenCalledWith('tabs:close-prepared');
      confirm({ response: 1 });
      await task;
      expect(a.webContents[action]).toHaveBeenCalledOnce();
    },
  );

  it('resumes after declining a save deadline and ignores its late replies during retry', async () => {
    vi.useFakeTimers();
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    const a = open('a');
    const tabId = tabs.snapshot.activeId;
    const closing = tabs.close(tabId);
    const rejected = expect(closing).rejects.toThrow('timed out');
    const oldRequest = a.webContents.send.mock.calls.at(-1)?.[1];
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      tabs.keepDrainAlive(a.webContents as never, oldRequest);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await rejected;
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
    const retry = tabs.close(tabId);
    tabs.finishDrain(a.webContents as never, oldRequest, { ok: true });
    tabs.keepDrainAlive(a.webContents as never, oldRequest);
    expect(a.webContents.close).not.toHaveBeenCalled();
    finish(a);
    await retry;
    expect(a.webContents.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 1])(
    'requires shutdown confirmation after a responsive save deadline (choice %s)',
    async (response) => {
      vi.useFakeTimers();
      mocks.showMessageBox.mockResolvedValueOnce({ response });
      const a = open('a');
      const save = tabs.prepareCloseAll(true);
      const completed =
        response === 1
          ? expect(save).resolves.toBeUndefined()
          : expect(save).rejects.toThrow('cancelled');
      finish(mocks.views[0]);
      const requestId = a.webContents.send.mock.calls.at(-1)?.[1];
      for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
        tabs.keepDrainAlive(a.webContents as never, requestId);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      await completed;
      expect(mocks.showMessageBox).toHaveBeenCalledOnce();
      expect(tabs.snapshot.busy).toBe(response === 1);
      expect(a.webContents.close).not.toHaveBeenCalled();
      expect(
        a.webContents.send.mock.calls.filter(
          ([channel]) => channel === 'tabs:prepare-close',
        ),
      ).toHaveLength(1);
    },
  );

  it('retains Workspace identity after a save deadline without offering discard', async () => {
    vi.useFakeTimers();
    const a = open('a');
    const home = mocks.views[0];
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    const rejected = expect(change).rejects.toThrow('timed out');
    finish(home);
    const requestId = a.webContents.send.mock.calls.at(-1)?.[1];
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      tabs.keepDrainAlive(a.webContents as never, requestId);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await rejected;
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(tabs.snapshot.workspaceId).toBe('workspace');
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.close).not.toHaveBeenCalled();
  });

  it('cancels a multi-page close immediately and retains every page', async () => {
    const a = open('a');
    const b = open('b');
    const close = tabs.prepareCloseAll();
    const id = a.webContents.send.mock.calls.at(-1)![1];
    finish(a);
    await Promise.resolve();
    tabs.finishDrain(a.webContents as never, id, {
      ok: false,
      error: 'Closing was cancelled.',
      cancelled: true,
    });
    await expect(close).rejects.toMatchObject({
      name: 'DesktopCloseCancelledError',
    });
    expect(tabs.snapshot.busy).toBe(false);
    for (const view of [mocks.views[0], a, b]) {
      expect(view.webContents.close).not.toHaveBeenCalled();
      expect(view.webContents.send).toHaveBeenCalledWith('tabs:resume');
    }
  });

  it('awaits all save acknowledgements before resuming a failed window close', async () => {
    const a = open('a');
    const b = open('b');
    const save = tabs.prepareCloseAll();
    const rejection = expect(save).rejects.toThrow('Disk full');
    finish(a, false);
    await Promise.resolve();
    expect(tabs.snapshot.busy).toBe(true);
    finish(b);
    finish(mocks.views[0]);
    await rejection;
    expect(tabs.snapshot.busy).toBe(false);
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(b.webContents.close).not.toHaveBeenCalled();
  });

  it('does not accept another renderer acknowledging a save', async () => {
    const a = open('a');
    const close = tabs.close(tabs.snapshot.activeId);
    const id = a.webContents.send.mock.calls.at(-1)![1];
    expect(() =>
      tabs.finishDrain(mocks.views[0].webContents as never, id, { ok: true }),
    ).toThrow('does not belong');
    finish(a);
    await close;
  });

  const notice = (patch: Partial<DesktopTabNotice> = {}): DesktopTabNotice => ({
    keys: ['thread-1'],
    title: 'Plan · Space',
    body: 'The plan is ready.',
    nodeIds: ['node-1'],
    ...patch,
  });

  it('shows what the page reports as unseen, whichever Tab is in front', () => {
    const a = open('a');
    const b = open('b');
    tabs.report(
      a.webContents as never,
      report({ attention: 'approval', unseen: 2 }),
    );
    tabs.report(
      b.webContents as never,
      report({ attention: 'done', unseen: 1 }),
    );
    expect(tabs.snapshot.tabs[1]).toMatchObject({
      attention: 'approval',
      unseen: 2,
    });
    expect(tabs.snapshot.tabs[2]).toMatchObject({
      attention: 'done',
      unseen: 1,
    });
    // Coming to the Tab is not viewing: only the page says what was seen.
    tabs.activate(tabs.snapshot.tabs[1].id);
    expect(tabs.snapshot.tabs[1].attention).toBe('approval');
    tabs.report(a.webContents as never, report());
    expect(tabs.snapshot.tabs[1]).toMatchObject({ attention: null, unseen: 0 });
    expect(() =>
      tabs.report(
        a.webContents as never,
        report({ attention: 'new' as never }),
      ),
    ).toThrow('Invalid Tab status');
    expect(() =>
      tabs.report(a.webContents as never, report({ unseen: -1 })),
    ).toThrow('Invalid Tab status');
  });

  it('notifies only about a Space the person is not looking at', () => {
    const a = open('a');
    const b = open('b');
    tabs.notify(b.webContents as never, notice());
    expect(mocks.notifications).toHaveLength(0);

    tabs.notify(a.webContents as never, notice());
    expect(mocks.notifications).toHaveLength(1);
    expect(mocks.notifications[0].options).toEqual({
      title: 'Plan · Space',
      body: 'The plan is ready.',
      silent: true,
    });
    expect(mocks.notifications[0].show).toHaveBeenCalledOnce();

    tabs.activate(tabs.snapshot.tabs[1].id);
    expect(mocks.notifications[0].close).toHaveBeenCalledOnce();
  });

  it('replaces the notification of the same conversation and keeps others', () => {
    const a = open('a');
    open('b');
    tabs.notify(a.webContents as never, notice());
    tabs.notify(a.webContents as never, notice({ keys: ['thread-2'] }));
    tabs.notify(a.webContents as never, notice({ body: 'Revised.' }));
    expect(mocks.notifications).toHaveLength(3);
    expect(mocks.notifications[0].close).toHaveBeenCalledOnce();
    expect(mocks.notifications[1].close).not.toHaveBeenCalled();
    expect(mocks.notifications[2].close).not.toHaveBeenCalled();
  });

  it('notifies about the Tab in front while the window is in the background, until it is focused again', () => {
    const a = open('a');
    mocks.focused = false;
    tabs.notify(a.webContents as never, notice());
    expect(mocks.notifications).toHaveLength(1);
    mocks.windowCallbacks.get('focus')?.();
    expect(mocks.notifications[0].close).toHaveBeenCalledOnce();
  });

  it('lets a notice for several conversations take the place of each one’s own', () => {
    const a = open('a');
    open('b');
    tabs.notify(a.webContents as never, notice());
    tabs.notify(a.webContents as never, notice({ keys: ['thread-3'] }));
    tabs.notify(
      a.webContents as never,
      notice({ keys: ['thread-1', 'thread-2'] }),
    );
    expect(mocks.notifications[0].close).toHaveBeenCalledOnce();
    expect(mocks.notifications[1].close).not.toHaveBeenCalled();
    // And a later one for either of them takes the place of the group's.
    tabs.notify(a.webContents as never, notice({ keys: ['thread-2'] }));
    expect(mocks.notifications[2].close).toHaveBeenCalledOnce();
  });

  it('opens the Space on the nodes of a clicked notification', () => {
    const a = open('a');
    open('b');
    tabs.notify(a.webContents as never, notice());
    a.webContents.send.mockClear();
    mocks.notifications[0].callbacks.get('click')?.();
    expect(tabs.snapshot.activeId).toBe(tabs.snapshot.tabs[1].id);
    expect(a.webContents.send).toHaveBeenCalledWith(
      'tabs:navigate',
      expect.objectContaining({
        canvasId: 'a',
        state: { focusNodeIds: ['node-1'], workspaceId: 'workspace' },
      }),
    );
  });

  it('rejects a notice from Home and a malformed notice', () => {
    expect(() =>
      tabs.notify(mocks.views[0].webContents as never, notice()),
    ).toThrow('Only a Space');
    const a = open('a');
    expect(() =>
      tabs.notify(a.webContents as never, { ...notice(), nodeIds: [1] }),
    ).toThrow('Invalid notice');
  });

  it('notifies renderer failure separately even when a task already reported an error', async () => {
    const a = open('a');
    tabs.report(
      a.webContents as never,
      report({ error: 'Earlier task failed' }),
    );
    const crashed = a.webContents.callbacks.get('render-process-gone');
    if (!crashed) throw new Error('Missing renderer failure handler');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      crashed({} as never, { reason: 'crashed' } as never);
      crashed({} as never, { reason: 'crashed' } as never);
      expect(mocks.showErrorBox).toHaveBeenCalledTimes(1);
      expect(mocks.showErrorBox).toHaveBeenCalledWith(
        'Space unavailable',
        expect.stringContaining('Space renderer stopped: crashed'),
      );
      await tabs.reload(tabs.snapshot.activeId);
      crashed({} as never, { reason: 'crashed' } as never);
      expect(mocks.showErrorBox).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('restores order and active Space lazily even when the local port changes', () => {
    const a = open('a');
    tabs.report(a.webContents as never, report({ title: 'Alpha' }));
    const b = open('b');
    tabs.report(b.webContents as never, report({ title: 'Beta' }));
    tabs.activate(tabs.snapshot.tabs[1].id);
    tabs.dispose();
    const before = mocks.views.length;
    tabs = makeTabs('http://localhost:3009');
    tabs.ready(mocks.views[before].webContents as never);
    tabs.workspaceReady(mocks.views[before].webContents as never, 'workspace');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'b',
    ]);
    expect(
      tabs.snapshot.tabs.find((tab) => tab.id === tabs.snapshot.activeId)
        ?.canvasId,
    ).toBe('a');
    expect(mocks.views.length - before).toBe(2);
    expect(tabs.snapshot.tabs.slice(1).map((tab) => tab.title)).toEqual([
      'Alpha',
      'Beta',
    ]);
  });

  it('hydrates legacy lazy Tab names from Home without loading them or overwriting a live rename', () => {
    tabs.dispose();
    writeFileSync(
      join(directory, 'desktop-tabs.json'),
      JSON.stringify({
        '["local","workspace"]': { canvasIds: ['a', 'b'], activeCanvasId: 'a' },
      }),
    );
    const before = mocks.views.length;
    tabs = makeTabs();
    const home = mocks.views[before];
    tabs.ready(home.webContents as never);
    tabs.workspaceReady(home.webContents as never, 'workspace');
    const a = mocks.views[before + 1];
    tabs.ready(a.webContents as never);
    tabs.report(a.webContents as never, report({ title: 'Renamed Alpha' }));
    const catalog = {
      type: 'sync-space-titles',
      workspaceId: 'workspace',
      titles: { a: 'Old Alpha', b: 'Beta' },
    };
    tabs.command(catalog, home.webContents as never);
    expect(tabs.snapshot.tabs.slice(1).map((tab) => tab.title)).toEqual([
      'Renamed Alpha',
      'Beta',
    ]);
    expect(mocks.views.length - before).toBe(2);
    expect(() =>
      tabs.command(
        { ...catalog, workspaceId: 'previous' },
        home.webContents as never,
      ),
    ).toThrow('active Workspace');
    expect(() => tabs.command(catalog, a.webContents as never)).toThrow(
      'Only Home',
    );
    expect(() =>
      tabs.command(
        { ...catalog, titles: { b: 42 } },
        home.webContents as never,
      ),
    ).toThrow('Invalid Tab title');
  });

  it('does not treat inherited catalogue properties as Space names', () => {
    tabs.dispose();
    writeFileSync(
      join(directory, 'desktop-tabs.json'),
      JSON.stringify({
        '["local","workspace"]': {
          canvasIds: ['constructor'],
          activeCanvasId: null,
        },
      }),
    );
    const before = mocks.views.length;
    tabs = makeTabs();
    const home = mocks.views[before];
    tabs.ready(home.webContents as never);
    tabs.workspaceReady(home.webContents as never, 'workspace');
    tabs.command(
      { type: 'sync-space-titles', workspaceId: 'workspace', titles: {} },
      home.webContents as never,
    );
    expect(tabs.snapshot.tabs[1].title).toBe('');
  });

  it('keeps remote Server sessions separate', () => {
    open('a');
    tabs.dispose();
    const before = mocks.views.length;
    tabs = makeTabs('https://remote.example', true);
    tabs.ready(mocks.views[before].webContents as never);
    tabs.workspaceReady(mocks.views[before].webContents as never, 'workspace');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
  });

  it('closes old pages before admitting a new Workspace', async () => {
    const a = open('a');
    const home = mocks.views[0];
    tabs.activate('home');
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    expect(() => tabs.open({ canvasId: 'b' })).toThrow('saving');
    finish(home);
    finish(a);
    await change;
    expect(a.webContents.close).toHaveBeenCalled();
    expect(tabs.snapshot.workspaceId).toBeNull();
    expect(() =>
      tabs.workspaceReady(home.webContents as never, 'new-workspace'),
    ).toThrow('Finish changing Workspace');
    tabs.endWorkspaceChange(home.webContents as never);
    expect(tabs.snapshot.workspaceId).toBeNull();
    tabs.workspaceReady(home.webContents as never, 'new-workspace');
    expect(tabs.snapshot.workspaceId).toBe('new-workspace');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
    expect(
      JSON.parse(readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'))[
        '["local","workspace"]'
      ].canvasIds,
    ).toEqual(['a']);
  });

  it('does not queue a stale identity for restoration if Workspace confirmation fails', async () => {
    const a = open('a');
    const home = mocks.views[0];
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    finish(home);
    finish(a);
    await change;
    expect(() =>
      tabs.workspaceReady(home.webContents as never, 'workspace'),
    ).toThrow('Finish changing Workspace');
    tabs.endWorkspaceChange(home.webContents as never);
    expect(tabs.snapshot.workspaceId).toBeNull();
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
  });

  it('keeps prepared Space Tabs alive until Home confirms deletion', async () => {
    const a = open('a');
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a' },
      mocks.views[0].webContents as never,
    );
    expect(tabs.snapshot.busy).toBe(true);
    finish(a);
    await preparing;
    expect(a.webContents.close).not.toHaveBeenCalled();
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: ['a'] },
      mocks.views[0].webContents as never,
    );
    expect(a.webContents.close).toHaveBeenCalledOnce();
    expect(tabs.snapshot.activeId).toBe('home');
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('blocks opening Tabs and changing Workspace until a closed-Space deletion finishes', async () => {
    const home = mocks.views[0].webContents;
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'closed' },
      home as never,
    );
    expect(tabs.snapshot.busy).toBe(true);
    expect(() => tabs.open({ canvasId: 'closed' })).toThrow('saving');
    await expect(tabs.beginWorkspaceChange(home as never)).rejects.toThrow(
      'in progress',
    );
    await expect(tabs.prepareCloseAll(true)).rejects.toThrow('in progress');
    expect(tabs.snapshot.busy).toBe(true);
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: ['closed'] },
      home as never,
    );
    expect(tabs.snapshot.busy).toBe(false);
    expect(() => tabs.open({ canvasId: 'another' })).not.toThrow();
  });

  it('allows a Space requester but rejects release by another renderer', async () => {
    const a = open('a');
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'closed' },
      a.webContents as never,
    );
    expect(() =>
      tabs.command(
        { type: 'end-space-deletion', deletedCanvasIds: [] },
        mocks.views[0].webContents as never,
      ),
    ).toThrow('belongs to this Tab');
    expect(tabs.snapshot.busy).toBe(true);
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: [] },
      a.webContents as never,
    );
  });

  it('releases an abandoned deletion guard when Home crashes without dropping healthy Space Tabs', async () => {
    open('a');
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'closed' },
      mocks.views[0].webContents as never,
    );
    crash(mocks.views[0]);
    expect(tabs.snapshot.busy).toBe(false);
    expect(tabs.snapshot.workspaceId).toBe('workspace');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null, 'a']);
  });

  it('does not release a deletion guard when an unrelated Space crashes', async () => {
    const a = open('a');
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'closed' },
      mocks.views[0].webContents as never,
    );
    crash(a);
    expect(tabs.snapshot.busy).toBe(true);
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: [] },
      mocks.views[0].webContents as never,
    );
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('retains all prepared Tabs if saving fails', async () => {
    const a = open('a');
    const b = open('b');
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a', canvasIds: ['a', 'b'] },
      mocks.views[0].webContents as never,
    );
    finish(a);
    finish(b, false);
    await expect(preparing).rejects.toThrow('Disk full');
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(b.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('closes only confirmed deletions and resumes surviving Tabs after partial failure', async () => {
    const parent = open('parent');
    const child = open('child');
    const container = open('container');
    const preparing = tabs.command(
      {
        type: 'begin-space-deletion',
        canvasId: 'parent',
        canvasIds: ['parent', 'child'],
      },
      container.webContents as never,
    );
    finish(parent);
    finish(child);
    await preparing;
    expect(() =>
      tabs.command(
        { type: 'end-space-deletion', deletedCanvasIds: ['unrelated'] },
        container.webContents as never,
      ),
    ).toThrow('Invalid Space deletion result');
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: ['child'] },
      container.webContents as never,
    );
    expect(child.webContents.close).toHaveBeenCalledOnce();
    expect(parent.webContents.close).not.toHaveBeenCalled();
    expect(parent.webContents.send).toHaveBeenCalledWith('tabs:resume');
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('releases a Space-owned deletion guard if its requester crashes', async () => {
    const parent = open('parent');
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'child' },
      parent.webContents as never,
    );
    crash(parent);
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('retains the requesting Tab when deletion fails', async () => {
    const a = open('a');
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'child' },
      a.webContents as never,
    );
    await preparing;
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: [] },
      a.webContents as never,
    );
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(a.webContents.send).toHaveBeenCalledWith('tabs:resume');
    expect(
      tabs.snapshot.tabs.find((tab) => tab.id === tabs.snapshot.activeId)
        ?.canvasId,
    ).toBe('a');
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('keeps the active parent unchanged when deleting its child', async () => {
    const parent = open('parent');
    const parentId = tabs.snapshot.activeId;
    const child = open('child');
    tabs.activate(parentId);
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'child' },
      parent.webContents as never,
    );
    finish(child);
    await preparing;
    tabs.command(
      {
        type: 'end-space-deletion',
        deletedCanvasIds: ['child'],
      },
      parent.webContents as never,
    );
    expect(tabs.snapshot.activeId).toBe(parentId);
    expect(parent.webContents.close).not.toHaveBeenCalled();
    expect(child.webContents.close).toHaveBeenCalledOnce();
    expect(mocks.views).toHaveLength(3);
  });

  it.each([['child'], ['parent', 'child']])(
    'refuses deletion of the requester itself or an ancestor containing it: %j',
    async (...canvasIds) => {
      const child = open('child');
      await expect(
        tabs.command(
          { type: 'begin-space-deletion', canvasId: canvasIds[0], canvasIds },
          child.webContents as never,
        ),
      ).rejects.toThrow('Delete this Space from Home or its parent Space');
      expect(tabs.snapshot.busy).toBe(false);
      expect(child.webContents.close).not.toHaveBeenCalled();
      expect(child.webContents.send).not.toHaveBeenCalledWith(
        'tabs:prepare-close',
        expect.anything(),
      );
    },
  );

  it('keeps an unrelated active Space when a background subtree is deleted', async () => {
    const child = open('child');
    const other = open('other');
    const activeId = tabs.snapshot.activeId;
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'child' },
      other.webContents as never,
    );
    finish(child);
    await preparing;
    tabs.command(
      {
        type: 'end-space-deletion',
        deletedCanvasIds: ['child'],
      },
      other.webContents as never,
    );
    expect(tabs.snapshot.activeId).toBe(activeId);
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'other',
    ]);
    expect(mocks.views).toHaveLength(3);
  });

  it('preserves remaining Tab order and publishes confirmed deletions to Home', async () => {
    const sibling = open('sibling');
    const child = open('child');
    open('a');
    open('b');
    tabs.activate('home');
    const preparing = tabs.command(
      {
        type: 'begin-space-deletion',
        canvasId: 'child',
        canvasIds: ['sibling', 'child'],
      },
      mocks.views[0].webContents as never,
    );
    finish(sibling);
    finish(child);
    await preparing;
    await tabs.command(
      {
        type: 'end-space-deletion',
        deletedCanvasIds: ['sibling', 'child'],
      },
      mocks.views[0].webContents as never,
    );
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([
      null,
      'a',
      'b',
    ]);
    expect(tabs.snapshot.activeId).toBe('home');
    expect(mocks.views[0].webContents.send).toHaveBeenCalledWith(
      'tabs:spaces-deleted',
      {
        workspaceId: 'workspace',
        deletedCanvasIds: ['sibling', 'child'],
      },
    );
  });

  it('does not publish deletions when none were confirmed', async () => {
    const home = mocks.views[0].webContents;
    await tabs.command(
      { type: 'begin-space-deletion', canvasId: 'closed' },
      home as never,
    );
    tabs.command(
      {
        type: 'end-space-deletion',
        deletedCanvasIds: [],
      },
      home as never,
    );
    expect(home.send).not.toHaveBeenCalledWith(
      'tabs:spaces-deleted',
      expect.anything(),
    );
  });

  it('cancels deletion preparation without closing any Tab', async () => {
    const a = open('a');
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a' },
      mocks.views[0].webContents as never,
    );
    const request = a.webContents.send.mock.calls.findLast(
      ([channel]) => channel === 'tabs:prepare-close',
    );
    if (!request) throw new Error('Missing preparation request');
    tabs.finishDrain(a.webContents as never, request[1].requestId, {
      ok: false,
      cancelled: true,
      error: 'Cancelled',
    });
    await expect(preparing).rejects.toThrow('Closing was cancelled');
    expect(a.webContents.close).not.toHaveBeenCalled();
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('bounds deletion preparation despite heartbeats and ignores late replies after timeout', async () => {
    vi.useFakeTimers();
    const a = open('a');
    const b = open('b');
    const home = mocks.views[0].webContents;
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a', canvasIds: ['a', 'b'] },
      home as never,
    );
    const rejected = expect(preparing).rejects.toThrow('timed out');
    const request = a.webContents.send.mock.calls.at(-1);
    if (!request) throw new Error('Missing preparation request');
    const requestId = request[1].requestId;
    finish(b);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      tabs.keepDrainAlive(a.webContents as never, requestId);
    }
    await vi.advanceTimersByTimeAsync(4_999);
    expect(tabs.snapshot.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(tabs.snapshot.busy).toBe(false);
    for (const view of [a, b]) {
      expect(view.webContents.close).not.toHaveBeenCalled();
      expect(view.webContents.send).toHaveBeenCalledWith('tabs:resume');
    }
    const retry = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a' },
      home as never,
    );
    tabs.keepDrainAlive(a.webContents as never, requestId);
    tabs.finishDrain(a.webContents as never, requestId, { ok: true });
    await Promise.resolve();
    expect(() =>
      tabs.command(
        { type: 'end-space-deletion', deletedCanvasIds: [] },
        home as never,
      ),
    ).toThrow('No Space deletion');
    finish(a);
    await retry;
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: [] },
      home as never,
    );
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('removes lazy restored Tabs without loading them and persists their removal', async () => {
    open('child');
    tabs.activate('home');
    tabs.dispose();
    mocks.views.length = 0;
    tabs = makeTabs();
    const home = mocks.views[0].webContents;
    tabs.ready(home as never);
    tabs.workspaceReady(home as never, 'workspace');
    expect(mocks.views).toHaveLength(1);
    await tabs.command(
      {
        type: 'begin-space-deletion',
        canvasId: 'parent',
        canvasIds: ['parent', 'child'],
      },
      home as never,
    );
    tabs.command(
      { type: 'end-space-deletion', deletedCanvasIds: ['parent', 'child'] },
      home as never,
    );
    expect(mocks.views).toHaveLength(1);
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
    const saved = JSON.parse(
      readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'),
    );
    expect(saved[JSON.stringify(['local', 'workspace'])].canvasIds).toEqual([]);
  });

  it('closes deleted pages and releases the lock even if saving the Tab session fails', async () => {
    const a = open('a');
    const preparing = tabs.command(
      { type: 'begin-space-deletion', canvasId: 'a' },
      mocks.views[0].webContents as never,
    );
    finish(a);
    await preparing;
    mkdirSync(join(directory, 'desktop-tabs.json.tmp'));
    expect(() =>
      tabs.command(
        { type: 'end-space-deletion', deletedCanvasIds: ['a'] },
        mocks.views[0].webContents as never,
      ),
    ).toThrow();
    expect(a.webContents.close).toHaveBeenCalledOnce();
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('requires Home to switch Workspaces', async () => {
    const a = open('a');
    await expect(
      tabs.beginWorkspaceChange(a.webContents as never),
    ).rejects.toThrow('from Home');
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('releases an abandoned Home transition and restores only a newly confirmed Workspace', async () => {
    const a = open('a');
    const home = mocks.views[0];
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    finish(home);
    finish(a);
    await change;
    crash(home);
    expect(tabs.snapshot.busy).toBe(false);
    expect(tabs.snapshot.workspaceId).toBeNull();
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
    expect(() =>
      tabs.workspaceReady(home.webContents as never, 'workspace'),
    ).toThrow('not ready');
    await tabs.reload('home');
    expect(home.webContents.reload).toHaveBeenCalledOnce();
    expect(tabs.snapshot.workspaceId).toBeNull();
    tabs.ready(home.webContents as never);
    tabs.workspaceReady(home.webContents as never, 'new-workspace');
    expect(tabs.snapshot.workspaceId).toBe('new-workspace');
    expect(tabs.snapshot.tabs.map((tab) => tab.canvasId)).toEqual([null]);
  });

  it('allows shutdown after Home abandons a Workspace transition', async () => {
    const home = mocks.views[0];
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    finish(home);
    await change;
    crash(home);
    await tabs.prepareCloseAll(true);
    expect(mocks.showMessageBox).toHaveBeenCalledOnce();
    expect(tabs.snapshot.busy).toBe(true);
    tabs.resume();
  });

  it('does not start a transition if Home crashes after acknowledging its save', async () => {
    const a = open('a');
    const home = mocks.views[0];
    const change = tabs.beginWorkspaceChange(home.webContents as never);
    finish(home);
    crash(home);
    expect(tabs.snapshot.busy).toBe(true);
    finish(a);
    await expect(change).rejects.toThrow('Home');
    expect(tabs.snapshot.busy).toBe(false);
    expect(tabs.snapshot.workspaceId).toBe('workspace');
    expect(a.webContents.close).not.toHaveBeenCalled();
  });

  it('does not unlock a Space close when unrelated Home crashes', async () => {
    const a = open('a');
    const closing = tabs.close(tabs.snapshot.activeId);
    crash(mocks.views[0]);
    expect(tabs.snapshot.busy).toBe(true);
    expect(() => tabs.open({ canvasId: 'b' })).toThrow('saving');
    finish(a);
    await closing;
    expect(tabs.snapshot.busy).toBe(false);
  });

  it('reloads only after save acknowledgement', async () => {
    const a = open('a');
    const reload = tabs.reload(tabs.snapshot.activeId);
    expect(a.webContents.reload).not.toHaveBeenCalled();
    finish(a);
    await reload;
    expect(a.webContents.reload).toHaveBeenCalledTimes(1);
  });

  it('closes an initializing Tab without requesting a save or discard confirmation', async () => {
    tabs.open({ canvasId: 'loading' });
    const view = mocks.views.at(-1);
    if (!view) throw new Error('Missing loading view');
    expect(tabs.snapshot.tabs.at(-1)).toMatchObject({
      title: '',
      loading: true,
    });

    await tabs.close(tabs.snapshot.activeId);

    expect(view.webContents.close).toHaveBeenCalledOnce();
    expect(view.webContents.send).not.toHaveBeenCalledWith(
      'tabs:prepare-close',
      expect.anything(),
    );
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.showErrorBox).not.toHaveBeenCalled();
    expect(tabs.snapshot).toMatchObject({ activeId: 'home', busy: false });
    expect(tabs.snapshot.tabs).toHaveLength(1);
    const stored = JSON.parse(
      readFileSync(join(directory, 'desktop-tabs.json'), 'utf8'),
    );
    expect(stored[JSON.stringify(['local', 'workspace'])].canvasIds).toEqual(
      [],
    );
  });

  it('closes a saved Tab during reload without requesting another save', async () => {
    const view = open('reloading');
    const id = tabs.snapshot.activeId;
    const reload = tabs.reload(id);
    finish(view);
    await reload;
    view.webContents.send.mockClear();

    await tabs.close(id);

    expect(view.webContents.close).toHaveBeenCalledOnce();
    expect(view.webContents.send).not.toHaveBeenCalledWith(
      'tabs:prepare-close',
      expect.anything(),
    );
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it('ignores load failures caused by destroying an initializing Tab', async () => {
    tabs.open({ canvasId: 'loading' });
    const view = mocks.views.at(-1);
    if (!view) throw new Error('Missing loading view');
    const failLoad = view.webContents.callbacks.get('did-fail-load');
    if (!failLoad) throw new Error('Missing load failure handler');
    view.webContents.close.mockImplementationOnce(() =>
      failLoad(
        {} as never,
        -2 as never,
        'Load cancelled by closing' as never,
        '' as never,
        true as never,
      ),
    );

    await tabs.close(tabs.snapshot.activeId);
    failLoad(
      {} as never,
      -2 as never,
      'Late load failure' as never,
      '' as never,
      true as never,
    );

    expect(mocks.showErrorBox).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it('asks before closing an unavailable renderer', async () => {
    const a = open('a');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    a.webContents.callbacks.get('render-process-gone')?.(
      null as never,
      { reason: 'crashed' } as never,
    );
    await tabs.close(tabs.snapshot.activeId);
    expect(mocks.showMessageBox).toHaveBeenCalled();
    expect(a.webContents.close).toHaveBeenCalled();
    log.mockRestore();
  });

  it('rejects unowned renderers and subframes at the IPC boundary', async () => {
    registerDesktopTabsIpc(() => tabs);
    const handler = mocks.handlers.get('tabs:open')!;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      handler(
        { sender: shell.webContents, senderFrame: {} } as never,
        { canvasId: 'a' } as never,
      ),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      handler(
        {
          sender: { ...shell.webContents, id: 999 },
          senderFrame: shell.webContents.mainFrame,
        } as never,
        { canvasId: 'a' } as never,
      ),
    ).resolves.toMatchObject({ ok: false });
    log.mockRestore();
    expect(tabs.snapshot.tabs).toHaveLength(1);
  });

  it('reports corrupt persisted state explicitly', () => {
    tabs.dispose();
    writeFileSync(join(directory, 'desktop-tabs.json'), 'broken');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    tabs = makeTabs();
    expect(mocks.showErrorBox).toHaveBeenCalledWith(
      'Could not restore Tabs',
      expect.any(String),
    );
    log.mockRestore();
  });
});
