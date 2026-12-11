// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import * as canvasApi from '@/api/canvas';
import * as questionCompose from '@/components/Nodes/question/questionCompose';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import {
  createEmptyWorkspace,
  resolveWorkspaceScopedCanvasId,
} from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  ensureSpaceLoaded,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { PreviewWorkspacePanel } from './PreviewWorkspacePanel';
import { CanvasHeader } from '../Header/CanvasHeader';

import type * as RemoteOwner from '@/store/remoteConversationOwner';
import type { Node } from '@xyflow/react';

const navigateMock = vi.fn();
vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
  useLocation: () => ({ pathname: '/studio/space-studio', search: '' }),
}));
vi.mock('../Header/AppMenu', () => ({
  AppMenu: () => <div data-testid="app-menu" />,
}));
vi.mock('@/store/remoteConversationOwner', async (original) => ({
  ...(await original<typeof RemoteOwner>()),
  subscribeConversationOwner: () => () => {},
}));
vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: () => () => {},
}));
vi.mock('../ChatPanel', () => ({
  ChatPanel: ({ session }: { session?: { threadId: string } }) => (
    <div data-testid="chat-panel" data-thread-id={session?.threadId} />
  ),
}));
vi.mock('../../Nodes/NodePreviewContent', () => ({
  NodePreviewContent: ({ id }: { id?: string }) => (
    <div data-preview-node-id={id} />
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v),
      removeItem: (k: string) => values.delete(k),
      clear: () => values.clear(),
      key: (i: number) => [...values.keys()][i] ?? null,
      get length() {
        return values.size;
      },
    },
  });
});

