// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DevicePdfLoadError } from '@/api/device-files';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { FilesPanel } from './FilesPanel';

import type * as DeviceFilesApi from '@/api/device-files';
import type * as WorkspaceApi from '@/api/workspace';
import type { AddNodeInput } from '@/handler/canvasCommand/uiIntent';
import type * as PreviewActions from '@/store/previewWorkspace/actions';
import type * as NodeDownloadModule from '@/utils/io/nodeDownload';
import type { FileListResult } from '@huabu/shared';
import type * as ReactI18next from 'react-i18next';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  loadBytes: vi.fn(),
  triggerDownload: vi.fn(),
  preview: vi.fn(),
  add: vi.fn(),
  copy: vi.fn(),
  open: vi.fn(),
  pickFolder: vi.fn(),
  t: (key: string, options?: Record<string, unknown>) =>
    options?.limitMiB !== undefined ? `${key}:${options.limitMiB}` : key,
}));
vi.mock('@/api/workspace', async (original) => ({
  ...(await original<typeof WorkspaceApi>()),
  pickFolder: mocks.pickFolder,
}));
vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: () => () => {},
}));
vi.mock('@/api/device-files', async (original) => ({
  ...(await original<typeof DeviceFilesApi>()),
  listDeviceFiles: mocks.list,
  loadDeviceFileBytes: mocks.loadBytes,
}));
vi.mock('@/utils/io/nodeDownload', async (original) => ({
  ...(await original<typeof NodeDownloadModule>()),
  triggerBlobDownload: mocks.triggerDownload,
}));
vi.mock('@/store/previewWorkspace/actions', async (original) => ({
  ...(await original<typeof PreviewActions>()),
  openFileReference: mocks.open,
  openPreviewFile: mocks.preview,
}));
vi.mock('@/components/Common/Loading', () => ({ Loading: () => null }));
vi.mock('@/utils/io/clipboard', () => ({ copyToClipboard: mocks.copy }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock('react-virtuoso', () => ({
  // Every row is mounted here, so scrolling one into view is immediate.
  Virtuoso: <T,>({
    data,
    itemContent,
    ref,
  }: {
    data: T[];
    itemContent: (index: number, row: T) => ReactNode;
    ref?: Ref<{ scrollIntoView: (target: { done?: () => void }) => void }>;
  }) => {
    useImperativeHandle(ref, () => ({
      scrollIntoView: ({ done }) => done?.(),
    }));
    return (
      <div>
        {data.map((row, index) => (
          <div key={index}>{itemContent(index, row)}</div>
        ))}
      </div>
    );
  },
}));
let host: HTMLDivElement;
let root: Root;
const page = (
  entries: FileListResult['entries'],
  nextCursor?: string,
): FileListResult => ({
  path: '/root',
  parentPath: '/',
  entries,
  ...(nextCursor ? { nextCursor } : {}),
});
const file = {
  name: 'file.txt',
  path: '/root/file.txt',
  kind: 'file' as const,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.copy.mockResolvedValue(undefined);
  usePanelStore.setState(usePanelStore.getInitialState());
  usePreviewWorkspaceStore.setState(usePreviewWorkspaceStore.getInitialState());
  useWorkspaceStore.setState({
    workspaceId: 'work',
    capabilities: { nativePicker: true, canChangeWorkspace: true },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.add.mockImplementation((input: AddNodeInput) => {
    useCanvasStore.setState((state) => ({
      nodes: [
        ...state.nodes,
        {
          id: input.id ?? 'new-file',
          type: input.nodeType,
          position: { x: 0, y: 0 },
          data: input.data ?? {},
        },
      ],
    }));
  });
  useCanvasStore.setState({
    canvasId: 'canvas-files',
    addNode: mocks.add,
    nodes: [],
    isLoading: false,
    canvasAccess: { canvasId: 'canvas-files', write: true, manage: true },
  });
  usePanelStore.getState().openFiles({
    canvasId: 'canvas-files',
    agentletId: 'device',
    path: '/root',
  });
  useAcpProfilesStore.setState({
    error: null,
    refresh: vi.fn().mockResolvedValue(undefined),
    folderPickerAgentletId: null,
    connectedDevices: [
      {
        agentletId: 'device',
        displayName: 'Remote',
        connectedAt: '',
        version: '1',
        profileCount: 0,
      },
    ],
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useSpaceDocumentStore.getState().resetAll();
  host.remove();
  vi.unstubAllGlobals();
});
const click = async (label: string) => {
  const found = [...host.querySelectorAll('button')].find(
    (button) =>
      button.textContent === label ||
      button.title === label ||
      button.getAttribute('aria-label') === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  await act(async () => found.click());
};

it('loads directories lazily, deduplicates mutation-overlapping pages and creates metadata-only cards', async () => {
  mocks.list
    .mockResolvedValueOnce(
      page(
        [{ name: 'folder', path: '/root/folder', kind: 'directory' }, file],
        'page2',
      ),
    )
    .mockResolvedValueOnce(page([file]))
    .mockResolvedValueOnce(page([]));
  await act(async () => root.render(<FilesPanel />));
  expect(mocks.list).toHaveBeenCalledOnce();
  await click('files.more');
  expect(host.textContent?.match(/file.txt/g)).toHaveLength(1);
  await click('folder');
  expect(mocks.list.mock.calls.at(-1)?.[1]).toEqual({
    path: '/root/folder',
    showHidden: false,
  });
  // A file opens in Preview on click; nothing lands on the canvas for it.
  await click('file.txt');
  expect(mocks.preview).toHaveBeenCalledWith(
    {
      agentletId: 'device',
      path: '/root/file.txt',
      deviceName: 'Remote',
    },
    { canvasId: 'canvas-files' },
  );
  expect(mocks.add).not.toHaveBeenCalled();
  await openMenu('file.txt');
  const addItem = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.addToSpace');
  if (!addItem) throw new Error('Missing add to canvas');
  await act(async () => addItem.click());
  expect(mocks.add).toHaveBeenCalledWith(
    expect.objectContaining({
      nodeType: 'fileReference',
      data: {
        label: 'file.txt',
        origin: { type: 'user-created' },
        fileReference: {
          agentletId: 'device',
          path: '/root/file.txt',
          deviceName: 'Remote',
        },
      },
    }),
  );
  usePanelStore.getState().requestFocusCanvasSearch();
  expect(usePanelStore.getState().leftMode).toBe('layers');
});

it('discards late directory replies after the browsing target changes', async () => {
  let resolve!: (value: FileListResult) => void;
  mocks.list
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValueOnce({ path: '/new', parentPath: '/', entries: [] });
  await act(async () => root.render(<FilesPanel />));
  const signal = mocks.list.mock.calls[0]?.[2] as AbortSignal;
  await act(async () =>
    usePanelStore.getState().openFiles({
      canvasId: 'canvas-files',
      agentletId: 'device',
      path: '/new',
    }),
  );
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(page([file])));
  expect(host.textContent).not.toContain('file.txt');
});

async function openLocationMenu() {
  const trigger = [...host.querySelectorAll('button')].find((button) =>
    button.getAttribute('aria-label')?.startsWith('files.location'),
  );
  if (!trigger) throw new Error('Missing location menu');
  await act(async () => trigger.click());
}

it('groups folders first at every level without losing entries across pagination or changing cached order', async () => {
  const entry = (
    name: string,
    kind: FileListResult['entries'][number]['kind'],
    parent = '/root',
  ) => ({ name, path: `${parent}/${name}`, kind });
  const initial = [
    entry('.hidden', 'file'),
    entry('a.txt', 'file'),
    entry('b-link', 'symlink'),
    entry('c-special', 'other'),
    entry('m-folder', 'directory'),
    entry('n.txt', 'file'),
  ];
  const children = [
    entry('a.txt', 'file', '/root/m-folder'),
    entry('nested', 'directory', '/root/m-folder'),
    entry('z.txt', 'file', '/root/m-folder'),
  ];
  const continuation = [
    entry('n.txt', 'file'),
    entry('y-folder', 'directory'),
    entry('z.txt', 'file'),
  ];
  mocks.list
    .mockResolvedValueOnce(page(initial, 'root-next'))
    .mockResolvedValueOnce({
      path: '/root/m-folder',
      parentPath: '/root',
      entries: children,
    })
    .mockResolvedValueOnce(page(continuation));
  const visiblePaths = () =>
    [...host.querySelectorAll('span[title]')].map((span) =>
      span.getAttribute('title'),
    );
  await act(async () => root.render(<FilesPanel />));
  expect(visiblePaths()).toEqual([
    '/root/m-folder',
    '/root/.hidden',
    '/root/a.txt',
    '/root/b-link',
    '/root/c-special',
    '/root/n.txt',
  ]);
  expect(mocks.list).toHaveBeenCalledOnce();
  await click('m-folder');
  expect(visiblePaths()).toEqual([
    '/root/m-folder',
    '/root/m-folder/nested',
    '/root/m-folder/a.txt',
    '/root/m-folder/z.txt',
    '/root/.hidden',
    '/root/a.txt',
    '/root/b-link',
    '/root/c-special',
    '/root/n.txt',
  ]);
  expect(host.querySelector('[data-file-index="9"]')?.textContent).toBe(
    'files.more',
  );
  await click('files.more');
  expect(mocks.list.mock.calls.at(-1)?.[1]).toEqual({
    path: '/root',
    showHidden: false,
    cursor: 'root-next',
  });
  expect(visiblePaths()).toEqual([
    '/root/m-folder',
    '/root/m-folder/nested',
    '/root/m-folder/a.txt',
    '/root/m-folder/z.txt',
    '/root/y-folder',
    '/root/.hidden',
    '/root/a.txt',
    '/root/b-link',
    '/root/c-special',
    '/root/n.txt',
    '/root/z.txt',
  ]);
  expect(host.textContent).not.toContain('files.more');
  expect(initial.map(({ name }) => name)).toEqual([
    '.hidden',
    'a.txt',
    'b-link',
    'c-special',
    'm-folder',
    'n.txt',
  ]);
  expect(children.map(({ name }) => name)).toEqual([
    'a.txt',
    'nested',
    'z.txt',
  ]);
  expect(continuation.map(({ name }) => name)).toEqual([
    'n.txt',
    'y-folder',
    'z.txt',
  ]);
  expect(mocks.list).toHaveBeenCalledTimes(3);
});

function rowFor(name: string) {
  const row = [...host.querySelectorAll<HTMLElement>('[role="group"]')].find(
    (element) => element.getAttribute('aria-label') === name,
  );
  if (!row) throw new Error(`Missing row ${name}`);
  return row;
}

async function openMenu(name: string) {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: 80,
    clientY: 120,
  });
  const row = rowFor(name);
  const target = row.querySelector('span[title], button') ?? row;
  await act(async () => target.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
}

async function selectCopy(label: string, value: string) {
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === label);
  if (!item) throw new Error(`Missing menu item ${label}`);
  await act(async () => item.click());
  expect(mocks.copy).toHaveBeenLastCalledWith(value);
  expect(document.querySelector('[role="menu"]')).toBeNull();
}

it('replaces native row menus with three metadata copy actions but retains native input menus', async () => {
  const folder = {
    name: 'folder',
    path: '/root/folder',
    kind: 'directory' as const,
  };
  mocks.list.mockResolvedValueOnce(page([folder, file]));
  await act(async () => root.render(<FilesPanel />));
  for (const entry of [folder, file]) {
    await openMenu(entry.name);
    const menuItem = document.querySelector('[role="menuitem"]');
    if (!menuItem) throw new Error('Missing copy action');
    const menuContext = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    await act(async () => menuItem.dispatchEvent(menuContext));
    expect(menuContext.defaultPrevented).toBe(true);
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].map(
        (item) => item.textContent,
      ),
    ).toEqual([
      'files.copyName',
      'files.copyRelativePath',
      'files.copyFullPath',
      ...(entry.kind === 'file'
        ? ['files.download', 'files.openPreview', 'files.addToSpace']
        : ['files.openHere']),
    ]);
    await selectCopy('files.copyName', entry.name);
    await openMenu(entry.name);
    await selectCopy('files.copyRelativePath', entry.name);
    await openMenu(entry.name);
    await selectCopy('files.copyFullPath', entry.path);
  }
  // The path field only exists while a path is being typed.
  await openLocationMenu();
  const enterPath = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.enterPath');
  if (!enterPath) throw new Error('Missing enter path action');
  await act(async () => enterPath.click());
  const input = host.querySelector('input[aria-label="files.path"]');
  if (!input) throw new Error('Missing path input');
  const nativeMenu = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
  });
  await act(async () => input.dispatchEvent(nativeMenu));
  expect(nativeMenu.defaultPrevented).toBe(false);
  expect(mocks.list).toHaveBeenCalledOnce();
  expect(mocks.add).not.toHaveBeenCalled();
});

