// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isThumbnailUnavailable,
  pageToSvg,
  peekThumbnail,
  requestThumbnail,
  resetThumbnailCache,
  retainThumbnail,
  THUMBNAIL_CACHE_BYTES,
  thumbnailWidthFor,
  type ThumbnailRequest,
} from './pageThumbnail';

const request: ThumbnailRequest = {
  pageUrl: '/api/canvas/canvas-1/artifact/board.html',
  sourceId: 'board.html',
  width: 960,
  height: 720,
  bitmapWidth: 256,
  dark: false,
};

const PAGE = '<!doctype html><body><h1>Board</h1></body>';

/** A browser that reads, draws and exports pages, as far as these tests go. */
function stubBrowser({
  pageHtml = PAGE,
  blobBytes = 1024,
  exportRefused = false,
  noBlobFor = (): boolean => false,
}: {
  pageHtml?: string;
  blobBytes?: number;
  exportRefused?: boolean;
  noBlobFor?: (canvas: HTMLCanvasElement) => boolean;
} = {}) {
  const bitmaps: { width: number; height: number }[] = [];
  const fetchPage = vi.fn(() =>
    Promise.resolve({ ok: true, text: () => Promise.resolve(pageHtml) }),
  );
  vi.stubGlobal('fetch', fetchPage);
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: () => {},
    drawImage: () => {},
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    this: HTMLCanvasElement,
    callback,
  ) {
    if (exportRefused) throw new DOMException('tainted', 'SecurityError');
    bitmaps.push({ width: this.width, height: this.height });
    callback(noBlobFor(this) ? null : new Blob([new Uint8Array(blobBytes)]));
  });
  let made = 0;
  const revoked: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:thumbnail-${++made}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revoked.push(url);
  });
  return { fetchPage, revoked, bitmaps };
}

