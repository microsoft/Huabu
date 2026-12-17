// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export interface DockBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type PopoverDock =
  | 'bottom'
  | {
      edge?: 'bottom' | 'top';
      /**
       * Selection rectangle to avoid overlapping. When present and close to the
       * bottom edge (including space for native touch selection handles), the
       * docked bar flips to the top edge of the active reading boundary.
       */
      avoidRect?: DOMRect | null;
      avoidBottomClearance?: number;
      avoidTopClearance?: number;
    };

export interface DockedPosition {
  x: number;
  y: number;
  edge: 'bottom' | 'top';
}

const DEFAULT_AVOID_BOTTOM_CLEARANCE = 44;
const DEFAULT_AVOID_TOP_CLEARANCE = 16;
const KEYBOARD_OPEN_THRESHOLD = 24;

let safeAreaProbe: HTMLDivElement | null = null;

function readSafeAreaBottomInset(): number {
  if (typeof document === 'undefined' || !document.body) return 0;
  if (!safeAreaProbe || !safeAreaProbe.isConnected) {
    safeAreaProbe = document.createElement('div');
    safeAreaProbe.setAttribute('aria-hidden', 'true');
    safeAreaProbe.style.cssText =
      'position:fixed;bottom:0;left:0;width:0;height:0;padding-bottom:env(safe-area-inset-bottom,0px);pointer-events:none;visibility:hidden;';
    document.body.appendChild(safeAreaProbe);
  }
  const parsed = Number.parseFloat(
    window.getComputedStyle(safeAreaProbe).paddingBottom,
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Resolves the active reading boundary for surface-docked touch controls.
 *
 * Previews mounted inside an on-canvas node (`[data-canvas-root]`) dock to the
 * canvas root rather than the node's own compact card box; standalone preview
 * panes and Chat (`[data-chat-thread-root]`) dock directly to their pane.
 */
export function resolveDockBoundary(
  boundary?: Element | null,
): HTMLElement | Element | null {
  if (!boundary) return null;
  const canvasRoot = boundary.closest('[data-canvas-root]');
  return canvasRoot ?? boundary;
}

/**
 * Visible viewport bounds in layout-viewport (`position: fixed`) coordinates,
 * intersected with an optional laid-out boundary element.
 */
export function readVisualViewportBounds(
  boundary?: Element | null,
  options?: { includeSafeAreaBottom?: boolean },
): DockBounds {
  const layoutWidth = typeof window === 'undefined' ? 0 : window.innerWidth;
  const layoutHeight = typeof window === 'undefined' ? 0 : window.innerHeight;
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  const hasVisualViewport =
    vv !== null &&
    vv !== undefined &&
    Number.isFinite(vv.width) &&
    Number.isFinite(vv.height) &&
    vv.width > 0 &&
    vv.height > 0;

  const vpLeft = hasVisualViewport ? vv.offsetLeft : 0;
  const vpTop = hasVisualViewport ? vv.offsetTop : 0;
  const vpRight = hasVisualViewport ? vv.offsetLeft + vv.width : layoutWidth;
  let vpBottom = hasVisualViewport ? vv.offsetTop + vv.height : layoutHeight;

  if (options?.includeSafeAreaBottom) {
    const keyboardInset = layoutHeight - vpBottom;
    if (keyboardInset < KEYBOARD_OPEN_THRESHOLD) {
      vpBottom = Math.max(vpTop, vpBottom - readSafeAreaBottomInset());
    }
  }

  const boundaryRect = boundary?.getBoundingClientRect();
  const hasLaidOutBoundary =
    boundaryRect !== undefined &&
    (boundaryRect.width > 0 || boundaryRect.height > 0);

  if (!hasLaidOutBoundary) {
    return {
      left: vpLeft,
      top: vpTop,
      right: vpRight,
      bottom: vpBottom,
    };
  }

  const left = Math.max(vpLeft, boundaryRect.left);
  const top = Math.max(vpTop, boundaryRect.top);
  const right = Math.max(left, Math.min(vpRight, boundaryRect.right));
  const bottom = Math.max(top, Math.min(vpBottom, boundaryRect.bottom));
  return { left, top, right, bottom };
}

/** Subscribes to `window.visualViewport` resize and scroll updates when supported. */
export function subscribeVisualViewport(listener: () => void): () => void {
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  if (!vv) return () => undefined;
  vv.addEventListener('resize', listener, { passive: true });
  vv.addEventListener('scroll', listener, { passive: true });
  return () => {
    vv.removeEventListener('resize', listener);
    vv.removeEventListener('scroll', listener);
  };
}

/**
 * Computes a horizontally centered bottom- or top-docked `position: fixed`
 * coordinate within `bounds`, flipping to the top edge when `avoidRect` would
 * collide with the bottom-docked bar or native touch selection handles.
 */
export function computeDockedPosition({
  bounds,
  panelWidth,
  panelHeight,
  margin = 12,
  dock,
}: {
  bounds: DockBounds;
  panelWidth: number;
  panelHeight: number;
  margin?: number;
  dock: PopoverDock;
}): DockedPosition {
  const minX = bounds.left + margin;
  const maxX = bounds.right - panelWidth - margin;
  const centeredX = (bounds.left + bounds.right - panelWidth) / 2;
  const x = maxX <= minX ? minX : Math.max(minX, Math.min(centeredX, maxX));

  const minY = bounds.top + margin;
  const maxY = bounds.bottom - panelHeight - margin;
  if (maxY <= minY) {
    return { x, y: minY, edge: 'top' };
  }

  if (dock === 'bottom') {
    return { x, y: maxY, edge: 'bottom' };
  }

  const preferredEdge = dock.edge ?? 'bottom';
  const avoid = dock.avoidRect;
  const hasAvoidRect =
    avoid !== null &&
    avoid !== undefined &&
    (avoid.width > 0 || avoid.height > 0);

  if (!hasAvoidRect) {
    return {
      x,
      y: preferredEdge === 'top' ? minY : maxY,
      edge: preferredEdge,
    };
  }

  const bottomClearance =
    dock.avoidBottomClearance ?? DEFAULT_AVOID_BOTTOM_CLEARANCE;
  const topClearance = dock.avoidTopClearance ?? DEFAULT_AVOID_TOP_CLEARANCE;

  // Selection sits comfortably above the bottom-docked bar (or scrolled below
  // the visible boundary altogether): keep the default bottom edge.
  if (avoid.bottom + bottomClearance <= maxY || avoid.top >= bounds.bottom) {
    return { x, y: maxY, edge: 'bottom' };
  }

  // Selection approaches the bottom edge and the top edge is clear: flip to top.
  if (minY + panelHeight + topClearance <= avoid.top) {
    return { x, y: minY, edge: 'top' };
  }

  // Multi-paragraph selection spanning both edges: choose whichever edge leaves
  // strictly greater clearance, defaulting to bottom.
  const topRoom = avoid.top - (minY + panelHeight);
  const bottomRoom = maxY - avoid.bottom;
  if (topRoom > bottomRoom + 12) {
    return { x, y: minY, edge: 'top' };
  }
  return { x, y: maxY, edge: 'bottom' };
}