it.each([
  {
    source: '/alias',
    canonicalRoot: '/actual-root',
    folderPath: '/actual-root/link dir',
    canonicalChild: '/outside',
    filePath: '/outside/报告 $x.txt',
    relative: 'link dir/报告 $x.txt',
  },
  {
    source: '/root',
    canonicalRoot: '/root',
    folderPath: '/root/link dir',
    canonicalChild: '/root/link dir',
    filePath: '/root/link dir/back\\slash.txt',
    relative: 'link dir/back\\slash.txt',
  },
  {
    source: 'C:/root',
    canonicalRoot: 'C:\\root',
    folderPath: 'C:\\root\\link dir',
    canonicalChild: 'D:\\outside',
    filePath: 'D:\\outside\\报告 $x.txt',
    relative: 'link dir\\报告 $x.txt',
  },
  {
    source: '\\\\host\\share',
    canonicalRoot: '\\\\host\\share\\',
    folderPath: '\\\\host\\share\\link dir',
    canonicalChild: '\\\\other\\share',
    filePath: '\\\\other\\share\\报告 $x.txt',
    relative: 'link dir\\报告 $x.txt',
  },
])(
  'copies nested displayed paths using the device separator at $source',
  async (scenario) => {
    const name = scenario.filePath.endsWith('back\\slash.txt')
      ? 'back\\slash.txt'
      : '报告 $x.txt';
    usePanelStore.getState().openFiles({
      canvasId: 'canvas-files',
      agentletId: 'device',
      path: scenario.source,
    });
    mocks.list
      .mockResolvedValueOnce({
        path: scenario.canonicalRoot,
        parentPath: scenario.canonicalRoot,
        entries: [
          { name: 'link dir', path: scenario.folderPath, kind: 'directory' },
        ],
      })
      .mockResolvedValueOnce({
        path: scenario.canonicalChild,
        parentPath: scenario.canonicalChild,
        entries: [{ name, path: scenario.filePath, kind: 'file' }],
      });
    await act(async () => root.render(<FilesPanel />));
    await click('link dir');
    expect(
      rowFor('link dir').querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await openMenu(name);
    await selectCopy('files.copyRelativePath', scenario.relative);
    await openMenu(name);
    await selectCopy('files.copyFullPath', scenario.filePath);
    await openMenu(name);
    await selectCopy('files.copyName', name);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  },
);

it('supports keyboard opening, Escape and outside dismissal, and reports clipboard failures', async () => {
  mocks.list.mockResolvedValueOnce(page([file]));
  await act(async () => root.render(<FilesPanel />));
  const trigger = rowFor(file.name).querySelector<HTMLElement>(
    '[aria-haspopup="menu"]',
  );
  if (!trigger) throw new Error('Missing actions trigger');
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'F10',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  await act(async () => {
    const first = document.querySelector<HTMLElement>('[role="menuitem"]');
    first?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(document.activeElement?.textContent).toBe('files.copyRelativePath');
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
      }),
    ),
  );
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await act(
    async () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  expect(document.activeElement).toBe(trigger);
  await openMenu(file.name);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () =>
    document.body.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true }),
    ),
  );
  expect(document.querySelector('[role="menu"]')).toBeNull();
  mocks.copy.mockRejectedValueOnce(new Error('Clipboard denied'));
  await act(async () =>
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ContextMenu',
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await selectCopy('files.copyFullPath', file.path);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'files.copyFailed',
  );
  await openMenu(file.name);
  await selectCopy('files.copyFullPath', file.path);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => trigger.click());
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  await selectCopy('files.copyName', file.name);
});