describe('Studio PreviewWorkspacePanel', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    navigateMock.mockReset();
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const nodes: Node[] = [
      {
        id: 'node-1',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: 'First Doc', content: 'Alpha' },
      },
      {
        id: 'node-2',
        type: 'text',
        position: { x: 300, y: 0 },
        data: { label: 'Second Doc', content: 'Beta' },
      },
    ];

    useCanvasStore.setState({
      canvasId: 'space-studio',
      nodes,
      edges: [],
    });
    usePanelStore.setState({
      isStudio: true,
      isLeftCollapsed: true,
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
    usePreviewWorkspaceStore.setState({
      canvasId: 'space-studio',
      workspace: createEmptyWorkspace(),
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    useSpaceDocumentStore.getState().resetAll();
    vi.restoreAllMocks();
  });

  it.each(['workspace', 'layout'])(
    'cancels delayed New Agent creation when its initiating %s changes',
    async (change) => {
      let finishLoad!: (
        value: Awaited<ReturnType<typeof canvasApi.getCanvas>>,
      ) => void;
      const getCanvas = vi.spyOn(canvasApi, 'getCanvas').mockReturnValueOnce(
        new Promise((resolve) => {
          finishLoad = resolve;
        }),
      );
      const create = vi
        .spyOn(questionCompose, 'createQuestionNodeAndCompose')
        .mockResolvedValue();
      useWorkspaceStore.setState({
        workspaceId: 'ws-create-a',
        spaceTitles: { 'space-create': 'Create Space' },
      });
      useCanvasStore.setState({ canvasId: '', nodes: [], edges: [] });
      usePreviewWorkspaceStore.getState().loadForStudio('ws-create-a', '');
      await act(async () => {
        root?.render(<PreviewWorkspacePanel isFullscreen isStudio />);
      });
      const newAgent = Array.from(
        container?.querySelectorAll<HTMLButtonElement>(
          '[data-testid="studio-empty-state"] button',
        ) ?? [],
      ).find((button) => button.textContent?.includes('New Agent'));
      expect(newAgent).toBeDefined();
      await act(async () => {
        newAgent?.click();
      });
      expect(getCanvas).toHaveBeenCalledWith('space-create');

      const response = {
        canvasId: 'space-create',
        title: 'Create Space',
        version: 1,
        access: { write: true, manage: true },
        state: { nodes: [], edges: [] },
      };
      await act(async () => {
        if (change === 'workspace') {
          useWorkspaceStore.setState({ workspaceId: 'ws-create-b' });
          getCanvas.mockResolvedValue(response);
          await ensureSpaceLoaded('space-create');
        } else {
          usePreviewWorkspaceStore.setState({
            workspace: createEmptyWorkspace(),
          });
        }
        finishLoad(response);
      });
      expect(create).not.toHaveBeenCalled();
      expect(
        useSpaceDocumentStore.getState().documents['space-create'].nodes,
      ).toHaveLength(0);
    },
  );

  it('keeps Studio open on Escape and when closing the last tab, showing the Studio Empty State', () => {
    const onToggleFullscreen = vi.fn();
    const onSwitchToCanvas = vi.fn(() => navigateMock('/canvas/space-studio'));
    const onOpenTopics = vi.fn(() => {
      const panel = usePanelStore.getState();
      panel.setLeftMode('topics');
      panel.setLeftCollapsed(false);
    });

    act(() => {
      openPreviewNode('node-1', { transient: false });
      root?.render(
        <PreviewWorkspacePanel
          isFullscreen
          isStudio
          onToggleFullscreen={onToggleFullscreen}
          onSwitchToCanvas={onSwitchToCanvas}
          onOpenTopics={onOpenTopics}
        />,
      );
    });

    expect(
      container?.querySelector('[data-testid="studio-switch-to-canvas"]'),
    ).not.toBeNull();

    // Escape must NOT exit Studio mode.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onToggleFullscreen).not.toHaveBeenCalled();
    expect(usePanelStore.getState().isPreviewFullscreen).toBe(true);

    // Closing the sole tab must NOT collapse the workspace in Studio; instead it shows the Studio empty state.
    const tabId = Object.keys(
      usePreviewWorkspaceStore.getState().workspace.tabs,
    )[0];
    act(() => {
      usePreviewWorkspaceStore.getState().closeTab(tabId!);
    });

    expect(usePanelStore.getState().isRightCollapsed).toBe(false);
    expect(usePanelStore.getState().isPreviewFullscreen).toBe(true);
    const emptyState = container?.querySelector(
      '[data-testid="studio-empty-state"]',
    );
    expect(emptyState).not.toBeNull();

    // Clicking "Browse Topics" opens the left sidebar onto Topics.
    const browseBtn = Array.from(
      emptyState?.querySelectorAll('button') ?? [],
    ).find((b) => b.textContent?.includes('Browse Topics'));
    act(() => {
      browseBtn?.click();
    });
    expect(usePanelStore.getState().isLeftCollapsed).toBe(false);
    expect(usePanelStore.getState().leftMode).toBe('topics');

    // Clicking "Switch to Canvas" navigates to /canvas/:id.
    const switchBtn = container?.querySelector<HTMLButtonElement>(
      '[data-testid="studio-switch-to-canvas"]',
    );
    act(() => {
      switchBtn?.click();
    });
    expect(navigateMock).toHaveBeenCalledWith('/canvas/space-studio');
  });

  it('consolidates split groups into a single accessible tab strip below 768px without mutating persisted groups', () => {
    const previousInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 375,
    });

    try {
      act(() => {
        openPreviewNode('node-1', { transient: false });
        usePreviewWorkspaceStore.getState().splitGroup();
        openPreviewNode('node-2', { transient: false });
        root?.render(<PreviewWorkspacePanel isFullscreen isStudio />);
      });

      // Persisted store still keeps both split groups intact for desktop return.
      expect(usePreviewWorkspaceStore.getState().workspace.groups).toHaveLength(
        2,
      );

      // Mobile viewport renders a single PreviewGroup containing both tabs.
      const renderedGroups = container?.querySelectorAll(
        '[data-preview-group-id]',
      );
      expect(renderedGroups).toHaveLength(1);
      const renderedTabs = container?.querySelectorAll('[role="tab"]');
      expect(renderedTabs).toHaveLength(2);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: previousInnerWidth,
      });
    }
  });

  it('consolidates split groups on <768px non-Studio Preview and applies min-w-0 to tabpanel', () => {
    const previousInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 402,
    });

    try {
      act(() => {
        openPreviewNode('node-1', { transient: false });
        usePreviewWorkspaceStore.getState().splitGroup();
        openPreviewNode('node-2', { transient: false });
        root?.render(
          <PreviewWorkspacePanel isFullscreen={false} isStudio={false} />,
        );
      });

      expect(usePreviewWorkspaceStore.getState().workspace.groups).toHaveLength(
        2,
      );
      expect(
        container?.querySelectorAll('[data-preview-group-id]'),
      ).toHaveLength(1);
      expect(container?.querySelectorAll('[role="tab"]')).toHaveLength(2);
      const tabPanel = container?.querySelector('[role="tabpanel"]');
      expect(tabPanel?.classList.contains('min-w-0')).toBe(true);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: previousInnerWidth,
      });
    }
  });

  it('renders a labeled Topics button in CanvasHeader mobileBar with aria-expanded state', () => {
    const onToggle = vi.fn();

    act(() => {
      root?.render(
        <CanvasHeader isCollapsed onToggle={onToggle} mobileBar>
          <span>My Space</span>
        </CanvasHeader>,
      );
    });

    const toggle = container?.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-studio-drawer-toggle"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.textContent).toContain('Topics');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      toggle?.click();
    });
    expect(onToggle).toHaveBeenCalledOnce();

    act(() => {
      root?.render(
        <CanvasHeader isCollapsed={false} onToggle={onToggle} mobileBar>
          <span>My Space</span>
        </CanvasHeader>,
      );
    });

    expect(
      container
        ?.querySelector('[data-testid="mobile-studio-drawer-toggle"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('clears Workspace A primary canvas on Workspace switch so unbound Studio New Note targets Workspace B', async () => {
    vi.spyOn(canvasApi, 'getCanvas').mockImplementation(async (id) => ({
      canvasId: id,
      title: id === 'space-b' ? 'Workspace B Space' : 'Workspace A Space',
      version: 1,
      access: { write: true, manage: true },
      state: { nodes: [], edges: [] },
    }));
    vi.spyOn(canvasApi, 'postCanvasExecute').mockResolvedValue({
      toVersion: 2,
      deltas: [],
      basis: '1:test',
    } as unknown as Awaited<ReturnType<typeof canvasApi.postCanvasExecute>>);

    // 1. Workspace A is active with Space A loaded in canvasStore.
    useWorkspaceStore.setState({
      workspaceId: 'ws-a',
      spaceTitles: { 'space-a': 'Workspace A Space' },
      spaceTitlesStatus: 'ready',
    });
    useCanvasStore.setState({
      canvasId: 'space-a',
      nodes: [
        {
          id: 'node-a',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Note A', content: 'From A' },
        },
      ],
      edges: [],
    });
    expect(useCanvasStore.getState().canvasWorkspaceId).toBe('ws-a');

    // 2. Switch to Workspace B (`changeWorkspace` clears identity with
    // `isSyncing: true` and emits `workspace-changed` once B is ready).
    act(() => {
      useWorkspaceStore.setState({
        workspaceId: null,
        workspacePath: null,
        isSyncing: true,
        spaceTitles: {},
        spaceTitlesStatus: 'idle',
      });
    });
    expect(useCanvasStore.getState().canvasId).toBe('');
    expect(useCanvasStore.getState().canvasWorkspaceId).toBeNull();

    // Even if a stale primary canvasId were still present from Workspace A,
    // `resolveWorkspaceScopedCanvasId` rejects mismatched Workspace ownership
    // and `workspace-changed` clears it.
    useCanvasStore.getState()._setStateRaw({
      canvasId: 'space-a',
      canvasWorkspaceId: 'ws-a',
    });
    act(() => {
      useWorkspaceStore.setState({
        workspaceId: 'ws-b',
        isSyncing: false,
        spaceTitles: { 'space-b': 'Workspace B Space' },
        spaceTitlesStatus: 'ready',
      });
      usePreviewWorkspaceStore.setState({
        canvasId: '',
        workspace: createEmptyWorkspace(),
      });
    });
    expect(
      resolveWorkspaceScopedCanvasId(useCanvasStore.getState(), 'ws-b'),
    ).toBe('');
    act(() => {
      window.dispatchEvent(new Event('workspace-changed'));
    });
    expect(useCanvasStore.getState().canvasId).toBe('');
    expect(useCanvasStore.getState().canvasWorkspaceId).toBeNull();

    await act(async () => {
      root?.render(<PreviewWorkspacePanel isFullscreen isStudio />);
    });

    const newNoteBtn = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(
        '[data-testid="studio-empty-state"] button',
      ) ?? [],
    ).find((button) => button.textContent?.includes('New Note'));
    expect(newNoteBtn).toBeDefined();

    await act(async () => {
      newNoteBtn?.click();
    });

    // Wait for Space B hydration + Note creation in Workspace B's Space.
    await vi.waitFor(() => {
      const tabs = Object.values(
        usePreviewWorkspaceStore.getState().workspace.tabs,
      );
      expect(tabs).toHaveLength(1);
      expect(tabs[0]?.target.canvasId).toBe('space-b');
    });
    expect(canvasApi.getCanvas).toHaveBeenCalledWith('space-b');
    expect(canvasApi.getCanvas).not.toHaveBeenCalledWith('space-a');
  });
});
