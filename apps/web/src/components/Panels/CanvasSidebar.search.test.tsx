// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { streamCanvasSearch } from '@/api/canvasSearch';
import { useGlobalSearchHotkey } from '@/hooks/useGlobalSearchHotkey';
import useCanvasStore from '@/store/canvasStore';
import { useExternalImportsStore } from '@/store/externalImportsStore';
import { useHiddenSpacesStore } from '@/store/hiddenSpacesStore';
import { useLayerFilterStore } from '@/store/layerFilterStore';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSearchStore } from '@/store/searchStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { isMac } from '@/utils/platform';

import { CanvasSidebar } from './CanvasSidebar';

import type { WorkspaceActiveAgentSpace } from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  remoteSpaces: [] as WorkspaceActiveAgentSpace[],
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/api/canvasSearch', () => ({ streamCanvasSearch: vi.fn() }));
vi.mock('@/components/Common/Loading', () => ({ Loading: () => null }));
vi.mock('./CanvasTopicsPanel/useWorkspaceActiveAgents', () => ({
  useWorkspaceActiveAgents: () => mocks.remoteSpaces,
}));
vi.mock('./CanvasLayerPanel/CanvasLayerTree', () => ({
  CanvasLayerTree: () => null,
}));
vi.mock('./CanvasLayerPanel/LayerNodeIcon', () => ({
  LayerNodeIcon: () => null,
  CanvasSearchNodeIcon: () => null,
}));
vi.mock('./FilesPanel', () => ({ FilesPanel: () => null }));
vi.mock('@/hooks/useTextHighlight', () => ({ useTextHighlight: vi.fn() }));
vi.mock('react-virtuoso', () => ({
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
    return data.map((row, index) => (
      <div key={index}>{itemContent(index, row)}</div>
    ));
  },
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function SidebarHarness({ isContentMounted = true } = {}) {
  useGlobalSearchHotkey();
  const isCollapsed = usePanelStore((s) => s.isLeftCollapsed);
  return (
    <MemoryRouter>
      <div
        data-canvas-panel="left"
        data-collapsed={isCollapsed ? 'true' : undefined}
        inert={isCollapsed}
      >
        <CanvasSidebar isContentMounted={isContentMounted} />
      </div>
      <div data-canvas-root data-search-scope="canvas" tabIndex={-1} />
    </MemoryRouter>
  );
}

function input(): HTMLInputElement {
  const field = Array.from(
    container.querySelectorAll<HTMLInputElement>('[data-canvas-search-input]'),
  ).find((element) => !element.closest('.hidden'));
  if (!field) throw new Error('Missing active sidebar search input');
  return field;
}

function press(element: EventTarget, key: string, find = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...(find ? (isMac ? { metaKey: true } : { ctrlKey: true }) : {}),
  });
  act(() => element.dispatchEvent(event));
  return event;
}

function typeQuery(query = 'example') {
  const field = input();
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(field, query);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function finishDebounce() {
  await act(async () => vi.advanceTimersByTimeAsync(200));
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.remoteSpaces = [];
  vi.mocked(streamCanvasSearch).mockReset();
  vi.mocked(streamCanvasSearch).mockImplementation(async (_id, { onEvent }) => {
    onEvent({
      type: 'match',
      tier: 'meta',
      match: {
        nodeId: 'node-a',
        nodeType: 'note',
        label: 'example',
        field: 'label',
        snippet: 'example',
        matchStart: 0,
        matchLength: 7,
        occurrenceIndex: 0,
      },
    });
    onEvent({ type: 'done', total: 1, truncated: false });
  });
  useExternalImportsStore.setState({
    pending: [],
    connect: vi.fn(),
    disconnect: vi.fn(),
  });
  useCanvasStore.setState({
    canvasId: 'canvas-1',
    canvasTitle: 'Space 1',
    nodes: [],
    edges: [],
    rfInstance: null,
    canvasWrapper: null,
  });
  useWorkspaceStore.setState({
    workspaceId: 'workspace-1',
    isReady: false,
    spaceTitles: { 'canvas-1': 'Space 1' },
    spaceSummaries: {},
  });
  useHiddenSpacesStore.setState({
    hiddenCanvasIds: [],
    showHiddenSpaces: false,
  });
  usePreviewWorkspaceStore.setState({
    canvasId: 'canvas-1',
    workspace: createEmptyWorkspace('g1'),
  });
  usePanelStore.setState({
    isStudio: true,
    leftMode: 'topics',
    isLeftCollapsed: false,
    focusCanvasSearchRequest: null,
    layerLocateRequest: null,
  });
  usePreviewSearchStore.getState().close();
  usePreviewSearchStore.getState().setPreferredSurface('canvas');
  useLayerFilterStore.getState().resetFilters();
  useSearchStore.getState().close();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useSearchStore.getState().close();
  vi.useRealTimers();
});

