// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import {
  WEB_PAGE_PROBE_MAX_MARKUP,
  WEB_PAGE_PROBE_MAX_TEXT,
  WEB_PAGE_PROBE_QUERY,
  WEB_PAGE_PROBE_REQUEST,
  WEB_PAGE_PROBE_RESULT,
  WEB_PAGE_PROBE_SCRIPT,
  WEB_PAGE_SCROLL_BY,
  WEB_PAGE_SCROLLED,
  type WebPageProbeBox,
  type WebPageProbeResult,
} from '@huabu/shared/web-page-probe';

/**
 * The live pages on the Canvas that carry the page probe, by Web node. A page
 * is asked through its frame's window and answers by message; only a message
 * from that very window counts as its answer.
 */
const frames = new Map<
  string,
  {
    frame: HTMLIFrameElement;
    /**
     * The frame is as tall as its document and the application scrolls it,
     * so where it is scrolled to is the application's to say, not the page's.
     */
    hostScrolled: boolean;
  }
>();
/** The nodes whose probe has spoken since their frame was attached. */
const started = new Set<string>();
const pending = new Map<
  string,
  { nodeId: string; settle: (result: WebPageProbeResult | null) => void }
>();

/** How long a page may take to answer. */
const PROBE_TIMEOUT_MS = 3000;

interface PageScrollState {
  /** Where each probed live page is scrolled to; absent while at its top. */
  byNode: Record<string, { x: number; y: number }>;
  set: (nodeId: string, scroll: { x: number; y: number } | null) => void;
}

const usePageScrollStore = create<PageScrollState>((set) => ({
  byNode: {},
  set: (nodeId, scroll) =>
    set((state) => {
      const current = state.byNode[nodeId];
      if (!scroll) {
        if (!current) return state;
        const { [nodeId]: _removed, ...rest } = state.byNode;
        return { byNode: rest };
      }
      if (current && current.x === scroll.x && current.y === scroll.y)
        return state;
      return { byNode: { ...state.byNode, [nodeId]: scroll } };
    }),
}));

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

function nodeOf(source: MessageEventSource | null): string | null {
  if (!source) return null;
  for (const [nodeId, { frame }] of frames)
    if (frame.contentWindow === source) return nodeId;
  return null;
}

function onMessage(event: MessageEvent) {
  const nodeId = nodeOf(event.source);
  const data = event.data as Record<string, unknown> | null;
  if (!nodeId || !data || typeof data !== 'object') return;
  if (data.type === WEB_PAGE_SCROLLED) {
    started.add(nodeId);
    if (
      !frames.get(nodeId)?.hostScrolled &&
      finite(data.scrollX) &&
      finite(data.scrollY)
    )
      usePageScrollStore.getState().set(nodeId, {
        x: Math.max(0, data.scrollX),
        y: Math.max(0, data.scrollY),
      });
    return;
  }
  if (data.type !== WEB_PAGE_PROBE_RESULT || typeof data.id !== 'string')
    return;
  const waiting = pending.get(data.id);
  if (!waiting || waiting.nodeId !== nodeId) return;
  pending.delete(data.id);
  const html = typeof data.html === 'string' ? data.html : '';
  if (
    !finite(data.width) ||
    !finite(data.height) ||
    data.width <= 0 ||
    data.height <= 0 ||
    !finite(data.scrollX) ||
    !finite(data.scrollY) ||
    html.length > WEB_PAGE_PROBE_MAX_MARKUP + 64
  ) {
    waiting.settle(null);
    return;
  }
  waiting.settle({
    type: WEB_PAGE_PROBE_RESULT,
    id: data.id,
    text: text(data.text, WEB_PAGE_PROBE_MAX_TEXT),
    contextBefore: text(data.contextBefore, 80),
    contextAfter: text(data.contextAfter, 80),
    element: text(data.element, 300),
    html,
    scrollX: Math.max(0, data.scrollX),
    scrollY: Math.max(0, data.scrollY),
    width: data.width,
    height: data.height,
    dark: data.dark === true,
  });
}

/** Whether a page address asks for the page probe. */
export function carriesPageProbe(pageSrc: string | undefined): boolean {
  if (!pageSrc) return false;
  try {
    return (
      new URL(pageSrc, window.location.href).searchParams.get(
        WEB_PAGE_PROBE_QUERY,
      ) === '1'
    );
  } catch {
    return false;
  }
}

