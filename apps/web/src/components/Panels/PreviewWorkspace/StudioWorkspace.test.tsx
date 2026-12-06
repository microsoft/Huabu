// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import { PreviewWorkspacePanel } from './PreviewWorkspacePanel';

import type * as RemoteOwner from '@/store/remoteConversationOwner';
import type { Node } from '@xyflow/react';

const navigateMock = vi.fn();
vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
}));
vi.mock('@/store/remoteConversationOwner', async (original) => ({
  ...(await original<typeof RemoteOwner>()),
  subscribeConversationOwner: () => () => {},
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
  });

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
});
