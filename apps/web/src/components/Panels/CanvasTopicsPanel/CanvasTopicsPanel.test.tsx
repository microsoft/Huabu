// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { useLayerFilterStore } from '@/store/layerFilterStore';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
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

  it('promotes only an active standalone Coordinator Agent into the working pool, latches it when streaming finishes in the active tab, and sinks prompt Frames below Standalone Agents', () => {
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

    // 1. Start with both Coordinators idle; open Coordinator (2) in Preview.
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
      'topic-section-standalone-agents',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);

    const coord2InitialRow = container?.querySelector<HTMLElement>(
      '[data-testid="topic-node-coord-2"]',
    );
    act(() => {
      coord2InitialRow?.click();
    });

    // 2. Dispatch a task on Coordinator (2) -> status flips to 'running'.
    // Only Coordinator (2) promotes to the top; Coordinator (1) stays in Standalone Agents!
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
      'topic-section-standalone-agents',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);
    expect(
      container?.querySelector(
        '[data-testid="topic-section-standalone-agents"]',
      )?.textContent,
    ).toContain('Agents (1)');

    // 3. Coordinator (2) finishes streaming while still open in Preview
    // (auto-acknowledged: status='done', viewed=true -> live 'idle').
    // Anti-jump latch keeps it in place while the user reads the reply!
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
      'topic-section-standalone-agents',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);

    // 4. User switches Preview tab to another node -> latch releases and
    // Coordinator (2) settles cleanly back into Standalone Agents (2).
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
      'topic-section-topic:frame-issues',
      'topic-section-standalone-agents',
      'topic-section-topic:frame-prompt',
      'topic-section-unclustered',
    ]);
    expect(
      container?.querySelector(
        '[data-testid="topic-section-standalone-agents"]',
      )?.textContent,
    ).toContain('Agents (2)');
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
      expect(item('Locate on canvas')).toBeDefined();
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

  it('offers no Locate or Move when the Canvas is not mounted', () => {
    useCanvasStore.setState({
      rfInstance: null,
      canvasWrapper: null,
      canvasId: 'space-1',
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
    const names = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).map((el) => el.textContent);
    expect(names).toContain('Delete');
    expect(names).not.toContain('Locate on canvas');
    expect(names).not.toContain('Move to another Space');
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