it('preserves file dragging and retires the menu when the browsing root changes', async () => {
  mocks.list
    .mockResolvedValueOnce(page([file]))
    .mockResolvedValueOnce(page([]));
  await act(async () => root.render(<FilesPanel />));
  const draggable = rowFor(file.name).querySelector('[draggable="true"]');
  if (!draggable) throw new Error('Missing draggable file');
  const dataTransfer = { effectAllowed: '', setData: vi.fn() };
  const event = new Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  await act(async () => draggable.dispatchEvent(event));
  expect(dataTransfer.effectAllowed).toBe('copy');
  const payload = dataTransfer.setData.mock.calls.find(
    ([mime]) => mime === 'application/x-huabu-dnd',
  )?.[1];
  expect(JSON.parse(payload)).toMatchObject({
    kind: 'fileReference',
    data: {
      label: file.name,
      fileReference: {
        agentletId: 'device',
        path: file.path,
        deviceName: 'Remote',
      },
    },
  });
  await openMenu(file.name);
  await act(async () =>
    usePanelStore.getState().openFiles({
      canvasId: 'canvas-files',
      agentletId: 'device',
      path: '/new',
    }),
  );
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it('keeps the listing and open folders on screen while refreshing, and loads folders independently', async () => {
  const folder = (name: string) => ({
    name,
    path: `/root/${name}`,
    kind: 'directory' as const,
  });
  const pendingReplies: Array<(value: FileListResult) => void> = [];
  const deferred = () =>
    new Promise<FileListResult>((done) => {
      pendingReplies.push(done);
    });
  mocks.list
    .mockResolvedValueOnce(page([folder('a'), folder('b')]))
    .mockImplementationOnce(deferred)
    .mockImplementationOnce(deferred);
  await act(async () => root.render(<FilesPanel />));

  // Two folders load at once; neither disables the other or adds a banner.
  await click('a');
  await click('b');
  expect(mocks.list).toHaveBeenCalledTimes(3);
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector('button[disabled]')).toBeNull();
  await act(async () => pendingReplies[0]?.(page([file])));
  await act(async () => pendingReplies[1]?.(page([])));
  expect(host.textContent).toContain('file.txt');

  // Refresh re-lists the root and both open folders without blanking.
  pendingReplies.length = 0;
  mocks.list.mockImplementation(deferred);
  await openLocationMenu();
  const refresh = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.refresh');
  if (!refresh) throw new Error('Missing refresh');
  await act(async () => refresh.click());
  expect(mocks.list.mock.calls.slice(3).map((call) => call[1].path)).toEqual([
    '/root',
    '/root/a',
    '/root/b',
  ]);
  expect(host.textContent).toContain('file.txt');
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => {
    pendingReplies[0]?.(page([folder('a')]));
    pendingReplies[1]?.(page([{ ...file, name: 'fresh.txt' }]));
    pendingReplies[2]?.(page([]));
  });
  expect(host.textContent).toContain('fresh.txt');
  expect(host.textContent).not.toContain('file.txt');
  expect(
    rowFor('a').querySelector('button')?.getAttribute('aria-expanded'),
  ).toBe('true');
  expect(() => rowFor('b')).toThrow();
});

