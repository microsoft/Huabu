// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  dialog,
  ipcMain,
  Notification,
  shell,
  WebContentsView,
} from 'electron';

import { classifyLink } from './link-targets.js';
import { PagePreviews } from './page-previews.js';
import { isSameOrigin } from './server-target.js';
import {
  parseTabNavigation,
  parseTabSession,
  parseTabTitles,
  tabNavigationFromUrl,
  tabUrl,
} from './tab-session.js';
import { TITLE_BAR_HEIGHT } from './title-bar.js';

import type {
  DesktopHomeMenuPosition,
  DesktopTab,
  DesktopTabNavigation,
  DesktopTabNotice,
  DesktopTabReport,
  DesktopTabResult,
  DesktopTabsSnapshot,
} from '@huabu/shared/desktop-tabs' with { 'resolution-mode': 'import' };
import type {
  BrowserWindow,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebContents,
} from 'electron';

interface ContentTab {
  state: DesktopTab;
  view: WebContentsView | null;
  ready: boolean;
  failureNotified: boolean;
  navigation?: DesktopTabNavigation;
}

interface DrainRequest {
  contentsId: number;
  resolve: () => void;
  reject: (error: Error) => void;
  heartbeat: () => void;
}

const HOME_ID = 'home';
const NEW_DESKTOP_TAB_ID = 'new-tab';
const CLOSE_TIMEOUT_MS = 15_000;
const SAVE_DEADLINE_MS = 60_000;
const PREFERENCE_KEYS = [
  'huabu.language',
  'huabu-sketch-tools',
  'huabu-chat-preferences',
  'huabu.recentConversationAgentProfile.v1',
  'huabu.minimapEnabled',
  'huabu.notifyTurnDone',
  'huabu.notifyNeedsYou',
  'huabu.showEdgeTags',
];
/** Retired preference keys tolerated on disk/legacy reads and dropped on save. */
const RETIRED_PREFERENCE_KEYS = ['huabu:world-enabled'];
const isLegacyStorageKey = (key: string) =>
  PREFERENCE_KEYS.includes(key) ||
  RETIRED_PREFERENCE_KEYS.includes(key) ||
  [
    'huabu-chat',
    'huabu-panel',
    'huabu-conversation-preparation',
    'huabu.conversationTitleDrafts',
  ].includes(key) ||
  (!key.includes('.desktop.') &&
    (key.startsWith('huabu.viewport.') ||
      key.startsWith('huabu.previewWorkspace.')));

export class DesktopCloseCancelledError extends Error {
  constructor() {
    super('Closing was cancelled. Tabs were kept open.');
    this.name = 'DesktopCloseCancelledError';
  }
}

class DesktopSaveTimeoutError extends Error {
  constructor(title: string) {
    super(`Saving "${title}" timed out. The Tab was kept open.`);
    this.name = 'DesktopSaveTimeoutError';
  }
}

export class DesktopTabs {
  private tabs: ContentTab[] = [];
  private activeId = HOME_ID;
  private canChangeWorkspace = false;
  private workspaceId: string | null = null;
  private busy = false;
  private homeMenuPosition: DesktopHomeMenuPosition | null = null;
  private drains = new Map<string, DrainRequest>();
  private closeInFlight = new Map<string, Promise<void>>();
  private sessions: Record<string, unknown> = {};
  private origin: string;
  private sessionPath: string;
  private workspaceChanging = false;
  private spaceDeleting: { owner: ContentTab; canvasIds: string[] } | null =
    null;
  private legacyStorage: Record<string, string> = {};
  private preferences: Record<string, string> = {};
  /** System notifications still showing, by Tab, each with what it tells. */
  private notices = new Map<string, Map<Notification, readonly string[]>>();
  /** Other sites' pages shown in a Space's Preview panel. */
  readonly previews: PagePreviews;

  constructor(
    private win: BrowserWindow,
    private baseUrl: string,
    userData: string,
    private remote: boolean,
    private configureSession?: (value: Electron.Session) => void,
  ) {
    this.origin = new URL(baseUrl).origin;
    this.previews = new PagePreviews(win, this.origin, {
      partitionOf: (owner) =>
        this.spacePartition(
          'pages',
          this.contentTab(owner).state.canvasId ?? '',
        ),
      frameOf: (owner) => this.frameOf(owner),
      handleInput: (event, input) => this.handleInput(event, input),
    });
    this.sessionPath = join(userData, 'desktop-tabs.json');
    try {
      const raw: unknown = JSON.parse(readFileSync(this.sessionPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid desktop Tab session file');
      }
      this.sessions = raw as Record<string, unknown>;
      const preferences = this.sessions.preferences;
      if (preferences !== undefined) {
        if (
          !preferences ||
          typeof preferences !== 'object' ||
          Array.isArray(preferences) ||
          Object.entries(preferences).some(
            ([key, value]) =>
              (!PREFERENCE_KEYS.includes(key) &&
                !RETIRED_PREFERENCE_KEYS.includes(key)) ||
              typeof value !== 'string' ||
              value.length > 65_536,
          )
        ) {
          throw new Error('Invalid desktop preferences');
        }
        this.preferences = Object.fromEntries(
          Object.entries(preferences as Record<string, string>).filter(
            ([key]) => PREFERENCE_KEYS.includes(key),
          ),
        );
      }
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        console.error('[desktop-tabs] Could not restore Tab sessions:', error);
        dialog.showErrorBox('Could not restore Tabs', String(error));
      }
    }
    this.tabs.push(this.newTab(null));
    this.ensureView(this.tabs[0]);
    win.on('resize', () => this.layout());
    // Coming back to the window is coming back to the Tab in front.
    win.on('focus', () => this.clearNotices(this.activeId));
  }

  get snapshot(): DesktopTabsSnapshot {
    return {
      tabs: this.tabs.map((tab) => ({ ...tab.state })),
      activeId: this.activeId,
      workspaceId: this.workspaceId,
      busy: this.busy,
      canChangeWorkspace: this.canChangeWorkspace,
    };
  }

  get activeContents(): WebContents | null {
    return (
      this.tabs.find(
        (tab) =>
          tab.state.id ===
          (this.activeId === NEW_DESKTOP_TAB_ID ? HOME_ID : this.activeId),
      )?.view?.webContents ?? null
    );
  }

  owns(contents: WebContents): boolean {
    return (
      contents === this.win.webContents ||
      this.tabs.some((tab) => tab.view?.webContents === contents)
    );
  }

