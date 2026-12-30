// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Still images of pages stored in the Space, shown wherever a Web node is
 * not live.
 *
 * The page's HTML is rendered as an SVG image, so the browser runs none of
 * its scripts and fetches none of its resources, and is then drawn to a
 * bitmap once so the Canvas scales a plain image. Bitmaps are kept in memory
 * only: they depend on the node's size and the colour scheme, and cost a few
 * tens of milliseconds to make again.
 */

/** Bitmap widths in device pixels; a node uses the smallest that covers it. */
export const THUMBNAIL_WIDTHS = [256, 512, 1024] as const;
export type ThumbnailWidth = (typeof THUMBNAIL_WIDTHS)[number];

/** Encoded bytes kept before the least recently used bitmaps are dropped. */
export const THUMBNAIL_CACHE_BYTES = 16 * 1024 * 1024;

const MAX_HTML_BYTES = 2 * 1024 * 1024;

/**
 * Characters of page sources kept between bitmaps of the same page. A source
 * is the whole page again, encoded, so they are bounded by size, not count.
 */
const SOURCE_CACHE_CHARS = 8 * 1024 * 1024;

/** Pixels one bitmap may hold, whatever the node's shape. */
const MAX_BITMAP_PIXELS = 2 * 1024 * 1024;

/** How long a page may take to be read, or to load as an image. */
const READ_TIMEOUT_MS = 10_000;

export function thumbnailWidthFor(devicePixels: number): ThumbnailWidth {
  return (
    THUMBNAIL_WIDTHS.find((width) => width >= devicePixels) ??
    THUMBNAIL_WIDTHS[THUMBNAIL_WIDTHS.length - 1]
  );
}

export interface ThumbnailRequest {
  /** URL the page's HTML is read from. */
  pageUrl: string;
  /**
   * What the page is, where the URL alone does not say: an Interactive View
   * keeps one renderer URL while the file behind it changes.
   */
  sourceId: string;
  /** Layout size of the page: the node's content box. */
  width: number;
  height: number;
  bitmapWidth: ThumbnailWidth;
  dark: boolean;
}

interface Entry {
  url: string;
  bytes: number;
  users: number;
}

type Page = Omit<ThumbnailRequest, 'bitmapWidth'>;

function contentKey(request: Pick<Page, 'pageUrl' | 'sourceId'>): string {
  return `${request.pageUrl}\0${request.sourceId}`;
}

function pageKey(request: Page): string {
  return `${contentKey(request)}\0${request.width}x${request.height}\0${request.dark ? 'dark' : 'light'}`;
}

function entryKey(request: ThumbnailRequest): string {
  return `${pageKey(request)}\0${request.bitmapWidth}`;
}

// Insertion order is recency: a used entry is moved to the end.
const entries = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry | null>>();
const sources = new Map<string, Promise<string | null>>();
const sourceChars = new Map<string, number>();
// Pages whose HTML could not be read on the last try; a later try may succeed.
const unreadable = new Set<string>();
// The browser will not export a drawn page as a bitmap: no page has one.
let exportRefused = false;
let cachedBytes = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Drop the least recently used bitmaps nobody shows, down to the budget. */
function evict(keep?: string): void {
  for (const [key, entry] of entries) {
    if (cachedBytes <= THUMBNAIL_CACHE_BYTES) return;
    // A bitmap just drawn has no user yet: whoever asked for it is about to
    // take it, and dropping it here would leave them with nothing.
    if (entry.users > 0 || key === keep) continue;
    entries.delete(key);
    cachedBytes -= entry.bytes;
    URL.revokeObjectURL(entry.url);
  }
}

/** The page as an SVG image source, or `null` when it cannot be drawn. */
/**
 * Settle the colour scheme in CSS text: a `prefers-color-scheme` query
 * becomes one that always or never matches, and a `color-scheme` that
 * allows both becomes the one in use.
 */