describe('sidebar search ownership', () => {
  it.each(['typing', 'Find'])(
    'opens Studio Topics workspace search via %s without hidden Layers closing it',
    async (trigger) => {
      act(() => root.render(<SidebarHarness />));
      if (trigger === 'Find') {
        expect(press(window, 'f', true).defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(input());
        expect(usePanelStore.getState().focusCanvasSearchRequest).toBeNull();
      }
      typeQuery();
      await finishDebounce();

      expect(useSearchStore.getState().scope).toEqual({
        kind: 'workspace',
        canvasIds: ['canvas-1'],
      });
      expect(input().value).toBe('example');
      expect(streamCanvasSearch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'mounts one results list and handles Enter once in Topics (Studio: %s)',
    async (isStudio) => {
      usePanelStore.setState({ isStudio });
      act(() => root.render(<SidebarHarness />));
      typeQuery();
      await finishDebounce();

      expect(
        container.querySelectorAll('[data-canvas-search-results]'),
      ).toHaveLength(1);
      press(input(), 'Enter');
      expect(useSearchStore.getState().collapsedNodeIds).toEqual(
        new Set([isStudio ? 'canvas-1:node-a' : 'node-a']),
      );
    },
  );

  it('keeps the query and filters but searches again when switching Studio scopes', async () => {
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    act(() => useSearchStore.getState().setNodeTypes(['note']));
    await finishDebounce();
    vi.mocked(streamCanvasSearch).mockClear();

    for (const mode of ['layers', 'topics'] as const) {
      act(() => usePanelStore.getState().setLeftMode(mode));

      expect(input().value).toBe('example');
      expect(useSearchStore.getState().results).toEqual([]);
      expect(useSearchStore.getState().scope).toEqual(
        mode === 'layers'
          ? { kind: 'canvas', canvasId: 'canvas-1' }
          : { kind: 'workspace', canvasIds: ['canvas-1'] },
      );
      await finishDebounce();
    }

    expect(streamCanvasSearch).toHaveBeenCalledTimes(2);
    expect(streamCanvasSearch).toHaveBeenLastCalledWith(
      'canvas-1',
      expect.objectContaining({
        request: { query: 'example', limit: 1000, nodeTypes: ['note'] },
      }),
    );
  });

  it('preserves same-scope search when switching Canvas Topics and Layers', async () => {
    usePanelStore.setState({ isStudio: false });
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    const results = useSearchStore.getState().results;

    for (const mode of ['layers', 'topics'] as const) {
      act(() => usePanelStore.getState().setLeftMode(mode));
      expect(input().value).toBe('example');
      expect(useSearchStore.getState().results).toBe(results);
    }
    await finishDebounce();
    expect(streamCanvasSearch).toHaveBeenCalledTimes(1);
  });

  it('aborts the old scope and ignores its late events before searching the new scope', async () => {
    vi.mocked(streamCanvasSearch).mockImplementation(
      () => new Promise<void>(() => {}),
    );
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    const oldRequest = vi.mocked(streamCanvasSearch).mock.calls[0][1];

    act(() => usePanelStore.getState().setLeftMode('layers'));
    expect(oldRequest.signal?.aborted).toBe(true);
    act(() =>
      oldRequest.onEvent({ type: 'error', message: 'obsolete request' }),
    );
    expect(useSearchStore.getState().error).toBeNull();
    expect(input().value).toBe('example');

    await finishDebounce();
    expect(streamCanvasSearch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(streamCanvasSearch).mock.calls[1][1].signal?.aborted).toBe(
      false,
    );
  });

  it('restarts a workspace query when its searchable Spaces change', async () => {
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    act(() =>
      useWorkspaceStore.setState({
        spaceTitles: { 'canvas-1': 'Space 1', 'canvas-2': 'Space 2' },
      }),
    );

    expect(input().value).toBe('example');
    expect(useSearchStore.getState().results).toEqual([]);
    await finishDebounce();
    expect(streamCanvasSearch).toHaveBeenCalledTimes(3);
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'workspace',
      canvasIds: ['canvas-1', 'canvas-2'],
    });
  });

  it.each(['attention', 'activity'] as const)(
    'preserves an active Workspace search when live %s reorders the same Spaces',
    async (update) => {
      vi.mocked(streamCanvasSearch).mockImplementation(
        () => new Promise<void>(() => {}),
      );
      useWorkspaceStore.setState({
        spaceTitles: { 'canvas-1': 'Space 1', 'canvas-2': 'Space 2' },
        spaceSummaries: {
          'canvas-1': { updatedAt: 100 },
          'canvas-2': { updatedAt: 200 },
        },
      });
      useHiddenSpacesStore.setState({ showHiddenSpaces: true });
      act(() => root.render(<SidebarHarness />));
      typeQuery();
      await finishDebounce();
      const requests = vi.mocked(streamCanvasSearch).mock.calls;
      expect(requests.map(([id]) => id)).toEqual(['canvas-2', 'canvas-1']);
      act(() => {
        for (const [, request] of requests) {
          request.onEvent({
            type: 'match',
            tier: 'meta',
            match: {
              nodeId: 'node-a',
              nodeType: 'note',
              label: 'example',
              field: 'label',
              snippet: 'example',
              matchStart: 0,
              matchLength: 7,
              occurrenceIndex: 0,
            },
          });
        }
      });
      press(input(), 'ArrowDown');
      press(input(), 'ArrowDown');
      press(input(), 'Enter');
      expect(useSearchStore.getState().collapsedNodeIds).toEqual(
        new Set(['canvas-1:node-a']),
      );
      const { scope, results, collapsedNodeIds } = useSearchStore.getState();

      act(() => {
        if (update === 'attention') {
          mocks.remoteSpaces = [
            {
              canvasId: 'canvas-1',
              title: 'Space 1',
              updatedAt: 100,
              agents: [
                {
                  nodeId: 'agent-1',
                  threadId: 'thread-1',
                  title: 'Running Agent',
                  status: 'running',
                  lastActivityAt: 100,
                },
              ],
            },
          ];
        } else {
          useWorkspaceStore.setState({
            spaceSummaries: {
              'canvas-1': { updatedAt: 300 },
              'canvas-2': { updatedAt: 200 },
            },
          });
        }
        root.render(<SidebarHarness />);
      });
      expect(useSearchStore.getState().scope).toBe(scope);
      expect(useSearchStore.getState().results).toBe(results);
      expect(useSearchStore.getState().collapsedNodeIds).toBe(collapsedNodeIds);
      expect(useSearchStore.getState().isStreaming).toBe(true);
      expect(requests.every(([, request]) => !request.signal?.aborted)).toBe(
        true,
      );
      expect(input().value).toBe('example');

      act(() =>
        useWorkspaceStore.setState({
          spaceTitles: { ...useWorkspaceStore.getState().spaceTitles },
        }),
      );
      await finishDebounce();
      expect(streamCanvasSearch).toHaveBeenCalledTimes(2);
      expect(useSearchStore.getState().scope).toBe(scope);
      press(input(), 'Enter');
      expect(useSearchStore.getState().collapsedNodeIds.size).toBe(0);
    },
  );

  it.each([false, true])(
    'restarts an active search when hidden Space visibility changes from %s',
    async (showHiddenSpaces) => {
      vi.mocked(streamCanvasSearch).mockImplementation(
        () => new Promise<void>(() => {}),
      );
      useWorkspaceStore.setState({
        spaceTitles: { 'canvas-1': 'Space 1', 'canvas-2': 'Space 2' },
      });
      useHiddenSpacesStore.setState({
        hiddenCanvasIds: ['canvas-2'],
        showHiddenSpaces,
      });
      act(() => root.render(<SidebarHarness />));
      typeQuery();
      await finishDebounce();
      const requests = [...vi.mocked(streamCanvasSearch).mock.calls];
      expect(requests.map(([id]) => id)).toEqual(
        showHiddenSpaces ? ['canvas-1', 'canvas-2'] : ['canvas-1'],
      );

      act(() =>
        useHiddenSpacesStore.getState().setShowHiddenSpaces(!showHiddenSpaces),
      );

      expect(requests.every(([, request]) => request.signal?.aborted)).toBe(
        true,
      );
      expect(input().value).toBe('example');
      expect(useSearchStore.getState().results).toEqual([]);
      expect(useSearchStore.getState().scope).toEqual({
        kind: 'workspace',
        canvasIds: showHiddenSpaces ? ['canvas-1'] : ['canvas-1', 'canvas-2'],
      });
      await finishDebounce();
      expect(streamCanvasSearch).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['Space', 'Workspace', 'unmount'])(
    'closes the session and cancels streaming on %s changes',
    async (change) => {
      vi.mocked(streamCanvasSearch).mockImplementation(
        () => new Promise<void>(() => {}),
      );
      if (change === 'Space') usePanelStore.setState({ leftMode: 'layers' });
      act(() => root.render(<SidebarHarness />));
      typeQuery();
      await finishDebounce();
      const request = vi.mocked(streamCanvasSearch).mock.calls[0][1];

      act(() => {
        if (change === 'Space') {
          usePanelStore.getState().setLeftMode('files');
          useCanvasStore.setState({ canvasId: 'canvas-2' });
        } else if (change === 'Workspace') {
          useWorkspaceStore.setState({ workspaceId: 'workspace-2' });
        } else {
          root.render(null);
        }
      });

      expect(request.signal?.aborted).toBe(true);
      act(() =>
        request.onEvent({ type: 'error', message: 'obsolete request' }),
      );
      expect(useSearchStore.getState()).toMatchObject({
        scope: null,
        query: '',
        results: [],
        error: null,
      });
      await finishDebounce();
      expect(streamCanvasSearch).toHaveBeenCalledTimes(1);
    },
  );

  it('cancels a debounced query when the sidebar unmounts', async () => {
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    act(() => root.render(null));
    await finishDebounce();
    expect(streamCanvasSearch).not.toHaveBeenCalled();
  });

  it('retains the Topics query across content unmounting on collapse', async () => {
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    const results = useSearchStore.getState().results;
    act(() => {
      usePanelStore.getState().setLeftCollapsed(true);
      root.render(<SidebarHarness isContentMounted={false} />);
    });
    expect(container.querySelector('[data-canvas-search-results]')).toBeNull();
    expect(useSearchStore.getState().results).toBe(results);
    act(() => {
      usePanelStore.getState().setLeftCollapsed(false);
      root.render(<SidebarHarness />);
    });
    await finishDebounce();
    expect(input().value).toBe('example');
    expect(streamCanvasSearch).toHaveBeenCalledTimes(1);
  });

  it('retains the Layers result instance across collapse without replaying search or focus', async () => {
    usePanelStore.setState({ leftMode: 'layers' });
    act(() => root.render(<SidebarHarness />));
    typeQuery();
    await finishDebounce();
    const results = container.querySelector('[data-canvas-search-results]');
    const canvas = container.querySelector<HTMLElement>('[data-canvas-root]');
    act(() => {
      canvas?.focus();
      usePanelStore.getState().setLeftCollapsed(true);
      root.render(<SidebarHarness isContentMounted={false} />);
    });
    expect(container.querySelector('[data-canvas-search-results]')).toBe(
      results,
    );

    act(() => {
      usePanelStore.getState().setLeftCollapsed(false);
      root.render(<SidebarHarness />);
    });
    await finishDebounce();
    expect(input().value).toBe('example');
    expect(document.activeElement).toBe(canvas);
    expect(streamCanvasSearch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'keeps Files free of search results and routes Find to the active field (Studio: %s)',
    async (isStudio) => {
      usePanelStore.setState({ isStudio });
      act(() => root.render(<SidebarHarness />));
      typeQuery();
      await finishDebounce();
      act(() => usePanelStore.getState().setLeftMode('files'));
      expect(
        container.querySelector('[data-canvas-search-results]'),
      ).toBeNull();

      press(window, 'f', true);
      expect(usePanelStore.getState().leftMode).toBe(
        isStudio ? 'topics' : 'layers',
      );
      expect(document.activeElement).toBe(input());
      expect(input().value).toBe('example');
    },
  );
});
