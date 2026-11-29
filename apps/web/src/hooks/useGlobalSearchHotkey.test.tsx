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
  usePreviewSearchStore.getState().close();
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
});