it('starts browsing without a typed path: the remembered directory, else the device root', async () => {
  usePanelStore.setState({ filesLocation: null, filesLastPaths: {} });
  mocks.list.mockResolvedValue(page([]));
  await act(async () => root.render(<FilesPanel />));
  expect(mocks.list.mock.calls.at(-1)?.[1].path).toBe('/');
  expect(usePanelStore.getState().filesLocation).toMatchObject({
    agentletId: 'device',
    path: '/',
  });

  await act(async () =>
    usePanelStore.getState().openFiles({
      canvasId: 'canvas-files',
      agentletId: 'device',
      path: '/projects',
    }),
  );
  await act(async () => usePanelStore.setState({ filesLocation: null }));
  expect(usePanelStore.getState().filesLocation?.path).toBe('/projects');
});

it.each([false, true])(
  'falls back to the device root when the remembered directory cannot be listed (global Studio: %s)',
  async (globalStudio) => {
    if (globalStudio) {
      usePreviewWorkspaceStore.setState({
        mode: 'studio',
        canvasId: '',
        studioWorkspaceId: 'work',
      });
    }
    usePanelStore.setState({
      filesLocation: null,
      filesLastPaths: {
        [globalStudio ? 'studio:work\ndevice' : 'canvas-files\ndevice']:
          '/gone',
      },
    });
    mocks.list
      .mockRejectedValueOnce(new Error('ENOENT'))
      .mockResolvedValueOnce(page([file]));
    await act(async () => root.render(<FilesPanel />));
    expect(mocks.list.mock.calls.map((call) => call[1].path)).toEqual([
      '/gone',
      '/',
    ]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain('file.txt');
  },
);

it('highlights the file open in Preview', async () => {
  mocks.list.mockResolvedValueOnce(page([file]));
  await act(async () => root.render(<FilesPanel />));
  const preview = usePreviewWorkspaceStore.getState();
  const before = preview.workspace;
  try {
    await act(async () => {
      usePreviewWorkspaceStore.setState({ canvasId: 'canvas-files' });
      usePreviewWorkspaceStore.getState().openPreviewTarget({
        kind: 'file',
        canvasId: 'canvas-files',
        agentletId: 'device',
        path: file.path,
      });
    });
    expect(
      rowFor(file.name).querySelector('button')?.getAttribute('aria-current'),
    ).toBe('true');
  } finally {
    usePreviewWorkspaceStore.setState({ workspace: before });
  }
});

it('shows where the folder sits and goes up one level from the location menu', async () => {
  usePanelStore.getState().openFiles({
    canvasId: 'canvas-files',
    agentletId: 'device',
    path: '/Users/me/code',
  });
  mocks.list.mockImplementation(
    async (_agentletId: string, args: { path: string }) => ({
      path: args.path,
      parentPath: args.path.slice(0, args.path.lastIndexOf('/')) || '/',
      entries: [],
    }),
  );
  await act(async () => root.render(<FilesPanel />));
  await openLocationMenu();
  const items = () => [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ];
  expect(items().map((item) => item.textContent)).toEqual([
    '/Users/me/code',
    'files.openParent',
    'files.enterPath',
    'files.refresh',
  ]);
  // The path itself is the copy action.
  await act(async () => items()[0]?.click());
  expect(mocks.copy).toHaveBeenLastCalledWith('/Users/me/code');
  expect(document.querySelector('[role="menu"]')).toBeNull();

  await openLocationMenu();
  await act(async () => items()[1]?.click());
  expect(usePanelStore.getState().filesLocation?.path).toBe('/Users/me');
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it('makes a folder the root of the tree from its menu', async () => {
  mocks.list.mockResolvedValue(
    page([{ name: 'folder', path: '/root/folder', kind: 'directory' }]),
  );
  await act(async () => root.render(<FilesPanel />));
  await openMenu('folder');
  const openHere = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.openHere');
  if (!openHere) throw new Error('Missing open here');
  await act(async () => openHere.click());
  expect(usePanelStore.getState().filesLocation?.path).toBe('/root/folder');
});

it('returns to the device the Space browsed last, unless it is no longer connected', async () => {
  const device = (agentletId: string) => ({
    agentletId,
    displayName: agentletId,
    connectedAt: '',
    version: '1',
    profileCount: 0,
  });
  useAcpProfilesStore.setState({
    connectedDevices: [device('laptop'), device('server')],
    folderPickerAgentletId: 'laptop',
  });
  usePanelStore.setState({ filesLocation: null, filesLastPaths: {} });
  mocks.list.mockResolvedValue(page([]));
  const { openFiles } = usePanelStore.getState();
  openFiles({ canvasId: 'other-space', agentletId: 'laptop', path: '/x' });
  openFiles({ canvasId: 'canvas-files', agentletId: 'laptop', path: '/a' });
  openFiles({ canvasId: 'canvas-files', agentletId: 'server', path: '/srv' });
  usePanelStore.setState({ filesLocation: null });

  await act(async () => root.render(<FilesPanel />));
  expect(usePanelStore.getState().filesLocation).toMatchObject({
    agentletId: 'server',
    path: '/srv',
  });

  // With that device gone, this machine comes first again.
  await act(async () => {
    useAcpProfilesStore.setState({ connectedDevices: [device('laptop')] });
    usePanelStore.setState({ filesLocation: null });
  });
  expect(usePanelStore.getState().filesLocation).toMatchObject({
    agentletId: 'laptop',
    path: '/a',
  });
});

it('previews a file on click or keyboard activation without touching the Space', async () => {
  mocks.list.mockResolvedValueOnce(page([file]));
  await act(async () => root.render(<FilesPanel />));
  const button = rowFor(file.name).querySelector('button');
  if (!button) throw new Error('Missing file button');
  const reference = {
    agentletId: 'device',
    path: file.path,
    deviceName: 'Remote',
  };
  await act(async () =>
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })),
  );
  expect(mocks.preview).toHaveBeenLastCalledWith(reference, {
    canvasId: 'canvas-files',
  });
  // Enter and Space arrive as a click with no pointer detail.
  await act(async () =>
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })),
  );
  expect(mocks.preview).toHaveBeenCalledTimes(2);
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.add).not.toHaveBeenCalled();

  // Adding a reference card is an explicit choice from the menu.
  await openMenu(file.name);
  const openItem = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === 'files.openPreview');
  if (!openItem) throw new Error('Missing open action');
  await act(async () => openItem.click());
  expect(mocks.open).toHaveBeenLastCalledWith(
    'canvas-files',
    reference,
    file.name,
  );
});