function settleColorScheme(css: string, dark: boolean): string {
  const scheme = dark ? 'dark' : 'light';
  return css
    .replace(
      /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi,
      (_query, asked: string) =>
        asked.toLowerCase() === scheme ? '(min-width:0px)' : '(max-width:0px)',
    )
    .replace(
      // The value alone, up to whatever ends it: the declaration's end, a
      // closing parenthesis (a feature test in \`@supports\`), or its
      // \`!important\`, each of which is left exactly as it stands.
      /((?<![\w-])color-scheme\s*:\s*)([^;})!]*)/gi,
      (declaration: string, property: string, value: string) =>
        // Only a plain list of scheme keywords naming both is narrowed. A
        // value built from a function (\`var(--scheme, light dark)\`), or
        // text that merely looks like a declaration inside a string, is not
        // such a list and is left alone.
        /^\s*(?:(?:only|light|dark)\s*)+$/i.test(value) &&
        /\blight\b/i.test(value) &&
        /\bdark\b/i.test(value)
          ? `${property}${scheme}${/\s*$/.exec(value)?.[0] ?? ''}`
          : declaration,
    );
}

export function pageToSvg(
  html: string,
  width: number,
  height: number,
  /** The colour scheme the live page is shown in. */
  dark = false,
  /** Where the document is scrolled to: the picture's top-left corner. */
  scroll: { x: number; y: number } = { x: 0, y: 0 },
): string | null {
  const page = new DOMParser().parseFromString(html, 'text/html');
  // The image must not choose a colour scheme for itself: a browser may
  // answer `prefers-color-scheme` differently inside an image than in the
  // frame that shows the live page, and the page would change colour as it
  // shrank. So the scheme is settled here, in the page's own CSS.
  for (const style of page.querySelectorAll('style'))
    style.textContent = settleColorScheme(style.textContent ?? '', dark);
  for (const element of page.querySelectorAll('[style]'))
    element.setAttribute(
      'style',
      settleColorScheme(element.getAttribute('style') ?? '', dark),
    );
  for (const element of page.querySelectorAll('[media]'))
    element.setAttribute(
      'media',
      settleColorScheme(element.getAttribute('media') ?? '', dark),
    );
  // A page that names one scheme has chosen it; only one that allows both
  // is narrowed to the scheme in use.
  for (const meta of page.querySelectorAll('meta[name="color-scheme" i]')) {
    const content = meta.getAttribute('content') ?? '';
    if (/\blight\b/i.test(content) && /\bdark\b/i.test(content))
      meta.setAttribute('content', dark ? 'dark' : 'light');
  }
  // An image runs no script, so `noscript` fallbacks would show instead of
  // the content the page ships in its markup.
  for (const element of page.querySelectorAll('script, noscript'))
    element.remove();
  // In a document, the root's background (or failing that the body's)
  // fills the whole viewport. Inside an image it would stop at the end of
  // the content, so a backdrop that inherits each one stands in for it.
  // An image does not scroll, so a scrolled document is drawn from its top
  // in a frame moved up and left by the scroll, which shows past its edges.
  // The frame stays the size of the viewport, so what is positioned against
  // the initial viewport still is. What is fixed to the viewport would be
  // carried off with the frame: the page probe moves the page's own fixed
  // elements back, and the backdrops are moved back here.
  const scrolled = scroll.x !== 0 || scroll.y !== 0;
  const back = scrolled ? `;translate:${scroll.x}px ${scroll.y}px` : '';
  const backdrop = (parent: Element, order: number) => {
    const fill = page.createElement('div');
    fill.setAttribute(
      'style',
      `position:fixed;inset:0;z-index:${order};background:inherit;pointer-events:none${back}`,
    );
    parent.prepend(fill);
  };
  if (page.body) backdrop(page.body, -2147483647);
  backdrop(page.documentElement, -2147483646);
  const markup = new XMLSerializer().serializeToString(page.documentElement);
  if (!markup) return null;
  const frame = scrolled
    ? `x="${-scroll.x}" y="${-scroll.y}" width="${width}" height="${height}" overflow="visible"`
    : 'width="100%" height="100%"';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject ${frame}>${markup}</foreignObject></svg>`;
}

async function readSource(request: Page): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), READ_TIMEOUT_MS);
  try {
    // The default credentials mode, as `apiFetch` uses: the Server answers
    // another origin without allowing credentials, so asking for them would
    // have the browser refuse the response.
    const response = await fetch(request.pageUrl, { signal: abort.signal });
    if (!response.ok) return null;
    const html = await response.text();
    if (html.length > MAX_HTML_BYTES) return null;
    const svg = pageToSvg(html, request.width, request.height, request.dark);
    return svg
      ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The page as an image source, read once for all bitmaps drawn from it. */
function sourceFor(request: Page): Promise<string | null> {
  const key = pageKey(request);
  let source = sources.get(key);
  if (!source) {
    const read = readSource(request);
    source = read;
    sources.set(key, read);
    void read.then((svg) => {
      if (sources.get(key) !== read) return;
      // A failed read is not remembered: the next request reads again.
      if (!svg) {
        sources.delete(key);
        return;
      }
      sourceChars.set(key, svg.length);
      // Keep the most recently read within the budget, this one included.
      let kept = 0;
      for (const size of sourceChars.values()) kept += size;
      for (const [other, size] of sourceChars) {
        if (kept <= SOURCE_CACHE_CHARS || other === key) continue;
        sources.delete(other);
        sourceChars.delete(other);
        kept -= size;
      }
    });
  }
  return source;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    const settle = (result: HTMLImageElement | null) => {
      clearTimeout(timer);
      resolve(result);
    };
    image.onload = () => settle(image);
    image.onerror = () => settle(null);
    image.src = src;
  });
}

type Drawn = Entry | 'unreadable' | 'unexportable';

async function rasterize(
  request: ThumbnailRequest,
  svg: string,
): Promise<Drawn> {
  const image = await loadImage(svg);
  if (!image) return 'unreadable';
  const canvas = document.createElement('canvas');
  // A very tall node gets a narrower bitmap rather than a huge one: the
  // image keeps its shape and the allocation stays bounded.
  const width = Math.max(
    1,
    Math.min(
      request.bitmapWidth,
      Math.floor(
        Math.sqrt((MAX_BITMAP_PIXELS * request.width) / request.height),
      ),
    ),
  );
  canvas.width = width;
  canvas.height = Math.max(
    1,
    Math.round((width * request.height) / request.width),
  );
  const context = canvas.getContext('2d');
  // No context or no blob is this bitmap's failure: memory, or its size.
  if (!context) return 'unreadable';
  // A page without a background of its own sits on white, as in a frame.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  try {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/webp', 0.9),
    );
    if (!blob) return 'unreadable';
    return { url: URL.createObjectURL(blob), bytes: blob.size, users: 0 };
  } catch (error) {
    // A security error is the browser treating every drawn SVG page as
    // cross-origin: no page will export. Anything else is this bitmap's.
    return error instanceof DOMException && error.name === 'SecurityError'
      ? 'unexportable'
      : 'unreadable';
  }
}

/** Longest edge, in device pixels, of a picture taken of a live page. */
const PICTURE_MAX_EDGE = 2048;

/**
 * A picture of a page as it stands, from the document its probe reported:
 * the same script-free drawing a still image is, at the place the page was
 * scrolled to. Null when the browser cannot draw or export it.
 */
export async function drawPagePicture(page: {
  html: string;
  width: number;
  height: number;
  dark: boolean;
  scroll: { x: number; y: number };
}): Promise<Blob | null> {
  const svg = pageToSvg(
    page.html,
    page.width,
    page.height,
    page.dark,
    page.scroll,
  );
  if (!svg) return null;
  const image = await loadImage(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  );
  if (!image) return null;
  const scale = Math.min(
    2,
    PICTURE_MAX_EDGE / Math.max(page.width, page.height),
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(page.width * scale));
  canvas.height = Math.max(1, Math.round(page.height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  try {
    // Chromium can postpone PNG encoding for a second on an idle page.
    // Request one frame to give it an idle deadline, without making export
    // depend on frames running (they may be suspended in a background tab).
    requestAnimationFrame(() => undefined);
    return await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
  } catch {
    return null;
  }
}

/**
 * Read the page, then take a turn at drawing it. Only the drawing queues:
 * a page that is slow to arrive holds up no other page's bitmap.
 */
function draw(request: ThumbnailRequest): Promise<Drawn> {
  return sourceFor(request).then((svg) => {
    if (!svg) return 'unreadable';
    const drawn = queue.then(() => rasterize(request, svg));
    queue = drawn.catch(() => null);
    return drawn;
  });
}

/**
 * The best bitmap already drawn for this page: the requested one, else the
 * same layout at another width, else any layout of the same page. A stretched
 * or soft image for a moment is better than the page blinking out while the
 * right bitmap is drawn.
 */
export function peekThumbnail(request: ThumbnailRequest): string | null {
  const exact = entries.get(entryKey(request));
  if (exact) return exact.url;
  const base = pageKey(request);
  let best: { width: number; url: string } | null = null;
  for (const width of THUMBNAIL_WIDTHS) {
    const entry = entries.get(`${base}\0${width}`);
    if (!entry) continue;
    if (
      !best ||
      Math.abs(width - request.bitmapWidth) <
        Math.abs(best.width - request.bitmapWidth)
    )
      best = { width, url: entry.url };
  }
  if (best) return best.url;
  let latest: string | null = null;
  const page = `${contentKey(request)}\0`;
  for (const [key, entry] of entries)
    if (key.startsWith(page)) latest = entry.url;
  return latest;
}

/**
 * Whether this page has no still image to show: the browser exports none, or
 * its HTML could not be read on the last try. The second is worth asking
 * again; `requestThumbnail` always reads afresh.
 */
export function isThumbnailUnavailable(request: ThumbnailRequest): boolean {
  return exportRefused || unreadable.has(contentKey(request));
}

/**
 * Draw (or reuse) the bitmap for a page. Bitmaps are drawn one at a time so
 * a Canvas full of pages never stalls a frame on them; reading the pages is
 * not queued.
 */
export function requestThumbnail(
  request: ThumbnailRequest,
): Promise<string | null> {
  const key = entryKey(request);
  const existing = entries.get(key);
  if (existing) {
    entries.delete(key);
    entries.set(key, existing);
    return Promise.resolve(existing.url);
  }
  if (exportRefused) return Promise.resolve(null);
  let job = pending.get(key);
  if (!job) {
    job = draw(request).then((drawn) => {
      pending.delete(key);
      const content = contentKey(request);
      if (drawn === 'unexportable') {
        exportRefused = true;
        return null;
      }
      if (drawn === 'unreadable') {
        unreadable.add(content);
        return null;
      }
      unreadable.delete(content);
      entries.set(key, drawn);
      cachedBytes += drawn.bytes;
      evict(key);
      return drawn;
    });
    pending.set(key, job);
  }
  return job.then((entry) => entry?.url ?? null);
}

/** Keep a bitmap alive while an element shows it. */
export function retainThumbnail(url: string): () => void {
  const entry = [...entries.values()].find((item) => item.url === url);
  if (!entry) return () => {};
  entry.users += 1;
  return () => {
    entry.users -= 1;
    // After the commit that released this one: an element swapping to a
    // newer bitmap releases the old before it retains the new, and the new
    // one must not be dropped in between.
    setTimeout(evict, 0);
  };
}

/** Test seam: forget every bitmap. */
export function resetThumbnailCache(): void {
  for (const entry of entries.values()) URL.revokeObjectURL(entry.url);
  entries.clear();
  pending.clear();
  sources.clear();
  sourceChars.clear();
  unreadable.clear();
  exportRefused = false;
  cachedBytes = 0;
  queue = Promise.resolve();
}
