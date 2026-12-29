// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAppNavigate } from '@/utils/appNavigation';

import CanvasPage from './CanvasPage';
import { MainLayout } from './MainLayout';
import useCanvasStore from '../../store/canvasStore';
import { usePanelStore } from '../../store/panelStore';
import { createEmptyWorkspace } from '../../store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '../../store/previewWorkspace/store';

import type * as PreviewActions from '../../store/previewWorkspace/actions';
import type { Node } from '@xyflow/react';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  revealNodesOnCanvas: vi.fn(),
  fitNodesOnCanvas: vi.fn(),
  openPreviewNode: vi.fn<typeof PreviewActions.openPreviewNode>(() => 'tab-1'),
  toast: vi.fn(),
  setPendingNodeType: vi.fn(),
  requestChatOpen: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  dismissMoveSuccessToasts: vi.fn(),
  workspaceId: undefined as string | undefined,
  isReady: true,
  isSyncing: false,
  spaceTitles: {} as Record<string, string | null>,
  spaceTitlesStatus: 'ready' as 'idle' | 'loading' | 'ready' | 'error',
  spaceTitlesError: null as string | null,
  spaceSummaries: {} as Record<
    string,
    { parentSpaceId?: string; parentEntryNodeId?: string }
  >,
  workspaceListeners: new Set<() => void>(),
  refreshSpaceTitles: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('../../components/Common/Loading', () => ({
  Loading: () => <div>loading</div>,
}));
vi.mock('../../components/Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('../../components/Space/moveNodesToSpace', () => ({
  dismissMoveSuccessToasts: mocks.dismissMoveSuccessToasts,
  moveNodesToSpace: vi.fn(),
}));
vi.mock('@/components/Nodes/previewableNodeTypes', () => ({
  hasNodePreview: (type: string) => type === 'note',
}));
vi.mock('@/utils/canvasViewport', () => ({
  revealNodesOnCanvas: mocks.revealNodesOnCanvas,
  fitNodesOnCanvas: mocks.fitNodesOnCanvas,
}));
vi.mock('../../components/Panels/CanvasLayerPanel', () => ({
  CanvasLayerPanel: () => null,
}));
vi.mock('../../components/Panels/Header/CanvasHeader.tsx', () => ({
  CanvasHeader: () => null,
}));
vi.mock(
  '../../components/Panels/PreviewWorkspace/PreviewWorkspacePanel',
  () => ({ PreviewWorkspacePanel: () => null }),
);
vi.mock('./CenterArea.tsx', () => ({ CenterArea: () => null }));
vi.mock('./MainLayout.tsx', () => ({
  MainLayout: vi.fn(({ children }: { children: React.ReactNode }) => children),
}));
vi.mock('../../hooks/useGlobalSearchHotkey', () => ({
  useGlobalSearchHotkey: () => undefined,
}));
vi.mock('../../store/canvasAttentionStore', () => ({
  useTrackCanvasAttention: () => undefined,
}));
vi.mock('../../store/canvasSyncStore', () => ({
  useCanvasSyncStore: (
    selector: (state: {
      connect: typeof mocks.connect;
      disconnect: typeof mocks.disconnect;
    }) => unknown,
  ) => selector({ connect: mocks.connect, disconnect: mocks.disconnect }),
}));
vi.mock('../../store/previewWorkspace/actions', () => ({
  openPreviewNode: mocks.openPreviewNode,
}));
vi.mock('../../store/shortcutsUiStore', () => ({
  useShortcutsUiStore: (
    selector: (state: { isOpen: boolean; open: () => void }) => unknown,
  ) => selector({ isOpen: false, open: vi.fn() }),
}));
vi.mock('../../store/toolStore', () => ({
  useToolStore: (
    selector: (state: { setPendingNodeType: () => void }) => unknown,
  ) => selector({ setPendingNodeType: mocks.setPendingNodeType }),
}));
vi.mock('../../store/workspaceStore', async () => {
  const { useSyncExternalStore } = await import('react');
  const getSnapshot = () => ({
    workspaceId: mocks.workspaceId,
    isReady: mocks.isReady,
    isSyncing: mocks.isSyncing,
    spaceTitles: mocks.spaceTitles,
    spaceTitlesStatus: mocks.spaceTitlesStatus,
    spaceTitlesError: mocks.spaceTitlesError,
    spaceSummaries: mocks.spaceSummaries,
    refreshSpaceTitles: mocks.refreshSpaceTitles,
  });
  return {
    useWorkspaceStore: Object.assign(
      <T,>(selector: (state: ReturnType<typeof getSnapshot>) => T): T =>
        useSyncExternalStore(
          (listener) => {
            mocks.workspaceListeners.add(listener);
            return () => mocks.workspaceListeners.delete(listener);
          },
          () => selector(getSnapshot()),
        ),
      {
        getState: getSnapshot,
        subscribe: (
          listener: (
            next: ReturnType<typeof getSnapshot>,
            previous: ReturnType<typeof getSnapshot>,
          ) => void,
        ) => {
          let previous = getSnapshot();
          const wrapped = () => {
            const next = getSnapshot();
            listener(next, previous);
            previous = next;
          };
          mocks.workspaceListeners.add(wrapped);
          return () => mocks.workspaceListeners.delete(wrapped);
        },
      },
    ),
  };
});