  isShell(contents: WebContents): boolean {
    return contents === this.win.webContents;
  }

  isSpace(contents: WebContents): boolean {
    return this.tabs.some(
      (tab) => tab.state.canvasId && tab.view?.webContents === contents,
    );
  }

  /** Where the Tab in front sits in the window; `null` for any other. */
  private frameOf(contents: WebContents): Electron.Rectangle | null {
    if (this.win.isDestroyed() || this.activeContents !== contents) return null;
    const [width, height] = this.win.getContentSize();
    return {
      x: 0,
      y: TITLE_BAR_HEIGHT,
      width,
      height: Math.max(0, height - TITLE_BAR_HEIGHT),
    };
  }

  private contentTab(contents: WebContents): ContentTab {
    const tab = this.tabs.find((entry) => entry.view?.webContents === contents);
    if (!tab) throw new Error('This renderer does not own a content Tab');
    return tab;
  }

  private newTab(canvasId: string | null, title = ''): ContentTab {
    return {
      state: {
        id: canvasId ? randomUUID() : HOME_ID,
        canvasId,
        title: canvasId ? title : 'Home',
        loading: true,
        running: false,
        attention: null,
        unseen: 0,
        error: null,
      },
      view: null,
      ready: false,
      failureNotified: false,
    };
  }

  private ensureView(tab: ContentTab): void {
    if (tab.view || tab.state.id === NEW_DESKTOP_TAB_ID) return;
    const canvasId = tab.state.canvasId;
    const view = new WebContentsView({
      webPreferences: {
        ...(canvasId
          ? {
              partition: this.spacePartition('space', canvasId),
            }
          : {}),
        preload: join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        additionalArguments: [
          ...(this.remote ? ['--huabu-remote-server'] : []),
          `--huabu-desktop-role=${canvasId ? 'space' : 'home'}`,
          `--huabu-workspace-id=${encodeURIComponent(this.workspaceId ?? '')}`,
          `--huabu-canvas-id=${encodeURIComponent(canvasId ?? '')}`,
        ],
      },
    });
    if (canvasId) this.configureSession?.(view.webContents.session);
    tab.view = view;
    this.win.contentView.addChildView(view);
    const contents = view.webContents;
    this.guard(contents);
    contents.on(
      'did-fail-load',
      (_event, code, description, _url, isMainFrame) => {
        if (!isMainFrame || code === -3) return;
        this.fail(tab, description);
      },
    );
    // A page that reloads cannot say its previewed pages are gone.
    contents.on('did-navigate', () => this.previews.closeAll(contents));
    contents.on('render-process-gone', (_event, details) => {
      this.previews.closeAll(contents);
      tab.ready = false;
      const message = `Space renderer stopped: ${details.reason}`;
      this.fail(tab, message);
      for (const request of this.drains.values()) {
        if (request.contentsId === contents.id)
          request.reject(new Error(message));
      }
    });
    contents.on('before-input-event', (event, input) =>
      this.handleInput(event, input),
    );
    const initialTarget = tab.navigation ?? { canvasId };
    if (initialTarget.state === undefined) delete tab.navigation;
    void contents
      .loadURL(tabUrl(this.baseUrl, initialTarget))
      .catch((error: unknown) => this.fail(tab, String(error)));
    this.layout();
  }