it('disables explicit creation and dragging in read-only Spaces and displays open failures', async () => {
  useCanvasStore.setState({
    canvasAccess: { canvasId: 'canvas-files', write: false, manage: false },
  });
  mocks.list.mockResolvedValueOnce(page([file]));
  mocks.open.mockImplementationOnce(() => {
    throw new Error('Read-only Space');
  });
  await act(async () => root.render(<FilesPanel />));
  expect(host.querySelector('[draggable="true"]')).toBeNull();
  const drag = new Event('dragstart', { bubbles: true, cancelable: true });
  await act(async () =>
    rowFor(file.name).querySelector('button')?.dispatchEvent(drag),
  );
  expect(drag.defaultPrevented).toBe(true);
  // Looking at a file needs no write access.
  await click(file.name);
  expect(mocks.preview).toHaveBeenCalledOnce();
  await openMenu(file.name);
  const add = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === 'files.addToSpace');
  expect(add?.disabled).toBe(true);
  const openItem = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === 'files.openPreview');
  if (!openItem) throw new Error('Missing open action');
  await act(async () => openItem.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'Read-only Space',
  );
  expect(mocks.add).not.toHaveBeenCalled();
});

it('moves focus between rows with the arrow, Home and End keys', async () => {
  mocks.list.mockResolvedValueOnce(
    page([
      { name: 'folder', path: '/root/folder', kind: 'directory' },
      { name: 'socket', path: '/root/socket', kind: 'other' },
      file,
    ]),
  );
  await act(async () => root.render(<FilesPanel />));
  const focusable = (index: number) =>
    host.querySelector<HTMLElement>(`[data-file-index="${index}"]`);
  const press = async (key: string) =>
    act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    });
  await act(async () => focusable(0)?.focus());
  // The row in between is neither a file nor a folder and is skipped.
  await press('ArrowDown');
  expect(document.activeElement?.textContent).toBe(file.name);
  await press('Home');
  expect(document.activeElement?.textContent).toBe('folder');
  await press('End');
  expect(document.activeElement?.textContent).toBe(file.name);
  await press('ArrowUp');
  expect(document.activeElement?.textContent).toBe('folder');
});