const CANVAS_ID = 'canvas-1';
let container: HTMLDivElement;
let root: Root;

function node(type: string, data: Record<string, unknown> = {}): Node {
  return {
    id: 'node-1',
    type,
    position: { x: 0, y: 0 },
    data,
  };
}

async function renderAt(
  path: string,
  canvasNode: Node | null,
  rfInstance: object | null = {},
  state: unknown = null,
  strict = false,
) {
  const selectNodes = vi.fn();
  const loadCanvas = vi.fn(async () => 'loaded' as const);
  useCanvasStore.setState({
    canvasId: CANVAS_ID,
    canvasNotFound: false,
    isLoading: false,
    nodes: canvasNode ? [canvasNode] : [],
    rfInstance: rfInstance as never,
    canvasWrapper: document.createElement('div'),
    selectNodes,
    loadCanvas,
    switchCanvas: vi.fn(async () => undefined),
  });
  usePreviewWorkspaceStore.setState({
    canvasId: CANVAS_ID,
    workspace: createEmptyWorkspace('group-1'),
    readIntentByTab: {},
    requestChatOpen: mocks.requestChatOpen,
  });

  const router = createMemoryRouter(
    [
      { path: '/canvas/:canvasId', element: <CanvasPage /> },
      { path: '/studio', element: <CanvasPage /> },
      { path: '/studio/:canvasId', element: <CanvasPage /> },
      { path: '/spaces', element: <div>Home</div> },
    ],
    {
      initialEntries: [
        {
          pathname: path.split('?')[0],
          search: path.includes('?') ? `?${path.split('?')[1]}` : '',
          state,
        },
      ],
    },
  );
  const tree = <RouterProvider router={router} />;
  await act(async () =>
    root.render(strict ? <StrictMode>{tree}</StrictMode> : tree),
  );
  return { router, selectNodes };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.revealNodesOnCanvas.mockClear();
  mocks.fitNodesOnCanvas.mockClear();
  mocks.openPreviewNode.mockReset();
  mocks.openPreviewNode.mockReturnValue('tab-1');
  mocks.toast.mockClear();
  mocks.setPendingNodeType.mockClear();
  mocks.requestChatOpen.mockClear();
  mocks.refreshSpaceTitles.mockClear();
  mocks.workspaceId = undefined;
  mocks.isReady = true;
  mocks.isSyncing = false;
  mocks.spaceTitles = {};
  mocks.spaceTitlesStatus = 'ready';
  mocks.spaceTitlesError = null;
  mocks.spaceSummaries = {};
  mocks.dismissMoveSuccessToasts.mockClear();
  vi.mocked(MainLayout).mockClear();
  usePanelStore.setState({
    isStudio: false,
    isPreviewFullscreen: false,
    isLeftCollapsed: true,
    layerLocateRequest: null,
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useCanvasStore.setState({
    canvasId: '',
    nodes: [],
    edges: [],
    rfInstance: null,
    canvasWrapper: null,
    isLoading: false,
  });
  usePreviewWorkspaceStore.setState({
    canvasId: '',
    workspace: createEmptyWorkspace(),
    readIntentByTab: {},
  });
});

describe('CanvasPage Studio-to-Canvas navigation', () => {
  beforeEach(() => localStorage.clear());

  it.each(['canvas-2', null])(
    'keeps the route Space when the active tab belongs to %s',
    async (activeCanvasId) => {
      const { router } = await renderAt(`/studio/${CANVAS_ID}`, null);
      if (activeCanvasId) {
        act(() => {
          usePreviewWorkspaceStore.getState().openPreviewTarget({
            kind: 'node',
            canvasId: activeCanvasId,
            nodeId: 'other-node',
          });
        });
      }

      await act(async () => {
        vi.mocked(MainLayout).mock.lastCall?.[0].onSwitchSpaceView?.('canvas');
      });

      expect(router.state.location.pathname).toBe(`/canvas/${CANVAS_ID}`);
    },
  );

  it('uses the active tab Space on global Studio instead of the retained primary Space', async () => {
    const { router } = await renderAt('/studio', null);
    act(() => {
      usePreviewWorkspaceStore.getState().openPreviewTarget({
        kind: 'node',
        canvasId: 'canvas-2',
        nodeId: 'other-node',
      });
    });

    await act(async () => {
      vi.mocked(MainLayout).mock.lastCall?.[0].onSwitchSpaceView?.('canvas');
    });

    expect(router.state.location.pathname).toBe('/canvas/canvas-2');
  });

  it.each([
    {
      canvasId: CANVAS_ID,
      canvasWorkspaceId: 'ws-1',
      expectedPath: `/canvas/${CANVAS_ID}`,
    },
    {
      canvasId: 'stale-canvas',
      canvasWorkspaceId: 'ws-other',
      expectedPath: '/spaces',
    },
    {
      canvasId: '',
      canvasWorkspaceId: null,
      expectedPath: '/spaces',
    },
  ])(
    'falls back to $expectedPath on global Studio with retained Space $canvasId in $canvasWorkspaceId',
    async ({ canvasId, canvasWorkspaceId, expectedPath }) => {
      mocks.workspaceId = 'ws-1';
      const { router } = await renderAt('/studio', null);
      act(() => {
        useCanvasStore.getState()._setStateRaw({
          canvasId,
          canvasWorkspaceId,
        });
      });

      await act(async () => {
        vi.mocked(MainLayout).mock.lastCall?.[0].onSwitchSpaceView?.('canvas');
      });

      expect(router.state.location.pathname).toBe(expectedPath);
    },
  );

  it('falls back to the Workspace-scoped primary Space for an unowned file tab on global Studio', async () => {
    mocks.workspaceId = 'ws-1';
    const { router } = await renderAt('/studio', null);
    act(() => {
      usePreviewWorkspaceStore.getState().openPreviewTarget({
        kind: 'file',
        agentletId: 'device-1',
        path: '/notes/example.md',
      });
    });

    await act(async () => {
      vi.mocked(MainLayout).mock.lastCall?.[0].onSwitchSpaceView?.('canvas');
    });

    expect(router.state.location.pathname).toBe(`/canvas/${CANVAS_ID}`);
  });
});

describe('CanvasPage node deep-link navigation', () => {
  it.each(['note', 'sketch'])(
    'consumes initial %s intent once without rearming on deletion or reload navigation',
    async (nodeType) => {
      const { router } = await renderAt(
        `/canvas/${CANVAS_ID}`,
        null,
        {},
        {
          newCanvasPlacement: { canvasId: CANVAS_ID, nodeType },
        },
      );
      expect(mocks.setPendingNodeType).toHaveBeenCalledExactlyOnceWith(
        nodeType,
      );
      expect(router.state.location.state).toBeNull();
      act(() => useCanvasStore.setState({ nodes: [node('note')] }));
      act(() => useCanvasStore.setState({ nodes: [] }));
      await act(async () => router.navigate(`/canvas/${CANVAS_ID}?reopen=1`));
      expect(mocks.setPendingNodeType).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['/spaces', '/canvas/other'])(
    'dismisses move feedback when navigating to %s despite the stale canvas store',
    async (destination) => {
      const { router } = await renderAt(`/canvas/${CANVAS_ID}`, node('note'));
      mocks.dismissMoveSuccessToasts.mockClear();
      await act(async () => {
        await router.navigate(destination);
      });
      expect(mocks.dismissMoveSuccessToasts).toHaveBeenCalledOnce();
      expect(useCanvasStore.getState().canvasId).toBe(CANVAS_ID);
    },
  );

  it('keeps move feedback through fullscreen and clears it on Workspace change', async () => {
    const { router } = await renderAt(`/canvas/${CANVAS_ID}`, node('note'));
    mocks.dismissMoveSuccessToasts.mockClear();
    act(() => usePanelStore.setState({ isPreviewFullscreen: true }));
    expect(mocks.dismissMoveSuccessToasts).not.toHaveBeenCalled();
    mocks.workspaceId = 'other-workspace';
    await act(async () => {
      await router.navigate(`/canvas/${CANVAS_ID}?refresh=1`);
    });
    expect(mocks.dismissMoveSuccessToasts).toHaveBeenCalledOnce();
  });

  it('waits for the destination, focuses moved IDs once, and preserves return history', async () => {
    const { router, selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}`,
      node('note'),
      null,
      {
        focusNodeIds: ['node-1'],
        returnToSpace: 'source',
        workspaceId: undefined,
      },
    );
    expect(selectNodes).not.toHaveBeenCalled();
    const wrapper = useCanvasStore.getState().canvasWrapper;
    if (!wrapper) throw new Error('Missing Canvas wrapper');
    const focus = vi.spyOn(wrapper, 'focus');
    await act(async () => {
      useCanvasStore.setState({ rfInstance: {} as never });
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(mocks.fitNodesOnCanvas).toHaveBeenCalledWith(
      useCanvasStore.getState().rfInstance,
      ['node-1'],
      0.15,
      1,
    );
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
    expect(router.state.location.state).toEqual({
      returnToSpace: 'source',
      workspaceId: undefined,
    });
    await act(async () => useCanvasStore.setState({ version: 23 }));
    expect(mocks.fitNodesOnCanvas).toHaveBeenCalledOnce();
  });
  it('refreshes shared Space metadata on ordinary canvas entry, focus, and workspace changes', async () => {
    await renderAt(`/canvas/${CANVAS_ID}`, node('note'));
    expect(mocks.refreshSpaceTitles).toHaveBeenCalledTimes(1);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(mocks.refreshSpaceTitles).toHaveBeenCalledTimes(2);
    act(() => window.dispatchEvent(new Event('workspace-changed')));
    expect(mocks.refreshSpaceTitles).toHaveBeenCalledTimes(3);
    await act(async () => root.render(null));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(mocks.refreshSpaceTitles).toHaveBeenCalledTimes(3);
  });

  it('consumes destination focus in fullscreen without selecting, fitting, or replaying it on exit', async () => {
    usePanelStore.setState({ isPreviewFullscreen: true });
    const { router, selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}`,
      node('note'),
      null,
      {
        focusNodeIds: ['node-1'],
        returnToSpace: 'source',
        workspaceId: undefined,
      },
    );
    expect(usePanelStore.getState().isPreviewFullscreen).toBe(true);
    expect(router.state.location.state).toEqual({
      returnToSpace: 'source',
      workspaceId: undefined,
    });
    expect(useCanvasStore.getState().nodes[0].id).toBe('node-1');
    expect(selectNodes).not.toHaveBeenCalled();
    await act(async () => {
      usePanelStore.setState({ isPreviewFullscreen: false });
      useCanvasStore.setState({ rfInstance: {} as never });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(selectNodes).not.toHaveBeenCalled();
    expect(mocks.fitNodesOnCanvas).not.toHaveBeenCalled();
  });

  it('selects, focuses, and permanently opens a hydrated preview once', async () => {
    const { selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('note'),
    );

    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('node-1', {
      transient: false,
      markReadIntent: false,
    });
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledWith(
      useCanvasStore.getState().rfInstance,
      useCanvasStore.getState().canvasWrapper,
      ['node-1'],
      400,
    );

    act(() => useCanvasStore.setState({ version: 2 }));
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledOnce();
  });

  it('waits for React Flow hydration before consuming the target', async () => {
    const { selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('note'),
      null,
    );
    expect(selectNodes).not.toHaveBeenCalled();

    act(() => useCanvasStore.setState({ rfInstance: {} as never }));

    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledOnce();
  });

  it('only locates the target when a document link crossed Spaces', async () => {
    const { selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('note'),
      {},
      { locateNodeOnly: true, returnToSpace: 'canvas-source' },
    );

    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledOnce();
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
  });

  it('keeps fullscreen for a document link that crossed Spaces', async () => {
    usePanelStore.setState({ isPreviewFullscreen: true });
    const { selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('note'),
      null,
      { locateNodeOnly: true },
    );

    expect(usePanelStore.getState().isPreviewFullscreen).toBe(true);
    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().pendingRevealNodeIds).toEqual(['node-1']);
    usePanelStore.setState({
      isLeftCollapsed: true,
      layerLocateRequest: null,
    });
    useCanvasStore.setState({ pendingRevealNodeIds: [] });
  });

  it('reconsumes the retained target after browser back navigation', async () => {
    const { router } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('note'),
    );
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledOnce();

    await act(async () => router.navigate(`/canvas/${CANVAS_ID}`));
    await act(async () => router.navigate(-1));

    expect(router.state.location.search).toBe('?node=node-1');
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledTimes(2);
  });

  it('opens an existing Agent thread without requesting composer focus', async () => {
    await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('question', { threadId: 'thread-1' }),
    );

    expect(mocks.openPreviewNode).toHaveBeenCalledWith('node-1', {
      transient: false,
      markReadIntent: false,
    });
    expect(mocks.requestChatOpen).toHaveBeenCalledWith('tab-1', 'bottom');
    expect(usePanelStore.getState().focusChatInputRequest).toBeNull();
  });

  it('does not infer reading from deep-link entry, history navigation, or reload', async () => {
    const actual = await vi.importActual<typeof PreviewActions>(
      '../../store/previewWorkspace/actions',
    );
    mocks.openPreviewNode.mockImplementation(actual.openPreviewNode);
    const url = `/canvas/${CANVAS_ID}?node=node-1`;
    const question = node('question', {
      threadId: 'thread-1',
      status: 'done',
      viewed: false,
    });
    const { router } = await renderAt(url, question);
    const preview = usePreviewWorkspaceStore.getState();
    const tabId = preview.workspace.groups[0].activeTabId;
    expect(tabId).toBeTruthy();
    expect(preview.readIntentByTab).toEqual({});
    await act(async () => router.navigate(`/canvas/${CANVAS_ID}`));
    await act(async () => router.navigate(-1));
    expect(usePreviewWorkspaceStore.getState().readIntentByTab).toEqual({});
    expect(
      Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs),
    ).toEqual([tabId]);

    await act(async () => root.render(null));
    await renderAt(url, question);
    const restored = usePreviewWorkspaceStore.getState();
    expect(restored.readIntentByTab).toEqual({});
    const restoredTabId = restored.workspace.groups[0].activeTabId;
    if (!restoredTabId) throw new Error('Missing restored Question tab');
    act(() => restored.activateTab(restoredTabId));
    expect(
      usePreviewWorkspaceStore.getState().readIntentByTab[restoredTabId],
    ).toBeTruthy();
  });

  it('does not create or open a conversation for an idle Question', async () => {
    const { selectNodes } = await renderAt(
      `/canvas/${CANVAS_ID}?node=node-1`,
      node('question'),
    );

    expect(selectNodes).toHaveBeenCalledWith(['node-1'], false);
    expect(mocks.revealNodesOnCanvas).toHaveBeenCalledOnce();
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(
      'canvasPage.nodeFocusedNoPreview',
      { tone: 'info' },
    );
  });

  it.each(['?node=bad', '?node=node-missing'])(
    'loads the Space and gives one metadata-safe fallback for %s',
    async (search) => {
      await renderAt(`/canvas/${CANVAS_ID}${search}`, node('note'));

      expect(mocks.openPreviewNode).not.toHaveBeenCalled();
      expect(mocks.revealNodesOnCanvas).not.toHaveBeenCalled();
      expect(mocks.toast).toHaveBeenCalledWith(
        'canvasPage.nodeTargetUnavailable',
        { tone: 'warning' },
      );
    },
  );

  it('keeps Studio active under React StrictMode initial mount', async () => {
    await renderAt(`/studio/${CANVAS_ID}`, node('note'), null, null, true);

    expect(usePanelStore.getState().isStudio).toBe(true);
    expect(usePanelStore.getState().isPreviewFullscreen).toBe(true);
  });

  it('opens target conversation preview when focusNodeIds arrives on a Studio route', async () => {
    mocks.workspaceId = 'ws-1';
    const { router, selectNodes } = await renderAt(
      `/studio/${CANVAS_ID}`,
      node('question', { threadId: 'thread-agent' }),
      null,
      {
        focusNodeIds: ['node-1'],
        workspaceId: 'ws-1',
      },
    );

    expect(selectNodes).not.toHaveBeenCalled();
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('node-1', {
      transient: false,
      markReadIntent: false,
    });
    expect(mocks.requestChatOpen).toHaveBeenCalledWith('tab-1', 'bottom');
    expect(router.state.location.state).toEqual({ workspaceId: 'ws-1' });
  });

  it('opens the Layers sidebar fallback in Studio when a deep-linked node has no preview', async () => {
    const { router, selectNodes } = await renderAt(
      `/studio/${CANVAS_ID}`,
      node('frame'),
      null,
    );
    usePanelStore.setState({ isLeftCollapsed: true, layerLocateRequest: null });
    await act(async () => {
      await router.navigate(`/studio/${CANVAS_ID}?node=node-1`);
    });

    expect(selectNodes).not.toHaveBeenCalled();
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
    expect(usePanelStore.getState().isLeftCollapsed).toBe(false);
    expect(usePanelStore.getState().layerLocateRequest?.nodeId).toBe('node-1');
  });

  it('clears pre-existing Canvas node selection when entering Studio', async () => {
    await renderAt(`/studio/${CANVAS_ID}`, {
      ...node('note'),
      selected: true,
    });

    expect(
      useCanvasStore.getState().nodes.some((candidate) => candidate.selected),
    ).toBe(false);
  });

  it('defers cold spacePreview deep links and Studio focusNodeIds until spaceTitles finish loading', async () => {
    mocks.workspaceId = 'ws-1';
    mocks.spaceTitlesStatus = 'idle';
    mocks.spaceTitles = {};
    const appNav = vi.fn();
    registerAppNavigate(appNav);

    try {
      await renderAt(
        `/studio/${CANVAS_ID}?node=node-1`,
        node('spacePreview', { targetCanvasId: 'child-space' }),
        null,
      );

      // Deferred while spaceTitles are still idle/loading: no false missing toast.
      expect(mocks.refreshSpaceTitles).toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(appNav).not.toHaveBeenCalled();

      // Settle spaceTitles with target present -> deep link automatically activates.
      await act(async () => {
        mocks.spaceTitles = { 'child-space': 'Child Space' };
        mocks.spaceTitlesStatus = 'ready';
        mocks.workspaceListeners.forEach((listener) => listener());
      });
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(appNav).toHaveBeenCalledOnce();

      // Studio focusNodeIds location state also waits while spaceTitles are loading.
      appNav.mockClear();
      mocks.toast.mockClear();
      mocks.spaceTitlesStatus = 'loading';
      mocks.spaceTitles = {};
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await renderAt(
        `/studio/${CANVAS_ID}`,
        node('spacePreview', { targetCanvasId: 'child-space-2' }),
        null,
        { focusNodeIds: ['node-1'], workspaceId: 'ws-1' },
      );
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(appNav).not.toHaveBeenCalled();

      await act(async () => {
        mocks.spaceTitles = { 'child-space-2': 'Child Space 2' };
        mocks.spaceTitlesStatus = 'ready';
        mocks.workspaceListeners.forEach((listener) => listener());
      });
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(appNav).toHaveBeenCalledOnce();
    } finally {
      registerAppNavigate(null);
    }
  });
});