  guard(contents: WebContents): void {
    const isApplicationLink = (url: string) =>
      classifyLink(url, this.origin) === 'application';
    contents.setWindowOpenHandler(({ url }) => {
      const target = classifyLink(url, this.origin);
      if (target === 'application') {
        this.runAction(async () => this.open(tabNavigationFromUrl(url)));
        return { action: 'deny' };
      }
      // The system browser holds no launch token, so it would only be refused
      // what the local Server serves; the application opens those files over
      // its IPC bridge instead (`server-files.ts`). Nothing is done for them
      // here, where a page framed on the Canvas can also ask. A remote Server
      // authenticates the browser itself, as before.
      if (!this.remote && (target === 'image' || target === 'file'))
        return { action: 'deny' };
      if (target !== 'none') {
        void shell
          .openExternal(url)
          .catch((error: unknown) =>
            console.error(
              '[desktop-tabs] Could not open external link:',
              error,
            ),
          );
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      if (isApplicationLink(url)) {
        event.preventDefault();
        this.runAction(async () =>
          this.open(tabNavigationFromUrl(url), contents),
        );
        return;
      }
      if (isSameOrigin(url, this.origin)) return;
      event.preventDefault();
      if (/^https?:/i.test(url)) {
        void shell
          .openExternal(url)
          .catch((error: unknown) =>
            console.error(
              '[desktop-tabs] Could not open external link:',
              error,
            ),
          );
      }
    });
  }

  handleInput(event: Electron.Event, input: Electron.Input): void {
    if (input.type !== 'keyDown') return;
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    const key = input.key.toLowerCase();
    if (modifier && key === 't') {
      event.preventDefault();
      this.runAction(async () => this.openNewTab());
    } else if (modifier && key === 'w') {
      event.preventDefault();
      this.runAction(() => this.close(this.activeId));
    } else if (input.control && key === 'tab') {
      event.preventDefault();
      const index = this.tabs.findIndex(
        (tab) => tab.state.id === this.activeId,
      );
      const next =
        (index + (input.shift ? -1 : 1) + this.tabs.length) % this.tabs.length;
      this.runAction(async () => this.activate(this.tabs[next].state.id));
    } else if (input.key === 'F5' || (modifier && key === 'r')) {
      event.preventDefault();
      this.runAction(() => this.reload(this.activeId));
    } else if (
      input.key === 'F12' ||
      (modifier &&
        key === 'i' &&
        (process.platform === 'darwin' ? input.alt : input.shift))
    ) {
      event.preventDefault();
      const contents = this.activeContents;
      if (contents?.isDevToolsOpened()) contents.closeDevTools();
      else contents?.openDevTools({ mode: 'detach' });
    }
  }

  private runAction(action: () => Promise<void>): void {
    void action().catch((error: unknown) => {
      if (error instanceof DesktopCloseCancelledError) return;
      console.error('[desktop-tabs] Tab action failed:', error);
      dialog.showErrorBox(
        'Tab action failed',
        error instanceof Error ? error.message : String(error),
      );
    });
  }

  private fail(tab: ContentTab, message: string): void {
    if (!tab.view) return;
    console.error('[desktop-tabs]', message);
    const notify = !tab.failureNotified;
    tab.failureNotified = true;
    tab.ready = false;
    tab.state.error = message;
    tab.state.loading = false;
    if (
      (tab.state.id === HOME_ID && this.workspaceChanging) ||
      this.spaceDeleting?.owner === tab
    ) {
      this.workspaceChanging = false;
      this.spaceDeleting = null;
      this.resume();
    } else this.publish();
    if (notify)
      dialog.showErrorBox(
        'Space unavailable',
        `${tab.state.title}\n\n${message}`,
      );
  }

  layout(): void {
    if (this.win.isDestroyed()) return;
    const [width, height] = this.win.getContentSize();
    for (const tab of this.tabs) {
      if (!tab.view) continue;
      tab.view.setVisible(
        tab.state.id === this.activeId ||
          (this.activeId === NEW_DESKTOP_TAB_ID && tab.state.id === HOME_ID),
      );
      tab.view.setBounds({
        x: 0,
        y: TITLE_BAR_HEIGHT,
        width,
        height: Math.max(0, height - TITLE_BAR_HEIGHT),
      });
    }
    this.previews.layout();
  }

  private publish(): void {
    if (!this.win.webContents.isDestroyed()) {
      this.broadcast('tabs:state', this.snapshot);
    }
  }

  /** A Space's own storage, or that of the web pages previewed in it. */
  private spacePartition(kind: 'space' | 'pages', canvasId: string): string {
    return `persist:huabu-${kind}-${createHash('sha256')
      .update(JSON.stringify([this.sessionKey(), canvasId]))
      .digest('hex')}`;
  }

  private sessionKey(): string {
    // A local Server's port may change between launches.
    return JSON.stringify([
      this.remote ? this.origin : 'local',
      this.workspaceId,
    ]);
  }

  private persist(
    tabs = this.tabs,
    activeId = this.activeId,
    preferences = this.preferences,
  ): void {
    const sessions: Record<string, unknown> = { ...this.sessions, preferences };
    if (this.workspaceId)
      sessions[this.sessionKey()] = {
        canvasIds: tabs.flatMap((tab) =>
          tab.state.canvasId ? [tab.state.canvasId] : [],
        ),
        titles: Object.fromEntries(
          tabs.flatMap((tab) =>
            tab.state.canvasId && tab.state.title
              ? [[tab.state.canvasId, tab.state.title]]
              : [],
          ),
        ),
        activeCanvasId:
          tabs.find((tab) => tab.state.id === activeId)?.state.canvasId ?? null,
      };
    const temporary = `${this.sessionPath}.tmp`;
    writeFileSync(temporary, JSON.stringify(sessions), { mode: 0o600 });
    renameSync(temporary, this.sessionPath);
    this.sessions = sessions;
  }

  activate(id: string, focus: 'content' | 'shell' = 'content'): void {
    if (this.busy)
      throw new Error('Tabs are saving. Try again after saving finishes.');
    const tab = this.tabs.find((entry) => entry.state.id === id);
    if (!tab) throw new Error('Tab no longer exists');
    this.ensureView(tab);
    this.persist(this.tabs, id);
    this.activeId = id;
    this.setHomeMenu(null);
    this.clearNotices(id);
    this.showActiveTab(focus);
    this.publish();
  }

  private showActiveTab(focus: 'content' | 'shell' = 'content'): void {
    this.layout();
    if (focus === 'shell') this.win.webContents.focus();
    else this.activeContents?.focus();
    if (this.activeId === NEW_DESKTOP_TAB_ID)
      this.activeContents?.send('tabs:navigate', {
        canvasId: null,
        homePath: '/spaces',
      });
  }

  private openNewTab(): void {
    if (this.busy) throw new Error('Another Tab operation is in progress');
    const home = this.tabs[0];
    if (!home.ready) throw new Error('Home is not ready');
    const existing = this.tabs.find(
      (tab) => tab.state.id === NEW_DESKTOP_TAB_ID,
    );
    if (!existing) {
      const tab = this.newTab(null);
      tab.state.id = NEW_DESKTOP_TAB_ID;
      tab.state.title = 'New tab';
      tab.state.loading = false;
      this.tabs.push(tab);
    }
    try {
      this.activate(NEW_DESKTOP_TAB_ID);
    } catch (error) {
      if (!existing)
        this.tabs = this.tabs.filter(
          (tab) => tab.state.id !== NEW_DESKTOP_TAB_ID,
        );
      throw error;
    }
  }

  open(raw: unknown, sender?: WebContents): void | Promise<void> {
    if (this.busy)
      throw new Error('Tabs are saving. Try again after saving finishes.');
    const target = parseTabNavigation(raw);
    if (target.canvasId && !this.workspaceId)
      throw new Error('Workspace is not ready');
    const source =
      sender && !this.isShell(sender) ? this.contentTab(sender) : undefined;
    const previousTabs = this.tabs.slice();
    const replacingNewTab =
      target.canvasId !== null &&
      this.activeId === NEW_DESKTOP_TAB_ID &&
      !source?.state.canvasId;
    const blankIndex = this.tabs.findIndex(
      (entry) => entry.state.id === NEW_DESKTOP_TAB_ID,
    );
    let tab = this.tabs.find((entry) =>
      target.canvasId === null
        ? entry.state.id === HOME_ID
        : entry.state.canvasId === target.canvasId,
    );
    if (
      !tab &&
      target.canvasId &&
      source?.state.canvasId &&
      target.openIn === 'current-tab'
    )
      return this.replaceSpace(source, target);
    const created = !tab;
    if (!tab) {
      tab = this.newTab(target.canvasId);
      if (replacingNewTab) this.tabs.splice(blankIndex, 0, tab);
      else this.tabs.push(tab);
    }
    if (replacingNewTab)
      this.tabs = this.tabs.filter(
        (entry) => entry.state.id !== NEW_DESKTOP_TAB_ID,
      );
    const hasIntent =
      target.search !== undefined ||
      target.hash !== undefined ||
      target.state !== undefined ||
      target.homePath !== undefined ||
      target.canvasId === null;
    if (!tab.view || hasIntent) tab.navigation = target;
    try {
      this.activate(tab.state.id);
    } catch (error) {
      if (created) {
        this.destroyTab(tab);
      }
      this.tabs = previousTabs;
      throw error;
    }
    if (tab.ready && tab.navigation) {
      tab.view?.webContents.send('tabs:navigate', tab.navigation);
      delete tab.navigation;
    }
  }

  private async replaceSpace(
    source: ContentTab,
    target: DesktopTabNavigation,
  ): Promise<void> {
    const replacement = this.newTab(target.canvasId);
    replacement.state.id = source.state.id;
    replacement.navigation = target;
    this.setHomeMenu(null);
    this.busy = true;
    this.publish();
    try {
      await this.drain(source);
      this.ensureView(replacement);
      const next = this.tabs.map((tab) => (tab === source ? replacement : tab));
      this.persist(next, replacement.state.id);
      this.tabs = next;
      this.activeId = replacement.state.id;
      this.destroyTab(source);
      this.showActiveTab();
    } catch (error) {
      this.destroyTab(replacement);
      throw error;
    } finally {
      this.resume();
    }
  }

  ready(contents: WebContents): void {
    const tab = this.contentTab(contents);
    tab.ready = true;
    tab.state.loading = false;
    if (tab.navigation) {
      contents.send('tabs:navigate', tab.navigation);
      delete tab.navigation;
    }
    this.publish();
  }

  report(contents: WebContents, raw: unknown): void {
    const tab = this.contentTab(contents);
    if (!raw || typeof raw !== 'object') throw new Error('Invalid Tab status');
    const report = raw as DesktopTabReport;
    if (
      typeof report.title !== 'string' ||
      report.title.length > 512 ||
      typeof report.running !== 'boolean' ||
      (report.attention !== null &&
        !['done', 'error', 'approval'].includes(report.attention)) ||
      !Number.isSafeInteger(report.unseen) ||
      report.unseen < 0 ||
      (report.error !== null && typeof report.error !== 'string')
    )
      throw new Error('Invalid Tab status');
    if (
      tab.state.title === report.title &&
      tab.state.running === report.running &&
      tab.state.attention === report.attention &&
      tab.state.unseen === report.unseen &&
      (!tab.ready || tab.state.error === report.error)
    )
      return;
    tab.state.title = report.title;
    tab.state.running = report.running;
    // What is unseen is the page's to say: it knows what has been viewed.
    tab.state.attention = report.attention;
    tab.state.unseen = report.unseen;
    // A load/crash error stays visible until an explicit reload.
    if (tab.ready) tab.state.error = report.error;
    this.publish();
  }

  /**
   * Take a notice from a Space's page and show it as a system notification.
   * A Space the person is looking at — its Tab in front, in a focused window
   * — needs none. The Tab's own mark does not come from here: the page
   * reports what is unseen with its status.
   */
  notify(contents: WebContents, raw: unknown): void {
    const tab = this.contentTab(contents);
    const canvasId = tab.state.canvasId;
    if (!canvasId) throw new Error('Only a Space can send a notice');
    if (!raw || typeof raw !== 'object') throw new Error('Invalid notice');
    const notice = raw as DesktopTabNotice;
    if (
      !Array.isArray(notice.keys) ||
      notice.keys.length === 0 ||
      notice.keys.length > 64 ||
      notice.keys.some((key) => typeof key !== 'string' || key.length > 256) ||
      typeof notice.title !== 'string' ||
      notice.title.length > 512 ||
      typeof notice.body !== 'string' ||
      notice.body.length > 1024 ||
      !Array.isArray(notice.nodeIds) ||
      notice.nodeIds.length > 64 ||
      notice.nodeIds.some((id) => typeof id !== 'string' || id.length > 256)
    )
      throw new Error('Invalid notice');
    const id = tab.state.id;
    if (this.activeId === id && this.win.isFocused()) return;
    if (!Notification.isSupported()) return;
    const shown =
      this.notices.get(id) ?? new Map<Notification, readonly string[]>();
    this.notices.set(id, shown);
    // One notification per conversation: a newer notice takes the place of
    // every one that told of a conversation it tells of.
    for (const [earlier, keys] of [...shown])
      if (keys.some((key) => notice.keys.includes(key))) earlier.close();
    const notification = new Notification({
      title: notice.title,
      body: notice.body,
      silent: true,
    });
    shown.set(notification, notice.keys);
    notification.on('close', () => shown.delete(notification));
    // macOS reports a notification it could not deliver, e.g. no permission.
    notification.on('failed', (_event, error) => {
      console.error('[desktop-tabs] Could not show a notification:', error);
    });
    notification.on('click', () => {
      try {
        if (this.win.isMinimized()) this.win.restore();
        this.win.show();
        this.win.focus();
        void this.open({
          canvasId,
          // The Space takes a focus request only with its Workspace named.
          ...(notice.nodeIds.length > 0
            ? {
                state: {
                  focusNodeIds: notice.nodeIds,
                  workspaceId: this.workspaceId,
                },
              }
            : {}),
        });
      } catch (error) {
        console.error('[desktop-tabs] Could not open a notice:', error);
      }
    });
    notification.show();
  }

  /** Withdraw the notifications of a Tab the person has come back to. */
  private clearNotices(id: string): void {
    const shown = this.notices.get(id);
    if (!shown) return;
    this.notices.delete(id);
    for (const notification of [...shown.keys()]) notification.close();
  }

  workspaceReady(contents: WebContents, workspaceId: unknown): void {
    const tab = this.contentTab(contents);
    if (tab.state.id !== HOME_ID)
      throw new Error('Only Home can activate a Workspace');
    if (!tab.ready)
      throw new Error('Home is not ready to activate a Workspace');
    if (
      typeof workspaceId !== 'string' ||
      !workspaceId ||
      workspaceId.length > 256
    ) {
      throw new Error('Invalid Workspace identity');
    }
    if (this.workspaceChanging) {
      throw new Error(
        'Finish changing Workspace before registering its identity',
      );
    }
    if (this.workspaceId === workspaceId) return;
    if (this.tabs.some((entry) => entry.state.canvasId !== null))
      throw new Error(
        'Close existing Space Tabs before activating a Workspace',
      );
    this.workspaceId = workspaceId;
    const stored = this.sessions[this.sessionKey()];
    if (stored !== undefined) {
      const session = parseTabSession(stored);
      for (const canvasId of session.canvasIds)
        this.tabs.push(
          this.newTab(
            canvasId,
            Object.prototype.hasOwnProperty.call(session.titles, canvasId)
              ? session.titles[canvasId]
              : '',
          ),
        );
      const active = this.tabs.find(
        (entry) => entry.state.canvasId === session.activeCanvasId,
      );
      this.activate(active?.state.id ?? HOME_ID);
    }
    this.publish();
  }

  private async drain(
    tab: ContentTab,
    reason?: 'space-deletion',
  ): Promise<void> {
    const view = tab.view;
    if (!view) return;
    if (!tab.ready)
      throw new Error(
        `"${tab.state.title}" is not ready to save. Reload it before closing.`,
      );
    const requestId = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = () =>
          reject(new DesktopSaveTimeoutError(tab.state.title));
        deadline = setTimeout(timeout, SAVE_DEADLINE_MS);
        const heartbeat = () => {
          if (settled) return;
          // Deletion has no discard/cancel overlay in the affected child.
          if (reason === 'space-deletion' && timer !== undefined) return;
          clearTimeout(timer);
          timer = setTimeout(timeout, CLOSE_TIMEOUT_MS);
        };
        this.drains.set(requestId, {
          contentsId: view.webContents.id,
          resolve,
          reject,
          heartbeat,
        });
        heartbeat();
        view.webContents.send(
          'tabs:prepare-close',
          reason ? { requestId, reason } : requestId,
        );
      });
    } finally {
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
    }
  }

  keepDrainAlive(contents: WebContents, requestId: unknown): void {
    if (typeof requestId !== 'string') throw new Error('Invalid save request');
    const request = this.drains.get(requestId);
    // Heartbeats already in transit may arrive after the request settled.
    if (!request) return;
    if (request.contentsId !== contents.id)
      throw new Error('Save request does not belong to this Tab');
    request.heartbeat();
  }

  finishDrain(contents: WebContents, requestId: unknown, raw: unknown): void {
    if (typeof requestId !== 'string') throw new Error('Invalid save request');
    const request = this.drains.get(requestId);
    // A cancelled or timed-out preparation can still have a response in transit.
    if (!request) return;
    if (request.contentsId !== contents.id)
      throw new Error('Save request does not belong to this Tab');
    if (!raw || typeof raw !== 'object' || !('ok' in raw))
      throw new Error('Invalid save response');
    if (raw.ok === true) request.resolve();
    else if (
      raw.ok === false &&
      'error' in raw &&
      typeof raw.error === 'string'
    )
      if ('cancelled' in raw && raw.cancelled === true) {
        for (const pending of this.drains.values())
          pending.reject(new DesktopCloseCancelledError());
      } else request.reject(new Error(raw.error));
    else throw new Error('Invalid save response');
  }

  private async drainBeforeDestruction(
    tab: ContentTab,
    action: 'close' | 'reload',
  ): Promise<void> {
    try {
      await this.drain(tab);
    } catch (error) {
      if (error instanceof DesktopCloseCancelledError) throw error;
      this.closePrepared();
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'warning',
        message:
          error instanceof DesktopSaveTimeoutError
            ? `Saving "${tab.state.title}" timed out`
            : `Could not save "${tab.state.title}"`,
        detail: `${error instanceof DesktopSaveTimeoutError ? '' : `${error instanceof Error ? error.message : String(error)}\n\n`}Unsaved changes and unfinished uploads may be lost. Cancel to keep this page.`,
        buttons: [
          'Cancel',
          action === 'reload'
            ? 'Reload without saving'
            : 'Close without saving',
        ],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (response !== 1) throw error;
    }
  }

  resume(): void {
    this.drains.clear();
    for (const tab of this.tabs) {
      if (tab.ready) tab.view?.webContents.send('tabs:resume');
    }
    this.busy = false;
    this.publish();
  }

  async prepareCloseAll(allowDiscardOnShutdown = false): Promise<void> {
    if (this.busy) throw new Error('Another Tab operation is in progress');
    this.setHomeMenu(null);
    this.busy = true;
    this.publish();
    try {
      const results = await Promise.allSettled(
        this.tabs.map((tab) => this.drain(tab)),
      );
      const failed: { tab: ContentTab; error: unknown }[] = results.flatMap(
        (result, index) =>
          result.status === 'rejected'
            ? [{ tab: this.tabs[index], error: result.reason }]
            : [],
      );
      const blocking = failed.find(
        ({ tab, error }) =>
          !allowDiscardOnShutdown ||
          (tab.ready && !(error instanceof DesktopSaveTimeoutError)),
      );
      if (blocking) throw blocking.error;
      if (failed.length > 0) {
        this.closePrepared();
        const { response } = await dialog.showMessageBox(this.win, {
          type: 'warning',
          message: 'Close without saving these pages?',
          detail: `${failed.map(({ tab, error }) => `${tab.state.title}: ${error instanceof Error ? error.message : String(error)}`).join('\n')}\n\nUnsaved changes and unfinished uploads may be lost. Other pages are saved. Cancel to keep all pages open.`,
          buttons: ['Cancel', 'Close without saving'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response !== 1) throw new DesktopCloseCancelledError();
        // A page that recovered during the dialog must acknowledge its save.
        for (const { tab, error } of failed) {
          if (tab.ready && !(error instanceof DesktopSaveTimeoutError))
            await this.drain(tab);
        }
      }
      this.closePrepared();
      this.persist();
    } catch (error) {
      this.resume();
      throw error;
    }
  }

  private closePrepared(): void {
    this.drains.clear();
    for (const tab of this.tabs) {
      if (tab.ready) tab.view?.webContents.send('tabs:close-prepared');
    }
  }

  async beginWorkspaceChange(contents: WebContents): Promise<void> {
    if (this.contentTab(contents).state.id !== HOME_ID) {
      throw new Error('Switch Workspace from Home');
    }
    await this.prepareCloseAll();
    if (!this.contentTab(contents).ready) {
      this.resume();
      throw new Error(
        'Home became unavailable while preparing Workspace change',
      );
    }
    this.workspaceChanging = true;
    for (const tab of this.tabs.slice(1)) this.destroyTab(tab);
    this.tabs = this.tabs.slice(0, 1);
    this.activeId = HOME_ID;
    this.workspaceId = null;
    this.layout();
    this.publish();
  }

  endWorkspaceChange(contents: WebContents): void {
    if (
      this.contentTab(contents).state.id !== HOME_ID ||
      !this.workspaceChanging
    ) {
      throw new Error('No Workspace change belongs to this Tab');
    }
    this.workspaceChanging = false;
    this.resume();
  }

  close(id: string): Promise<void> {
    if (id === HOME_ID) return Promise.resolve();
    const existing = this.closeInFlight.get(id);
    if (existing) return existing;
    const task = this.closeTab(id).finally(() => this.closeInFlight.delete(id));
    this.closeInFlight.set(id, task);
    return task;
  }

  private async closeTab(id: string): Promise<void> {
    if (this.busy) throw new Error('Another Tab operation is in progress');
    const tab = this.tabs.find((entry) => entry.state.id === id);
    if (!tab) throw new Error('Tab no longer exists');
    const content = id === NEW_DESKTOP_TAB_ID ? this.tabs[0] : tab;
    this.setHomeMenu(null);
    this.busy = true;
    this.publish();
    try {
      if (!content.ready && content.state.error) {
        const result = await dialog.showMessageBox(this.win, {
          type: 'warning',
          message: 'Close this failed Tab?',
          detail:
            'The renderer is unavailable. Only previously saved content can be recovered.',
          buttons: ['Cancel', 'Close Tab'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (result.response !== 1) {
          this.resume();
          return;
        }
      } else if (content.ready || !content.state.loading) {
        await this.drainBeforeDestruction(content, 'close');
      }
      const index = this.tabs.indexOf(tab);
      const remaining = this.tabs.filter((entry) => entry !== tab);
      const activeId =
        this.activeId === id
          ? (remaining[index]?.state.id ??
            remaining[index - 1]?.state.id ??
            HOME_ID)
          : this.activeId;
      const next = remaining.find((entry) => entry.state.id === activeId);
      if (!next) throw new Error('No remaining Tab can be activated');
      this.ensureView(next);
      this.persist(remaining, activeId);
      this.tabs = remaining;
      this.activeId = activeId;
      this.destroyTab(tab);
      this.showActiveTab();
      this.resume();
    } catch (error) {
      this.resume();
      this.activeId = id;
      this.showActiveTab();
      this.publish();
      throw error;
    }
  }

  storageSnapshot(
    contents: WebContents,
    legacy: unknown,
  ): Record<string, string> {
    if (legacy !== undefined) {
      if (this.contentTab(contents).state.id !== HOME_ID)
        throw new Error('Only Home can initialize legacy storage');
      if (
        !legacy ||
        typeof legacy !== 'object' ||
        Array.isArray(legacy) ||
        JSON.stringify(legacy).length > 5_242_880 ||
        Object.entries(legacy).some(
          ([key, value]) =>
            !isLegacyStorageKey(key) || typeof value !== 'string',
        )
      ) {
        throw new Error('Invalid legacy desktop storage');
      }
      const legacyStorage = legacy as Record<string, string>;
      const preferences = { ...this.preferences };
      const migrated: string[] = [];
      for (const key of PREFERENCE_KEYS) {
        if (
          preferences[key] === undefined &&
          legacyStorage[key] !== undefined
        ) {
          preferences[key] = legacyStorage[key];
          migrated.push(key);
        }
      }
      if (migrated.length > 0)
        this.persist(this.tabs, this.activeId, preferences);
      this.preferences = preferences;
      this.legacyStorage = legacyStorage;
      for (const key of migrated)
        this.broadcast('tabs:preference', { key, value: preferences[key] });
    }
    return {
      ...Object.fromEntries(
        Object.entries(this.legacyStorage).filter(
          ([key]) =>
            !PREFERENCE_KEYS.includes(key) &&
            !RETIRED_PREFERENCE_KEYS.includes(key),
        ),
      ),
      ...this.preferences,
    };
  }

  getPreference(key: unknown): string | null {
    if (typeof key === 'string' && RETIRED_PREFERENCE_KEYS.includes(key))
      return null;
    if (typeof key !== 'string' || !PREFERENCE_KEYS.includes(key))
      throw new Error('Invalid application preference');
    return this.preferences[key] ?? null;
  }

  setPreference(
    contents: WebContents,
    key: unknown,
    value: unknown,
    expectedValue?: unknown,
  ): void {
    if (this.isShell(contents))
      throw new Error('Only content pages can update preferences');
    if (
      typeof key === 'string' &&
      RETIRED_PREFERENCE_KEYS.includes(key) &&
      (value === null ||
        (typeof value === 'string' && value.length <= 65_536)) &&
      (expectedValue === undefined ||
        expectedValue === null ||
        (typeof expectedValue === 'string' && expectedValue.length <= 65_536))
    )
      return;
    if (
      typeof key !== 'string' ||
      !PREFERENCE_KEYS.includes(key) ||
      (value !== null &&
        (typeof value !== 'string' || value.length > 65_536)) ||
      (expectedValue !== undefined &&
        expectedValue !== null &&
        (typeof expectedValue !== 'string' || expectedValue.length > 65_536))
    )
      throw new Error('Invalid application preference');
    if ((this.preferences[key] ?? null) === value) return;
    if (
      expectedValue !== undefined &&
      (this.preferences[key] ?? null) !== expectedValue
    )
      throw new Error('Preferences changed in another Tab. Please try again.');
    const preferences = { ...this.preferences };
    if (value === null) delete preferences[key];
    else preferences[key] = value;
    this.persist(this.tabs, this.activeId, preferences);
    this.preferences = preferences;
    for (const target of [
      this.win.webContents,
      ...this.tabs.flatMap((tab) => (tab.view ? [tab.view.webContents] : [])),
    ]) {
      if (target !== contents && !target.isDestroyed())
        target.send('tabs:preference', { key, value });
    }
  }
  async reload(id: string): Promise<void> {
    if (this.busy) throw new Error('Another Tab operation is in progress');
    const tab = this.tabs.find(
      (entry) => entry.state.id === (id === NEW_DESKTOP_TAB_ID ? HOME_ID : id),
    );
    if (!tab?.view) throw new Error('Tab has not loaded');
    this.setHomeMenu(null);
    this.busy = true;
    this.publish();
    try {
      if (tab.ready) await this.drainBeforeDestruction(tab, 'reload');
      tab.ready = false;
      tab.state.loading = true;
      tab.state.error = null;
      tab.failureNotified = false;
      tab.view.webContents.reload();
    } finally {
      this.resume();
    }
  }

  broadcast(channel: string, value: unknown): void {
    this.win.webContents.send(channel, value);
    for (const tab of this.tabs) {
      if (tab.view && !tab.view.webContents.isDestroyed())
        tab.view.webContents.send(channel, value);
    }
  }

  private setHomeMenu(position: DesktopHomeMenuPosition | null): void {
    if (!position && !this.homeMenuPosition) return;
    this.homeMenuPosition = position;
    this.win.webContents.send('tabs:home-menu', position);
    this.tabs
      .find((tab) => tab.state.id === HOME_ID)
      ?.view?.webContents.send('tabs:home-menu', position);
  }

  private async beginSpaceDeletion(
    owner: ContentTab,
    canvasIds: string[],
  ): Promise<void> {
    if (this.busy) throw new Error('Another Tab operation is in progress');
    if (owner.state.canvasId && canvasIds.includes(owner.state.canvasId))
      throw new Error('Delete this Space from Home or its parent Space');
    this.busy = true;
    this.setHomeMenu(null);
    this.publish();
    try {
      const results = await Promise.allSettled(
        this.tabs
          .filter(
            (tab) =>
              tab.state.canvasId && canvasIds.includes(tab.state.canvasId),
          )
          .map((tab) => this.drain(tab, 'space-deletion')),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      if (!owner.ready)
        throw new Error(
          'The requesting Tab became unavailable during deletion',
        );
      // Keep prepared renderers alive until the requester finishes the HTTP operation.
      this.spaceDeleting = { owner, canvasIds };
      this.closePrepared();
    } catch (error) {
      this.resume();
      throw error;
    }
  }

  command(raw: unknown, sender?: WebContents): void | Promise<void> {
    if (
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      raw.type === 'sync-workspace-capabilities'
    ) {
      if (!sender || this.contentTab(sender).state.id !== HOME_ID)
        throw new Error('Only Home can synchronize Workspace capabilities');
      if (
        !('canChangeWorkspace' in raw) ||
        typeof raw.canChangeWorkspace !== 'boolean'
      )
        throw new Error('Invalid Workspace capabilities');
      this.canChangeWorkspace = raw.canChangeWorkspace;
      if (!this.canChangeWorkspace) this.setHomeMenu(null);
      this.publish();
      return;
    }
    if (
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      raw.type === 'move-tab'
    ) {
      if (!sender || !this.isShell(sender))
        throw new Error('Only the desktop shell can reorder Tabs');
      if (this.busy) throw new Error('Another Tab operation is in progress');
      if (
        !('id' in raw) ||
        typeof raw.id !== 'string' ||
        raw.id === HOME_ID ||
        !('index' in raw) ||
        typeof raw.index !== 'number' ||
        !Number.isInteger(raw.index) ||
        raw.index < 1 ||
        raw.index >= this.tabs.length
      )
        throw new Error('Invalid Tab position');
      const index = this.tabs.findIndex((tab) => tab.state.id === raw.id);
      if (index < 0) throw new Error('Tab no longer exists');
      const next = this.tabs.slice();
      const [tab] = next.splice(index, 1);
      next.splice(raw.index, 0, tab);
      this.persist(next);
      this.tabs = next;
      this.publish();
      return;
    }
    if (
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      raw.type === 'sync-space-titles'
    ) {
      if (!sender || this.contentTab(sender).state.id !== HOME_ID)
        throw new Error('Only Home can synchronize Space titles');
      if (
        !('workspaceId' in raw) ||
        typeof raw.workspaceId !== 'string' ||
        raw.workspaceId !== this.workspaceId ||
        this.busy
      )
        throw new Error('Space titles do not belong to the active Workspace');
      const titles = parseTabTitles('titles' in raw ? raw.titles : undefined);
      let changed = false;
      for (const tab of this.tabs) {
        const title =
          tab.state.canvasId &&
          Object.prototype.hasOwnProperty.call(titles, tab.state.canvasId)
            ? titles[tab.state.canvasId]
            : undefined;
        // Loaded pages own their live title; an older list response must not overwrite a rename.
        if (!tab.view && title !== undefined && title !== tab.state.title) {
          tab.state.title = title;
          changed = true;
        }
      }
      if (changed) this.publish();
      return;
    }
    if (raw === 'new-tab') {
      if (!sender || !this.isShell(sender))
        throw new Error('Only the desktop shell can create a new Tab');
      this.openNewTab();
      return;
    }
    if (
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      (raw.type === 'begin-space-deletion' || raw.type === 'end-space-deletion')
    ) {
      if (!sender) throw new Error('Space deletion requires a content Tab');
      const owner = this.contentTab(sender);
      if (raw.type === 'end-space-deletion') {
        const deletion = this.spaceDeleting;
        if (!deletion || deletion.owner !== owner)
          throw new Error('No Space deletion belongs to this Tab');
        const deletedIds =
          'deletedCanvasIds' in raw ? raw.deletedCanvasIds : undefined;
        if (
          !Array.isArray(deletedIds) ||
          deletedIds.some(
            (id: unknown) =>
              typeof id !== 'string' || !deletion.canvasIds.includes(id),
          )
        )
          throw new Error('Invalid Space deletion result');
        const removed = this.tabs.filter((tab) =>
          deletedIds.includes(tab.state.canvasId),
        );
        const remaining = this.tabs.filter((tab) => !removed.includes(tab));
        const activeId = remaining.some((tab) => tab.state.id === this.activeId)
          ? this.activeId
          : owner.state.id;
        try {
          this.persist(remaining, activeId);
        } finally {
          // Deleted pages must not resume writes, even if session persistence fails.
          this.tabs = remaining;
          this.activeId = activeId;
          for (const tab of removed) this.destroyTab(tab);
          this.spaceDeleting = null;
          if (deletedIds.length)
            this.tabs
              .find((tab) => tab.state.id === HOME_ID)
              ?.view?.webContents.send('tabs:spaces-deleted', {
                workspaceId: this.workspaceId,
                deletedCanvasIds: deletedIds,
              });
          this.showActiveTab();
          this.resume();
        }
        return;
      }
      if (this.busy) throw new Error('Another Tab operation is in progress');
      const { canvasId } = parseTabNavigation(raw);
      if (!canvasId) throw new Error('Invalid Space identity');
      const canvasIds =
        'canvasIds' in raw && raw.canvasIds !== undefined
          ? raw.canvasIds
          : [canvasId];
      if (
        !Array.isArray(canvasIds) ||
        !canvasIds.includes(canvasId) ||
        canvasIds.some(
          (id: unknown) =>
            typeof id !== 'string' ||
            !parseTabNavigation({ canvasId: id }).canvasId,
        )
      )
        throw new Error('Invalid Space deletion identities');
      return this.beginSpaceDeletion(owner, canvasIds);
    }
    if (raw === 'close-home-menu' || raw === 'dismiss-home-menu') {
      if (
        !sender ||
        (!this.isShell(sender) && this.contentTab(sender).state.id !== HOME_ID)
      )
        throw new Error('Only Home or the desktop shell can dismiss its menu');
      this.setHomeMenu(null);
      if (raw === 'close-home-menu' && this.activeId === HOME_ID)
        this.win.webContents.focus();
      return;
    }
    if (
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      raw.type === 'open-home-menu'
    ) {
      if (!sender || !this.isShell(sender))
        throw new Error('Only the desktop shell can open the Home menu');
      if (!this.canChangeWorkspace)
        throw new Error('Workspace switching is unavailable');
      if (
        !('x' in raw) ||
        typeof raw.x !== 'number' ||
        !Number.isFinite(raw.x) ||
        raw.x < 0 ||
        raw.x > this.win.getContentSize()[0]
      )
        throw new Error('Invalid Home menu position');
      if (this.busy) throw new Error('Tabs are saving');
      if (this.homeMenuPosition) {
        this.setHomeMenu(null);
        this.win.webContents.focus();
        return;
      }
      const home = this.tabs.find((tab) => tab.state.id === HOME_ID);
      if (!home?.ready) throw new Error('Home is not ready');
      this.activate(HOME_ID);
      this.setHomeMenu({ x: raw.x });
      return;
    }
    if (raw !== 'open-settings') throw new Error('Unsupported desktop command');
    if (this.busy) throw new Error('Tabs are saving');
    const contents = this.activeContents;
    if (!contents) throw new Error('No active content page is available');
    this.setHomeMenu(null);
    contents.focus();
    contents.send('menu:command', raw);
  }

  private destroyTab(tab: ContentTab): void {
    this.clearNotices(tab.state.id);
    const view = tab.view;
    if (!view) return;
    tab.view = null;
    this.previews.closeAll(view.webContents);
    this.win.contentView.removeChildView(view);
    view.webContents.close({ waitForBeforeUnload: false });
  }

  dispose(): void {
    for (const request of this.drains.values())
      request.reject(new Error('Window was closed'));
    this.drains.clear();
    for (const tab of this.tabs) this.destroyTab(tab);
    this.previews.dispose();
  }
}

export function registerDesktopTabsIpc(
  resolve: () => DesktopTabs | null,
): void {
  const requireOwner = (
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): DesktopTabs => {
    const tabs = resolve();
    if (
      !tabs ||
      event.senderFrame !== event.sender.mainFrame ||
      !tabs.owns(event.sender)
    ) {
      throw new Error('Tab operation is not available to this renderer');
    }
    return tabs;
  };
  const action = (
    name: string,
    run: (
      tabs: DesktopTabs,
      event: IpcMainInvokeEvent,
      value: unknown,
    ) => void | Promise<void>,
  ) => {
    ipcMain.handle(
      name,
      async (event, value: unknown): Promise<DesktopTabResult> => {
        try {
          await run(requireOwner(event), event, value);
          return { ok: true };
        } catch (error) {
          if (error instanceof DesktopCloseCancelledError)
            return { ok: false, error: error.message, cancelled: true };
          console.error(`[desktop-tabs] ${name}:`, error);
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
  };
  ipcMain.handle('tabs:get-state', (event) => requireOwner(event).snapshot);
  for (const name of [
    'storage-snapshot',
    'get-preference',
    'set-preference',
  ] as const) {
    ipcMain.on(`tabs:${name}`, (event, ...args: unknown[]) => {
      try {
        const tabs = requireOwner(event);
        switch (name) {
          case 'storage-snapshot':
            event.returnValue = {
              ok: true,
              values: tabs.storageSnapshot(event.sender, args[0]),
            };
            break;
          case 'get-preference':
            event.returnValue = {
              ok: true,
              value: tabs.getPreference(args[0]),
            };
            break;
          case 'set-preference':
            tabs.setPreference(event.sender, args[0], args[1], args[2]);
            event.returnValue = { ok: true };
            break;
        }
      } catch (error) {
        console.error(`[desktop-tabs] ${name}:`, error);
        event.returnValue = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }
  action('tabs:open', (tabs, event, value) => tabs.open(value, event.sender));
  for (const operation of ['activate', 'close', 'reload'] as const) {
    action(`tabs:${operation}`, (tabs, event, value) => {
      if (!tabs.isShell(event.sender)) {
        throw new Error('Only the desktop shell can address another Tab');
      }
      if (
        operation === 'activate' &&
        value &&
        typeof value === 'object' &&
        'id' in value &&
        typeof value.id === 'string' &&
        'focus' in value &&
        value.focus === 'shell'
      )
        return tabs.activate(value.id, 'shell');
      if (typeof value !== 'string') throw new Error('Invalid Tab identity');
      return tabs[operation](value);
    });
  }
  action('tabs:command', (tabs, event, value) =>
    tabs.command(value, event.sender),
  );
  action('tabs:workspace-ready', (tabs, event, value) =>
    tabs.workspaceReady(event.sender, value),
  );
  action('tabs:begin-workspace-change', (tabs, event) =>
    tabs.beginWorkspaceChange(event.sender),
  );
  action('tabs:end-workspace-change', (tabs, event) =>
    tabs.endWorkspaceChange(event.sender),
  );
  const listen = (
    name: string,
    run: (tabs: DesktopTabs, event: IpcMainEvent, args: unknown[]) => void,
  ) => {
    ipcMain.on(name, (event, ...args: unknown[]) => {
      try {
        run(requireOwner(event), event, args);
      } catch (error) {
        console.error(`[desktop-tabs] ${name}:`, error);
      }
    });
  };
  listen('tabs:ready', (tabs, event) => tabs.ready(event.sender));
  listen('tabs:report', (tabs, event, args) =>
    tabs.report(event.sender, args[0]),
  );
  listen('tabs:notify', (tabs, event, args) =>
    tabs.notify(event.sender, args[0]),
  );
  listen('tabs:finish-close', (tabs, event, args) =>
    tabs.finishDrain(event.sender, args[0], args[1]),
  );
  listen('tabs:preparing-close', (tabs, event, args) =>
    tabs.keepDrainAlive(event.sender, args[0]),
  );
}
