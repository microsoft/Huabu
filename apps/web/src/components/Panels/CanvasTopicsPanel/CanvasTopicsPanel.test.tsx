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

import { CanvasTopicsPanel } from './index';

import type { Edge, Node } from '@xyflow/react';

vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div role="status" />,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/Panels/CanvasLayerPanel/LayerNodeIcon', () => ({
  LayerNodeIcon: ({ type }: { type: string }) => (
    <span data-testid={`icon-${type}`} />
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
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
});