it.each(['', 'retained-space'])(
  'browses, previews and downloads on global Studio without inheriting a primary Space (%s)',
  async (primary) => {
    useCanvasStore.setState({ canvasId: primary });
    usePreviewWorkspaceStore.setState({
      mode: 'studio',
      canvasId: '',
      studioWorkspaceId: 'work',
    });
    usePanelStore.setState({
      isStudio: true,
      filesLocation: null,
      filesLastPaths: {
        'canvas-files\ndevice': '/wrong-space',
        'studio:work\ndevice': '/root',
      },
    });
    mocks.list.mockResolvedValue(page([file]));
    mocks.loadBytes.mockResolvedValue({
      bytes: new TextEncoder().encode('file'),
      size: 4,
      contentVersion: 'a'.repeat(64),
      path: file.path,
    });
    await act(async () => root.render(<FilesPanel />));
    expect(mocks.list).toHaveBeenCalledWith(
      'device',
      { path: '/root', showHidden: false },
      expect.any(AbortSignal),
    );
    expect(usePanelStore.getState().filesLocation).toEqual({
      workspaceId: 'work',
      agentletId: 'device',
      path: '/root',
    });
    await click(file.name);
    expect(mocks.preview).toHaveBeenCalledWith(
      { agentletId: 'device', path: file.path, deviceName: 'Remote' },
      { canvasId: null },
    );
    expect(host.querySelector('[draggable="true"]')).toBeNull();
    await openMenu(file.name);
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ];
    for (const label of ['files.openPreview', 'files.addToSpace']) {
      const item = items.find((element) => element.textContent === label);
      expect(item?.disabled).toBe(true);
      await act(async () => item?.click());
    }
    const download = items.find(
      (element) => element.textContent === 'files.download',
    );
    expect(download?.disabled).toBe(false);
    await act(async () => download?.click());
    expect(mocks.loadBytes).toHaveBeenCalledWith(
      'device',
      file.path,
      expect.any(Object),
    );
    expect(mocks.triggerDownload).toHaveBeenCalledOnce();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  },
);