/**
 * A `data:` page with the page probe added, or null when the address is not
 * an HTML page. The Server never sees such a page, so the application adds
 * the probe itself before it frames it.
 *
 * The page is not decoded: the probe is plain ASCII, so it is appended to the
 * payload in the payload's own form, and the page keeps its declared
 * encoding and its bytes. A fragment stays a fragment, after the payload.
 * That holds for every encoding in which ASCII reads as itself; a page in
 * UTF-16 or UTF-32, named by its header or by a byte order mark, is left as
 * it is, since ASCII bytes appended to it would read as other characters.
 */
export function withPageProbe(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) return null;
  const header = dataUrl.slice(5, comma);
  if (!/^text\/html\b/i.test(header)) return null;
  const hash = dataUrl.indexOf('#', comma);
  const payload = dataUrl.slice(comma + 1, hash < 0 ? undefined : hash);
  const fragment = hash < 0 ? '' : dataUrl.slice(hash);
  if (/charset\s*=\s*"?(utf-?16|utf-?32|ucs-?2|ucs-?4|unicode)/i.test(header))
    return null;
  const probe = `<script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script>`;
  // White space is allowed around the marker: `data:text/html; base64,`.
  if (!/;\s*base64\s*$/i.test(header)) {
    if (/^(%ff%fe|%fe%ff)/i.test(payload)) return null;
    return `data:${header},${payload}${encodeURIComponent(probe)}${fragment}`;
  }
  try {
    const bytes = atob(decodeURIComponent(payload));
    if (/^(\xff\xfe|\xfe\xff)/.test(bytes)) return null;
    return `data:${header},${btoa(bytes + probe)}${fragment}`;
  } catch {
    return null;
  }
}

/** Make a Web node's live frame reachable; returns its release. */
export function attachPageFrame(
  nodeId: string,
  frame: HTMLIFrameElement,
  options: { hostScrolled?: boolean } = {},
): () => void {
  if (frames.size === 0) window.addEventListener('message', onMessage);
  frames.set(nodeId, { frame, hostScrolled: options.hostScrolled === true });
  started.delete(nodeId);
  return () => {
    if (frames.get(nodeId)?.frame !== frame) return;
    frames.delete(nodeId);
    started.delete(nodeId);
    usePageScrollStore.getState().set(nodeId, null);
    for (const [id, waiting] of pending) {
      if (waiting.nodeId !== nodeId) continue;
      pending.delete(id);
      waiting.settle(null);
    }
    if (frames.size === 0) window.removeEventListener('message', onMessage);
  };
}

/** Whether the node shows a live page whose probe has started. */
export function isPageProbeReady(nodeId: string): boolean {
  return frames.has(nodeId) && started.has(nodeId);
}

/**
 * Ask a live page what a rectangle of its viewport covers. Null when the page
 * has no probe, does not answer in time, or answers with something unusable.
 */
export function probePage(
  nodeId: string,
  box?: WebPageProbeBox,
): Promise<WebPageProbeResult | null> {
  const target = frames.get(nodeId)?.frame.contentWindow;
  if (!target || !isPageProbeReady(nodeId)) return Promise.resolve(null);
  const id = `${nodeId}:${crypto.randomUUID()}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, PROBE_TIMEOUT_MS);
    pending.set(id, {
      nodeId,
      settle: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
    });
    // The page's origin is opaque, so no target origin can name it.
    target.postMessage({ type: WEB_PAGE_PROBE_REQUEST, id, box }, '*');
  });
}

/** Scroll a live page by a distance, as its own wheel would. */
export function scrollPageBy(nodeId: string, x: number, y: number): void {
  frames
    .get(nodeId)
    ?.frame.contentWindow?.postMessage({ type: WEB_PAGE_SCROLL_BY, x, y }, '*');
}

/** Say where the application has scrolled a frame it scrolls itself. */
export function reportPageScroll(
  nodeId: string,
  scroll: { x: number; y: number },
): void {
  if (frames.get(nodeId)?.hostScrolled)
    usePageScrollStore.getState().set(nodeId, scroll);
}

const UNSCROLLED = { x: 0, y: 0 };

/**
 * Where the node's page is scrolled to. A page that is not live, or carries
 * no probe, is shown from its top.
 */
export function usePageScroll(nodeId: string): { x: number; y: number } {
  return usePageScrollStore((state) => state.byNode[nodeId] ?? UNSCROLLED);
}

/** Test seam: forget every frame and pending question. */
export function resetPageProbes(): void {
  frames.clear();
  started.clear();
  pending.clear();
  usePageScrollStore.setState({ byNode: {} });
  window.removeEventListener('message', onMessage);
}
