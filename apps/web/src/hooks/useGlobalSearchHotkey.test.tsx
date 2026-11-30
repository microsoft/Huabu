// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isMac } from '@/utils/platform';

import { useGlobalSearchHotkey } from './useGlobalSearchHotkey';
import useCanvasStore from '../store/canvasStore';
import { usePanelStore } from '../store/panelStore';
import { usePreviewSearchStore } from '../store/previewSearchStore';
import { createEmptyWorkspace } from '../store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '../store/previewWorkspace/store';
import { useSearchStore } from '../store/searchStore';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

function SearchHotkeyProbe({
  scope,
  pdfViewerMode,
}: {
  scope: 'canvas' | 'node';
  pdfViewerMode?: 'built-in' | 'browser';
}): React.JSX.Element {
  useGlobalSearchHotkey();
  return (
    <div
      data-search-scope={scope}
      data-search-node-id={scope === 'node' ? 'pdf-1' : undefined}
      tabIndex={-1}
    >
      {pdfViewerMode ? <div data-pdf-viewer-mode={pdfViewerMode} /> : null}
    </div>
  );
}

function pressFind(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'f',
    bubbles: true,
    cancelable: true,
    ...(isMac ? { metaKey: true } : { ctrlKey: true }),
  });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useCanvasStore.setState({ canvasId: 'canvas-1' });
  usePanelStore.setState({
    isLeftCollapsed: true,
    focusCanvasSearchRequest: null,
  });
  usePreviewWorkspaceStore.setState({
    canvasId: 'canvas-1',
    workspace: createEmptyWorkspace('g1'),
  });
  usePreviewSearchStore.getState().close();
  usePreviewSearchStore.getState().setPreferredSurface('canvas');
  useSearchStore.getState().close();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useGlobalSearchHotkey search layers', () => {
  it('opens preview search without touching Canvas search or its panel', () => {
    act(() => root.render(<SearchHotkeyProbe scope="node" />));
    const target = container.querySelector<HTMLElement>('[data-search-scope]');
    target?.focus();

    act(() => pressFind());

    expect(usePreviewSearchStore.getState()).toMatchObject({
      nodeId: 'pdf-1',
      isOpen: true,
    });
    expect(useSearchStore.getState().scope).toBeNull();
    expect(usePanelStore.getState()).toMatchObject({
      isLeftCollapsed: true,
      focusCanvasSearchRequest: null,
    });
  });

  it('opens Canvas search without changing preview search', () => {
    usePreviewSearchStore.getState().open('pdf-1');
    usePreviewSearchStore.getState().setQuery('pdf query');
    act(() => root.render(<SearchHotkeyProbe scope="canvas" />));
    const target = container.querySelector<HTMLElement>('[data-search-scope]');
    target?.focus();

    act(() => pressFind());

    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });
    expect(usePanelStore.getState()).toMatchObject({
      isLeftCollapsed: false,
      focusCanvasSearchRequest: 1,
    });
    expect(usePreviewSearchStore.getState()).toMatchObject({
      nodeId: 'pdf-1',
      query: 'pdf query',
      isOpen: true,
    });
  });

  it('lets native browser Find pass through when a PDF preview is in browser viewer mode', () => {
    act(() =>
      root.render(<SearchHotkeyProbe scope="node" pdfViewerMode="browser" />),
    );
    const target = container.querySelector<HTMLElement>('[data-search-scope]');
    target?.focus();

    let dispatched: KeyboardEvent | undefined;
    act(() => {
      dispatched = pressFind();
    });

    expect(dispatched?.defaultPrevented).toBe(false);
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toBeNull();
  });

  it('routes Find to the active Preview tab when opened from Files/Canvas or focused on a tab header, and switches back after Canvas pointerdown', () => {
    function WorkspaceProbe() {
      useGlobalSearchHotkey();
      return (
        <div>
          <div data-search-scope="canvas">
            <button type="button" data-testid="files-row">
              README.md
            </button>
          </div>
          <div data-canvas-panel="right" tabIndex={-1}>
            <section data-preview-group-id="g1">
              <button type="button" role="tab" data-testid="preview-tab">
                README.md
              </button>
              <div data-preview-active="true">
                <div
                  data-search-scope="node"
                  data-search-node-id="file:canvas-1:dev-1:/README.md"
                >
                  # Content
                </div>
              </div>
            </section>
          </div>
        </div>
      );
    }

    act(() => root.render(<WorkspaceProbe />));
    const filesRow = container.querySelector<HTMLElement>(
      '[data-testid="files-row"]',
    );
    filesRow?.focus();

    // Opening a file preview records preview intent even while focus remains on the Files row.
    act(() => {
      usePreviewWorkspaceStore.getState().openPreviewTarget({
        kind: 'file',
        canvasId: 'canvas-1',
        agentletId: 'dev-1',
        path: '/README.md',
      });
    });
    expect(document.activeElement).toBe(filesRow);

    act(() => pressFind());
    expect(usePreviewSearchStore.getState()).toMatchObject({
      nodeId: 'file:canvas-1:dev-1:/README.md',
      isOpen: true,
    });
    expect(useSearchStore.getState().scope).toBeNull();

    // Focusing a tab header inside the right panel also routes Find to the active tab.
    usePreviewSearchStore.getState().close();
    const tabButton = container.querySelector<HTMLElement>(
      '[data-testid="preview-tab"]',
    );
    act(() => {
      tabButton?.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
      tabButton?.focus();
    });
    act(() => pressFind());
    expect(usePreviewSearchStore.getState()).toMatchObject({
      nodeId: 'file:canvas-1:dev-1:/README.md',
      isOpen: true,
    });

    // Clicking back on Canvas/Files switches preferred surface back to Canvas search.
    act(() => {
      filesRow?.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
      filesRow?.focus();
    });
    act(() => pressFind());
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });
  });

  it('scopes Find strictly to the focused split group and active visible tab, falling back to Canvas search on chat, image, unavailable, or collapsed previews', () => {
    function SplitWorkspaceProbe({
      collapsed = false,
      activeNodeSearchId = 'file:canvas-1:dev-1:/active.ts',
      unavailable = false,
      browserPdf = false,
    }: {
      collapsed?: boolean;
      activeNodeSearchId?: string | null;
      unavailable?: boolean;
      browserPdf?: boolean;
    }) {
      useGlobalSearchHotkey();
      return (
        <div>
          <div data-search-scope="canvas" tabIndex={-1} data-testid="canvas" />
          <div
            data-canvas-panel="right"
            data-collapsed={collapsed ? 'true' : 'false'}
            tabIndex={-1}
          >
            <section data-preview-group-id="g1">
              <div data-preview-active="false">
                <div data-search-scope="node" data-search-node-id="hidden-warm">
                  Warm inactive tab
                </div>
              </div>
              <div data-preview-active="true">
                {activeNodeSearchId === 'chat' ? (
                  <div data-testid="chat-tab">Conversation</div>
                ) : (
                  <div
                    data-search-scope="node"
                    data-search-node-id={activeNodeSearchId ?? undefined}
                    data-search-unavailable={unavailable ? '' : undefined}
                  >
                    {browserPdf ? <div data-pdf-viewer-mode="browser" /> : null}
                  </div>
                )}
              </div>
            </section>
            <section data-preview-group-id="g2">
              <div data-preview-active="true">
                <div
                  data-search-scope="node"
                  data-search-node-id="other-group-doc"
                >
                  Other split group
                </div>
              </div>
            </section>
          </div>
        </div>
      );
    }

    act(() => root.render(<SplitWorkspaceProbe />));
    container.querySelector<HTMLElement>('[data-testid="canvas"]')?.focus();
    usePreviewSearchStore.getState().setPreferredSurface('preview');

    // Targets active tab in g1, ignoring hidden warm tab and unfocused g2.
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().nodeId).toBe(
      'file:canvas-1:dev-1:/active.ts',
    );

    // Switching active group to g2 routes Find to g2's active tab.
    usePreviewSearchStore.getState().close();
    usePreviewWorkspaceStore.setState((state) => ({
      workspace: {
        ...state.workspace,
        groups: [
          { id: 'g1', tabIds: [], activeTabId: null },
          { id: 'g2', tabIds: [], activeTabId: null },
        ],
        activeGroupId: 'g2',
      },
    }));
    usePreviewSearchStore.getState().setPreferredSurface('preview');
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().nodeId).toBe('other-group-doc');

    // Active Chat tab in g1 must NOT leak into g2 or hidden-warm; falls back to Canvas search.
    usePreviewSearchStore.getState().close();
    useSearchStore.getState().close();
    usePreviewWorkspaceStore.setState((state) => ({
      workspace: { ...state.workspace, activeGroupId: 'g1' },
    }));
    usePreviewSearchStore.getState().setPreferredSurface('preview');
    act(() => root.render(<SplitWorkspaceProbe activeNodeSearchId="chat" />));
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });

    // Non-searchable node (e.g. image: data-search-scope="node" without data-search-node-id) and unavailable binary preview fall back to Canvas search.
    useSearchStore.getState().close();
    act(() => root.render(<SplitWorkspaceProbe activeNodeSearchId={null} />));
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });

    useSearchStore.getState().close();
    act(() => root.render(<SplitWorkspaceProbe unavailable />));
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });

    // Browser PDF mode in active tab passes native Find through even when focus remained on Canvas.
    useSearchStore.getState().close();
    act(() => root.render(<SplitWorkspaceProbe browserPdf />));
    let browserEvent: KeyboardEvent | undefined;
    act(() => {
      browserEvent = pressFind();
    });
    expect(browserEvent?.defaultPrevented).toBe(false);
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toBeNull();

    // Collapsed right panel falls back to Canvas search.
    act(() => root.render(<SplitWorkspaceProbe collapsed />));
    act(() => pressFind());
    expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    expect(useSearchStore.getState().scope).toEqual({
      kind: 'canvas',
      canvasId: 'canvas-1',
    });
  });
});
