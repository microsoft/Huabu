// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { CanvasTopicsPanel } from './index';

import type { WorkspaceActiveAgentSpace } from '@huabu/shared';
import type { Edge, Node } from '@xyflow/react';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  remoteSpaces: [] as WorkspaceActiveAgentSpace[],
}));

vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div role="status" />,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('./useWorkspaceActiveAgents', () => ({
  useWorkspaceActiveAgents: () => mocks.remoteSpaces,
}));
vi.mock('@/components/Panels/CanvasLayerPanel/LayerNodeIcon', () => ({
  LayerNodeIcon: ({ node }: { node: { type?: string } }) => (
    <span data-testid={`icon-${node.type ?? 'unknown'}`} />
  ),
}));
vi.mock('@/components/Panels/CanvasLayerPanel/CanvasSearchInput', () => ({
  CanvasSearchInput: () => <div data-testid="mock-search-input" />,
}));
vi.mock('@/components/Panels/CanvasLayerPanel/CanvasSearchResults', () => ({
  CanvasSearchResults: () => null,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('CanvasTopicsPanel', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mocks.navigate.mockReset();
    mocks.remoteSpaces = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      worldCanvasId: 'world-1',
      spaceTitles: {},
    });
    usePreviewWorkspaceStore.setState({
      canvasId: 'space-1',
      workspace: createEmptyWorkspace(),
    });
    usePanelStore.setState({
      leftMode: 'topics',
      isLeftCollapsed: false,
      isRightCollapsed: true,
      isPreviewFullscreen: true,
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it('renders topic clusters, standalone Agents, and unclustered nodes and opens previews on click', () => {
    const nodes: Node[] = [
      {
        id: 'node-q1',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'Cluster Thread', content: 'Discuss architecture' },
      },
      {
        id: 'node-n1',
        type: 'note',
        position: { x: 400, y: 0 },
        data: { label: 'Design Spec', content: '# Spec' },
      },
      {
        id: 'node-q-solo',
        type: 'question',
        position: { x: 0, y: 500 },
        data: { label: 'Solo Agent', content: 'Standalone ask' },
      },
      {
        id: 'node-n-solo',
        type: 'note',
        position: { x: 500, y: 500 },
        data: { label: 'Loose Scratchpad', content: 'Unconnected note' },
      },
    ];
    const edges: Edge[] = [{ id: 'e1', source: 'node-q1', target: 'node-n1' }];
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes,
      edges,
    });

    const previousInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 375,
    });

    try {
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });

      const text = container?.textContent ?? '';
      expect(text).toContain('Cluster Thread');
      expect(text).toContain('Design Spec');
      expect(text).toContain('Solo Agent');
      expect(text).toContain('Loose Scratchpad');

      const rows = Array.from(
        container?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
      );
      const specRow = rows.find((el) =>
        el.textContent?.includes('Design Spec'),
      );
      expect(specRow).toBeDefined();

      act(() => {
        specRow?.click();
      });

      const openTabs = Object.values(
        usePreviewWorkspaceStore.getState().workspace.tabs,
      );
      expect(openTabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: expect.objectContaining({
              kind: 'node',
              nodeId: 'node-n1',
            }),
          }),
        ]),
      );
      // On < 768px mobile Studio, opening a preview auto-closes the left overlay drawer.
      expect(usePanelStore.getState().isLeftCollapsed).toBe(true);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: previousInnerWidth,
      });
    }
  });

  it('keeps an unread Topic cluster latched in place while its Preview tab stays active, then re-sorts when switching away', () => {
    const baseNodes: Node[] = [
      // Lower z-order cluster, but unread -> sorts first!
      {
        id: 'frame-unread',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Unread Topic' },
      },
      {
        id: 'node-q-unread',
        type: 'question',
        parentId: 'frame-unread',
        position: { x: 20, y: 20 },
        data: {
          label: 'Unread Agent',
          threadId: 'thread-unread',
          status: 'done',
          viewed: false,
          lastActivityAt: 100,
        },
      },
      // Higher z-order cluster, already viewed -> sorts second
      {
        id: 'frame-idle',
        type: 'frame',
        position: { x: 400, y: 0 },
        data: { label: 'Idle Topic' },
      },
      {
        id: 'node-n-idle',
        type: 'note',
        parentId: 'frame-idle',
        position: { x: 420, y: 20 },
        data: { label: 'Idle Note', content: 'Hello', lastActivityAt: 500 },
      },
    ];
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: baseNodes,
      edges: [],
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    const sectionIds = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-section-topic:"]',
        ) ?? [],
      ).map((el) => el.dataset.testid);

    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-unread',
      'topic-section-topic:frame-idle',
    ]);

    // Click 'Unread Agent' -> opens Preview tab; server/store flips viewed: true.
    const unreadRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-q-unread"]',
    );
    act(() => {
      unreadRow?.click();
      useCanvasStore.setState({
        nodes: baseNodes.map((n) =>
          n.id === 'node-q-unread'
            ? { ...n, data: { ...n.data, viewed: true } }
            : n,
        ),
      });
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    // While 'node-q-unread' remains the active Preview tab, 'Unread Topic' stays latched on top!
    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-unread',
      'topic-section-topic:frame-idle',
    ]);

    // Switch active Preview tab to 'Idle Note' -> latch releases and 'Idle Topic' (newer activity / z-order) moves to top!
    const idleRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-n-idle"]',
    );
    act(() => {
      idleRow?.click();
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-idle',
      'topic-section-topic:frame-unread',
    ]);
  });

  it('renders Other Spaces at the top when remote Spaces have active Agents, opens cross-Space Preview on click, and jumps to Space via action button', () => {
    mocks.remoteSpaces = [
      {
        canvasId: 'space-2',
        title: 'API Refactor',
        updatedAt: 1000,
        agents: [
          {
            nodeId: 'remote-q1',
            threadId: 'remote-t1',
            title: '🟣 #526 · Space move warning',
            status: 'approval',
            lastActivityAt: 950,
          },
        ],
      },
    ];
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: [],
      edges: [],
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    const otherSection = container?.querySelector(
      '[data-testid="topic-section-other-spaces"]',
    );
    expect(otherSection).not.toBeNull();
    expect(otherSection?.textContent).toContain('Other Spaces (1)');
    expect(otherSection?.textContent).toContain('🟣 #526 · Space move warning');
    expect(otherSection?.textContent).toContain('API Refactor');

    const remoteRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-remote-agent-space-2-remote-q1"]',
    );
    act(() => {
      remoteRow?.click();
    });

    const openTabs = Object.values(
      usePreviewWorkspaceStore.getState().workspace.tabs,
    );
    expect(openTabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: {
            kind: 'conversation',
            canvasId: 'space-2',
            nodeId: 'remote-q1',
            threadId: 'remote-t1',
          },
        }),
      ]),
    );

    const openSpaceBtn = container?.querySelector<HTMLElement>(
      '[data-testid="topic-open-space-space-2-remote-q1"]',
    );
    act(() => {
      openSpaceBtn?.click();
    });
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.stringMatching(/^\/(canvas|studio)\/space-2$/),
      expect.objectContaining({
        state: { returnToSpace: 'space-1', workspaceId: 'ws-1' },
      }),
    );
  });
});
