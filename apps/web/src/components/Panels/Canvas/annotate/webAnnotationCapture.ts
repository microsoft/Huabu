// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { uploadImage } from '@/api/artifact';
import { isPageProbeReady, probePage } from '@/components/Nodes/web/pageProbe';
import { drawPagePicture } from '@/components/Nodes/web/pageThumbnail';

import { intersection, type Box } from './annotationGeometry';

import type { AnnotationOutcome } from './annotationCapture';

/**
 * The picture last stored for each Web node, with what it was drawn from.
 * Rectangles drawn over the same page in the same state share one picture, so
 * the Agent sees them on one image and the Space keeps one file.
 */
const lastPicture = new Map<string, { signature: string; src: string }>();

// FNV-1a over the document: enough to tell two states of a page apart.
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/**
 * What a rectangle dragged over a Web node's live page points at: a picture
 * of the page as it stands, stored in the Space, with the rectangle as a
 * region of it, and the text and element the page reports under it.
 *
 * The page must be the live one, served with the page probe: a still image
 * shows the page without its scripts and from its top, so a rectangle over it
 * could point at something the person is not looking at.
 */
export async function captureWebAnnotation(args: {
  canvasId: string;
  nodeId: string;
  nodeElement: Element;
  /** The node's title, quoted when the rectangle covers no text. */
  label: string;
  area: Box;
}): Promise<AnnotationOutcome> {
  const frame = args.nodeElement.querySelector<HTMLIFrameElement>(
    '[data-web-reading] iframe',
  );
  if (!args.nodeElement.querySelector('[data-web-reading]'))
    return { kind: 'zoom-in' };
  if (!frame || !isPageProbeReady(args.nodeId)) return { kind: 'unavailable' };
  const rect = frame.getBoundingClientRect();
  if (!frame.clientWidth || !rect.width) return { kind: 'unavailable' };
  // What of the frame is on show. A stored page's frame is the node's size;
  // a reader view's is as tall as its text and scrolled by the node, so only
  // the part inside the node is pictured and can be pointed at.
  const outer = (
    frame.closest('[data-web-reading]') ?? frame
  ).getBoundingClientRect();
  const visible = intersection(
    { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    {
      left: outer.left,
      top: outer.top,
      right: outer.right,
      bottom: outer.bottom,
    },
  );
  const shown = visible ? intersection(visible, args.area) : null;
  if (!visible || !shown) return { kind: 'unavailable' };
  // The frame is laid out at the node's size and scaled with the Canvas.
  const scale = rect.width / frame.clientWidth;
  // The part on show, in the frame's own pixels.
  const view = {
    left: Math.round((visible.left - rect.left) / scale),
    top: Math.round((visible.top - rect.top) / scale),
    width: Math.round((visible.right - visible.left) / scale),
    height: Math.round((visible.bottom - visible.top) / scale),
  };
  if (view.width <= 0 || view.height <= 0) return { kind: 'unavailable' };
  const box = {
    left: (shown.left - rect.left) / scale,
    top: (shown.top - rect.top) / scale,
    right: (shown.right - rect.left) / scale,
    bottom: (shown.bottom - rect.top) / scale,
  };
  const result = await probePage(args.nodeId, box);
  if (!result?.html) return { kind: 'unavailable' };
  // A picture belongs to the Space it was uploaded to.
  // The picture's top-left corner in the document: where the page has
  // scrolled itself to, and where the node has scrolled its frame to.
  const scroll = {
    x: result.scrollX + view.left,
    y: result.scrollY + view.top,
  };
  const signature = `${args.canvasId}/${fingerprint(result.html)}@${scroll.x},${scroll.y}/${view.width}x${view.height}/${result.dark}`;
  let src = lastPicture.get(args.nodeId);
  if (src?.signature !== signature) {
    const picture = await drawPagePicture({
      html: result.html,
      width: view.width,
      height: view.height,
      dark: result.dark,
      scroll,
    });
    if (!picture) return { kind: 'unavailable' };
    try {
      src = {
        signature,
        src: await uploadImage(
          new File([picture], 'page.png', { type: 'image/png' }),
          args.canvasId,
        ),
      };
    } catch {
      return { kind: 'unavailable' };
    }
    lastPicture.set(args.nodeId, src);
  }
  const x = clamp((box.left - view.left) / view.width);
  const y = clamp((box.top - view.top) / view.height);
  const region = {
    x,
    y,
    width: clamp((box.right - view.left) / view.width) - x,
    height: clamp((box.bottom - view.top) / view.height) - y,
  };
  if (region.width <= 0 || region.height <= 0) return { kind: 'unavailable' };
  const text = result.text.trim();
  return {
    kind: 'captured',
    capture: {
      nodeId: args.nodeId,
      position: { x: shown.left, y: shown.bottom },
      quote: {
        quote: text || args.label,
        contextBefore: text ? result.contextBefore : '',
        contextAfter: text ? result.contextAfter : '',
        source: {
          kind: 'image',
          canvasId: args.canvasId,
          nodeId: args.nodeId,
          src: src.src,
          region,
          page: {
            scrollX: scroll.x,
            scrollY: scroll.y,
            width: view.width,
            height: view.height,
            ...(result.element ? { element: result.element } : {}),
            quotesText: text.length > 0,
          },
        },
      },
    },
  };
}
