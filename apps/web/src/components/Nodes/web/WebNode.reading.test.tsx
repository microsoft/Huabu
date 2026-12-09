// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { PropertySymbol, type Window as HappyWindow } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebNode, type WebNodeType } from './WebNode';

import type { CanvasWebNodeData } from '../types';
import type { NodeProps } from '@xyflow/react';

const mocks = vi.hoisted(() => ({
  presentation: {
    mode: 'overview' as 'minimal' | 'overview' | 'reading',
    isVisible: true,
    isSoleSelected: false,
    zoom: 1,
  },
  getWebPreview: vi.fn(),
  getWebPage: vi.fn(),
  getWebReader: vi.fn(),
  openPreviewNode: vi.fn(),
  bridge: vi.fn(),
  bridgeLoad: vi.fn(),
  resolveArtifactUrl: vi.fn(
    (src: string, canvasId: string) =>
      `/api/canvas/${canvasId}/artifact/${src}`,
  ),
  missing: false,
  thumbnail: { url: null as string | null, unavailable: false },
  thumbnailInput: vi.fn(),
  // The node's processing status, when it has one.
  ingestion: null as string | null,
}));

vi.mock('lottie-react', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// The marks of staged comments are drawn from the chat store, which this
// test has no use for.
vi.mock('@/components/Panels/Canvas/annotate/AnnotationMarks', () => ({
  WebAnnotationMarks: () => null,
}));
vi.mock('@/hooks/useNodePresentation', () => ({
  useNodePresentation: () => mocks.presentation,
}));
vi.mock('@/api/web', () => ({
  getWebPreview: mocks.getWebPreview,
  getWebPage: mocks.getWebPage,
  getWebReader: mocks.getWebReader,
}));
vi.mock('@/api/artifact', () => ({
  resolveArtifactUrl: mocks.resolveArtifactUrl,
}));
vi.mock('./usePageThumbnail', () => ({
  usePageThumbnail: (input: { enabled: boolean }) => {
    mocks.thumbnailInput(input);
    return input.enabled ? mocks.thumbnail : { url: null, unavailable: false };
  },
}));
vi.mock('./useInteractiveViewBridge', () => ({
  useInteractiveViewBridge: (input: unknown) => {
    mocks.bridge(input);
    return { onLoad: mocks.bridgeLoad };
  },
}));
vi.mock('@/store/canvasStore', () => ({
  default: (
    selector: (state: {
      canvasId: string;
      ingestionByNodeId: Record<string, { status: string }>;
    }) => unknown,
  ) =>
    selector({
      canvasId: 'canvas-1',
      ingestionByNodeId: mocks.ingestion
        ? { 'web-1': { status: mocks.ingestion } }
        : {},
    }),
}));
vi.mock('@/store/previewWorkspace/actions', () => ({
  openPreviewNode: mocks.openPreviewNode,
}));
vi.mock('../NodeWrapper', () => ({
  NodeWrapper: ({
    children,
    actions,
    overflow,
  }: {
    children: ReactNode;
    actions: ReactNode;
    overflow: ReactNode;
  }) => (
    <MemoryRouter>
      <div>
        <div data-node-actions>
          {actions}
          {overflow}
        </div>
        {children}
      </div>
    </MemoryRouter>
  ),
}));
vi.mock('../previewCard/PreviewCard', () => ({
  ViewportPreviewCard: () => <div data-preview-card />,
  usePreviewCardSize: () => ({ width: 800, height: 500 }),
}));
vi.mock('../MissingFileBanner', () => ({
  getMissingFileKind: () => (mocks.missing ? 'source' : null),
  MissingFileBanner: () => <div data-missing-file />,
}));
vi.mock('../shared/nodeHydrationScheduler', () => ({
  useDeferredHydration: () => true,
}));
vi.mock('@/components/Common/Tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const browserWindow = (
  document as unknown as { [PropertySymbol.window]: HappyWindow }
)[PropertySymbol.window];

beforeEach(() => {
  // Keep real iframe attributes/events without Happy DOM loading remote pages.
  vi.spyOn(
    browserWindow.HTMLIFrameElement.prototype,
    PropertySymbol.connectedToDocument,
  ).mockImplementation(() => {});
  vi.clearAllMocks();
  mocks.presentation = {
    mode: 'overview',
    isVisible: true,
    isSoleSelected: false,
    zoom: 1,
  };
  mocks.missing = false;
  mocks.thumbnail = { url: null, unavailable: false };
  mocks.ingestion = null;
  mocks.getWebPreview.mockResolvedValue({
    label: 'Original website',
    summary: 'Existing summary',
  });
  mocks.getWebPage.mockResolvedValue({ kind: 'html', src: 'art_page.html' });
  mocks.getWebReader.mockResolvedValue({ html: '<p>Extracted text</p>' });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const result = container.querySelector<T>(selector);
  if (!result) throw new Error(`Missing element: ${selector}`);
  return result;
}

/** Present once the Server has extracted the page's text. */
const EXTRACTED: Partial<CanvasWebNodeData> = { content: 'Extracted text' };

async function render(data: Partial<CanvasWebNodeData> = {}) {
  await act(async () => {
    root.render(
      <WebNode
        {...({
          id: 'web-1',
          data: {
            src: 'https://example.com/original',
            ...EXTRACTED,
            ...data,
          },
          selected: mocks.presentation.isSoleSelected,
          width: 800,
          height: 500,
        } as NodeProps<WebNodeType>)}
      />,
    );
  });
}

describe('WebNode reading presentation', () => {
  it('keeps the existing overview and metadata pipeline without a live iframe', async () => {
    await render();
    expect(container.querySelector('[data-preview-card]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(mocks.getWebPreview).toHaveBeenCalledWith({
      canvasId: 'canvas-1',
      nodeId: 'web-1',
    });
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  it('shows a page stored in the Space as a still image of itself when it is not live', async () => {
    await render({ src: 'art_page.html' });
    // While the image is being drawn the surface is held: no title flashes,
    // and the skeleton waits so that a quick draw shows no loader either.
    const pending = element('[data-web-thumbnail-pending]');
    expect(pending.getAttribute('role')).toBe('status');
    expect(pending.getAttribute('aria-label')).toBe('status.loading');
    expect(pending.querySelector('.skeleton-lines')).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(pending.querySelector('.skeleton-lines')).not.toBeNull();
    expect(container.querySelector('[data-preview-card]')).toBeNull();
    expect(mocks.thumbnailInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        canvasId: 'canvas-1',
        nodeId: 'web-1',
        src: 'art_page.html',
        // The node's own size: a stored page has no layout border, so what
        // it is drawn at is what it is shown at.
        width: 800,
        height: 500,
      }),
    );

    mocks.thumbnail = { url: 'blob:thumbnail', unavailable: false };
    await render({ src: 'art_page.html' });
    const image = element<HTMLImageElement>('[data-web-thumbnail]');
    expect(image.getAttribute('src')).toBe('blob:thumbnail');
    expect(image.getAttribute('alt')).toBe('Original website');
    expect(container.querySelector('[data-web-thumbnail-pending]')).toBeNull();
    expect(container.querySelector('[data-preview-card]')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('falls back to the title only when a page can have no still image', async () => {
    mocks.thumbnail = { url: null, unavailable: true };
    await render({ src: 'snapshot.mhtml' });
    expect(container.querySelector('[data-preview-card]')).not.toBeNull();
    expect(container.querySelector('[data-web-thumbnail-pending]')).toBeNull();
    expect(container.querySelector('[data-web-thumbnail]')).toBeNull();
  });

  describe('going live', () => {
    let frames: Map<number, FrameRequestCallback>;
    let nextFrame: number;
    const flushFrame = () =>
      act(() => {
        const due = [...frames.values()];
        frames.clear();
        for (const callback of due) callback(0);
      });
    const load = () =>
      act(() => element('iframe').dispatchEvent(new Event('load')));
    const still = () => container.querySelector('[data-web-thumbnail]');

    beforeEach(() => {
      frames = new Map();
      nextFrame = 0;
      vi.stubGlobal(
        'requestAnimationFrame',
        (callback: FrameRequestCallback) => {
          frames.set(++nextFrame, callback);
          return nextFrame;
        },
      );
      vi.stubGlobal('cancelAnimationFrame', (frame: number) => {
        frames.delete(frame);
      });
      mocks.thumbnail = { url: 'blob:thumbnail', unavailable: false };
    });
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the still image over a page until it has loaded and painted', async () => {
      await render({ src: 'art_page.html' });
      const image = element('[data-web-thumbnail]');

      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      // The page loads underneath; the same image element stays on top.
      expect(still()).toBe(image);
      // It takes the pointer, so a click cannot reach a control of the page
      // that is loading unseen beneath it.
      expect(image.className).not.toContain('pointer-events-none');
      expect(element('[data-web-reading]')).not.toBeNull();

      load();
      expect(still()).not.toBeNull();
      flushFrame();
      expect(still()).not.toBeNull();
      flushFrame();
      expect(still()).toBeNull();
      expect(container.querySelector('iframe')).not.toBeNull();

      // Leaving and re-entering reading covers the next load too.
      mocks.presentation.mode = 'overview';
      await render({ src: 'art_page.html' });
      expect(container.querySelector('iframe')).toBeNull();
      expect(still()).not.toBeNull();
      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      expect(still()).not.toBeNull();
    });

    it('covers a page that replaces the one already shown', async () => {
      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      load();
      flushFrame();
      flushFrame();
      expect(still()).toBeNull();

      // Another file in the same node: a new reader, not yet loaded.
      const previous = element('iframe');
      await render({ src: 'art_other.html' });
      expect(element('iframe')).not.toBe(previous);
      expect(still()).not.toBeNull();
      load();
      flushFrame();
      flushFrame();
      expect(still()).toBeNull();
    });

    it('covers the page again while a retry loads', async () => {
      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      // The frame fails: the node shows why, uncovered.
      act(() => element('iframe').dispatchEvent(new Event('error')));
      flushFrame();
      flushFrame();
      expect(container.textContent).toContain('node.failedLoadPage');
      expect(still()).toBeNull();

      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'messages.retry',
      );
      if (!retry) throw new Error('Missing retry button');
      act(() => retry.click());
      // A new frame is loading: the still image is back over it.
      expect(container.querySelector('iframe')).not.toBeNull();
      expect(still()).not.toBeNull();
      load();
      flushFrame();
      flushFrame();
      expect(still()).toBeNull();
    });

    it('drops a frame still waiting when reading ends', async () => {
      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      load();
      flushFrame();
      // Reading ends between the two frames, then starts again.
      mocks.presentation.mode = 'overview';
      await render({ src: 'art_page.html' });
      expect(frames.size).toBe(0);
      mocks.presentation.mode = 'reading';
      await render({ src: 'art_page.html' });
      flushFrame();
      flushFrame();
      // The new page has not loaded: nothing from the old one uncovers it.
      expect(still()).not.toBeNull();
    });
  });

  it('never draws a still image for a remote site or an offscreen page', async () => {
    mocks.thumbnail = { url: 'blob:thumbnail', unavailable: false };
    await render();
    expect(mocks.thumbnailInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
    expect(container.querySelector('[data-web-thumbnail]')).toBeNull();
    expect(container.querySelector('[data-preview-card]')).not.toBeNull();

    mocks.presentation.isVisible = false;
    await render({ src: 'art_page.html' });
    expect(mocks.thumbnailInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('shows another site as its reader view and never loads the site', async () => {
    mocks.presentation.mode = 'reading';
    await render();
    const iframe = element('iframe');
    expect(iframe.hasAttribute('src')).toBe(false);
    expect(iframe.getAttribute('srcdoc')).toContain('<p>Extracted text</p>');
    expect(iframe.getAttribute('sandbox')).toBe('allow-popups allow-scripts');
    expect(mocks.getWebReader).toHaveBeenCalledExactlyOnceWith({
      canvasId: 'canvas-1',
      nodeId: 'web-1',
    });
    expect(mocks.getWebPage).not.toHaveBeenCalled();
    expect(container.querySelector('[data-preview-card]')).toBeNull();
  });

  it('keeps the overview card for another site that has no reader view', async () => {
    mocks.presentation.mode = 'reading';
    mocks.getWebReader.mockRejectedValue(
      new Error('Source has no content yet'),
    );
    await render();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-preview-card]')).not.toBeNull();

    // Before the Server has extracted anything there is nothing to ask for.
    mocks.getWebReader.mockClear();
    await render({ src: 'https://example.com/other', content: '' });
    expect(mocks.getWebReader).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-preview-card]')).not.toBeNull();
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  it('lays a page out at the node size and leaves scaling to the Canvas', async () => {
    mocks.presentation.mode = 'reading';
    // A page stored in the Space is live, and so is a remote site's reader
    // view: both sit in the one reading surface, which carries no size or
    // transform that follows the zoom.
    for (const [src, shown] of [
      ['art_page.html', 'iframe'],
      ['https://example.com/original', '[data-web-reader]'],
    ] as const) {
      await render({ src });
      const reading = element('[data-web-reading]');
      expect(reading.style.width).toBe('');
      expect(reading.style.height).toBe('');
      expect(reading.style.transform).toBe('');
      expect(reading.className).toContain('h-full');
      expect(reading.className).toContain('w-full');
      expect(reading.contains(element(shown))).toBe(true);
      expect(
        reading.querySelector('button, [title="https://example.com/original"]'),
      ).toBeNull();
      expect(reading.children).toHaveLength(1);
    }
  });

  it('shows detectable iframe errors and permits retry without selection', async () => {
    mocks.presentation.mode = 'reading';
    await render({ src: 'art_page.html' });
    const iframe = element('iframe');
    act(() => iframe.dispatchEvent(new Event('error')));
    expect(container.textContent).toContain('node.failedLoadPage');
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-web-interaction-shield]')).toBeNull();
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'messages.retry',
    );
    if (!retry) throw new Error('Missing retry button');
    await act(async () => retry.click());
    expect(element('iframe')).not.toBe(iframe);
    expect(element('iframe').getAttribute('src')).toBe(
      '/api/canvas/canvas-1/artifact/art_page.html',
    );
    expect(container.textContent).not.toContain('node.failedLoadPage');
    expect(
      container.querySelector('[data-web-interaction-shield]'),
    ).not.toBeNull();
  });

  it('lets a gesture that began outside the page pass over it', async () => {
    mocks.presentation.mode = 'reading';
    mocks.presentation.isSoleSelected = true;
    await render({ src: 'art_page.html' });
    const iframe = element('iframe');
    expect(iframe.className).not.toContain('pointer-events-none');
    // A press in the application's own document, as on a resize handle.
    act(() => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(iframe.className).toContain('pointer-events-none');
    expect(iframe.className).not.toContain('nodrag');
    // The page itself is untouched: same frame, still not inert.
    expect(element('iframe')).toBe(iframe);
    expect(iframe.hasAttribute('inert')).toBe(false);
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(iframe.className).not.toContain('pointer-events-none');
  });

  it('shields unselected and multi-selected pages and enables only sole selection', async () => {
    mocks.presentation.mode = 'reading';
    await render();
    let page = element('[data-web-reader]');
    expect(page.hasAttribute('inert')).toBe(true);
    expect(page.className).toContain('pointer-events-none');
    const shield = element('[data-web-interaction-shield]');
    const wheel = vi.fn();
    container.addEventListener('wheel', wheel);
    shield.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    expect(wheel).toHaveBeenCalledOnce();

    mocks.presentation.isSoleSelected = true;
    await render();
    expect(element('[data-web-reader]')).toBe(page);
    expect(page.hasAttribute('inert')).toBe(false);
    expect(page.className).toContain('nowheel');
    expect(container.querySelector('[data-web-interaction-shield]')).toBeNull();

    mocks.presentation.isSoleSelected = false;
    await render();
    page = element('[data-web-reader]');
    expect(page.hasAttribute('inert')).toBe(true);
    expect(
      container.querySelector('[data-web-interaction-shield]'),
    ).not.toBeNull();
  });

  it('unmounts reading views offscreen, in overview, and in minimal presentation', async () => {
    mocks.presentation.mode = 'reading';
    await render();
    expect(container.querySelector('iframe')).not.toBeNull();
    mocks.presentation.isVisible = false;
    await render();
    expect(container.querySelector('iframe')).toBeNull();
    mocks.presentation.isVisible = true;
    await render();
    expect(container.querySelector('iframe')).not.toBeNull();
    for (const mode of ['overview', 'minimal'] as const) {
      mocks.presentation.mode = mode;
      await render();
      expect(container.querySelector('iframe')).toBeNull();
    }
  });

  it('keeps the original-site action in the existing toolbar, outside the reader', async () => {
    mocks.presentation.mode = 'reading';
    await render();
    const link = element<HTMLAnchorElement>(
      '[data-node-actions] a[href="https://example.com/original"]',
    );
    expect(link.closest('[inert]')).toBeNull();
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(element('[data-node-actions]').textContent).not.toContain(
      'node.download',
    );
    expect(element('[data-web-reading]').contains(link)).toBe(false);
  });

  it('never loads a remote URL, even one that names the app origin', async () => {
    mocks.presentation.mode = 'reading';
    await render({ src: `${window.location.origin}/app` });
    expect(element('iframe').hasAttribute('src')).toBe(false);
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  it('resolves local HTML using the existing artifact API', async () => {
    mocks.presentation.mode = 'reading';
    await render({ src: 'art_page.html' });
    expect(mocks.getWebPage).toHaveBeenCalledExactlyOnceWith({
      canvasId: 'canvas-1',
      nodeId: 'web-1',
    });
    expect(mocks.resolveArtifactUrl).toHaveBeenCalledWith(
      'art_page.html',
      'canvas-1',
    );
    expect(element('iframe').getAttribute('src')).toBe(
      '/api/canvas/canvas-1/artifact/art_page.html',
    );
    expect(element('iframe').getAttribute('sandbox')).toBe(
      'allow-scripts allow-forms',
    );
    act(() =>
      element<HTMLButtonElement>(
        '[data-node-actions] button[aria-label="node.openLargeView"]',
      ).click(),
    );
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('web-1');
  });

  it('does not run snapshot scripts and never substitutes snapshots for remote sources', async () => {
    mocks.presentation.mode = 'reading';
    mocks.getWebPage.mockResolvedValue({
      kind: 'html',
      src: 'art_page.mhtml',
      snapshot: true,
    });
    await render({ src: 'art_page.mhtml' });
    expect(element('iframe').getAttribute('sandbox')).toBe('');
    await render();
    expect(element('iframe').hasAttribute('src')).toBe(false);
    expect(mocks.getWebPage).toHaveBeenCalledTimes(1);
  });

  it('renders interactive views through the existing renderer and shared bridge', async () => {
    mocks.presentation.mode = 'reading';
    mocks.getWebPage.mockResolvedValue({
      kind: 'html',
      src: '/api/interactive-views/canvas-1/web-1/renderer',
    });
    await render({
      src: 'art_interactive.html',
      interactiveView: {} as CanvasWebNodeData['interactiveView'],
    });
    expect(container.querySelector('[data-preview-card]')).toBeNull();
    expect(element('[data-node-actions]').textContent).toContain(
      'node.download',
    );
    expect(mocks.resolveArtifactUrl).toHaveBeenCalledWith(
      '/api/interactive-views/canvas-1/web-1/renderer',
      'canvas-1',
    );
    expect(element('iframe').getAttribute('sandbox')).toBe(
      'allow-scripts allow-forms',
    );
    expect(element('iframe').hasAttribute('inert')).toBe(true);
    expect(mocks.bridge).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        canvasId: 'canvas-1',
        nodeId: 'web-1',
      }),
    );
    act(() => element('iframe').dispatchEvent(new Event('load')));
    expect(mocks.bridgeLoad).toHaveBeenCalledOnce();
    const iframe = element('iframe');
    mocks.presentation.isSoleSelected = true;
    await render({
      src: 'art_interactive.html',
      interactiveView: {} as CanvasWebNodeData['interactiveView'],
    });
    expect(element('iframe')).toBe(iframe);
    expect(iframe.hasAttribute('inert')).toBe(false);
    mocks.presentation.isVisible = false;
    await render({
      src: 'art_interactive.html',
      interactiveView: {} as CanvasWebNodeData['interactiveView'],
    });
    expect(container.querySelector('iframe')).toBeNull();
  });

  it.each([
    [
      'https://example.com/original',
      { kind: 'url', src: 'https://example.com/original' },
    ],
    ['snapshot.mhtml', { kind: 'html', src: 'snapshot.mhtml', snapshot: true }],
    ['art_page.html', { kind: 'url', src: 'https://example.com/redirect' }],
  ])('does not attach a capability bridge to %s', async (src, page) => {
    mocks.presentation.mode = 'reading';
    mocks.getWebPage.mockResolvedValue(page);
    await render({
      src,
      interactiveView: {} as CanvasWebNodeData['interactiveView'],
    });
    expect(mocks.bridge).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('preserves missing-file UI without mounting or resolving a page', async () => {
    mocks.presentation.mode = 'reading';
    mocks.missing = true;
    await render({ src: 'art_missing.html' });
    expect(container.querySelector('[data-missing-file]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  it('preserves the invalid URL message for empty sources in reading mode', async () => {
    mocks.presentation.mode = 'reading';
    await render({ src: '' });
    expect(container.textContent).toContain('node.invalidUrl');
    expect(container.querySelector('iframe')).toBeNull();
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  describe('a page the Server cannot give yet', () => {
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.presentation.mode = 'reading';
    });
    afterEach(() => vi.useRealTimers());

    it('is asked for again before the node says it could not load', async () => {
      // A node just created is not stored yet: the first lookup finds nothing.
      mocks.getWebPage.mockRejectedValueOnce(new Error('Source not ingested'));
      await render({ src: 'art_page.html' });
      expect(container.textContent).not.toContain('node.failedLoadPage');
      expect(container.querySelector('iframe')).toBeNull();
      await advance(2_000);
      expect(mocks.getWebPage).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('node.failedLoadPage');
      expect(element('iframe').getAttribute('src')).toBe(
        '/api/canvas/canvas-1/artifact/art_page.html',
      );
    });

    it('is asked for at once when the node finishes processing', async () => {
      mocks.getWebPage.mockRejectedValueOnce(new Error('Source not ingested'));
      mocks.ingestion = 'pending';
      await render({ src: 'art_page.html' });
      expect(container.querySelector('iframe')).toBeNull();
      mocks.ingestion = 'completed';
      await render({ src: 'art_page.html' });
      expect(mocks.getWebPage).toHaveBeenCalledTimes(2);
      expect(container.querySelector('iframe')).not.toBeNull();
    });

    it('is left alone once it shows, however processing goes on', async () => {
      mocks.ingestion = 'pending';
      await render({ src: 'art_page.html' });
      const frame = element('iframe');
      // Processing finishes in the background: the same frame stays, with
      // whatever the reader had scrolled to or the page had done.
      mocks.ingestion = 'completed';
      await render({ src: 'art_page.html' });
      await advance(60_000);
      expect(element('iframe')).toBe(frame);
      expect(mocks.getWebPage).toHaveBeenCalledTimes(1);
    });

    it('keeps an expanded-view escape when it never arrives', async () => {
      mocks.getWebPage.mockRejectedValue(new Error('Missing artifact'));
      await render({ src: 'art_missing.html' });
      for (const wait of [2_000, 8_000, 30_000]) {
        expect(container.textContent).not.toContain('node.failedLoadPage');
        await advance(wait);
      }
      expect(mocks.getWebPage).toHaveBeenCalledTimes(4);
      expect(container.textContent).toContain('node.failedLoadPage');
      expect(container.querySelector('iframe')).toBeNull();
      expect(
        container.querySelector(
          '[data-node-actions] button[aria-label="node.openLargeView"]',
        ),
      ).not.toBeNull();
      // Retry starts the waits afresh.
      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'messages.retry',
      );
      if (!retry) throw new Error('Missing retry button');
      mocks.getWebPage.mockResolvedValue({
        kind: 'html',
        src: 'art_page.html',
      });
      await act(async () => retry.click());
      expect(container.querySelector('iframe')).not.toBeNull();
    });
  });
});
