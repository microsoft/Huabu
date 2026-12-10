// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, type ReactNode, type KeyboardEventHandler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InPreviewSearchBar } from '@/components/Panels/ExpandedNodePanel/InPreviewSearchBar';
import { PreviewSearchAdapterProvider } from '@/components/Panels/ExpandedNodePanel/PreviewSearchAdapterContext';
import { usePreviewSearchStore } from '@/store/previewSearchStore';

import { PDFPreview } from './PDFPreview';

import type { PdfPageText } from './pdfTextIndex';
import type * as PreviewSearchContext from '@/components/Panels/ExpandedNodePanel/PreviewSearchAdapterContext';
import type * as ReactI18Next from 'react-i18next';

interface DocumentProps {
  children: ReactNode;
  error: ReactNode;
  onLoadError: () => void;
  onSourceError: () => void;
  onLoadSuccess: (document: { numPages: number }) => void;
}

const mocks = vi.hoisted(() => ({
  registerSearch: vi.fn(),
  toast: vi.fn(),
  index: vi.fn(),
  document: vi.fn<(props: DocumentProps) => void>(),
  page: vi.fn(),
  header: null as HTMLElement | null,
  intersection: null as IntersectionObserverCallback | null,
  resize: null as ResizeObserverCallback | null,
  indexPages: new Map<number, PdfPageText>(),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof ReactI18Next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('@/api/artifact', () => ({
  resolveArtifactUrl: (src: string) => src,
  uploadImage: vi.fn(),
}));
vi.mock('@/store/canvasStore', () => ({
  default: Object.assign(
    (select: (state: unknown) => unknown) =>
      select({ canvasId: 'canvas-1', nodes: [] }),
    { subscribe: () => () => {} },
  ),
  selectCanWriteCanvas: () => false,
}));
vi.mock('@/store/chatStore', () => ({ useChatStore: {} }));
vi.mock('@/store/workspaceStore', () => ({
  useWorkspaceStore: {
    getState: () => ({ workspaceId: 'workspace-1' }),
    subscribe: () => () => {},
  },
}));
vi.mock('@/store/acpProfilesStore', () => ({
  loadDefaultAgentBinding: vi.fn(),
}));
vi.mock('@/store/conversationOwner', () => ({
  conversationViewForNode: vi.fn(),
}));
vi.mock('@/store/panelStore', () => ({ usePanelStore: {} }));
vi.mock('@/store/previewWorkspace/store', () => ({
  usePreviewWorkspaceStore: {},
}));
vi.mock('@/components/Nodes/PreviewHeaderSlot', () => ({
  usePreviewHeaderSlot: () => ({ el: mocks.header }),
}));
vi.mock(
  '@/components/Panels/ExpandedNodePanel/PreviewSearchAdapterContext',
  async (importOriginal) => {
    const actual = await importOriginal<typeof PreviewSearchContext>();
    return {
      ...actual,
      useRegisterPreviewSearchAdapter: (
        adapter: Parameters<typeof actual.useRegisterPreviewSearchAdapter>[0],
      ) => {
        mocks.registerSearch(adapter);
        actual.useRegisterPreviewSearchAdapter(adapter);
      },
    };
  },
);
vi.mock('./usePdfTextIndex', () => ({
  usePdfTextIndex: (options: unknown) => {
    mocks.index(options);
    return { pages: mocks.indexPages, isIndexing: false };
  },
}));
vi.mock('./pdfWorker', () => ({ PDF_DOCUMENT_OPTIONS: {} }));
vi.mock('../FloatingDragHandle', () => ({
  FloatingDragHandle: () => <div data-drag-handle />,
}));
vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div data-loading />,
}));
vi.mock('react-pdf', () => ({
  Document: (props: DocumentProps) => {
    mocks.document(props);
    return (
      <>
        {props.children}
        {props.error}
      </>
    );
  },
}));
vi.mock('./PDFPageWithOverlay', () => ({
  PDFPageWithOverlay: (props: {
    pageIndex: number;
    captureEnabled: boolean;
  }) => {
    mocks.page(props);
    return (
      <div data-page={props.pageIndex}>
        <p data-preview-search-content>
          {mocks.indexPages.get(props.pageIndex)?.text}
        </p>
      </div>
    );
  },
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(10, 100, 80, 20),
  );
  mocks.indexPages = new Map();
  usePreviewSearchStore.getState().open('pdf-1');
  usePreviewSearchStore.getState().setQuery('existing search');
  mocks.intersection = null;
  mocks.resize = null;
  mocks.header = document.createElement('div');
  document.body.append(mocks.header);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        mocks.resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        mocks.intersection = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  mocks.header?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(
  interactive = false,
  embedded = true,
  onDoubleClick?: () => void,
  onKeyDown?: KeyboardEventHandler,
  scrollViewKey?: string,
) {
  act(() =>
    root.render(
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Simulates the enclosing React Flow event boundary, not an interactive control.
      <div onDoubleClick={onDoubleClick} onKeyDown={onKeyDown}>
        <PDFPreview
          id="pdf-1"
          data={{ src: 'document.pdf' }}
          embedded={embedded}
          interactive={interactive}
          scrollViewKey={scrollViewKey}
        />
      </div>,
    ),
  );
}

function load() {
  act(() => mocks.document.mock.lastCall?.[0].onLoadSuccess({ numPages: 20 }));
}

describe('embedded PDF reader', () => {
  it('places the properties header before the pages in the same scrolling content', () => {
    act(() =>
      root.render(
        <PDFPreview
          data={{ src: 'document.pdf' }}
          scrollHeader={<div data-properties>Venue: UIST</div>}
        />,
      ),
    );
    load();
    const viewport = container.querySelector('[data-pdf-scroll-viewport]');
    const properties = viewport?.querySelector('[data-properties]');
    const page = viewport?.querySelector('[data-pdf-page-shell="0"]');
    expect(properties).not.toBeNull();
    expect(page).not.toBeNull();
    expect(viewport?.firstElementChild?.contains(properties ?? null)).toBe(
      true,
    );
    expect(viewport?.firstElementChild?.contains(page ?? null)).toBe(true);
    expect(page && properties?.compareDocumentPosition(page)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('does not let a failed previous source settle a replacement handoff', async () => {
    const renderSource = (src: string) =>
      root.render(
        <PreviewSearchAdapterProvider>
          <InPreviewSearchBar
            scopeEl={container}
            nodeId="pdf-1"
            requiresAdapter
          />
          <PDFPreview id="pdf-1" data={{ src }} />
        </PreviewSearchAdapterProvider>,
      );
    usePreviewSearchStore.getState().reveal('pdf-1', 'needle', 0);
    act(() => renderSource('old.pdf'));
    const oldLoadError = mocks.document.mock.lastCall?.[0].onLoadError;
    act(() => oldLoadError?.());
    expect(usePreviewSearchStore.getState().navigationRequest).toBeNull();
    mocks.toast.mockClear();
    mocks.indexPages = new Map([[0, { pageIndex: 0, text: 'needle' }]]);
    act(() => {
      usePreviewSearchStore.getState().reveal('pdf-1', 'needle', 0);
      renderSource('replacement.pdf');
    });
    act(() => oldLoadError?.());
    expect(usePreviewSearchStore.getState().navigationRequest).not.toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
    load();
    await act(async () => {
      await vi.waitFor(() =>
        expect(usePreviewSearchStore.getState().navigationRequest).toBeNull(),
      );
    });
    expect(container.textContent).toContain('1/1');
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each(['onLoadError', 'onSourceError'] as const)(
    'settles a failed cold PDF handoff on %s',
    async (callback) => {
      usePreviewSearchStore.getState().reveal('pdf-1', 'needle', 0);
      act(() =>
        root.render(
          <PreviewSearchAdapterProvider>
            <InPreviewSearchBar
              scopeEl={container}
              nodeId="pdf-1"
              requiresAdapter
            />
            <PDFPreview id="pdf-1" data={{ src: 'document.pdf' }} />
          </PreviewSearchAdapterProvider>,
        ),
      );
      expect(usePreviewSearchStore.getState().navigationRequest).not.toBeNull();
      act(() => mocks.document.mock.lastCall?.[0][callback]());
      expect(usePreviewSearchStore.getState().navigationRequest).toBeNull();
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
        'search.previewMatchNotVisible',
        { tone: 'info', duration: 4000 },
      );
      expect(container.textContent).not.toContain('…');
    },
  );

  it.each(['alpha', 'missing'])(
    'waits for the new query adapter after an already indexed %s search',
    async (previousQuery) => {
      mocks.indexPages = new Map([
        [0, { pageIndex: 0, text: 'alpha alpha alpha' }],
        [1, { pageIndex: 1, text: 'beta' }],
      ]);
      usePreviewSearchStore.getState().reveal('pdf-1', previousQuery, 0);
      act(() =>
        root.render(
          <PreviewSearchAdapterProvider>
            <InPreviewSearchBar
              scopeEl={container}
              nodeId="pdf-1"
              requiresAdapter
            />
            <PDFPreview id="pdf-1" data={{ src: 'document.pdf' }} />
          </PreviewSearchAdapterProvider>,
        ),
      );
      load();
      mocks.toast.mockClear();
      const scroll = vi
        .spyOn(HTMLElement.prototype, 'scrollIntoView')
        .mockImplementation(() => {});
      act(() => usePreviewSearchStore.getState().reveal('pdf-1', 'beta', 0));
      await act(async () => {
        await vi.waitFor(() =>
          expect(usePreviewSearchStore.getState().navigationRequest).toBeNull(),
        );
      });
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(
        (scroll.mock.instances[0] as HTMLElement).dataset.pdfPageShell,
      ).toBe('1');
      expect(container.textContent).toContain('1/1');
      expect(usePreviewSearchStore.getState().navigationRequest).toBeNull();
      expect(mocks.toast).not.toHaveBeenCalled();
    },
  );

  it.each([-1, 1, 3])(
    'reports unavailable PDF occurrence %s without navigating to another one',
    (occurrenceIndex) => {
      mocks.indexPages = new Map([[0, { pageIndex: 0, text: 'beta' }]]);
      usePreviewSearchStore.getState().reveal('pdf-1', 'beta', 0);
      act(() =>
        root.render(
          <PreviewSearchAdapterProvider>
            <InPreviewSearchBar
              scopeEl={container}
              nodeId="pdf-1"
              requiresAdapter
            />
            <PDFPreview id="pdf-1" data={{ src: 'document.pdf' }} />
          </PreviewSearchAdapterProvider>,
        ),
      );
      load();
      mocks.toast.mockClear();
      const scroll = vi
        .spyOn(HTMLElement.prototype, 'scrollIntoView')
        .mockImplementation(() => {});
      act(() =>
        usePreviewSearchStore
          .getState()
          .reveal('pdf-1', 'beta', occurrenceIndex),
      );
      expect(scroll).not.toHaveBeenCalled();
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
        'search.previewMatchNotVisible',
        { tone: 'info', duration: 4000 },
      );
      expect(usePreviewSearchStore.getState().navigationRequest).toBeNull();
    },
  );

  it('retains a cold PDF handoff until the document, adapter, and text-layer range are ready', async () => {
    usePreviewSearchStore.getState().reveal('pdf-1', 'needle', 3);
    act(() =>
      root.render(
        <PreviewSearchAdapterProvider>
          <InPreviewSearchBar
            scopeEl={container}
            nodeId="pdf-1"
            requiresAdapter
          />
          <p data-preview-search-content>needle</p>
          <PDFPreview id="pdf-1" data={{ src: 'document.pdf' }} />
        </PreviewSearchAdapterProvider>,
      ),
    );
    expect(usePreviewSearchStore.getState().navigationRequest).not.toBeNull();
    expect(mocks.registerSearch.mock.lastCall?.[0]).toMatchObject({
      matchCount: 0,
      canNavigate: false,
      isSearching: true,
    });
    mocks.indexPages = new Map(
      Array.from({ length: 4 }, (_, pageIndex) => [
        pageIndex,
        { pageIndex, text: 'needle' },
      ]),
    );
    load();
    await act(async () => {
      await vi.waitFor(() =>
        expect(usePreviewSearchStore.getState().navigationRequest).toBeNull(),
      );
    });
    expect(usePreviewSearchStore.getState().navigationRequest).toBeNull();
    expect(container.textContent).toContain('4/4');
  });
  it('remembers resolved page dimensions so cold remounts do not shift custom zoom', () => {
    const key = 'node:pdf-preview-test:natural-size';
    render(true, false, undefined, undefined, key);
    load();
    act(() =>
      mocks.resize?.(
        [{ contentRect: { width: 612, height: 400 } }] as ResizeObserverEntry[],
        {} as ResizeObserver,
      ),
    );
    act(() =>
      mocks.page.mock.lastCall?.[0].onAspectRatioResolved(0, 0.75, 600),
    );
    act(() =>
      mocks.header
        ?.querySelector<HTMLButtonElement>(
          'button[aria-label="canvasControls.zoomIn"]',
        )
        ?.click(),
    );
    const width = container.querySelector<HTMLElement>(
      '[data-pdf-page-shell="0"]',
    )?.style.width;
    expect(width).toBe('762px');
    act(() => root.render(null));
    render(true, false, undefined, undefined, key);
    load();
    expect(
      container.querySelector<HTMLElement>('[data-pdf-page-shell="0"]')?.style
        .width,
    ).toBe(width);
  });

  it('places compact zoom in the host header and exposes fit modes only in the percentage menu', async () => {
    render(true, false);
    load();
    act(() =>
      mocks.resize?.(
        [{ contentRect: { width: 612, height: 400 } }] as ResizeObserverEntry[],
        {} as ResizeObserver,
      ),
    );
    const button = (label: string) => {
      const element = mocks.header?.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]`,
      );
      if (!element) throw new Error(`Missing ${label} button`);
      return element;
    };
    const shell = container.querySelector<HTMLElement>(
      '[data-pdf-page-shell="0"]',
    );
    expect(shell?.style.width).toBe('612px');
    expect(container.querySelector('[role="group"]')).toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(mocks.header?.textContent).not.toContain('node.pdfFitWidth');
    expect(button('node.pdfZoomMenu').textContent).toBe('100%');
    act(() => button('canvasControls.zoomIn').click());
    expect(shell?.style.width).toBe('765px');
    expect(button('node.pdfZoomMenu').textContent).toBe('125%');
    await act(async () => button('node.pdfZoomMenu').click());
    const fitPage = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'node.pdfFitPage');
    act(() => fitPage?.click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(button('node.pdfZoomMenu'));
    expect(Number.parseFloat(shell?.style.width ?? '')).toBeLessThan(400);
    expect(
      container
        .querySelector('[data-pdf-scroll-viewport]')
        ?.classList.contains('overflow-x-auto'),
    ).toBe(true);
    expect(mocks.registerSearch).toHaveBeenCalled();
    await act(async () => button('node.pdfZoomMenu').click());
    const activeMode = document.querySelector(
      '[role="menuitem"][aria-current="true"]',
    );
    expect(activeMode?.textContent).toBe('node.pdfFitPage');
    const reset = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'node.pdfResetZoom');
    act(() => reset?.click());
    expect(button('node.pdfZoomMenu').textContent).toBe('100%');
    expect(shell?.style.width).toBe('612px');
  });

  it('supports keyboard opening, menu navigation and Escape without changing zoom', async () => {
    render(true, false);
    load();
    const trigger = mocks.header?.querySelector<HTMLButtonElement>(
      'button[aria-label="node.pdfZoomMenu"]',
    );
    if (!trigger) throw new Error('Missing zoom menu trigger');
    act(() => trigger.focus());
    await act(async () =>
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const items = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    );
    expect(items).toHaveLength(3);
    act(() => items[0].focus());
    act(() =>
      items[0].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(items[1]);
    act(() =>
      items[1].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'End',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(items[2]);
    act(() =>
      items[2].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it.each([true, false])(
    'claims navigation keys only while embedded reader is interactive: %s',
    (interactive) => {
      const ancestor = vi.fn();
      render(interactive, true, undefined, ancestor);
      const viewport = container.querySelector('[data-pdf-scroll-viewport]');
      if (!viewport) throw new Error('Missing viewport');
      expect(
        container.querySelector('[data-keyboard-interactive]') !== null,
      ).toBe(interactive);
      for (const key of [
        'ArrowDown',
        'ArrowUp',
        'ArrowLeft',
        'ArrowRight',
        ' ',
      ]) {
        ancestor.mockClear();
        const event = new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
        });
        act(() => viewport.dispatchEvent(event));
        expect(ancestor).toHaveBeenCalledTimes(interactive ? 0 : 1);
        expect(event.defaultPrevented).toBe(false);
      }
      for (const key of ['Escape', 'Tab', 'Enter', 'PageDown', 'Home']) {
        ancestor.mockClear();
        act(() =>
          viewport.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true }),
          ),
        );
        expect(ancestor).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    [true, true, 0],
    [false, true, 1],
    [true, false, 1],
  ])(
    'contains double-click only for interactive embedded content (%s, %s)',
    (interactive, embedded, calls) => {
      const onDoubleClick = vi.fn();
      render(interactive, embedded, onDoubleClick);
      load();
      const page = container.querySelector('[data-page]');
      if (!page) throw new Error('Missing PDF page');
      const event = new MouseEvent('dblclick', {
        bubbles: true,
        cancelable: true,
      });
      act(() => page.dispatchEvent(event));
      expect(onDoubleClick).toHaveBeenCalledTimes(calls);
      // Native word selection must not be cancelled.
      expect(event.defaultPrevented).toBe(false);
    },
  );

  it('reuses virtualized pages without preview tools, search indexing, or header portals', () => {
    render();
    load();
    expect(container.querySelectorAll('[data-pdf-page-shell]')).toHaveLength(
      20,
    );
    expect(container.querySelectorAll('[data-page]')).toHaveLength(1);
    expect(mocks.page).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureEnabled: false }),
    );
    expect(mocks.header?.childElementCount).toBe(0);
    expect(mocks.registerSearch).not.toHaveBeenCalled();
    expect(mocks.index).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
    expect(
      container.querySelector('[data-pdf-reader]')?.hasAttribute('inert'),
    ).toBe(true);
    expect(
      container
        .querySelector('[data-pdf-scroll-viewport]')
        ?.classList.contains('overflow-y-auto'),
    ).toBe(true);

    const page = container.querySelector('[data-pdf-page-shell="10"]');
    act(() =>
      mocks.intersection?.(
        [{ target: page, isIntersecting: true }] as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      ),
    );
    expect(container.querySelector('[data-page="10"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-page]')).toHaveLength(2);
  });

  it('contains sole-selected regular wheel at either edge but passes modifier gestures to canvas', () => {
    const canvasWheel = vi.fn();
    container.addEventListener('wheel', canvasWheel);
    render(true);
    const viewport = container.querySelector<HTMLElement>(
      '[data-pdf-scroll-viewport]',
    );
    if (!viewport) throw new Error('Missing PDF scroll viewport');
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 600 },
    });
    expect(
      container.querySelector('[data-pdf-reader]')?.hasAttribute('inert'),
    ).toBe(false);
    expect(viewport.tabIndex).toBe(0);
    for (const scrollTop of [0, 1400]) {
      viewport.scrollTop = scrollTop;
      const event = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: 20,
      });
      viewport.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(canvasWheel).not.toHaveBeenCalled();
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) {
      const event = new WheelEvent('wheel', { bubbles: true });
      // Happy DOM does not initialize inherited WheelEvent modifiers.
      Object.defineProperty(event, modifier, { value: true });
      viewport.dispatchEvent(event);
    }
    expect(canvasWheel).toHaveBeenCalledTimes(4);

    render(false);
    viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    expect(canvasWheel).toHaveBeenCalledTimes(5);
    expect(viewport.classList.contains('overflow-y-auto')).toBe(true);
    expect(
      container.querySelector('[data-pdf-reader]')?.hasAttribute('inert'),
    ).toBe(true);
    expect(viewport.hasAttribute('tabindex')).toBe(false);
    container.removeEventListener('wheel', canvasWheel);
  });

  it('keeps loading failures visible and permits an explicit retry', () => {
    render(true);
    expect(container.querySelector('[data-loading]')).not.toBeNull();
    act(() => mocks.document.mock.lastCall?.[0].onLoadError());
    expect(container.querySelector('[data-loading]')).toBeNull();
    expect(container.textContent).toContain('node.errorLoadingPdf');
    act(() => container.querySelector('button')?.click());
    expect(container.querySelector('[data-loading]')).not.toBeNull();
    load();
    expect(container.querySelector('[data-loading]')).toBeNull();
  });

  it('preserves header actions and search integration for expanded previews', () => {
    render(true, false);
    load();
    expect(mocks.header?.querySelectorAll('button')).toHaveLength(5);
    expect(
      mocks.header?.querySelector('[aria-label="node.selectAreaToCapture"]'),
    ).not.toBeNull();
    expect(
      mocks.header?.querySelector('[aria-label="node.download"]'),
    ).not.toBeNull();
    expect(mocks.header?.querySelectorAll('[aria-pressed]')).toHaveLength(1);
    expect(mocks.registerSearch).toHaveBeenCalled();
    expect(mocks.index).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );
    expect(
      container
        .querySelector('[data-pdf-reader]')
        ?.getAttribute('data-pdf-reader'),
    ).toBe('preview');
  });
});