beforeEach(() => resetThumbnailCache());
afterEach(() => {
  resetThumbnailCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('thumbnailWidthFor', () => {
  it('uses the smallest bitmap that covers the node on screen', () => {
    expect(thumbnailWidthFor(90)).toBe(256);
    expect(thumbnailWidthFor(256)).toBe(256);
    expect(thumbnailWidthFor(257)).toBe(512);
    expect(thumbnailWidthFor(700)).toBe(1024);
    expect(thumbnailWidthFor(4000)).toBe(1024);
  });
});

describe('pageToSvg', () => {
  it('wraps the page at its layout size without scripts or their fallbacks', () => {
    const svg = pageToSvg(
      `<!doctype html><html><head><style>.grid{display:grid}</style></head>
       <body><h1>Board</h1><noscript>Enable JavaScript</noscript>
       <script>document.title = 'ran'</script><br><p>35,526 &amp; more</p></body></html>`,
      960,
      720,
    );
    expect(svg).toContain('width="960" height="720"');
    expect(svg).toContain('<foreignObject width="100%" height="100%">');
    expect(svg).toContain('.grid{display:grid}');
    expect(svg).toContain('<h1>Board</h1>');
    expect(svg).toContain('35,526 &amp; more');
    expect(svg).not.toContain('script');
    expect(svg).not.toContain('Enable JavaScript');
    // Well-formed XML: void elements are closed and the page is namespaced.
    expect(svg).toMatch(/<br\s*\/>/);
    expect(svg).toContain('xmlns="http://www.w3.org/1999/xhtml"');
  });

  it('settles the colour scheme instead of leaving it to the image', () => {
    const page = `<!doctype html><html><head>
      <meta name="color-scheme" content="light dark">
      <style>:root{color-scheme:light dark;--page:#f9f9f7}
      @media (prefers-color-scheme:dark){:root{--page:#0d0d0d}}
      @media screen and (prefers-color-scheme: light){.light-only{display:block}}
      .fixed{color-scheme:dark}</style>
      <link rel="stylesheet" media="(prefers-color-scheme: dark)" href="x.css">
      </head><body style="color-scheme: light dark"><p>Board</p></body></html>`;
    const light = pageToSvg(page, 960, 720, false) ?? '';
    // A browser may answer the query differently inside an image than in the
    // frame showing the live page, so no query is left for it to answer.
    expect(light).not.toContain('prefers-color-scheme');
    expect(light).toContain('@media (max-width:0px){:root{--page:#0d0d0d}}');
    expect(light).toContain('@media screen and (min-width:0px){');
    expect(light).toContain(':root{color-scheme:light;');
    expect(light).toContain('content="light"');
    expect(light).toContain('media="(max-width:0px)"');
    expect(light).toContain('style="color-scheme: light"');
    // A scheme the page fixed for itself is its own choice.
    expect(light).toContain('.fixed{color-scheme:dark}');

    const dark = pageToSvg(page, 960, 720, true) ?? '';
    expect(dark).toContain('@media (min-width:0px){:root{--page:#0d0d0d}}');
    expect(dark).toContain('@media screen and (max-width:0px){');
    expect(dark).toContain(':root{color-scheme:dark;');
    expect(dark).toContain('content="dark"');
  });

  it('narrows a colour scheme without touching what surrounds the value', () => {
    const page = `<!doctype html><html><head>
      <meta name="color-scheme" content="only light">
      <style>.a{color-scheme:light dark!important}.a{color-scheme:light}
      .b{color-scheme: light dark !important;color:red}
      @supports (color-scheme: light dark) { body { background: red; } }
      .c{color-scheme:dark light}</style></head><body><p>Board</p></body></html>`;
    const dark = pageToSvg(page, 960, 720, true) ?? '';
    // Priority is the declaration's, not the value's: it stays.
    expect(dark).toContain(
      '.a{color-scheme:dark!important}.a{color-scheme:light}',
    );
    expect(dark).toContain('.b{color-scheme: dark !important;color:red}');
    // A feature test keeps its parentheses and the rule its body.
    expect(dark).toContain(
      '@supports (color-scheme: dark) { body { background: red; } }',
    );
    expect(dark).toContain('.c{color-scheme:dark}');
    // The page named one scheme for itself: that is its choice.
    expect(dark).toContain('content="only light"');

    const light = pageToSvg(page, 960, 720, false) ?? '';
    expect(light).toContain('.a{color-scheme:light!important}');
    expect(light).toContain('content="only light"');
  });

  it('narrows only a plain list of scheme keywords', () => {
    const page = `<!doctype html><html><head><style>
      .a{color-scheme:var(--scheme, light dark)}
      .b::before{content:"color-scheme: light dark"}
      .c{color-scheme:only light}
      .d{color-scheme: Light Dark}</style></head><body><p>Board</p></body></html>`;
    const dark = pageToSvg(page, 960, 720, true) ?? '';
    // A value built from a function, and text inside a string, are not
    // lists of keywords: rewriting them would break the declaration.
    expect(dark).toContain('.a{color-scheme:var(--scheme, light dark)}');
    expect(dark).toContain('.b::before{content:"color-scheme: light dark"}');
    expect(dark).toContain('.c{color-scheme:only light}');
    expect(dark).toContain('.d{color-scheme: dark}');
  });

  it('lets the page background fill the image as it fills a frame', () => {
    const svg = pageToSvg(
      '<!doctype html><body style="background:#fff7e6"><p>42</p></body>',
      420,
      300,
    );
    const backdrop =
      /<div style="position:fixed;inset:0;z-index:-\d+;background:inherit;pointer-events:none"><\/div>/g;
    expect(svg?.match(backdrop)).toHaveLength(2);
    // One inherits the root's background, the other the body's, each as the
    // first thing painted in its parent.
    expect(svg).toMatch(/<html[^>]*><div style="position:fixed/);
    expect(svg).toMatch(/<body[^>]*><div style="position:fixed/);
  });

  it('draws a scrolled document from its top in a frame moved by the scroll', () => {
    const page = '<!doctype html><html><body><p>42</p></body></html>';
    const svg = pageToSvg(page, 420, 300, false, { x: 12, y: 150 }) ?? '';
    // The frame keeps the viewport's size, so what is positioned against
    // the initial viewport still is, and shows what lies past its edges.
    expect(svg).toContain(
      '<foreignObject x="-12" y="-150" width="420" height="300" overflow="visible">',
    );
    // The backdrops are fixed to the viewport, so they are moved back.
    expect(
      svg.match(
        /position:fixed;inset:0;z-index:-\d+;background:inherit;pointer-events:none;translate:12px 150px/g,
      ),
    ).toHaveLength(2);
    // A page at its top is drawn as before.
    const still = pageToSvg(page, 420, 300, false, { x: 0, y: 0 }) ?? '';
    expect(still).toContain('<foreignObject width="100%" height="100%">');
    expect(still).not.toContain('translate');
  });
});

describe('requestThumbnail', () => {
  it('reads a page once for all the bitmaps drawn from it', async () => {
    const { fetchPage } = stubBrowser();
    const [small, large, again] = await Promise.all([
      requestThumbnail(request),
      requestThumbnail({ ...request, bitmapWidth: 512 }),
      requestThumbnail(request),
    ]);
    expect(small).toBe(again);
    expect(large).not.toBe(small);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    // Read as `apiFetch` reads: asking for credentials would make the
    // browser refuse a Server on another origin, which does not allow them.
    const [, init] = fetchPage.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(init.credentials).toBeUndefined();
    expect(peekThumbnail(request)).toBe(small);
    // Another width or layout of the page stands in until its own is drawn.
    expect(peekThumbnail({ ...request, bitmapWidth: 1024 })).toBe(large);
    expect(peekThumbnail({ ...request, width: 600 })).not.toBeNull();
  });

  it('keeps what one renderer URL showed for another file apart', async () => {
    const { fetchPage } = stubBrowser();
    const first = await requestThumbnail(request);
    const replaced = { ...request, sourceId: 'board-v2.html' };
    // Nothing drawn for the old file stands in for the new one.
    expect(peekThumbnail(replaced)).toBeNull();
    const second = await requestThumbnail(replaced);
    expect(second).not.toBe(first);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('asks again for a page that could not be read', async () => {
    const fetchPage = vi.fn(() => Promise.resolve({ ok: false }));
    vi.stubGlobal('fetch', fetchPage);
    expect(isThumbnailUnavailable(request)).toBe(false);
    await expect(requestThumbnail(request)).resolves.toBeNull();
    expect(peekThumbnail(request)).toBeNull();
    // Known to be missing for now, so the node can show its title.
    expect(isThumbnailUnavailable(request)).toBe(true);
    expect(isThumbnailUnavailable({ ...request, width: 400 })).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );
    await expect(requestThumbnail(request)).resolves.toBeNull();

    // The page is readable again: the failure is not remembered.
    const { fetchPage: recovered } = stubBrowser();
    const url = await requestThumbnail(request);
    expect(url).not.toBeNull();
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(isThumbnailUnavailable(request)).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('stops trying once the browser refuses to export a drawn page', async () => {
    const { fetchPage } = stubBrowser({ exportRefused: true });
    await expect(requestThumbnail(request)).resolves.toBeNull();
    expect(isThumbnailUnavailable(request)).toBe(true);
    // No page has a still image in this browser, read or not.
    const other = { ...request, pageUrl: '/other.html', sourceId: 'other' };
    expect(isThumbnailUnavailable(other)).toBe(true);
    await expect(requestThumbnail(other)).resolves.toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('hands over a new bitmap even when shown ones fill the cache', async () => {
    const third = Math.ceil(THUMBNAIL_CACHE_BYTES / 3) + 1;
    const { revoked } = stubBrowser({ blobBytes: third });
    const page = (index: number): ThumbnailRequest => ({
      ...request,
      pageUrl: `/page-${index}.html`,
      sourceId: `page-${index}`,
    });
    // Three bitmaps on screen already exceed the budget.
    const releases = [];
    for (const index of [0, 1, 2]) {
      const url = await requestThumbnail(page(index));
      if (!url) throw new Error('Missing bitmap');
      releases.push(retainThumbnail(url));
    }
    const fresh = await requestThumbnail(page(3));
    expect(fresh).not.toBeNull();
    expect(peekThumbnail(page(3))).toBe(fresh);
    expect(revoked).toEqual([]);

    // An element swapping bitmaps releases the old one before it takes the
    // new: the new one is still there when it does.
    releases[0]();
    const releaseFresh = retainThumbnail(fresh ?? '');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(peekThumbnail(page(3))).toBe(fresh);
    // Once nothing shows them, the least recently used go first.
    for (const release of releases.slice(1)) release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(peekThumbnail(page(0))).toBeNull();
    expect(peekThumbnail(page(3))).toBe(fresh);
    expect(revoked).not.toContain(fresh);
    releaseFresh();
  });

  it('does not hold other pages up behind one that is slow to arrive', async () => {
    stubBrowser();
    let release: (() => void) | undefined;
    const slow = new Promise<{ ok: boolean }>((resolve) => {
      release = () => resolve({ ok: false });
    });
    const page = { ok: true, text: () => Promise.resolve(PAGE) };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.includes('slow') ? slow : Promise.resolve(page),
      ),
    );
    const stalled = requestThumbnail({
      ...request,
      pageUrl: '/slow.html',
      sourceId: 'slow',
    });
    // Asked for afterwards, drawn while the first is still being read.
    await expect(requestThumbnail(request)).resolves.not.toBeNull();
    release?.();
    await expect(stalled).resolves.toBeNull();
  });

  it('gives up on a page that never arrives', async () => {
    vi.useFakeTimers();
    try {
      stubBrowser();
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              );
            }),
        ),
      );
      const never = requestThumbnail(request);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(never).resolves.toBeNull();
      expect(isThumbnailUnavailable(request)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a very tall node a narrower bitmap, not a huge one', async () => {
    const { bitmaps } = stubBrowser();
    await requestThumbnail({
      ...request,
      width: 400,
      height: 8000,
      bitmapWidth: 1024,
    });
    const [bitmap] = bitmaps;
    expect(bitmap.width * bitmap.height).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(bitmap.width).toBeLessThan(1024);
    // The shape is kept, so the image is not stretched.
    expect(bitmap.height / bitmap.width).toBeCloseTo(20, 0);
    // An ordinary node is drawn at the width it asked for.
    await requestThumbnail({ ...request, bitmapWidth: 1024 });
    expect(bitmaps[1]).toEqual({ width: 1024, height: 768 });
  });

  it('keeps one bitmap that would not export to itself', async () => {
    // The browser returns no blob for the largest bitmap only.
    stubBrowser({ noBlobFor: (canvas) => canvas.width === 1024 });
    await expect(
      requestThumbnail({ ...request, bitmapWidth: 1024 }),
    ).resolves.toBeNull();
    // Other bitmaps, of this page and of others, are still drawn.
    await expect(requestThumbnail(request)).resolves.not.toBeNull();
    const other = { ...request, pageUrl: '/other.html', sourceId: 'other' };
    expect(isThumbnailUnavailable(other)).toBe(false);
    await expect(requestThumbnail(other)).resolves.not.toBeNull();
  });

  it('keeps page sources by size, so large pages are not all held at once', async () => {
    // Each source is over a third of what is kept.
    const large = `<!doctype html><body>${'x'.repeat(3 * 1024 * 1024)}</body>`;
    const { fetchPage } = stubBrowser({ pageHtml: large });
    const page = (index: number): ThumbnailRequest => ({
      ...request,
      pageUrl: `/large-${index}.html`,
      sourceId: `large-${index}`,
    });
    // The page is too large to draw at all.
    await expect(requestThumbnail(page(0))).resolves.toBeNull();

    const medium = `<!doctype html><body>${'x'.repeat(1024 * 1024)}</body>`;
    const { fetchPage: fetchMedium } = stubBrowser({ pageHtml: medium });
    for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      await requestThumbnail(page(index));
    expect(fetchMedium).toHaveBeenCalledTimes(10);
    // The latest page's source is still held: another width reads nothing.
    await requestThumbnail({ ...page(10), bitmapWidth: 512 });
    expect(fetchMedium).toHaveBeenCalledTimes(10);
    // The earliest has been let go, and is read again when wanted.
    await requestThumbnail({ ...page(1), bitmapWidth: 512 });
    expect(fetchMedium).toHaveBeenCalledTimes(11);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});
