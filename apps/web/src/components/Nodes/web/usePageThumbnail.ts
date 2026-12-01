// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';

import { resolveArtifactUrl } from '@/api/artifact';
import { getWebPage } from '@/api/web';

import { nodeBoxSize, PAGE_RETRY_DELAYS_MS } from './livePages';
import {
  isThumbnailUnavailable,
  peekThumbnail,
  requestThumbnail,
  retainThumbnail,
  thumbnailWidthFor,
  type ThumbnailRequest,
} from './pageThumbnail';

// Where each node's HTML is read from; `null` when it has none to draw. A
// lookup that failed is not kept: the node may still be processing.
const pageUrls = new Map<string, string | null>();
const pendingPageUrls = new Map<string, Promise<boolean>>();

/** Resolves `true` once the lookup has an answer, `false` if it failed. */
function resolvePageUrl(
  key: string,
  canvasId: string,
  nodeId: string,
): Promise<boolean> {
  let lookup = pendingPageUrls.get(key);
  if (!lookup) {
    lookup = getWebPage({ canvasId, nodeId })
      .then(
        (page) => {
          pageUrls.set(
            key,
            // An archived page is a multipart file, not HTML that can be
            // drawn.
            page.kind === 'html' && page.snapshot !== true
              ? resolveArtifactUrl(page.src, canvasId)
              : null,
          );
          return true;
        },
        () => false,
      )
      .finally(() => pendingPageUrls.delete(key));
    pendingPageUrls.set(key, lookup);
  }
  return lookup;
}

function usePrefersDark(): boolean {
  const [dark, setDark] = useState(
    () =>
      typeof matchMedia === 'function' &&
      matchMedia('(prefers-color-scheme: dark)').matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return dark;
}

/** How long a node's size must hold still before its page is drawn again. */
const RESIZE_SETTLE_MS = 150;

interface PageThumbnailInput {
  enabled: boolean;
  canvasId: string;
  nodeId: string;
  src: string;
  /** Layout size of the page: the node's content box. */
  width: number;
  height: number;
  /** Changes when the page may have become readable, e.g. once processed. */
  retryKey?: string;
}

export interface PageThumbnail {
  /** The best still image drawn so far, or `null` while none exists. */
  url: string | null;
  /** The page has no still image and never will: show its title instead. */
  unavailable: boolean;
}

const NONE: PageThumbnail = { url: null, unavailable: false };

/**
 * A still image of a page stored in the Space, at the resolution the node
 * needs on screen. What has already been drawn is read synchronously, so a
 * node coming into view or changing state shows its image in the same frame;
 * while the right bitmap is on its way the nearest one stands in.
 */
export function usePageThumbnail({
  enabled,
  canvasId,
  nodeId,
  src,
  width,
  height,
  retryKey = '',
}: PageThumbnailInput): PageThumbnail {
  const dark = usePrefersDark();
  const bitmapWidth = useStore((state) => {
    const zoom = state.transform?.[2] ?? 1;
    const nodeWidth = nodeBoxSize(state.nodeLookup.get(nodeId)).width;
    return thumbnailWidthFor(nodeWidth * zoom * (window.devicePixelRatio || 1));
  });
  // Bumped whenever something this node waits on has arrived.
  const [, setArrived] = useState(0);
  const active = enabled && !!canvasId && width > 0 && height > 0;
  const key = `${canvasId}\0${nodeId}\0${src}`;
  // Failed tries for this page, counted afresh when the page or its
  // readiness changes.
  const failureScope = `${key}\0${retryKey}`;
  const [failures, setFailures] = useState({ scope: failureScope, count: 0 });
  const failed = failures.scope === failureScope ? failures.count : 0;
  const pageUrl = active ? pageUrls.get(key) : undefined;
  const request: ThumbnailRequest | null =
    active && pageUrl
      ? { pageUrl, sourceId: src, width, height, bitmapWidth, dark }
      : null;
  const url = request ? peekThumbnail(request) : null;
  const unavailable =
    active &&
    !url &&
    (pageUrl === null ||
      (pageUrl === undefined && failed > 0) ||
      (!!request && isThumbnailUnavailable(request)));

  const noteFailure = () =>
    setFailures((previous) => ({
      scope: failureScope,
      count: (previous.scope === failureScope ? previous.count : 0) + 1,
    }));

  useEffect(() => {
    if (!active || pageUrl !== undefined) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () =>
      void resolvePageUrl(key, canvasId, nodeId).then((found) => {
        if (cancelled) return;
        // A page found after failed tries is drawn at once, not after a wait.
        if (found) setFailures({ scope: failureScope, count: 0 });
        else noteFailure();
      });
    // The first try is immediate; a failed one waits, a few times over.
    if (failed === 0) look();
    else if (failed <= PAGE_RETRY_DELAYS_MS.length)
      timer = setTimeout(look, PAGE_RETRY_DELAYS_MS[failed - 1]);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `noteFailure` only closes over `failureScope`, which is in the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, pageUrl, key, canvasId, nodeId, failed, failureScope]);

  const drawnSize = useRef<string | null>(null);
  useEffect(() => {
    if (!active || !pageUrl) return;
    let cancelled = false;
    const draw = () => {
      drawnSize.current = `${width}x${height}`;
      void requestThumbnail({
        pageUrl,
        sourceId: src,
        width,
        height,
        bitmapWidth,
        dark,
      }).then((drawn) => {
        if (cancelled) return;
        if (!drawn) return noteFailure();
        // Drawn: later resizes and resolutions wait their usual time, and a
        // later failure starts its waits afresh.
        setFailures({ scope: failureScope, count: 0 });
        setArrived((count) => count + 1);
      });
    };
    // A node being resized passes through many sizes; draw the last one.
    const resizing =
      drawnSize.current !== null && drawnSize.current !== `${width}x${height}`;
    const delay =
      failed > 0
        ? PAGE_RETRY_DELAYS_MS[failed - 1]
        : resizing
          ? RESIZE_SETTLE_MS
          : 0;
    if (delay === undefined) return;
    if (delay === 0) {
      draw();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(draw, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    pageUrl,
    src,
    width,
    height,
    bitmapWidth,
    dark,
    failed,
    failureScope,
  ]);

  useEffect(() => (url ? retainThumbnail(url) : undefined), [url]);
  if (!active) return NONE;
  return { url, unavailable };
}
