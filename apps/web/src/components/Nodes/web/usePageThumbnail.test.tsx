// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePageThumbnail, type PageThumbnail } from './usePageThumbnail';

import type { ThumbnailRequest } from './pageThumbnail';

const mocks = vi.hoisted(() => ({
  getWebPage: vi.fn(),
  drawn: new Map<string, string>(),
  unreadable: false,
  requests: [] as unknown[],
  // What a framed page is told here; `null` while it is not yet known.
  frameDark: false as boolean | null,
}));

vi.mock('@xyflow/react', () => ({
  useStore: (selector: (state: unknown) => unknown) =>
    selector({ transform: [0, 0, 1], nodeLookup: new Map() }),
}));
vi.mock('@/api/web', () => ({ getWebPage: mocks.getWebPage }));
vi.mock('./frameColorScheme', () => ({
  useFramePrefersDark: () => mocks.frameDark,
}));
vi.mock('@/api/artifact', () => ({
  resolveArtifactUrl: (src: string, canvasId: string) =>
    `/api/canvas/${canvasId}/artifact/${src}`,
}));
vi.mock('./pageThumbnail', () => ({
  thumbnailWidthFor: () => 512,
  peekThumbnail: (request: ThumbnailRequest) =>
    mocks.drawn.get(`${request.pageUrl}|${request.sourceId}`) ?? null,
  isThumbnailUnavailable: () => mocks.unreadable,
  retainThumbnail: () => () => {},
  requestThumbnail: (request: ThumbnailRequest) => {
    mocks.requests.push(request);
    if (mocks.unreadable) return Promise.resolve(null);
    const key = `${request.pageUrl}|${request.sourceId}`;
    mocks.drawn.set(key, `blob:${request.sourceId}`);
    return Promise.resolve(mocks.drawn.get(key));
  },
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('usePageThumbnail', () => {
  let root: Root;
  let result: PageThumbnail;
  let node = 0;
  let nodeId = '';
  function Probe(props: { src: string; retryKey?: string; enabled?: boolean }) {
    result = usePageThumbnail({
      enabled: props.enabled ?? true,
      canvasId: 'canvas-1',
      nodeId,
      src: props.src,
      width: 958,
      height: 718,
      retryKey: props.retryKey,
    });
    return null;
  }
  const render = (props: Parameters<typeof Probe>[0]) =>
    act(async () => {
      root.render(<Probe {...props} />);
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.drawn.clear();
    mocks.requests.length = 0;
    mocks.unreadable = false;
    mocks.frameDark = false;
    // Lookups are remembered per node, so each test has its own.
    nodeId = `web-${++node}`;
    mocks.getWebPage.mockResolvedValue({ kind: 'html', src: 'board.html' });
    root = createRoot(document.createElement('div'));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('draws the page at its content size and returns the image', async () => {
    await render({ src: 'board.html' });
    expect(result).toEqual({ url: 'blob:board.html', unavailable: false });
    expect(mocks.requests).toEqual([
      {
        pageUrl: '/api/canvas/canvas-1/artifact/board.html',
        sourceId: 'board.html',
        width: 958,
        height: 718,
        bitmapWidth: 512,
        dark: false,
      },
    ]);
  });

  it('does nothing while disabled', async () => {
    await render({ src: 'board.html', enabled: false });
    expect(result).toEqual({ url: null, unavailable: false });
    expect(mocks.getWebPage).not.toHaveBeenCalled();
  });

  it('shows the title for an archived page, which cannot be drawn', async () => {
    mocks.getWebPage.mockResolvedValue({
      kind: 'html',
      src: 'saved.mhtml',
      snapshot: true,
    });
    await render({ src: 'saved.mhtml' });
    expect(result).toEqual({ url: null, unavailable: true });
    expect(mocks.requests).toEqual([]);
  });

  it('looks a page up again after a failure instead of giving up', async () => {
    // A node just created is still being processed: its page is not found.
    mocks.getWebPage.mockRejectedValueOnce(new Error('Source not ingested'));
    await render({ src: 'board.html' });
    expect(result).toEqual({ url: null, unavailable: true });
    expect(mocks.getWebPage).toHaveBeenCalledTimes(1);

    await advance(1_900);
    expect(mocks.getWebPage).toHaveBeenCalledTimes(1);
    await advance(200);
    expect(mocks.getWebPage).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ url: 'blob:board.html', unavailable: false });
  });

  it('looks again at once when the page finishes processing', async () => {
    mocks.getWebPage.mockRejectedValueOnce(new Error('Source not ingested'));
    await render({ src: 'board.html', retryKey: 'pending' });
    expect(result.unavailable).toBe(true);
    await render({ src: 'board.html', retryKey: 'done' });
    expect(mocks.getWebPage).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ url: 'blob:board.html', unavailable: false });
  });

  it('draws again after a read that failed, a few times over', async () => {
    mocks.unreadable = true;
    await render({ src: 'board.html' });
    expect(result).toEqual({ url: null, unavailable: true });
    expect(mocks.requests).toHaveLength(1);
    await advance(2_100);
    expect(mocks.requests).toHaveLength(2);
    mocks.unreadable = false;
    await advance(8_100);
    expect(result).toEqual({ url: 'blob:board.html', unavailable: false });
    // The waits are cleared, which asks once more and finds the image drawn.
    const settled = mocks.requests.length;
    expect(settled).toBeLessThanOrEqual(4);
    // Nothing more is asked once the image exists.
    await advance(60_000);
    expect(mocks.requests).toHaveLength(settled);
  });

  it('gives up asking after the last wait', async () => {
    mocks.unreadable = true;
    await render({ src: 'board.html' });
    for (const wait of [2_100, 8_100, 30_100, 120_000]) await advance(wait);
    expect(mocks.requests).toHaveLength(4);
    expect(result).toEqual({ url: null, unavailable: true });
  });

  it('never shows one file behind a renderer URL as another', async () => {
    // An Interactive View keeps its renderer URL when its file is replaced.
    mocks.getWebPage.mockResolvedValue({
      kind: 'html',
      src: 'interactive-views/renderer',
    });
    await render({ src: 'view-v1.html' });
    expect(result.url).toBe('blob:view-v1.html');
    await render({ src: 'view-v2.html' });
    expect(result.url).toBe('blob:view-v2.html');
    expect(mocks.requests.map((r) => (r as ThumbnailRequest).sourceId)).toEqual(
      ['view-v1.html', 'view-v2.html'],
    );
  });

  it('waits the usual time for a resize once a failed read has recovered', async () => {
    mocks.unreadable = true;
    await render({ src: 'board.html' });
    await advance(2_100);
    mocks.unreadable = false;
    await advance(8_100);
    expect(result.url).toBe('blob:board.html');
    const before = mocks.requests.length;
    // A later bitmap is drawn at once, not after the next retry wait.
    mocks.drawn.clear();
    await render({ src: 'board-v2.html' });
    await advance(0);
    expect(mocks.requests.length).toBe(before + 1);
    expect(result.url).toBe('blob:board-v2.html');
  });

  it('draws in the scheme a framed page is given, once that is known', async () => {
    // Not known yet: nothing is looked up or drawn, so no image in the wrong
    // scheme ever shows.
    mocks.frameDark = null;
    await render({ src: 'board.html' });
    expect(result).toEqual({ url: null, unavailable: false });
    expect(mocks.getWebPage).not.toHaveBeenCalled();
    expect(mocks.requests).toEqual([]);

    mocks.frameDark = true;
    await render({ src: 'board.html' });
    expect(mocks.requests).toEqual([expect.objectContaining({ dark: true })]);
    expect(result.url).toBe('blob:board.html');
  });
});
