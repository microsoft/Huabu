// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { useHiddenSpacesStore } from '@/store/hiddenSpacesStore';
import { useLayerFilterStore } from '@/store/layerFilterStore';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import {
  selectActiveTab,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { registerAppNavigate } from '@/utils/appNavigation';
import { readChatNodesDragData } from '@/utils/io/chatNodeDrop';

import { useSidebarSelectionStore } from '../sidebarMultiSelection';
import { StudioTopicProximity } from './studioTopicGeometry';

import { CanvasTopicsPanel } from './index';

import type * as CanvasApi from '@/api/canvas';
import type * as ToastModule from '@/components/Common/Toast';
import type { WorkspaceActiveAgentSpace } from '@huabu/shared';
import type { Edge, Node } from '@xyflow/react';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/studio',
  remoteSpaces: [] as WorkspaceActiveAgentSpace[],
  getCanvas: vi.fn(),
  toast: vi.fn(),
  disconnectSpaceSync: vi.fn(),
  subscribeCanvasSync: vi.fn<(canvasId: string) => () => void>(),
}));

vi.mock('@/components/Common/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof ToastModule>()),
  toast: mocks.toast,
}));
vi.mock('@/api/canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof CanvasApi>();
  return {
    ...actual,
    getCanvas: (...args: unknown[]) => mocks.getCanvas(...args),
  };
});
vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: mocks.subscribeCanvasSync,
}));
vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div role="status" />,
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: mocks.pathname }),
}));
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
    mocks.pathname = '/studio';
    mocks.toast.mockReset();
    mocks.getCanvas.mockReset();
    mocks.getCanvas.mockImplementation(async (id: string) => ({
      id,
      title: `Loaded ${id}`,
      state: {
        nodes: [],
        edges: [],
      },
      version: 1,
      basis: null,
      contentPosition: null,
      access: { read: true, write: true, admin: true },
    }));
    registerAppNavigate(mocks.navigate);
    mocks.remoteSpaces = [];
    window.localStorage.removeItem('huabu:topics:otherSpacesIdleLimit');
    window.localStorage.removeItem('huabu.hiddenSpaces.ws-1');
    window.localStorage.removeItem('huabu.studioWorkspace.ws-1');
    useSpaceDocumentStore.getState().resetAll();
    mocks.disconnectSpaceSync.mockClear();
    mocks.subscribeCanvasSync
      .mockReset()
      .mockReturnValue(mocks.disconnectSpaceSync);
    useHiddenSpacesStore.setState({
      workspaceScope: 'ws-1',
      hiddenCanvasIds: [],
      showHiddenSpaces: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useCanvasStore.setState({
      canvasAccess: null,
      moveSelectionDialogOpen: false,
      moveSelectionTargetIds: null,
    });
    useLayerFilterStore.getState().resetFilters();
    useSearchStore.setState({ query: '', nodeTypes: [] });
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      spaceTitles: {},
      spaceSummaries: {},
    });
    usePreviewWorkspaceStore.setState({
      canvasId: 'space-1',
      workspace: createEmptyWorkspace(),
    });
    usePanelStore.setState({
      isStudio: false,
      leftMode: 'topics',
      isLeftCollapsed: false,
      isRightCollapsed: true,
      isPreviewFullscreen: true,
    });
    useSidebarSelectionStore.getState().clearSelection();
  });

  afterEach(() => {
    useSidebarSelectionStore.getState().clearSelection();
    useSpaceDocumentStore.getState().resetAll();
    registerAppNavigate(null);
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it('keeps only Agent roots with collapsed, shared, all-type attachments without regrouping or changing Active', async () => {
    const distance = vi.spyOn(StudioTopicProximity.prototype, 'updateSteps');
    const nodes: Node[] = [
      {
        id: 'task',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Task' },
      },
      {
        id: 'a',
        type: 'question',
        parentId: 'task',
        position: { x: 0, y: 0 },
        data: { label: 'A', threadId: 'ta', lastActivityAt: 200 },
      },
      {
        id: 'b',
        type: 'question',
        position: { x: 3000, y: 0 },
        data: { label: 'B', threadId: 'tb', lastActivityAt: 100 },
      },
      {
        id: 'c',
        type: 'question',
        position: { x: 6000, y: 0 },
        data: { label: 'C', threadId: 'tc' },
      },
      {
        id: 'shared',
        type: 'note',
        position: { x: 9000, y: 0 },
        data: {
          label: 'Shared',
          content: 'Shared resource',
          agentSources: [
            { threadId: 'ta', kind: 'create', at: 1 },
            { threadId: 'tb', kind: 'update', at: 2 },
          ],
        },
      },
      {
        id: 'ink',
        type: 'sketch',
        position: { x: 9000, y: 500 },
        data: { label: 'Ink' },
      },
      {
        id: 'loose',
        type: 'note',
        position: { x: 12_000, y: 0 },
        data: { label: 'Loose' },
      },
      {
        id: 'static',
        type: 'frame',
        position: { x: 15_000, y: 0 },
        data: { label: 'Static' },
      },
      {
        id: 'static-note',
        type: 'note',
        parentId: 'static',
        position: { x: 0, y: 0 },
        data: { label: 'Static note' },
      },
    ];
    const edges: Edge[] = [{ id: 'ink-source', source: 'ink', target: 'a' }];
    usePanelStore.setState({ isStudio: true, isRightCollapsed: false });
    useCanvasStore.setState({ canvasId: 'space-1', nodes, edges });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const rows = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>('[data-topic-row]') ?? [],
      );
    const ids = () =>
      rows().map((row) => row.dataset.testid?.replace('topic-node-', ''));
    const agent = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-testid="topic-node-${id}"]`);
    const sectionIds = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-section-topic:"]',
        ) ?? [],
      ).map((row) => row.dataset.testid);
    const active = () =>
      container?.querySelector('[data-testid="studio-active-agents"]')
        ?.textContent;
    const originalSections = sectionIds();
    const originalActive = active();
    const originalWork = distance.mock.calls.length;
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('true');
    expect(agent('ink')).toBeNull();
    expect(agent('loose')).not.toBeNull();

    act(() => useLayerFilterStore.getState().toggleKey('question'));
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(sectionIds()).toEqual(['topic-section-topic:task']);
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('false');
    expect(agent('b')?.getAttribute('aria-expanded')).toBe('false');
    expect(active()).toBe(originalActive);
    expect(useSearchStore.getState().nodeTypes).toEqual(['question']);
    act(() => {
      agent('a')?.focus();
      agent('a')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(ids()).toEqual(['a', 'shared', 'ink', 'b', 'c']);
    act(() =>
      agent('b')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      ),
    );
    expect(ids()).toEqual(['a', 'shared', 'ink', 'b', 'shared', 'c']);
    const shared = rows().filter(
      (row) => row.dataset.testid === 'topic-node-shared',
    );
    expect(shared[0].dataset.topicRow).not.toBe(shared[1].dataset.topicRow);
    act(() => {
      shared[0].click();
      shared[1].focus();
      shared[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    act(() => {
      agent('c')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, shiftKey: true }),
      );
    });
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
      'shared',
      'c',
    ]);
    expect(
      Object.values(usePreviewWorkspaceStore.getState().workspace.tabs).filter(
        (tab) => tab.target.kind === 'node' && tab.target.nodeId === 'shared',
      ),
    ).toHaveLength(1);
    act(() => {
      agent('ink')?.focus();
      agent('ink')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(agent('a'));
    act(() =>
      agent('a')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      ),
    );
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('false');
    expect(distance.mock.calls.length).toBe(originalWork);

    act(() => useSearchStore.setState({ query: 'Agent' }));
    expect(rows()).toEqual([]);
    expect(useSearchStore.getState().nodeTypes).toEqual(['question']);
    act(() => useSearchStore.setState({ query: '' }));
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('false');
    expect(agent('b')?.getAttribute('aria-expanded')).toBe('true');
    const resumedWork = distance.mock.calls.length;
    act(() => useLayerFilterStore.getState().toggleKey('note'));
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('true');
    expect(agent('ink')).toBeNull();
    expect(agent('loose')).not.toBeNull();
    act(() => useLayerFilterStore.getState().toggleKey('note'));
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('false');
    expect(agent('b')?.getAttribute('aria-expanded')).toBe('true');
    act(() => useLayerFilterStore.getState().resetFilters());
    expect(sectionIds()).toEqual(originalSections);
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('true');
    expect(distance.mock.calls.length).toBe(resumedWork);
    expect(useCanvasStore.getState().nodes).toEqual(nodes);
    expect(useCanvasStore.getState().edges).toEqual(edges);
    distance.mockRestore();
  });

  it('restores focus when Agent filtering removes a row but leaves toolbar focus alone', async () => {
    usePanelStore.setState({ isStudio: true, isRightCollapsed: false });
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: [
        {
          id: 'loose',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Loose' },
        },
      ],
      edges: [],
    });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const note = () =>
      container?.querySelector<HTMLElement>('[data-testid="topic-node-loose"]');
    act(() => {
      note()?.focus();
      useLayerFilterStore.getState().toggleKey('question');
    });
    expect(document.activeElement?.getAttribute('data-topic-space')).toBe(
      'space-1',
    );
    act(() => useLayerFilterStore.getState().resetFilters());
    const toolbar = container?.querySelector<HTMLElement>(
      '[data-layer-filter-bar] button',
    );
    expect(toolbar).not.toBeNull();
    act(() => {
      note()?.focus();
      toolbar?.focus();
      useLayerFilterStore.getState().toggleKey('question');
    });
    expect(document.activeElement).toBe(toolbar);
  });

  it('offers the Agent filter from remote summaries without eagerly loading collapsed Spaces', async () => {
    usePanelStore.setState({ isStudio: true, isRightCollapsed: false });
    useCanvasStore.setState({ canvasId: '', nodes: [], edges: [] });
    useWorkspaceStore.setState({ spaceTitles: { remote: 'Remote' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1');
    useHiddenSpacesStore.setState({
      hiddenCanvasIds: ['remote'],
      showHiddenSpaces: true,
    });
    mocks.remoteSpaces = [
      {
        canvasId: 'remote',
        title: 'Remote',
        updatedAt: 1,
        agents: [
          {
            nodeId: 'remote-agent',
            threadId: 'tr',
            title: 'Remote Agent',
            status: 'idle',
            lastActivityAt: 1,
          },
        ],
      },
    ];
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const filterMenu = container?.querySelector<HTMLElement>(
      '[data-layer-filter-chips] button',
    );
    expect(filterMenu).not.toBeNull();
    await act(async () => filterMenu?.click());
    const agentFilter = document.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]',
    );
    expect(agentFilter?.textContent).toContain('Agent');
    act(() => agentFilter?.click());
    expect(useLayerFilterStore.getState().selectedKeys).toEqual(
      new Set(['question']),
    );
    expect(mocks.getCanvas).not.toHaveBeenCalled();
    expect(
      container?.querySelector('[data-testid="topic-space-remote"]'),
    ).not.toBeNull();
    expect(
      container
        ?.querySelector('[data-testid="topic-space-remote"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it('refreshes participation attachments across Topics without distance work or stale source references', async () => {
    const distance = vi.spyOn(StudioTopicProximity.prototype, 'updateSteps');
    const sources = [
      { threadId: 'ta', kind: 'create', at: 1 },
      { threadId: 'tb', kind: 'update', at: 2 },
    ];
    const nodes: Node[] = [
      {
        id: 'a',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'A', threadId: 'ta' },
      },
      {
        id: 'b',
        type: 'question',
        position: { x: 3000, y: 0 },
        data: { label: 'B', threadId: 'tb' },
      },
      {
        id: 'n',
        type: 'note',
        position: { x: 6000, y: 0 },
        data: { label: 'Note' },
      },
    ];
    usePanelStore.setState({ isStudio: true, isRightCollapsed: false });
    useCanvasStore.setState({ canvasId: 'space-1', nodes, edges: [] });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const referenceCount = () =>
      container?.querySelectorAll('[data-testid="topic-node-n"]').length;
    const agent = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-testid="topic-node-${id}"]`);
    const updateSources = (agentSources: typeof sources) => {
      act(() =>
        useCanvasStore.setState({
          nodes: useCanvasStore
            .getState()
            .nodes.map((node) =>
              node.id === 'n'
                ? { ...node, data: { ...node.data, agentSources } }
                : node,
            ),
        }),
      );
    };
    const initialWork = distance.mock.calls.length;
    expect(initialWork).toBe(1);
    updateSources(sources);
    expect(referenceCount()).toBe(2);
    expect(agent('a')?.getAttribute('aria-expanded')).toBe('true');
    expect(agent('b')?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container?.querySelector('[data-testid="topic-section-unclustered"]'),
    ).toBeNull();
    expect(
      container?.querySelector('[data-testid^="topic-section-topic:"]'),
    ).toBeNull();
    updateSources(
      [...sources]
        .reverse()
        .map((source) => ({ ...source, at: 10, turn: 'new-turn' })),
    );
    expect(referenceCount()).toBe(2);
    act(() =>
      useCanvasStore.setState({
        nodes: useCanvasStore
          .getState()
          .nodes.map((node) =>
            node.id === 'b'
              ? { ...node, data: { ...node.data, threadId: 'replacement' } }
              : node,
          ),
      }),
    );
    expect(referenceCount()).toBe(1);
    expect(agent('b')?.getAttribute('aria-expanded')).toBeNull();
    updateSources(
      sources.map((source) =>
        source.threadId === 'tb'
          ? { ...source, threadId: 'replacement' }
          : source,
      ),
    );
    expect(referenceCount()).toBe(2);
    act(() =>
      useCanvasStore.setState({
        edges: [{ id: 'explicit', source: 'n', target: 'a' }],
      }),
    );
    updateSources([{ threadId: 'replacement', kind: 'update', at: 3 }]);
    expect(referenceCount()).toBe(2);
    act(() => useCanvasStore.setState({ edges: [] }));
    expect(referenceCount()).toBe(1);
    expect(agent('a')?.getAttribute('aria-expanded')).toBeNull();
    updateSources([]);
    expect(referenceCount()).toBe(1);
    expect(agent('b')?.getAttribute('aria-expanded')).toBeNull();
    expect(
      container?.querySelector('[data-testid="topic-section-unclustered"]'),
    ).not.toBeNull();
    expect(distance.mock.calls.length).toBe(initialWork);
    expect(useCanvasStore.getState().edges).toEqual([]);
    expect(
      useCanvasStore
        .getState()
        .nodes.some((node) => node.selected || node.parentId),
    ).toBe(false);
    distance.mockRestore();
  });

  it('expands shared direct attachments in spatial order and refreshes without reopening the Space', async () => {
    const nodes: Node[] = [
      {
        id: 'a',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'Agent A', threadId: 'ta', lastActivityAt: 200 },
      },
      {
        id: 'b',
        type: 'question',
        position: { x: 1000, y: 0 },
        data: { label: 'Agent B', threadId: 'tb', lastActivityAt: 100 },
      },
      {
        id: 'shared',
        type: 'note',
        position: { x: 0, y: 100 },
        data: { label: 'Shared', content: 'Shared content' },
      },
      {
        id: 'other',
        type: 'note',
        position: { x: 0, y: 200 },
        data: { label: 'Other', content: 'Other content' },
      },
    ];
    const edges: Edge[] = [
      { id: 'a-shared', source: 'a', target: 'shared' },
      { id: 'b-shared', source: 'shared', target: 'b' },
      { id: 'a-other', source: 'a', target: 'other' },
    ];
    usePanelStore.setState({ isStudio: true, isRightCollapsed: false });
    useCanvasStore.setState({ canvasId: 'space-1', nodes, edges });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const rows = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>('[data-topic-row]') ?? [],
      );
    const ids = () =>
      rows().map((row) => row.dataset.testid?.replace('topic-node-', ''));
    expect(ids()).toEqual(['a', 'shared', 'other', 'b', 'shared']);
    const shared = rows().filter(
      (row) => row.dataset.testid === 'topic-node-shared',
    );
    expect(shared[0].dataset.topicRow).not.toBe(shared[1].dataset.topicRow);
    act(() => {
      shared[1].focus();
      shared[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(document.activeElement?.getAttribute('data-testid')).toBe(
      'topic-node-b',
    );
    act(() => {
      rows()[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    expect(ids()).toEqual(['a', 'b', 'shared']);
    act(() => {
      rows()[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
      shared[1].click();
    });
    expect(ids()).toEqual(['a', 'shared', 'other', 'b', 'shared']);
    act(() => {
      rows()[4].click();
      rows()[2].dispatchEvent(
        new MouseEvent('click', { bubbles: true, shiftKey: true }),
      );
    });
    expect(new Set(useSidebarSelectionStore.getState().selectedIds)).toEqual(
      new Set(['other', 'b', 'shared']),
    );
    act(() => rows()[1].click());
    expect(
      Object.values(usePreviewWorkspaceStore.getState().workspace.tabs).filter(
        (tab) => tab.target.kind === 'node' && tab.target.nodeId === 'shared',
      ),
    ).toHaveLength(1);
    act(() => {
      useCanvasStore.setState({
        nodes: nodes.map((node) =>
          node.id === 'other' ? { ...node, position: { x: 0, y: 50 } } : node,
        ),
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(ids()).toEqual(['a', 'other', 'shared', 'b', 'shared']);
    act(() => {
      rows()
        .find((row) => row.dataset.testid === 'topic-node-b')
        ?.focus();
      useCanvasStore.setState({
        edges: edges.filter((edge) => edge.id !== 'b-shared'),
      });
    });
    expect(ids().filter((id) => id === 'shared')).toHaveLength(1);
    expect(
      rows()
        .find((row) => row.dataset.testid === 'topic-node-b')
        ?.getAttribute('aria-expanded'),
    ).toBeNull();
    expect(document.activeElement?.getAttribute('data-testid')).toBe(
      'topic-node-b',
    );
    expect(useCanvasStore.getState().nodes.some((node) => node.selected)).toBe(
      false,
    );
    expect(
      useCanvasStore.getState().nodes.every((node) => !node.parentId),
    ).toBe(true);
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

  describe('a node row behaves like its Layers row', () => {
    const tryRename = vi.fn();

    function renderNodeRow() {
      tryRename.mockReset();
      tryRename.mockResolvedValue(true);
      useCanvasStore.setState({
        canvasId: 'space-1',
        nodes: [
          {
            id: 'node-n1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Design Spec', content: '# Spec' },
          },
        ] as Node[],
        edges: [],
        tryRename,
      });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
      const row = container?.querySelector<HTMLElement>(
        '[data-testid="topic-node-node-n1"]',
      );
      if (!row) throw new Error('Missing node row');
      return row;
    }
    const tabs = () =>
      Object.values(usePreviewWorkspaceStore.getState().workspace.tabs);

    it('opens a transient Preview on a click and keeps it on a double-click', () => {
      const row = renderNodeRow();

      act(() => row.click());
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0].transient).toBe(true);

      act(() => {
        row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0].transient).toBeFalsy();
      // A double-click does not start a rename here either.
      expect(container?.querySelector('input[name="layer-name"]')).toBeNull();
    });

    it('renames on F2 through the node label', async () => {
      const row = renameRow(renderNodeRow());
      const input = container?.querySelector<HTMLInputElement>(
        'input[name="layer-name"]',
      );
      if (!input) throw new Error('F2 did not open the rename field');
      expect(row.getAttribute('aria-keyshortcuts')).toBe('F2');

      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(input, 'Renamed Spec');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      await act(async () => {});

      expect(tryRename).toHaveBeenCalledExactlyOnceWith(
        'node',
        'node-n1',
        'Renamed Spec',
      );
    });

    function renameRow(row: HTMLElement) {
      act(() => {
        row.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'F2', bubbles: true }),
        );
      });
      return row;
    }
  });

  it('keeps an opened unread Topic latched in exact row position while active, then places it at the top of the MRU tier below remaining unread Topics on tab switch', () => {
    const baseNodes: Node[] = [
      // Unread Topic A (newer unread -> row 1)
      {
        id: 'frame-unread-a',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Unread Topic A' },
      },
      {
        id: 'node-q-unread-a',
        type: 'question',
        parentId: 'frame-unread-a',
        position: { x: 20, y: 20 },
        data: {
          label: 'Unread Agent A',
          threadId: 'thread-unread-a',
          status: 'done',
          viewed: false,
          lastActivityAt: 900,
        },
      },
      // Unread Topic B (older unread -> row 2)
      {
        id: 'frame-unread-b',
        type: 'frame',
        position: { x: 200, y: 0 },
        data: { label: 'Unread Topic B' },
      },
      {
        id: 'node-q-unread-b',
        type: 'question',
        parentId: 'frame-unread-b',
        position: { x: 220, y: 20 },
        data: {
          label: 'Unread Agent B',
          threadId: 'thread-unread-b',
          status: 'done',
          viewed: false,
          lastActivityAt: 200,
        },
      },
      // Unread Topic C (oldest unread -> row 3)
      {
        id: 'frame-unread-c',
        type: 'frame',
        position: { x: 300, y: 0 },
        data: { label: 'Unread Topic C' },
      },
      {
        id: 'node-q-unread-c',
        type: 'question',
        parentId: 'frame-unread-c',
        position: { x: 320, y: 20 },
        data: {
          label: 'Unread Agent C',
          threadId: 'thread-unread-c',
          status: 'done',
          viewed: false,
          lastActivityAt: 100,
        },
      },
      // Previously viewed Topic with high historical lastActivityAt (Tier 2 -> row 4)
      {
        id: 'frame-recent',
        type: 'frame',
        position: { x: 400, y: 0 },
        data: { label: 'Recent Topic' },
      },
      {
        id: 'node-q-recent',
        type: 'question',
        parentId: 'frame-recent',
        position: { x: 420, y: 20 },
        data: {
          label: 'Recent Agent',
          threadId: 'thread-recent',
          status: 'done',
          viewed: true,
          lastActivityAt: 950,
        },
      },
      // Static Topic without Agent activity (Tier 3 -> row 4)
      {
        id: 'frame-static',
        type: 'frame',
        position: { x: 600, y: 0 },
        data: { label: 'Static Topic' },
      },
      {
        id: 'node-n-static',
        type: 'note',
        parentId: 'frame-static',
        position: { x: 620, y: 20 },
        data: { label: 'Static Note', content: 'Reference' },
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
      'topic-section-topic:frame-unread-a',
      'topic-section-topic:frame-unread-b',
      'topic-section-topic:frame-unread-c',
      'topic-section-topic:frame-recent',
      'topic-section-topic:frame-static',
    ]);

    // Click 'Unread Agent B' (row 2) -> viewed flips to true.
    // Dual latch keeps it at row 2 (neither jumping above Unread A nor dropping below Unread C).
    const unreadBRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-q-unread-b"]',
    );
    act(() => {
      unreadBRow?.click();
      useCanvasStore.setState({
        nodes: baseNodes.map((n) =>
          n.id === 'node-q-unread-b'
            ? { ...n, data: { ...n.data, viewed: true } }
            : n,
        ),
      });
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-unread-a',
      'topic-section-topic:frame-unread-b',
      'topic-section-topic:frame-unread-c',
      'topic-section-topic:frame-recent',
      'topic-section-topic:frame-static',
    ]);

    // Switch active Preview tab to 'Static Note' -> latch releases and
    // 'Unread Topic B' settles into Tier 2 right below remaining unreads (A, C)
    // and ABOVE 'Recent Topic' (even though Recent had higher raw lastActivityAt 950)!
    const staticRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-n-static"]',
    );
    act(() => {
      staticRow?.click();
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-unread-a',
      'topic-section-topic:frame-unread-c',
      'topic-section-topic:frame-unread-b',
      'topic-section-topic:frame-recent',
      'topic-section-topic:frame-static',
    ]);

    // Now read 'Unread Agent C' (raw lastActivityAt 100 < Unread B's 200) and switch away ->
    // 'Unread Topic C' (viewed more recently) lands above 'Unread Topic B' in Tier 2!
    const unreadCRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-q-unread-c"]',
    );
    act(() => {
      unreadCRow?.click();
      useCanvasStore.setState({
        nodes: useCanvasStore
          .getState()
          .nodes.map((n) =>
            n.id === 'node-q-unread-c'
              ? { ...n, data: { ...n.data, viewed: true } }
              : n,
          ),
      });
    });
    act(() => {
      staticRow?.click();
      root?.render(<CanvasTopicsPanel />);
    });

    expect(sectionIds()).toEqual([
      'topic-section-topic:frame-unread-a',
      'topic-section-topic:frame-unread-c',
      'topic-section-topic:frame-unread-b',
      'topic-section-topic:frame-recent',
      'topic-section-topic:frame-static',
    ]);
  });

  it('retains active and viewed standalone Coordinator Agents in the working MRU queue, keeps static Questions in Standalone Agents, and auto-collapses prompt/skill Frames by default', () => {
    const makeNodes = (
      coord2Data: Record<string, unknown>,
    ): Array<ReturnType<typeof useCanvasStore.getState>['nodes'][number]> => [
      {
        id: 'frame-prompt',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: {
          label: 'prompt: issue tracking coordinator',
          labelSource: 'user',
        },
      },
      {
        id: 'note-prompt',
        type: 'note',
        parentId: 'frame-prompt',
        position: { x: 10, y: 10 },
        data: { label: 'Prompt Instructions' },
      },
      {
        id: 'frame-skill',
        type: 'frame',
        position: { x: 250, y: 0 },
        data: {
          label: 'skill: issue fixing',
          labelSource: 'user',
        },
      },
      {
        id: 'note-skill',
        type: 'note',
        parentId: 'frame-skill',
        position: { x: 260, y: 10 },
        data: { label: 'Safety Contract' },
      },
      {
        id: 'frame-issues',
        type: 'frame',
        position: { x: 0, y: 200 },
        data: { label: 'Issues' },
      },
      {
        id: 'node-issue-idle',
        type: 'question',
        parentId: 'frame-issues',
        position: { x: 10, y: 10 },
        data: {
          label: '🚀 #531 · Studio view',
          threadId: 'thread-531',
          status: 'done',
          viewed: true,
          lastActivityAt: 900,
        },
      },
      {
        id: 'coord-1',
        type: 'question',
        position: { x: 0, y: -120 },
        data: {
          label: 'Issue Tracker Coordinator',
          threadId: 'thread-coord-1',
          status: 'done',
          viewed: true,
          lastActivityAt: 800,
        },
      },
      {
        id: 'coord-2',
        type: 'question',
        position: { x: 0, y: -60 },
        data: {
          label: 'Issue Tracker Coordinator (2)',
          threadId: 'thread-coord-2',
          ...coord2Data,
        },
      },
      {
        id: 'draft-question',
        type: 'question',
        position: { x: 0, y: -180 },
        data: {
          label: 'Static Draft Question',
        },
      },
      {
        id: 'loose-note',
        type: 'note',
        position: { x: 500, y: 500 },
        data: { label: 'Scratchpad' },
      },
    ];

    const edges = [
      { id: 'e1', source: 'frame-prompt', target: 'coord-1' },
      { id: 'e2', source: 'frame-prompt', target: 'coord-2' },
    ];

    // 1. Both Coordinators were previously active (850 and 800) so they sit in Tier 2
    // below Issues (900), while static draft-question stays in Standalone Agents (1)
    // and prompt:/skill: Frames render auto-collapsed by default!
    useCanvasStore.setState({
      nodes: makeNodes({
        status: 'done',
        viewed: true,
        lastActivityAt: 850,
      }),
      edges,
    });

    const topLevelIds = () =>
      Array.from(
        container?.querySelectorAll(
          '[role="tree"] > [data-testid^="topic-section-"], [role="tree"] > [data-testid^="topic-promoted-agent-"]',
        ) ?? [],
      ).map((el) => el.getAttribute('data-testid'));

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(topLevelIds()).toEqual([
      'topic-section-topic:frame-issues',
      'topic-promoted-agent-coord-2',
      'topic-promoted-agent-coord-1',
      'topic-section-standalone-agents',
      'topic-section-topic:frame-skill',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);
    expect(
      container?.querySelector(
        '[data-testid="topic-section-standalone-agents"]',
      )?.textContent,
    ).toContain('Agents (1)');

    // Instruction Frames default to collapsed; ordinary Topic clusters default to expanded.
    const issuesHeader = container?.querySelector<HTMLElement>(
      '[data-testid="topic-section-topic:frame-issues"] > [role="treeitem"]',
    );
    const promptHeader = container?.querySelector<HTMLElement>(
      '[data-testid="topic-section-topic:frame-prompt"] > [role="treeitem"]',
    );
    const skillHeader = container?.querySelector<HTMLElement>(
      '[data-testid="topic-section-topic:frame-skill"] > [role="treeitem"]',
    );
    expect(issuesHeader?.getAttribute('aria-expanded')).toBe('true');
    expect(promptHeader?.getAttribute('aria-expanded')).toBe('false');
    expect(skillHeader?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container?.querySelector('[data-testid="topic-node-note-prompt"]'),
    ).toBeNull();

    // Manually expanding prompt: Frame reveals its child note and persists across store updates!
    act(() => {
      promptHeader?.click();
    });
    expect(promptHeader?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container?.querySelector('[data-testid="topic-node-note-prompt"]'),
    ).not.toBeNull();

    const coord2InitialRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-coord-2"]',
    );
    act(() => {
      coord2InitialRow?.click();
    });

    // 2. Dispatch a task on Coordinator (2) -> status flips to 'running'.
    // Coordinator (2) rises to Tier 1 at the top; manual expand on prompt Frame stays intact.
    act(() => {
      useCanvasStore.setState({
        nodes: makeNodes({
          status: 'running',
          viewed: true,
          lastActivityAt: 1000,
        }),
      });
      root?.render(<CanvasTopicsPanel />);
    });

    expect(topLevelIds()).toEqual([
      'topic-promoted-agent-coord-2',
      'topic-section-topic:frame-issues',
      'topic-promoted-agent-coord-1',
      'topic-section-standalone-agents',
      'topic-section-topic:frame-skill',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);
    expect(
      container?.querySelector('[data-testid="topic-node-note-prompt"]'),
    ).not.toBeNull();

    // 3. Coordinator (2) finishes streaming while still open in Preview -> stays latched.
    act(() => {
      useCanvasStore.setState({
        nodes: makeNodes({
          status: 'done',
          viewed: true,
          lastActivityAt: 1050,
        }),
      });
      root?.render(<CanvasTopicsPanel />);
    });

    expect(topLevelIds()).toEqual([
      'topic-promoted-agent-coord-2',
      'topic-section-topic:frame-issues',
      'topic-promoted-agent-coord-1',
      'topic-section-standalone-agents',
      'topic-section-topic:frame-skill',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);

    // 4. User switches Preview tab to Issues -> latch releases, and Coordinator (2)
    // remains in Tier 2 at the top of recent items instead of dropping to Standalone Agents!
    const issueRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-issue-idle"]',
    );
    act(() => {
      issueRow?.click();
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(topLevelIds()).toEqual([
      'topic-promoted-agent-coord-2',
      'topic-section-topic:frame-issues',
      'topic-promoted-agent-coord-1',
      'topic-section-standalone-agents',
      'topic-section-topic:frame-skill',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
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

  it('resolves spacePreview titles, navigates directly on click without selecting on Canvas, and wires node & Topic cluster action menus', () => {
    useWorkspaceStore.setState({
      isReady: true,
      isSyncing: false,
      workspaceId: 'ws-1',
      spaceTitles: { 'child-space-1': 'Subspace Alpha' },
      spaceSummaries: {
        'child-space-1': {
          canvasId: 'child-space-1',
          title: 'Subspace Alpha',
          parentSpaceId: 'space-1',
          parentEntryNodeId: 'node-space-preview',
        } as never,
      },
    });
    usePanelStore.setState({ isStudio: true });
    const selectNodesSpy = vi.spyOn(useCanvasStore.getState(), 'selectNodes');

    useCanvasStore.setState({
      canvasId: 'space-1',
      canvasAccess: { canvasId: 'space-1', write: true, manage: true },
      nodes: [
        {
          id: 'frame-topic',
          type: 'frame',
          position: { x: 0, y: 0 },
          data: { label: 'Feature Cluster' },
        },
        {
          id: 'node-doc',
          type: 'note',
          parentId: 'frame-topic',
          position: { x: 20, y: 20 },
          data: { label: 'Spec Note', content: '# Spec' },
        },
        {
          id: 'node-space-preview',
          type: 'spacePreview',
          position: { x: 4000, y: 0 },
          data: { label: '', targetCanvasId: 'child-space-1' },
        },
      ],
      edges: [],
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    const shortcutRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-node-space-preview"]',
    );
    expect(shortcutRow?.textContent).toContain('Subspace Alpha');

    act(() => {
      shortcutRow?.click();
    });

    expect(selectNodesSpy).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.stringMatching(/^\/(canvas|studio)\/child-space-1$/),
    );

    // Cluster header menu -> Move to Space… targets both the Frame anchor and its child!
    const clusterSection = container?.querySelector<HTMLElement>(
      '[data-testid="topic-section-topic:frame-topic"]',
    );
    const clusterHeader =
      clusterSection?.querySelector<HTMLElement>('[role="treeitem"]');
    act(() => {
      clusterHeader?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const moveMenuItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Move to another Space'));
    expect(moveMenuItem).toBeDefined();
    act(() => {
      moveMenuItem?.click();
    });

    expect(useCanvasStore.getState().moveSelectionDialogOpen).toBe(true);
    expect(useCanvasStore.getState().moveSelectionTargetIds).toEqual([
      'frame-topic',
      'node-doc',
    ]);
    useCanvasStore.getState().setMoveSelectionDialogOpen(false);
    selectNodesSpy.mockRestore();
  });

  it('smart-collapses Other Spaces when only recent idle items exist, switches 5/10/20 limit via header menu, and retains newly viewed remote items in MRU order', () => {
    const idleAgents = Array.from({ length: 7 }, (_, i) => ({
      nodeId: `remote-idle-${i + 1}`,
      threadId: `remote-thread-${i + 1}`,
      title: `Idle Remote ${i + 1}`,
      status: 'idle' as const,
      lastActivityAt: 1000 - i * 10,
    }));
    mocks.remoteSpaces = [
      {
        canvasId: 'space-2',
        title: 'Backend Space',
        updatedAt: 1000,
        agents: idleAgents,
      },
    ];
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: [
        {
          id: 'local-note',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Local Note', content: '# Note' },
        },
      ],
      edges: [],
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    // Cold entry with only idle history: defaults to 5 items and starts collapsed!
    const otherHeader = () =>
      container?.querySelector<HTMLElement>(
        '[data-testid="topic-section-other-spaces"] > [role="treeitem"]',
      );
    expect(otherHeader()?.textContent).toContain('Other Spaces (5)');
    expect(otherHeader()?.getAttribute('aria-expanded')).toBe('false');

    // Open Other Spaces header menu -> switch limit from 5 to 10 (persisted in localStorage).
    act(() => {
      otherHeader()?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const limit10Item = document.querySelector<HTMLElement>(
      '[data-testid="topic-other-spaces-limit-10"]',
    );
    expect(limit10Item).not.toBeNull();
    act(() => {
      limit10Item?.click();
    });
    expect(
      window.localStorage.getItem('huabu:topics:otherSpacesIdleLimit'),
    ).toBe('10');
    expect(otherHeader()?.textContent).toContain('Other Spaces (7)');

    // When a remote unread notification arrives, Other Spaces auto-expands!
    mocks.remoteSpaces = [
      {
        canvasId: 'space-2',
        title: 'Backend Space',
        updatedAt: 1100,
        agents: [
          {
            nodeId: 'remote-unread',
            threadId: 'remote-thread-unread',
            title: 'Unread Remote Alert',
            status: 'unread',
            lastActivityAt: 200,
          },
          ...idleAgents,
        ],
      },
    ];
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });
    expect(otherHeader()?.getAttribute('aria-expanded')).toBe('true');

    const remoteIds = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-remote-agent-"]',
        ) ?? [],
      ).map((el) => el.dataset.testid);
    expect(remoteIds()[0]).toBe('topic-remote-agent-space-2-remote-unread');

    // Click the unread remote item, poll flips status -> 'idle', then switch to local note:
    // Other Spaces stays expanded for the session and keeps the just-viewed remote item on top of Tier 2!
    act(() => {
      container
        ?.querySelector<HTMLElement>(
          '[data-testid="topic-remote-agent-space-2-remote-unread"]',
        )
        ?.click();
      mocks.remoteSpaces = [
        {
          canvasId: 'space-2',
          title: 'Backend Space',
          updatedAt: 1100,
          agents: [
            {
              nodeId: 'remote-unread',
              threadId: 'remote-thread-unread',
              title: 'Unread Remote Alert',
              status: 'idle',
              lastActivityAt: 200,
            },
            ...idleAgents,
          ],
        },
      ];
      root?.render(<CanvasTopicsPanel />);
    });
    act(() => {
      container
        ?.querySelector<HTMLElement>('[data-testid="topic-node-local-note"]')
        ?.click();
      root?.render(<CanvasTopicsPanel />);
    });

    expect(otherHeader()?.getAttribute('aria-expanded')).toBe('true');
    expect(remoteIds()[0]).toBe('topic-remote-agent-space-2-remote-unread');
  });

  it('supports Studio explicit multi-selection, batch drag/menu/delete, OQ3 menu normalization, and Escape without mutating Canvas selection', () => {
    mocks.remoteSpaces = [
      {
        canvasId: 'space-remote',
        title: 'Remote Space',
        updatedAt: 500,
        agents: [
          {
            nodeId: 'remote-q',
            threadId: 'remote-thread',
            title: 'Remote Running',
            status: 'running',
            lastActivityAt: 500,
          },
        ],
      },
    ];

    const selectNodes = vi.fn();
    const deleteNodes = vi.fn((ids: string[]) => {
      const drop = new Set(ids);
      useCanvasStore.setState((state) => ({
        nodes: state.nodes.filter((n) => !drop.has(n.id)),
      }));
    });

    const nodes: Node[] = [
      {
        id: 'cluster-frame',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Feature Cluster' },
      },
      {
        id: 'note-2',
        type: 'note',
        parentId: 'cluster-frame',
        position: { x: 10, y: 60 },
        data: { label: 'Note 2', content: '# 2' },
      },
      {
        id: 'note-1',
        type: 'note',
        parentId: 'cluster-frame',
        position: { x: 10, y: 10 },
        data: { label: 'Note 1', content: '# 1' },
      },
      {
        id: 'prompt-frame',
        type: 'frame',
        position: { x: 3000, y: 0 },
        data: { label: 'prompt: hidden rules', labelSource: 'user' },
      },
      {
        id: 'prompt-note',
        type: 'note',
        parentId: 'prompt-frame',
        position: { x: 10, y: 10 },
        data: { label: 'Prompt Body', content: '# rules' },
      },
      {
        id: 'note-4',
        type: 'note',
        position: { x: 6000, y: 4000 },
        data: { label: 'Note 4', content: '# 4' },
      },
      {
        id: 'note-3',
        type: 'note',
        position: { x: 6000, y: 0 },
        data: { label: 'Note 3', content: '# 3' },
      },
    ];

    usePanelStore.setState({
      isStudio: true,
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes,
      edges: [] as Edge[],
      selectNodes,
      deleteNodes,
      moveSelectionDialogOpen: false,
      moveSelectionTargetIds: null,
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    const topicRow = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-testid="topic-node-${id}"]`);

    // 1. Plain click on note-1 activates Preview without calling selectNodes.
    act(() => {
      topicRow('note-1')?.click();
    });
    expect(selectNodes).not.toHaveBeenCalled();
    expect(topicRow('note-1')?.getAttribute('aria-selected')).toBe('true');

    // 2. Shift+Click on note-3 selects visible range ['note-1', 'note-2', 'note-3'],
    // skipping collapsed prompt-note and Other Spaces remote rows, without switching Preview!
    act(() => {
      topicRow('note-3')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, shiftKey: true }),
      );
    });
    expect(selectNodes).not.toHaveBeenCalled();
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
      'note-1',
      'note-2',
      'note-3',
    ]);
    expect(topicRow('note-1')?.getAttribute('aria-selected')).toBe('true');
    expect(topicRow('note-2')?.getAttribute('aria-selected')).toBe('true');
    expect(topicRow('note-3')?.getAttribute('aria-selected')).toBe('true');
    expect(topicRow('note-4')?.getAttribute('aria-selected')).toBe('false');

    // 3. Batch drag on note-2 carries all 3 selected node IDs in visible order.
    const dataStore = new Map<string, string>();
    const transferTypes: string[] = [];
    const mockDataTransfer = {
      effectAllowed: 'none',
      types: transferTypes,
      setData: (type: string, value: string) => {
        dataStore.set(type, value);
        if (!transferTypes.includes(type)) {
          transferTypes.push(type);
        }
      },
      getData: (type: string) => dataStore.get(type) ?? '',
    } as unknown as DataTransfer;

    act(() => {
      const dragStart = new Event('dragstart', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(dragStart, 'dataTransfer', {
        value: mockDataTransfer,
      });
      topicRow('note-2')?.dispatchEvent(dragStart);
    });
    expect(readChatNodesDragData(mockDataTransfer)).toEqual({
      canvasId: 'space-1',
      nodeIds: ['note-1', 'note-2', 'note-3'],
    });

    // 4. Right-clicking selected note-2 opens BatchNodeActionMenuItems (Collect, Move, Delete).
    act(() => {
      topicRow('note-2')?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const batchMenuLabels = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((el) => el.textContent ?? '');
    expect(
      batchMenuLabels.some((label) =>
        label.includes('Collect into child Space'),
      ),
    ).toBe(true);
    expect(
      batchMenuLabels.some((label) => label.includes('Move to another Space')),
    ).toBe(true);
    expect(batchMenuLabels.some((label) => label.includes('Delete'))).toBe(
      true,
    );
    expect(batchMenuLabels.some((label) => label.includes('Copy link'))).toBe(
      false,
    );

    const moveItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Move to another Space'));
    act(() => moveItem?.click());
    expect(useCanvasStore.getState().moveSelectionTargetIds).toEqual([
      'note-1',
      'note-2',
      'note-3',
    ]);
    useCanvasStore.getState().setMoveSelectionDialogOpen(false);

    // 5. OQ3: Right-clicking unselected note-4 normalizes selection to ['note-4']
    // and shows its single-node menu.
    act(() => {
      topicRow('note-4')?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual(['note-4']);
    expect(topicRow('note-1')?.getAttribute('aria-selected')).toBe('false');
    expect(topicRow('note-4')?.getAttribute('aria-selected')).toBe('true');
    const singleMenuLabels = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((el) => el.textContent ?? '');
    expect(singleMenuLabels.some((label) => label.includes('Copy link'))).toBe(
      true,
    );

    // Close open menu via Escape before testing Delete / Escape selection shortcuts.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    // 6. Ctrl+Click note-2 to form ['note-4', 'note-2'], then press Delete on note-2:
    // deletes both selected nodes and clears explicit Studio selection!
    act(() => {
      topicRow('note-2')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      );
    });
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
      'note-4',
      'note-2',
    ]);
    act(() => {
      topicRow('note-2')?.focus();
      topicRow('note-2')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }),
      );
    });
    expect(deleteNodes).toHaveBeenCalledExactlyOnceWith(['note-4', 'note-2']);
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();
    expect(topicRow('note-1')?.getAttribute('aria-selected')).toBe('true');

    // 7. Escape clears an active Studio multi-selection without exiting Studio.
    act(() => {
      topicRow('note-3')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      );
    });
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
      'note-1',
      'note-3',
    ]);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();
    expect(usePanelStore.getState().isStudio).toBe(true);
    expect(topicRow('note-1')?.getAttribute('aria-selected')).toBe('true');
    expect(topicRow('note-3')?.getAttribute('aria-selected')).toBe('false');
  });

  it('synchronizes modifier multi-selection in Canvas mode with selectNodes', () => {
    const selectNodes = vi.fn((ids: string[]) => {
      useCanvasStore.setState((state) => ({
        nodes: state.nodes.map((n) => ({
          ...n,
          selected: ids.includes(n.id),
        })),
      }));
    });
    usePanelStore.setState({ isStudio: false });
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: [
        {
          id: 'n3',
          type: 'note',
          position: { x: 0, y: 100 },
          data: { label: 'N3', content: '# 3' },
        },
        {
          id: 'n2',
          type: 'note',
          position: { x: 0, y: 50 },
          data: { label: 'N2', content: '# 2' },
        },
        {
          id: 'n1',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'N1', content: '# 1' },
        },
      ],
      edges: [],
      selectNodes,
    });

    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });

    const topicRow = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-testid="topic-node-${id}"]`);

    act(() => topicRow('n1')?.click());
    expect(selectNodes).toHaveBeenLastCalledWith(['n1'], false);

    act(() => {
      topicRow('n3')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      );
    });
    expect(selectNodes).toHaveBeenLastCalledWith(['n1', 'n3'], false);
    expect(topicRow('n1')?.getAttribute('aria-selected')).toBe('true');
    expect(topicRow('n2')?.getAttribute('aria-selected')).toBe('false');
    expect(topicRow('n3')?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      topicRow('n2')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, shiftKey: true }),
      );
    });
    expect(selectNodes).toHaveBeenLastCalledWith(['n2', 'n3'], false);
  });

  it('renders a Workspace-wide Space -> Topic tree in /studio, lazily loads expanded Spaces, and opens owner-scoped tabs', async () => {
    mocks.remoteSpaces = [
      {
        canvasId: 'space-beta',
        title: 'Beta Space',
        updatedAt: 200,
        agents: [
          {
            nodeId: 'beta-q1',
            threadId: 'beta-thread-1',
            title: 'Needs Review',
            status: 'approval',
            lastActivityAt: 900,
          },
        ],
      },
    ];
    mocks.getCanvas.mockImplementation(async (id: string) => {
      if (id === 'space-alpha') {
        return {
          id: 'space-alpha',
          title: 'Alpha Space',
          state: {
            nodes: [
              {
                id: 'alpha-frame',
                type: 'frame',
                position: { x: 0, y: 0 },
                data: { label: 'Alpha Cluster' },
              },
              {
                id: 'alpha-note-1',
                type: 'note',
                parentId: 'alpha-frame',
                position: { x: 10, y: 10 },
                data: { label: 'Alpha Spec', content: '# Spec' },
              },
              {
                id: 'alpha-note-2',
                type: 'note',
                parentId: 'alpha-frame',
                position: { x: 10, y: 80 },
                data: { label: 'Alpha Plan', content: '# Plan' },
              },
            ],
            edges: [],
          },
          version: 1,
          basis: null,
          contentPosition: null,
          access: { read: true, write: true, admin: true },
        };
      }
      return {
        id,
        title: 'Beta Space',
        state: {
          nodes: [
            {
              id: 'beta-q1',
              type: 'question',
              position: { x: 0, y: 0 },
              data: {
                label: 'Needs Review',
                threadId: 'beta-thread-1',
                status: 'approval',
              },
            },
          ],
          edges: [],
        },
        version: 1,
        basis: null,
        contentPosition: null,
        access: { read: true, write: true, admin: true },
      };
    });

    usePanelStore.setState({
      isStudio: true,
      leftMode: 'topics',
      isLeftCollapsed: false,
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
    useCanvasStore.setState({
      canvasId: '',
      canvasTitle: '',
      nodes: [],
      edges: [],
    });
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      spaceTitles: {
        'space-alpha': 'Alpha Space',
        'space-beta': 'Beta Space',
      },
      spaceSummaries: {
        'space-alpha': { updatedAt: 500 },
        'space-beta': { updatedAt: 200 },
      },
    });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', '');

    await act(async () => {
      root?.render(<CanvasTopicsPanel />);
    });

    // Space rows are ordered by attention priority: space-beta (approval) before idle space-alpha.
    const spaceButtons = Array.from(
      container?.querySelectorAll<HTMLElement>(
        '[data-testid^="topic-space-space-"]',
      ) ?? [],
    );
    expect(spaceButtons.map((el) => el.dataset.testid)).toEqual([
      'topic-space-space-beta',
      'topic-space-space-alpha',
    ]);

    // Idle space-alpha starts collapsed and has not fetched its document yet; active space-beta auto-expanded.
    expect(mocks.getCanvas).toHaveBeenCalledWith('space-beta');
    expect(mocks.getCanvas).not.toHaveBeenCalledWith('space-alpha');
    expect(
      container?.querySelector('[data-testid="topic-node-alpha-note-1"]'),
    ).toBeNull();

    // Expanding space-alpha lazily loads its pooled Space document and renders its nested Topic nodes.
    await act(async () => {
      container
        ?.querySelector<HTMLElement>('[data-testid="topic-space-space-alpha"]')
        ?.click();
    });
    expect(mocks.getCanvas).toHaveBeenCalledWith('space-alpha');

    const alphaNoteRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-alpha-note-1"]',
    );
    expect(alphaNoteRow?.textContent).toContain('Alpha Spec');

    // Clicking the nested node opens an owner-scoped Studio tab without navigating away from /studio.
    act(() => {
      alphaNoteRow?.click();
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    const activeTab = selectActiveTab(usePreviewWorkspaceStore.getState());
    expect(activeTab?.target).toEqual({
      kind: 'node',
      canvasId: 'space-alpha',
      nodeId: 'alpha-note-1',
    });

    const alphaPlanRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-alpha-note-2"]',
    );
    act(() =>
      alphaPlanRow?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      ),
    );
    expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
      'alpha-note-1',
      'alpha-note-2',
    ]);

    const collect = vi.fn();
    window.addEventListener('huabu:create-child-space', collect);
    act(() =>
      alphaPlanRow?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      ),
    );
    const collectItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Collect into child Space'));
    expect(collectItem).toBeDefined();
    act(() => collectItem?.click());
    window.removeEventListener('huabu:create-child-space', collect);
    expect(collect).toHaveBeenCalledOnce();
    expect((collect.mock.calls[0]?.[0] as CustomEvent).detail).toMatchObject({
      canvasId: 'space-alpha',
      nodeIds: expect.arrayContaining(['alpha-note-1', 'alpha-note-2']),
    });

    act(() =>
      alphaPlanRow?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      ),
    );
    const moveItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Move to another Space'));
    expect(moveItem).toBeDefined();
    act(() => moveItem?.click());
    expect(useCanvasStore.getState().moveSelectionSourceCanvasId).toBe(
      'space-alpha',
    );
    expect(useCanvasStore.getState().moveSelectionTargetIds).toEqual(
      expect.arrayContaining(['alpha-note-1', 'alpha-note-2']),
    );
    expect(useCanvasStore.getState().canvasId).toBe('');

    const betaRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-beta-q1"]',
    );
    expect(betaRow).not.toBeNull();
    for (const modifier of [{ ctrlKey: true }, { shiftKey: true }]) {
      act(() =>
        betaRow?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, ...modifier }),
        ),
      );
      expect(useSidebarSelectionStore.getState().canvasId).toBe('space-alpha');
      expect(useSidebarSelectionStore.getState().selectedIds).toEqual([
        'alpha-note-1',
        'alpha-note-2',
      ]);
    }
    expect(mocks.toast).toHaveBeenCalledWith(
      'Batch actions only support nodes from the same Space.',
      { tone: 'warning' },
    );
    mocks.toast.mockClear();
    act(() => betaRow?.click());
    expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  describe('Studio route Space focus', () => {
    const coldNodes: Node[] = [
      ...[1, 2, 3].map((index) => ({
        id: `cold-note-${index}`,
        type: 'note',
        position: { x: 0, y: index * 100 },
        data: { label: `Cold Note ${index}` },
      })),
      {
        id: 'cold-prompt',
        type: 'frame',
        position: { x: 400, y: 0 },
        data: { label: 'prompt: instructions', labelSource: 'user' },
      },
      {
        id: 'cold-prompt-note',
        type: 'note',
        parentId: 'cold-prompt',
        position: { x: 10, y: 10 },
        data: { label: 'Hidden instruction' },
      },
    ];

    beforeEach(() => {
      mocks.pathname = '/studio/space-route';
      usePanelStore.setState({ isStudio: true });
      useCanvasStore.setState({
        canvasId: 'space-route',
        canvasTitle: 'Route Space',
        nodes: [
          {
            id: 'route-note',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Route Note' },
          },
        ],
        edges: [],
      });
      useWorkspaceStore.setState({
        spaceTitles: {
          'space-route': 'Route Space',
          'space-busy': 'Busy Space',
          'space-cold': 'Cold Space',
        },
        spaceSummaries: {
          'space-route': { updatedAt: 100 },
          'space-busy': { updatedAt: 200 },
          'space-cold': { updatedAt: 300 },
        },
      });
      usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-route');
      usePreviewWorkspaceStore.getState().openPreviewTarget({
        kind: 'node',
        canvasId: 'space-cold',
        nodeId: 'cold-note-1',
      });
      mocks.remoteSpaces = [
        {
          canvasId: 'space-busy',
          title: 'Busy Space',
          updatedAt: 200,
          agents: [
            {
              nodeId: 'busy-agent',
              threadId: 'busy-thread',
              title: 'Needs Review',
              status: 'approval',
              lastActivityAt: 200,
            },
          ],
        },
      ];
      mocks.getCanvas.mockImplementation(async (id: string) => ({
        id,
        title: id === 'space-cold' ? 'Cold Space' : 'Busy Space',
        state: {
          nodes:
            id === 'space-cold'
              ? coldNodes
              : [
                  {
                    id: 'busy-agent',
                    type: 'question',
                    position: { x: 0, y: 0 },
                    data: {
                      label: 'Needs Review',
                      threadId: 'busy-thread',
                      status: 'running',
                      awaitingApproval: true,
                      lastActivityAt: 200,
                    },
                  },
                ],
          edges: [],
        },
        version: 1,
        basis: null,
        contentPosition: null,
        access: { read: true, write: true, admin: true },
      }));
    });

    const spaceRow = (id: string) =>
      container?.querySelector<HTMLElement>(
        `[data-testid="topic-space-${id}"]`,
      );
    const spaceOrder = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-space-group-"]',
        ) ?? [],
        (row) => row.dataset.testid,
      );
    const renderPanel = () =>
      act(async () => root?.render(<CanvasTopicsPanel />));

    it.each([false, true])(
      'uses route focus only when a route ID is present (%s)',
      async (focused) => {
        mocks.pathname = focused ? '/studio/space-route' : '/studio';
        await renderPanel();
        expect(spaceOrder()).toEqual(
          (focused
            ? ['space-route', 'space-busy', 'space-cold']
            : ['space-busy', 'space-cold', 'space-route']
          ).map((id) => `topic-space-group-${id}`),
        );
        expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
          'true',
        );
        for (const id of ['space-busy', 'space-cold']) {
          expect(spaceRow(id)?.getAttribute('aria-expanded')).toBe(
            String(!focused),
          );
          if (focused) expect(mocks.getCanvas).not.toHaveBeenCalledWith(id);
          else expect(mocks.getCanvas).toHaveBeenCalledWith(id);
        }
        expect(
          spaceRow('space-busy')?.querySelector(
            '[aria-label="Needs approval"]',
          ),
        ).not.toBeNull();
        expect(
          Array.from(
            container?.querySelectorAll('[data-active-agent-id]') ?? [],
            (row) => row.getAttribute('data-active-agent-id'),
          ),
        ).toEqual(['space-busy:busy-agent']);
      },
    );

    it('applies single-click and toolbar overrides, loads only expanded Spaces, and selects visible same-Space ranges', async () => {
      await renderPanel();
      act(() => spaceRow('space-route')?.click());
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      act(() => spaceRow('space-route')?.click());
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'true',
      );

      await act(async () => spaceRow('space-busy')?.click());
      expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(mocks.getCanvas).toHaveBeenCalledWith('space-busy');
      expect(mocks.subscribeCanvasSync).toHaveBeenCalledWith(
        'space-busy',
        expect.anything(),
      );
      act(() => spaceRow('space-busy')?.click());
      expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(mocks.disconnectSpaceSync).toHaveBeenCalled();
      expect(mocks.getCanvas).not.toHaveBeenCalledWith('space-cold');

      await act(async () => spaceRow('space-cold')?.click());
      const nodeRow = (id: string) =>
        container?.querySelector<HTMLElement>(
          `[data-testid="topic-node-${id}"]`,
        );
      const visibleColdIds = Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-node-cold-note-"]',
        ) ?? [],
        (row) => row.dataset.testid?.replace('topic-node-', ''),
      );
      act(() => nodeRow('cold-note-1')?.click());
      act(() =>
        nodeRow('cold-note-3')?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, shiftKey: true }),
        ),
      );
      expect(useSidebarSelectionStore.getState().canvasId).toBe('space-cold');
      expect(useSidebarSelectionStore.getState().selectedIds).toEqual(
        visibleColdIds,
      );
      expect(visibleColdIds).toHaveLength(3);
      expect(nodeRow('cold-prompt-note')).toBeNull();

      const toggleAll = (label: string) =>
        container?.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
      act(() => toggleAll('Collapse all topics')?.click());
      for (const id of ['space-route', 'space-busy', 'space-cold']) {
        expect(spaceRow(id)?.getAttribute('aria-expanded')).toBe('false');
      }
      await act(async () => toggleAll('Expand all topics')?.click());
      for (const id of ['space-route', 'space-busy', 'space-cold']) {
        expect(spaceRow(id)?.getAttribute('aria-expanded')).toBe('true');
      }
      expect(
        container?.querySelector(
          '[data-testid="active-agent-space-busy-busy-agent"]',
        ),
      ).not.toBeNull();
    });

    it('recomputes defaults on same-instance route changes while preserving explicit Space overrides', async () => {
      await renderPanel();
      act(() => spaceRow('space-route')?.click());
      await act(async () => spaceRow('space-busy')?.click());
      mocks.pathname = '/studio/space-busy';
      await renderPanel();
      expect(spaceOrder()[0]).toBe('topic-space-group-space-busy');
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
        'false',
      );

      mocks.pathname = '/studio/space-cold';
      await renderPanel();
      expect(spaceOrder()[0]).toBe('topic-space-group-space-cold');
      expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
        'true',
      );

      mocks.pathname = '/studio/space-route';
      await renderPanel();
      expect(spaceOrder()[0]).toBe('topic-space-group-space-route');
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
        'false',
      );

      mocks.pathname = '/studio';
      await renderPanel();
      expect(useCanvasStore.getState().canvasId).toBe('space-route');
      expect(spaceOrder()[0]).toBe('topic-space-group-space-busy');
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
        'true',
      );

      mocks.pathname = '/studio/space-route';
      await renderPanel();
      expect(spaceOrder()[0]).toBe('topic-space-group-space-route');
      expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
    });

    it.each([false, true])(
      'respects hidden filtering and prioritizes a revealed hidden route Space (%s)',
      async (showHiddenSpaces) => {
        useHiddenSpacesStore.setState({
          hiddenCanvasIds: ['space-route', 'space-busy'],
          showHiddenSpaces,
        });
        await renderPanel();
        expect(spaceOrder()).toEqual(
          (showHiddenSpaces
            ? ['space-route', 'space-cold', 'space-busy']
            : ['space-cold']
          ).map((id) => `topic-space-group-${id}`),
        );
        expect(spaceRow('space-cold')?.getAttribute('aria-expanded')).toBe(
          'false',
        );
        expect(mocks.getCanvas).not.toHaveBeenCalled();
        if (showHiddenSpaces) {
          expect(spaceRow('space-route')?.getAttribute('aria-expanded')).toBe(
            'true',
          );
          expect(spaceRow('space-route')?.textContent).toContain('Hidden');
          expect(spaceRow('space-busy')?.getAttribute('aria-expanded')).toBe(
            'false',
          );
        }
        expect(container?.querySelector('[data-active-agent-id]')).toBeNull();
        expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([
          'space-route',
          'space-busy',
        ]);
      },
    );
  });

  it('keeps an active unread Studio Agent latched and gives it viewed-at MRU position after switching tabs', async () => {
    const nodes: Node[] = [
      {
        id: 'studio-unread-new',
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          label: 'Newer unread Agent',
          threadId: 'studio-thread-new',
          status: 'done',
          viewed: false,
          lastActivityAt: 900,
        },
      },
      {
        id: 'studio-unread-old',
        type: 'question',
        position: { x: 0, y: 2000 },
        data: {
          label: 'Older unread Agent',
          threadId: 'studio-thread-old',
          status: 'done',
          viewed: false,
          lastActivityAt: 200,
        },
      },
      {
        id: 'studio-viewed-agent',
        type: 'question',
        position: { x: 0, y: 4000 },
        data: {
          label: 'Recently active Agent',
          threadId: 'studio-thread-viewed',
          status: 'done',
          viewed: true,
          lastActivityAt: 950,
        },
      },
      {
        id: 'studio-note',
        type: 'note',
        position: { x: 3000, y: 0 },
        data: { label: 'Workspace note', content: 'Notes' },
      },
    ];
    usePanelStore.setState({
      isStudio: true,
      leftMode: 'topics',
      isLeftCollapsed: false,
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
    useCanvasStore.setState({
      canvasId: 'studio-space',
      canvasTitle: 'Studio Space',
      nodes,
      edges: [],
    });
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      spaceTitles: { 'studio-space': 'Studio Space' },
      spaceSummaries: { 'studio-space': { updatedAt: 100 } },
    });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'studio-space');

    await act(async () => {
      root?.render(<CanvasTopicsPanel />);
    });

    const promotedAgentIds = () =>
      Array.from(
        container?.querySelectorAll<HTMLElement>(
          '[data-testid^="topic-promoted-agent-"]',
        ) ?? [],
      ).map((row) => row.dataset.testid?.replace('topic-promoted-agent-', ''));
    expect(promotedAgentIds()).toEqual([
      'studio-unread-new',
      'studio-unread-old',
      'studio-viewed-agent',
    ]);

    act(() => {
      container
        ?.querySelector<HTMLElement>(
          '[data-testid="topic-node-studio-unread-old"]',
        )
        ?.click();
      useCanvasStore.setState({
        nodes: nodes.map((node) =>
          node.id === 'studio-unread-old'
            ? { ...node, data: { ...node.data, viewed: true } }
            : node,
        ),
      });
    });
    expect(
      selectActiveTab(usePreviewWorkspaceStore.getState())?.target,
    ).toEqual({
      kind: 'node',
      canvasId: 'studio-space',
      nodeId: 'studio-unread-old',
    });
    expect(promotedAgentIds()).toEqual([
      'studio-unread-new',
      'studio-unread-old',
      'studio-viewed-agent',
    ]);

    act(() => {
      container
        ?.querySelector<HTMLElement>('[data-testid="topic-node-studio-note"]')
        ?.click();
    });
    expect(
      selectActiveTab(usePreviewWorkspaceStore.getState())?.target,
    ).toEqual({
      kind: 'node',
      canvasId: 'studio-space',
      nodeId: 'studio-note',
    });
    expect(promotedAgentIds()).toEqual([
      'studio-unread-new',
      'studio-unread-old',
      'studio-viewed-agent',
    ]);
  });

  it.each([
    { canWrite: true, loadFails: false },
    { canWrite: false, loadFails: false },
    { canWrite: false, loadFails: true },
  ])(
    'loads an Active summary menu before mutations (write: $canWrite, failure: $loadFails)',
    async ({ canWrite, loadFails }) => {
      const node: Node = {
        id: 'remote-idle',
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          label: 'Remote Agent',
          threadId: 'remote-thread',
          status: 'done',
          viewed: true,
          lastActivityAt: 100,
        },
      };
      usePanelStore.setState({ isStudio: true });
      useCanvasStore.setState({
        canvasId: 'space-1',
        nodes: [],
        edges: [],
      });
      useWorkspaceStore.setState({
        spaceTitles: { 'space-1': 'Space One', 'space-2': 'Space Two' },
      });
      usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
      mocks.remoteSpaces = [
        {
          canvasId: 'space-2',
          title: 'Space Two',
          updatedAt: 100,
          agents: [
            {
              nodeId: node.id,
              threadId: 'remote-thread',
              title: 'Remote Agent',
              status: 'idle',
              lastActivityAt: 100,
            },
          ],
        },
      ];
      let finishLoading: (() => void) | undefined;
      mocks.getCanvas.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            finishLoading = () => {
              if (loadFails) {
                reject(new Error('Space unavailable'));
                return;
              }
              resolve({
                id: 'space-2',
                title: 'Space Two',
                state: { nodes: [node], edges: [] },
                version: 1,
                access: { write: canWrite, manage: canWrite },
              });
            };
          }),
      );
      await act(async () => root?.render(<CanvasTopicsPanel />));
      expect(mocks.getCanvas).not.toHaveBeenCalled();
      const row = () =>
        container?.querySelector<HTMLElement>(
          '[data-testid="active-agent-space-2-remote-idle"]',
        );
      expect(row()).not.toBeNull();
      await act(async () => {
        row()?.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const menuItem = (label: string) =>
        Array.from(
          document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find((item) => item.textContent?.trim().startsWith(label));
      expect(menuItem('Copy link to node')).toBeDefined();
      expect(menuItem('Move to another Space')).toBeUndefined();
      expect(menuItem('Rename node')).toBeUndefined();
      expect(mocks.getCanvas).toHaveBeenCalledWith('space-2');
      await act(async () => finishLoading?.());
      expect(Boolean(menuItem('Move to another Space'))).toBe(canWrite);
      expect(Boolean(menuItem('Rename node'))).toBe(canWrite);
      if (loadFails) {
        expect(mocks.toast).toHaveBeenCalledWith('Could not load Space.', {
          tone: 'danger',
        });
      }
      if (canWrite) {
        await act(async () => menuItem('Move to another Space')?.click());
        expect(useCanvasStore.getState().moveSelectionSourceCanvasId).toBe(
          'space-2',
        );
        expect(useCanvasStore.getState().moveSelectionTargetIds).toEqual([
          node.id,
        ]);
        const collect = vi.fn();
        window.addEventListener('huabu:create-child-space', collect);
        await act(async () =>
          row()
            ?.querySelector<HTMLButtonElement>('button[aria-label^="Actions"]')
            ?.click(),
        );
        await act(async () => menuItem('Collect into child Space')?.click());
        expect(collect).toHaveBeenCalledWith(
          expect.objectContaining({
            detail: expect.objectContaining({
              canvasId: 'space-2',
              nodeIds: [node.id],
            }),
          }),
        );
        window.removeEventListener('huabu:create-child-space', collect);
      }
      expect(
        row()?.querySelector('button[aria-label^="Actions"]'),
      ).not.toBeNull();
      expect(useCanvasStore.getState().canvasId).toBe('space-1');
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(useSidebarSelectionStore.getState().selectedIds).toBeNull();
    },
  );

  it('flattens Studio Agents across Spaces, caps only Recent, and excludes hidden Spaces even when revealed or active', async () => {
    const recentNodes: Node[] = Array.from({ length: 12 }, (_, index) => ({
      id: `recent-${index}`,
      type: 'question',
      position: { x: 0, y: index * 100 },
      data: {
        label: `Recent ${index}`,
        threadId: `recent-thread-${index}`,
        status: 'done',
        viewed: true,
        lastActivityAt: 1000 - index,
      },
    }));
    recentNodes[0].parentId = 'agent-frame';
    const nodes: Node[] = [
      {
        id: 'agent-frame',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Nested Agents' },
      },
      ...recentNodes,
    ];
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({
      canvasId: 'space-1',
      canvasTitle: 'Space One',
      nodes,
      edges: [],
    });
    useWorkspaceStore.setState({
      spaceTitles: { 'space-1': 'Space One', 'space-2': 'Space Two' },
    });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    mocks.getCanvas.mockImplementation(() => new Promise(() => {}));
    mocks.remoteSpaces = [
      {
        canvasId: 'space-1',
        title: 'Space One',
        updatedAt: 1000,
        agents: [
          {
            nodeId: 'recent-0',
            threadId: 'recent-thread-0',
            title: 'Recent 0',
            status: 'idle',
            lastActivityAt: 1000,
          },
        ],
      },
      {
        canvasId: 'space-2',
        title: 'Space Two',
        updatedAt: 500,
        agents: [
          {
            nodeId: 'remote-running',
            threadId: 'running-thread',
            title: 'Running elsewhere',
            status: 'running',
            lastActivityAt: 500,
          },
          {
            nodeId: 'remote-approval',
            threadId: 'approval-thread',
            title: 'Approval elsewhere',
            status: 'approval',
            lastActivityAt: 100,
          },
        ],
      },
    ];

    await act(async () => root?.render(<CanvasTopicsPanel />));
    const activeIds = () =>
      Array.from(
        container?.querySelectorAll('[data-active-agent-id]') ?? [],
        (row) => row.getAttribute('data-active-agent-id'),
      );
    expect(activeIds()).toEqual([
      'space-2:remote-approval',
      'space-2:remote-running',
      ...recentNodes.slice(0, 10).map((node) => `space-1:${node.id}`),
    ]);
    expect(
      container?.querySelector(
        '[data-testid="active-agent-space-2-remote-approval"]',
      )?.textContent,
    ).toContain('Space Two');
    act(() => {
      container
        ?.querySelector<HTMLElement>(
          '[data-testid="active-agent-space-2-remote-approval"]',
        )
        ?.click();
    });
    expect(
      selectActiveTab(usePreviewWorkspaceStore.getState())?.target,
    ).toEqual({
      kind: 'conversation',
      canvasId: 'space-2',
      nodeId: 'remote-approval',
      threadId: 'approval-thread',
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toBe(nodes);

    mocks.remoteSpaces = mocks.remoteSpaces.map((space) => ({
      ...space,
      agents: space.agents.map((agent) =>
        agent.nodeId === 'remote-approval'
          ? { ...agent, status: 'idle' }
          : agent,
      ),
    }));
    await act(async () => root?.render(<CanvasTopicsPanel />));
    expect(activeIds().slice(0, 2)).toEqual([
      'space-2:remote-approval',
      'space-2:remote-running',
    ]);

    act(() => {
      useHiddenSpacesStore.getState().hideSpace('space-2');
      useHiddenSpacesStore.getState().setShowHiddenSpaces(true);
    });
    expect(
      container?.querySelector('[data-testid="topic-space-space-2"]'),
    ).not.toBeNull();
    expect(activeIds()).toEqual(
      recentNodes.slice(0, 10).map((node) => `space-1:${node.id}`),
    );
  });

  it('keeps global unread Agents latched and promotes viewed idle Agents without rewriting activity', async () => {
    const agent = (
      id: string,
      viewed: boolean,
      lastActivityAt: number,
    ): Node => ({
      id,
      type: 'question',
      position: { x: 0, y: 0 },
      data: {
        label: id,
        threadId: `thread-${id}`,
        status: 'done',
        viewed,
        lastActivityAt,
      },
    });
    const nodes = [
      agent('unread-new', false, 900),
      agent('unread-old', false, 200),
      agent('idle-new', true, 950),
      agent('idle-old', true, 100),
    ];
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({
      canvasId: 'space-1',
      canvasTitle: 'Space One',
      nodes,
      edges: [],
    });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space One' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const activeIds = () =>
      Array.from(
        container?.querySelectorAll('[data-active-agent-id]') ?? [],
        (row) => row.getAttribute('data-active-agent-id'),
      );
    const clickAgent = (id: string) =>
      container
        ?.querySelector<HTMLElement>(
          `[data-testid="active-agent-space-1-${id}"]`,
        )
        ?.click();

    act(() => {
      clickAgent('unread-old');
      useCanvasStore.setState({
        nodes: nodes.map((node) =>
          node.id === 'unread-old'
            ? { ...node, data: { ...node.data, viewed: true } }
            : node,
        ),
      });
    });
    expect(activeIds()).toEqual([
      'space-1:unread-new',
      'space-1:unread-old',
      'space-1:idle-new',
      'space-1:idle-old',
    ]);
    act(() => clickAgent('idle-old'));
    expect(activeIds()).toEqual([
      'space-1:unread-new',
      'space-1:idle-old',
      'space-1:unread-old',
      'space-1:idle-new',
    ]);
    expect(
      useCanvasStore.getState().nodes.find((node) => node.id === 'idle-old')
        ?.data.lastActivityAt,
    ).toBe(100);
  });

  it('collapses only Active, supports keyboard opening, and replaces both sections during search', async () => {
    const nodes: Node[] = [
      {
        id: 'active-question',
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          label: 'Active question',
          threadId: 'active-thread',
          status: 'running',
        },
      },
    ];
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({
      canvasId: 'space-1',
      canvasTitle: 'Space One',
      nodes,
      edges: [],
    });
    useWorkspaceStore.setState({ spaceTitles: { 'space-1': 'Space One' } });
    usePreviewWorkspaceStore.getState().loadForStudio('ws-1', 'space-1');
    await act(async () => root?.render(<CanvasTopicsPanel />));
    const section = container?.querySelector(
      '[data-testid="studio-active-agents"]',
    );
    const toggle = section?.querySelector('button');
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(section?.querySelector<HTMLElement>('[role="tree"]')?.hidden).toBe(
      true,
    );
    expect(
      container?.querySelector('[data-testid="topic-node-active-question"]'),
    ).not.toBeNull();
    act(() => toggle?.click());
    const row = section?.querySelector<HTMLElement>('[data-active-agent-id]');
    act(() =>
      row?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
        }),
      ),
    );
    expect(
      selectActiveTab(usePreviewWorkspaceStore.getState())?.target,
    ).toEqual({
      kind: 'node',
      canvasId: 'space-1',
      nodeId: 'active-question',
    });
    act(() => useSearchStore.setState({ query: 'question' }));
    expect(
      container?.querySelector('[data-testid="studio-active-agents"]'),
    ).toBeNull();
    expect(
      container?.querySelector('[data-testid="topic-space-space-1"]'),
    ).toBeNull();
    act(() => {
      useSearchStore.setState({ query: '' });
      usePanelStore.setState({ isStudio: false });
    });
    expect(
      container?.querySelector('[data-testid="studio-active-agents"]'),
    ).toBeNull();
  });

  it('hides and unhides Spaces per Workspace in Studio Topics with a toggleable hidden section', async () => {
    usePanelStore.setState({
      isStudio: true,
      leftMode: 'topics',
      isLeftCollapsed: false,
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
    useCanvasStore.setState({
      canvasId: '',
      canvasTitle: '',
      nodes: [],
      edges: [],
    });
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      spaceTitles: {
        'space-a': 'Space A',
        'space-b': 'Space B',
      },
      spaceSummaries: {
        'space-a': { updatedAt: 200 },
        'space-b': { updatedAt: 100 },
      },
    });

    await act(async () => {
      root?.render(<CanvasTopicsPanel />);
    });

    expect(
      container?.querySelector('[data-testid="topic-space-space-b"]'),
    ).not.toBeNull();
    expect(
      container?.querySelector('[data-testid="topics-toggle-hidden-spaces"]'),
    ).toBeNull();

    // Right-click Space B and select "Hide Space".
    act(() => {
      container
        ?.querySelector<HTMLElement>('[data-testid="topic-space-space-b"]')
        ?.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
    });
    const hideItem = document.querySelector<HTMLElement>(
      '[data-testid="topic-hide-space-space-b"]',
    );
    expect(hideItem).not.toBeNull();
    await act(async () => {
      hideItem?.click();
    });

    // Space B disappears from the tree and the "Show hidden Spaces (1)" toggle appears.
    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([
      'space-b',
    ]);
    expect(
      container?.querySelector('[data-testid="topic-space-space-b"]'),
    ).toBeNull();
    const toggleBtn = container?.querySelector<HTMLElement>(
      '[data-testid="topics-toggle-hidden-spaces"]',
    );
    expect(toggleBtn?.textContent).toContain('1');

    // Toggling "Show hidden Spaces" reveals Space B at the bottom with the Hidden badge.
    act(() => {
      toggleBtn?.click();
    });
    const revealedSpaceB = container?.querySelector<HTMLElement>(
      '[data-testid="topic-space-space-b"]',
    );
    expect(revealedSpaceB).not.toBeNull();
    expect(revealedSpaceB?.textContent).toContain('Hidden');

    // Right-click Space B and select "Show Space" to unhide it.
    act(() => {
      revealedSpaceB?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const unhideItem = document.querySelector<HTMLElement>(
      '[data-testid="topic-unhide-space-space-b"]',
    );
    expect(unhideItem).not.toBeNull();
    act(() => {
      unhideItem?.click();
    });

    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([]);
    expect(
      container?.querySelector('[data-testid="topics-toggle-hidden-spaces"]'),
    ).toBeNull();
  });

  describe('keyboard navigation', () => {
    function key(el: Element | null | undefined, k: string) {
      act(() => {
        el?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: k,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    }
    // Let the requestAnimationFrame that moves focus run.
    async function flush() {
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    }
    const rowIds = () =>
      Array.from(container?.querySelectorAll('[data-topic-row-id]') ?? []).map(
        (el) => el.getAttribute('data-topic-row-id'),
      );

    beforeEach(() => {
      useCanvasStore.setState({
        canvasId: 'space-1',
        nodes: [
          {
            id: 'a',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Alpha', content: '' },
          },
          {
            id: 'b',
            type: 'note',
            position: { x: 0, y: 300 },
            data: { label: 'Beta', content: '' },
          },
        ],
        edges: [],
      });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
    });

    it('makes one row the tab stop, in DOM order', () => {
      const ids = rowIds();
      expect(ids).toEqual([
        'section:unclustered',
        'node:unclustered:b',
        'node:unclustered:a',
      ]);
      const stops = Array.from(
        container?.querySelectorAll('[data-topic-row-id][tabindex="0"]') ?? [],
      );
      expect(stops).toHaveLength(1);
      expect(stops[0].getAttribute('data-topic-row-id')).toBe(
        'section:unclustered',
      );
    });

    it('moves focus with the arrow keys and collapses a section with Left', async () => {
      const header = container?.querySelector(
        '[data-topic-row-id="section:unclustered"]',
      );
      key(header, 'ArrowDown');
      await flush();
      expect(document.activeElement?.getAttribute('data-topic-row-id')).toBe(
        'node:unclustered:b',
      );
      key(document.activeElement, 'ArrowLeft');
      await flush();
      expect(document.activeElement?.getAttribute('data-topic-row-id')).toBe(
        'section:unclustered',
      );
      key(document.activeElement, 'ArrowLeft');
      expect(rowIds()).toEqual(['section:unclustered']);
      key(document.activeElement, 'ArrowRight');
      expect(rowIds()).toHaveLength(3);
    });

    it('opens the focused node on Enter and moves into the Preview', () => {
      const row = container?.querySelector(
        '[data-topic-row-id="node:unclustered:b"]',
      );
      key(row, 'Enter');
      const tabs = Object.values(
        usePreviewWorkspaceStore.getState().workspace.tabs,
      );
      expect(tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: expect.objectContaining({ nodeId: 'b' }),
          }),
        ]),
      );
    });
  });

  describe('the filter shared with Layers', () => {
    afterEach(() => {
      act(() => useLayerFilterStore.getState().resetFilters());
    });

    beforeEach(() => {
      useCanvasStore.setState({
        canvasId: 'space-1',
        nodes: [
          {
            id: 'n1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'A note', content: '' },
          },
          {
            id: 'q1',
            type: 'question',
            position: { x: 0, y: 300 },
            data: { label: 'An agent', content: 'ask' },
          },
        ],
        edges: [],
      });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
    });

    it('narrows the rows by type and also narrows the search request', () => {
      expect(container?.textContent).toContain('A note');
      expect(container?.textContent).toContain('An agent');

      act(() => useLayerFilterStore.getState().toggleKey('note'));
      expect(container?.textContent).toContain('A note');
      expect(container?.textContent).not.toContain('An agent');
      expect(useSearchStore.getState().nodeTypes).toEqual(['note']);

      act(() => useLayerFilterStore.getState().resetFilters());
      expect(container?.textContent).toContain('An agent');
      expect(useSearchStore.getState().nodeTypes).toEqual([]);
    });

    it('says so when no row matches', () => {
      act(() => useLayerFilterStore.getState().toggleKey('image'));
      expect(container?.textContent).toContain('No matching items');
    });
  });

  it('marks a node whose file is missing, as Layers does', () => {
    useCanvasStore.setState({
      canvasId: 'space-1',
      nodes: [
        {
          id: 'n1',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Lost note', content: '', contentMissing: true },
        },
      ],
      edges: [],
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });
    expect(
      container?.querySelector('[data-testid="topic-node-n1"] [aria-label]'),
    ).not.toBeNull();
    expect(container?.innerHTML).toContain('Node content file missing');
  });

  describe('selecting several rows', () => {
    beforeEach(() => {
      useCanvasStore.setState({
        canvasId: 'space-1',
        nodes: ['a', 'b', 'c'].map((id, index) => ({
          id,
          type: 'note',
          position: { x: 0, y: index * 300 },
          data: { label: `Note ${id}`, content: '' },
        })),
        edges: [],
      });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
    });

    const click = (id: string, init: MouseEventInit = {}) => {
      const row = container?.querySelector(`[data-testid="topic-node-${id}"]`);
      act(() => {
        row?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, ...init }),
        );
      });
    };
    const selected = () =>
      useCanvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id)
        .sort();

    it('toggles with Cmd/Ctrl and extends a range with Shift, as Layers does', () => {
      click('a');
      expect(selected()).toEqual(['a']);
      click('c', { metaKey: true });
      expect(selected()).toEqual(['a', 'c']);
      click('c', { ctrlKey: true });
      expect(selected()).toEqual(['a']);

      click('a');
      click('c', { shiftKey: true });
      expect(selected().length).toBe(3);
    });

    it('does not open a Preview for a modified click', () => {
      click('a');
      const before = Object.keys(
        usePreviewWorkspaceStore.getState().workspace.tabs,
      ).length;
      click('b', { metaKey: true });
      expect(
        Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs).length,
      ).toBe(before);
    });
  });

  describe('the row menu', () => {
    beforeEach(() => {
      useCanvasStore.setState({
        // The Canvas is mounted, as in the plain Canvas layout.
        rfInstance: {} as never,
        canvasWrapper: document.createElement('div'),
        canvasId: 'space-1',
        nodes: [
          {
            id: 'a',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Note a', content: '' },
          },
          {
            id: 'b',
            type: 'note',
            position: { x: 0, y: 300 },
            data: { label: 'Note b', content: '' },
          },
        ],
        edges: [],
      });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
    });

    const openMenu = (id: string) => {
      const row = container?.querySelector(`[data-testid="topic-node-${id}"]`);
      act(() => {
        row?.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
      });
    };
    const item = (name: string) =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.includes(name));

    it('opens on right-click, selecting a row outside the selection', () => {
      openMenu('b');
      expect(item('Open and keep')).toBeDefined();
      expect(item('Rename')).toBeDefined();
      expect(item('Move to another Space')).toBeDefined();
      expect(item('Delete')).toBeDefined();
      expect(
        useCanvasStore
          .getState()
          .nodes.filter((node) => node.selected)
          .map((node) => node.id),
      ).toEqual(['b']);
    });

    it('opens and keeps the Preview', () => {
      openMenu('b');
      act(() => item('Open and keep')?.click());
      expect(
        Object.values(usePreviewWorkspaceStore.getState().workspace.tabs),
      ).toEqual([
        expect.objectContaining({
          transient: false,
          target: expect.objectContaining({ nodeId: 'b' }),
        }),
      ]);
    });

    it('renames the row in place', () => {
      openMenu('b');
      act(() => item('Rename')?.click());
      expect(
        container?.querySelector('[data-testid="topic-node-b"] input'),
      ).not.toBeNull();
    });

    it('deletes the selected rows', () => {
      // The store's delete is covered by its own tests; here only the call.
      const deleteNodes = vi.fn();
      useCanvasStore.setState({ deleteNodes });
      openMenu('b');
      act(() => item('Delete')?.click());
      expect(deleteNodes).toHaveBeenCalledWith(['b']);
    });
  });

  it('offers Move when the Canvas is not mounted if writable, and hides write actions when read-only', () => {
    useCanvasStore.setState({
      rfInstance: null,
      canvasWrapper: null,
      canvasId: 'space-1',
      canvasAccess: { canvasId: 'space-1', write: true, manage: true },
      nodes: [
        {
          id: 'a',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Note a', content: '' },
        },
      ],
      edges: [],
    });
    act(() => {
      root?.render(<CanvasTopicsPanel />);
    });
    act(() => {
      container
        ?.querySelector('[data-testid="topic-node-a"]')
        ?.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
    });
    const writableNames = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).map((el) => el.textContent);
    expect(writableNames).toContain('Delete');
    expect(writableNames).toContain('Move to another Space');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      useCanvasStore.setState({
        canvasAccess: { canvasId: 'space-1', write: false, manage: false },
      });
    });
    act(() => {
      container
        ?.querySelector('[data-testid="topic-node-a"]')
        ?.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
    });
    const readOnlyNames = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).map((el) => el.textContent ?? '');
    expect(readOnlyNames).toContain('Open and keep');
    expect(readOnlyNames.some((name) => name.includes('Copy link'))).toBe(true);
    expect(readOnlyNames).not.toContain('Delete');
    expect(readOnlyNames).not.toContain('Move to another Space');
  });

  describe('filter and selection details', () => {
    afterEach(() => {
      act(() => useLayerFilterStore.getState().resetFilters());
    });
    const render = (nodes: Node[]) => {
      useCanvasStore.setState({ canvasId: 'space-1', nodes, edges: [] });
      act(() => {
        root?.render(<CanvasTopicsPanel />);
      });
    };

    it('shows Sketch rows only when the filter asks for them', () => {
      render([
        {
          id: 's1',
          type: 'sketch',
          position: { x: 0, y: 0 },
          data: { label: 'A sketch' },
        },
        {
          id: 'n1',
          type: 'note',
          position: { x: 0, y: 300 },
          data: { label: 'A note', content: '' },
        },
      ]);
      expect(container?.textContent).not.toContain('A sketch');
      act(() => useLayerFilterStore.getState().toggleKey('sketch'));
      expect(container?.textContent).toContain('A sketch');
      expect(container?.textContent).not.toContain('A note');
    });

    it('highlights exactly the selected rows', () => {
      render(
        ['a', 'b'].map((id, index) => ({
          id,
          type: 'note',
          position: { x: 0, y: index * 300 },
          data: { label: `Note ${id}`, content: '' },
        })),
      );
      const row = () =>
        container?.querySelector('[data-testid="topic-node-a"]');
      act(() => (row() as HTMLElement).click());
      expect(row()?.getAttribute('aria-selected')).toBe('true');
      act(() => {
        row()?.dispatchEvent(
          new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            metaKey: true,
          }),
        );
      });
      expect(row()?.getAttribute('aria-selected')).toBe('false');
    });

    it('drops the filter when another Space opens', () => {
      render([
        {
          id: 'n1',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'A note', content: '' },
        },
      ]);
      act(() => useLayerFilterStore.getState().toggleKey('image'));
      expect(useLayerFilterStore.getState().selectedKeys.size).toBe(1);
      act(() => useCanvasStore.setState({ canvasId: 'space-2' }));
      expect(useLayerFilterStore.getState().selectedKeys.size).toBe(0);
      expect(useSearchStore.getState().nodeTypes).toEqual([]);
    });
  });
});
