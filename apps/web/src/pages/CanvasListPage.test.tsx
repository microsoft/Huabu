// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CanvasListPage from './CanvasListPage';
import { ApiError } from '../api/_client';
import { exportCanvas, listCanvases } from '../api/canvas';
import {
  deleteSpaceTree,
  getSpaceDeletionPreview,
  setSpaceParent,
} from '../api/spaceHierarchy';
import { Button } from '../components/Common/Button';
import { toast } from '../components/Common/Toast';
import { DesktopHomeMenu } from '../components/Shell/DesktopHomeMenu';
import { APP_NAME } from '../config/app';

import type {
  DesktopTabCommand,
  DesktopTabResult,
  DesktopTabsSnapshot,
} from '@huabu/shared/desktop-tabs';
import type { ReactNode } from 'react';

const setCanvasCount = vi.fn();
const setSpaceTitle = vi.fn();
vi.mock('../i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('../api/spaceHierarchy', () => ({
  deleteSpaceTree: vi.fn(),
  getSpaceDeletionPreview: vi.fn(),
  setSpaceParent: vi.fn(),
}));
vi.mock('../store/canvasStore', () => ({
  drainPendingSaves: vi.fn(async () => undefined),
}));
const environment = vi.hoisted(() => ({
  electron: false,
  desktopHome: false,
  platform: 'darwin' as NodeJS.Platform,
  canChangeWorkspace: false,
  canCreateSpaces: true,
  pickerSupported: false,
  syncing: false,
  metadataStatus: 'ready' as 'idle' | 'loading' | 'ready' | 'error',
  titles: { 'space-1': 'Space One', parent: 'Parent' } as Record<
    string,
    string | null
  >,
  workspaceId: 'workspace-1',
  error: null as string | null,
  otherPath: '/tmp/other-workspace',
  activate: vi.fn(),
  select: vi.fn(),
  pickFolder: vi.fn(),
  onHomeMenu:
    vi.fn<(listener: (position: { x: number } | null) => void) => () => void>(),
  command: vi.fn(),
  refreshTitles: vi.fn(async () => undefined),
  translate: (key: string) => key,
  syncTitles: vi.fn(),
  getState: vi.fn<() => Promise<DesktopTabsSnapshot>>(),
  onState:
    vi.fn<(listener: (state: DesktopTabsSnapshot) => void) => () => void>(),
  onSpacesDeleted:
    vi.fn<
      (
        listener: (result: {
          workspaceId: string;
          deletedCanvasIds: string[];
        }) => void,
      ) => () => void
    >(),
}));