it('navigates global Studio with device switching, typed paths, parent folders and the native folder picker', async () => {
  useCanvasStore.setState({ canvasId: '' });
  usePreviewWorkspaceStore.setState({
    mode: 'studio',
    canvasId: '',
    studioWorkspaceId: 'work',
  });
  usePanelStore.setState({
    isStudio: true,
    filesLocation: null,
    filesLastPaths: {},
  });
  const localDevice = {
    agentletId: 'local',
    displayName: 'Local',
    connectedAt: '',
    version: '1',
    profileCount: 0,
    platform: 'win32',
  };
  useAcpProfilesStore.setState({
    folderPickerAgentletId: 'local',
    connectedDevices: [
      ...useAcpProfilesStore.getState().connectedDevices,
      localDevice,
    ],
  });
  mocks.list.mockImplementation(
    async (_id: string, { path }: { path: string }) => ({
      path,
      parentPath: '/',
      entries: [],
    }),
  );
  mocks.pickFolder.mockResolvedValue({ ok: true, path: 'C:\\picked' });
  await act(async () => root.render(<FilesPanel />));
  expect(mocks.list.mock.calls[0]?.[0]).toBe('local');
  expect(mocks.list.mock.calls[0]?.[1].path).toBe('C:\\');

  await click('Local');
  const remote = document.querySelector<HTMLButtonElement>(
    '[role="menuitemradio"]',
  );
  await act(async () => remote?.click());
  expect(usePanelStore.getState().filesLocation?.agentletId).toBe('device');
  await openLocationMenu();
  const enterPath = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.enterPath');
  await act(async () => enterPath?.click());
  const input = host.querySelector<HTMLInputElement>(
    'input[aria-label="files.path"]',
  );
  if (!input) throw new Error('Missing path input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    setter?.call(input, '/typed/path');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    input
      .closest('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  expect(usePanelStore.getState().filesLocation?.path).toBe('/typed/path');
  await openLocationMenu();
  const up = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === 'files.openParent');
  await act(async () => up?.click());
  expect(usePanelStore.getState().filesLocation?.path).toBe('/');

  await click('Remote');
  const local = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  ].find((element) => element.textContent === 'Local');
  await act(async () => local?.click());
  expect(usePanelStore.getState().filesLocation?.path).toBe('C:\\');
  await click('settings.pickFolder');
  expect(usePanelStore.getState().filesLocation?.path).toBe('C:\\picked');
  expect(usePanelStore.getState().filesLastPaths['studio:work\nlocal']).toBe(
    'C:\\picked',
  );
});

it('restores isolated paths across global Studio, Space-bound Studio, Canvas and Workspace switches', async () => {
  usePanelStore.setState({
    filesLocation: null,
    filesLastPaths: {
      'studio:work\ndevice': '/global',
      'studio:other\ndevice': '/other',
      'canvas-files\ndevice': '/space',
    },
  });
  mocks.list.mockImplementation(
    async (_id: string, { path }: { path: string }) => ({
      path,
      parentPath: '/',
      entries: [],
    }),
  );
  await act(async () => root.render(<FilesPanel />));
  expect(usePanelStore.getState().filesLocation?.path).toBe('/space');

  await act(async () =>
    usePreviewWorkspaceStore.setState({
      mode: 'studio',
      canvasId: '',
      studioWorkspaceId: 'work',
    }),
  );
  expect(usePanelStore.getState().filesLocation?.path).toBe('/global');
  await act(async () =>
    usePreviewWorkspaceStore.setState({ canvasId: 'canvas-files' }),
  );
  expect(usePanelStore.getState().filesLocation?.path).toBe('/space');
  await act(async () => usePreviewWorkspaceStore.setState({ mode: 'canvas' }));
  expect(usePanelStore.getState().filesLocation?.path).toBe('/space');
  await act(async () =>
    usePreviewWorkspaceStore.setState({
      mode: 'studio',
      canvasId: '',
      studioWorkspaceId: 'other',
    }),
  );
  expect(usePanelStore.getState().filesLocation?.path).toBe('/other');
});

it('binds Agent-initiated global browsing to the pooled owner and its live permissions, not the primary Space', async () => {
  usePreviewWorkspaceStore.setState({
    mode: 'studio',
    canvasId: '',
    studioWorkspaceId: 'work',
  });
  usePanelStore.setState({ isStudio: true });
  useSpaceDocumentStore.setState({
    documents: {
      owner: {
        canvasId: 'owner',
        title: 'Owner',
        nodes: [],
        edges: [],
        version: 1,
        basis: null,
        contentPosition: null,
        access: { write: true, manage: true },
        isLoading: false,
        notFound: false,
      },
    },
  });
  usePanelStore.getState().openFiles({
    workspaceId: 'work',
    ownerCanvasId: 'owner',
    agentletId: 'device',
    path: '/root',
  });
  mocks.list.mockResolvedValue(page([file]));
  await act(async () => root.render(<FilesPanel />));
  await click(file.name);
  expect(mocks.preview).toHaveBeenCalledWith(expect.any(Object), {
    canvasId: 'owner',
  });
  expect(host.querySelector('[draggable="true"]')).toBeNull();
  await openMenu(file.name);
  let items = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
  expect(
    items.find((item) => item.textContent === 'files.addToSpace')?.disabled,
  ).toBe(false);
  await act(async () =>
    items.find((item) => item.textContent === 'files.openPreview')?.click(),
  );
  expect(mocks.open).toHaveBeenCalledWith(
    'owner',
    expect.any(Object),
    file.name,
  );
  await act(async () =>
    useSpaceDocumentStore.setState((state) => ({
      documents: {
        ...state.documents,
        owner: {
          ...state.documents.owner,
          access: { write: false, manage: false },
        },
      },
    })),
  );
  await openMenu(file.name);
  items = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ];
  expect(
    items.find((item) => item.textContent === 'files.addToSpace')?.disabled,
  ).toBe(true);
  expect(
    items.find((item) => item.textContent === 'files.openPreview')?.disabled,
  ).toBe(false);
  expect(mocks.add).not.toHaveBeenCalled();
});

it.each([false, true])(
  'downloads files in read-only Spaces or global Studio without importing and surfaces failures (global: %s)',
  async (globalStudio) => {
    if (globalStudio) {
      usePreviewWorkspaceStore.setState({
        mode: 'studio',
        canvasId: '',
        studioWorkspaceId: 'work',
      });
      usePanelStore.getState().openFiles({
        workspaceId: 'work',
        agentletId: 'device',
        path: '/root',
      });
    }
    useCanvasStore.setState({
      canvasAccess: { canvasId: 'canvas-files', write: false, manage: false },
    });
    const dotfile = {
      name: '.gitignore',
      path: '/root/.gitignore',
      kind: 'file' as const,
    };
    const folder = {
      name: 'folder',
      path: '/root/folder',
      kind: 'directory' as const,
    };
    mocks.list.mockResolvedValueOnce(page([folder, file, dotfile]));
    mocks.loadBytes.mockResolvedValueOnce({
      bytes: new TextEncoder().encode('node_modules/\n'),
      size: 14,
      contentVersion: 'a'.repeat(64),
      path: '/root/.gitignore',
    });

    await act(async () => root.render(<FilesPanel />));

    // Folders never offer Download.
    await openMenu('folder');
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].some(
        (item) => item.textContent === 'files.download',
      ),
    ).toBe(false);
    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );

    // Read-only Space still allows downloading a file (including dotfiles) without creating nodes.
    await openMenu('.gitignore');
    const downloadDotfile = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'files.download');
    expect(downloadDotfile?.disabled).toBe(false);
    await act(async () => downloadDotfile?.click());
    await vi.waitFor(() =>
      expect(mocks.triggerDownload).toHaveBeenCalledOnce(),
    );
    expect(mocks.loadBytes).toHaveBeenCalledWith(
      'device',
      '/root/.gitignore',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.triggerDownload.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
    expect(mocks.triggerDownload.mock.calls[0]?.[1]).toBe('.gitignore');
    expect(mocks.add).not.toHaveBeenCalled();

    // Oversized download surfaces localized alert without touching the Space.
    mocks.loadBytes.mockRejectedValueOnce(
      new DevicePdfLoadError('too_large', 'Too large'),
    );
    await openMenu(file.name);
    const downloadFile = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'files.download');
    await act(async () => downloadFile?.click());
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        'files.downloadTooLarge:32',
      ),
    );
    expect(mocks.add).not.toHaveBeenCalled();
  },
);