vi.mock('react-i18next', () => ({
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({
    t: environment.translate,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../api/canvas', () => ({
  deleteCanvasById: vi.fn(),
  exportCanvas: vi.fn(),
  listCanvases: vi.fn().mockResolvedValue({
    canvases: [
      {
        canvasId: 'space-1',
        title: 'Space One',
        nodeCount: 2,
        updatedAt: 0,
      },
    ],
  }),
}));

vi.mock('../components/Common/Toast', () => ({ toast: vi.fn() }));

vi.mock('../components/Space/SpaceOrganizationPopover', () => ({
  SpaceOrganizationPopover: ({
    canvasId,
    reference,
    onClose,
  }: {
    canvasId: string;
    reference: HTMLElement | null;
    onClose: () => void;
  }) => (
    <div
      role="dialog"
      data-moving-space={canvasId}
      data-move-anchor={reference?.getAttribute('aria-label')}
    >
      <Button onClick={onClose}>Cancel move</Button>
    </div>
  ),
}));

vi.mock('../components/Common/Modal', () => ({
  Modal: ({ isOpen, footer }: { isOpen: boolean; footer: ReactNode }) =>
    isOpen ? <div role="dialog">{footer}</div> : null,
}));

vi.mock('../components/Common/Loading', () => ({
  Loading: ({ message }: { message?: string }) => (
    <div>{message ?? 'loading'}</div>
  ),
}));

vi.mock('../components/Common/Tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../components/Panels/Header/Header', () => ({
  Header: ({ children }: { children: ReactNode }) => (
    <header>{children}</header>
  ),
}));

vi.mock('../components/Panels/Header/AppMenu', () => ({
  AppMenu: ({ spaceActions }: { spaceActions?: boolean }) => (
    <div data-testid="app-menu" data-space-actions={String(spaceActions)} />
  ),
}));

vi.mock('../hooks/useCanvasActions', () => ({
  useCanvasActions: () => ({
    create: vi.fn(),
    fileInputRef: { current: null },
    isCreating: false,
    isImporting: false,
    onFileChange: vi.fn(),
    openImportDialog: vi.fn(),
  }),
}));

vi.mock('../hooks/useElectron', () => {
  const bridge = {
    get platform() {
      return environment.platform;
    },
    tabs: {
      context: { role: 'home' },
      onHomeMenu: environment.onHomeMenu,
      command: (command: DesktopTabCommand) =>
        typeof command === 'object' && command.type === 'sync-space-titles'
          ? environment.syncTitles(command)
          : environment.command(command),
      onState: environment.onState,
      onSpacesDeleted: environment.onSpacesDeleted,
      getState: environment.getState,
    },
  };
  return {
    isElectron: () => environment.electron,
    getElectronBridge: () => (environment.desktopHome ? bridge : undefined),
    requireDesktopTabSuccess: (result: DesktopTabResult) => {
      if (!result.ok) throw new Error(result.error);
    },
  };
});

vi.mock('../store/previewWorkspace/persistence', () => ({
  deleteWorkspace: vi.fn(),
}));

vi.mock('../api/workspace', () => ({ pickFolder: environment.pickFolder }));

vi.mock('../store/workspaceStore', () => {
  const getState = () => ({
    capabilities: { canChangeWorkspace: environment.canChangeWorkspace },
    setCanvasCount,
    setSpaceTitle,
    refreshSpaceTitles: environment.refreshTitles,
    workspacePath: '/tmp/test-workspace',
    workspaceId: environment.workspaceId,
    isSyncing: environment.syncing,
    isReady: true,
    spaceTitlesStatus: environment.metadataStatus,
    spaceTitles: environment.titles,
    spaceSummaries: { 'space-1': {}, parent: {} },
    error: environment.error,
    recentWorkspaces: [
      {
        workspaceId: 'workspace-1',
        name: 'Test workspace',
        path: '/tmp/test-workspace',
        active: true,
      },
      {
        workspaceId: 'workspace-2',
        name: 'Other workspace',
        path: environment.otherPath,
        active: false,
      },
    ],
    activateRecentWorkspace: environment.activate,
    selectWorkspace: environment.select,
  });
  return {
    useCanCreateSpaces: () => environment.canCreateSpaces,
    useWorkspaceLabel: () => 'Test workspace',
    useFolderPickerSupported: () => environment.pickerSupported,
    useWorkspaceStore: Object.assign(
      (selector: (state: ReturnType<typeof getState>) => unknown) =>
        selector(getState()),
      { getState },
    ),
  };
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  environment.electron = false;
  environment.desktopHome = false;
  environment.platform = 'darwin';
  environment.canChangeWorkspace = false;
  environment.canCreateSpaces = true;
  environment.pickerSupported = false;
  environment.syncing = false;
  environment.metadataStatus = 'ready';
  environment.titles = { 'space-1': 'Space One', parent: 'Parent' };
  environment.workspaceId = 'workspace-1';
  environment.error = null;
  environment.otherPath = '/tmp/other-workspace';
  environment.activate.mockResolvedValue(undefined);
  environment.select.mockResolvedValue(undefined);
  environment.pickFolder.mockResolvedValue({ ok: false, reason: 'cancelled' });
  environment.onHomeMenu.mockReturnValue(vi.fn());
  environment.command.mockResolvedValue({ ok: true });
  environment.syncTitles.mockResolvedValue({ ok: true });
  vi.mocked(getSpaceDeletionPreview).mockResolvedValue({
    token: 'token',
    spaces: [{ canvasId: 'space-1', title: 'Space One', parentSpaceId: null }],
  });
  vi.mocked(deleteSpaceTree).mockResolvedValue({
    deletedCanvasIds: ['space-1'],
  });
  environment.onState.mockReturnValue(vi.fn());
  environment.onSpacesDeleted.mockReturnValue(vi.fn());
  environment.getState.mockResolvedValue({
    tabs: [],
    activeId: 'home',
    workspaceId: 'workspace-1',
    busy: false,
    canChangeWorkspace: true,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function renderPage() {
  const router = createMemoryRouter(
    [
      {
        path: '/spaces',
        element: (
          <>
            <CanvasListPage />
            {environment.desktopHome && <DesktopHomeMenu />}
          </>
        ),
      },
      { path: '/setup', element: <div data-testid="workspace-setup" /> },
      {
        path: '/canvas/:canvasId',
        element: <div data-testid="canvas-route" />,
      },
    ],
    { initialEntries: ['/spaces'] },
  );

  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });

  const link = container.querySelector<HTMLAnchorElement>(
    'a[href="/canvas/space-1"]',
  );
  if (!link) throw new Error('Space card link was not rendered');
  return { link, router };
}

async function openWorkspaceMenu() {
  await act(async () =>
    environment.onHomeMenu.mock.calls.at(-1)?.[0]({ x: 76 }),
  );
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) throw new Error('Workspace menu was not rendered');
  return menu;
}

async function openSpaceMenu() {
  const trigger = container.querySelector<HTMLButtonElement>(
    '[aria-label="canvasList.spaceActions"]',
  );
  if (!trigger) throw new Error('Missing Space actions');
  await act(async () => trigger.click());
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) throw new Error('Missing Space actions menu');
  return menu;
}

async function spaceAction(label: string) {
  const menu = await openSpaceMenu();
  const button = [...menu.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent === label,
  );
  if (!button) throw new Error(`Missing action: ${label}`);
  await act(async () => button.click());
  return button;
}

function mainMarkup() {
  const main = container.querySelector('main')?.cloneNode(true);
  if (!(main instanceof HTMLElement)) throw new Error('Missing Home content');
  for (const element of main.querySelectorAll('[id]'))
    element.removeAttribute('id');
  return main.innerHTML;
}

describe('CanvasListPage navigation', () => {
  it.each(['idle', 'loading', 'error', 'missing-title'] as const)(
    'disables both movement actions with %s metadata even when the Home card is named',
    async (status) => {
      localStorage.setItem('huabu.spaces.showAll', 'true');
      environment.metadataStatus =
        status === 'missing-title' ? 'ready' : status;
      if (status === 'missing-title') environment.titles = {};
      vi.mocked(listCanvases).mockResolvedValueOnce({
        canvases: [
          {
            canvasId: 'space-1',
            title: 'Space One',
            nodeCount: 2,
            updatedAt: 0,
            createdAt: 0,
            parentSpaceId: 'parent',
          },
        ],
      });
      await renderPage();
      const menu = await openSpaceMenu();
      for (const label of [
        'spaceHierarchy.move',
        'spaceHierarchy.moveToTopLevel',
      ]) {
        const action = [
          ...menu.querySelectorAll<HTMLButtonElement>('button'),
        ].find((button) => button.textContent === label);
        expect(action?.disabled).toBe(true);
        await act(async () => action?.click());
      }
      expect(environment.refreshTitles).toHaveBeenCalled();
      expect(setSpaceParent).not.toHaveBeenCalled();
      expect(container.querySelector('[data-moving-space]')).toBeNull();
    },
  );

  it('promotes a child directly from its Home menu without opening the picker', async () => {
    localStorage.setItem('huabu.spaces.showAll', 'true');
    vi.mocked(listCanvases).mockResolvedValueOnce({
      canvases: [
        {
          canvasId: 'space-1',
          title: 'Space One',
          nodeCount: 2,
          updatedAt: 0,
          createdAt: 0,
          parentSpaceId: 'parent',
        },
      ],
    });
    vi.mocked(setSpaceParent).mockResolvedValueOnce({
      canvasId: 'space-1',
      parentSpaceId: null,
      parentEntryNodeId: null,
    });
    const { router } = await renderPage();
    await spaceAction('spaceHierarchy.moveToTopLevel');
    expect(setSpaceParent).toHaveBeenCalledExactlyOnceWith('space-1', {
      parentSpaceId: null,
      expectedParentSpaceId: 'parent',
    });
    expect(container.querySelector('[data-moving-space]')).toBeNull();
    expect(router.state.location.pathname).toBe('/spaces');
    expect(environment.refreshTitles).toHaveBeenCalledWith([
      'space-1',
      'parent',
    ]);
  });

  it('offers New Space and Import Space only where the caller may create them', async () => {
    const labels = () =>
      [...container.querySelectorAll('main button')].map(
        (button) => button.textContent,
      );
    await renderPage();
    expect(labels()).toEqual(
      expect.arrayContaining(['actions.importCanvas', 'actions.newCanvas']),
    );

    await act(async () => root.unmount());
    root = createRoot(container);
    environment.canCreateSpaces = false;
    await renderPage();
    expect(labels()).not.toContain('actions.importCanvas');
    expect(labels()).not.toContain('actions.newCanvas');
  });

  it('does not offer promotion for a top-level Space', async () => {
    await renderPage();
    const menu = await openSpaceMenu();
    expect(menu.textContent).not.toContain('spaceHierarchy.moveToTopLevel');
  });
  it('moves the chosen Home Space without opening its canvas', async () => {
    const { router } = await renderPage();
    await spaceAction('spaceHierarchy.move');
    expect(
      container
        .querySelector('[data-moving-space]')
        ?.getAttribute('data-moving-space'),
    ).toBe('space-1');
    expect(
      container
        .querySelector('[data-moving-space]')
        ?.getAttribute('data-move-anchor'),
    ).toBe('canvasList.spaceActions');
    expect(router.state.location.pathname).toBe('/spaces');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-moving-space] button')
        ?.click();
    });
    expect(container.querySelector('[data-moving-space]')).toBeNull();
  });

  it('uses a compact search field and keyboard-accessible segmented scope control', async () => {
    await renderPage();
    const search = container.querySelector('input[type="search"]');
    expect(search?.getAttribute('placeholder')).toBe(
      'spaceHierarchy.searchPlaceholder',
    );
    expect(search?.getAttribute('aria-label')).toBe('spaceHierarchy.search');
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[role="tablist"]')?.contains(search)).toBe(
      false,
    );
    await act(async () => {
      tabs[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(localStorage.getItem('huabu.spaces.showAll')).toBe('true');
  });
  it.each(['browser', 'home', 'new-tab'])(
    'searches nested Space names without matching ancestor names or paths in %s',
    async (activeId) => {
      environment.desktopHome = activeId !== 'browser';
      environment.getState.mockResolvedValue({
        tabs: [],
        activeId,
        workspaceId: 'workspace-1',
        busy: false,
        canChangeWorkspace: true,
      });
      vi.mocked(listCanvases).mockResolvedValueOnce({
        canvases: [
          {
            canvasId: 'space-1',
            title: 'Parent',
            nodeCount: 0,
            createdAt: 0,
            updatedAt: 0,
          },
          {
            canvasId: 'child',
            title: 'Nested',
            parentSpaceId: 'space-1',
            nodeCount: 0,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      });
      await renderPage();
      const input = container.querySelector<HTMLInputElement>(
        'input[type="search"]',
      );
      if (!input) throw new Error('Search input missing');
      const search = async (value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )?.set?.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      await search('Parent');
      expect(
        container.querySelector('a[href="/canvas/space-1"]'),
      ).not.toBeNull();
      expect(container.querySelector('a[href="/canvas/child"]')).toBeNull();
      await search('  NESTED ');
      expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
      expect(container.querySelector('a[href="/canvas/child"]')).not.toBeNull();
      await search('Parent / Nested');
      expect(container.querySelector('a[href="/canvas/child"]')).toBeNull();
      await search('');
      expect(
        container.querySelector('a[href="/canvas/space-1"]'),
      ).not.toBeNull();
      expect(container.querySelector('a[href="/canvas/child"]')).toBeNull();
    },
  );
  it.each(['browser', 'home', 'new-tab'])(
    'defaults to roots, remembers All, and exposes the canonical path for nested Spaces in %s',
    async (activeId) => {
      environment.desktopHome = activeId !== 'browser';
      environment.getState.mockResolvedValue({
        tabs: [],
        activeId,
        workspaceId: 'workspace-1',
        busy: false,
        canChangeWorkspace: true,
      });
      vi.mocked(listCanvases).mockResolvedValueOnce({
        canvases: [
          {
            canvasId: 'space-1',
            title: 'Space One',
            nodeCount: 0,
            createdAt: 0,
            updatedAt: 0,
          },
          {
            canvasId: 'child',
            title: 'Nested',
            parentSpaceId: 'space-1',
            parentEntryNodeId: 'node-entry',
            nodeCount: 0,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      });
      await renderPage();
      expect(container.querySelector('a[href="/canvas/child"]')).toBeNull();
      const all = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'spaceHierarchy.all',
      );
      await act(async () => all?.click());
      expect(
        container.querySelector('a[href="/canvas/child"]')?.textContent,
      ).toContain('Space One /');
      expect(localStorage.getItem('huabu.spaces.showAll')).toBe('true');
    },
  );
  it.each([
    { platform: 'win32', desktopHome: true, shown: true },
    { platform: 'linux', desktopHome: true, shown: true },
    { platform: 'darwin', desktopHome: true, shown: false },
    { platform: 'win32', desktopHome: false, shown: false },
  ] as const)(
    'shows the application menu beside the heading on desktop Home off macOS ($platform, Home: $desktopHome)',
    async ({ platform, desktopHome, shown }) => {
      environment.platform = platform;
      environment.desktopHome = desktopHome;
      environment.getState.mockResolvedValue({
        tabs: [],
        activeId: 'home',
        workspaceId: null,
        busy: false,
        canChangeWorkspace: true,
      });
      await renderPage();
      const menu = container.querySelector('[data-testid="app-menu"]');
      expect(menu !== null).toBe(shown);
      // New Space and Import Space are already buttons on this page.
      if (shown) expect(menu?.getAttribute('data-space-actions')).toBe('false');
    },
  );
  it('synchronizes catalogue titles only after main confirms the matching Workspace', async () => {
    environment.desktopHome = true;
    environment.getState.mockResolvedValue({
      tabs: [],
      activeId: 'home',
      workspaceId: null,
      busy: false,
      canChangeWorkspace: true,
    });
    await renderPage();
    expect(environment.syncTitles).not.toHaveBeenCalled();
    await act(async () =>
      environment.onState.mock.calls.at(-1)?.[0]({
        tabs: [],
        activeId: 'space-1',
        workspaceId: 'workspace-1',
        busy: false,
        canChangeWorkspace: true,
      }),
    );
    expect(environment.syncTitles).toHaveBeenCalledExactlyOnceWith({
      type: 'sync-space-titles',
      workspaceId: 'workspace-1',
      titles: { 'space-1': 'Space One' },
    });
    await act(async () =>
      environment.onState.mock.calls.at(-1)?.[0]({
        tabs: [],
        activeId: 'space-1',
        workspaceId: 'another-workspace',
        busy: false,
        canChangeWorkspace: true,
      }),
    );
    expect(environment.syncTitles).toHaveBeenCalledTimes(1);
  });

  it('shares the full Home list and remembered scope with the new Tab, resetting search on activation', async () => {
    environment.desktopHome = true;
    const snapshot: DesktopTabsSnapshot = {
      tabs: [],
      activeId: 'new-tab',
      workspaceId: 'workspace-1',
      busy: false,
      canChangeWorkspace: true,
    };
    environment.getState.mockResolvedValue(snapshot);
    const { link, router } = await renderPage();
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="spaceHierarchy.search"]',
    );
    if (!search) throw new Error('Missing Space search input');
    const menu = await openSpaceMenu();
    expect(menu.textContent).toContain('canvasList.deleteCanvas');
    expect(menu.textContent).toContain('canvasList.exportCanvas');
    await act(async () => {
      menu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(container.textContent).toContain('actions.importCanvas');
    expect(container.textContent).toContain('actions.newCanvas');
    expect(container.textContent).toContain('canvasList.nodeCount');
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
    });
    const newTabContent = mainMarkup();
    expect(newTabContent).toBeTruthy();
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    if (!setValue) throw new Error('Missing native input setter');
    await act(async () => {
      setValue.call(search, 'missing');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(container.textContent).toContain('desktopTabs.noMatchingSpaces');
    await act(async () => {
      environment.onState.mock.calls.at(-1)?.[0]({
        ...snapshot,
        activeId: 'home',
      });
    });
    expect(mainMarkup()).toBe(newTabContent);
    expect(
      container
        .querySelectorAll('[role="tab"]')[1]
        .getAttribute('aria-selected'),
    ).toBe('true');
    await act(async () => {
      environment.onState.mock.calls.at(-1)?.[0](snapshot);
    });
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('');
    expect(mainMarkup()).toBe(newTabContent);
    const restoredLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/canvas/space-1"]',
    );
    expect(restoredLink?.href).toBe(link.href);
    await act(async () => restoredLink?.click());
    expect(router.state.location.pathname).toBe('/canvas/space-1');
    expect(setSpaceTitle).toHaveBeenCalledWith('space-1', 'Space One');
  });

  async function requestDeletion() {
    await spaceAction('canvasList.deleteCanvas');
  }

  async function confirmDeletion() {
    const confirm = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent === 'spaceHierarchy.deleteCount');
    if (!confirm) throw new Error('Missing delete confirmation');
    await act(async () => confirm.click());
  }

  function markSpaceOpen(loading = false) {
    environment.getState.mockResolvedValue({
      activeId: 'home',
      workspaceId: 'workspace-1',
      busy: false,
      canChangeWorkspace: true,
      tabs: [
        {
          id: 'space-tab',
          canvasId: 'space-1',
          title: 'Space One',
          loading,
          running: false,
          attention: null,
          unseen: 0,
          error: null,
        },
      ],
    });
  }

  it.each([false, true])(
    'allows confirming deletion of open and lazy desktop Tabs (loading=%s)',
    async (loading) => {
      environment.desktopHome = true;
      markSpaceOpen(loading);
      await renderPage();
      await requestDeletion();
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(deleteSpaceTree).not.toHaveBeenCalled();
      expect(environment.command).not.toHaveBeenCalled();
      await confirmDeletion();
      expect(deleteSpaceTree).toHaveBeenCalledExactlyOnceWith(
        'space-1',
        'token',
      );
    },
  );

  it('allows deletion after the desktop Tab is closed', async () => {
    environment.desktopHome = true;
    markSpaceOpen();
    await renderPage();
    await requestDeletion();
    environment.getState.mockResolvedValue({
      tabs: [],
      activeId: 'home',
      workspaceId: 'workspace-1',
      busy: false,
      canChangeWorkspace: true,
    });
    await requestDeletion();
    await confirmDeletion();
    expect(deleteSpaceTree).toHaveBeenCalledExactlyOnceWith('space-1', 'token');
    expect(environment.command.mock.calls).toEqual([
      [
        {
          type: 'begin-space-deletion',
          canvasId: 'space-1',
          canvasIds: ['space-1'],
        },
      ],
      [
        {
          type: 'end-space-deletion',
          deletedCanvasIds: ['space-1'],
        },
      ],
    ]);
  });

  it('delegates Tabs opened during confirmation to main-process preparation', async () => {
    environment.desktopHome = true;
    await renderPage();
    await requestDeletion();
    markSpaceOpen();
    await confirmDeletion();
    expect(deleteSpaceTree).toHaveBeenCalledExactlyOnceWith('space-1', 'token');
    expect(environment.command).toHaveBeenCalledWith({
      type: 'begin-space-deletion',
      canvasId: 'space-1',
      canvasIds: ['space-1'],
    });
  });

  it('includes open descendants in deletion preparation', async () => {
    environment.desktopHome = true;
    vi.mocked(getSpaceDeletionPreview).mockResolvedValueOnce({
      token: 'tree-token',
      spaces: [
        { canvasId: 'space-1', title: 'Parent', parentSpaceId: null },
        { canvasId: 'child', title: 'Child', parentSpaceId: 'space-1' },
      ],
    });
    environment.getState.mockResolvedValue({
      activeId: 'home',
      workspaceId: 'workspace-1',
      busy: false,
      canChangeWorkspace: true,
      tabs: [
        {
          id: 'child-tab',
          canvasId: 'child',
          title: 'Child',
          loading: true,
          running: false,
          attention: null,
          unseen: 0,
          error: null,
        },
      ],
    });
    await renderPage();
    await requestDeletion();
    await confirmDeletion();
    expect(deleteSpaceTree).toHaveBeenCalledExactlyOnceWith(
      'space-1',
      'tree-token',
    );
    expect(environment.command).toHaveBeenCalledWith({
      type: 'begin-space-deletion',
      canvasId: 'space-1',
      canvasIds: ['space-1', 'child'],
    });
  });

  it('does not delete if main cannot prepare Tabs', async () => {
    environment.desktopHome = true;
    await renderPage();
    environment.command.mockResolvedValueOnce({
      ok: false,
      error: 'Tab state unavailable',
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await requestDeletion();
      await confirmDeletion();
      expect(deleteSpaceTree).not.toHaveBeenCalled();
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(toast).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('releases the desktop deletion guard if the HTTP deletion fails', async () => {
    environment.desktopHome = true;
    await renderPage();
    await requestDeletion();
    vi.mocked(deleteSpaceTree).mockRejectedValueOnce(
      new Error('Delete failed'),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await confirmDeletion();
      expect(environment.command).toHaveBeenLastCalledWith({
        type: 'end-space-deletion',
        deletedCanvasIds: [],
      });
      expect(
        container.querySelector('a[href="/canvas/space-1"]'),
      ).not.toBeNull();
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(toast).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('does not send the deletion request or release another operation when main rejects preparation', async () => {
    environment.desktopHome = true;
    await renderPage();
    await requestDeletion();
    environment.command.mockResolvedValueOnce({
      ok: false,
      error: 'Another Tab operation is in progress',
    });

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await confirmDeletion();
      expect(deleteSpaceTree).not.toHaveBeenCalled();
      expect(environment.command).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(toast).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('keeps partial deletion feedback in the dialog without a competing list-refresh toast', async () => {
    environment.desktopHome = true;
    await renderPage();
    await requestDeletion();
    const listCalls = vi.mocked(listCanvases).mock.calls.length;
    vi.mocked(deleteSpaceTree).mockRejectedValueOnce(
      new ApiError(
        500,
        {
          code: 'SPACE_TREE_DELETE_FAILED',
          message: 'Cleanup incomplete',
          details: {
            deletedCanvasIds: ['space-1'],
            remainingCanvasIds: [],
            cause: 'Cleanup failed',
          },
        },
        'Cleanup incomplete',
      ),
    );
    await confirmDeletion();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(listCanvases).toHaveBeenCalledTimes(listCalls);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'owns refresh feedback through desktop busy transitions (deletion succeeds=%s)',
    async (succeeds) => {
      environment.desktopHome = true;
      await renderPage();
      await requestDeletion();
      const update = environment.onState.mock.calls.at(-1)?.[0];
      if (!update) throw new Error('Missing Home state listener');
      environment.command.mockImplementation(
        async (command: DesktopTabCommand) => {
          if (
            typeof command === 'object' &&
            (command.type === 'begin-space-deletion' ||
              command.type === 'end-space-deletion')
          ) {
            update({
              activeId: 'home',
              workspaceId: 'workspace-1',
              busy: command.type === 'begin-space-deletion',
              canChangeWorkspace: true,
              tabs: [],
            });
          }
          return { ok: true };
        },
      );
      vi.mocked(listCanvases).mockRejectedValueOnce(new Error('List offline'));
      if (succeeds)
        vi.mocked(listCanvases).mockRejectedValueOnce(
          new Error('List offline'),
        );
      if (!succeeds)
        vi.mocked(deleteSpaceTree).mockRejectedValueOnce(
          new Error('Delete offline'),
        );
      await confirmDeletion();
      expect(listCanvases).toHaveBeenCalled();
      if (succeeds) {
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(toast).toHaveBeenCalledExactlyOnceWith(
          'spaceHierarchy.deletionErrors.deletedRefresh',
          { tone: 'danger' },
        );
        expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
      } else {
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
        expect(toast).not.toHaveBeenCalled();
        expect(
          container.querySelector('a[href="/canvas/space-1"]'),
        ).not.toBeNull();
      }
    },
  );

  it('closes successful deletion and shows one notification when metadata refresh fails', async () => {
    await renderPage();
    await requestDeletion();
    environment.refreshTitles.mockRejectedValueOnce(
      new Error('Metadata offline'),
    );
    await confirmDeletion();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      'spaceHierarchy.deletionErrors.deletedRefresh',
      { tone: 'danger' },
    );
  });

  it('prunes confirmed child deletions from another renderer before a failed Home refresh', async () => {
    environment.desktopHome = true;
    await renderPage();
    let resolveOld!: (value: Awaited<ReturnType<typeof listCanvases>>) => void;
    vi.mocked(listCanvases).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    act(() => window.dispatchEvent(new Event('canvas-list-changed')));
    const deleted = environment.onSpacesDeleted.mock.calls.at(-1)?.[0];
    const update = environment.onState.mock.calls.at(-1)?.[0];
    if (!deleted || !update) throw new Error('Missing Home subscriptions');
    await act(async () =>
      update({
        activeId: 'parent',
        workspaceId: 'workspace-1',
        busy: true,
        canChangeWorkspace: true,
        tabs: [],
      }),
    );
    await act(async () =>
      deleted({ workspaceId: 'other', deletedCanvasIds: ['space-1'] }),
    );
    expect(container.querySelector('a[href="/canvas/space-1"]')).not.toBeNull();
    await act(async () =>
      deleted({ workspaceId: 'workspace-1', deletedCanvasIds: ['space-1'] }),
    );
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(setCanvasCount).toHaveBeenLastCalledWith(0);
    await act(async () =>
      resolveOld({
        canvases: [
          {
            canvasId: 'space-1',
            title: 'Stale',
            nodeCount: 0,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      }),
    );
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    vi.mocked(listCanvases).mockRejectedValueOnce(new Error('List offline'));
    await act(async () =>
      update({
        activeId: 'home',
        workspaceId: 'workspace-1',
        busy: false,
        canChangeWorkspace: true,
        tabs: [],
      }),
    );
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(setCanvasCount).toHaveBeenLastCalledWith(0);
    expect(toast).toHaveBeenCalledExactlyOnceWith('List offline', {
      tone: 'danger',
    });
  });

  it('does not resurrect a deleted Space from an older background refresh', async () => {
    await renderPage();
    let resolveOld!: (value: Awaited<ReturnType<typeof listCanvases>>) => void;
    let resolveFresh!: (
      value: Awaited<ReturnType<typeof listCanvases>>,
    ) => void;
    vi.mocked(listCanvases)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFresh = resolve;
        }),
      );
    act(() => window.dispatchEvent(new Event('canvas-list-changed')));
    await requestDeletion();
    const confirm = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent === 'spaceHierarchy.deleteCount');
    if (!confirm) throw new Error('Missing delete confirmation');
    await act(async () => confirm.click());
    expect(deleteSpaceTree).toHaveBeenCalledWith('space-1', 'token');
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    await act(async () =>
      resolveOld({
        canvases: [
          {
            canvasId: 'space-1',
            title: 'Deleted',
            nodeCount: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(setCanvasCount).toHaveBeenLastCalledWith(0);
    expect(listCanvases).toHaveBeenCalledTimes(3);
    await act(async () => resolveFresh({ canvases: [] }));
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
    expect(setCanvasCount).toHaveBeenLastCalledWith(0);
  });

  it('refreshes the retained list after creation/import without leaving Home', async () => {
    environment.desktopHome = true;
    await renderPage();
    vi.mocked(listCanvases).mockResolvedValueOnce({
      canvases: [
        {
          canvasId: 'new-space',
          title: 'New or imported Space',
          nodeCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    await act(async () =>
      window.dispatchEvent(new Event('canvas-list-changed')),
    );
    expect(
      container.querySelector('a[href="/canvas/new-space"]')?.textContent,
    ).toContain('New or imported Space');
  });

  it('refreshes on returning from a Space without refetching for every status report', async () => {
    environment.desktopHome = true;
    await renderPage();
    const update = environment.onState.mock.calls.at(-1)?.[0];
    if (!update) throw new Error('Home state listener was not registered');
    const snapshot = (activeId: string): DesktopTabsSnapshot => ({
      activeId,
      workspaceId: 'workspace-1',
      busy: false,
      canChangeWorkspace: true,
      tabs: [],
    });
    await act(async () => update(snapshot('space-1')));
    vi.mocked(listCanvases).mockResolvedValueOnce({
      canvases: [
        {
          canvasId: 'space-1',
          title: 'Renamed in another renderer',
          nodeCount: 3,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    });
    await act(async () => update(snapshot('home')));
    expect(
      container.querySelector('a[href="/canvas/space-1"]')?.textContent,
    ).toContain('Renamed in another renderer');
    expect(listCanvases).toHaveBeenCalledTimes(2);
    await act(async () => update(snapshot('home')));
    expect(listCanvases).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite a newer list with an older response', async () => {
    await renderPage();
    let resolveOld!: (value: Awaited<ReturnType<typeof listCanvases>>) => void;
    vi.mocked(listCanvases).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    act(() => window.dispatchEvent(new Event('canvas-list-changed')));
    vi.mocked(listCanvases).mockResolvedValueOnce({
      canvases: [
        {
          canvasId: 'newer',
          title: 'Newer',
          nodeCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    await act(async () =>
      window.dispatchEvent(new Event('canvas-list-changed')),
    );
    await act(async () => resolveOld({ canvases: [] }));
    expect(container.querySelector('a[href="/canvas/newer"]')).not.toBeNull();
  });

  it('ignores a response from a Workspace that is no longer active', async () => {
    await renderPage();
    let resolveOld!: (value: Awaited<ReturnType<typeof listCanvases>>) => void;
    vi.mocked(listCanvases).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    act(() => window.dispatchEvent(new Event('canvas-list-changed')));
    environment.workspaceId = 'workspace-2';
    await act(async () =>
      resolveOld({
        canvases: [
          {
            canvasId: 'old-workspace-space',
            title: 'Stale',
            nodeCount: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    expect(
      container.querySelector('a[href="/canvas/old-workspace-space"]'),
    ).toBeNull();
    expect(setCanvasCount).toHaveBeenCalledTimes(1);
  });

  it('keeps the browser header and list heading unchanged', async () => {
    await renderPage();
    expect(container.querySelector('header h1')?.textContent).toBe(APP_NAME);
    expect(container.querySelector('main h2')?.textContent).toBe(
      'canvasList.title',
    );
    expect(container.querySelector('main h1')).toBeNull();
  });

  it('keeps Workspace and Settings controls out of the Spaces content heading', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    const { router } = await renderPage();
    expect(container.querySelector('header')).toBeNull();
    expect(container.querySelector('main h1')?.textContent).toBe(
      'canvasList.title',
    );
    expect(
      container.querySelector('button[aria-label="workspace.switcher"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Test workspace');
    expect(container.querySelector('main h2')).toBeNull();
    const settings = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="settings.open"]',
    );
    expect(settings).toHaveLength(0);
    const menu = await openWorkspaceMenu();
    expect(menu.querySelector('[aria-current="true"]')?.textContent).toContain(
      'Test workspace',
    );
    expect(router.state.location.pathname).toBe('/spaces');
  });

  it('does not offer Workspace switching when the desktop connection forbids it', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    await renderPage();
    expect(container.querySelector('main h1')?.textContent).toBe(
      'canvasList.title',
    );
    const menu = await openWorkspaceMenu();
    expect(menu.textContent).toContain('Test workspace');
    expect(menu.querySelector('button:not(:disabled)')).toBeNull();
    expect(
      container.querySelector('[aria-label="workspace.switcher"]'),
    ).toBeNull();
    expect(container.querySelector('a[href="/setup"]')).toBeNull();
  });

  it('activates a recent Workspace directly without navigating to setup', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    const { router } = await renderPage();
    const menu = await openWorkspaceMenu();
    const items = menu.querySelectorAll<HTMLElement>('[role="menuitem"]');
    await act(async () => items[1].click());
    expect(environment.activate).toHaveBeenCalledExactlyOnceWith('workspace-2');
    expect(router.state.location.pathname).toBe('/spaces');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(environment.command).toHaveBeenCalledWith('close-home-menu');
  });

  it('does not save or reactivate the already-selected Workspace', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    await renderPage();
    const menu = await openWorkspaceMenu();
    const current = menu.querySelector<HTMLElement>('[aria-current="true"]');
    if (!current) throw new Error('Current Workspace was not marked');
    await act(async () => current.click());
    expect(environment.activate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('supports arrow navigation and Escape with focus restoration', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    await renderPage();
    const menu = await openWorkspaceMenu();
    const items = menu.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(document.activeElement).toBe(items[0]);
    await act(async () =>
      items[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(items[1]);
    await act(async () =>
      items[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(environment.command).toHaveBeenCalledWith('close-home-menu');
  });

  it('keeps long paths truncated inside the menu rather than adding a trigger tooltip', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    environment.otherPath = `/tmp/${'long-folder/'.repeat(100)}workspace`;
    await renderPage();
    expect(container.querySelector('[title]')).toBeNull();
    const menu = await openWorkspaceMenu();
    const path = Array.from(menu.querySelectorAll('span')).find(
      (span) => span.textContent === environment.otherPath,
    );
    expect(path?.classList.contains('truncate')).toBe(true);
  });

  it.each([true, false])(
    'always opens the Home switch page with native picker support=%s',
    async (pickerSupported) => {
      environment.electron = true;
      environment.desktopHome = true;
      environment.canChangeWorkspace = true;
      environment.pickerSupported = pickerSupported;
      const { router } = await renderPage();
      const menu = await openWorkspaceMenu();
      const link = menu.querySelector<HTMLAnchorElement>('a[href="/setup"]');
      if (!link) throw new Error('Workspace setup link was not rendered');
      await act(async () => link.click());
      expect(router.state.location.pathname).toBe('/setup');
      expect(environment.pickFolder).not.toHaveBeenCalled();
      expect(environment.select).not.toHaveBeenCalled();
      expect(environment.activate).not.toHaveBeenCalled();
      expect(document.querySelector('[role="menu"]')).toBeNull();
    },
  );

  it('surfaces the localized activation failure without leaving the Spaces page', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.canChangeWorkspace = true;
    environment.error = 'Localized activation error';
    const error = new Error('Server detail');
    environment.activate.mockRejectedValue(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { router } = await renderPage();
      const menu = await openWorkspaceMenu();
      await act(async () =>
        menu.querySelectorAll<HTMLElement>('[role="menuitem"]')[1].click(),
      );
      expect(log).toHaveBeenCalledWith(
        '[workspace-switcher] Could not open Workspace:',
        error,
      );
      expect(toast).toHaveBeenCalledWith('Localized activation error', {
        tone: 'danger',
      });
      expect(router.state.location.pathname).toBe('/spaces');
      expect(document.querySelector('[role="menu"]')).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it('uses Workspace loading rather than a saving message during activation', async () => {
    environment.electron = true;
    environment.desktopHome = true;
    environment.syncing = true;
    const router = createMemoryRouter(
      [{ path: '/spaces', element: <CanvasListPage /> }],
      { initialEntries: ['/spaces'] },
    );
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(container.textContent).toBe('status.loadingProgress');
    expect(container.querySelector('a[href="/canvas/space-1"]')).toBeNull();
  });

  it('keeps standalone Electron chrome ownership unchanged', async () => {
    environment.electron = true;
    await renderPage();
    expect(container.querySelector('header')).toBeNull();
    expect(container.querySelector('main h2')?.textContent).toBe(
      'canvasList.title',
    );
    expect(
      container.querySelector('button[aria-label="settings.open"]'),
    ).toBeNull();
  });

  it('shows the export refusal without leaving the Spaces list or reporting success', async () => {
    vi.mocked(exportCanvas).mockRejectedValueOnce(
      new ApiError(
        400,
        {
          code: 'STORAGE_CAPABILITY_UNAVAILABLE',
          message: 'Technical storage detail',
        },
        'Export failed',
      ),
    );
    const { router } = await renderPage();
    const button = await spaceAction('canvasList.exportCanvas');
    expect(router.state.location.pathname).toBe('/spaces');
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      'canvasList.exportUnavailable',
      { tone: 'danger' },
    );
    expect(button.disabled).toBe(false);
  });

  it('renders each Space card as a link and uses in-tab routing for a plain click', async () => {
    const { link, router } = await renderPage();

    expect(link.textContent).toContain('Space One');
    const event = new MouseEvent('click', {
      bubbles: true,
      button: 0,
      cancelable: true,
    });
    await act(async () => {
      link.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(router.state.location.pathname).toBe('/canvas/space-1');
    expect(setSpaceTitle).toHaveBeenCalledExactlyOnceWith(
      'space-1',
      'Space One',
    );
  });

  it.each([
    ['Ctrl-click', { ctrlKey: true, button: 0 }],
    ['Cmd-click', { metaKey: true, button: 0 }],
    ['middle-click', { button: 1 }],
  ])('leaves %s to native browser link handling', async (_name, init) => {
    const { link, router } = await renderPage();
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ...init,
    });

    await act(async () => {
      link.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(router.state.location.pathname).toBe('/spaces');
  });
});
